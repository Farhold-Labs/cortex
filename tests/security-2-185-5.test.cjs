'use strict';

// v2.185.5: findings NEON-014 and NEON-016 of the independent audit of
// 2026-12-24. Each group runs against a real server, then against a copy with
// that fix taken out, where the same check must come out the other way.
//
//   014  a wave's events are for people who can read the wave, now; and the
//        crawl bar announces only events that are everyone's
//   016  a public wave leaving its Community lets nobody back in
//
// Broadcasting only a wave you are in: tests/federation-audience.test.cjs.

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
      WAVE_PARTICIPATION_KEY: 'a'.repeat(64),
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
