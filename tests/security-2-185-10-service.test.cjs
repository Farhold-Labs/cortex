'use strict';

// v2.185.10: findings NEON-021 and NEON-022 of the independent audit of
// 2026-12-24, and one found while fixing them. Against a real server:
//   - a socket whose message can't be taken is closed, and the server goes on;
//   - sockets are counted by the address the proxy saw, not one a client wrote,
//     in bounded memory, and one that doesn't sign in is closed;
//   - a failing sweep, notification or request is logged, and the server goes on;
//   - asked to stop, it closes its sockets and its database and leaves.
// Counterfactuals run the same with the fix taken out of a copy.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, swap, T, root } = require('./lib/batch-2-185-9.cjs');
const WebSocket = createRequire(path.join(root, 'server/package.json'))('ws');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms, what) => { const end = Date.now() + ms; while (!(await fn())) { assert.ok(Date.now() < end, `waited for: ${what}`); await sleep(50); } };

/** A socket: { ws, opened, closed: Promise<{code, reason}>, got: [messages] }. */
function socket(s, { from, token } = {}) {
  const ws = new WebSocket(`ws://${s.host}`, { headers: from ? { 'X-Forwarded-For': from } : {} });
  const out = { ws, got: [] };
  ws.on('error', () => {});
  ws.on('message', (d) => out.got.push(JSON.parse(d.toString())));
  out.opened = new Promise(r => ws.on('open', () => { if (token) ws.send(JSON.stringify({ type: 'auth', token })); r(true); }));
  out.closed = new Promise(r => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
  out.signedIn = async () => { await out.opened; await until(() => out.got.some(m => m.type === 'auth_success'), 5000, 'signed in'); return out; };
  return out;
}
const alive = async (s) => (await s.api('GET', '/api/health').catch(() => ({ status: 0 }))).status === 200;

// ---------------------------------------------------------------------------
// A message that can't be taken

const TOO_LONG = 'x'.repeat(20001); // one more than the server takes
const NO_LISTENER = { 'server.js': [swap("  ws.on('error', (err) => console.warn(`🔌 WebSocket closed: ${err.code || err.message}`));\n", ''),
  // The net under it is newer too: without either, this is v2.185.9.
  swap("process.on('uncaughtException'", "process.on('never'")] };

test('a message that is too long closes its own socket and nothing else', T, async (t) => {
  const s = await startServer(t);
  const other = await socket(s, { token: await s.login('ann') }).signedIn();
  const one = socket(s); await one.opened; one.ws.send(TOO_LONG);
  assert.equal((await one.closed).code, 1009);
  assert.ok(await alive(s));
  other.ws.send(JSON.stringify({ type: 'ping' }));
  await until(() => other.got.some(m => m.type === 'pong'), 3000, 'the other socket still answered');
  other.ws.terminate();
});
test('counterfactual: without a listener the server stops', T, async (t) => {
  const s = await startServer(t, { patch: NO_LISTENER });
  const one = socket(s); await one.opened; one.ws.send(TOO_LONG);
  await until(async () => !(await alive(s)), 5000, 'the server to stop');
});

// ---------------------------------------------------------------------------
// Counting sockets

/** Twelve sockets, each claiming an address of its own before the proxy's. How many were let in? */
async function admitted(s, header, count = 12) {
  const all = Array.from({ length: count }, (_, i) => socket(s, { from: header(i) }));
  const ended = await Promise.all(all.map(async x => Promise.race([x.closed, sleep(700).then(() => null)])));
  all.forEach(x => x.ws.terminate());
  assert.ok(ended.every(e => e === null || e.code === 1013), JSON.stringify(ended));
  return ended.filter(e => e === null).length;
}
const TEN = { WS_CONNECTIONS_PER_MINUTE: '10' };
test('sockets are counted by the address the proxy saw', T, async (t) => {
  const s = await startServer(t, { extra: TEN });
  assert.equal(await admitted(s, i => `198.51.100.${i}, 203.0.113.7`), 10, 'one address, whatever it says it is');
  assert.equal(await admitted(s, i => `203.0.113.${100 + i}`), 12, 'twelve people are twelve');
  assert.equal(await admitted(s, i => `2001:db8:1:1::${i + 1}`), 10, 'an IPv6 subscriber is one');
});
test('a proxy that passes no address on: everyone shares a larger number, and the log says why', T, async (t) => {
  const s = await startServer(t, { extra: TEN });
  assert.equal(await admitted(s, () => undefined), 12);
  assert.equal(s.output().split('A socket arrived without X-Forwarded-For').length, 2, 'said once');
  assert.equal(await admitted(s, () => '203.0.113.7'), 10, 'one that names it is still held to ten');
});
test('without a proxy, an address is its own', T, async (t) => {
  const s = await startServer(t, { extra: { ...TEN, TRUST_PROXY: '0' } });
  assert.equal(await admitted(s, i => `198.51.100.${i}`), 10, 'the header means nothing');
  assert.doesNotMatch(s.output(), /A socket arrived without/);
});
test('unless told otherwise, a household comes back together', T, async (t) => {
  const s = await startServer(t);
  assert.equal(await admitted(s, () => '203.0.113.7', 40), 40);
  assert.equal(await admitted(s, () => '203.0.113.7', 40), 20, 'sixty a minute');
});
test('the app spreads out its attempts, and waits longer when told to try later', async () => {
  const src = require('node:fs').readFileSync(path.join(root, 'client/src/hooks/useWebSocket.js'), 'utf8');
  const from = src.indexOf('const RECONNECT_DELAY_MS'); const to = src.indexOf('// ============ WEBSOCKET HOOK');
  const { reconnectDelay } = await import(`data:text/javascript,${encodeURIComponent(src.slice(from, to))}`);
  assert.deepEqual([reconnectDelay(0, 0), reconnectDelay(0, 1)], [1500, 3000]);
  assert.deepEqual([1, 2, 3, 4, 5, 50].map(n => reconnectDelay(n, 1)), [6000, 12000, 24000, 48000, 60000, 60000]);
  assert.match(src, /event\?\.code === 1013\) refusals \+= 1;/); assert.match(src, /'auth_success'\) \{\n\s+refusals = 0;/);
});
test('counterfactual: by the first address, each is somebody else', T, async (t) => {
  const s = await startServer(t, { extra: TEN, patch: { 'server.js': [swap("wsConnections.hit(addressKey(from)", "wsConnections.hit(req.headers['x-forwarded-for'].split(',')[0]")] } });
  assert.equal(await admitted(s, i => `198.51.100.${i}, 203.0.113.7`), 12);
});
test('what is kept of an address is the proxy\'s, too', T, async (t) => {
  const s = await startServer(t);
  const r = await s.api('POST', '/api/auth/login', { body: { handle: 'ann', password: 'Audit-Fixes-3!', supportsRefresh: true }, headers: { 'X-Forwarded-For': '198.51.100.9, 203.0.113.7' } });
  assert.equal(r.status, 200);
  const kept = s.sql('SELECT ip_address AS ip FROM user_sessions').concat(s.sql('SELECT ip_address AS ip FROM refresh_tokens')).map(x => x.ip);
  assert.ok(kept.length >= 2 && kept.every(ip => ip.startsWith('203.0.113.')), kept.join());
});
test('TRUST_PROXY says who the proxies are, and nonsense stops the server', T, async (t) => {
  const direct = await startServer(t, { extra: { ...TEN, TRUST_PROXY: '0' } });
  assert.equal(await admitted(direct, i => `203.0.113.${i}`), 10, 'reached directly: the header is nobody\'s');
  const two = await startServer(t, { extra: { TRUST_PROXY: '2' } });
  assert.equal(await admitted(two, i => `198.51.100.1, 203.0.113.${i}, 10.0.0.1`), 12);
  const wrong = await startServer(t, { extra: { TRUST_PROXY: 'true' }, boots: false });
  assert.equal(wrong.code, 1); assert.match(wrong.output, /TRUST_PROXY/);
});
test('a socket that doesn\'t sign in is closed, one that has is not', T, async (t) => {
  const s = await startServer(t, { extra: { WS_AUTH_TIMEOUT_MS: '600' } });
  const quiet = socket(s); const known = await socket(s, { token: await s.login('ann') }).signedIn();
  assert.deepEqual(await quiet.closed, { code: 1013, reason: 'Not signed in' });
  await sleep(500);
  assert.equal(known.ws.readyState, 1); known.ws.terminate();
});

test('addresses are read from the trusted end', async () => {
  const { parseTrustProxy, clientAddress, addressKey } = await import('../server/lib/client-address.js');
  assert.deepEqual(['', '0', '2', 'loopback, 10.0.0.0/8', '::1'].map(v => parseTrustProxy(v).value), [1, 0, 2, ['loopback', '10.0.0.0/8'], ['::1']]);
  for (const bad of ['true', '11', '-1', '1.5', 'nginx', '10.0.0.0/33', '0.0.0.0/0', '::/0', ',', '10.0.0.1/8/8']) assert.ok(parseTrustProxy(bad).error, bad);
  const express = createRequire(path.join(root, 'server/package.json'))('express');
  const ask = (trust, remote, header) => {
    const app = express(); app.set('trust proxy', trust);
    const req = { socket: { remoteAddress: remote }, headers: header === undefined ? {} : { 'x-forwarded-for': header } };
    const mine = clientAddress(req, app.get('trust proxy fn'));
    // Express's own answer, for the same request.
    const theirs = Object.create(express.request, { app: { value: app }, socket: { value: req.socket }, connection: { value: req.socket }, headers: { value: req.headers } }).ip;
    return [mine, String(theirs).replace(/^::ffff:/, '')];
  };
  for (const [trust, remote, header, want] of [
    [1, '127.0.0.1', '203.0.113.7', '203.0.113.7'],
    [1, '::ffff:127.0.0.1', '9.9.9.9, 203.0.113.7', '203.0.113.7'],
    [1, '127.0.0.1', undefined, '127.0.0.1'],
    [2, '127.0.0.1', '9.9.9.9, 203.0.113.7, 10.0.0.1', '203.0.113.7'],
    [0, '198.51.100.4', '203.0.113.7', '198.51.100.4'],
    [['loopback'], '127.0.0.1', '9.9.9.9, 203.0.113.7', '203.0.113.7'],
    [['loopback'], '198.51.100.4', '203.0.113.7', '198.51.100.4'],
  ]) assert.deepEqual(ask(trust, remote, header), [want, want], `${trust} ${remote} ${header}`);
  assert.equal(ask(1, '127.0.0.1', 'not an address')[0], '127.0.0.1');
  assert.equal(addressKey('2001:DB8:1:1::5'), addressKey('2001:db8:1:1:ffff::'));
  assert.notEqual(addressKey('2001:db8:1:1::5'), addressKey('2001:db8:1:2::5'));
  assert.equal(addressKey('203.0.113.7'), '203.0.113.7');
});
test('the counts stay within their number, and keep who is limited', async () => {
  const { RateWindows } = await import('../server/lib/rate-windows.js');
  const w = new RateWindows({ maxKeys: 100 });
  for (let i = 0; i < 5000; i++) { w.hit(`k${i}`, 3, 1000, 1); assert.ok(w.size <= 100); }
  assert.deepEqual([1, 2, 3, 4].map(() => w.hit('one', 3, 1000, 10)), [true, true, true, false]);
  assert.equal(w.hit('one', 3, 1000, 1009), false);
  assert.equal(w.hit('one', 3, 1000, 1010), true, 'a new window');
  w.hit('two', 3, 5000, 1010); w.sweep(2500);
  assert.equal(w.size, 1);
});

// ---------------------------------------------------------------------------
// Things that fail

// The database answers "locked" for whoever has this name, while the switch file exists.
const FAULT = (file) => swap('  findUserById(id) {', `  findUserById(id) {\n    if (id === 'bob' && globalThis.__faultOn?.(${JSON.stringify(file)})) throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });`);
const READS_SWITCH = "import fsForFault from 'node:fs';\nglobalThis.__faultOn = (f) => fsForFault.existsSync(f);\n";
const NO_NET = swap("process.on('unhandledRejection'", "process.on('never'");
const NO_NET2 = swap("process.on('uncaughtException'", "process.on('never2'");

async function withFault(t, patch, extra = {}) {
  const file = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cortex-fault-')), 'on');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const s = await startServer(t, { extra: { SOCKET_REVALIDATE_MS: '1000', ...extra }, seed: (db) => ({ wave: db.createWave({ title: 'Us', createdBy: 'ann', participants: ['bob', 'cat'], privacy: 'private' }).id }),
    patch: { 'database-sqlite.js': [(src) => READS_SWITCH + src, FAULT(file)], 'server.js': patch } });
  return { s, on: () => fs.writeFileSync(file, ''), off: () => fs.rmSync(file, { force: true }) };
}

test('a check that fails for one person is made for the others, and again', T, async (t) => {
  const { s, on, off } = await withFault(t, []);
  const bob = await socket(s, { token: await s.login('bob') }).signedIn();
  const cat = await socket(s, { token: await s.login('cat') }).signedIn();
  on();
  await until(() => /\[sockets\] could not check bob/.test(s.output()), 5000, 'the failure in the log');
  s.sql("UPDATE users SET account_status = 'disabled' WHERE id = 'cat'");
  assert.equal((await cat.closed).code, 1008, 'cat, who comes after bob, is still checked');
  assert.equal(bob.ws.readyState, 1);
  off();
  s.sql("UPDATE users SET account_status = 'disabled' WHERE id = 'bob'");
  assert.equal((await bob.closed).code, 1008);
  assert.ok(await alive(s));
});
test('counterfactual: unguarded, one busy moment stops the server', T, async (t) => {
  const { s, on } = await withFault(t, [NO_NET, NO_NET2,
    swap("    try { revalidateSockets(userId, sockets); } catch (err) { console.error(`[sockets] could not check ${userId}, trying again: ${err.message}`); }", '    revalidateSockets(userId, sockets);'),
    swap("jobs.every('socket check', () => {", 'setInterval(() => {')]);
  await socket(s, { token: await s.login('bob') }).signedIn();
  on();
  await until(async () => !(await alive(s)), 6000, 'the server to stop');
});

const BROKEN_PUSH = swap('async function deliverPushNotification(userId, payload) {\n', "async function deliverPushNotification(userId, payload) {\n  throw new Error('database is locked');\n");
/** ann writes in her wave; bob, who isn't here, is told. */
const writes = async (s) => s.api('POST', '/api/pings', { token: await s.login('ann'), body: { waveId: s.seeded, wave_id: s.seeded, content: 'hello @bob' } }).catch(() => ({ status: 0 }));
const seedWave = (db) => db.createWave({ title: 'Us', createdBy: 'ann', participants: ['bob'], privacy: 'private' }).id;
test('a notification that fails is logged, and the message is there', T, async (t) => {
  const s = await startServer(t, { seed: seedWave, patch: { 'server.js': [BROKEN_PUSH] } });
  assert.ok([200, 201].includes((await writes(s)).status));
  await until(() => /\[push\] could not notify bob: database is locked/.test(s.output()), 3000, 'the failure in the log');
  assert.doesNotMatch(s.output(), /Unhandled/);
  assert.ok(await alive(s));
});
// Calls made after a message is stored are caught by what makes them. The
// others, a turn at a table for one, are made and forgotten, like this.
const FORGETS = swap("app.use(helmet(", "app.get('/api/test-tells', (req, res) => { sendPushNotification('bob', { title: 'x', body: 'y' }); res.json({ ok: true }); });\napp.use(helmet(");
test('nor does one whose caller doesn\'t wait for it', T, async (t) => {
  const s = await startServer(t, { patch: { 'server.js': [BROKEN_PUSH, FORGETS] } });
  assert.equal((await s.api('GET', '/api/test-tells')).status, 200);
  await sleep(300);
  assert.doesNotMatch(s.output(), /Unhandled/); assert.ok(await alive(s));
});
test('counterfactual: uncaught, it stops the server', T, async (t) => {
  const s = await startServer(t, { patch: { 'server.js': [BROKEN_PUSH, FORGETS, NO_NET, NO_NET2,
    swap("    console.error(`[push] could not notify ${userId}: ${err.message}`);", '    throw err;')] } });
  await s.api('GET', '/api/test-tells').catch(() => null);
  await until(async () => !(await alive(s)), 5000, 'the server to stop');
});

const ASYNC_ROUTE = swap("app.use(helmet(", "app.get('/api/test-fails', async () => { await null; throw new Error('broken inside'); });\napp.use(helmet(");
test('a request that fails later is answered, and says nothing of why', T, async (t) => {
  const s = await startServer(t, { patch: { 'server.js': [ASYNC_ROUTE] } });
  const r = await s.api('GET', '/api/test-fails');
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: 'Something went wrong. Please try again.' });
  assert.match(s.output(), /GET \/api\/test-fails failed: Error: broken inside/);
  assert.ok(await alive(s));
});
test('counterfactual: uncaught, a failed request stops it', T, async (t) => {
  const s = await startServer(t, { patch: { 'server.js': [ASYNC_ROUTE, swap('catchAsyncHandlers(app);\n', ''), NO_NET, NO_NET2] } });
  await s.api('GET', '/api/test-fails').catch(() => null);
  await until(async () => !(await alive(s)), 5000, 'the server to stop');
});

test('jobs outlive a failed run, and none starts after stopping', async () => {
  const { Jobs, createStopper } = await import('../server/lib/process-life.js');
  const log = []; const jobs = new Jobs({ log: (l) => log.push(l) });
  let runs = 0; let release; const slow = new Promise(r => { release = r; });
  jobs.every('sync', () => { runs += 1; throw new Error('a'); }, 5);
  jobs.run('async', async () => { throw new Error('b'); });
  jobs.run('slow', () => slow);
  await sleep(60);
  assert.ok(runs > 2); assert.ok(log.includes('[sync] failed: a') && log.includes('[async] failed: b'));
  let ended = false; const stopped = jobs.stop().then(() => { ended = true; });
  const n = runs; await sleep(40);
  assert.equal(runs, n); assert.equal(ended, false, 'waits for the one under way');
  release(); await stopped;
  jobs.run('late', () => { runs = -1; }); assert.equal(runs, n);
  // Stopping: once, in order, and in time even if something hangs.
  const order = [];
  const stop = createStopper({ drain: () => new Promise(() => {}), finish: () => order.push('database'), exit: (c) => order.push(c), graceMs: 50, log: () => {} });
  await Promise.all([stop('a'), stop('b', 1)]);
  assert.deepEqual(order, ['database', 0]);
});

// ---------------------------------------------------------------------------
// Stopping

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`asked to stop with ${signal}, it closes sockets and database and leaves`, T, async (t) => {
    const s = await startServer(t, { patch: { 'server.js': [(src) => `${src}\nconsole.log('T_PID=' + process.pid);\n`] } });
    const ann = await socket(s, { token: await s.login('ann') }).signedIn();
    await until(() => /T_PID=\d+/.test(s.output()), 2000, 'its number');
    const pid = Number(s.output().match(/T_PID=(\d+)/)[1]);
    const started = Date.now();
    process.kill(pid, signal);
    assert.deepEqual(await ann.closed, { code: 1012, reason: 'Server restarting' });
    await until(() => /Stopped/.test(s.output()), 1600, 'it to stop before PM2 would kill it');
    assert.ok(Date.now() - started < 1600);
    assert.ok(!(await alive(s)));
    assert.equal(s.sql('SELECT COUNT(*) AS n FROM users')[0].n, 4);
    assert.doesNotMatch(s.output(), /closing the database:|Uncaught/);
  });
}

// ---------------------------------------------------------------------------
// A recording that can't be read (review round 2)

/** Two recordings: one good, one the server may not read. */
function recordings(s) {
  const fs = require('node:fs'); const dir = path.join(s.dir, 'uploads/media'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'good-1.mp4'), '0123456789'); fs.writeFileSync(path.join(dir, 'bad-2.mp4'), 'x'); fs.chmodSync(path.join(dir, 'bad-2.mp4'), 0);
}
const notRoot = process.getuid?.() === 0 ? { ...T, skip: 'root can read anything' } : T;
test('one that can\'t be read is an error, and nothing else stops', notRoot, async (t) => {
  const s = await startServer(t); recordings(s); const token = await s.login('ann');
  const get = (name, range) => s.api('GET', `/api/media/${name}`, { token, headers: range ? { Range: range } : {} });
  assert.equal((await get('bad-2.mp4')).status, 500); assert.equal((await get('bad-2.mp4', 'bytes=0-0')).status, 500);
  assert.equal((await get('gone-3.mp4')).status, 404);
  const whole = await get('good-1.mp4');
  assert.deepEqual([whole.status, whole.text, whole.headers.get('content-type'), whole.headers.get('accept-ranges'), whole.headers.get('cache-control')], [200, '0123456789', 'video/mp4', 'bytes', 'private, no-cache']);
  const part = async (range) => { const r = await get('good-1.mp4', range); return [r.status, r.text, r.headers.get('content-range')]; };
  assert.deepEqual(await part('bytes=2-4'), [206, '234', 'bytes 2-4/10']);
  assert.deepEqual(await part('bytes=7-'), [206, '789', 'bytes 7-9/10']);
  assert.deepEqual(await part('bytes=-3'), [206, '789', 'bytes 7-9/10']);
  assert.deepEqual(await part('bytes=7-99'), [206, '789', 'bytes 7-9/10']);
  assert.equal((await part('bytes=50-60'))[0], 416); assert.ok([200, 416].includes((await part('bytes=5-2'))[0]));
  assert.ok(await alive(s)); assert.doesNotMatch(s.output(), /Uncaught/);
});
test('counterfactual: read by hand, it stopped the server', notRoot, async (t) => {
  const s = await startServer(t, { patch: { 'server.js': [swap("    res.sendFile(filename, {", "    if (filename) return fs.createReadStream(filepath).pipe(res);\n    res.sendFile(filename, {")] } });
  recordings(s); const token = await s.login('ann');
  await s.api('GET', '/api/media/bad-2.mp4', { token }).catch(() => null);
  await until(async () => !(await alive(s)), 5000, 'the server to stop');
});
