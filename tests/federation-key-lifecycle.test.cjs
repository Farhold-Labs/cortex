'use strict';

// Batch 3C: the encryption lifecycle (PLAN-3C.md, guarantees K1–K6).
//
// One real server (host.example) and a fake, signed ally (peer.example,
// protocol 4), plus far.example (allied, in no wave), as e2ee-across-servers.
//
//   F1  after a renewal, nothing new is sealed with an older version: here a
//       send or edit at it is refused (409 KEY_RENEWED); from another server
//       one made after the renewal is refused and one made before it taken
//   F2  a renewal may leave out a member the device can't wrap for; the
//       left-out member is asked for at once; a non-member is never included
//   F3  a late "settled" or relay for an earlier round of a relayed key
//       request doesn't change the current round on a copy
//   F4  a renewal or grant that reaches a copy before it is encrypted is
//       answered "not yet", and applied once the copy is encrypted
//   F5  suspending, blocking, restoring and unpairing an ally need step-up
//   K1  a renewal or grant made before a removal and delivered after it
//       stores nothing for the removed person
//   H1  a wrapped key row is never overwritten
//
// Every [3C Fn] check fails on v2.184.0 for its stated reason; run it there
// with CORTEX_3C_SERVER=<v2.184.0 checkout>/server.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const serverSource = process.env.CORTEX_3C_SERVER ? path.resolve(process.env.CORTEX_3C_SERVER) : path.join(root, 'server');
const password = 'KeyLifecycle-1!';

function signedRequest({ method, pathname, host, body, privateKey, nodeName }) {
  const bodyString = JSON.stringify(body);
  const digest = `SHA-256=${crypto.createHash('sha256').update(bodyString).digest('base64')}`;
  const date = new Date().toUTCString();
  const signingString = [`(request-target): ${method.toLowerCase()} ${pathname}`, `host: ${host}`, `date: ${date}`, `digest: ${digest}`].join('\n');
  const signature = crypto.createSign('RSA-SHA256').update(signingString).sign(privateKey, 'base64');
  return {
    headers: {
      'Content-Type': 'application/json', Date: date, Digest: digest,
      Signature: `keyId="https://${nodeName}/api/federation/identity#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"`,
    },
    bodyString,
  };
}
const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const p384 = () => crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const b64 = (n) => crypto.randomBytes(n).toString('base64');
const wrapped = () => `${b64(48)}:${b64(12)}`;
const cipher = () => ({ content: b64(64), nonce: b64(12) });
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const HOUR = 3600 * 1000;

async function fakePeer() {
  const peer = { got: [], answer: { ok: true, accepted: true, wave: { title: 'Their wave', audience: 'people', encrypted: true, keyVersion: 1 } } };
  peer.zedKey = p384();
  peer.srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let json = {};
      try { json = JSON.parse(body || '{}'); } catch { /* ignore */ }
      peer.got.push({ path: req.url, body: json });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/federation/wave-invitations/answer') return res.end(JSON.stringify(peer.answer));
      if (req.url === '/api/federation/wave-backfill') return res.end(JSON.stringify({ pings: peer.backfill || [], hasMore: false }));
      if (req.url === '/api/federation/identity' && peer.identity) return res.end(JSON.stringify(peer.identity));
      if (req.url === '/api/federation/e2ee-keys') {
        return res.end(JSON.stringify({ sealNodeName: 'peer.example', people: (json.userIds || []).includes('u-zed') ? [{ userId: 'u-zed', handle: 'zed', publicKey: peer.zedKey, identityKey: null, statements: [] }] : [] }));
      }
      res.end('{"success":true}');
    });
  });
  await new Promise(r => peer.srv.listen(0, '127.0.0.1', r));
  peer.base = `http://127.0.0.1:${peer.srv.address().port}`;
  peer.of = (type) => peer.got.filter(m => m.body?.type === type).map(m => m.body.payload);
  return peer;
}

/**
 * Start host.example from a copy of `serverSource`, with `patches` applied to
 * server.js ([find, replace] pairs, each of which must be found), and run `fn`.
 */
async function withHost({ patches = [], dbPatches = [] } = {}, fn) {
  const c = await import(path.join(root, 'client/crypto.js'));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-3c-'));
  const peer = await fakePeer();
  let child, output = '';
  try {
    const serverDir = path.join(temp, 'server');
    fs.mkdirSync(serverDir);
    for (const name of fs.readdirSync(serverSource)) {
      if (/\.(js|sql)$/.test(name) || name === 'package.json') fs.copyFileSync(path.join(serverSource, name), path.join(serverDir, name));
    }
    fs.cpSync(path.join(serverSource, 'lib'), path.join(serverDir, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(serverDir, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(serverDir, 'data'));
    const patch = (file, list) => {
      const f = path.join(serverDir, file);
      let src = fs.readFileSync(f, 'utf8');
      for (const [find, replace] of list) {
        assert.ok(src.includes(find), `counterfactual: not found in ${file}: ${find.slice(0, 120)}`);
        src = src.split(find).join(replace);
      }
      fs.writeFileSync(f, src);
    };
    patch('server.js', patches);
    patch('database-sqlite.js', dbPatches);
    fs.appendFileSync(path.join(serverDir, 'server.js'), "\nserver.on('listening', () => console.log('KEYS3C_PORT=' + server.address().port));\n");

    const keys = { 'peer.example': rsa(), 'far.example': rsa(), 'gone.example': rsa() };
    const dbPath = path.join(serverDir, 'data/farhold.db');
    const { DatabaseSQLite } = await import(path.join(serverDir, 'database-sqlite.js'));
    const setup = new DatabaseSQLite({ dbPath });
    const hash = require(path.join(root, 'server/node_modules/bcryptjs')).hashSync(password, 4);
    for (const [id, handle] of [['u-admin', 'xadmin'], ['u-alice', 'alice'], ['u-bob', 'bob'], ['u-carol', 'carol'], ['u-dave', 'dave']]) {
      setup.createUser({ id, handle, email: `${handle}@example.test`, passwordHash: hash, displayName: handle });
    }
    setup.db.prepare("UPDATE users SET role = 'user' WHERE id != 'u-admin'").run();
    setup.db.prepare("UPDATE users SET role = 'admin' WHERE id = 'u-admin'").run();
    const ours = rsa();
    setup.setServerIdentity({ nodeName: 'host.example', publicKey: ours.publicKey, privateKey: ours.privateKey });
    const now = new Date().toISOString();
    for (const [node, base] of [['peer.example', peer.base], ['far.example', 'http://127.0.0.1:9'], ['gone.example', 'http://127.0.0.1:9']]) {
      setup.db.prepare(`INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at, protocol_version)
                        VALUES (?, ?, ?, ?, 'active', ?, 4)`).run(`fed-${node}`, node, base, keys[node].publicKey, now);
    }
    setup.db.close();

    child = spawn(process.execPath, ['server.js'], {
      cwd: serverDir,
      env: {
        PATH: process.env.PATH, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
        USE_SQLITE: 'true', JWT_SECRET: 'isolated-3c-key-lifecycle-000000000',
        FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example', SEED_DEMO_DATA: 'false',
        RATE_LIMIT_API_MAX: '10000', RATE_LIMIT_LOGIN_MAX: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', b => { output += b; });
    child.stderr.on('data', b => { output += b; });
    const deadline = Date.now() + 25000;
    while (!/KEYS3C_PORT=(\d+)/.test(output)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error('startup failed: ' + output.slice(-4000));
      await new Promise(r => setTimeout(r, 50));
    }
    const host = `127.0.0.1:${output.match(/KEYS3C_PORT=(\d+)/)[1]}`;
    const base = `http://${host}`;
    const api = async (method, urlPath, { token, body, stepUp } = {}) => {
      const res = await fetch(base + urlPath, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      let json = null;
      try { json = await res.json(); } catch { /* none */ }
      return { status: res.status, body: json };
    };
    const inbox = async (from, type, payload) => {
      const pathname = '/api/federation/inbox';
      const body = { id: `env-${crypto.randomUUID()}`, type, payload, protocolVersion: 4 };
      const { headers, bodyString } = signedRequest({ method: 'POST', pathname, host, body, privateKey: keys[from].privateKey, nodeName: from });
      const res = await fetch(base + pathname, { method: 'POST', headers, body: bodyString });
      assert.notEqual(res.status, 401, 'signature rejected — the fixture is wrong');
      let json = null;
      try { json = await res.json(); } catch { /* none */ }
      return { status: res.status, body: json };
    };
    const signed = async (from, pathname, body) => {
      const { headers, bodyString } = signedRequest({ method: 'POST', pathname, host, body, privateKey: keys[from].privateKey, nodeName: from });
      const res = await fetch(base + pathname, { method: 'POST', headers, body: bodyString });
      let json = null;
      try { json = await res.json(); } catch { /* none */ }
      return { status: res.status, body: json };
    };
    const settle = () => new Promise(r => setTimeout(r, 700));
    const raw = (sql, ...args) => {
      const d = new (require(path.join(root, 'server/node_modules/better-sqlite3')))(dbPath);
      try { return d.prepare(sql)[/^\s*select/i.test(sql) ? 'all' : 'run'](...args); } finally { d.close(); }
    };
    const login = async (handle) => (await api('POST', '/api/auth/login', { body: { handle, password } })).body.token;
    const tokens = {};
    const enc = {};
    for (const h of ['alice', 'bob', 'carol', 'dave']) {
      tokens[h] = await login(h);
      enc[h] = await c.setupUserE2EE(password);
      await api('POST', '/api/e2ee/keys/register', { token: tokens[h], body: { publicKey: enc[h].publicKey, encryptedPrivateKey: enc[h].encryptedPrivateKey, salt: enc[h].salt } });
    }
    tokens.admin = await login('xadmin');
    const accept = async (who) => {
      const inv = ((await api('GET', '/api/wave-invitations', { token: tokens[who] })).body?.invitations || [])[0];
      assert.ok(inv, `no invitation for ${who}`);
      return api('POST', `/api/wave-invitations/${inv.id}/accept`, { token: tokens[who] });
    };
    // alice's encrypted wave with `local` people here (invited, then accepting) and `remote` ones elsewhere
    const makeWave = async ({ local = [], remote = [] } = {}) => {
      const w = await api('POST', '/api/waves', { token: tokens.alice, body: {
        title: 'Lifecycle', privacy: 'private', participants: [...local, ...remote], encrypted: true,
        keyDistribution: [{ userId: null, encryptedWaveKey: wrapped(), senderPublicKey: enc.alice.publicKey },
          ...local.map(h => ({ userId: `u-${h}`, encryptedWaveKey: wrapped(), senderPublicKey: enc.alice.publicKey }))],
      } });
      assert.equal(w.status, 201, `wave not created: ${JSON.stringify(w.body)}`);
      for (const h of local) assert.equal((await accept(h)).status, 200);
      return w.body.id;
    };
    const rotate = (waveId, { version, local = [], remote = [], ifNeeded } = {}) => api('POST', `/api/waves/${waveId}/key/rotate`, { token: tokens.alice, body: {
      keyVersion: version, ...(ifNeeded ? { ifNeeded: true } : {}),
      keyDistribution: [{ userId: null, encryptedWaveKey: wrapped(), senderPublicKey: enc.alice.publicKey, format: 2 },
        ...local.map(h => ({ userId: `u-${h}`, encryptedWaveKey: wrapped(), senderPublicKey: enc.alice.publicKey, format: 2 })),
        ...remote.map(([nodeName, userId]) => ({ remote: { nodeName, userId }, encryptedWaveKey: wrapped(), senderPublicKey: enc.alice.publicKey, format: 2 }))],
    } });
    const keyRows = (waveId, userId) => raw('SELECT key_version AS v FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? ORDER BY key_version', waveId, userId).map(x => x.v);
    const version = (waveId) => raw('SELECT current_key_version AS v FROM wave_key_metadata WHERE wave_id = ?', waveId)[0]?.v;
    // host holds a copy of peer's wave `originId`, accepted by bob
    const takeCopy = async (originId, { encrypted = true, keyVersion = 1 } = {}) => {
      peer.answer = { ok: true, accepted: true, wave: { title: 'Their wave', audience: 'people', encrypted, keyVersion } };
      await inbox('peer.example', 'wave_invite', { wave: { id: originId, title: 'Their wave', encrypted }, participants: [], invitedUserHandle: 'bob', invitedBy: { id: 'u-zed', handle: 'zed', displayName: 'Zed' }, memberCount: 1 });
      const acc = await accept('bob');
      assert.equal(acc.status, 200, `copy not accepted: ${JSON.stringify(acc.body)}`);
      await settle();
      return acc.body.wave.id;
    };
    const zedAccepts = async (waveId) => {
      const a = await signed('peer.example', '/api/federation/wave-invitations/answer', { originWaveId: waveId, handle: 'zed', accepted: true, user: { id: 'u-zed', displayName: 'Zed' } });
      assert.equal(a.status, 200, `zed's acceptance: ${JSON.stringify(a.body)}`);
    };
    const stepUp = async (who = 'admin') => (await api('POST', '/api/auth/step-up', { token: tokens[who], body: { password } })).body?.stepUpToken;
    return await fn({ api, inbox, signed, raw, settle, peer, keys, tokens, enc, makeWave, rotate, keyRows, version, takeCopy, zedAccepts, accept, stepUp, logs: () => output });
  } finally {
    if (child && child.exitCode === null) child.kill('SIGTERM');
    peer.srv.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- F1

async function f1Local(h) {
  const { api, tokens, makeWave, rotate } = h;
  const waveId = await makeWave({ local: ['bob'] });
  const r = {};
  const first = await api('POST', '/api/pings', { token: tokens.bob, body: { wave_id: waveId, ...cipher(), encrypted: true, keyVersion: 1, format: 2 } });
  r.beforeRenewal = first.status;
  // bob leaves: the wave is renewed without him (v2); carol never was in it
  const renewed = await rotate(waveId, { version: 2, local: ['bob'] });
  r.renewed = renewed.status;
  // A device that missed the renewal seals with version 1
  const stale = await api('POST', '/api/pings', { token: tokens.bob, body: { wave_id: waveId, ...cipher(), encrypted: true, keyVersion: 1, format: 2 } });
  r.staleSend = { status: stale.status, code: stale.body?.code || null };
  const edit = await api('PUT', `/api/pings/${first.body?.id}`, { token: tokens.bob, body: { ...cipher(), encrypted: true, keyVersion: 1, format: 2 } });
  r.staleEdit = { status: edit.status, code: edit.body?.code || null };
  const current = await api('POST', '/api/pings', { token: tokens.bob, body: { wave_id: waveId, ...cipher(), encrypted: true, keyVersion: 2, format: 2 } });
  r.currentSend = current.status;
  const future = await api('POST', '/api/pings', { token: tokens.bob, body: { wave_id: waveId, ...cipher(), encrypted: true, keyVersion: 3, format: 2 } });
  r.futureSend = future.status;
  return r;
}

async function f1Remote(h) {
  const { inbox, raw, settle, makeWave, rotate, zedAccepts } = h;
  const waveId = await makeWave({ remote: ['@zed@peer.example'] });
  await settle();
  await zedAccepts(waveId);
  const r = {};
  const renewed = await rotate(waveId, { version: 2, remote: [['peer.example', 'u-zed']] });
  r.renewed = renewed.status;
  const renewedAgo = (ms) => {
    raw('UPDATE wave_encryption_keys SET created_at = ? WHERE wave_id = ? AND key_version = 2', iso(ms), waveId);
    raw('UPDATE wave_key_metadata SET last_rotated_at = ? WHERE wave_id = ?', iso(ms), waveId);
    try { raw('UPDATE wave_key_versions SET made_at = ? WHERE wave_id = ? AND key_version = 2', iso(ms), waveId); } catch { /* v2.184.0 has no such table */ }
  };
  const send = (id, createdAt, keyVersion, extra = {}) => inbox('peer.example', 'new_ping', {
    originWaveId: waveId, author: { id: 'u-zed', handle: 'zed', nodeName: 'peer.example', displayName: 'Zed' },
    ping: { id, ...cipher(), encrypted: true, keyVersion, format: 2, createdAt, ...extra },
  });
  const held = (id) => raw('SELECT COUNT(*) AS n FROM remote_pings WHERE id = ?', id)[0].n;
  const row = (id) => raw('SELECT content, key_version AS v FROM remote_pings WHERE id = ?', id)[0];
  // The renewal was made ten minutes ago
  renewedAgo(10 * 60 * 1000);
  // Sealed with version 1 two hours ago, before the renewal, and arriving soon after it: taken
  await send('zp-before', iso(2 * HOUR), 1, { version: 1 });
  // Sealed with version 1 a minute ago, after it: refused
  const after = await send('zp-after', iso(60 * 1000), 1);
  // At the current version: taken
  await send('zp-current', iso(60 * 1000), 2);
  r.before = held('zp-before');
  r.after = { held: held('zp-after'), rejected: !!after.body?.rejected };
  r.current = held('zp-current');
  // An edit at version 1, made now, of a ping it holds
  const edit = await inbox('peer.example', 'ping_edited', {
    originWaveId: waveId, pingId: 'zp-current', ...cipher(), encrypted: true, keyVersion: 1, format: 2, editedAt: iso(30 * 1000), version: 2,
  });
  r.staleEdit = { version: raw('SELECT key_version AS v FROM remote_pings WHERE id = ?', 'zp-current')[0]?.v, rejected: !!edit.body?.rejected };
  // Review 3C: an hour on, the sender still says "written before the renewal"
  renewedAgo(HOUR);
  const late = await send('zp-late', iso(2 * HOUR), 1);
  r.late = { held: held('zp-late'), rejected: !!late.body?.rejected };
  // ...and a newer revision of a ping held, under the old key, replaces nothing
  const kept = row('zp-before');
  const revised = await send('zp-before', iso(2 * HOUR), 1, { version: 2, editedAt: iso(2 * HOUR - 1000) });
  r.revision = { unchanged: row('zp-before').content === kept.content, rejected: !!revised.body?.rejected };
  // A plain repeat of a ping held changes nothing and is not refused
  const repeat = await inbox('peer.example', 'new_ping', {
    originWaveId: waveId, author: { id: 'u-zed', handle: 'zed', nodeName: 'peer.example', displayName: 'Zed' },
    ping: { id: 'zp-before', content: kept.content, nonce: b64(12), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), version: 1 },
  });
  r.repeat = { rejected: !!repeat.body?.rejected, status: repeat.status };
  return r;
}

/** Review 3C: history pulled into a copy, after the copy's renewal. */
async function f1History(h) {
  const { api, inbox, raw, peer, tokens, takeCopy } = h;
  const copyId = await takeCopy('their-hist', { keyVersion: 1 });
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-hist', keyVersion: 2, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  raw('UPDATE wave_key_versions SET made_at = ? WHERE wave_id = ? AND key_version = 2', iso(HOUR), copyId);
  const zed = { id: 'u-zed', handle: 'zed', displayName: 'Zed', nodeName: 'peer.example' };
  peer.backfill = [
    { id: 'hp-old', ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), version: 1, author: zed },
    { id: 'hp-new', ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(60 * 1000), version: 1, author: zed },
  ];
  const first = await api('POST', `/api/admin/federation/waves/${copyId}/resync`, { token: tokens.admin });
  const held = (id) => raw('SELECT content FROM remote_pings WHERE id = ?', id)[0]?.content;
  const r = { status: first.status, old: !!held('hp-old'), fresh: !!held('hp-new') };
  // A later pull with a newer revision of a ping held, under the old key
  const kept = held('hp-old');
  peer.backfill = [{ id: 'hp-old', ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), editedAt: iso(2 * HOUR - 1000), version: 2, author: zed }];
  await api('POST', `/api/admin/federation/waves/${copyId}/resync`, { token: tokens.admin });
  r.revisionKept = held('hp-old') === kept;
  return r;
}

test('[3C F1] after a renewal, a send or edit here at the older version is refused', { timeout: 180000 }, async () => {
  const r = await withHost({}, f1Local);
  assert.equal(r.beforeRenewal, 201);
  assert.equal(r.renewed, 200);
  assert.deepEqual(r.staleSend, { status: 409, code: 'KEY_RENEWED' }, 'a ping sealed with the old version was taken');
  assert.deepEqual(r.staleEdit, { status: 409, code: 'KEY_RENEWED' }, 'an edit sealed with the old version was taken');
  assert.equal(r.currentSend, 201);
  assert.equal(r.futureSend, 400, 'a version beyond the current is refused, as before');
});

test('[3C F1] from another server, an old-version ping made after the renewal is refused, one made before it taken', { timeout: 180000 }, async () => {
  const r = await withHost({}, f1Remote);
  assert.equal(r.renewed, 200);
  assert.equal(r.before, 1, 'sealed before the renewal: taken');
  assert.deepEqual(r.after, { held: 0, rejected: true }, 'sealed with the old version an hour after the renewal: taken');
  assert.equal(r.current, 1);
  assert.deepEqual(r.staleEdit, { version: 2, rejected: true }, 'an edit sealed with the old version after the renewal: applied');
  assert.deepEqual(r.late, { held: 0, rejected: true }, 'old-key text claiming an early time was taken an hour after the renewal');
  assert.deepEqual(r.revision, { unchanged: true, rejected: true }, 'a newer revision under the old key replaced text held');
  assert.deepEqual(r.repeat, { rejected: false, status: 200 }, 'a repeat that changes nothing was refused');
});

test('[3C F1] history pulled after a renewal: old pings taken by their time, nothing new or replaced under the old key', { timeout: 180000 }, async () => {
  const r = await withHost({}, f1History);
  assert.deepEqual(r, { status: 200, old: true, fresh: false, revisionKept: true });
});

// ---------------------------------------------------------------- F2

async function f2(h) {
  const { api, raw, tokens, makeWave, rotate, keyRows } = h;
  const waveId = await makeWave({ local: ['bob', 'carol'] });
  const r = {};
  // Not a member: never
  const stranger = await rotate(waveId, { version: 2, local: ['bob', 'carol', 'dave'] });
  r.stranger = { status: stranger.status, daveKeys: keyRows(waveId, 'u-dave') };
  // carol's keys can't be checked on alice's device: left out
  const partial = await rotate(waveId, { version: 2, local: ['bob'] });
  r.partial = { status: partial.status, version: partial.body?.newKeyVersion };
  r.carol = { keys: keyRows(waveId, 'u-carol'),
    asked: raw("SELECT COUNT(*) AS n FROM wave_key_requests WHERE wave_id = ? AND requester_id = 'u-carol' AND status = 'pending'", waveId)[0].n };
  // ...and alice's device sees it, to answer when it can check carol's keys
  const open = (await api('GET', '/api/e2ee/key-requests', { token: tokens.bob })).body?.requests || [];
  r.offered = open.filter(q => q.waveId === waveId && q.requesterId === 'u-carol').map(q => q.versions);
  // Without the rotator's own key: refused
  const noSelf = await api('POST', `/api/waves/${waveId}/key/rotate`, { token: tokens.alice, body: { keyVersion: 3, keyDistribution: [
    { userId: 'u-bob', encryptedWaveKey: wrapped(), senderPublicKey: h.enc.alice.publicKey, format: 2 }] } });
  r.noSelf = noSelf.status;
  return r;
}

test('[3C F2] a renewal may leave out a member the device can\'t wrap for, who is then asked for', { timeout: 180000 }, async () => {
  const r = await withHost({}, f2);
  assert.equal(r.stranger.status, 409, 'someone not in the wave is never given the key');
  assert.deepEqual(r.stranger.daveKeys, []);
  assert.deepEqual(r.partial, { status: 200, version: 2 }, 'one member left out blocked the renewal');
  assert.deepEqual(r.carol, { keys: [1], asked: 1 }, 'the member left out was not asked for');
  assert.deepEqual(r.offered, [[2]]);
  assert.equal(r.noSelf, 409, 'the rotator must give themselves the key');
});

// ---------------------------------------------------------------- F3

async function f3(h) {
  const { inbox, raw, takeCopy } = h;
  const copyId = await takeCopy('their-f3', { keyVersion: 2 });
  const r = {};
  // A round is which (re)opening of the request it is, at the wave's server
  const rounds = { 1: 1, 2: 2, 3: 3 };
  const relay = (n) => inbox('peer.example', 'wave_key_request_relay', {
    originWaveId: 'their-f3', requestId: 'R1', round: rounds[n], user: { id: 'u-yan', handle: 'yan', nodeName: 'far.example' }, versions: [1, 2],
  });
  const settled = (n) => inbox('peer.example', 'wave_key_request_settled', { originWaveId: 'their-f3', requestId: 'R1', round: rounds[n] });
  const state = () => raw("SELECT status FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = 'R1'", copyId)[0]?.status;
  await relay(1);
  r.first = state();
  // Round 1 settled at the wave's server and round 2 opened, with the same id;
  // round 2's relay arrives first, round 1's "settled" late
  await relay(2);
  await settled(1);
  r.lateSettle = state();
  await settled(2);
  r.settled = state();
  // A late relay of round 1 doesn't open it again
  await relay(1);
  r.lateRelay = state();
  // Without rounds (a server before 3C), as before
  await inbox('peer.example', 'wave_key_request_relay', { originWaveId: 'their-f3', requestId: 'R2', user: { id: 'u-yan2', handle: 'yan2', nodeName: 'far.example' }, versions: [1] });
  await inbox('peer.example', 'wave_key_request_settled', { originWaveId: 'their-f3', requestId: 'R2' });
  r.unnumbered = raw("SELECT status FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = 'R2'", copyId)[0]?.status;
  // Review 3C: a settlement that arrives before its relay, for someone not
  // asked for here yet (R3) and for a round newer than the one held (R1, 3)
  await inbox('peer.example', 'wave_key_request_settled', { originWaveId: 'their-f3', requestId: 'R3', round: 1 });
  await inbox('peer.example', 'wave_key_request_relay', { originWaveId: 'their-f3', requestId: 'R3', round: 1, user: { id: 'u-yan3', handle: 'yan3', nodeName: 'far.example' }, versions: [1] });
  r.settledFirst = raw("SELECT status FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = 'R3'", copyId)[0]?.status || 'none';
  await settled(3);
  await relay(3);
  r.settledFirstHeld = state();
  return r;
}

test('[3C F3] a late settle or relay of an earlier round leaves a relayed key request\'s current round alone', { timeout: 180000 }, async () => {
  const r = await withHost({}, f3);
  assert.equal(r.first, 'pending');
  assert.equal(r.lateSettle, 'pending', 'a late "settled" of round 1 closed round 2');
  assert.equal(r.settled, 'granted');
  assert.equal(r.lateRelay, 'granted', 'a late relay of round 1 opened a settled round 2 again');
  assert.equal(r.unnumbered, 'granted');
  assert.equal(r.settledFirst, 'none', 'a relay arriving after its settlement opened the request');
  assert.equal(r.settledFirstHeld, 'granted', 'a relay arriving after its settlement reopened the request held');
});

// ---------------------------------------------------------------- F4

async function f4(h) {
  const { inbox, raw, peer, takeCopy, keyRows, version } = h;
  const copyId = await takeCopy('their-f4', { encrypted: false });
  const r = {};
  const rotation = { originWaveId: 'their-f4', keyVersion: 2, keys: [{ userId: 'u-bob', encryptedWaveKey: wrapped(), format: 2 }], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } };
  const grant = { originWaveId: 'their-f4', userId: 'u-bob', keys: [{ keyVersion: 1, encryptedWaveKey: wrapped(), format: 2 }], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } };
  // Both arrive before wave_encrypted
  const early = await inbox('peer.example', 'wave_key_rotated', rotation);
  const earlyGrant = await inbox('peer.example', 'wave_key_grant', grant);
  r.early = { rotation: early.status, code: early.body?.code || null, grant: earlyGrant.status, grantCode: earlyGrant.body?.code || null, keys: keyRows(copyId, 'u-bob') };
  await inbox('peer.example', 'wave_encrypted', { originWaveId: 'their-f4', keyVersion: 1, servers: ['peer.example', 'host.example'] });
  // The sender's retries
  await inbox('peer.example', 'wave_key_rotated', rotation);
  await inbox('peer.example', 'wave_key_grant', grant);
  r.after = { version: version(copyId), keys: keyRows(copyId, 'u-bob'),
    flag: raw('SELECT encrypted FROM waves WHERE id = ?', copyId)[0]?.encrypted };
  return r;
}

test('[3C F4] a renewal or grant that reaches a copy before it is encrypted waits for it', { timeout: 180000 }, async () => {
  const r = await withHost({}, f4);
  assert.deepEqual(r.early, { rotation: 409, code: 'NOT_YET', grant: 409, grantCode: 'NOT_YET', keys: [] }, 'a renewal before the copy was encrypted was dropped');
  assert.deepEqual(r.after, { version: 2, keys: [1, 2], flag: 1 });
});

async function f4Future(h) {
  const { inbox, raw, peer, takeCopy, keyRows, version } = h;
  const copyId = await takeCopy('their-f4b', { keyVersion: 1 });
  const r = {};
  const sender = { senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } };
  // bob was left out of the renewal to v2; a member's grant of v2 for him,
  // and a relayed request for v2, overtake the renewal
  const grant = { originWaveId: 'their-f4b', userId: 'u-bob', keys: [{ keyVersion: 2, encryptedWaveKey: wrapped(), format: 2 }], ...sender };
  const relay = { originWaveId: 'their-f4b', requestId: 'RQ', round: 1, user: { id: 'u-yan', handle: 'yan', nodeName: 'far.example' }, versions: [2] };
  const g = await inbox('peer.example', 'wave_key_grant', grant);
  const q = await inbox('peer.example', 'wave_key_request_relay', relay);
  r.early = { grant: `${g.status}:${g.body?.code || ''}`, relay: `${q.status}:${q.body?.code || ''}`, keys: keyRows(copyId, 'u-bob'),
    open: raw("SELECT COUNT(*) AS n FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = 'RQ'", copyId)[0].n };
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-f4b', keyVersion: 2, keys: [], ...sender });
  // The senders try again, if they were told "not yet"
  if (g.status === 409) await inbox('peer.example', 'wave_key_grant', grant);
  if (q.status === 409) await inbox('peer.example', 'wave_key_request_relay', relay);
  r.after = { version: version(copyId), keys: keyRows(copyId, 'u-bob'),
    open: raw("SELECT status FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = 'RQ'", copyId)[0]?.status };
  return r;
}

test('[3C F4] a grant or relayed request for a version an encrypted copy has not reached yet waits for its renewal', { timeout: 180000 }, async () => {
  const r = await withHost({}, f4Future);
  assert.deepEqual(r.early, { grant: '409:NOT_YET', relay: '409:NOT_YET', keys: [], open: 0 }, 'a grant or request ahead of its renewal was dropped');
  assert.deepEqual(r.after, { version: 2, keys: [2], open: 'pending' });
});

// ---------------------------------------------------------------- F5

async function f5(h) {
  const { api, raw, tokens } = h;
  const r = {};
  const node = (name) => raw('SELECT id, status, base_url AS url FROM federation_nodes WHERE node_name = ?', name)[0];
  const far = node('far.example');
  const gone = node('gone.example');
  const without = {};
  for (const [label, method, p, body] of [
    ['suspend', 'PUT', `/api/admin/federation/nodes/${far.id}`, { status: 'suspended' }],
    ['block', 'PUT', `/api/admin/federation/nodes/${far.id}`, { status: 'blocked' }],
    ['address', 'PUT', `/api/admin/federation/nodes/${far.id}`, { baseUrl: 'http://127.0.0.1:8' }],
    ['unpair', 'DELETE', `/api/admin/federation/nodes/${gone.id}`, undefined],
  ]) {
    const res = await api(method, p, { token: tokens.admin, body });
    without[label] = `${res.status}:${res.body?.code || ''}`;
  }
  r.without = without;
  r.unchanged = { far: node('far.example').status, url: node('far.example').url, gone: !!node('gone.example') };
  // A wrong password gives no proof
  r.wrongPassword = (await api('POST', '/api/auth/step-up', { token: tokens.admin, body: { password: 'nope' } })).status;
  const proof = (await api('POST', '/api/auth/step-up', { token: tokens.admin, body: { password } })).body?.stepUpToken;
  // Someone else's proof doesn't count
  const alicesProof = (await api('POST', '/api/auth/step-up', { token: tokens.alice, body: { password } })).body?.stepUpToken;
  r.othersProof = (await api('PUT', `/api/admin/federation/nodes/${far.id}`, { token: tokens.admin, stepUp: alicesProof, body: { status: 'suspended' } })).status;
  const withIt = {};
  for (const [label, method, p, body] of [
    ['suspend', 'PUT', `/api/admin/federation/nodes/${far.id}`, { status: 'suspended' }],
    ['restore', 'PUT', `/api/admin/federation/nodes/${far.id}`, { status: 'active' }],
    ['block', 'PUT', `/api/admin/federation/nodes/${far.id}`, { status: 'blocked' }],
    ['unpair', 'DELETE', `/api/admin/federation/nodes/${gone.id}`, undefined],
  ]) {
    withIt[label] = (await api(method, p, { token: tokens.admin, stepUp: proof, body })).status;
  }
  r.withIt = withIt;
  r.after = { far: node('far.example').status, gone: !!node('gone.example') };
  // A non-admin with a proof is still refused
  r.notAdmin = (await api('PUT', `/api/admin/federation/nodes/${far.id}`, { token: tokens.alice, stepUp: alicesProof, body: { status: 'active' } })).status;
  return r;
}

async function f5Handshake(h) {
  const { api, raw, peer, keys, tokens, stepUp } = h;
  const node = (name) => raw('SELECT id, status, public_key AS key FROM federation_nodes WHERE node_name = ?', name)[0];
  const r = {};
  // far.example is blocked; its address now answers with a new key
  const newKey = rsa().publicKey;
  raw("UPDATE federation_nodes SET status = 'blocked', base_url = ? WHERE node_name = 'far.example'", peer.base);
  peer.identity = { nodeName: 'far.example', publicKey: newKey, protocolVersion: 4 };
  const far = node('far.example');
  const hs = await api('POST', `/api/admin/federation/nodes/${far.id}/handshake`, { token: tokens.admin });
  r.handshake = `${hs.status}:${hs.body?.code || ''}`;
  // A request from it, waiting, accepted
  raw("INSERT INTO federation_requests (id, from_node_name, from_base_url, from_public_key, to_node_name, status, created_at) VALUES ('fr-1', 'far.example', ?, ?, 'host.example', 'pending', ?)", peer.base, newKey, new Date().toISOString());
  const acc = await api('POST', '/api/admin/federation/requests/fr-1/accept', { token: tokens.admin });
  r.accept = `${acc.status}:${acc.body?.code || ''}`;
  // Asking it again ourselves
  const ask = await api('POST', '/api/admin/federation/request', { token: tokens.admin, body: { baseUrl: peer.base } });
  r.request = `${ask.status}:${ask.body?.code || ''}`;
  r.still = { status: node('far.example').status, keyKept: node('far.example').key === keys['far.example'].publicKey };
  // First pairing (no standing yet) is not asked, pending the owner's decision
  raw("INSERT INTO federation_nodes (id, node_name, base_url, status, created_at) VALUES ('fed-new', 'new.example', 'http://127.0.0.1:9', 'pending', ?)", new Date().toISOString());
  const first = await api('POST', '/api/admin/federation/nodes/fed-new/handshake', { token: tokens.admin });
  r.firstPairing = first.status === 401 ? 'asked' : 'not asked';
  // With step-up, the handshake restores it with the key it shows
  const ok = await api('POST', `/api/admin/federation/nodes/${far.id}/handshake`, { token: tokens.admin, stepUp: await stepUp() });
  r.withIt = { status: ok.status, node: node('far.example').status, newKey: node('far.example').key === newKey };
  return r;
}

test('[3C F5] a handshake, request or acceptance that restores or re-keys an ally needs step-up', { timeout: 180000 }, async () => {
  const r = await withHost({}, f5Handshake);
  assert.deepEqual({ handshake: r.handshake, accept: r.accept, request: r.request },
    { handshake: '401:STEP_UP_REQUIRED', accept: '401:STEP_UP_REQUIRED', request: '401:STEP_UP_REQUIRED' }, 'a blocked ally was restored on a session alone');
  assert.deepEqual(r.still, { status: 'blocked', keyKept: true });
  assert.equal(r.firstPairing, 'not asked');
  assert.deepEqual(r.withIt, { status: 200, node: 'active', newKey: true });
});

test('[3C F5] suspending, blocking, restoring, readdressing and unpairing an ally need step-up', { timeout: 180000 }, async () => {
  const r = await withHost({}, f5);
  assert.deepEqual(r.without, { suspend: '401:STEP_UP_REQUIRED', block: '401:STEP_UP_REQUIRED', address: '401:STEP_UP_REQUIRED', unpair: '401:STEP_UP_REQUIRED' }, 'a trust change went through on a session alone');
  assert.deepEqual(r.unchanged, { far: 'active', url: 'http://127.0.0.1:9', gone: true });
  assert.equal(r.wrongPassword, 401);
  assert.equal(r.othersProof, 401);
  assert.deepEqual(r.withIt, { suspend: 200, restore: 200, block: 200, unpair: 200 });
  assert.deepEqual(r.after, { far: 'blocked', gone: false });
  assert.equal(r.notAdmin, 403);
});

// ---------------------------------------------------------------- K1 (holds; delayed cases)

async function k1(h) {
  const { api, inbox, raw, settle, peer, tokens, makeWave, takeCopy, keyRows, zedAccepts } = h;
  const r = {};
  // Origin: zed asked for the key, then left; a grant made after that stores and sends nothing
  const waveId = await makeWave({ remote: ['@zed@peer.example'] });
  await settle();
  await zedAccepts(waveId);
  await inbox('peer.example', 'wave_key_request', { originWaveId: waveId, user: { id: 'u-zed', handle: 'zed' }, versions: [1] });
  const req = ((await api('GET', '/api/e2ee/key-requests', { token: tokens.alice })).body.requests || []).find(q => q.remote?.userId === 'u-zed');
  await inbox('peer.example', 'wave_member_left', { originWaveId: waveId, handle: 'zed', remaining: 0 });
  peer.got.length = 0;
  const late = await api('POST', `/api/waves/${waveId}/key-grant-remote`, { token: tokens.alice, body: {
    requestId: req.requestId, senderPublicKey: h.enc.alice.publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: wrapped(), format: 2 }] } });
  await settle();
  r.originGrant = { status: late.status, sent: peer.of('wave_key_grant').length };
  // Copy: bob left; a renewal and a grant made before that, delivered after, store nothing for him
  const copyId = await takeCopy('their-k1', { keyVersion: 1 });
  const left = await api('DELETE', `/api/waves/${copyId}/participants/u-bob`, { token: tokens.bob });
  r.left = left.status;
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-k1', keyVersion: 2, keys: [{ userId: 'u-bob', encryptedWaveKey: wrapped(), format: 2 }], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  await inbox('peer.example', 'wave_key_grant', { originWaveId: 'their-k1', userId: 'u-bob', keys: [{ keyVersion: 1, encryptedWaveKey: wrapped(), format: 2 }], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  r.copyKeys = raw('SELECT COUNT(*) AS n FROM waves WHERE id = ?', copyId)[0].n ? keyRows(copyId, 'u-bob') : 'copy deleted';
  return r;
}

test('[3C K1] a grant or renewal made before a removal and delivered after it gives the removed person nothing', { timeout: 180000 }, async () => {
  const r = await withHost({}, k1);
  assert.deepEqual(r.originGrant, { status: 403, sent: 0 });
  assert.equal(r.left, 200);
  assert.ok(r.copyKeys === 'copy deleted' || (Array.isArray(r.copyKeys) && r.copyKeys.length === 0), `bob was given keys after leaving: ${JSON.stringify(r.copyKeys)}`);
});

// ---------------------------------------------------------------- H1

test('[3C H1] a wrapped key row is never overwritten', { timeout: 60000 }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-3c-h1-'));
  try {
    const { DatabaseSQLite } = await import(path.join(serverSource, 'database-sqlite.js'));
    const db = new DatabaseSQLite({ dbPath: path.join(temp, 'h1.db') });
    db.createUser({ id: 'u-a', handle: 'a', email: 'a@example.test', passwordHash: 'x', displayName: 'a' });
    db.db.prepare("INSERT INTO waves (id, title, privacy, created_by, created_at, updated_at) VALUES ('w1', 't', 'private', 'u-a', ?, ?)").run(new Date().toISOString(), new Date().toISOString());
    const first = wrapped();
    db.createWaveEncryptionKey('w1', 'u-a', first, p384(), 1, null, 2, { userId: 'u-a' });
    db.createWaveEncryptionKey('w1', 'u-a', wrapped(), p384(), 1, null, 1, { userId: 'u-b' });
    const row = db.db.prepare('SELECT encrypted_wave_key AS k, format, sender_user_id AS s FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = 1').get('w1', 'u-a');
    db.db.close();
    assert.deepEqual(row, { k: first, format: 2, s: 'u-a' }, 'a second write replaced the wrapped key');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the wave's server sends rounds

async function rounds(h) {
  const { api, raw, settle, peer, tokens, makeWave, rotate, zedAccepts } = h;
  const waveId = await makeWave({ local: ['bob', 'carol'], remote: ['@zed@peer.example'] });
  await settle();
  await zedAccepts(waveId);
  // carol is left out of a renewal; she is asked for, and the request is passed on with its round
  peer.got.length = 0;
  await rotate(waveId, { version: 2, local: ['bob'], remote: [['peer.example', 'u-zed']] });
  await settle();
  const relayed = peer.of('wave_key_request_relay').find(p => p.user?.id === 'u-carol');
  const opened = raw("SELECT id, round AS t FROM wave_key_requests WHERE wave_id = ? AND requester_id = 'u-carol'", waveId)[0];
  // carol's device asks again, twice at once: each a new opening, a higher round, even in the same millisecond
  await Promise.all([api('POST', `/api/waves/${waveId}/key-request`, { token: tokens.carol }), api('POST', `/api/waves/${waveId}/key-request`, { token: tokens.carol })]);
  const again = raw("SELECT round AS t FROM wave_key_requests WHERE wave_id = ? AND requester_id = 'u-carol'", waveId)[0].t;
  // bob grants it; the settlement carries the round it settled
  peer.got.length = 0;
  await api('POST', `/api/waves/${waveId}/key-grant`, { token: tokens.bob, body: { requestId: opened.id, senderPublicKey: h.enc.bob.publicKey,
    keys: [{ keyVersion: 2, encryptedWaveKey: wrapped(), format: 2 }] } });
  await settle();
  const settledMsg = peer.of('wave_key_request_settled').find(p => p.requestId === opened.id);
  return { relayed: relayed && { id: relayed.requestId === opened.id, round: relayed.round === opened.t, versions: relayed.versions },
    settled: settledMsg && { round: settledMsg.round === again }, integer: Number.isInteger(opened.t), again: again - opened.t };
}

test('[3C F3] the wave\'s server numbers each opening of a key request it passes on, and its settlement', { timeout: 180000 }, async () => {
  const r = await withHost({}, rounds);
  assert.deepEqual(r.relayed, { id: true, round: true, versions: [2] });
  assert.deepEqual(r.settled, { round: true });
  assert.equal(r.integer, true);
  assert.equal(r.again, 2, 'each reopening counts up');
});

// ---------------------------------------------------------------- counterfactuals

const CF_LOCAL_STALE = '  if (version < db.getWaveKeyVersion(waveId)) return keyRenewed();\n';
const CF_REMOTE_STALE = 'function staleSealRefusal(localWaveId, p, at, { live = true } = {}) {\n';
const CF_RECEIVE_WINDOW = '  if (live && Date.now() > next + STALE_SEAL_ACCEPT_MS) return';
const CF_FUTURE_GRANT = "          if (kKeys.some(k => k.keyVersion > current)) throw new FederationNotYet('a key version this copy has not reached yet');\n";
const CF_FUTURE_RELAY = "        if (asked.some(v => v > current)) throw new FederationNotYet('a key version this copy has not reached yet');\n";
const CF_SETTLED_FIRST = '      if (Number.isInteger(settled) && originRound <= settled) return null;\n';
const CF_STEP_UP_HANDSHAKE = '  if (allyHasStanding(node) && !stepUpProven(req)) return stepUpRequired(res);\n';
const CF_STEP_UP_REQUEST = '      if (allyHasStanding(existingNode) && !stepUpProven(req)) return stepUpRequired(res);\n';
const CF_STEP_UP_ACCEPT = '  if (allyHasStanding(db.getFederationNodeByName(request.fromNodeName)) && !stepUpProven(req)) return stepUpRequired(res);\n';
const CF_PARTIAL = "    if (!seen.has(req.user.userId) || [...seen].some(uid => !expected.has(uid))) {\n";
const CF_NOT_YET = "        if (!db.isWaveEncrypted(copy.id)) throw new FederationNotYet('the copy is not encrypted yet');\n";
const CF_STEP_UP_PUT = "app.put('/api/admin/federation/nodes/:id', authenticateToken, requireStepUp, (req, res) => {";
const CF_STEP_UP_DELETE = "app.delete('/api/admin/federation/nodes/:id', authenticateToken, requireStepUp, (req, res) => {";
const CF_ROUND_UPSERT = '      if (originRound !== null && Number.isInteger(existing.origin_round) && existing.origin_request_id === originRequestId && originRound <= existing.origin_round) return null;\n';
const CF_ROUND_SETTLE = '           AND (? IS NULL OR origin_round IS NULL OR origin_round <= ?)`)\n';

test('counterfactual [3C F1]: without the version check here, a send and an edit sealed with the old version are taken', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_LOCAL_STALE, '']] }, f1Local);
  assert.equal(r.staleSend.status, 201);
  assert.equal(r.staleEdit.status, 200);
});

test('counterfactual [3C F1]: without the check on pings from other servers, an old-version ping made after the renewal is taken', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_REMOTE_STALE, CF_REMOTE_STALE + '  return null;\n']] }, f1Remote);
  assert.deepEqual(r.after, { held: 1, rejected: false });
  assert.equal(r.staleEdit.rejected, false);
});

test('counterfactual [3C F2]: requiring every member, one left out blocks the renewal', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_PARTIAL, "    if (seen.size !== expected.size || [...seen].some(uid => !expected.has(uid))) {\n"]] }, f2);
  assert.equal(r.partial.status, 409);
  assert.deepEqual(r.carol.keys, [1]);
});

test('counterfactual [3C F3]: without rounds, a late settle closes the current round and a late relay opens it again', { timeout: 180000 }, async () => {
  const r = await withHost({ dbPatches: [[CF_ROUND_UPSERT, ''], [CF_SETTLED_FIRST, ''], [CF_ROUND_SETTLE, '           AND (? IS NULL OR 1 OR ?)`)\n']] }, f3);
  assert.equal(r.lateSettle, 'granted');
  assert.equal(r.lateRelay, 'pending');
});

test('counterfactual [3C F4]: dropping a renewal that comes before the copy is encrypted leaves the copy on the old version', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_NOT_YET, '        if (!db.isWaveEncrypted(copy.id)) break;\n']] }, async (h) => {
    // As f4, but without the sender's retry (it was told "done")
    const { inbox, peer, takeCopy, keyRows, version } = h;
    const copyId = await takeCopy('their-cf4', { encrypted: false });
    const early = await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-cf4', keyVersion: 2, keys: [{ userId: 'u-bob', encryptedWaveKey: wrapped(), format: 2 }], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
    await inbox('peer.example', 'wave_encrypted', { originWaveId: 'their-cf4', keyVersion: 1, servers: ['peer.example', 'host.example'] });
    return { early: early.status, version: version(copyId), keys: keyRows(copyId, 'u-bob') };
  });
  assert.deepEqual(r, { early: 200, version: 1, keys: [] });
});

test('counterfactual [3C F5]: without step-up, a trust change goes through on a session alone', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_STEP_UP_PUT, CF_STEP_UP_PUT.replace(' requireStepUp,', '')], [CF_STEP_UP_DELETE, CF_STEP_UP_DELETE.replace(' requireStepUp,', '')]] }, async (h) => {
    const node = (name) => h.raw('SELECT id, status FROM federation_nodes WHERE node_name = ?', name)[0];
    const s = await h.api('PUT', `/api/admin/federation/nodes/${node('far.example').id}`, { token: h.tokens.admin, body: { status: 'suspended' } });
    const d = await h.api('DELETE', `/api/admin/federation/nodes/${node('gone.example').id}`, { token: h.tokens.admin });
    return { suspend: s.status, unpair: d.status, far: node('far.example')?.status, gone: !!node('gone.example') };
  });
  assert.deepEqual(r, { suspend: 200, unpair: 200, far: 'suspended', gone: false });
});

test('counterfactual [3C F1, review]: without the receive-side limit, old-key text claiming an early time is taken an hour on, and a revision replaces held text', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_RECEIVE_WINDOW, '  if (false) return']] }, f1Remote);
  assert.deepEqual(r.late, { held: 1, rejected: false });
  assert.deepEqual(r.revision, { unchanged: false, rejected: false });
});

test('counterfactual [3C F4, review]: dropping a grant or relayed request ahead of its renewal loses it', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [
    [CF_FUTURE_GRANT, ''],
    [CF_FUTURE_RELAY, '        if (asked.some(v => v > current)) break;\n'],
  ] }, f4Future);
  assert.deepEqual(r.early, { grant: '200:', relay: '200:', keys: [], open: 0 });
  assert.deepEqual(r.after, { version: 2, keys: [], open: undefined }, 'the grant or request came back after all');
});

test('counterfactual [3C F3, review]: without the kept settlement, a relay after its settlement opens the request', { timeout: 180000 }, async () => {
  const r = await withHost({ dbPatches: [[CF_SETTLED_FIRST, '']] }, f3);
  assert.equal(r.settledFirst, 'pending');
  assert.equal(r.settledFirstHeld, 'pending');
});

test('counterfactual [3C F5, review]: without step-up there, a blocked ally is restored with a new key on a session alone', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_STEP_UP_HANDSHAKE, ''], [CF_STEP_UP_REQUEST, ''], [CF_STEP_UP_ACCEPT, '']] }, async (h) => {
    const { api, raw, peer, tokens } = h;
    const node = () => raw("SELECT id, status, public_key AS key FROM federation_nodes WHERE node_name = 'far.example'")[0];
    const newKey = rsa().publicKey;
    raw("UPDATE federation_nodes SET status = 'blocked', base_url = ? WHERE node_name = 'far.example'", peer.base);
    peer.identity = { nodeName: 'far.example', publicKey: newKey, protocolVersion: 4 };
    const hs = await api('POST', `/api/admin/federation/nodes/${node().id}/handshake`, { token: tokens.admin });
    const afterHandshake = { status: hs.status, node: node().status, newKey: node().key === newKey };
    raw("UPDATE federation_nodes SET status = 'blocked' WHERE node_name = 'far.example'");
    raw("INSERT INTO federation_requests (id, from_node_name, from_base_url, from_public_key, to_node_name, status, created_at) VALUES ('fr-1', 'far.example', ?, ?, 'host.example', 'pending', ?)", peer.base, newKey, new Date().toISOString());
    const acc = await api('POST', '/api/admin/federation/requests/fr-1/accept', { token: tokens.admin });
    return { afterHandshake, accept: acc.status, afterAccept: node().status };
  });
  assert.deepEqual(r, { afterHandshake: { status: 200, node: 'active', newKey: true }, accept: 200, afterAccept: 'active' });
});
