'use strict';

// v2.185.10: finding NEON-023 of the independent audit of 2026-12-24. The PIN
// of hidden waves was asked for by their list and nothing else. Against a real
// server, for a wave ann has hidden:
//   - nothing of it is given to a login that hasn't entered the PIN: not by its
//     id, its messages, search, the video feed, the archive or a live update;
//     Nor by anything else that belongs to it, reading or writing (round 2);
//   - the PIN can't be guessed at will, replaced without the old one or the
//     password, or read back;
//   - entering it opens hidden waves for that login only, while they are used.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, swap, swapAll, T, root, PASSWORD } = require('./lib/batch-2-185-9.cjs');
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

// ---------------------------------------------------------------------------
// Everything else a wave has an address by, or is named in (review round 2)

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const RANGE = `from=${day(0)}&to=${day(60)}`;
const seedMore = (db) => {
  const ids = seed(db);
  const own = { hidden: ids.hidden, open: ids.open };
  for (const [k, waveId] of Object.entries(own)) {
    db.createPing({ waveId, authorId: 'ann', content: `ann wrote in ${k}` });
    ids[`${k}Event`] = db.createEvent({ title: `Meet in ${k}`, eventDate: day(9), createdBy: 'bob', scope: 'wave', waveId, rsvpEnabled: true }).id;
    ids[`${k}Broadcast`] = db.createBroadcast({ waveId, title: `Live in ${k}`, createdBy: 'bob' }).id;
    ids[`${k}Webhook`] = db.createWaveWebhook({ waveId, name: k, url: 'https://hooks.example.test/x', createdBy: 'ann' }).id;
    ids[`${k}Hook`] = db.createIncomingWebhook(waveId, 'ann', k).id;
    db.createWatchParty({ waveId, hostUserId: 'bob', connectionId: 'c', itemId: 'i', mediaTitle: `Film in ${k}`, mediaType: 'Movie' });
    db.createNotification({ userId: 'ann', type: 'reply', waveId, actorId: 'bob', title: `bob in ${k}`, body: `words in ${k}`, preview: `more in ${k}` });
  }
  db.updateInstanceConfig({ features: { broadcasts: true } }, 'adm');
  db.db.prepare("INSERT INTO calendar_feed_tokens (id, user_id, token_hash, created_at) VALUES ('f', 'ann', ?, ?)").run(hash('feed-token-for-ann'), day(0));
  return ids;
};
/** What a login of ann's gets of `k` ('hidden' or 'open') by every other way: { name: whether it does }. */
async function otherWays(v, k, token = v.ann) {
  const s = v.s; const wave = v[k]; const event = v[`${k}Event`];
  const says = (r) => r.status < 300 && r.text.includes(`in ${k}`);
  const get = async (p) => says(await s.api('GET', p, { token }));
  const done = async (method, p, body) => { const r = await s.api(method, p, { token, body }); assert.notEqual(r.status, 404, p); return r.body?.code !== 'GHOST_LOCKED'; };
  return {
    calendar: await get(`/api/events?${RANGE}`), waveEvents: await get(`/api/events/wave/${wave}`), event: await get(`/api/events/${event}`),
    ics: (await s.api('GET', `/api/events/${event}/ics`, { token })).status === 200,
    rsvp: await done('POST', `/api/events/${event}/rsvp`, { status: 'yes' }),
    newEvent: await done('POST', '/api/events', { title: 'x', eventDate: day(3), scope: 'wave', waveId: wave }),
    parties: await get('/api/jellyfin/watch-parties/active'), party: await get(`/api/watch-parties/${wave}`),
    broadcast: await done('GET', `/api/broadcasts/${v[`${k}Broadcast`]}`),
    webhook: await done('PUT', `/api/webhooks/${v[`${k}Webhook`]}`, { name: 'y' }),
    writeList: await done('POST', '/api/pings', { wave_id: [wave], content: 'posted' }),
    notices: await get('/api/notifications'),
    share: await (async () => { const r = await s.api('GET', `/api/share/${v[`${k}Ping`]}`, { token }); return r.text.includes(k === 'open' ? 'Open one' : 'Hidden one'); })(),
    hook: await done('DELETE', `/api/incoming-webhooks/${v[`${k}Hook`]}`),
    write: await done('POST', '/api/pings', { wave_id: wave, content: 'posted' }), writeOld: await done('POST', '/api/messages', { thread_id: wave, wave_id: wave, content: 'posted' }),
  };
}
const every = (o, value) => assert.deepEqual(o, Object.fromEntries(Object.keys(o).map(n => [n, value])));
const more = async (t, patch) => {
  const s = await startServer(t, { seed: seedMore, ...(patch ? { patch } : {}) });
  const v = { ...s.seeded, s, ann: await s.login('ann') };
  assert.equal((await s.api('POST', '/api/user/ghost-pin', { token: v.ann, body: { pinHash: PIN } })).status, 200);
  assert.equal((await s.api('POST', `/api/waves/${v.hidden}/hide`, { token: v.ann, body: { hidden: true } })).status, 200);
  return v;
};
test('nor by anything of the wave that has an address of its own, or a list across waves', T, async (t) => {
  const v = await more(t);
  every(await otherWays(v, 'open'), true);
  every(await otherWays(v, 'hidden'), false);
  const feed = await v.s.api('GET', '/api/events/feed.ics?token=feed-token-for-ann');
  assert.deepEqual([feed.text.includes('Meet in open'), feed.text.includes('Meet in hidden')], [true, false]);
  // With the PIN, all of it, but for the shared link's name, which the wave itself then gives.
  assert.equal((await v.s.api('POST', '/api/user/ghost-verify', { token: v.ann, body: { pinHash: PIN } })).status, 200);
  every({ ...(await otherWays(v, 'hidden')), share: true }, true);
  // bob, who hid nothing, noticed nothing.
  assert.equal((await v.s.api('GET', `/api/events/${v.hiddenEvent}`, { token: await v.s.login('bob') })).status, 200);
});
test('counterfactual: by the wave\'s own routes only, all of it is given', T, async (t) => {
  const v = await more(t, { 'server.js': [
    swap("  if (typeof route !== 'string' || WAVE_KEY_ROUTE.test(route) || route.startsWith('/api/e2ee/')) return false;", '  if (!WAVE_ROUTE.test(String(route)) && !PING_ROUTE.test(String(route))) return false;'),
    swap('  return isHiddenFor(req.user.userId, waveId) && !ghostUnlocks.isOpen(loginOf(req));', '  return false;'),
    swap('  const quiet = !isPublic && isHiddenFor(signedInViewer(req), wave.id);', '  const quiet = false;')] });
  every(await otherWays(v, 'hidden'), true);
});

test('an export of everything takes the password', T, async (t) => {
  const v = await more(t); const get = (headers) => v.s.api('GET', '/api/account/export', { token: v.ann, headers });
  for (let i = 0; i < 7; i++) { const r = await get(); assert.deepEqual([r.status, r.body.code], [401, 'STEP_UP_REQUIRED']); assert.ok(!r.text.includes('Hidden one')); }
  const proof = (await v.s.api('POST', '/api/auth/step-up', { token: v.ann, body: { password: PASSWORD } })).body.stepUpToken;
  const r = await get({ 'X-Step-Up-Token': proof });
  assert.equal(r.status, 200, 'and being asked doesn\'t use up the few an hour');
  assert.ok(r.text.includes('ann wrote in hidden'), 'then it is all there');
});
test('counterfactual: one click gave it', T, async (t) => {
  const v = await more(t, { 'server.js': [swap("'/api/account/export', authenticateToken, requireStepUp,", "'/api/account/export', authenticateToken,")] });
  assert.ok((await v.s.api('GET', '/api/account/export', { token: v.ann })).text.includes('ann wrote in hidden'));
});

test('an admin\'s lists don\'t name one the admin has hidden', T, async (t) => {
  const s = await startServer(t, { seed: (db) => ({ id: db.createWave({ title: 'Hidden one', createdBy: 'adm', participants: ['bob'], privacy: 'private' }).id }) });
  const adm = await s.login('adm'); const names = async () => (await s.api('GET', '/api/admin/portal/waves', { token: adm })).text.includes('Hidden one');
  assert.equal(await names(), true);
  await s.api('POST', '/api/user/ghost-pin', { token: adm, body: { pinHash: PIN } });
  assert.equal((await s.api('POST', `/api/waves/${s.seeded.id}/hide`, { token: adm, body: { hidden: true } })).status, 200);
  assert.equal(await names(), false);
  await s.api('POST', '/api/user/ghost-verify', { token: adm, body: { pinHash: PIN } });
  assert.equal(await names(), true);
});

// ---------------------------------------------------------------------------
// What the second review and the sweep after it found (review round 3)

const hideAs = async (s, id, token) => {
  assert.equal((await s.api('POST', '/api/user/ghost-pin', { token, body: { pinHash: PIN } })).status, 200);
  assert.equal((await s.api('POST', `/api/waves/${id}/hide`, { token, body: { hidden: true } })).status, 200);
};
const SECRETS = ['Hidden one', `${WORD} in hidden`];
const leaks = (r) => { assert.ok(r.status < 300, `${r.status} ${r.text.slice(0, 200)}`); return SECRETS.some(w => r.text.includes(w)); };

/** Reports by ann and the admin, both of whom have hidden the wave: { step: whether it is given }. */
async function reported(t, patch) {
  const s = await startServer(t, { ...(patch ? { patch } : {}), seed: (db) => {
    const ids = seed(db); db.addWaveParticipant(ids.hidden, 'adm');
    for (const [type, id] of [['wave', ids.hidden], ['message', ids.hiddenPing]]) db.createReport('ann', type, id, 'other', '');
    return ids;
  } });
  const v = s.seeded; const ann = await s.login('ann'); const adm = await s.login('adm');
  const report = (token, type, targetId) => s.api('POST', '/api/reports', { token, body: { type, targetId, reason: 'other' } });
  await hideAs(s, v.hidden, ann); await hideAs(s, v.hidden, adm);
  const [one, two] = s.sql('SELECT id FROM reports').map(r => r.id);
  const out = {
    wave: (await report(ann, 'wave', v.hidden)).body.code !== 'GHOST_LOCKED', ping: (await report(ann, 'message', v.hiddenPing)).body.code !== 'GHOST_LOCKED',
    padded: (await report(ann, 'message', ` ${v.hiddenPing}`)).body.code !== 'GHOST_LOCKED',
    own: leaks(await s.api('GET', '/api/reports', { token: ann })), staff: leaks(await s.api('GET', '/api/admin/reports', { token: adm })),
    resolved: leaks(await s.api('POST', `/api/admin/reports/${one}/resolve`, { token: adm, body: { resolution: 'x' } })),
    dismissed: leaks(await s.api('POST', `/api/admin/reports/${two}/dismiss`, { token: adm, body: {} })),
  };
  return { out, s, v, ann, adm, report };
}
test('reporting something hidden doesn\'t show what it is', T, async (t) => {
  const { out, s, v, ann, adm, report } = await reported(t);
  every(out, false);
  for (const token of [ann, adm]) assert.equal((await s.api('POST', '/api/user/ghost-verify', { token, body: { pinHash: PIN } })).status, 200);
  assert.ok(leaks(await s.api('GET', '/api/reports', { token: ann })) && leaks(await s.api('GET', '/api/admin/reports', { token: adm })), 'with the PIN it does');
  assert.equal((await report(ann, 'message', v.hiddenPing)).status, 200);
  assert.equal((await report(ann, 'message', v.openPing)).status, 200);
  assert.equal((await report(ann, 'user', 'bob')).status, 200);
  // Nor something the person can't read at all, hidden or not.
  const cat = await s.login('cat');
  for (const [type, id] of [['wave', v.open], ['message', v.openPing], ['message', 'nothing']]) assert.equal((await report(cat, type, id)).status, 404);
  assert.equal((await report(cat, 'wave', [v.open])).status, 400);
  s.sql("INSERT INTO reports (id, reporter_id, type, target_id, reason, status, created_at) VALUES ('old', 'cat', 'message', ?, 'other', 'pending', '2026-01-01')", v.openPing);
  const before = await s.api('GET', '/api/reports', { token: cat });
  assert.equal(before.body.count, 1); assert.ok(!before.text.includes(WORD), 'nor by a report from before');
});
test('counterfactual: it did', T, async (t) => {
  const { out } = await reported(t, { 'server.js': [
    swap("    if (!waveId || !canAccessWaveFromCache(waveId, req.user.userId)) return res.status(404).json({ error: 'Not found' });\n    if (lockedFor(req, waveId))", '    if (false)'),
    swap('  if (!waveId || (!lockedFor(req, waveId) && (!own', '  if (true || (!lockedFor(req, waveId) && (!own')] });
  every(out, true);
});

/** Each thing of the hidden wave, asked for with a space before its id: { name: whether it gets past }. */
async function padded(v) {
  const past = async (method, p, body) => (await v.s.api(method, p, { token: v.ann, body })).body?.code !== 'GHOST_LOCKED';
  const party = v.s.sql('SELECT id FROM watch_parties WHERE wave_id = ?', v.hidden)[0].id;
  return {
    wave: await past('GET', `/api/waves/%20${v.hidden}`), ping: await past('PUT', `/api/pings/%20${v.hiddenPing}`, { content: 'x' }),
    event: await past('GET', `/api/events/%20${v.hiddenEvent}`), attendees: await past('GET', `/api/admin/events/%20${v.hiddenEvent}/attendees`),
    broadcast: await past('GET', `/api/broadcasts/%20${v.hiddenBroadcast}`), party: await past('DELETE', `/api/watch-parties/%20${party}`),
    webhook: await past('PUT', `/api/webhooks/%20${v.hiddenWebhook}`, { name: 'y' }),
    hook: await past('DELETE', `/api/incoming-webhooks/%20${v.hiddenHook}`), tagged: await past('DELETE', `/api/incoming-webhooks/${encodeURIComponent('<i></i>')}${v.hiddenHook}`),
  };
}
test('nor by an id with a space or a tag in front, which the handlers take off', T, async (t) => every(await padded(await more(t)), false));
test('counterfactual: looked up as given, it is nobody\'s', T, async (t) => {
  const { wave, ping, ...rest } = await padded(await more(t, { 'server.js': [swap('...bothForms(id ?? pingId ?? eventId ?? webhookId).map(waveOf)', 'waveOf(id ?? pingId ?? eventId ?? webhookId)')] }));
  every(rest, true);
});

/** The admin's lists, for a wave the admin has hidden: { list: whether it names it }. */
async function adminLists(t, patch) {
  const s = await startServer(t, { ...(patch ? { patch } : {}), seed: (db) => {
    const make = (title) => db.createWave({ title, createdBy: 'adm', participants: ['ann'], privacy: 'private' }).id;
    const ids = { hidden: make('Hidden one'), open: make('Open, one') };
    db.createEvent({ title: 'Hidden one meets', eventDate: day(9), createdBy: 'adm', scope: 'wave', waveId: ids.hidden });
    const bot = db.createBot({ name: 'b', description: '', apiKeyHash: hash('k'), ownerUserId: 'adm' });
    for (const id of Object.values(ids)) { db.grantBotPermission(bot.id, id, 'adm'); db.addWaveToPortal(id, null, 'adm'); }
    db.logActivity('adm', 'create_wave', 'wave', ids.hidden, { ip: '192.0.2.0', title: 'Hidden one' });
    db.logActivity('adm', 'create_wave', 'wave', ids.open, { title: 'Open, one' });
    return ids;
  } });
  const adm = await s.login('adm'); await hideAs(s, s.seeded.hidden, adm);
  const get = async (p) => { const r = await s.api('GET', p, { token: adm }); assert.equal(r.status, 200, p); return r; };
  const names = async () => { const o = {}; for (const [k, p] of Object.entries({ bots: '/api/admin/bots', log: '/api/admin/activity-log', person: '/api/admin/activity-log/user/adm', events: '/api/admin/events', portal: '/api/admin/portal' })) { const r = await get(p); o[k] = r.text.includes('Hidden one'); if (k !== 'events') assert.ok(r.text.includes('Open, one'), `${k} still names the other`); } return o; };
  return { s, adm, get, names };
}
test('an admin\'s other lists don\'t name it either', T, async (t) => {
  const { s, adm, get, names } = await adminLists(t);
  every(await names(), false);
  const row = (await get('/api/admin/activity-log')).body.activities.find(a => a.resource_id === s.seeded.hidden && a.action_type === 'create_wave');
  assert.deepEqual(row.metadata, { ip: '192.0.2.0' }, 'that something was done stays');
  await s.api('POST', '/api/user/ghost-verify', { token: adm, body: { pinHash: PIN } });
  every(await names(), true);
});
test('counterfactual: they did', T, async (t) => {
  const { names } = await adminLists(t, { 'server.js': [swap('  return isHiddenFor(req.user.userId, waveId) && !ghostUnlocks.isOpen(loginOf(req));', '  return false;')] });
  every(await names(), true);
});

test('nor does an open wave that was split off from it', T, async (t) => {
  const v = await hiddenWave(t);
  v.s.sql('UPDATE waves SET broken_out_from = ? WHERE id = ?', v.hidden, v.open);
  v.s.sql('UPDATE pings SET broken_out_to = ? WHERE id = ?', v.hidden, v.openPing);
  for (const p of ['', '?minimal=true', '/pings', '/messages']) { const r = await v.get(`/api/waves/${v.open}${p}`); assert.equal(r.status, 200, p); assert.ok(!r.text.includes('Hidden one'), p); }
  // A reply to a video, when the conversation about it is the hidden one.
  v.s.sql("UPDATE waves SET is_profile_wave = 1, profile_owner_id = 'bob' WHERE id = ?", v.open);
  const reply = () => v.s.api('POST', `/api/profile/videos/${v.openPing}/reply`, { token: v.ann, body: { content: 'x' } });
  assert.equal((await reply()).body.code, 'GHOST_LOCKED');
  await v.enter(v.ann);
  assert.equal((await reply()).body.wave?.title, 'Hidden one');
  assert.equal((await v.get(`/api/waves/${v.open}`)).body.parent_wave?.title, 'Hidden one');
});

/** What bob's socket hears of ann in the hidden wave: the types, sorted. ann hosts the party there. */
async function heardOf(t, { enter = false, patch } = {}) {
  const s = await startServer(t, { ...(patch ? { patch } : {}), seed: (db) => {
    const ids = seed(db); ids.party = db.createWatchParty({ waveId: ids.hidden, hostUserId: 'ann', connectionId: 'c', itemId: 'i', mediaTitle: 'x', mediaType: 'Movie' }).id; return ids;
  } });
  const v = s.seeded; const ann = await s.login('ann'); await hideAs(s, v.hidden, ann);
  if (enter) assert.equal((await s.api('POST', '/api/user/ghost-verify', { token: ann, body: { pinHash: PIN } })).status, 200);
  const socket = async (token) => {
    const ws = new WebSocket(`ws://${s.host}`); t_ws.push(ws); ws.got = []; ws.on('message', d => ws.got.push(JSON.parse(d.toString())));
    await new Promise(r => ws.on('open', r)); ws.send(JSON.stringify({ type: 'auth', token }));
    const end = Date.now() + 5000; while (!ws.got.some(m => m.type === 'auth_success')) { assert.ok(Date.now() < end); await sleep(20); }
    return ws;
  };
  const [a, b] = [await socket(ann), await socket(await s.login('bob'))];
  const say = (m) => a.send(JSON.stringify(m));
  say({ type: 'user_typing', waveId: v.hidden });
  say({ type: 'watch_party_sync', partyId: v.party, playbackPosition: 5, isPlaying: true });
  say({ type: 'watch_party_command', partyId: v.party, command: 'pause', position: 6 });
  say({ type: 'user_typing', waveId: v.open });
  const end = Date.now() + 5000; while (!b.got.some(m => m.type === 'user_typing' && m.waveId === v.open)) { assert.ok(Date.now() < end, 'the open wave is as before'); await sleep(20); }
  a.terminate(); b.terminate();
  return b.got.filter(m => m.waveId === v.hidden).map(m => m.type).sort();
}
const ALL_HEARD = ['user_typing', 'watch_party_command', 'watch_party_sync'];
test('nor is anything said in it over the socket, until the PIN is entered', T, async (t) => {
  assert.deepEqual(await heardOf(t), []);
  assert.deepEqual(await heardOf(t, { enter: true }), ALL_HEARD);
});
test('counterfactual: it was said', T, async (t) => {
  assert.deepEqual(await heardOf(t, { patch: { 'server.js': [swap(' || !maySend(ws, userId, waveId, message)) return; // User', ') return; // User'),
    swapAll("!canAccessWaveFromCache(party.waveId, userId) || !maySend(ws, userId, party.waveId, message)) return;", '!canAccessWaveFromCache(party.waveId, userId)) return;')] } }), ALL_HEARD);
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
