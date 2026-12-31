'use strict';

// v2.185.13: findings NEON-028, 029 and 031 of the independent audit of
// 2026-12-24, and F-01 of the review of v2.185.11. Against a real server:
//   - 028: an alert from another server is its sender's: no ally puts one up,
//     changes it or takes it down as another's;
//   - 029: a server speaks for its own people. What is held of a third
//     server's isn't rewritten by whoever relays them, and nobody sends a
//     message as if by someone here;
//   - 031: a sign-in from another server goes to the address that server was
//     paired with, is finished by the server it was started for, and gives
//     nothing if that server was suspended while it was asked;
//   - F-01: private files and recordings stop for a banned account at once.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, ally, swap, swapAll, SECRET, T, root } = require('./lib/batch-2-185-9.cjs');
const jwt = createRequire(path.join(root, 'server/package.json'))('jsonwebtoken');

const at = (ms) => new Date(Date.now() + ms).toISOString();
const HOUR = 3600_000;
const FED = { extra: { FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example' } };
/** Two allies, near.example and far.example, and what else `more` seeds. */
const two = (more = () => ({})) => {
  const near = ally('near.example'), far = ally('far.example');
  return { near, far, seed: (db) => { near.add(db); far.add(db); return more(db); } };
};
const taken = (r) => { assert.equal(r.status, 200, r.text); return r.body.rejected !== true; };

// ---------------------------------------------------------------------------
// 028: alerts

const subscribed = (...names) => (db) => {
  for (const sourceNode of names) db.createAlertSubscription({ sourceNode, categories: ['system', 'emergency'], createdBy: 'adm' });
};
const alert = (more = {}) => ({ alertId: 'a1', title: 'Water off', content: 'Until noon', priority: 'warning', category: 'system', startTime: at(-HOUR), endTime: at(HOUR), originNode: 'near.example', ...more });
// Not the server's own: it puts one up by itself on a holiday.
const alerts = (s) => s.sql('SELECT origin_node, title, content, priority FROM alerts WHERE origin_node IS NOT NULL ORDER BY origin_node');

test('[028] an alert arrives, is changed and is taken down by the server it came from', T, async (t) => {
  const { near, seed } = two(subscribed('near.example'));
  const s = await startServer(t, { seed, ...FED });
  assert.ok(taken(await near.send(s, 'alert_broadcast', alert())));
  assert.deepEqual(alerts(s), [{ origin_node: 'near.example', title: 'Water off', content: 'Until noon', priority: 'warning' }]);
  // As servers send it: the changes are under `updates`.
  assert.ok(taken(await near.send(s, 'alert_update', { alertId: 'a1', updates: { title: 'Water <b>on</b>', priority: 'info', endTime: 'never' } })));
  assert.deepEqual(alerts(s), [{ origin_node: 'near.example', title: 'Water on', content: 'Until noon', priority: 'info' }]);
  assert.ok(!Number.isNaN(Date.parse(s.sql('SELECT end_time FROM alerts WHERE origin_node IS NOT NULL')[0].end_time)), 'a time that isn\'t one changes nothing');
  assert.ok(taken(await near.send(s, 'alert_delete', { alertId: 'a1' })));
  assert.deepEqual(alerts(s), []);
});
test('[028] counterfactuals: no alert ever arrived, and no change was applied', T, async (t) => {
  const { near, seed } = two(subscribed('near.example'));
  const s = await startServer(t, { seed, ...FED, patch: { 'server.js': [swap('!subscription.categories.includes(category)', "!JSON.parse(subscription.categories || '[]').includes(category)")] } });
  assert.equal((await near.send(s, 'alert_broadcast', alert())).status, 500);
  assert.deepEqual(alerts(s), []);
  const b = two(subscribed('near.example'));
  const s2 = await startServer(t, { seed: b.seed, ...FED, patch: { 'server.js': [swap("payload.updates && typeof payload.updates === 'object' ? payload.updates : payload", 'payload')] } });
  await b.near.send(s2, 'alert_broadcast', alert());
  await b.near.send(s2, 'alert_update', { alertId: 'a1', updates: { title: 'Changed' } });
  assert.equal(alerts(s2)[0].title, 'Water off');
});

/** far.example, also subscribed to, tries near.example's alert, then to speak as near.example. */
async function meddle(t, patch) {
  const { near, far, seed } = two(subscribed('near.example', 'far.example'));
  const s = await startServer(t, { seed, ...FED, patch });
  await near.send(s, 'alert_broadcast', alert());
  await far.send(s, 'alert_update', { alertId: 'a1', originNode: 'near.example', updates: { title: 'Changed' } });
  const changed = alerts(s)[0].title === 'Changed';
  await far.send(s, 'alert_delete', { alertId: 'a1', originNode: 'near.example' });
  const deleted = alerts(s).length === 0;
  await far.send(s, 'alert_broadcast', alert({ alertId: 'a2', title: 'False' }));
  return { changed, deleted, falseFrom: s.sql("SELECT origin_node o FROM alerts WHERE title = 'False'")[0]?.o };
}
const BELIEVED = { 'server.js': [
  swapAll('db.getAlertByOrigin(sourceNode.nodeName, alertId)', 'db.getAlertByOrigin(payload.originNode || sourceNode.nodeName, alertId)'),
  swap('          originNode: sourceNode.nodeName,\n          originAlertId', '          originNode: payload.originNode || sourceNode.nodeName,\n          originAlertId'),
] };
test('[028] an ally can\'t change, take down or put up an alert as another server\'s', T, async (t) => {
  assert.deepEqual(await meddle(t, {}), { changed: false, deleted: false, falseFrom: 'far.example' });
});
test('[028] counterfactual: it could do all three', T, async (t) => {
  assert.deepEqual(await meddle(t, BELIEVED), { changed: true, deleted: true, falseFrom: 'near.example' });
});

for (const how of ['paused', 'ended']) {
  test(`[028] with the subscription ${how}, nothing new is shown or changed, and what is up can still be withdrawn`, T, async (t) => {
    const { near, seed } = two(subscribed('near.example'));
    const s = await startServer(t, { seed, ...FED });
    await near.send(s, 'alert_broadcast', alert());
    s.sql(how === 'paused' ? "UPDATE alert_subscriptions SET status = 'paused'" : 'DELETE FROM alert_subscriptions');
    assert.ok(!taken(await near.send(s, 'alert_broadcast', alert({ alertId: 'a2' }))));
    assert.ok(!taken(await near.send(s, 'alert_update', { alertId: 'a1', updates: { title: 'Changed' } })));
    assert.deepEqual(alerts(s).map(a => a.title), ['Water off']);
    assert.ok(taken(await near.send(s, 'alert_delete', { alertId: 'a1' })));
    assert.deepEqual(alerts(s), []);
  });
}

// ---------------------------------------------------------------------------
// 029: who someone on another server is

/** A copy here of near.example's wave w1, read by ann. */
const copy = (db) => {
  db.createParticipantWave({ id: 'copy', title: 'Theirs', privacy: 'crossServer', federationAudience: 'everyone', createdBy: 'ann', originNode: 'near.example', originWaveId: 'w1' });
  return {};
};
let n = 0;
const ping = (author, more = {}) => ({ originWaveId: 'w1', author, ping: { id: `p-${++n}`, content: 'hello', createdAt: at(0), ...more } });
const zed = (more = {}) => ({ id: 'far-zed', nodeName: 'far.example', handle: 'zed', displayName: 'Zed', avatar: 'Z', ...more });
const known = (s) => s.sql('SELECT id, node_name, handle, display_name FROM remote_users ORDER BY node_name, handle').map(r => Object.values(r).join(' '));
const pings = (s) => s.sql('SELECT author_node, author_id FROM remote_pings').map(r => `${r.author_id}@${r.author_node}`).sort();
const OPEN_CACHE = { 'database-sqlite.js': [swap('    if (toldBy !== nodeName) {\n', '    if (false) {\n')] };

/** far.example says who zed is; near.example, relaying zed, says otherwise. */
async function rewrite(t, patch) {
  const { near, far, seed } = two(copy);
  const s = await startServer(t, { seed, ...FED, patch });
  await far.send(s, 'user_profile', { user: { id: 'far-zed', handle: 'zed', displayName: 'Zed' } });
  assert.ok(taken(await near.send(s, 'new_ping', ping(zed({ id: 'evil', displayName: 'Admin' })))), 'the message itself is taken');
  return known(s);
}
test('[029] a server relaying someone doesn\'t rewrite what their own server said of them', T, async (t) => {
  assert.deepEqual(await rewrite(t, {}), ['far-zed far.example zed Zed']);
});
test('[029] counterfactual: it changed their name, and whose id it was', T, async (t) => {
  assert.deepEqual(await rewrite(t, OPEN_CACHE), ['evil far.example zed Admin']);
});

test('[029] someone known only through a relay: the one who told us may update how they are shown, others not, their own server always', T, async (t) => {
  const { near, far, seed } = two((db) => { copy(db); db.createParticipantWave({ id: 'copy2', title: 'Far', privacy: 'crossServer', federationAudience: 'everyone', createdBy: 'ann', originNode: 'far.example', originWaveId: 'w1' }); return {}; });
  const s = await startServer(t, { seed, ...FED });
  const yan = (displayName, more = {}) => ({ id: 'third-yan', nodeName: 'third.example', handle: 'yan', displayName, ...more });
  await near.send(s, 'new_ping', ping(yan('Yan')));
  await near.send(s, 'new_ping', ping(yan('Yan B.')));
  assert.deepEqual(known(s), ['third-yan third.example yan Yan B.']);
  await far.send(s, 'new_ping', ping(yan('False')));
  await near.send(s, 'new_ping', ping(yan('Yan', { id: 'other-id' })));
  assert.deepEqual(known(s), ['third-yan third.example yan Yan B.']);
  // near.example gives one of far.example's ids to someone else; far.example then speaks.
  await near.send(s, 'new_ping', ping(yan('Squatter', { id: 'far-zed', handle: 'squat' })));
  await far.send(s, 'user_profile', { user: { id: 'far-zed', handle: 'zed', displayName: 'Zed' } });
  assert.deepEqual(known(s), ['far-zed far.example zed Zed', 'third-yan third.example yan Yan B.']);
  // A handle that changes hands at home, and a profile that isn't one.
  await far.send(s, 'user_profile', { user: { id: 'far-amy', handle: 'amy', displayName: 'Amy' } });
  assert.equal((await far.send(s, 'user_profile', { user: { id: 'far-zed', handle: 'amy', displayName: 'Zed' } })).status, 200);
  assert.equal((await far.send(s, 'user_profile', { user: { id: 'x' } })).status, 200);
  assert.deepEqual(known(s), ['far-zed far.example amy Zed', 'third-yan third.example yan Yan B.']);
});

test('[029] a name is shown only for the server it belongs to', T, async (t) => {
  const { near, far, seed } = two(copy);
  const s = await startServer(t, { seed, ...FED });
  await far.send(s, 'user_profile', { user: { id: 'far-zed', handle: 'zed', displayName: 'Zed' } });
  await near.send(s, 'new_ping', ping({ id: 'far-zed', nodeName: 'near.example', handle: 'eve', displayName: 'Eve' }));
  const r = await s.api('GET', '/api/waves/copy', { token: await s.login('ann') });
  assert.deepEqual(r.body.all_messages.map(p => [p.sender_name, p.authorNode]), [['Unknown', 'near.example']]);
});

/** near.example sends messages as if by ann, who is here: in its wave, and as a new wave's history. */
async function impersonate(t, patch) {
  const { near, seed } = two(copy);
  const s = await startServer(t, { seed, ...FED, patch });
  const ann = (nodeName) => ({ id: 'ann', nodeName, handle: 'ann', displayName: 'ann' });
  for (const name of ['host.example', 'Host.Example ']) await near.send(s, 'new_ping', ping(ann(name)));
  const one = (author) => ({ id: `h-${++n}`, content: 'x', createdAt: at(0), author });
  assert.ok(taken(await near.send(s, 'wave_broadcast', { wave: { id: 'w2', title: 'New' }, participants: [ann('host.example')],
    pings: [one(ann('host.example')), one(zed())] })), 'the rest of it is taken');
  return pings(s);
}
test('[029] nobody sends a message as if by someone here', T, async (t) => {
  assert.deepEqual(await impersonate(t, {}), ['far-zed@far.example']);
});
test('[029] counterfactual: they were shown as theirs', T, async (t) => {
  assert.deepEqual(await impersonate(t, { 'server.js': [swap("  return !!name && String(name).trim().toLowerCase() === currentNodeName().toLowerCase();", '  return false;')] }),
    ['ann@Host.Example ', 'ann@host.example', 'ann@host.example', 'far-zed@far.example']);
});

test('[029] what this server broadcasts names people on other servers as being there', T, async (t) => {
  const { near, far, seed } = two((db) => {
    const wave = db.createWave({ title: 'Ours', createdBy: 'ann', participants: [], privacy: 'private' }).id;
    db.createPing({ waveId: wave, authorId: 'ann', content: 'mine' });
    db.cacheRemoteUser({ id: 'far-zed', nodeName: 'far.example', toldBy: 'far.example', handle: 'zed', displayName: 'Zed' });
    db.cacheRemotePing({ id: 'z1', waveId: wave, originWaveId: wave, originNode: 'far.example', authorId: 'far-zed', authorNode: 'far.example', content: 'theirs', createdAt: at(0) });
    return { wave };
  });
  assert.ok(near && far);
  const s = await startServer(t, { seed, ...FED, patch: { 'server.js': [(src) => `${src}\nconsole.log('PAYLOAD=' + JSON.stringify(buildWaveBroadcastPayload(db.getWave(db.db.prepare("SELECT id FROM waves WHERE title = 'Ours'").get().id)).payload.pings.map(p => p.author)));\n`] } });
  const authors = JSON.parse(s.output().match(/PAYLOAD=(.*)/)[1]);
  assert.deepEqual(authors.map(a => `${a.id} ${a.handle}@${a.nodeName}`).sort(), ['ann ann@host.example', 'far-zed zed@far.example']);
});

test('[029] what this server hands on says whose it is, even when its sender didn\'t', T, async (t) => {
  const { near, seed } = two((db) => {
    const wave = db.createWave({ title: 'Ours', createdBy: 'ann', participants: [], privacy: 'crossServer' }).id;
    db.db.prepare("UPDATE waves SET federation_state = 'origin', federation_audience = 'everyone' WHERE id = ?").run(wave);
    for (const name of ['near.example', 'far.example']) db.addWaveFederationNode(wave, name);
    return { wave };
  });
  const s = await startServer(t, { seed, ...FED });
  assert.ok(taken(await near.send(s, 'new_ping', { ...ping({ id: 'near-nell', handle: 'nell', displayName: 'Nell' }), originWaveId: s.seeded.wave })));
  const sent = s.sql("SELECT payload FROM federation_queue WHERE target_node = 'far.example' AND message_type = 'new_ping'");
  assert.equal(sent.length, 1);
  const envelope = JSON.parse(sent[0].payload);
  assert.equal((envelope.payload || envelope).author.nodeName, 'near.example');
});

// ---------------------------------------------------------------------------
// 031: signing in from another server

/** near.example's own server, at an address that isn't its name. `during`: what happens here while it is asked. */
async function home(t, answer = {}) {
  const state = { asked: 0, during: null };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.asked++;
      state.during?.();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ userId: 'near-1', handle: 'nell', displayName: 'Nell', homeNode: 'near.example', reauthenticatedAt: at(1000), ...answer }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  state.url = `http://127.0.0.1:${server.address().port}`;
  return state;
}
const pairedAt = (url, more = () => {}) => two((db) => {
  db.db.prepare("UPDATE federation_nodes SET base_url = ? WHERE node_name = 'near.example'").run(url);
  more(db);
  return {};
});
const cookieOf = (r) => r.headers.get('set-cookie').split(';')[0];
async function begin(s, homeServerUrl = 'near.example') {
  const r = await s.api('POST', '/api/cross-port/initiate', { body: { homeServerUrl } });
  assert.equal(r.status, 200, r.text);
  const url = new URL(r.body.redirectUrl);
  return { origin: url.origin, state: url.searchParams.get('nonce'), Cookie: cookieOf(r) };
}
const finish = (s, b, body = {}) => s.api('POST', '/api/cross-port/session', { headers: { Cookie: b.Cookie }, body: { code: 'c', state: b.state, ...body } });
const accounts = (s) => s.sql("SELECT COUNT(*) AS n FROM users WHERE is_cross_port = 1")[0].n;

test('[031] someone is sent to the address their server was paired with, whatever was typed', T, async (t) => {
  const { seed } = pairedAt('https://near.example');
  const s = await startServer(t, { seed, ...FED });
  for (const typed of ['http://near.example', 'https://near.example', 'near.example']) assert.equal((await begin(s, typed)).origin, 'https://near.example');
});
test('[031] the code goes there too, and the sign-in works', T, async (t) => {
  const near = await home(t);
  const s = await startServer(t, { seed: pairedAt(near.url).seed, ...FED });
  for (const body of [{ homeServerUrl: 'http://near.example' }, {}]) {
    const r = await finish(s, await begin(s), body);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.user.homeNode, 'near.example');
    assert.equal((await s.api('GET', '/api/waves', { token: r.body.token })).status, 200);
  }
  assert.equal(near.asked, 2);
  assert.equal(accounts(s), 1);
});
test('[031] counterfactual: it went wherever the browser said', T, async (t) => {
  const near = await home(t);
  const s = await startServer(t, { seed: pairedAt(near.url).seed, ...FED, patch: { 'server.js': [
    swap("const exchangeUrl = `${new URL(node.baseUrl).origin}/api/federation/cross-port/exchange`;\n    const body = JSON.stringify({\n", "const exchangeUrl = `${new URL(homeServerUrl).origin}/api/federation/cross-port/exchange`;\n    const body = JSON.stringify({\n"),
  ] } });
  assert.equal((await finish(s, await begin(s), { homeServerUrl: 'http://near.example' })).status, 500);
  assert.equal(near.asked, 0);
});

/** Started for near.example, finished naming far.example, which answers for one of its own. */
async function swapHome(t, patch) {
  const far = await home(t, { homeNode: 'far.example', userId: 'far-1' });
  const { seed } = pairedAt('http://127.0.0.1:9', (db) => db.db.prepare("UPDATE federation_nodes SET base_url = ? WHERE node_name = 'far.example'").run(far.url));
  const s = await startServer(t, { seed, ...FED, patch });
  return { status: (await finish(s, await begin(s), { homeServerUrl: 'http://far.example' })).status, asked: far.asked };
}
test('[031] only the server a sign-in was started for can finish it', T, async (t) => {
  assert.deepEqual(await swapHome(t, {}), { status: 400, asked: 0 });
});
test('[031] counterfactual: another ally could', T, async (t) => {
  assert.deepEqual(await swapHome(t, { 'server.js': [
    swap('const homeNode = request.home_node;', 'const homeNode = new URL(homeServerUrl).host;')] }), { status: 200, asked: 1 });
});
test('[031] a sign-in started before the upgrade is started again', T, async (t) => {
  const near = await home(t);
  const s = await startServer(t, { seed: pairedAt(near.url).seed, ...FED });
  const b = await begin(s);
  s.sql('UPDATE cross_port_requests SET home_node = NULL');
  assert.equal((await finish(s, b)).status, 400);
  assert.equal(near.asked, 0);
});

const MEANWHILE = {
  suspended: (s) => s.sql("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'near.example'"),
  removed: (s) => s.sql("DELETE FROM federation_nodes WHERE node_name = 'near.example'"),
  'paired anew': (s) => s.sql("UPDATE federation_nodes SET id = 'another' WHERE node_name = 'near.example'"),
};
async function meanwhile(t, how, patch) {
  const near = await home(t);
  const s = await startServer(t, { seed: pairedAt(near.url).seed, ...FED, patch });
  near.during = () => MEANWHILE[how](s);
  const r = await finish(s, await begin(s));
  assert.equal(near.asked, 1);
  return { status: r.status, accounts: accounts(s), logins: s.sql('SELECT COUNT(*) AS n FROM refresh_tokens')[0].n };
}
for (const how of Object.keys(MEANWHILE)) {
  test(`[031] a home server ${how} while it is asked signs nobody in, and leaves nothing behind`, T, async (t) => {
    assert.deepEqual(await meanwhile(t, how, {}), { status: 403, accounts: 0, logins: 0 });
  });
}
const NO_RELOOK = swap("      if (now?.status !== 'active' || now.id !== node.id) return { refuse: [403, 'Home server is not trusted'] };\n", '');
const NO_ISSUE_CHECK = swap('  if (crossPortStandingWithdrawn(db.findUserById(user.id))) {\n    throw', '  if (false) {\n    throw');
test('[031] issuing checks the home server on its own as well, and takes back the account', T, async (t) => {
  assert.deepEqual(await meanwhile(t, 'suspended', { 'server.js': [NO_RELOOK] }), { status: 403, accounts: 0, logins: 0 });
});
test('[031] counterfactual: they were signed in', T, async (t) => {
  assert.deepEqual(await meanwhile(t, 'suspended', { 'server.js': [NO_RELOOK, NO_ISSUE_CHECK] }), { status: 200, accounts: 1, logins: 1 });
});

/** Someone from near.example, signed in here, confirms at home that it is them. */
async function confirm(t, during, patch) {
  const near = await home(t);
  const s = await startServer(t, { seed: pairedAt(near.url).seed, ...FED, patch });
  const { token } = (await finish(s, await begin(s))).body;
  const started = await s.api('POST', '/api/cross-port/step-up/initiate', { token });
  assert.equal(started.status, 200, started.text);
  near.during = () => during?.(s);
  const r = await s.api('POST', '/api/cross-port/step-up/complete', { token, headers: { Cookie: cookieOf(started) },
    body: { code: 'c', state: new URL(started.body.redirectUrl).searchParams.get('nonce') } });
  return { status: r.status, proof: !!r.body.stepUpToken };
}
const BANNED = (s) => s.sql("UPDATE users SET account_status = 'banned' WHERE is_cross_port = 1");
test('[031] confirming it is you works, and not once the home server or the account was stopped meanwhile', T, async (t) => {
  assert.deepEqual(await confirm(t, null, {}), { status: 200, proof: true });
  assert.deepEqual(await confirm(t, MEANWHILE.suspended, {}), { status: 401, proof: false });
  assert.deepEqual(await confirm(t, BANNED, {}), { status: 403, proof: false });
});
test('[031] counterfactual: the proof was given all the same', T, async (t) => {
  const patch = { 'server.js': [swap("      if (no) return no;\n      if (db.getCrossPortRequest", '      if (db.getCrossPortRequest')] };
  assert.deepEqual(await confirm(t, MEANWHILE.suspended, patch), { status: 200, proof: true });
});

// ---------------------------------------------------------------------------
// F-01: files and recordings

/** bob's wave with a picture, a voice message and a recording, and what he holds to fetch them with. */
async function files(t, patch) {
  const store = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end('film'); });
  await new Promise(r => store.listen(0, '127.0.0.1', r));
  t.after(() => store.close());
  const url = `http://127.0.0.1:${store.address().port}`;
  const { seed } = two((db) => {
    const wave = db.createWave({ title: 'Private', createdBy: 'ann', participants: ['bob'], privacy: 'private' }).id;
    db.bindAttachment({ path: 'messages/pic.png', waveId: wave, uploadedBy: 'ann' });
    db.updateInstanceConfig({ features: { broadcasts: true } });
    const b = db.createBroadcast({ waveId: wave, performerId: 'ann', title: 'Show', createdBy: 'ann' });
    db.setBroadcastRecording(b.id, { recording_status: 'ready', recording_key: 'film.mp4' });
    return { b: b.id };
  });
  const s = await startServer(t, { seed, patch, extra: { ...FED.extra, LIVEKIT_URL: url, LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's'.repeat(32),
    RECORDING_S3_ENDPOINT: url, RECORDING_S3_REGION: 'r', RECORDING_S3_BUCKET: 'b', RECORDING_S3_ACCESS_KEY: 'a', RECORDING_S3_SECRET_KEY: 's' } });
  const dir = path.join(s.dir, 'uploads/messages');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pic.png'), 'picture');
  const session = await s.api('POST', '/api/attachments/session', { token: await s.login('bob') });
  const Cookie = cookieOf(session);
  const link = jwt.sign({ purpose: 'recording', bid: s.seeded.b, uid: 'bob' }, SECRET, { expiresIn: 600 });
  return { s, get: async () => [
    (await s.api('GET', '/uploads/messages/pic.png', { headers: { Cookie } })).status,
    (await s.api('GET', `/api/recordings/${s.seeded.b}/stream?t=${link}`)).status] };
}
const STOPPED = {
  banned: "UPDATE users SET account_status = 'banned' WHERE id = 'bob'",
  disabled: "UPDATE users SET account_status = 'disabled' WHERE id = 'bob'",
  'of a suspended server': "UPDATE users SET is_cross_port = 1, home_node = 'near.example', home_user_id = 'b' WHERE id = 'bob'",
};
test('[F-01] private files and recordings stop at once for an account that may not act', T, async (t) => {
  const { s, get } = await files(t, {});
  s.sql("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'near.example'");
  for (const [how, sql] of Object.entries(STOPPED)) {
    assert.deepEqual(await get(), [200, 200], 'precondition');
    s.sql(sql);
    assert.deepEqual(await get(), [404, 404], how);
    s.sql("UPDATE users SET account_status = 'active', is_cross_port = 0, home_node = NULL, home_user_id = NULL WHERE id = 'bob'");
  }
});
test('[F-01] counterfactual: they were served', T, async (t) => {
  const { s, get } = await files(t, { 'server.js': [
    swap("      if (!inGoodStanding(viewerId)) return [404, { error: 'Not found' }];\n", ''),
    swap("  if (!inGoodStanding(claims.uid)) return res.status(404).json({ error: 'Not found' });\n", '')] });
  s.sql("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'near.example'");
  s.sql(STOPPED['of a suspended server']);
  assert.deepEqual(await get(), [200, 200]);
});

// ---------------------------------------------------------------------------

test('a database from v2.185.12 is brought up to date, and what it held is kept', async (t) => {
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cortex-218513-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const dbPath = path.join(temp, 'x.db');
  let db = new DatabaseSQLite({ dbPath });
  db.cacheRemoteUser({ id: 'far-zed', nodeName: 'far.example', toldBy: 'far.example', handle: 'zed', displayName: 'Zed' });
  db.db.exec('ALTER TABLE remote_users DROP COLUMN told_by; ALTER TABLE cross_port_requests DROP COLUMN home_node;');
  db.db.close();
  db = new DatabaseSQLite({ dbPath });
  const name = () => db.getRemoteUser('far-zed').displayName;
  assert.equal(name(), 'Zed');
  // Nobody kept who told us, so only their own server changes it.
  db.cacheRemoteUser({ id: 'far-zed', nodeName: 'far.example', toldBy: 'near.example', handle: 'zed', displayName: 'False' });
  db.cacheRemoteUser({ id: 'far-zed', nodeName: 'far.example', handle: 'zed', displayName: 'False' });
  assert.equal(name(), 'Zed');
  db.cacheRemoteUser({ id: 'far-zed', nodeName: 'far.example', toldBy: 'far.example', handle: 'zed', displayName: 'Zedd' });
  assert.equal(name(), 'Zedd');
  db.db.close();
});
