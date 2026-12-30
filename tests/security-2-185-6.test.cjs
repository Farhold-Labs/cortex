'use strict';

// v2.185.6: finding NEON-025 of the independent audit of 2026-12-24, and the
// admin event list. Being a server moderator or admin opens nobody's personal
// events, nor those of a wave they can't read: not who is coming, not the list,
// and not by changing the event and being shown it.
//
// Each check runs against a real server, then against a copy with that fix
// taken out, where it must come out the other way.

process.env.EMAIL_ENCRYPTION_KEY = 'b'.repeat(64); // guests' addresses are only kept encrypted

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const Sqlite = serverRequire('better-sqlite3');
const PASSWORD = 'Audit-Fixes-2!';
const T = { timeout: 60000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const now = () => new Date().toISOString();

/** Replace exactly one occurrence, or say the counterfactual is out of date. */
const swap = (find, put) => (src) => {
  assert.equal(src.split(find).length, 2, `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replace(find, () => put);
};

async function startServer(t, { patch = [], patchDb = [], seed } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21856-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const rewrite = (name, fns, extra = '') => { const f = path.join(dir, name); fs.writeFileSync(f, fns.reduce((s, fn) => fn(s), fs.readFileSync(f, 'utf8')) + extra); };
  rewrite('server.js', patch, `
server.on('listening', () => console.log('T21856_PORT=' + server.address().port));
`);
  rewrite('database-sqlite.js', patchDb);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath });
  const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const id of ['ann', 'bob', 'cat', 'dan', 'staff', 'chief']) db.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
  db.db.prepare("UPDATE users SET role = 'user', is_admin = 0").run();
  db.db.prepare("UPDATE users SET role = 'moderator' WHERE id = 'staff'").run();
  db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'chief'").run();
  db.updateInstanceConfig({ features: { communities: true, ttrpg: true } });
  const seeded = seed?.(db);
  db.db.close();

  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
      JWT_SECRET: 'isolated-2-185-6-signing-key-000000000000', FEDERATION_ENABLED: 'false', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000',
      WAVE_PARTICIPATION_KEY: 'a'.repeat(64), EMAIL_ENCRYPTION_KEY: 'b'.repeat(64),
    },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/T21856_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const base = `http://127.0.0.1:${output.match(/T21856_PORT=(\d+)/)[1]}`;
  const api = async (method, p, { token, body, stepUp } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const sql = (q, ...args) => { const d = new Sqlite(dbPath); try { return d.prepare(q)[/^\s*select/i.test(q) ? 'all' : 'run'](...args); } finally { d.close(); } };
  return {
    api, sql, seeded, base, dbPath, output: () => output,
    login: async (handle) => (await api('POST', '/api/auth/login', { body: { handle, password: PASSWORD } })).body.token,
  };
}

/** Today, or some days from now, as the server writes it. */
const day = (n = 0) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${r.text}`); return r.body; };
const signIn = async (s, ...ids) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await s.login(id)])));

// staff is a server moderator and chief a server admin (startServer).
const guest = (db, eventId, n, name) => db.createOrUpdateGuestRsvp({ id: `guest-${n}`, eventId, name, email: `guest${n}@example.test`, guestCount: 1, status: 'going', cancelTokenHash: `hash-${n}` });
const seed = (db) => {
  const wave = (title, participants) => db.createWave({ title, createdBy: 'ann', participants }).id;
  const waves = { closed: wave('Closed', ['bob']), shared: wave('Shared', ['bob', 'staff', 'chief']) };
  let n = 0;
  const add = (title, createdBy, scope, waveId) => {
    const e = db.createEvent({ title, description: `about ${title}`, eventDate: day(3 + n), createdBy, scope, waveId, rsvpEnabled: true });
    guest(db, e.id, ++n, `Guest of ${title}`);
    return e.id;
  };
  // The first two are the ones staff may not see, so a page cut before they are left out has gaps.
  return { waves, events: {
    personal: add('Dentist', 'ann', 'personal'),
    closed: add('Closed reading', 'ann', 'wave', waves.closed),
    shared: add('Shared reading', 'ann', 'wave', waves.shared),
    server: add('Open day', 'ann', 'server'),
    chiefs: add('Errand', 'chief', 'personal'),
  } };
};

const all = (o, v) => Object.fromEntries(Object.keys(o).map(k => [k, v]));
/** Every way of reading an event, or of changing it and being shown it. */
async function reach(s, token, id, { admin = false } = {}) {
  const status = async (method, p, body) => (await s.api(method, p, { token, body })).status;
  const e = `/api/events/${id}`;
  return {
    attendees: await status('GET', `/api/admin/events/${id}/attendees`),
    csv: await status('GET', `/api/admin/events/${id}/attendees?format=csv`),
    event: await status('GET', e),
    answers: await status('GET', `${e}/rsvp`),
    roster: await status('GET', `${e}/roster`),
    edit: await status('PUT', e, { location: 'Hall' }),
    invite: await status('POST', `${e}/invites`, { userIds: ['dan'] }),
    remind: await status('POST', `${e}/remind`, {}),
    register: await status('POST', `${e}/attendance`, { entries: [{ userId: 'dan', attended: true }] }),
    uninvite: await status('DELETE', `${e}/invites/dan`),
    ...(admin ? { adminEdit: await status('PUT', `/api/admin/events/${id}`, { description: 'Changed' }) } : {}),
  };
}
/** Everything about an event that the routes above can change. */
const state = (s, id) => ({
  event: s.sql('SELECT * FROM events WHERE id = ?', id),
  invites: s.sql('SELECT count(*) n FROM event_invites WHERE event_id = ?', id)[0].n,
  register: s.sql('SELECT count(*) n FROM event_attendance WHERE event_id = ?', id)[0].n,
});

for (const [who, admin] of [['staff', false], ['chief', true]]) {
  test(`[025] ${admin ? 'a server admin' : 'a server moderator'} reaches no event they can't read`, T, async (t) => {
    const s = await startServer(t, { seed });
    const token = await s.login(who);
    const { personal, closed } = s.seeded.events;
    for (const id of [personal, closed]) {
      const before = state(s, id);
      const got = await reach(s, token, id, { admin });
      assert.deepEqual(got, all(got, 403));
      // Making it the server's, or moving it to a wave of theirs, would open it too.
      for (const body of [{ scope: 'server' }, { scope: 'wave', waveId: s.seeded.waves.shared }]) assert.equal((await s.api('PUT', `/api/events/${id}`, { token, body })).status, 403);
      assert.equal((await s.api('DELETE', `/api/events/${id}`, { token })).status, 403);
      if (admin) assert.equal((await s.api('DELETE', `/api/admin/events/${id}`, { token })).status, 403);
      assert.deepEqual(state(s, id), before, 'nothing changed');
    }
  });
  test(`[025] ${admin ? 'a server admin' : 'a server moderator'} still runs the server's events, and those of a wave they are in`, T, async (t) => {
    const s = await startServer(t, { seed });
    const token = await s.login(who);
    for (const id of [s.seeded.events.shared, s.seeded.events.server]) {
      const got = await reach(s, token, id, { admin });
      assert.deepEqual(got, { ...all(got, 200), invite: 201 });
      assert.match((await s.api('GET', `/api/admin/events/${id}/attendees`, { token })).text, /guest\d@example\.test/, 'the guests\' addresses');
      assert.equal((await s.api('DELETE', admin ? `/api/admin/events/${id}` : `/api/events/${id}`, { token })).status, 200);
    }
  });
}

const MANAGE = 'if (!event || !canReadEvent(event, userId)) return false;';
const ATTENDEES = "    if (!canReadEvent(event, staff.id)) return res.status(403).json({ error: 'Access denied' });\n";
test('[025] counterfactual: by rank alone, staff read who is coming, and open the event by changing it', T, async (t) => {
  const s = await startServer(t, { seed, patch: [swap(MANAGE, 'if (!event) return false;'), swap(ATTENDEES, '')] });
  const token = await s.login('staff');
  for (const id of [s.seeded.events.personal, s.seeded.events.closed]) {
    const got = await reach(s, token, id);
    // Reading it outright was refused already.
    assert.deepEqual(got, { ...all(got, 200), invite: 201, event: 403, answers: 403, roster: 403 });
    assert.match((await s.api('GET', `/api/admin/events/${id}/attendees`, { token })).text, /guest\d@example\.test/);
    assert.match((await s.api('PUT', `/api/events/${id}`, { token, body: { scope: 'server' } })).text, /about (Dentist|Closed reading)/);
    assert.equal((await s.api('GET', `/api/events/${id}`, { token })).status, 200, 'and now they can');
  }
});

const ADMIN_EDIT = "  if (!canManageEvent(existing, admin.id)) return res.status(403).json({ error: 'Cannot edit this event' });\n";
const ADMIN_DELETE = "  if (!canManageEvent(event, admin.id)) return res.status(403).json({ error: 'Cannot delete this event' });\n";
test('[025] counterfactual: unasked, the admin screen\'s own routes change and delete any event', T, async (t) => {
  const s = await startServer(t, { seed, patch: [swap(ADMIN_EDIT, ''), swap(ADMIN_DELETE, '')] });
  const token = await s.login('chief');
  for (const id of [s.seeded.events.personal, s.seeded.events.closed]) {
    assert.match((await s.api('PUT', `/api/admin/events/${id}`, { token, body: { category: 'general' } })).text, /about (Dentist|Closed reading)/);
    assert.equal((await s.api('DELETE', `/api/admin/events/${id}`, { token })).status, 200);
  }
});

test('[025] the people whose events they are lose nothing', T, async (t) => {
  const s = await startServer(t, { seed });
  const tk = await signIn(s, 'ann', 'bob');
  const { personal, closed } = s.seeded.events;
  const mine = async (token, id) => { const { attendees, csv, ...rest } = await reach(s, token, id); assert.deepEqual([attendees, csv], [403, 403], 'the guests\' addresses are for staff'); return rest; };
  for (const id of [personal, closed]) { const got = await mine(tk.ann, id); assert.deepEqual(got, { ...all(got, 200), invite: 201 }); }
  // bob is in the wave, and reads its event without running it.
  const got = await mine(tk.bob, closed);
  assert.deepEqual(got, { ...all(got, 403), event: 200, answers: 200, roster: 200 });
  assert.equal((await s.api('DELETE', `/api/events/${personal}`, { token: tk.ann })).status, 200);
});

// ------------------------------------------------------- the admin event list

const listed = async (s, token, q = '') => ok(await s.api('GET', `/api/admin/events${q}`, { token })).events.map(e => e.title);
test('[list] an admin is shown the events they can read, in full pages', T, async (t) => {
  const s = await startServer(t, { seed });
  const tk = await signIn(s, 'chief', 'staff');
  assert.deepEqual(await listed(s, tk.chief), ['Shared reading', 'Open day', 'Errand']);
  assert.deepEqual(await listed(s, tk.chief, '?limit=2'), ['Shared reading', 'Open day']);
  assert.deepEqual(await listed(s, tk.chief, '?limit=2&offset=2'), ['Errand']);
  assert.deepEqual(await listed(s, tk.chief, '?limit=x&offset=-1'), ['Shared reading', 'Open day', 'Errand']);
  assert.equal((await s.api('GET', '/api/admin/events', { token: tk.staff })).status, 403, 'admins only, as before');
});
test('[list] counterfactual: unfiltered, it names everyone\'s', T, async (t) => {
  const s = await startServer(t, { seed, patch: [swap('visible: event => canReadEvent(event, admin.id) && !lockedFor(req, event.waveId),', 'visible: () => true,')] });
  assert.deepEqual(await listed(s, await s.login('chief')), ['Dentist', 'Closed reading', 'Shared reading', 'Open day', 'Errand']);
});

// ------------------------------------------------------------ the spreadsheet

// Harmless ones: all that matters is what a cell starts with.
const NAMES = ['=1+1', '+1', '-1', '@name', ' =1+1', '\uFF1D1+1', 'Ann-Marie "Mo" O\'Neil', '1 + 1 = 2'];
const names = (db) => {
  const id = db.createEvent({ title: 'Open day', eventDate: day(3), createdBy: 'chief', scope: 'server', rsvpEnabled: true }).id;
  NAMES.forEach((name, i) => guest(db, id, i, name));
  return id;
};
const firstCells = async (s) => {
  const csv = await s.api('GET', `/api/admin/events/${s.seeded}/attendees?format=csv`, { token: await s.login('staff') });
  assert.equal(csv.status, 200);
  const cells = Object.fromEntries(csv.text.split('\n').slice(1).map(line => [line.match(/guest(\d)@/)[1], line.match(/^"((?:[^"]|"")*)"/)[1].replace(/""/g, '"')]));
  return NAMES.map((_, i) => cells[i]);
};
test('[csv] a name that starts like a formula is text in the spreadsheet', T, async (t) => {
  const s = await startServer(t, { seed: names });
  assert.deepEqual(await firstCells(s), NAMES.map((name, i) => (i < 6 ? `'${name}` : name)));
});
test('[csv] counterfactual: written as typed, it is a formula', T, async (t) => {
  const s = await startServer(t, { seed: names, patch: [swap("? `'${text}` : text;", '? text : text;')] });
  assert.deepEqual(await firstCells(s), NAMES);
});
