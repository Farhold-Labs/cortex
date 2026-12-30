'use strict';

// v2.185.10: finding NEON-023 of the independent audit of 2026-12-24. The PIN
// of hidden waves was asked for by their list and nothing else. Against a real
// server, for a wave ann has hidden:
//   - nothing of it is given to a login that hasn't entered the PIN: not by its
//     id, its messages, search, the video feed, the archive or a live update;
//   - the PIN can't be guessed at will, replaced without the old one or the
//     password, or read back;
//   - entering it opens hidden waves for that login only, while they are used.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, swap, T, root, PASSWORD } = require('./lib/batch-2-185-9.cjs');
const WebSocket = createRequire(path.join(root, 'server/package.json'))('ws');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hash = (pin) => crypto.createHash('sha256').update(pin).digest('hex');
const PIN = hash('4711');
const WORD = 'heliotrope';

const seed = (db) => {
  const wave = (title) => db.createWave({ title, createdBy: 'ann', participants: ['bob'], privacy: 'private' }).id;
  const ids = { hidden: wave('Hidden one'), open: wave('Open one') };
  for (const [k, id] of Object.entries(ids)) {
    ids[`${k}Ping`] = db.createPing({ waveId: id, authorId: 'bob', content: `${WORD} in ${k}` }).id;
    const video = db.createPing({ waveId: id, authorId: 'bob', content: 'a film' }).id;
    db.db.prepare("UPDATE pings SET media_type = 'video', media_url = '/uploads/x.mp4', media_duration = 5 WHERE id = ?").run(video);
  }
  return ids;
};
/** ann's wave hidden, a PIN set, and a login of hers that hasn't entered it. */
async function hiddenWave(t, options = {}) {
  const s = await startServer(t, { ...options, seed });
  const v = { ...s.seeded, s, ann: await s.login('ann'), bob: await s.login('bob') };
  assert.equal((await s.api('POST', '/api/user/ghost-pin', { token: v.ann, body: { pinHash: PIN } })).status, 200);
  assert.equal((await s.api('POST', `/api/waves/${v.hidden}/hide`, { token: v.ann, body: { hidden: true } })).status, 200);
  v.enter = (token, pinHash = PIN) => s.api('POST', '/api/user/ghost-verify', { token, body: { pinHash } });
  v.get = async (p, token = v.ann) => s.api('GET', p, { token });
  return v;
}
/** What ann's login is given: { opens, messages, one, search, feed }. */
async function given(v) {
  const ok = async (p) => (await v.get(p)).status === 200;
  const names = (rows, key) => rows.map(r => r[key]);
  return {
    opens: await ok(`/api/waves/${v.hidden}`),
    messages: await ok(`/api/waves/${v.hidden}/messages`),
    pings: await ok(`/api/waves/${v.hidden}/pings`),
    one: await ok(`/api/pings/${v.hiddenPing}`),
    search: names((await v.get(`/api/search?q=${WORD}`)).body.results, 'waveId').includes(v.hidden),
    feed: JSON.stringify((await v.get('/api/feed/videos')).body).includes(v.hidden),
  };
}
const NOTHING = { opens: false, messages: false, pings: false, one: false, search: false, feed: false };

test('nothing of a hidden wave is given before the PIN', T, async (t) => {
  const v = await hiddenWave(t);
  assert.deepEqual(await given(v), NOTHING);
  assert.equal((await v.get(`/api/waves/${v.hidden}`)).body.code, 'GHOST_LOCKED');
  // Nor by writing the address another way.
  for (const p of [`/API/Waves/${v.hidden}`, `/api/waves/${v.hidden}/`, `/api/waves/${encodeURIComponent(v.hidden).replace('-', '%2D')}`]) assert.equal((await v.get(p)).status, 403, p);
  assert.equal((await v.s.api('POST', `/api/waves/${v.hidden}/hide`, { token: v.ann, body: { hidden: false } })).status, 403, 'nor revealed again');
  // Everything else is as it was, for ann and for bob, who hid nothing.
  assert.equal((await v.get(`/api/waves/${v.open}`)).body.is_hidden, false);
  assert.ok((await v.get(`/api/search?q=${WORD}`)).body.results.some(r => r.waveId === v.open));
  assert.ok(JSON.stringify((await v.get('/api/feed/videos')).body).includes(v.open));
  assert.equal((await v.get(`/api/waves/${v.hidden}`, v.bob)).status, 200);
  assert.ok((await v.get(`/api/search?q=${WORD}`, v.bob)).body.results.some(r => r.waveId === v.hidden));
  // Its keys are looked after in the background.
  assert.notEqual((await v.get(`/api/waves/${v.hidden}/keys/all`)).body?.code, 'GHOST_LOCKED');
});
test('counterfactual: with the check at the list only, all of it is', T, async (t) => {
  const v = await hiddenWave(t, { patch: { 'server.js': [
    swap('    if (hiddenFromLogin(req)) {', '    if (false) {'),
    swap('    if (result.waveId !== opened && isHiddenFor(req.user.userId, result.waveId)) return false;\n', ''),
    swap('{ skipWave: (id) => isHiddenFor(userId, id) }', '{}')] } });
  assert.deepEqual(await given(v), { opens: true, messages: true, pings: true, one: true, search: true, feed: true });
});

test('the PIN opens them for that login, and only while used', T, async (t) => {
  const v = await hiddenWave(t, { patch: { 'server.js': [swap('new GhostUnlocks()', 'new GhostUnlocks({ idleMs: 2500 })')] } });
  const other = await v.s.login('ann');
  assert.equal((await v.enter(v.ann)).status, 200);
  assert.equal((await v.get(`/api/waves/${v.hidden}`)).body.is_hidden, true);
  assert.deepEqual((await v.get('/api/waves?hidden=true')).body.map(w => w.id), [v.hidden]);
  assert.equal((await v.get(`/api/waves/${v.hidden}`, other)).status, 403, 'not on her other device');
  assert.equal((await v.get('/api/waves?hidden=true', other)).status, 403);
  // A search of that wave, and no other, finds what is in it.
  assert.equal((await v.get(`/api/search?q=${WORD}&wave=${v.hidden}`)).body.results.length, 1);
  assert.ok(!(await v.get(`/api/search?q=${WORD}`)).body.results.some(r => r.waveId === v.hidden));
  // Reading keeps it open past the limit; leaving it alone doesn't.
  for (let i = 0; i < 4; i++) { await sleep(1000); assert.equal((await v.get(`/api/waves/${v.hidden}`)).status, 200, `after ${i + 1} s`); }
  await sleep(2700);
  assert.equal((await v.get(`/api/waves/${v.hidden}`)).status, 403);
  // Open again, it can be revealed, and is an ordinary wave.
  await v.enter(v.ann);
  assert.equal((await v.s.api('POST', `/api/waves/${v.hidden}/hide`, { token: v.ann, body: { hidden: false } })).status, 200);
  assert.equal((await v.get(`/api/waves/${v.hidden}`, other)).status, 200);
});

test('an archived wave that is hidden isn\'t in the archive', T, async (t) => {
  const v = await hiddenWave(t);
  await v.enter(v.ann);
  assert.equal((await v.s.api('POST', `/api/waves/${v.hidden}/archive`, { token: v.ann, body: { archived: true } })).status, 200);
  assert.equal((await v.s.api('POST', `/api/waves/${v.open}/archive`, { token: v.ann, body: { archived: true } })).status, 200);
  for (const more of ['', '&minimal=true']) assert.deepEqual((await v.get(`/api/waves?archived=true${more}`)).body.map(w => w.id), [v.open]);
});

/** What ann's socket is sent when bob writes in each wave: the waves it hears of. */
async function hears(v, { enter = false } = {}) {
  if (enter) await v.enter(v.ann);
  const ws = new WebSocket(`ws://${v.s.host}`); const got = []; t_ws.push(ws);
  ws.on('message', d => got.push(JSON.parse(d.toString())));
  await new Promise(r => ws.on('open', r)); ws.send(JSON.stringify({ type: 'auth', token: v.ann }));
  const end = Date.now() + 5000; while (!got.some(m => m.type === 'auth_success')) { assert.ok(Date.now() < end); await sleep(20); }
  for (const id of [v.hidden, v.open]) assert.ok((await v.s.api('POST', '/api/pings', { token: v.bob, body: { wave_id: id, waveId: id, content: `news of ${id}` } })).status < 300);
  await sleep(300); ws.terminate();
  const text = JSON.stringify(got);
  return { hidden: text.includes(`news of ${v.hidden}`), open: text.includes(`news of ${v.open}`) };
}
const t_ws = [];
test.after(() => t_ws.forEach(w => w.terminate()));
test('nor is it sent as it happens, until the PIN is entered', T, async (t) => {
  const v = await hiddenWave(t);
  assert.deepEqual(await hears(v), { hidden: false, open: true });
  assert.deepEqual(await hears(v, { enter: true }), { hidden: true, open: true });
});
test('counterfactual: it was', T, async (t) => {
  const v = await hiddenWave(t, { patch: { 'server.js': [swap("  return !isHiddenFor(userId, waveId) || ghostUnlocks.isOpen(ws.loginKey) ||", '  return true ||')] } });
  assert.equal((await hears(v)).hidden, true);
});

test('the PIN can be tried ten times in a quarter of an hour', T, async (t) => {
  const v = await hiddenWave(t);
  const tries = []; for (let i = 0; i < 12; i++) tries.push((await v.enter(v.ann, hash(`0${i}`))).status);
  assert.deepEqual(tries, [...Array(10).fill(403), 429, 429]);
  assert.equal((await v.enter(await v.s.login('ann'))).status, 429, 'for the account, not one login');
  assert.equal((await v.get(`/api/waves/${v.open}`)).status, 200, 'and nothing else stops');
});
test('counterfactual: with no limit, for ever', T, async (t) => {
  const v = await hiddenWave(t, { patch: { 'server.js': [swap("app.post('/api/user/ghost-verify', authenticateToken, ghostPinLimiter,", "app.post('/api/user/ghost-verify', authenticateToken,")] } });
  for (let i = 0; i < 12; i++) assert.equal((await v.enter(v.ann, hash(`0${i}`))).status, 403);
});

test('a new PIN takes the old one or the password', T, async (t) => {
  const v = await hiddenWave(t);
  const set = (body, headers = {}, token = v.ann) => v.s.api('POST', '/api/user/ghost-pin', { token, body, headers });
  const NEXT = hash('0815');
  assert.equal((await set({ pinHash: NEXT })).body.code, 'STEP_UP_REQUIRED');
  assert.equal((await set({ pinHash: NEXT, currentPinHash: hash('1') })).body.code, 'STEP_UP_REQUIRED');
  assert.equal((await v.enter(v.ann)).status, 200, 'the old one still works');
  assert.equal((await set({ pinHash: NEXT, currentPinHash: PIN })).status, 200);
  assert.equal((await v.get(`/api/waves/${v.hidden}`)).status, 403, 'what was open is closed');
  const proof = (await v.s.api('POST', '/api/auth/step-up', { token: v.ann, body: { password: PASSWORD } })).body.stepUpToken;
  assert.ok(proof);
  assert.equal((await set({ pinHash: PIN }, { 'X-Step-Up-Token': proof })).status, 200);
  assert.equal((await v.enter(v.ann)).status, 200);
  // Something hidden before there was a PIN.
  assert.equal((await v.s.api('POST', `/api/waves/${v.open}/hide`, { token: v.bob, body: { hidden: true } })).status, 200);
  assert.equal((await set({ pinHash: NEXT }, {}, v.bob)).body.code, 'STEP_UP_REQUIRED');
});
test('counterfactual: anyone at the device could set their own', T, async (t) => {
  const v = await hiddenWave(t, { patch: { 'server.js': [swap("    if (inUse && !stepUpProven(req)", "    if (false && !stepUpProven(req)")] } });
  assert.equal((await v.s.api('POST', '/api/user/ghost-pin', { token: v.ann, body: { pinHash: hash('0815') } })).status, 200);
});

test('the PIN is stored with a salted hash and never sent back', T, async (t) => {
  const older = (db) => { const ids = seed(db); db.updateUserPreferences('cat', { ghostPinHash: PIN, theme: 'firefly' }); return ids; };
  const s = await startServer(t, { seed: older });
  const stored = (id) => JSON.parse(s.sql('SELECT preferences AS p FROM users WHERE id = ?', id)[0].p).ghostPinHash;
  const end = Date.now() + 8000; while (stored('cat') === PIN) { assert.ok(Date.now() < end, 'an old one is converted at start'); await sleep(50); }
  assert.match(stored('cat'), /^scrypt\$/);
  const login = await s.api('POST', '/api/auth/login', { body: { handle: 'cat', password: PASSWORD } });
  const cat = login.body.token;
  assert.equal((await s.api('POST', '/api/user/ghost-verify', { token: cat, body: { pinHash: PIN } })).status, 200, 'and works as before');
  const seen = [login, await s.api('GET', '/api/auth/me', { token: cat }), await s.api('PUT', '/api/profile/preferences', { token: cat, body: { theme: 'firefly' } })];
  for (const r of seen) { assert.equal(r.status, 200); assert.doesNotMatch(r.text, /ghostPin|scrypt/); }
  assert.match(stored('cat'), /^scrypt\$/, 'saving other settings keeps it');
  const lib = await import('../server/lib/ghost-pin.js');
  const a = await lib.hashPin(PIN); assert.notEqual(a, await lib.hashPin(PIN));
  assert.deepEqual([await lib.pinMatches(a, PIN), await lib.pinMatches(a, PIN.toUpperCase()), await lib.pinMatches(a, hash('1')), await lib.pinMatches(a, 'x'), await lib.pinMatches(PIN, PIN), await lib.pinMatches('scrypt$', PIN), await lib.pinMatches(null, PIN)], [true, true, false, false, true, false, false]);
});

test('a search leaves out what someone you blocked wrote', T, async (t) => {
  const s = await startServer(t, { seed }); const ann = await s.login('ann');
  const found = async () => (await s.api('GET', `/api/search?q=${WORD}`, { token: ann })).body.results.length;
  assert.equal(await found(), 2);
  assert.ok((await s.api('POST', '/api/users/bob/block', { token: ann })).status < 300);
  assert.equal(await found(), 0);
});
