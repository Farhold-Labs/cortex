'use strict';

// v2.185.9, finding NEON-018: requests to an address somebody gave go through
// lib/outbound.js, which decides on the address actually connected to. Nothing
// here leaves this machine: names are resolved by the test, and the servers
// contacted are its own, on loopback.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { startServer, swap, swapAll, SECRET, T, root } = require('./lib/batch-2-185-9.cjs');

const lib = () => import('../server/lib/outbound.js');
const blocked = { name: 'OutboundBlockedError', code: 'OUTBOUND_BLOCKED' };

/** A server on loopback that counts what reaches it. */
async function listener(t, handler = (req, res) => res.end('{}')) {
  const seen = [];
  const srv = http.createServer((req, res) => { seen.push(req.url); handler(req, res); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { seen, port: srv.address().port, base: `http://127.0.0.1:${srv.address().port}` };
}
/** Names as the test says. Each name answers with its lists in turn. */
const names = (table) => { const asked = {}; return (host, options, callback) => {
  const lists = table[host]; asked[host] = (asked[host] || 0) + 1;
  if (!lists) return callback(Object.assign(new Error('no such name'), { code: 'ENOTFOUND' }));
  callback(null, lists[Math.min(asked[host], lists.length) - 1].map(address => ({ address, family: address.includes(':') ? 6 : 4 })));
}; };

test('[018] which addresses are public, this network\'s, or never connected to', async () => {
  const { classifyAddress } = await lib();
  const say = { public: ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'],
    local: ['127.0.0.1', '127.9.9.9', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '::1', 'fd12::5', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1'],
    never: ['0.0.0.0', '169.254.1.1', '100.100.100.200', '192.0.2.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', 'fe80::1', 'fe80::1%eth0', 'ff02::1', 'fd00:ec2::254', '2002:7f00:1::', '2001:0:1::', '2001:db8::1', '::ffff:169.254.1.1', '::127.0.0.1', '', 'localhost'] };
  for (const [kind, list] of Object.entries(say)) for (const a of list) assert.equal(classifyAddress(a), kind, a || '(empty)');
});

test('[018] an address on this machine or network is refused, however it is reached', async (t) => {
  const { createOutbound } = await lib();
  const to = await listener(t);
  const lookup = names({ 'inside.example': [['127.0.0.1']], 'changes.example': [['127.0.0.1']], 'localhost.example': [['127.0.0.1']], 'mixed.example': [['10.0.0.1', '127.0.0.1']] });
  const out = createOutbound({}, { lookup });
  for (const host of ['127.0.0.1', '127.1', '2130706433', '[::ffff:127.0.0.1]', 'inside.example', 'localhost.example', 'mixed.example']) {
    await assert.rejects(out.fetch(`http://${host}:${to.port}/`), blocked, host);
  }
  await assert.rejects(out.fetch('http://169.254.1.1/'), blocked);
  assert.deepEqual(to.seen, []);
});

test('[018] the address checked is the one connected to, and a redirect is checked again', async (t) => {
  const { createOutbound } = await lib();
  const inside = await listener(t);
  const first = await listener(t, (req, res) => { res.writeHead(302, { Location: `http://inside.example:${inside.port}/` }); res.end(); });
  const lookup = names({ 'first.example': [['127.0.0.1']], 'inside.example': [['127.0.0.2']] });
  const out = createOutbound({ OUTBOUND_ALLOWED_PRIVATE: `127.0.0.1:${first.port}` }, { lookup });
  const url = `http://first.example:${first.port}/`;
  await assert.rejects(out.fetch(url), { code: 'OUTBOUND_REDIRECT' }, 'not followed unless asked');
  await assert.rejects(out.fetch(url, { redirect: 'follow' }), blocked);
  assert.equal(first.seen.length, 2);
  assert.deepEqual(inside.seen, []);
  // One lookup opens the connection; there is no earlier one to disagree with.
  let lookups = 0;
  const counting = createOutbound({ OUTBOUND_ALLOWED_PRIVATE: '127.0.0.1' }, { lookup: (h, o, cb) => { lookups++; cb(null, [{ address: '127.0.0.1', family: 4 }]); } });
  assert.equal((await counting.fetch(`http://any.example:${inside.port}/`)).status, 200);
  assert.equal(lookups, 1);
});

test('[018] the operator can allow an address on their network, and only that', async (t) => {
  const { createOutbound, parseAllowedPrivate } = await lib();
  const to = await listener(t);
  const other = await listener(t);
  const out = createOutbound({ OUTBOUND_ALLOWED_PRIVATE: `127.0.0.1:${to.port}, 192.168.1.0/24, [fd12::5]:8096` });
  assert.equal((await out.fetch(to.base)).status, 200);
  await assert.rejects(out.fetch(other.base), blocked, 'another port');
  for (const [address, port, may] of [['192.168.1.9', 32400, true], ['::ffff:192.168.1.9', 1234, true], ['192.168.2.9', 80, false], ['fd12::5', 8096, true], ['fd12::5', 80, false], ['fd12::6', 8096, false]]) {
    assert.equal(out.allows(address, port), may, `${address} ${port}`);
  }
  // Nothing opens these, and an entry that can't be read opens nothing.
  assert.equal(createOutbound({ OUTBOUND_ALLOWED_PRIVATE: '169.254.0.0/16' }).allows('169.254.1.1', 80), false);
  assert.equal(createOutbound({ NODE_ENV: 'development' }).allows('169.254.1.1', 80), false);
  assert.deepEqual(parseAllowedPrivate('media.lan, 10.0.0.0/0, 1.2.3.4:99999, 10.0.0.1').invalid, ['media.lan', '10.0.0.0/0', '1.2.3.4:99999']);
  // This machine under its public address: its web ports, and no others.
  const own = createOutbound({}, { interfaces: () => ({ eth0: [{ address: '8.8.4.4' }] }) });
  assert.deepEqual([own.allows('8.8.4.4', 443), own.allows('8.8.4.4', 5432), own.allows('8.8.8.8', 8443)], [true, false, true]);
});

test('[018] otherwise it answers as fetch() does', async (t) => {
  const { createOutbound } = await lib();
  const to = await listener(t, (req, res) => {
    if (req.url === '/gzip') { res.setHeader('Content-Encoding', 'gzip'); return res.end(zlib.gzipSync('hello')); }
    if (req.url === '/empty') { res.statusCode = 204; return res.end(); }
    if (req.url === '/stalls') return res.write('a');
    if (req.url === '/on') { res.writeHead(302, { Location: '/echo' }); return res.end(); }
    let body = ''; req.on('data', d => { body += d; }).on('end', () => res.end(JSON.stringify({ method: req.method, body, type: req.headers['content-type'], length: req.headers['content-length'] })));
  });
  const out = createOutbound({ NODE_ENV: 'test' });
  assert.deepEqual(await (await out.fetch(`${to.base}/echo`, { method: 'POST', headers: { 'Content-Type': 'text/x' }, body: 'é' })).json(), { method: 'POST', body: 'é', type: 'text/x', length: '2' });
  assert.equal(await (await out.fetch(`${to.base}/gzip`)).text(), 'hello');
  assert.equal((await out.fetch(`${to.base}/empty`)).status, 204);
  assert.equal(await (await out.fetch(`${to.base}/gzip`, { method: 'HEAD' })).text(), '', 'an answer to HEAD has no body, whatever it says');
  assert.equal((await out.fetch(`${to.base}/on`, { redirect: 'follow' })).status, 200);
  await assert.rejects((await out.fetch(`${to.base}/gzip`, { maxBytes: 3 })).text(), { code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE' });
  await assert.rejects((await out.fetch(`${to.base}/stalls`, { signal: AbortSignal.timeout(200) })).text(), { name: 'TimeoutError' });
  await assert.rejects(out.fetch('file:///etc/hostname'), TypeError);
  await assert.rejects(out.fetch(`http://u:p@127.0.0.1:${to.port}/`), TypeError);
  await assert.rejects(out.fetch(`http://127.0.0.1:22/`), blocked, 'a port web addresses don\'t use');
});

// ------------------------------------------------------- through the server

const PRODUCTION = { USE_SQLITE: 'true', JWT_SECRET: SECRET, RATE_LIMIT_LOGIN_MAX: '1000' };
const seed = (db) => ({ wave: db.createWave({ title: 'Ours', createdBy: 'adm', participants: [], privacy: 'private' }).id });
const media = async (s, base) => {
  const token = await s.login('ann');
  const jellyfin = await s.api('POST', '/api/jellyfin/connections', { token, body: { serverUrl: base, apiKey: 'k' } });
  const plex = await s.api('POST', '/api/plex/connections', { token, body: { serverUrl: base, accessToken: 'k' } });
  return { jellyfin, plex };
};
test('[018] a media address on the server\'s own network isn\'t contacted, and the answer doesn\'t say whether anything is there', T, async (t) => {
  const to = await listener(t);
  const s = await startServer(t, { env: PRODUCTION, seed });
  const there = await media(s, to.base);
  const nothing = await media(s, 'http://127.0.0.1:9000');
  assert.deepEqual(to.seen, []);
  for (const kind of ['jellyfin', 'plex']) {
    assert.equal(there[kind].status, 502);
    assert.deepEqual([there[kind].status, there[kind].body], [nothing[kind].status, nothing[kind].body]);
  }
});
test('[018] one its operator allows is', T, async (t) => {
  const to = await listener(t);
  const s = await startServer(t, { env: { ...PRODUCTION, OUTBOUND_ALLOWED_PRIVATE: `127.0.0.1:${to.port}` }, seed });
  await media(s, to.base);
  assert.ok(to.seen.includes('/System/Info') && to.seen.includes('/'), to.seen.join());
});
test('[018] counterfactual: with a plain fetch, it is contacted', T, async (t) => {
  const to = await listener(t);
  const s = await startServer(t, { env: PRODUCTION, seed, patch: { 'server.js': [swapAll('await outboundFetch(', 'await fetch(')] } });
  await media(s, to.base);
  assert.ok(to.seen.includes('/System/Info') && to.seen.includes('/'), to.seen.join());
});

const webhook = async (s, url) => (await s.api('POST', `/api/waves/${s.seeded.wave}/webhooks`, { token: await s.login('adm'), body: { name: 'Hook', url } })).status;
test('[018] a webhook\'s address is https, or a local one the operator allows', T, async (t) => {
  const s = await startServer(t, { env: { ...PRODUCTION, OUTBOUND_ALLOWED_PRIVATE: '127.0.0.1:8123' }, seed });
  assert.equal(await webhook(s, 'https://hooks.example/x'), 201);
  assert.equal(await webhook(s, 'http://127.0.0.1:8123/x'), 201);
  for (const url of ['http://localhost.example/x', 'http://127.0.0.1:8124/x', 'http://hooks.example/x', 'ftp://hooks.example/x', 'nonsense']) {
    assert.equal(await webhook(s, url), 400, url);
  }
});
test('[018] a push address is a browser\'s push service or an app\'s token', T, async (t) => {
  const vapid = require(path.join(root, 'server/node_modules/web-push')).generateVAPIDKeys();
  const s = await startServer(t, { env: { ...PRODUCTION, VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_EMAIL: 'mailto:a@example.test' }, seed });
  const token = await s.login('ann');
  const add = async (endpoint) => (await s.api('POST', '/api/push/subscribe', { token, body: { subscription: { endpoint, keys: { p256dh: 'x', auth: 'y' } } } })).status;
  assert.deepEqual([await add('https://push.example/a'), await add('fcm:abc'), await add('http://push.example/a'), await add('file:///a'), await add({})], [200, 200, 400, 400, 400]);
});

test('[018] no request to a given address is made with a plain fetch', () => {
  // The ones left go to services named in the code. A new one belongs in lib/outbound.js.
  const FIXED = /^(?:'https:\/\/|url\b|`https:\/\/plex\.tv|searchUrl|trendingUrl|featuredUrl|currentUrl|alertsUrl|target\b|embed\.oembedUrl)/;
  const src = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
  const calls = [...src.matchAll(/(?<![\w.])fetch\(([^\n]*)/g)].filter(m => !/^\s*(\/\/|\*)/.test(src.slice(src.lastIndexOf('\n', m.index) + 1, m.index + 1)));
  assert.ok(calls.length > 10);
  for (const c of calls) assert.match(c[1], FIXED);
  // Every one named `url` is built from a literal address just above it.
  for (const c of calls.filter(m => m[1].startsWith('url'))) {
    assert.match(src.slice(Math.max(0, c.index - 1500), c.index), /url = [`'"]https?:\/\/[a-z.-]+\/|new URL\([`'"]https:\/\/|\} = CRAWL_PROBES\[/);
  }
  for (const file of ['lib/media-proxy.js']) assert.ok(!/(?<![\w.])fetch\(/.test(fs.readFileSync(path.join(root, 'server', file), 'utf8')), file);
  assert.equal(src.split('agent: outbound.httpsAgent').length, 3, 'both places that send a web push');
});
