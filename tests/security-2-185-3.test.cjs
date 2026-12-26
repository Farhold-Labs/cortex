'use strict';

// v2.185.3: findings NEON-001 to 006 and 017 of the independent audit of
// 2026-12-24. Each group runs against a real server, then against a copy with
// that fix taken out, where the same checks must come out the other way.
//
//   001  /api/auth/reauth takes only a session token this server signed and
//        still holds, counts wrong passwords, and leaves two-factor to sign-in
//   002  /uploads knows a file by one spelling of its path
//   003  shared links: a channel's or particular people's wave is not everyone's,
//        and nothing is said about a ping that isn't
//   004  pairing keeps the key read from the other server's own address, however
//        a request in its name arrives or is accepted
//   005  message previews are parsed without loading or running anything
//   006  an active authenticator can't be set up again; turning two-factor on
//        asks for the password; email two-factor can be turned off
//   017  no plaintext email address beside its encrypted copy

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const Sqlite = serverRequire('better-sqlite3');
const jwt = serverRequire('jsonwebtoken');
const { authenticator } = serverRequire('otplib');
const PASSWORD = 'Audit-Fixes-1!';
const SECRET = 'isolated-2-185-3-signing-key-000000000000';
const EMAIL_KEY = 'a1'.repeat(32);
const T = { timeout: 60000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

/** Replace exactly one occurrence, or say the counterfactual is out of date. */
const swap = (find, put) => (src) => {
  assert.equal(src.split(find).length, 2, `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replace(find, () => put);
};

async function startServer(t, { patch = [], dbPatch = [], env = {}, seed } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21853-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const outbox = path.join(temp, 'outbox');
  const rewrite = (name, list, tail = '') => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, list.reduce((s, f) => f(s), fs.readFileSync(file, 'utf8')) + tail);
  };
  rewrite('server.js', patch, `
;(() => {
  const mail = getEmailService();
  mail.configured = true;
  mail.sendMFACode = async (to, code) => { fs.appendFileSync(${JSON.stringify(outbox)}, code + '\\n'); return { success: true }; };
})();
server.on('listening', () => console.log('T21853_PORT=' + server.address().port));
`);
  rewrite('database-sqlite.js', dbPatch);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath });
  const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const id of ['ann', 'bob', 'cat']) db.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
  const seeded = seed?.(db, dir);
  db.db.close();

  let output = '', base;
  const start = async () => {
    output = '';
    child = spawn(process.execPath, ['server.js'], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
        JWT_SECRET: SECRET, FEDERATION_ENABLED: 'false', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000', ...env,
      },
    });
    child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
    const until = Date.now() + 25000;
    while (!/T21853_PORT=(\d+)/.test(output)) {
      if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
      await new Promise(r => setTimeout(r, 50));
    }
    base = `http://127.0.0.1:${output.match(/T21853_PORT=(\d+)/)[1]}`;
  };
  await start();
  const api = async (method, p, { token, body, stepUp, headers = {} } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const sql = (q, ...args) => { const d = new Sqlite(dbPath); try { return d.prepare(q)[/^\s*select/i.test(q) ? 'all' : 'run'](...args); } finally { d.close(); } };
  return {
    api, sql, seeded, dir, host: () => base.slice(7), output: () => output,
    login: async (h) => (await api('POST', '/api/auth/login', { body: { handle: h, password: PASSWORD } })).body.token,
    stepUp: async (token) => (await api('POST', '/api/auth/step-up', { token, body: { password: PASSWORD } })).body.stepUpToken,
    sent: () => (fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8').trim().split('\n') : []),
    // As written: fetch() would tidy the path before sending it.
    rawGet: (p) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: base.split(':').pop(), path: p }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
    }),
    restart: async () => { const gone = new Promise(r => child.once('exit', r)); child.kill('SIGTERM'); await gone; await start(); },
  };
}

// ---------------------------------------------------------------- 001 reauth

const reauth = (s, token, password = PASSWORD) => s.api('POST', '/api/auth/reauth', { token, body: { password, supportsRefresh: true } });
const now = () => Math.floor(Date.now() / 1000);
/** A session as it is when its token expired `ago` seconds ago. */
function expiredSession(s, userId, ago) {
  const token = jwt.sign({ userId, handle: userId, jti: crypto.randomUUID(), iat: now() - ago - 3600, exp: now() - ago }, SECRET);
  s.sql(`INSERT INTO user_sessions (id, user_id, token_hash, device_info, ip_address, created_at, last_active, expires_at, revoked)
         VALUES (?, ?, ?, 'test', '', ?, ?, ?, 0)`, crypto.randomUUID(), userId, crypto.createHash('sha256').update(token).digest('hex'),
  new Date().toISOString(), new Date().toISOString(), new Date((now() - ago) * 1000).toISOString());
  return token;
}

test('[001] renewing an expired session: only a session this server signed and holds', T, async (t) => {
  const s = await startServer(t);
  // What it is for still works, and again if the answer was lost.
  const lapsed = expiredSession(s, 'ann', 600);
  assert.equal((await s.api('GET', '/api/auth/me', { token: lapsed })).status, 401);
  const ok = await reauth(s, lapsed);
  assert.equal(ok.status, 200, ok.text);
  assert.equal((await s.api('GET', '/api/auth/me', { token: ok.body.token })).status, 200);
  assert.equal((await reauth(s, lapsed)).status, 200, 'a lost answer can be asked for again');

  const claims = { userId: 'ann', handle: 'ann' };
  const refused = {
    'signed with another key': jwt.sign(claims, 'some-other-signing-key', { expiresIn: '1h' }),
    'with no expiry': jwt.sign(claims, SECRET),
    'not a session: step-up proof': jwt.sign({ ...claims, purpose: 'step-up' }, SECRET, { expiresIn: '1h' }),
    'signed here but not a session it holds': jwt.sign(claims, SECRET, { expiresIn: '1h' }),
    'expired longer than the grace period': expiredSession(s, 'ann', 2 * 3600),
  };
  for (const [what, token] of Object.entries(refused)) {
    const r = await reauth(s, token);
    assert.equal(r.status, 401, `${what}: ${r.text}`);
    assert.equal(r.body.token, undefined, what);
  }
  const signedOut = await s.login('ann');
  assert.equal((await s.api('POST', '/api/auth/logout', { token: signedOut })).status, 200);
  assert.equal((await reauth(s, signedOut)).status, 401, 'a session that was signed out');
});

test('[001] wrong passwords count towards the lock, as at sign-in', T, async (t) => {
  const s = await startServer(t);
  const token = await s.login('bob');
  let r, tries = 0;
  do { r = await reauth(s, token, 'not-the-password'); tries++; } while (r.status === 401 && tries < 30);
  assert.equal(r.status, 429, r.text);
  assert.equal((await reauth(s, token)).status, 429, 'locked, right password or not');
  assert.equal((await s.api('POST', '/api/auth/login', { body: { handle: 'bob', password: PASSWORD } })).status, 429);
});

test('[001] an account with two-factor signs in again instead', T, async (t) => {
  const s = await startServer(t);
  const token = await s.login('cat');
  s.sql(`INSERT INTO user_mfa (user_id, email_mfa_enabled, created_at, updated_at) VALUES ('cat', 1, ?, ?)`, new Date().toISOString(), new Date().toISOString());
  const r = await reauth(s, token);
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'MFA_REQUIRED');
  assert.equal(r.body.token, undefined);
});

test('[001] counterfactual: with the token only read, one signed elsewhere is taken', T, async (t) => {
  const s = await startServer(t, { patch: [
    swap("decoded = jwt.verify(expiredToken, JWT_SECRET, { algorithms: ['HS256'], ignoreExpiration: true });", 'decoded = jwt.decode(expiredToken);'),
    swap('    let refused = sessionRefusal();\n', '    let refused = null;\n'),
    swap('    refused = sessionRefusal();\n', ''),
    swap('    if (db.hasMfaEnabled?.(user.id)) {\n      return res.status(401)', '    if (false) {\n      return res.status(401)'),
  ] });
  s.sql(`INSERT INTO user_mfa (user_id, email_mfa_enabled, created_at, updated_at) VALUES ('cat', 1, ?, ?)`, new Date().toISOString(), new Date().toISOString());
  const r = await reauth(s, jwt.sign({ userId: 'cat', handle: 'cat' }, 'some-other-signing-key', { expiresIn: '1h' }));
  assert.equal(r.status, 200);
  assert.ok(r.body.token);
});

test('[001] the hourly cleanup leaves a just-expired session for the grace period', async () => {
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath: ':memory:' });
  db.createUser({ id: 'u', handle: 'u', passwordHash: 'x', displayName: 'u' });
  const add = (id, hoursAgo) => db.db.prepare(`INSERT INTO user_sessions (id, user_id, token_hash, created_at, last_active, expires_at, revoked) VALUES (?, 'u', ?, ?, ?, ?, 0)`)
    .run(id, id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() - hoursAgo * 3600e3).toISOString());
  add('just', 0.9); add('old', 3); add('live', -5);
  assert.equal(db.cleanupExpiredSessions(), 1);
  assert.deepEqual(db.db.prepare('SELECT id FROM user_sessions ORDER BY id').all().map(r => r.id), ['just', 'live']);
  db.db.close();
});

// --------------------------------------------------------------- 002 uploads

const seedFiles = (db, dir) => {
  const wave = db.createWave({ title: 'Private', createdBy: 'ann', participants: [], privacy: 'private' });
  fs.mkdirSync(path.join(dir, 'uploads/messages'), { recursive: true });
  for (const f of ['kept.png', 'open.png']) fs.writeFileSync(path.join(dir, 'uploads/messages', f), 'x');
  db.bindAttachment({ path: 'messages/kept.png', waveId: wave.id, uploadedBy: 'ann' });
};
const SPELLINGS = ['/uploads/messages//kept.png', '/uploads/messages/./kept.png', '/uploads/messages/%2e/kept.png', '/uploads/messages%2F%2Fkept.png'];

test('[002] a wave\'s file is refused however its path is spelled; an open one is served', T, async (t) => {
  const s = await startServer(t, { seed: seedFiles });
  assert.ok([401, 403].includes(await s.rawGet('/uploads/messages/kept.png')));
  for (const p of SPELLINGS) assert.ok((await s.rawGet(p)) >= 400, p);
  assert.ok((await s.rawGet('/uploads/%E0%A4%A')) >= 400, 'a path that doesn\'t decode');
  assert.equal(await s.rawGet('/uploads/messages/open.png'), 200);
});

test('[002] counterfactual: without the check another spelling is served', T, async (t) => {
  const s = await startServer(t, { seed: seedFiles, patch: [
    swap("      || relative.split('/').some(part => part === '' || part === '.' || part === '..')) {", '      || false) {'),
  ] });
  assert.ok([401, 403].includes(await s.rawGet('/uploads/messages/kept.png')));
  const served = [];
  for (const p of SPELLINGS) if ((await s.rawGet(p)) === 200) served.push(p);
  assert.ok(served.length > 0);
});

// ---------------------------------------------------------- 003 shared links

const seedWaves = (db) => {
  const make = (title, privacy, change) => {
    const wave = db.createWave({ title, createdBy: 'ann', participants: ['bob'], privacy });
    if (change) db.db.prepare(`UPDATE waves SET ${change} WHERE id = ?`).run(wave.id);
    const ping = db.createPing({ waveId: wave.id, authorId: 'ann', content: `text of ${title}`, privacy });
    return { ping: ping.id, wave: wave.id, title };
  };
  db.db.pragma('foreign_keys = OFF');
  return {
    open: make('Openwave', 'public'),
    private: make('Privatewave', 'private'),
    channel: make('Channelwave', 'public', "channel_id = 'chan-1'"),
    people: make('Peoplewave', 'crossServer', "federation_audience = 'people'"),
    everyone: make('Everyonewave', 'crossServer', "federation_audience = 'everyone'"),
  };
};
const says = (r, w) => [w.title, w.wave, `text of ${w.title}`, '"ann"'].filter(x => r.text.includes(x));

test('[003] shared links say nothing of what isn\'t everyone\'s, and open for those who can read it', T, async (t) => {
  const s = await startServer(t, { seed: seedWaves });
  const w = s.seeded;
  for (const k of ['private', 'channel', 'people']) {
    const json = await s.api('GET', `/api/share/${w[k].ping}`);
    assert.deepEqual(json.body, { isPublic: false, requiresLogin: true }, k);
    const page = await s.api('GET', `/share/${w[k].ping}`);
    assert.equal(page.status, 200);
    assert.deepEqual(says(page, w[k]), [], `page: ${k}`);
  }
  for (const k of ['open', 'everyone']) {
    const json = await s.api('GET', `/api/share/${w[k].ping}`);
    assert.equal(json.body.isPublic, true, k);
    assert.equal(json.body.wave.title, w[k].title);
    assert.equal(json.body.ping.content, `text of ${w[k].title}`);
    assert.ok((await s.api('GET', `/share/${w[k].ping}`)).text.includes(w[k].title));
  }
  // Signed in: the wave to open, for its people only.
  const [bob, cat] = [await s.login('bob'), await s.login('cat')];
  const his = await s.api('GET', `/api/share/${w.private.ping}`, { token: bob });
  assert.equal(his.body.wave.id, w.private.wave);
  assert.equal(his.body.ping.content, null);
  assert.deepEqual((await s.api('GET', `/api/share/${w.private.ping}`, { token: cat })).body, { isPublic: false, requiresLogin: true });
  // Ids: only as this server makes them.
  for (const id of ['not%20an%20id', 'a%22b', 'a%27b', 'a%3Cb', 'x'.repeat(200)]) {
    const page = await s.api('GET', `/share/${id}`);
    assert.equal(page.status, 404, id);
    assert.equal(page.text, 'Not found');
    assert.equal((await s.api('GET', `/api/share/${id}`)).status, 404, id);
  }
  // Links are to this server, whatever the request says it is called.
  assert.ok(!(await s.api('GET', `/share/${w.open.ping}`, { headers: { 'X-Forwarded-Host': 'elsewhere.example' } })).text.includes('elsewhere.example'));
});

test('[003] counterfactual: by privacy alone, a channel\'s wave is shown to anyone', T, async (t) => {
  const s = await startServer(t, { seed: seedWaves, patch: [
    swap("  const everyones = (wave.privacy === 'public' && !wave.channelId)", "  const everyones = ['public', 'crossServer'].includes(wave.privacy)"),
  ] });
  for (const k of ['channel', 'people']) {
    assert.equal((await s.api('GET', `/api/share/${s.seeded[k].ping}`)).body.isPublic, true, k);
  }
});

// --------------------------------------------------------------- 004 pairing

function signedPost(host, pathname, nodeName, privateKey, body) {
  const bodyString = JSON.stringify(body);
  const digest = `SHA-256=${crypto.createHash('sha256').update(bodyString).digest('base64')}`;
  const date = new Date().toUTCString();
  const text = [`(request-target): post ${pathname}`, `host: ${host}`, `date: ${date}`, `digest: ${digest}`].join('\n');
  const signature = crypto.createSign('RSA-SHA256').update(text).sign(privateKey, 'base64');
  return fetch(`http://${host}${pathname}`, { method: 'POST', body: bodyString, headers: {
    'Content-Type': 'application/json', Date: date, Digest: digest,
    Signature: `keyId="https://${nodeName}/api/federation/identity#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"`,
  } });
}

async function pairing(t, patch = [], dbPatch = []) {
  const theirs = rsa(), other = rsa(), ours = rsa();
  const got = [];
  // The other server. It takes an acceptance only if it asked, as a real one does.
  const they = { asked: false, busy: false };
  const serve = async (key, log) => {
    const srv = http.createServer((req, res) => {
      req.resume(); log.push(req.url);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/federation/inbox/accept' && !(they.asked && log === got)) res.statusCode = they.busy ? 503 : 403;
      res.end(JSON.stringify(req.url === '/api/federation/identity' ? { nodeName: 'peer.example', publicKey: key, protocolVersion: 4 } : { success: true }));
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    t.after(() => srv.close());
    return `http://127.0.0.1:${srv.address().port}`;
  };
  const peerBase = await serve(theirs.publicKey, got);
  const elsewhere = await serve(other.publicKey, []);   // the same name, another key
  const s = await startServer(t, { patch, dbPatch, env: { FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example' }, seed: (db) => {
    db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'ann'").run();
    db.setServerIdentity({ nodeName: 'host.example', publicKey: ours.publicKey, privateKey: ours.privateKey });
  } });
  const admin = await s.login('ann');
  return {
    s, theirs, other, got, they, peerBase, elsewhere,
    node: () => s.sql("SELECT status, public_key AS key, base_url AS base FROM federation_nodes WHERE node_name = 'peer.example'")[0],
    waiting: (key, base = 'http://127.0.0.1:9') => { s.sql('DELETE FROM federation_requests'); s.sql("INSERT INTO federation_requests (id, from_node_name, from_base_url, from_public_key, to_node_name, status, created_at) VALUES ('fr-1', 'peer.example', ?, ?, 'host.example', 'pending', ?)", base, key, new Date().toISOString()); },
    forget: () => s.sql('DELETE FROM federation_nodes'),
    request: () => s.sql("SELECT status FROM federation_requests WHERE id = 'fr-1'")[0].status,
    accept: () => s.api('POST', '/api/admin/federation/requests/fr-1/accept', { token: admin }),
    ask: () => s.api('POST', '/api/admin/federation/request', { token: admin, body: { baseUrl: peerBase } }),
    theyAsk: (pair) => signedPost(s.host(), '/api/federation/inbox/request', 'peer.example', pair.privateKey, { type: 'federation_request', fromNodeName: 'peer.example', fromBaseUrl: 'http://127.0.0.1:9', fromPublicKey: pair.publicKey, message: null }),
    theyAccept: (pair, key) => signedPost(s.host(), '/api/federation/inbox/accept', 'peer.example', pair.privateKey, { type: 'federation_accepted', requestId: 'x', acceptorNodeName: 'peer.example', acceptorPublicKey: key }),
  };
}

test('[004] pairing goes by the key at the other server\'s own address', T, async (t) => {
  const p = await pairing(t);
  // A waiting request with another key is not taken for theirs: ours is sent.
  p.waiting(p.other.publicKey);
  assert.equal((await p.ask()).status, 200);
  assert.deepEqual(p.node(), { status: 'outbound_pending', key: p.theirs.publicKey, base: p.peerBase });
  assert.equal(p.s.sql("SELECT status FROM federation_requests WHERE id = 'fr-1'")[0].status, 'declined');
  assert.ok(p.got.includes('/api/federation/inbox/request'));
  // While we wait: a request, or an answer, with another key changes nothing.
  assert.equal((await p.theyAsk(p.other)).status, 409);
  assert.equal((await p.theyAccept(p.theirs, p.other.publicKey)).status, 409);
  assert.deepEqual(p.node(), { status: 'outbound_pending', key: p.theirs.publicKey, base: p.peerBase });
  // Theirs pairs, at the address we asked at.
  assert.equal((await p.theyAsk(p.theirs)).status, 200);
  assert.deepEqual(p.node(), { status: 'active', key: p.theirs.publicKey, base: p.peerBase });
  // So does their answer to ours.
  p.forget();
  assert.equal((await p.ask()).status, 200);
  assert.equal((await p.theyAccept(p.theirs, p.theirs.publicKey)).status, 200);
  assert.equal(p.node().status, 'active');
  // And a waiting request with their key, that they confirm, is accepted at the
  // address the admin gave.
  p.forget(); p.waiting(p.theirs.publicKey); p.they.asked = true;
  assert.equal((await p.ask()).status, 200);
  assert.deepEqual(p.node(), { status: 'active', key: p.theirs.publicKey, base: p.peerBase });
  assert.equal(p.request(), 'accepted');
  assert.equal(p.s.sql('SELECT protocol_version v FROM federation_nodes')[0].v, 4);
});

test('[004] a request in their name that they did not make does not pair us', T, async (t) => {
  const p = await pairing(t);
  // It carries their key, which is public. They can't say just now: nothing changes.
  p.waiting(p.theirs.publicKey, p.elsewhere); p.they.busy = true;
  assert.equal((await p.ask()).status, 502);
  assert.equal(p.node(), undefined);
  assert.equal(p.request(), 'pending');
  // They say they didn't: declined, and ours is sent as usual.
  p.they.busy = false; p.got.length = 0;
  assert.equal((await p.ask()).status, 200);
  assert.equal(p.node().status, 'outbound_pending');
  assert.equal(p.request(), 'declined');
  assert.ok(p.got.includes('/api/federation/inbox/request'));
  // Nor does one keep theirs from arriving.
  p.forget(); p.waiting(p.other.publicKey, p.elsewhere);
  const theirs = await (await p.theyAsk(p.theirs)).json();
  assert.ok(theirs.requestId, JSON.stringify(theirs));
  assert.equal((await (await p.theyAsk(p.theirs)).json()).duplicate, true);
  // The unsigned form is gone.
  const form = await p.s.api('POST', '/api/server/federation-request', { body: { serverUrl: p.elsewhere } });
  assert.equal(form.body.code, 'ENDPOINT_RETIRED');
  assert.equal(p.s.sql("SELECT COUNT(*) c FROM federation_requests WHERE status = 'pending'")[0].c, 2);
});

test('[004] accepting a request by hand never replaces the key or address we hold', T, async (t) => {
  const p = await pairing(t);
  // We asked them; a request in their name waits, with another key and address.
  assert.equal((await p.ask()).status, 200);
  const held = p.node();
  assert.deepEqual(held, { status: 'outbound_pending', key: p.theirs.publicKey, base: p.peerBase });
  p.waiting(p.other.publicKey, p.elsewhere);
  assert.equal((await p.accept()).status, 400);
  assert.deepEqual(p.node(), held);
  assert.equal(p.request(), 'pending');
  // Even if their address answers with that key: that takes a handshake.
  p.s.sql('UPDATE federation_nodes SET base_url = ?', p.elsewhere);
  assert.equal((await p.accept()).body.code, 'KEY_MISMATCH');
  assert.equal(p.node().key, p.theirs.publicKey);
  assert.equal(p.node().status, 'outbound_pending');
  p.s.sql('UPDATE federation_nodes SET base_url = ?', p.peerBase);
  // With their key it is accepted, at the address on record.
  p.waiting(p.theirs.publicKey, p.elsewhere);
  assert.equal((await p.accept()).status, 200);
  assert.deepEqual(p.node(), { ...held, status: 'active' });
  // A server we don't know yet: as it asked.
  p.forget(); p.waiting(p.theirs.publicKey, p.peerBase);
  assert.equal((await p.accept()).status, 200);
  assert.deepEqual(p.node(), { status: 'active', key: p.theirs.publicKey, base: p.peerBase });
});

const UNCHECKED = (src) => [
  swap('const checkedAt = (nodeBefore?.baseUrl || request.fromBaseUrl)', 'const checkedAt = (request.fromBaseUrl)'),
  swap('    if (nodeBefore?.publicKey && nodeBefore.publicKey !== request.fromPublicKey) {', '    if (false) {'),
  swap('      theyAsked = told.ok;\n', '      theyAsked = true;\n'),
].reduce((s, f) => f(s), src);

test('[004] counterfactual: unchecked, a request in their name replaces the key, or pairs us unasked', T, async (t) => {
  const p = await pairing(t, [UNCHECKED]);
  p.waiting(p.theirs.publicKey, p.elsewhere);
  assert.equal((await p.ask()).status, 200);
  assert.equal(p.node().status, 'active', 'though they never asked');
  // The check in the database layer is a second one: taken out below as well.
  const q = await pairing(t, [UNCHECKED], [swap('      if (existingNode?.publicKey && existingNode.publicKey !== request.fromPublicKey) return null;\n', '')]);
  assert.equal((await q.ask()).status, 200);
  q.waiting(q.other.publicKey, q.elsewhere);
  assert.equal((await q.accept()).status, 200);
  assert.deepEqual(q.node(), { status: 'active', key: q.other.publicKey, base: q.elsewhere });
});

test('[004] counterfactual: while we wait, any request in their name replaces the key', T, async (t) => {
  const p = await pairing(t, [
    swap('    if (!existingNode.publicKey || fromPublicKey !== existingNode.publicKey) {', '    if (false) {'),
    swap("    db.updateFederationNode(existingNode.id, { status: 'active' });\n", "    db.updateFederationNode(existingNode.id, { status: 'active', publicKey: fromPublicKey });\n"),
  ]);
  assert.equal((await p.ask()).status, 200);
  assert.equal((await p.theyAsk(p.other)).status, 200);
  assert.equal(p.node().key, p.other.publicKey);
});

// -------------------------------------------------------------- 005 previews

test('[005] a message\'s text is read without touching the page', async () => {
  const { JSDOM } = clientRequire('jsdom');
  // resources: 'usable' and scripts on: whatever the page's own document is
  // given is loaded, which is what an ordinary element's innerHTML does.
  const asked = [];
  const srv = http.createServer((req, res) => { asked.push(req.url); res.end(); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const dom = new JSDOM('', { url: base, runScripts: 'dangerously', pretendToBeVisual: true });
  const saved = { window: global.window, DOMParser: global.DOMParser, document: global.document };
  global.window = dom.window; global.DOMParser = dom.window.DOMParser;
  // The page's document must not be used at all.
  global.document = new Proxy({}, { get() { throw new Error('used the page\'s document'); } });
  try {
    const { messageText } = await import('../client/src/utils/html.js');
    assert.equal(messageText('<strong>hello</strong> <em>there</em> &amp; you'), 'hello there & you');
    assert.equal(messageText('before <img src="/pic.png"> after', { imageMark: '🖼 ' }), 'before 🖼  after');
    assert.equal(messageText('before <img src="/pic.png">after'), 'before after');
    assert.equal(messageText(''), ''); assert.equal(messageText(null), '');
    assert.equal(messageText('1 < 2'), '1 < 2');
    assert.deepEqual(asked, []);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete global[k]; else global[k] = v;
    dom.window.close(); srv.close();
  }
});

test('[005] nothing in the client sets innerHTML on an element of the page', () => {
  const found = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|jsx)$/.test(e.name) && /\.(innerHTML|outerHTML)\s*=[^=]|insertAdjacentHTML\(/.test(fs.readFileSync(p, 'utf8'))) found.push(path.relative(root, p));
  } };
  walk(path.join(root, 'client/src'));
  assert.deepEqual(found, []);
});

// ------------------------------------------------------------- 006 two-factor

const secretOf = (s) => s.sql("SELECT totp_secret, totp_enabled FROM user_mfa WHERE user_id = 'ann'")[0];

test('[006] two-factor: on with the password, not set up twice, and off again', T, async (t) => {
  const s = await startServer(t);
  const token = await s.login('ann');
  for (const p of ['totp/setup', 'email/enable']) {
    assert.equal((await s.api('POST', `/api/auth/mfa/${p}`, { token })).body.code, 'STEP_UP_REQUIRED', p);
  }
  const stepUp = await s.stepUp(token);
  // An authenticator, on; the password again doesn't start another over it.
  const setup = await s.api('POST', '/api/auth/mfa/totp/setup', { token, stepUp });
  assert.equal(setup.status, 200, setup.text);
  const on = await s.api('POST', '/api/auth/mfa/totp/verify', { token, body: { code: authenticator.generate(setup.body.secret) } });
  assert.equal(on.status, 200, on.text);
  assert.ok(on.body.recoveryCodes.length);
  const held = secretOf(s);
  assert.equal(held.totp_enabled, 1);
  assert.equal((await s.api('POST', '/api/auth/mfa/totp/setup', { token, stepUp })).status, 400);
  assert.equal((await s.api('POST', '/api/auth/mfa/totp/verify', { token, body: { code: authenticator.generate(setup.body.secret) } })).status, 400);
  assert.deepEqual(secretOf(s), held);
  // Email as well: no second set of recovery codes; not turned on twice.
  const codes = s.sql("SELECT recovery_codes c FROM user_mfa WHERE user_id = 'ann'")[0].c;
  const mail = await s.api('POST', '/api/auth/mfa/email/enable', { token, stepUp });
  assert.equal(mail.status, 200, mail.text);
  const mailOn = await s.api('POST', '/api/auth/mfa/email/verify-setup', { token, body: { challengeId: mail.body.challengeId, code: s.sent().at(-1) } });
  assert.equal(mailOn.status, 200, mailOn.text);
  assert.ok(!mailOn.body.recoveryCodes);
  assert.equal(s.sql("SELECT recovery_codes c FROM user_mfa WHERE user_id = 'ann'")[0].c, codes);
  assert.equal((await s.api('POST', '/api/auth/mfa/email/enable', { token, stepUp })).status, 400);
  // The address codes go to can't be taken away meanwhile.
  assert.equal((await s.api('PUT', '/api/profile', { token, body: { email: '' } })).status, 400);
  // And off, which was always refused.
  const ask = await s.api('POST', '/api/auth/mfa/email/disable/request', { token, body: { password: PASSWORD } });
  const off = await s.api('POST', '/api/auth/mfa/email/disable', { token, body: { challengeId: ask.body.challengeId, code: s.sent().at(-1) } });
  assert.equal(off.status, 200, off.text);
  assert.equal(s.sql("SELECT email_mfa_enabled e FROM user_mfa WHERE user_id = 'ann'")[0].e, 0);
});

test('[006] counterfactual: with the old names, setup replaces the secret in use', T, async (t) => {
  const s = await startServer(t, {
    patch: [
      swap("    if (settings?.totpEnabled) {\n      return res.status(400).json({ error: 'TOTP is already enabled' });", "    if (settings?.totp_enabled === 1) {\n      return res.status(400).json({ error: 'TOTP is already enabled' });"),
      swap("if (challenge.challengeType !== 'email_disable') {", "if (challenge.method !== 'email_disable') {"),
      swap("app.post('/api/auth/mfa/totp/setup', authenticateToken, requireStepUp,", "app.post('/api/auth/mfa/totp/setup', authenticateToken,"),
    ],
    dbPatch: [swap('WHERE user_id = ? AND totp_enabled = 0', 'WHERE user_id = ?')],
  });
  const token = await s.login('ann');
  const setup = await s.api('POST', '/api/auth/mfa/totp/setup', { token });
  assert.equal((await s.api('POST', '/api/auth/mfa/totp/verify', { token, body: { code: authenticator.generate(setup.body.secret) } })).status, 200);
  const held = secretOf(s);
  assert.equal((await s.api('POST', '/api/auth/mfa/totp/setup', { token })).status, 200);
  assert.notDeepEqual(secretOf(s), held);
});

// ----------------------------------------------------------- 017 email copies

const EMAIL_ENV = { EMAIL_ENCRYPTION_KEY: EMAIL_KEY };
const plain = (s, id) => s.sql('SELECT email FROM users WHERE id = ?', id)[0].email;
/** Encrypted as the server does, whatever key this test process has. */
function encrypted(address, key = EMAIL_KEY) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  return [Buffer.concat([c.update(address, 'utf8'), c.final(), c.getAuthTag()]).toString('base64'), iv.toString('base64')];
}
const seedEmails = (db) => {
  const put = (id, enc) => db.db.prepare('UPDATE users SET email = ?, email_encrypted = ?, email_iv = ? WHERE id = ?').run(`${id}@example.test`, ...enc, id);
  put('ann', encrypted('ann@example.test'));
  put('bob', encrypted('bob@example.test', 'b2'.repeat(32)));   // another key: doesn't open here
  put('cat', encrypted('someone-else@example.test'));           // opens, but isn't the same address
};

test('[017] start clears a plaintext copy, only where the encrypted one is the same', T, async (t) => {
  const s = await startServer(t, { env: EMAIL_ENV, seed: seedEmails });
  assert.equal(plain(s, 'ann'), null);
  assert.equal(plain(s, 'bob'), 'bob@example.test');
  assert.equal(plain(s, 'cat'), 'cat@example.test');
  assert.match(s.output(), /Cleared 1 plaintext email/);
  assert.match(s.output(), /2 plaintext email address\(es\) kept/);
  assert.ok(!/@example\.test/.test(s.output()), 'no address in the log');
  await s.restart();
  assert.doesNotMatch(s.output(), /Cleared \d+ plaintext/, 'once');
  // Nothing left of it in the files.
  for (const f of fs.readdirSync(path.join(s.dir, 'data')).filter(f => f.startsWith('farhold.db'))) {
    assert.ok(!fs.readFileSync(path.join(s.dir, 'data', f)).includes('ann@example.test'), f);
  }

  // Still theirs, by address too, and a profile change doesn't put it back.
  const token = (await s.api('POST', '/api/auth/login', { body: { handle: 'ann@example.test', password: PASSWORD } })).body.token;
  assert.ok(token);
  const saved = await s.api('PUT', '/api/profile', { token, body: { displayName: 'Ann' } });
  assert.equal(saved.body.email, 'ann@example.test');
  assert.equal(plain(s, 'ann'), null);
  const changed = await s.api('PUT', '/api/profile', { token, body: { email: 'new@example.test' } });
  assert.equal(changed.body.email, 'new@example.test');
  assert.equal(plain(s, 'ann'), null);
  // Removed means removed.
  assert.equal((await s.api('PUT', '/api/profile', { token, body: { email: '' } })).status, 200);
  assert.deepEqual(s.sql("SELECT email, email_hash, email_encrypted, email_iv FROM users WHERE id = 'ann'")[0], { email: null, email_hash: null, email_encrypted: null, email_iv: null });
});

test('[017] an address left undefined in an update is not removed', async () => {
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath: ':memory:' });
  db.createUser({ id: 'u', handle: 'u', email: 'u@example.test', passwordHash: 'x', displayName: 'u' });
  assert.equal(db.updateUser('u', { displayName: 'U', email: undefined }).email, 'u@example.test');
  assert.equal(db.updateUser('u', { email: null }).email, null);
  db.db.close();
});

test('[017] without an encryption key an address is kept as it is', T, async (t) => {
  const s = await startServer(t);
  const token = await s.login('ann');
  assert.equal((await s.api('PUT', '/api/profile', { token, body: { displayName: 'Ann' } })).body.email, 'ann@example.test');
  assert.equal(plain(s, 'ann'), 'ann@example.test');
});

test('[017] counterfactual: a profile change writes the address back', T, async (t) => {
  const s = await startServer(t, { env: EMAIL_ENV, seed: seedEmails, dbPatch: [
    swap('    updated.email = plaintextIsCopy(held) ? null : held.email;\n', ''),
  ] });
  assert.equal(plain(s, 'ann'), null);
  const token = await s.login('ann');
  await s.api('PUT', '/api/profile', { token, body: { displayName: 'Ann' } });
  assert.equal(plain(s, 'ann'), 'ann@example.test');
});
