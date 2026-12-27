'use strict';

// v2.185.5: findings NEON-014 and NEON-016 of the independent audit of
// 2026-12-24. Each group runs against a real server, then against a copy with
// that fix taken out, where the same check must come out the other way.
//
//   014  a wave's events are for people who can read the wave, now; and the
//        crawl bar announces only events that are everyone's
//   016  a public wave leaving its Community lets nobody back in
//
// And three from the review of the batch (round 1): filing a wave you
// can't read, birthdays on the crawl bar, and followers of a wave taken off
// the public pages. Round 2: moving a wave straight between Communities.
//
// The owner's rule that an admin opens to others only a wave they can read is
// last here; for broadcasting it is in tests/federation-audience.test.cjs.

process.env.EMAIL_ENCRYPTION_KEY = 'b'.repeat(64); // followers' addresses are only kept encrypted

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
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21855-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const rewrite = (name, fns, extra = '') => { const f = path.join(dir, name); fs.writeFileSync(f, fns.reduce((s, fn) => fn(s), fs.readFileSync(f, 'utf8')) + extra); };
  rewrite('server.js', patch, `
server.on('listening', () => console.log('T21855_PORT=' + server.address().port));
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
      JWT_SECRET: 'isolated-2-185-5-signing-key-000000000000', FEDERATION_ENABLED: 'false', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000',
      WAVE_PARTICIPATION_KEY: 'a'.repeat(64), EMAIL_ENCRYPTION_KEY: 'b'.repeat(64),
    },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/T21855_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const base = `http://127.0.0.1:${output.match(/T21855_PORT=(\d+)/)[1]}`;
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

/** ann's Community. bob starts a public wave in its channel, and cat and dan write in it. */
async function guild(s, tk) {
  const community = ok(await s.api('POST', '/api/communities', { token: tk.ann, body: { name: 'Guild' } })).community.id;
  for (const id of ['bob', 'cat', 'dan']) ok(await s.api('POST', `/api/communities/${community}/members`, { token: tk.ann, body: { userId: id, handle: id } }));
  const channel = ok(await s.api('POST', `/api/communities/${community}/channels`, { token: tk.ann, body: { name: 'general' } })).channel.id;
  const made = ok(await s.api('POST', '/api/waves', { token: tk.bob, body: { title: 'Notices', privacy: 'public', channelId: channel } }));
  const wave = made.id || made.wave.id;
  for (const id of ['cat', 'dan']) ok(await s.api('POST', '/api/pings', { token: tk[id], body: { wave_id: wave, content: `by ${id}` } }));
  return { community, channel, wave };
}
const ban = async (s, tk, g, id) => ok(await s.api('POST', `/api/communities/${g.community}/bans`, { token: tk.ann, body: { userId: id } }));
const rowOf = (s, wave, id) => s.sql('SELECT count(*) n FROM wave_participants WHERE wave_id = ? AND user_id = ?', wave, id)[0].n;
const addEvent = async (s, token, body) => s.api('POST', '/api/events', { token, body: { title: 'Reading', eventDate: day(10), rsvpEnabled: true, ...body } });

// ------------------------------------------------ 014 events and who can read

/** What each way of reading a wave's events answers, and whether it shows the event. */
async function reading(s, token, feed, wave, id) {
  const range = `from=${day()}&to=${day(20)}`;
  const status = async (p) => (await s.api('GET', p, { token })).status;
  return {
    list: await status(`/api/events/wave/${wave}`),
    upcoming: await status(`/api/events/wave/${wave}?upcoming=1`),
    event: await status(`/api/events/${id}`),
    file: await status(`/api/events/${id}/ics`),
    answers: await status(`/api/events/${id}/rsvp`),
    roster: await status(`/api/events/${id}/roster`),
    calendar: ok(await s.api('GET', `/api/events?${range}`, { token })).events.some(e => e.id === id),
    feed: (await s.api('GET', `/api/events/feed.ics?token=${feed}`)).text.includes(id),
  };
}
const READS = { list: 200, upcoming: 200, event: 200, file: 200, answers: 200, roster: 200, calendar: true, feed: true };
const NOTHING = { list: 403, upcoming: 403, event: 403, file: 403, answers: 403, roster: 403, calendar: false, feed: false };
const feedOf = async (s, token) => ok(await s.api('GET', '/api/user/calendar-feed', { token })).token;

async function bannedReader(s) {
  const tk = await signIn(s, 'ann', 'bob', 'cat');
  tk.dan = await s.login('dan');
  const g = await guild(s, tk);
  const feeds = { cat: await feedOf(s, tk.cat), dan: await feedOf(s, tk.dan) };
  const { event } = ok(await addEvent(s, tk.bob, { scope: 'wave', waveId: g.wave }));
  for (const id of ['cat', 'dan']) ok(await s.api('POST', `/api/events/${event.id}/rsvp`, { token: tk[id], body: { status: 'going' } }));
  const before = await reading(s, tk.cat, feeds.cat, g.wave, event.id);
  await ban(s, tk, g, 'cat');
  assert.equal(rowOf(s, g.wave, 'cat'), 1, 'the row a ban leaves behind');
  return { tk, g, feeds, event, before };
}

test('[014] someone banned from a Community reads nothing of its waves\' events', T, async (t) => {
  const s = await startServer(t);
  const { tk, g, feeds, event, before } = await bannedReader(s);
  assert.deepEqual(before, READS, 'while a member');
  assert.deepEqual(await reading(s, tk.cat, feeds.cat, g.wave, event.id), NOTHING);
  assert.deepEqual(await reading(s, tk.dan, feeds.dan, g.wave, event.id), READS, 'the others lose nothing');
  assert.equal((await s.api('POST', `/api/events/${event.id}/rsvp`, { token: tk.cat, body: { status: 'maybe' } })).status, 403);
});

const RULE = "  if (event?.scope === 'wave') return canAccessWaveFromCache(event.waveId, userId);\n";
const LIST = '    if (!canAccessWaveFromCache(req.params.waveId, req.user.userId)) {\n      return res.status(403).json({ error: \'Access denied\' });\n    }\n    // ?upcoming';
const RANGE = "rows.filter(row => row.scope !== 'wave' || canRead(row.wave_id))";
test('[014] counterfactual: asked of the row alone, a ban changes nothing', T, async (t) => {
  const s = await startServer(t, {
    patch: [swap(RULE, RULE.replace('canAccessWaveFromCache', 'db.isWaveParticipant')), swap(LIST, LIST.replace('canAccessWaveFromCache', 'db.isWaveParticipant'))],
    patchDb: [swap(RANGE, 'rows')],
  });
  const { tk, g, feeds, event } = await bannedReader(s);
  assert.deepEqual(await reading(s, tk.cat, feeds.cat, g.wave, event.id), READS);
});

test('[014] nor does someone a wave has been narrowed around', T, async (t) => {
  const s = await startServer(t);
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  const feed = await feedOf(s, tk.cat);
  const { event } = ok(await addEvent(s, tk.bob, { scope: 'wave', waveId: g.wave }));
  assert.deepEqual(await reading(s, tk.cat, feed, g.wave, event.id), READS);
  ok(await s.api('PUT', `/api/waves/${g.wave}/audience`, { token: tk.ann, body: { mode: 'only', userIds: ['bob', 'dan'] } }));
  assert.deepEqual(await reading(s, tk.cat, feed, g.wave, event.id), NOTHING);
  assert.equal((await s.api('GET', `/api/events/${event.id}`, { token: tk.dan })).status, 200);
});

const cards = (s, wave) => s.sql('SELECT count(*) n FROM pings WHERE wave_id = ? AND event_id IS NOT NULL', wave)[0].n;
/** Every way of putting an event in a wave. */
const putIn = async (s, token, wave) => {
  const made = await addEvent(s, token, { scope: 'wave', waveId: wave });
  // One of their own, already naming the wave, and then moved into it.
  const own = ok(await addEvent(s, token, { title: 'Own', scope: 'personal', waveId: wave })).event.id;
  return { made, moved: await s.api('PUT', `/api/events/${own}`, { token, body: { scope: 'wave' } }), named: await s.api('PUT', `/api/events/${own}`, { token, body: { scope: 'wave', waveId: wave } }) };
};

test('[014] an event goes into a wave its maker can read and post in', T, async (t) => {
  const s = await startServer(t);
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  await ban(s, tk, g, 'cat');
  const r = await putIn(s, tk.cat, g.wave);
  assert.deepEqual([r.made.status, r.moved.status, r.named.status], [403, 400, 403]);
  // Nor by naming a wave on an event that stays personal.
  assert.equal(cards(s, g.wave), 0);
  assert.deepEqual(ok(await s.api('GET', `/api/events/wave/${g.wave}`, { token: tk.dan })).events, []);

  // Only its staff post in a wave of announcements, events included.
  ok(await s.api('PUT', `/api/waves/${g.wave}`, { token: tk.bob, body: { postPolicy: 'staff' } }));
  const member = await putIn(s, tk.dan, g.wave);
  assert.deepEqual([member.made.body.code, member.named.body.code], ['POSTING_RESTRICTED', 'POSTING_RESTRICTED']);
  assert.equal(cards(s, g.wave), 0);
  const { event } = ok(await addEvent(s, tk.bob, { scope: 'wave', waveId: g.wave }));
  assert.equal(cards(s, g.wave), 1);
  // Saving it as it is, which the app does, still works.
  ok(await s.api('PUT', `/api/events/${event.id}`, { token: tk.bob, body: { title: 'Read-through', scope: 'wave', waveId: g.wave } }));
});

test('[014] counterfactual: asked of the row alone, a banned person\'s event is announced in the wave', T, async (t) => {
  const s = await startServer(t, { patch: [
    swap('  if (!wave || !canAccessWaveFromCache(wave.id, userId)) {\n', '  if (!wave || !db.isWaveParticipant(wave.id, userId)) {\n'),
    swap("  if (!canPostToWave(wave, userId)) {\n    res.status(403).json({ error: 'Only the wave owner", "  if (false) {\n    res.status(403).json({ error: 'Only the wave owner"),
  ] });
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  await ban(s, tk, g, 'cat');
  assert.equal((await putIn(s, tk.cat, g.wave)).made.status, 201);
  assert.equal(cards(s, g.wave), 1);
  ok(await s.api('PUT', `/api/waves/${g.wave}`, { token: tk.bob, body: { postPolicy: 'staff' } }));
  assert.equal((await putIn(s, tk.dan, g.wave)).made.status, 201);
});

test('[014] an event made in a public wave joins its maker to the wave', T, async (t) => {
  const s = await startServer(t, { seed: (db) => ({ wave: db.createWave({ title: 'Square', createdBy: 'chief', privacy: 'public' }).id }) });
  const ann = await s.login('ann');
  const { event } = ok(await addEvent(s, ann, { scope: 'wave', waveId: s.seeded.wave }));
  assert.equal(rowOf(s, s.seeded.wave, 'ann'), 1);
  assert.ok(ok(await s.api('GET', `/api/events?from=${day()}&to=${day(20)}`, { token: ann })).events.some(e => e.id === event.id));
});

/** What a calendar link answers while its account is active, banned, disabled, and active again. */
async function feedThroughStates(s) {
  const link = await feedOf(s, await s.login('bob'));
  const out = [];
  for (const state of ['active', 'banned', 'disabled', 'active']) {
    s.sql('UPDATE users SET account_status = ? WHERE id = ?', state, 'bob');
    out.push((await s.api('GET', `/api/events/feed.ics?token=${link}`)).status);
  }
  return out;
}
test('[014] a calendar link stops with the account, and works again with it', T, async (t) => {
  assert.deepEqual(await feedThroughStates(await startServer(t)), [200, 403, 403, 200]);
});
test('[014] counterfactual: unasked, a banned account\'s link goes on', T, async (t) => {
  assert.deepEqual(await feedThroughStates(await startServer(t, { patch: [swap("    if ((user.accountStatus || 'active') !== 'active' || crossPortStandingWithdrawn(user)) {", '    if (false) {')] })), [200, 200, 200, 200]);
});

/** bob invites cat and dan, who don't answer; cat is banned; bob chases, and moves it. Who was told? */
async function toldAfterBan(s) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  const { event } = ok(await addEvent(s, tk.bob, { scope: 'wave', waveId: g.wave }));
  ok(await s.api('POST', `/api/events/${event.id}/invites`, { token: tk.bob, body: { userIds: ['cat', 'dan'] } }));
  await ban(s, tk, g, 'cat');
  const chased = ok(await s.api('POST', `/api/events/${event.id}/remind`, { token: tk.bob, body: {} })).reminded;
  const notified = ok(await s.api('PUT', `/api/events/${event.id}`, { token: tk.bob, body: { location: 'The barn' } })).notified;
  const told = s.sql("SELECT user_id u, count(*) n FROM notifications WHERE title LIKE 'Still need%' OR title LIKE 'Changed:%' GROUP BY user_id ORDER BY user_id").map(r => [r.u, r.n]);
  return { chased, notified, told };
}
test('[014] someone who can\'t read the wave isn\'t told when its event changes', T, async (t) => {
  assert.deepEqual(await toldAfterBan(await startServer(t)), { chased: 1, notified: 1, told: [['dan', 2]] });
});
test('[014] counterfactual: unasked, they are told where it has moved to', T, async (t) => {
  const HEARS = "  return (db.findUserById(userId)?.accountStatus || 'active') === 'active' && canRsvpToEvent(event, userId);\n";
  assert.deepEqual(await toldAfterBan(await startServer(t, { patch: [swap(HEARS, '  return true;\n')] })), { chased: 2, notified: 2, told: [['cat', 2], ['dan', 2]] });
});

test('[014] reminders go to accounts in use, and for a wave to those who can read it', T, async (t) => {
  const s = await startServer(t);
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  await ban(s, tk, g, 'cat');
  s.sql("UPDATE users SET account_status = 'disabled' WHERE id = 'dan'");
  s.sql("UPDATE users SET account_status = 'banned' WHERE id = 'staff'");
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath: s.dbPath });
  t.after(() => db.db.close());
  const reminded = (event) => db.getEventParticipants(event).map(u => u.id).sort();
  assert.deepEqual(reminded({ scope: 'wave', waveId: g.wave }), ['bob']);
  assert.deepEqual(reminded({ scope: 'server' }), ['ann', 'bob', 'cat', 'chief']);
  assert.deepEqual([reminded({ scope: 'personal', createdBy: 'ann' }), reminded({ scope: 'personal', createdBy: 'dan' })], [['ann'], []]);
});

/** One event of each kind today; the crawl bar's alerts as cat, who is in neither wave, sees them. */
const today = (db) => {
  const wave = (title) => db.createWave({ title, createdBy: 'ann', participants: ['bob'], privacy: 'private' }).id;
  const [quiet, published] = [wave('Quiet'), wave('Published')];
  db.addWaveToPortal(published, 'Published', 'chief');
  db.updatePortalWave(published, { slug: 'published', eventsEnabled: true });
  db.updateInstanceConfig({ features: { communities: true, publicPortal: true, calendar: true } });
  for (const [title, more] of Object.entries({ 'Founders day': { scope: 'server' }, Dentist: { scope: 'personal', description: 'Private' }, 'Quiet meeting': { scope: 'wave', waveId: quiet }, 'Opening night': { scope: 'wave', waveId: published } })) {
    db.createEvent({ title, eventDate: day(), createdBy: 'ann', ...more });
  }
};
const alertsSeen = async (s) => ok(await s.api('GET', '/api/alerts/active', { token: await s.login('cat') })).alerts.map(a => a.title)
  .filter(x => ['Founders day', 'Dentist', 'Quiet meeting', 'Opening night'].includes(x)).sort();
test('[014] the crawl bar announces today\'s events that are everyone\'s, and no others', T, async (t) => {
  assert.deepEqual(await alertsSeen(await startServer(t, { seed: today })), ['Founders day', 'Opening night']);
});
test('[014] counterfactual: unfiltered, it announces a personal event to everyone', T, async (t) => {
  const s = await startServer(t, { seed: today, patch: [swap("\n        .filter(evt => evt.scope === 'server' || isEventPubliclyPublished(evt));", ';')] });
  assert.deepEqual(await alertsSeen(s), ['Dentist', 'Founders day', 'Opening night', 'Quiet meeting']);
});

// ------------------------------------------- 016 a wave leaving its Community

const OUT = {
  'moved out': (s, tk, g) => s.api('DELETE', `/api/communities/${g.community}/channels/${g.channel}/waves/${g.wave}`, { token: tk.ann }),
  'its channel deleted': (s, tk, g) => s.api('DELETE', `/api/communities/${g.community}/channels/${g.channel}`, { token: tk.ann }),
  'its Community deleted': async (s, tk, g) => s.api('DELETE', `/api/communities/${g.community}`, { token: tk.ann, stepUp: ok(await s.api('POST', '/api/auth/step-up', { token: tk.ann, body: { password: PASSWORD } })).stepUpToken }),
};
/** Who reads the wave once it is out, `gone` having been banned from the Community first. */
async function afterLeaving(s, how, gone) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  // ann, who runs the Community, may take waves out of it as this wave's admin.
  ok(await s.api('PUT', `/api/waves/${g.wave}/roles/ann`, { token: tk.bob, body: { role: 'admin' } }));
  ok(await s.api('GET', `/api/waves/${g.wave}`, { token: tk.ann }));
  for (const id of gone) await ban(s, tk, g, id);
  ok(await OUT[how](s, tk, g));
  assert.deepEqual(s.sql('SELECT privacy, channel_id FROM waves WHERE id = ?', g.wave)[0], { privacy: 'private', channel_id: null });
  const reads = {};
  for (const id of ['bob', 'cat', 'dan']) reads[id] = (await s.api('GET', `/api/waves/${g.wave}`, { token: tk[id] })).status;
  const says = (await s.api('POST', '/api/pings', { token: tk.cat, body: { wave_id: g.wave, content: 'back' } })).status;
  return { reads, says };
}
for (const how of Object.keys(OUT)) {
  test(`[016] a public wave ${how} doesn't let a banned person back in`, T, async (t) => {
    const { reads, says } = await afterLeaving(await startServer(t), how, ['cat']);
    assert.deepEqual(reads, { bob: 200, cat: 403, dan: 200 });
    assert.equal(says, 403);
  });
}
test('[016] not even the person who started it', T, async (t) => {
  const { reads } = await afterLeaving(await startServer(t), 'its channel deleted', ['bob']);
  assert.deepEqual(reads, { bob: 403, cat: 200, dan: 200 });
});
test('[016] counterfactual: kept as they are, the rows let them both back in', T, async (t) => {
  const s = await startServer(t, { patch: [swap('    const reads = (uid) => db.channelWaveVisible(wave, uid) !== false;\n', '    const reads = () => true;\n')] });
  const { reads, says } = await afterLeaving(s, 'its channel deleted', ['bob', 'cat']);
  assert.deepEqual(reads, { bob: 200, cat: 200, dan: 200 });
  assert.ok(says < 300, `${says}`);
});

test('[016] someone who lost the channel but not the Community isn\'t let back in either', T, async (t) => {
  const s = await startServer(t);
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  ok(await s.api('PATCH', `/api/communities/${g.community}/channels/${g.channel}`, { token: tk.ann, body: { visibility: 'restricted' } }));
  assert.equal((await s.api('GET', `/api/waves/${g.wave}`, { token: tk.cat })).status, 403);
  ok(await OUT['its channel deleted'](s, tk, g));
  assert.equal((await s.api('GET', `/api/waves/${g.wave}`, { token: tk.cat })).status, 403);
});

/** dan reads a narrowed wave through a role, and is its moderator. The role stays behind when it is moved out. */
async function staffLeftBehind(s) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  const { role } = ok(await s.api('POST', `/api/communities/${g.community}/roles`, { token: tk.ann, body: { name: 'Stage crew', priority: 150, permissions: [] } }));
  ok(await s.api('PUT', `/api/communities/${g.community}/members/dan/roles/${role.id}`, { token: tk.ann }));
  ok(await s.api('PUT', `/api/waves/${g.wave}/audience`, { token: tk.ann, body: { mode: 'only', userIds: ['bob'], roleIds: [role.id] } }));
  for (const [id, as] of [['ann', 'admin'], ['dan', 'moderator']]) ok(await s.api('PUT', `/api/waves/${g.wave}/roles/${id}`, { token: tk.bob, body: { role: as } }));
  ok(await OUT['moved out'](s, tk, g));
  assert.equal((await s.api('GET', `/api/waves/${g.wave}`, { token: tk.dan })).status, 403);
  return ok(await s.api('GET', `/api/waves/${g.wave}/roles`, { token: tk.bob })).staff.map(m => m.userId).sort();
}
test('[016] staff a wave leaves behind stop being its staff', T, async (t) => {
  assert.deepEqual(await staffLeftBehind(await startServer(t)), ['ann', 'bob']);
});

// ------------------------------------- r1 F-01 putting a wave in a Community

const READS_IT = swap('return canAccessWaveFromCache(wave.id, userId) && canManageWave(wave, userId);', 'return canManageWave(wave, userId);');
const OWNERS = swap('if (!fromCommunity && !isWaveOwner(wave, req.user.userId)', 'if (false');

/** Three waves of bob's with cat in them: staff is in the second, and the third is everyone's. */
const bobsWaves = (db) => ({
  private: db.createWave({ title: 'Ours', createdBy: 'bob', participants: ['cat'] }).id,
  withStaff: db.createWave({ title: 'Ours and staff', createdBy: 'bob', participants: ['cat', 'staff'] }).id,
  public: db.createWave({ title: 'Everyone', privacy: 'public', createdBy: 'bob', participants: ['cat'] }).id,
});
/** What `who` is told on filing one of them into a Community of their own. */
async function fileBobsWave(s, who, which = 'private') {
  const token = await s.login(who);
  const wave = s.seeded[which];
  assert.equal((await s.api('GET', `/api/waves/${wave}`, { token })).status, who !== 'bob' && which === 'private' ? 403 : 200, 'whether they can read it');
  const community = ok(await s.api('POST', '/api/communities', { token, body: { name: `Of ${who}` } })).community.id;
  const channel = ok(await s.api('POST', `/api/communities/${community}/channels`, { token, body: { name: 'general' } })).channel.id;
  const res = await s.api('PUT', `/api/communities/${community}/channels/${channel}/waves/${wave}`, { token, body: { inviteOutsiders: true } });
  return { status: res.status, code: res.body.code, filed: s.sql('SELECT channel_id FROM waves WHERE id = ?', wave)[0].channel_id === channel };
}
const FILED = { status: 200, code: undefined, filed: true };

for (const who of ['staff', 'chief']) {
  test(`[r1 F-01] ${who === 'staff' ? 'a server moderator' : 'a server admin'} can't file a wave they can't read`, T, async (t) => {
    assert.deepEqual(await fileBobsWave(await startServer(t, { seed: bobsWaves }), who), { status: 403, code: undefined, filed: false });
  });
}
test('[r1 F-01] nor a private one they are in but didn\'t start', T, async (t) => {
  const s = await startServer(t, { seed: bobsWaves });
  assert.deepEqual(await fileBobsWave(s, 'staff', 'withStaff'), { status: 403, code: 'OWNER_ONLY', filed: false });
});
test('[r1 F-01] its owner can, and server staff can file a wave that is open to everyone', T, async (t) => {
  const s = await startServer(t, { seed: bobsWaves });
  assert.deepEqual(await fileBobsWave(s, 'bob'), FILED);
  assert.deepEqual(await fileBobsWave(s, 'staff', 'public'), FILED);
});
test('[r1 F-01] counterfactual: server rank alone files it', T, async (t) => {
  assert.deepEqual(await fileBobsWave(await startServer(t, { seed: bobsWaves, patch: [READS_IT, OWNERS] }), 'staff'), FILED);
});
test('[r1 F-01] counterfactual: without the owner\'s say, someone in it files it', T, async (t) => {
  assert.deepEqual(await fileBobsWave(await startServer(t, { seed: bobsWaves, patch: [OWNERS] }), 'staff', 'withStaff'), FILED);
});

/** staff moderates the server and ann's Community. Moving a wave between its channels, and taking out one narrowed to bob. */
async function moveInCommunity(s) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan', 'staff');
  const g = await guild(s, tk);
  ok(await s.api('POST', `/api/communities/${g.community}/members`, { token: tk.ann, body: { userId: 'staff', handle: 'staff' } }));
  const moderator = s.sql("SELECT id FROM community_roles WHERE community_id = ? AND lower(name) = 'moderator'", g.community)[0].id;
  ok(await s.api('PUT', `/api/communities/${g.community}/members/staff/roles/${moderator}`, { token: tk.ann }));
  const second = ok(await s.api('POST', `/api/communities/${g.community}/channels`, { token: tk.ann, body: { name: 'second' } })).channel.id;
  const url = (channel) => `/api/communities/${g.community}/channels/${channel}/waves/${g.wave}`;
  const moved = (await s.api('PUT', url(second), { token: tk.staff })).status;
  ok(await s.api('PUT', `/api/waves/${g.wave}/audience`, { token: tk.ann, body: { mode: 'only', userIds: ['bob'], roleIds: [] } }));
  assert.equal((await s.api('GET', `/api/waves/${g.wave}`, { token: tk.staff })).status, 403);
  return { moved, takenOut: (await s.api('DELETE', url(second), { token: tk.staff })).status };
}
test('[r1 F-01] staff move waves about in their Community, but don\'t take out one they can\'t read', T, async (t) => {
  assert.deepEqual(await moveInCommunity(await startServer(t)), { moved: 200, takenOut: 403 });
});
test('[r1 F-01] counterfactual: by rank alone they take it out', T, async (t) => {
  assert.deepEqual(await moveInCommunity(await startServer(t, { patch: [READS_IT] })), { moved: 200, takenOut: 200 });
});

/** `who` moves a public wave of ann's Community, by `maker`, straight into one of their own. Who reads it then? */
async function takeAcross(s, who, maker) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan', 'staff');
  const g = await guild(s, tk);
  if (who === 'staff') ok(await s.api('POST', `/api/communities/${g.community}/members`, { token: tk.ann, body: { userId: 'staff', handle: 'staff' } }));
  const made = ok(await s.api('POST', '/api/waves', { token: tk[maker], body: { title: 'Theirs', privacy: 'public', channelId: g.channel } }));
  const wave = made.id || made.wave.id;
  const own = ok(await s.api('POST', '/api/communities', { token: tk[who], body: { name: `Of ${who}` } })).community.id;
  const channel = ok(await s.api('POST', `/api/communities/${own}/channels`, { token: tk[who], body: { name: 'general' } })).channel.id;
  const res = await s.api('PUT', `/api/communities/${own}/channels/${channel}/waves/${wave}`, { token: tk[who], body: { inviteOutsiders: true } });
  return { status: res.status, code: res.body.code, ann: (await s.api('GET', `/api/waves/${wave}`, { token: tk.ann })).status };
}
const ACROSS = swap('if (fromCommunity && fromCommunity !== req.params.id) {', 'if (false) {');
const LEAVING = swap('if (fromCommunity && fromChannel.id !== req.params.channelId', 'if (false');
for (const [who, maker, name] of [['staff', 'ann', 'a server moderator who is only a member'], ['bob', 'bob', 'the member who started it']]) {
  test(`[r2 R2-01] ${name} can't move a wave straight into another Community`, T, async (t) => {
    assert.deepEqual(await takeAcross(await startServer(t), who, maker), { status: 409, code: 'IN_OTHER_COMMUNITY', ann: 200 });
  });
  test(`[r2 R2-01] counterfactual: ${name} takes it from the Community`, T, async (t) => {
    assert.deepEqual(await takeAcross(await startServer(t, { patch: [ACROSS, LEAVING, OWNERS] }), who, maker), { status: 200, code: undefined, ann: 403 });
  });
}

/** Members may not move waves out of the first channel. bob tries with the one he started there. */
async function leaveLockedChannel(s) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  const second = ok(await s.api('POST', `/api/communities/${g.community}/channels`, { token: tk.ann, body: { name: 'second' } })).channel.id;
  const move = async (from, to) => (await s.api('PUT', `/api/communities/${g.community}/channels/${to}/waves/${g.wave}`, { token: tk.bob })).status;
  const open = [await move(g.channel, second), await move(second, g.channel)];
  const member = s.sql("SELECT id FROM community_roles WHERE community_id = ? AND lower(name) = 'member'", g.community)[0].id;
  ok(await s.api('PUT', `/api/communities/${g.community}/channels/${g.channel}/roles/${member}`, { token: tk.ann, body: { allow: [], deny: ['channel.move_wave'] } }));
  return { open, locked: await move(g.channel, second) };
}
test('[r2 R2-01] a wave leaves a channel only with what the channel asks for that', T, async (t) => {
  assert.deepEqual(await leaveLockedChannel(await startServer(t)), { open: [200, 200], locked: 403 });
});
test('[r2 R2-01] counterfactual: only the channel it goes to is asked', T, async (t) => {
  assert.deepEqual(await leaveLockedChannel(await startServer(t, { patch: [LEAVING] })), { open: [200, 200], locked: 200 });
});

// ------------------------------------------- r1 F-02 birthdays on the crawl bar

const birthdays = (db) => {
  const set = (id, shown, status = 'active') => db.db.prepare('UPDATE users SET birthday = ?, birthday_visibility = ?, account_status = ? WHERE id = ?').run(day().slice(5), shown, status, id);
  set('ann', 'contacts'); set('bob', 'everyone'); set('dan', 'everyone', 'banned'); set('staff', 'everyone', 'disabled'); set('chief', 'hidden');
};
const wished = async (s) => ok(await s.api('GET', '/api/alerts/active', { token: await s.login('cat') })).alerts
  .map(a => /^Happy Birthday @(\w+)!$/.exec(a.title)?.[1]).filter(Boolean).sort();
test('[r1 F-02] the crawl bar wishes a happy birthday only to people who show theirs to everyone', T, async (t) => {
  assert.deepEqual(await wished(await startServer(t, { seed: birthdays })), ['bob']);
});
test('[r1 F-02] counterfactual: anyone not hiding it, banned or not', T, async (t) => {
  const s = await startServer(t, { seed: birthdays, patchDb: [swap("birthday_visibility = 'everyone' AND COALESCE(account_status, 'active') = 'active'", "birthday_visibility != 'hidden'")] });
  assert.deepEqual(await wished(s), ['ann', 'bob', 'dan', 'staff']);
});

// ------------------------------ r1 F-03 followers of a wave taken off the portal

const WAVES = ['Open', 'Taken off', 'Events off'];
/** One confirmed follower of three waves: on the public pages, taken off them, and on them without events. */
const followed = (db) => {
  const { follower } = db.createOrGetFollower({ name: 'Fan', email: 'fan@example.test', frequency: 'immediate' });
  db.db.prepare('UPDATE followers SET verified_at = ?').run(now());
  const waves = Object.fromEntries(WAVES.map((title, i) => {
    const { id } = db.createWave({ title, privacy: 'public', createdBy: 'bob' });
    if (title !== 'Taken off') { db.addWaveToPortal(id, title, 'chief'); db.updatePortalWave(id, { slug: `w${i}`, eventsEnabled: title === 'Open' }); }
    db.subscribeFollowerToWave(follower.id, id);
    return [title, id];
  }));
  db.updateInstanceConfig({ features: { publicPortal: true, calendar: true } });
  return { waves, follower: follower.id };
};
const waiting = (s) => s.sql('SELECT title FROM follower_digest_queue WHERE sent_at IS NULL').map(r => r.title).sort();
async function eventInEach(s) {
  const token = await s.login('bob');
  for (const title of WAVES) ok(await addEvent(s, token, { title: `In ${title}`, scope: 'wave', waveId: s.seeded.waves[title] }));
  return waiting(s);
}
const PUBLISHED = swap('if (isEventPubliclyPublished(event)) db.enqueueForWaveFollowers({', 'db.enqueueForWaveFollowers({');
test('[r1 F-03] followers without an account hear only of events on a public page', T, async (t) => {
  assert.deepEqual(await eventInEach(await startServer(t, { seed: followed })), ['In Open']);
});
test('[r1 F-03] counterfactual: unasked, they hear of a wave\'s events after it is taken off', T, async (t) => {
  assert.deepEqual(await eventInEach(await startServer(t, { seed: followed, patch: [PUBLISHED] })), ['In Events off', 'In Open', 'In Taken off']);
});

/** What the digest sends, out of what was queued while everything was public. */
async function digest(t, patch = []) {
  const seed = (db) => {
    const made = followed(db);
    const sealed = db.createWave({ title: 'Sealed since', privacy: 'public', createdBy: 'bob' }).id;
    db.addWaveToPortal(sealed, 'Sealed since', 'chief'); db.updatePortalWave(sealed, { slug: 'sealed', eventsEnabled: true });
    db.subscribeFollowerToWave(made.follower, sealed);
    made.waves['Sealed since'] = sealed;
    for (const title of Object.keys(made.waves)) {
      const waveId = made.waves[title];
      const event = db.createEvent({ title: `Event: ${title}`, eventDate: day(3), scope: 'wave', waveId, createdBy: 'bob' });
      const [kept, removed] = ['kept', 'removed'].map(n => db.createPing({ waveId, authorId: 'bob', content: `${n}: ${title}`, privacy: 'private' }));
      db.enqueueForWaveFollowers({ waveId, kind: 'event', refId: event.id, title: event.title });
      for (const p of [kept, removed]) db.enqueueForWaveFollowers({ waveId, kind: 'announcement', refId: p.id, title, summary: p.content });
      db.deletePing(removed.id, 'bob');
    }
    db.db.prepare('UPDATE waves SET encrypted = 1 WHERE id = ?').run(sealed);
    return made;
  };
  const s = await startServer(t, { seed, patch: [
    // The mail is written to the log instead of sent, and the sweep doesn't wait five minutes.
    swap('async function processFollowerDigests() {\n    try {\n      const emailService = getEmailService();', "async function processFollowerDigests() {\n    try {\n      const emailService = { isConfigured: () => true, sendEmail: async (m) => console.log('MAIL=' + JSON.stringify(m)) };"),
    swap('const DIGEST_SWEEP_INTERVAL = 5 * 60 * 1000;', 'const DIGEST_SWEEP_INTERVAL = 200;'),
    ...patch,
  ] });
  for (const until = Date.now() + 10000; !/MAIL=.*\n/.test(s.output()) || waiting(s).length;) {
    assert.ok(Date.now() < until, 'no digest was sent');
    await new Promise(r => setTimeout(r, 50));
  }
  const { text } = JSON.parse(/MAIL=(.*)\n/.exec(s.output())[1]);
  return text.split('\n').filter(l => l.startsWith('  • ')).map(l => l.slice(4)).sort();
}
test('[r1 F-03] nor does a digest send what stopped being public while it waited', T, async (t) => {
  assert.deepEqual(await digest(t), ['Event: Open', 'kept: Events off', 'kept: Open']);
});
test('[r1 F-03] counterfactual: unasked, all of it goes out', T, async (t) => {
  assert.equal((await digest(t, [swap('waiting.filter(digestItemStillPublic)', 'waiting')])).length, 12);
});

/** What a follower's own page names, with the portal on and then off. */
async function followerPage(s) {
  const token = 'c'.repeat(48);
  s.sql('UPDATE followers SET unsubscribe_token_hash = ?', require('node:crypto').createHash('sha256').update(token).digest('hex'));
  const page = async () => ok(await s.api('GET', `/api/public/follow/manage?token=${token}`)).following.sort();
  const on = await page();
  const chief = await s.login('chief');
  const { stepUpToken } = ok(await s.api('POST', '/api/auth/step-up', { token: chief, body: { password: PASSWORD } }));
  ok(await s.api('PUT', '/api/admin/instance-config', { token: chief, stepUp: stepUpToken, body: { features: { publicPortal: false } } }));
  return { on, off: await page() };
}
test('[r2 R2-02] a follower\'s page names only waves on the portal, and none while it is off', T, async (t) => {
  assert.deepEqual(await followerPage(await startServer(t, { seed: followed })), { on: ['Events off', 'Open'], off: [] });
});
test('[r2 R2-02] counterfactual: unasked, it names them with the portal off', T, async (t) => {
  const s = await startServer(t, { seed: followed, patch: [swap("following: isFeatureEnabled('publicPortal') ? db.getFollowerSubscriptions(follower.id).map(w => w.title) : [],", 'following: db.getFollowerSubscriptions(follower.id).map(w => w.title),')] });
  assert.deepEqual(await followerPage(s), { on: ['Events off', 'Open'], off: ['Events off', 'Open'] });
});

// ------------------- an admin opens to others only a wave they can read

/** bob's wave and one chief is in too, and bob's again in each way it can be open already: set up while chief was in it. */
const openable = (db) => {
  const wave = (title, participants) => db.createWave({ title, createdBy: 'bob', participants }).id;
  const made = { theirs: wave('Theirs', ['cat']), ours: wave('Ours', ['cat', 'chief']), before: wave('Before', ['cat']) };
  db.addWaveToPortal(made.before, 'Before', 'chief');
  db.updateInstanceConfig({ features: { publicPortal: true, calendar: true } });
  made.hook = db.createWaveWebhook({ waveId: made.before, name: 'Old', url: 'http://localhost:9/old', createdBy: 'chief' }).id;
  db.updateWaveWebhook(made.hook, { enabled: false });
  made.bot = db.createBot({ name: 'Helper', description: '', ownerUserId: 'chief', apiKeyHash: 'x'.repeat(64) }).id;
  db.grantBotPermission(made.bot, made.before, 'chief', {});
  return made;
};
const said = (r) => (r.status < 300 ? 'done' : r.body.code || r.status);
/** What chief is told on opening `wave` in each of the three ways. */
async function openIt(s, token, wave) {
  const post = async (p, body) => said(await s.api('POST', p, { token, body }));
  return {
    bot: await post(`/api/admin/bots/${s.seeded.bot}/permissions`, { waveId: wave }),
    webhook: await post(`/api/waves/${wave}/webhooks`, { name: 'New', url: 'http://localhost:9/new' }),
    portal: await post('/api/admin/portal', { waveId: wave }),
  };
}
/** And on opening further one that was open already. */
async function openMore(s, token) {
  const { before, hook } = s.seeded;
  return {
    slug: said(await s.api('PATCH', `/api/admin/portal/${before}`, { token, body: { slug: 'before' } })),
    events: said(await s.api('PATCH', `/api/admin/portal/${before}`, { token, body: { eventsEnabled: true } })),
    webhookOn: said(await s.api('PUT', `/api/webhooks/${hook}`, { token, body: { enabled: true } })),
    webhookMore: said(await s.api('PUT', `/api/webhooks/${hook}`, { token, body: { enabled: false, includeEncrypted: true } })),
  };
}
const all = (o, v) => Object.fromEntries(Object.keys(o).map(k => [k, v]));
const picker = async (s, token) => ok(await s.api('GET', '/api/admin/portal/waves', { token })).waves.map(w => w.title).filter(x => ['Theirs', 'Ours', 'Before'].includes(x)).sort();

test('[admin] an admin publishes, or connects a webhook or a bot to, only a wave they can read', T, async (t) => {
  const s = await startServer(t, { seed: openable });
  const token = await s.login('chief');
  const theirs = await openIt(s, token, s.seeded.theirs);
  assert.deepEqual(theirs, all(theirs, 'NOT_IN_WAVE'));
  const ours = await openIt(s, token, s.seeded.ours);
  assert.deepEqual(ours, all(ours, 'done'));
  assert.deepEqual(await picker(s, token), ['Ours'], 'the waves the portal screen offers');
});
test('[admin] nor opens further one that is open already, but may close it', T, async (t) => {
  const s = await startServer(t, { seed: openable });
  const token = await s.login('chief');
  const more = await openMore(s, token);
  assert.deepEqual(more, all(more, 'NOT_IN_WAVE'));
  const { before, hook, bot } = s.seeded;
  s.sql('UPDATE wave_webhooks SET enabled = 1');
  s.sql("UPDATE portal_waves SET slug = 'before', events_enabled = 1");
  for (const [method, p, body] of [
    ['PATCH', `/api/admin/portal/${before}`, { label: 'Renamed', slug: 'before', eventsEnabled: true }], // nothing newly published
    ['PATCH', `/api/admin/portal/${before}`, { eventsEnabled: false, slug: null }],
    ['PUT', `/api/webhooks/${hook}`, { enabled: false }],
    ['DELETE', `/api/webhooks/${hook}`], ['DELETE', `/api/admin/portal/${before}`], ['DELETE', `/api/admin/bots/${bot}/permissions/${before}`],
  ]) assert.equal(said(await s.api(method, p, { token, body })), 'done', `${method} ${p}`);
});
test('[admin] counterfactual: by rank alone, all of it opens', T, async (t) => {
  const s = await startServer(t, { seed: openable, patch: [
    swap("  if (canAccessWaveFromCache(waveId, userId)) return false;\n  res.status(403).json({ error: `You can only ${what}", "  return false;\n  res.status(403).json({ error: `You can only ${what}"),
    swap('.all().filter(w => canAccessWaveFromCache(w.id, admin.id));', '.all();'),
  ] });
  const token = await s.login('chief');
  const theirs = await openIt(s, token, s.seeded.theirs);
  assert.deepEqual(theirs, all(theirs, 'done'));
  const more = await openMore(s, token);
  assert.deepEqual(more, all(more, 'done'));
  assert.deepEqual(await picker(s, token), ['Before', 'Ours', 'Theirs']);
});
