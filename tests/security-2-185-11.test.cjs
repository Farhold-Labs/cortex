'use strict';

// v2.185.11: findings NEON-026, 027 and 030 of the independent audit of
// 2026-12-24, and what v2.185.10 left over. Against a real server:
//   - 026: a posting address, an incoming webhook and a bot stop working when
//     whoever made them may no longer post, and put no plain text into an
//     encrypted wave; a bot that may not act doesn't take up its waiting key;
//   - 027: the old /api/messages routes, which missed both of those and let an
//     expired message be edited, are gone;
//   - 030: a wave key is given only by someone who holds it, here, and by
//     someone in the wave, from another server;
//   - a message from another server can be reported, a webhook's TEST reaches
//     its route, and the app says what is on the screen again after reconnecting.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, ally, swap, T, root } = require('./lib/batch-2-185-9.cjs');
const clientRequire = createRequire(path.join(root, 'client/package.json'));

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const b64 = (n) => crypto.randomBytes(n).toString('base64');
const wrapped = () => `${b64(48)}:${b64(12)}`;
const p384 = () => crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const sealed = (keyVersion = 1) => ({ encrypted: true, content: b64(48), nonce: b64(12), keyVersion });
const TOKEN = 'a'.repeat(64);
const ok = (r) => r.status >= 200 && r.status < 300;

// ---------------------------------------------------------------------------
// 026: posting without signing in

/** bob's wave, and three ways into it from outside: his address, his webhook, and his bot. */
const ways = ({ encrypted = false } = {}) => (db) => {
  const wave = db.createWave({ title: 'Outside', createdBy: 'bob', participants: ['ann'], privacy: 'private' }).id;
  db.createWaveToken(wave, 'bob', 'Address', sha(TOKEN));
  const hook = db.createIncomingWebhook(wave, 'bob', 'Hook');
  const bot = db.createBot({ name: 'Bot', description: '', ownerUserId: 'bob', apiKeyHash: sha('bot_now'), webhookSecret: 'the-secret' });
  db.grantBotPermission(bot.id, wave, 'adm', {});
  if (encrypted) db.db.prepare('UPDATE waves SET encrypted = 1 WHERE id = ?').run(wave);
  return { wave, hook, bot: bot.id };
};
const askBot = (s, key, body = {}) => s.api('POST', '/api/bot/ping', { headers: { Authorization: `Bearer ${key}` }, body: { waveId: s.seeded.wave, content: 'hello', ...body } });
/** Which of them posts plain text now. */
async function posts(s) {
  const { wave, hook, bot } = s.seeded;
  const by = {
    address: await s.api('POST', `/api/post/${TOKEN}`, { body: { content: 'hello' } }),
    hook: await s.api('POST', `/api/webhooks/discord/${hook.id}/${hook.token}`, { body: { content: 'hello' } }),
    botHook: await s.api('POST', `/api/webhooks/${bot}/the-secret`, { body: { waveId: wave, content: 'hello' } }),
    bot: await askBot(s, 'bot_now'),
  };
  return Object.fromEntries(Object.entries(by).map(([k, r]) => [k, ok(r)]));
}
const all = (value) => ({ address: value, hook: value, botHook: value, bot: value });
const NO_STANDING = swap('  return !!user && (user.accountStatus', '  return !!user || (user.accountStatus');

test('[026] all four post while their maker may', T, async (t) => {
  const s = await startServer(t, { seed: ways() });
  assert.deepEqual(await posts(s), all(true));
  assert.equal((await s.api('POST', `/api/webhooks/${s.seeded.bot}/the-secreT`, { body: { waveId: s.seeded.wave, content: 'x' } })).status, 403, 'a wrong secret');
});
for (const status of ['banned', 'disabled']) {
  test(`[026] none does once their maker's account is ${status}, and all do when it is active again`, T, async (t) => {
    const s = await startServer(t, { seed: ways() });
    s.sql('UPDATE users SET account_status = ? WHERE id = ?', status, 'bob');
    assert.deepEqual(await posts(s), all(false));
    assert.equal((await s.api('GET', `/api/webhooks/discord/${s.seeded.hook.id}/${s.seeded.hook.token}`)).status, 401);
    s.sql("UPDATE users SET account_status = 'active' WHERE id = 'bob'");
    assert.deepEqual(await posts(s), all(true));
  });
}
test('[026] counterfactual: a banned account went on posting', T, async (t) => {
  const s = await startServer(t, { seed: ways(), patch: { 'server.js': [NO_STANDING] } });
  s.sql("UPDATE users SET account_status = 'banned' WHERE id = 'bob'");
  assert.deepEqual(await posts(s), all(true));
});

/** bob has made the ways in, and is then no longer in the wave, or may no longer post in it. */
const later = (how) => (db) => {
  const v = ways()(db);
  if (how === 'left') db.db.prepare("DELETE FROM wave_participants WHERE wave_id = ? AND user_id = 'bob'").run(v.wave);
  if (how === 'staff') db.db.prepare("UPDATE waves SET post_policy = 'staff' WHERE id = ?").run(v.wave);
  db.db.prepare("UPDATE waves SET created_by = 'ann' WHERE id = ?").run(v.wave);
  return v;
};
const NO_REACH = swap('    && canAccessWaveFromCache(wave.id, link.created_by) && canPostToWave(wave, link.created_by)\n', '');
for (const how of ['left', 'staff']) {
  const why = how === 'left' ? 'someone no longer in the wave' : 'someone who may no longer post in it';
  test(`[026] an address and a webhook made by ${why} stop; a bot has its own permission`, T, async (t) => {
    assert.deepEqual(await posts(await startServer(t, { seed: later(how) })), { address: false, hook: false, botHook: true, bot: true });
  });
  test(`[026] counterfactual: made by ${why}, they went on`, T, async (t) => {
    assert.deepEqual(await posts(await startServer(t, { seed: later(how), patch: { 'server.js': [NO_REACH] } })), all(true));
  });
}
test('[026] an address and a webhook whose sender an admin suspended stop too', T, async (t) => {
  const s = await startServer(t, { seed: ways() });
  s.sql("UPDATE bots SET status = 'suspended'");
  assert.deepEqual(await posts(s), all(false));
});

const PLAIN_IN = [swap('  if (!db.waveEncryptionState?.(waveId)) return null;\n  return { error: `This ${T_WAVE()} is end-to-end encrypted, so nothing', '  return null;\n  return { error: `This ${T_WAVE()} is end-to-end encrypted, so nothing')];
test('[026] no plain text goes into an encrypted wave from outside; a sealed ping does', T, async (t) => {
  const s = await startServer(t, { seed: ways({ encrypted: true }) });
  assert.deepEqual(await posts(s), all(false));
  assert.equal((await askBot(s, 'bot_now')).body.code, 'ENCRYPTION_REQUIRED');
  assert.equal((await askBot(s, 'bot_now', { encrypted: true, nonce: 'n', keyVersion: 1 })).body.code, 'ENCRYPTION_REQUIRED', 'called sealed, and isn\'t');
  assert.equal((await askBot(s, 'bot_now', sealed(9))).status, 400, 'with a key that doesn\'t exist');
  assert.equal(s.sql('SELECT COUNT(*) AS n FROM pings WHERE wave_id = ?', s.seeded.wave)[0].n, 0);
  const r = await askBot(s, 'bot_now', sealed());
  assert.ok(ok(r), r.text);
  // Nor is an address or a webhook made for one.
  const bob = await s.login('bob');
  for (const p of ['tokens', 'incoming-webhooks']) assert.equal((await s.api('POST', `/api/waves/${s.seeded.wave}/${p}`, { token: bob, body: { name: 'x' } })).body.code, 'ENCRYPTION_REQUIRED', p);
});
test('[026] counterfactual: plain text went in all four ways', T, async (t) => {
  const s = await startServer(t, { seed: ways({ encrypted: true }), patch: { 'server.js': PLAIN_IN } });
  assert.deepEqual(await posts(s), all(true));
});

/** The bot is given a new key, which waits to be used, and then may not act. */
const waiting = (sql) => (db) => {
  const v = ways()(db);
  db.setHandover('bot-key', v.bot, { keyHash: sha('bot_next') });
  db.db.prepare(sql).run();
  return v;
};
const keysLeft = (s) => ({ current: s.sql('SELECT api_key_hash h FROM bots WHERE id = ?', s.seeded.bot)[0].h === sha('bot_now'), waiting: s.sql("SELECT COUNT(*) AS n FROM credential_handovers WHERE kind = 'bot-key'")[0].n });
for (const [who, sql] of [['suspended bot', "UPDATE bots SET status = 'suspended'"], ['bot of a banned account', "UPDATE users SET account_status = 'banned' WHERE id = 'bob'"]]) {
  test(`[026] a ${who} doesn't take up its waiting key`, T, async (t) => {
    const s = await startServer(t, { seed: waiting(sql) });
    assert.ok(!ok(await askBot(s, 'bot_next')));
    assert.deepEqual(keysLeft(s), { current: true, waiting: 1 });
    // Once it may act again, the new key is taken up on first use, and the old one ends.
    s.sql("UPDATE bots SET status = 'active'"); s.sql("UPDATE users SET account_status = 'active'");
    assert.ok(ok(await askBot(s, 'bot_next')));
    assert.deepEqual(keysLeft(s), { current: false, waiting: 0 });
    assert.equal((await askBot(s, 'bot_now')).status, 403);
  });
  test(`[026] counterfactual: a ${who} did, and the key it had was retired`, T, async (t) => {
    const s = await startServer(t, { seed: waiting(sql), patch: { 'server.js': [swap("        if (waiting?.status !== 'active' || !inGoodStanding(waiting.owner_user_id)) throw refused;\n", '')] } });
    assert.ok(!ok(await askBot(s, 'bot_next')));
    assert.deepEqual(keysLeft(s), { current: false, waiting: 0 });
  });
}

// ---------------------------------------------------------------------------
// 027: the old copies of the ping routes

test('[027] the /api/messages routes are gone, and nothing changes through them', T, async (t) => {
  const s = await startServer(t, { seed: (db) => {
    const { wave } = ways({ encrypted: true })(db);
    return { wave, ping: db.createPing({ waveId: wave, authorId: 'bob', content: 'as it was' }).id };
  } });
  const token = await s.login('bob'); const id = s.seeded.ping;
  for (const [method, p] of [['POST', ''], ['PUT', `/${id}`], ['DELETE', `/${id}`], ['POST', `/${id}/react`], ['POST', `/${id}/read`]]) {
    const r = await s.api(method, `/api/messages${p}`, { token, body: { wave_id: s.seeded.wave, content: 'plain', emoji: '👍' } });
    assert.deepEqual([r.status, r.body.code], [410, 'ENDPOINT_RETIRED'], `${method} ${p}`);
  }
  assert.equal((await s.api('POST', '/api/messages', { body: {} })).status, 401, 'and nobody signed out is told anything');
  assert.deepEqual(s.sql('SELECT content, deleted FROM pings WHERE wave_id = ?', s.seeded.wave), [{ content: 'as it was', deleted: 0 }]);
});

// ---------------------------------------------------------------------------
// 030: who may give a wave key

const PEER = 'near.example';
/** ann's encrypted wave: ann holds the key, bob and cat don't. zed at near.example is in it. */
const keyed = (peer, { encrypted = true } = {}) => (db) => {
  peer?.add(db);
  const wave = db.createWave({ title: 'Sealed', createdBy: 'ann', participants: ['bob', 'cat'], privacy: 'private' }).id;
  if (encrypted) db.db.prepare("UPDATE waves SET encrypted = 1, federation_state = ? WHERE id = ?").run(peer ? 'origin' : 'local', wave);
  const keys = {};
  for (const id of ['ann', 'bob', 'cat']) { keys[id] = p384(); db.createUserEncryptionKeys(id, keys[id], b64(48), b64(16)); }
  db.createWaveEncryptionKey(wave, 'ann', wrapped(), keys.ann, 1, null, 2, { userId: 'ann' });
  const request = db.upsertWaveKeyRequest(wave, 'cat', keys.cat);
  if (peer) {
    db.addWaveFederationNode(wave, PEER);
    db.addWaveRemoteMember(wave, { nodeName: PEER, handle: 'zed', remoteUserId: 'u-zed' });
  }
  return { wave, keys, request: request?.id ?? request };
};
const holds = (s, who) => s.sql('SELECT encrypted_wave_key k FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ?', s.seeded.wave, who).length;
const give = async (s, from, to, body = {}) => s.api('POST', `/api/waves/${s.seeded.wave}/key/distribute`, { token: await s.login(from),
  body: { userId: to, encryptedWaveKey: wrapped(), senderPublicKey: s.seeded.keys[from], format: 2, ...body } });

test('[030] only someone who holds the key can hand it on', T, async (t) => {
  const s = await startServer(t, { seed: keyed() });
  const r = await give(s, 'bob', 'cat');
  assert.deepEqual([r.status, r.body.code, holds(s, 'cat')], [403, 'KEY_NOT_HELD', 0]);
  assert.equal((await give(s, 'ann', 'cat', { encryptedWaveKey: 'not a key' })).status, 400);
  assert.equal(holds(s, 'cat'), 0);
  assert.equal((await give(s, 'ann', 'cat')).status, 200);
  assert.equal(holds(s, 'cat'), 1);
});
test('[030] nor is a key kept for a wave that isn\'t encrypted', T, async (t) => {
  const s = await startServer(t, { seed: keyed(null, { encrypted: false }) });
  assert.deepEqual([(await give(s, 'ann', 'cat')).status, holds(s, 'cat')], [400, 0]);
});
test('[030] counterfactual: one made up by someone without it was kept, and then stood in the way of the real one', T, async (t) => {
  const s = await startServer(t, { seed: keyed(), patch: { 'server.js': [swap('    if (!db.canGiveWaveKey(waveId, req.user.userId, currentVersion)) {\n      return res.status(403)', '    if (false) {\n      return res.status(403)')] } });
  assert.equal((await give(s, 'bob', 'cat')).status, 200);
  assert.deepEqual([(await give(s, 'ann', 'cat')).body.code, holds(s, 'cat')], ['KEY_EXISTS', 1]);
});
test('[030] a grant that isn\'t in the form of a wrapped key is refused, and the request stays open', T, async (t) => {
  const s = await startServer(t, { seed: keyed() });
  const token = await s.login('ann');
  const grant = (key) => s.api('POST', `/api/waves/${s.seeded.wave}/key-grant`, { token, body: { requestId: s.seeded.request, senderPublicKey: s.seeded.keys.ann, keys: [{ keyVersion: 1, encryptedWaveKey: key, format: 2 }] } });
  assert.deepEqual([(await grant('not a key')).status, holds(s, 'cat')], [400, 0]);
  assert.deepEqual([(await grant(wrapped())).status, holds(s, 'cat')], [200, 1]);
});

const relay = (s, peer, userId) => peer.send(s, 'wave_key_grant_relay', { originWaveId: s.seeded.wave, requestId: s.seeded.request,
  keys: [{ keyVersion: 1, encryptedWaveKey: wrapped(), format: 2 }], senderPublicKey: p384(), sender: { userId } });
const FED = { FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example' };
test('[030] another server\'s grant counts only from someone of theirs in the wave', T, async (t) => {
  const peer = ally(PEER);
  const s = await startServer(t, { seed: keyed(peer), extra: FED });
  await relay(s, peer, 'u-nobody');
  assert.equal(holds(s, 'cat'), 0);
  assert.equal(s.sql('SELECT status FROM wave_key_requests WHERE id = ?', s.seeded.request)[0].status, 'pending', 'and it stays open for a real one');
  await relay(s, peer, 'u-zed');
  assert.equal(holds(s, 'cat'), 1);
});
test('[030] counterfactual: from anyone that server named', T, async (t) => {
  const peer = ally(PEER);
  const s = await startServer(t, { seed: keyed(peer), extra: FED, patch: { 'server.js': [swap("        if (!remoteWaveMember(ours.id, sender.nodeName, sender.userId)) { reject('grant by someone not in the wave'); break; }\n", '')] } });
  await relay(s, peer, 'u-nobody');
  assert.equal(holds(s, 'cat'), 1);
});

// ---------------------------------------------------------------------------
// What v2.185.10 left over

const fromElsewhere = (db) => {
  const wave = db.createWave({ title: 'Shared one', createdBy: 'ann', participants: ['bob'], privacy: 'private' }).id;
  db.cacheRemoteUser({ id: 'u-zed', nodeName: PEER, handle: 'zed', displayName: 'Zed' });
  const ping = (id, content, more) => db.cacheRemotePing({ id, waveId: wave, originWaveId: wave, originNode: PEER, authorId: 'u-zed', authorNode: PEER, content, createdAt: new Date().toISOString(), ...more });
  ping('remote-1', 'said elsewhere');
  ping('remote-2', 'said and gone', { expiresAt: new Date(Date.now() + 3600e3).toISOString() });
  return { wave };
};
test('a message from another server can be reported, by someone who can read it, and staff see it', T, async (t) => {
  const s = await startServer(t, { seed: fromElsewhere });
  const ann = await s.login('ann'); const adm = await s.login('adm');
  const report = (token, targetId, type = 'message') => s.api('POST', '/api/reports', { token, body: { type, targetId, reason: 'other' } });
  assert.ok(ok(await report(ann, 'remote-1')));
  assert.ok(ok(await report(ann, 'remote-2', 'ping')), 'an app from before says ping');
  assert.equal((await report(await s.login('cat'), 'remote-1')).status, 404);
  s.sql("UPDATE remote_pings SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = 'remote-2'");
  const list = (await s.api('GET', '/api/admin/reports', { token: adm })).body.reports;
  const of = (id) => list.find(r => r.targetId === id);
  assert.deepEqual([of('remote-1').context.content, of('remote-1').context.authorHandle, of('remote-1').context.waveName], ['said elsewhere', `zed@${PEER}`, 'Shared one']);
  assert.equal(of('remote-2').type, 'message');
  assert.ok(!JSON.stringify(list).includes('said and gone'), 'one that has expired is not shown');
});
test('the app\'s report button names a message as the server does', () => {
  const view = fs.readFileSync(path.join(root, 'client/src/components/waves/WaveView.jsx'), 'utf8');
  assert.match(view, /setReportTarget\(\{\s*type: 'message'/);
});

const TESTED = (db) => {
  const wave = db.createWave({ title: 'Out', createdBy: 'adm', participants: [], privacy: 'private' }).id;
  return { hook: db.createWaveWebhook({ waveId: wave, name: 'Out', url: 'http://127.0.0.1:9/x', createdBy: 'adm' }).id };
};
test('a webhook\'s TEST reaches its own route', T, async (t) => {
  const s = await startServer(t, { seed: TESTED });
  const r = await s.api('POST', `/api/webhooks/${s.seeded.hook}/test`, { token: await s.login('adm') });
  assert.equal(typeof r.body.success, 'boolean', r.text);
  assert.equal((await s.api('POST', `/api/webhooks/${s.seeded.hook}/test`)).status, 401);
});
test('counterfactual: it was answered as a bot\'s webhook', T, async (t) => {
  const s = await startServer(t, { seed: TESTED, patch: { 'server.js': [swap("  if (req.params.webhookSecret === 'test') return next('route');\n", '')] } });
  assert.equal((await s.api('POST', `/api/webhooks/${s.seeded.hook}/test`, { token: await s.login('adm') })).body.error, 'Bot not found or inactive');
});

/** The app's own socket hook, over a pretend socket: what is said after each sign-in. */
async function afterReconnect(t, change = (s) => s) {
  const esbuild = clientRequire('esbuild'); const { JSDOM } = clientRequire('jsdom');
  t.after(() => esbuild.stop());
  const hook = path.join(root, 'client/src/hooks/useWebSocket.js');
  const built = await esbuild.build({ bundle: true, write: false, format: 'iife', globalName: 'App', platform: 'browser', define: { 'process.env.NODE_ENV': '"test"', 'import.meta.env': '{}' }, loader: { '.js': 'jsx' },
    stdin: { resolveDir: path.join(root, 'client'), loader: 'jsx', contents: "import React from 'react'; import { createRoot } from 'react-dom/client'; import { useWebSocket } from './src/hooks/useWebSocket.js'; export function start(el, out) { function A() { Object.assign(out, useWebSocket('tok', () => {})); return null; } const r = createRoot(el); r.render(<A/>); return r; }" },
    plugins: [{ name: 'change', setup(b) { b.onLoad({ filter: /useWebSocket\.js$/ }, () => ({ contents: change(fs.readFileSync(hook, 'utf8')), loader: 'jsx' })); } }] });
  const dom = new JSDOM('<div id="a"></div>', { runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const sockets = [];
  dom.window.WebSocket = class { static OPEN = 1; constructor() { this.readyState = 1; this.said = []; sockets.push(this); setTimeout(() => this.onopen?.(), 0); } send(m) { this.said.push(JSON.parse(m)); } close() { this.readyState = 3; this.onclose?.({ code: 1006 }); } };
  dom.window.console = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
  dom.window.eval(`${built.outputFiles[0].text}; window.App = App;`);
  const out = {}; const app = dom.window.App.start(dom.window.document.getElementById('a'), out);
  const until = async (f) => { for (let i = 0; i < 160 && !f(); i++) await new Promise(r => setTimeout(r, 50)); assert.ok(f(), 'waited too long'); };
  const signIn = async (n) => { await until(() => sockets.length > n && sockets[n].said.some(m => m.type === 'auth')); sockets[n].onmessage({ data: JSON.stringify({ type: 'auth_success', serverVersion: '1' }) }); };
  const viewing = (n) => sockets[n].said.filter(m => m.type === 'viewing_wave').map(m => m.waveId);
  await signIn(0); out.sendMessage({ type: 'viewing_wave', waveId: 'w1' });
  sockets[0].close(); await signIn(1);
  const second = viewing(1);
  sockets[1].close(); out.sendMessage({ type: 'viewing_wave', waveId: null }); await signIn(2); // left, or put away, meanwhile
  const third = viewing(2);
  app.unmount();
  return { first: viewing(0), second, third };
}
test('after reconnecting, the app says which wave is on the screen, and nothing if none is', T, async (t) => {
  assert.deepEqual(await afterReconnect(t), { first: ['w1'], second: ['w1'], third: [] });
});
test('counterfactual: the new connection was never told', T, async (t) => {
  assert.deepEqual((await afterReconnect(t, swap('if (viewingRef.current) ws.send', 'if (false) ws.send'))).second, []);
});
