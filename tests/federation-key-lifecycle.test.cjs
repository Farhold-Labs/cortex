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
//   R2-1..4 (second review) a key version from another server is bounded
//       and recorded in one row; old-key text with no time to check is
//       refused; a relay before encryption, or anything before its copy is
//       made, waits; a block made while a pairing waits is not overwritten
//       (these fail on ae1711e: CORTEX_3C_SERVER=<ae1711e checkout>/server)
//   R3-1..3 (third review) the encryption notice and re-encrypted pings
//       wait for a copy being made, or for its encryption; an address
//       changed while a pairing waits stands; a key request names at most
//       1,000 versions, the newest (these fail on 765203a)
//   R4-1..3 (fourth review) plain history refused in a copy encrypted
//       meanwhile is fetched again as ciphertext; history arriving already
//       edited is judged by its edit's time; versions held pings need are
//       asked for ahead of a jump's skipped ones (these fail on 14c0db4)
//   R5-1..2 (fifth review) a revision with no edit time is not judged by
//       its sending time, from history or live; versions already held don't
//       take the places of missing ones a held ping needs (these fail on
//       9b9cff7)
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
  const peer = { got: [], delays: {}, answer: { ok: true, accepted: true, wave: { title: 'Their wave', audience: 'people', encrypted: true, keyVersion: 1 } } };
  peer.zedKey = p384();
  peer.srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    // Review 3C round 2: a reply can be held back (peer.delays[path], ms),
    // so something else can happen here meanwhile.
    req.on('end', () => setTimeout(() => {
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
    }, peer.delays[req.url] || 0));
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
async function withHost({ patches = [], dbPatches = [], env = {} } = {}, fn) {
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

    let host, base;
    // Review 3C round 2: started again on the same database (what runs at
    // boot runs again).
    const start = async () => {
    output = '';
    child = spawn(process.execPath, ['server.js'], {
      cwd: serverDir,
      env: {
        PATH: process.env.PATH, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
        USE_SQLITE: 'true', JWT_SECRET: 'isolated-3c-key-lifecycle-000000000',
        FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example', SEED_DEMO_DATA: 'false',
        RATE_LIMIT_API_MAX: '10000', RATE_LIMIT_LOGIN_MAX: '1000',
        ...env,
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
    host = `127.0.0.1:${output.match(/KEYS3C_PORT=(\d+)/)[1]}`;
    base = `http://${host}`;
    };
    await start();
    const restart = async () => {
      const exited = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
      await start();
    };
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
    return await fn({ api, inbox, signed, raw, settle, peer, keys, tokens, enc, makeWave, rotate, keyRows, version, takeCopy, zedAccepts, accept, stepUp, restart, logs: () => output });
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

// ---------------------------------------------------------------- review 3C, round 2

/** R2-1: a version far ahead writes one row, not one per version skipped; one out of range is refused. */
async function r2Versions(h) {
  const { inbox, raw, peer, takeCopy, version } = h;
  const copyId = await takeCopy('their-r2v', { keyVersion: 1 });
  const sender = { senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } };
  const rows = () => raw('SELECT COUNT(*) AS n FROM wave_key_versions WHERE wave_id = ?', copyId)[0].n;
  const r = {};
  const t0 = Date.now();
  const far = await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r2v', keyVersion: 50000, keys: [], ...sender });
  r.far = { status: far.status, version: version(copyId), rows: rows(), quick: Date.now() - t0 < 5000 };
  // A server writing a row per version would take minutes over the next
  // step (two million): stop here, where that already shows.
  if (r.far.rows > 2) return r;
  const huge = await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r2v', keyVersion: 2000000, keys: [], ...sender });
  r.huge = { rejected: !!huge.body?.rejected, version: version(copyId), rows: rows() };
  // A version skipped on the way takes the time this copy learned of it
  const send = (id, createdAt) => inbox('peer.example', 'new_ping', {
    originWaveId: 'their-r2v', author: { id: 'u-zed', handle: 'zed', nodeName: 'peer.example', displayName: 'Zed' },
    ping: { id, ...cipher(), encrypted: true, keyVersion: 7, format: 2, createdAt, version: 1 },
  });
  const held = (id) => raw('SELECT COUNT(*) AS n FROM remote_pings WHERE id = ?', id)[0].n;
  await send('r2v-before', iso(HOUR));
  await send('r2v-after', iso(-HOUR));
  r.skipped = { before: held('r2v-before'), after: held('r2v-after') };
  // An invitation answered with a version out of range: the copy starts at 1
  peer.answer = { ok: true, accepted: true, wave: { title: 'Their wave', audience: 'people', encrypted: true, keyVersion: 1e9 } };
  await inbox('peer.example', 'wave_invite', { wave: { id: 'their-r2v-big', title: 'Their wave', encrypted: true }, participants: [], invitedUserHandle: 'carol', invitedBy: { id: 'u-zed', handle: 'zed', displayName: 'Zed' }, memberCount: 1 });
  const acc = await h.accept('carol');
  r.invitation = { status: acc.status, version: version(acc.body?.wave?.id) };
  return r;
}

test('[3C R2-1] a key version from another server is bounded, and moving far ahead records one row', { timeout: 180000 }, async () => {
  const r = await withHost({}, r2Versions);
  assert.deepEqual(r.far, { status: 200, version: 50000, rows: 2, quick: true }, 'a version far ahead wrote a row for every version skipped');
  assert.deepEqual(r.huge, { rejected: true, version: 50000, rows: 2 }, 'a version out of range was taken');
  assert.deepEqual(r.skipped, { before: 1, after: 0 });
  assert.deepEqual(r.invitation, { status: 200, version: 1 });
});

/** R2-2: a copy from before 3C, with no time for its current version. */
async function r2Unknown(h) {
  const { inbox, raw, peer, takeCopy, restart } = h;
  const copyId = await takeCopy('their-r2u', { keyVersion: 2 });
  // As 3C finds it: no version rows, no key row for v2, accepted two hours ago
  raw('DELETE FROM wave_key_versions WHERE wave_id = ?', copyId);
  raw('UPDATE wave_key_metadata SET created_at = ?, last_rotated_at = NULL WHERE wave_id = ?', iso(2 * HOUR), copyId);
  const send = (id, keyVersion, createdAt) => inbox('peer.example', 'new_ping', {
    originWaveId: 'their-r2u', author: { id: 'u-zed', handle: 'zed', nodeName: 'peer.example', displayName: 'Zed' },
    ping: { id, ...cipher(), encrypted: true, keyVersion, format: 2, createdAt, version: 1 },
  });
  const held = (id) => raw('SELECT COUNT(*) AS n FROM remote_pings WHERE id = ?', id)[0].n;
  const r = {};
  // Nothing says when v2 was made: old-key text is refused, not taken unchecked
  const unknown = await send('r2u-unknown', 1, iso(60 * 1000));
  r.unknown = { held: held('r2u-unknown'), rejected: !!unknown.body?.rejected };
  // At boot, v2 is recorded from the wave's own record; then v3 comes
  await restart();
  r.backfilled = raw('SELECT made_at FROM wave_key_versions WHERE wave_id = ? AND key_version = 2', copyId)[0]?.made_at === raw('SELECT created_at FROM wave_key_metadata WHERE wave_id = ?', copyId)[0]?.created_at;
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r2u', keyVersion: 3, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  // A v1 ping written a minute ago is after v2 (two hours ago), not after v3 (now)
  const stale = await send('r2u-stale', 1, iso(60 * 1000));
  r.stale = { held: held('r2u-stale'), rejected: !!stale.body?.rejected };
  await send('r2u-v2', 2, iso(60 * 1000));
  r.v2 = held('r2u-v2');
  return r;
}

test('[3C R2-2] with no time for the next key version, old-key text is refused; the version current at the upgrade is recorded at boot', { timeout: 180000 }, async () => {
  const r = await withHost({}, r2Unknown);
  assert.deepEqual(r.unknown, { held: 0, rejected: true }, 'old-key text was taken with nothing to check it against');
  assert.equal(r.backfilled, true);
  assert.deepEqual(r.stale, { held: 0, rejected: true }, 'the version from before the upgrade took a later renewal\'s time');
  assert.equal(r.v2, 1);
});

/** R2-3: a relayed request (or renewal, or settlement) before the copy is encrypted, or made. */
async function r2Relay(h) {
  const { inbox, raw, peer, takeCopy, accept } = h;
  const r = {};
  const relay = (wave, id) => ({ originWaveId: wave, requestId: id, round: 1, user: { id: 'u-yan', handle: 'yan', nodeName: 'far.example' }, versions: [1] });
  const open = (copyId, id) => raw('SELECT status FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = ?', copyId, id)[0]?.status || null;
  const code = (res) => `${res.status}:${res.body?.code || (res.body?.rejected ? 'rejected' : '')}`;
  // A copy not yet encrypted
  const plain = await takeCopy('their-r2r', { encrypted: false });
  r.unencrypted = code(await inbox('peer.example', 'wave_key_request_relay', relay('their-r2r', 'RQ1')));
  await inbox('peer.example', 'wave_encrypted', { originWaveId: 'their-r2r', keyVersion: 1, servers: ['peer.example', 'host.example'] });
  // The sender tries again only if it was told "not yet"
  if (r.unencrypted === '409:NOT_YET') await inbox('peer.example', 'wave_key_request_relay', relay('their-r2r', 'RQ1'));
  r.afterEncrypted = open(plain, 'RQ1');
  // A copy not made yet: bob holds an invitation into it
  peer.answer = { ok: true, accepted: true, wave: { title: 'Their wave', audience: 'people', encrypted: true, keyVersion: 1 } };
  await inbox('peer.example', 'wave_invite', { wave: { id: 'their-r2n', title: 'Their wave', encrypted: true }, participants: [], invitedUserHandle: 'bob', invitedBy: { id: 'u-zed', handle: 'zed', displayName: 'Zed' }, memberCount: 1 });
  r.unmade = {
    relay: code(await inbox('peer.example', 'wave_key_request_relay', relay('their-r2n', 'RQ2'))),
    rotation: code(await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r2n', keyVersion: 2, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } })),
    settled: code(await inbox('peer.example', 'wave_key_request_settled', { originWaveId: 'their-r2n', requestId: 'RQ0', round: 1 })),
  };
  const acc = await accept('bob');
  if (r.unmade.relay === '409:NOT_YET') await inbox('peer.example', 'wave_key_request_relay', relay('their-r2n', 'RQ2'));
  r.afterMade = open(acc.body?.wave?.id, 'RQ2');
  // No copy and no invitation: refused, not waited for
  r.nobody = code(await inbox('peer.example', 'wave_key_request_relay', relay('their-none', 'RQ3')));
  return r;
}

test('[3C R2-3] a relayed request before its copy is encrypted, or made, waits; one for no copy is refused', { timeout: 180000 }, async () => {
  const r = await withHost({}, r2Relay);
  assert.equal(r.unencrypted, '409:NOT_YET', 'a relayed request before the copy was encrypted was refused for good');
  assert.equal(r.afterEncrypted, 'pending');
  assert.deepEqual(r.unmade, { relay: '409:NOT_YET', rotation: '409:NOT_YET', settled: '409:NOT_YET' }, 'a message for a copy being made was dropped');
  assert.equal(r.afterMade, 'pending');
  assert.equal(r.nobody, '200:rejected');
});

/** R2-4: an admin's block made while a first pairing waits on the network stands. */
async function r2Race(h) {
  const { api, raw, peer, tokens, stepUp } = h;
  const node = () => raw("SELECT id, status, public_key AS key FROM federation_nodes WHERE node_name = 'far.example'")[0];
  const pending = () => raw("UPDATE federation_nodes SET status = 'pending', base_url = ?, public_key = ? WHERE node_name = 'far.example'", peer.base, h.keys['far.example'].publicKey);
  const newKey = rsa().publicKey;
  peer.identity = { nodeName: 'far.example', publicKey: newKey, protocolVersion: 4 };
  const proof = await stepUp();
  const blockMeanwhile = async (call, waitPath) => {
    peer.delays = { [waitPath]: 1500 };
    const started = call();
    await new Promise(res => setTimeout(res, 500));
    const block = await api('PUT', `/api/admin/federation/nodes/${node().id}`, { token: tokens.admin, stepUp: proof, body: { status: 'blocked' } });
    const res = await started;
    peer.delays = {};
    return { block: block.status, answer: `${res.status}:${res.body?.code || ''}`, status: node().status, keyKept: node().key !== newKey };
  };
  const r = {};
  // A handshake with a pending (first pairing) server, no password asked
  pending();
  r.handshake = await blockMeanwhile(() => api('POST', `/api/admin/federation/nodes/${node().id}/handshake`, { token: tokens.admin }), '/api/federation/identity');
  // Asking it to pair, while our request waits on its answer. (Before this
  // check the write here already failed for a server on record, whose
  // record it tries to insert again (502); the check makes that a 409 and
  // keeps it so if the write changes.)
  pending();
  r.request = await blockMeanwhile(() => api('POST', '/api/admin/federation/request', { token: tokens.admin, body: { baseUrl: peer.base } }), '/api/federation/inbox/request');
  // Accepting its request, while its identity is checked
  pending();
  raw("INSERT INTO federation_requests (id, from_node_name, from_base_url, from_public_key, to_node_name, status, created_at) VALUES ('fr-r2', 'far.example', ?, ?, 'host.example', 'pending', ?)", peer.base, newKey, new Date().toISOString());
  r.accept = await blockMeanwhile(() => api('POST', '/api/admin/federation/requests/fr-r2/accept', { token: tokens.admin }), '/api/federation/identity');
  // With nothing happening meanwhile, a first pairing still goes through
  pending();
  const ok = await api('POST', `/api/admin/federation/nodes/${node().id}/handshake`, { token: tokens.admin });
  r.undisturbed = { status: ok.status, node: node().status };
  return r;
}

test('[3C R2-4] a block made while a pairing waits on the network is not overwritten', { timeout: 180000 }, async () => {
  const r = await withHost({}, r2Race);
  const held = { block: 200, answer: '409:NODE_CHANGED', status: 'blocked', keyKept: true };
  assert.deepEqual(r.handshake, held, 'a handshake begun before a block made the blocked server active');
  assert.deepEqual(r.request, { ...held, keyKept: true }, 'a pairing request begun before a block overwrote it');
  assert.deepEqual(r.accept, held, 'an acceptance begun before a block made the blocked server active');
  assert.deepEqual(r.undisturbed, { status: 200, node: 'active' });
});

// ---------------------------------------------------------------- review 3C, round 3

const code = (res) => `${res.status}:${res.body?.code || (res.body?.rejected ? 'rejected' : '')}`;
const pause = (ms) => new Promise(res => setTimeout(res, ms));

/** R3-1: the encryption notice, and re-encrypted pings, ahead of the copy or of its encryption. */
async function r3Encrypted(h) {
  const { inbox, raw, peer, accept, takeCopy } = h;
  const encrypted = (id) => [1, 2].includes(raw('SELECT encrypted FROM waves WHERE id = ?', id)[0]?.encrypted);
  const notice = (wave) => inbox('peer.example', 'wave_encrypted', { originWaveId: wave, keyVersion: 1, servers: ['peer.example', 'host.example'] });
  const r = {};
  // The wave's server accepted bob while the wave was plain, and its answer
  // is on the way; meanwhile it encrypts the wave and re-encrypts its pings
  peer.answer = { ok: true, accepted: true, wave: { title: 'Their wave', audience: 'people', encrypted: false } };
  await inbox('peer.example', 'wave_invite', { wave: { id: 'their-r3e', title: 'Their wave', encrypted: false }, participants: [], invitedUserHandle: 'bob', invitedBy: { id: 'u-zed', handle: 'zed', displayName: 'Zed' }, memberCount: 1 });
  peer.delays = { '/api/federation/wave-invitations/answer': 1500 };
  const joining = accept('bob');
  await pause(500);
  const early = { notice: code(await notice('their-r3e')), pings: code(await inbox('peer.example', 'pings_reencrypted', { originWaveId: 'their-r3e', pings: [{ id: 'r3e-zed', ...cipher(), keyVersion: 1 }] })) };
  const acc = await joining;
  peer.delays = {};
  r.early = { joined: acc.status, ...early };
  // The sender tries again only if it was told "not yet"
  if (early.notice === '409:NOT_YET') await notice('their-r3e');
  r.copyEncrypted = encrypted(acc.body?.wave?.id);
  // A copy that exists but is still plain: its notice comes after the pings
  const plain = await takeCopy('their-r3p', { encrypted: false });
  await inbox('peer.example', 'new_ping', { originWaveId: 'their-r3p', author: { id: 'u-zed', handle: 'zed', nodeName: 'peer.example', displayName: 'Zed' }, ping: { id: 'r3p-zed', content: 'zed in the clear', createdAt: new Date().toISOString() } });
  const sealedText = cipher();
  const batch = () => inbox('peer.example', 'pings_reencrypted', { originWaveId: 'their-r3p', pings: [{ id: 'r3p-zed', ...sealedText, keyVersion: 1 }] });
  const zed = () => raw("SELECT encrypted, content FROM remote_pings WHERE id = 'r3p-zed'")[0];
  const first = code(await batch());
  r.plainCopy = { batch: first, stillPlain: zed()?.content === 'zed in the clear' };
  await notice('their-r3p');
  if (first === '409:NOT_YET') await batch();
  r.replaced = encrypted(plain) && zed()?.encrypted === 1 && zed()?.content === sealedText.content;
  // No copy and nobody joining: nothing to wait for
  r.nobody = code(await notice('their-none'));
  return r;
}

test('[3C R3-1] an encryption notice, or re-encrypted pings, ahead of the copy or of its encryption wait for it', { timeout: 180000 }, async () => {
  const r = await withHost({}, r3Encrypted);
  assert.deepEqual(r.early, { joined: 200, notice: '409:NOT_YET', pings: '409:NOT_YET' }, 'a notice for a copy being made was dropped');
  assert.equal(r.copyEncrypted, true, 'the copy made from the earlier answer stayed plain');
  assert.deepEqual(r.plainCopy, { batch: '409:NOT_YET', stillPlain: true }, 're-encrypted pings before the notice were dropped');
  assert.equal(r.replaced, true);
  assert.equal(r.nobody, '200:');
});

/** R3-2: an address changed while a pairing waits on the network. */
async function r3Address(h) {
  const { api, raw, peer, tokens, stepUp } = h;
  const node = () => raw("SELECT id, status, base_url AS url, public_key AS key FROM federation_nodes WHERE node_name = 'far.example'")[0];
  const pending = () => raw("UPDATE federation_nodes SET status = 'pending', base_url = ?, public_key = ? WHERE node_name = 'far.example'", peer.base, h.keys['far.example'].publicKey);
  const moved = 'http://127.0.0.1:9';
  const newKey = rsa().publicKey;
  peer.identity = { nodeName: 'far.example', publicKey: newKey, protocolVersion: 4 };
  const proof = await stepUp();
  const moveMeanwhile = async (call, waitPath) => {
    peer.delays = { [waitPath]: 1500 };
    const started = call();
    await pause(500);
    const move = await api('PUT', `/api/admin/federation/nodes/${node().id}`, { token: tokens.admin, stepUp: proof, body: { baseUrl: moved } });
    const res = await started;
    peer.delays = {};
    return { move: move.status, answer: `${res.status}:${res.body?.code || ''}`, movedKept: node().url === moved, keyKept: node().key !== newKey };
  };
  const r = {};
  // A handshake with a pending server: the identity came from its old address
  pending();
  r.handshake = await moveMeanwhile(() => api('POST', `/api/admin/federation/nodes/${node().id}/handshake`, { token: tokens.admin }), '/api/federation/identity');
  // Asking it to pair, while our request waits on its answer
  pending();
  r.request = await moveMeanwhile(() => api('POST', '/api/admin/federation/request', { token: tokens.admin, body: { baseUrl: peer.base } }), '/api/federation/inbox/request');
  // Accepting its request, which would write the request's address back
  pending();
  raw("INSERT INTO federation_requests (id, from_node_name, from_base_url, from_public_key, to_node_name, status, created_at) VALUES ('fr-r3', 'far.example', ?, ?, 'host.example', 'pending', ?)", peer.base, newKey, new Date().toISOString());
  r.accept = await moveMeanwhile(() => api('POST', '/api/admin/federation/requests/fr-r3/accept', { token: tokens.admin }), '/api/federation/identity');
  return r;
}

test('[3C R3-2] an address changed while a pairing waits on the network stands, and the old endpoint\'s answer is not applied', { timeout: 180000 }, async () => {
  const r = await withHost({}, r3Address);
  const held = { move: 200, answer: '409:NODE_CHANGED', movedKept: true, keyKept: true };
  assert.deepEqual(r.handshake, held, 'a handshake applied the old address\'s key');
  assert.deepEqual(r.request, held, 'a pairing request went on after the address changed');
  assert.deepEqual(r.accept, held, 'an acceptance applied the old address\'s key, or wrote the old address back');
});

/** R3-3: a key request names at most 1,000 versions, the newest, the current one among them. */
async function r3Bounded(h) {
  const { api, inbox, raw, peer, tokens, takeCopy, makeWave, zedAccepts, settle } = h;
  const r = {};
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const span = (list) => list && { n: list.length, first: list[0], last: list[list.length - 1] };
  // A copy whose version jumped from 1 to 5,000: bob lacks every one
  const copyId = await takeCopy('their-r3b', { keyVersion: 1 });
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r3b', keyVersion: 5000, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  peer.got.length = 0;
  const asked = await api('POST', `/api/waves/${copyId}/key-request`, { token: tokens.bob });
  await settle();
  r.copy = { route: span(asked.body?.versions), sent: span(peer.of('wave_key_request').at(-1)?.versions) };
  // A relay naming 1,500 versions: the newest 1,000 are kept
  await inbox('peer.example', 'wave_key_request_relay', { originWaveId: 'their-r3b', requestId: 'RQB', round: 1, user: { id: 'u-yan', handle: 'yan', nodeName: 'far.example' }, versions: range(1, 1500) });
  r.relay = span(JSON.parse(raw("SELECT versions FROM remote_wave_key_requests WHERE wave_id = ? AND origin_request_id = 'RQB'", copyId)[0]?.versions || 'null'));
  // On the wave's own server, at version 1,500, someone elsewhere asks for all of them
  const waveId = await makeWave({ remote: ['@zed@peer.example'] });
  await zedAccepts(waveId);
  raw('UPDATE wave_key_metadata SET current_key_version = 1500 WHERE wave_id = ?', waveId);
  await inbox('peer.example', 'wave_key_request', { originWaveId: waveId, user: { id: 'u-zed', handle: 'zed' }, versions: range(1, 1500) });
  r.origin = span(JSON.parse(raw("SELECT versions FROM remote_wave_key_requests WHERE wave_id = ? AND user_id = 'u-zed'", waveId)[0]?.versions || 'null'));
  return r;
}

test('[3C R3-3] a key request names at most 1,000 versions, the newest, so the current key is always asked for', { timeout: 180000 }, async () => {
  const r = await withHost({}, r3Bounded);
  const newest = { n: 1000, first: 4001, last: 5000 };
  assert.deepEqual(r.copy, { route: newest, sent: newest }, 'a copy asked for every version, or not for the current one');
  assert.deepEqual(r.relay, { n: 1000, first: 501, last: 1500 }, 'a relay kept the oldest versions, not the current one');
  assert.deepEqual(r.origin, { n: 1000, first: 501, last: 1500 }, 'the wave\'s server kept the oldest versions, not the current one');
});

// ---------------------------------------------------------------- review 3C, round 4

const zedAuthor = { id: 'u-zed', handle: 'zed', displayName: 'Zed', nodeName: 'peer.example' };

/** R4-1: plain history refused in a copy encrypted meanwhile is fetched again, as ciphertext. */
async function r4History(h) {
  const { raw, peer, takeCopy } = h;
  // The wave's server is still re-encrypting: its history page carries a
  // ping in plain text, whose re-encrypted copy was sent before it was here
  peer.backfill = [{ id: 'r4h-zed', content: 'zed before encryption', createdAt: iso(HOUR), version: 1, author: zedAuthor }];
  const copyId = await takeCopy('their-r4h', { encrypted: true, keyVersion: 1 });
  const held = () => raw("SELECT encrypted FROM remote_pings WHERE id = 'r4h-zed'")[0]?.encrypted ?? null;
  const pulled = () => raw('SELECT COUNT(*) AS n FROM federated_history_pulls WHERE wave_id = ?', copyId)[0].n === 1;
  const r = { first: { held: held(), pulled: pulled() } };
  // Its re-encryption done, the next page carries the ciphertext
  peer.backfill = [{ id: 'r4h-zed', ...cipher(), encrypted: true, keyVersion: 1, format: 1, createdAt: iso(HOUR), version: 1, author: zedAuthor }];
  await pause(4000);
  r.later = { held: held(), pulled: pulled() };
  return r;
}

test('[3C R4-1] plain history refused because the copy became encrypted is fetched again, as ciphertext, never as plain text', { timeout: 180000 }, async () => {
  const r = await withHost({ env: { HISTORY_PULL_DELAY_MS: '1500' } }, r4History);
  assert.deepEqual(r.first, { held: null, pulled: false }, 'the history was recorded as pulled with a ping missing');
  assert.deepEqual(r.later, { held: 1, pulled: true }, 'the missing ping was not fetched again');
});

/** R4-2: history arriving already edited is judged by its edit's time. */
async function r4Edited(h) {
  const { api, inbox, raw, peer, tokens, takeCopy } = h;
  const copyId = await takeCopy('their-r4e', { keyVersion: 1 });
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r4e', keyVersion: 2, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  raw('UPDATE wave_key_versions SET made_at = ? WHERE wave_id = ? AND key_version = 2', iso(HOUR), copyId);
  // Both first sent under v1 before v2 was made; one edited, still under v1, after it
  peer.backfill = [
    { id: 'r4e-plain', ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), version: 1, author: zedAuthor },
    { id: 'r4e-edited', ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), editedAt: iso(60 * 1000), version: 2, author: zedAuthor },
  ];
  const pull = await api('POST', `/api/admin/federation/waves/${copyId}/resync`, { token: tokens.admin });
  const held = (id) => raw('SELECT COUNT(*) AS n FROM remote_pings WHERE id = ?', id)[0].n;
  return { status: pull.status, unedited: held('r4e-plain'), edited: held('r4e-edited') };
}

test('[3C R4-2] history arriving already edited under an older key is judged by when it was edited', { timeout: 180000 }, async () => {
  const r = await withHost({}, r4Edited);
  assert.deepEqual(r, { status: 200, unedited: 1, edited: 0 }, 'an edit sealed with the old key after the renewal was taken');
});

/** R4-3: versions held pings need are asked for ahead of versions skipped by a jump. */
async function r4Starve(h) {
  const { api, inbox, raw, peer, tokens, takeCopy } = h;
  const copyId = await takeCopy('their-r4s', { keyVersion: 3 });
  await inbox('peer.example', 'new_ping', { originWaveId: 'their-r4s', author: zedAuthor, ping: { id: 'r4s-zed', ...cipher(), encrypted: true, keyVersion: 3, format: 2, createdAt: new Date().toISOString(), version: 1 } });
  // As if it came with the history, sealed with v2
  raw("UPDATE remote_pings SET key_version = 2 WHERE id = 'r4s-zed'");
  // The wave's server jumps past 1,000 versions nobody made
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r4s', keyVersion: 5000, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  const asked = (await api('POST', `/api/waves/${copyId}/key-request`, { token: tokens.bob })).body?.versions || [];
  return { held: raw("SELECT COUNT(*) AS n FROM remote_pings WHERE id = 'r4s-zed'")[0].n, n: asked.length, current: asked.includes(5000), needed: asked.includes(2) };
}

test('[3C R4-3] the versions held pings are sealed with are asked for ahead of a jump\'s skipped versions', { timeout: 180000 }, async () => {
  const r = await withHost({}, r4Starve);
  assert.deepEqual(r, { held: 1, n: 1000, current: true, needed: true }, 'a version a held ping needs was crowded out');
});

/** R5-1: a revision with no edit time has no known writing time. */
async function r5Undated(h) {
  const { api, inbox, raw, peer, tokens, takeCopy } = h;
  const copyId = await takeCopy('their-r5u', { keyVersion: 1 });
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r5u', keyVersion: 2, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  raw('UPDATE wave_key_versions SET made_at = ? WHERE wave_id = ? AND key_version = 2', iso(HOUR), copyId);
  // All sent under v1 before v2 was made; none carries an edit time
  const old = { ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), author: zedAuthor };
  peer.backfill = [
    { id: 'r5u-original', ...old, version: 1 },
    { id: 'r5u-unversioned', ...old },
    { id: 'r5u-revised', ...old, version: 2 },
  ];
  const pull = await api('POST', `/api/admin/federation/waves/${copyId}/resync`, { token: tokens.admin });
  const held = (id) => raw('SELECT COUNT(*) AS n FROM remote_pings WHERE id = ?', id)[0].n;
  const r = { status: pull.status, original: held('r5u-original'), unversioned: held('r5u-unversioned'), revised: held('r5u-revised') };
  // Live, within the 15 minutes after v2 was made
  raw('UPDATE wave_key_versions SET made_at = ? WHERE wave_id = ? AND key_version = 2', iso(60 * 1000), copyId);
  const send = (id, extra) => inbox('peer.example', 'new_ping', {
    originWaveId: 'their-r5u', author: zedAuthor,
    ping: { id, ...cipher(), encrypted: true, keyVersion: 1, format: 2, createdAt: iso(2 * HOUR), ...extra },
  });
  await send('r5u-live-original', { version: 1 });
  const revised = await send('r5u-live-revised', { version: 3 });
  r.live = { original: held('r5u-live-original'), revised: held('r5u-live-revised'), rejected: !!revised.body?.rejected };
  return r;
}

test('[3C R5-1] an old-key revision with no edit time is refused, from history and live; unedited and unversioned ones are taken', { timeout: 180000 }, async () => {
  const r = await withHost({}, r5Undated);
  assert.deepEqual(r, { status: 200, original: 1, unversioned: 1, revised: 0, live: { original: 1, revised: 0, rejected: true } },
    'a revision with no edit time passed on its sending time');
});

/** R5-2: versions already held don't fill the places of missing ones held pings need. */
async function r5Held(h) {
  const { api, inbox, raw, peer, tokens, takeCopy } = h;
  const copyId = await takeCopy('their-r5h', { keyVersion: 3 });
  await inbox('peer.example', 'new_ping', { originWaveId: 'their-r5h', author: zedAuthor, ping: { id: 'r5h-zed', ...cipher(), encrypted: true, keyVersion: 3, format: 2, createdAt: new Date().toISOString(), version: 1 } });
  // As if from a long history: one ping sealed with v2, missing here, and
  // 1,000 sealed with v1001..v2000, whose keys bob holds
  raw("UPDATE remote_pings SET key_version = 2 WHERE id = 'r5h-zed'");
  const cols = raw("SELECT name FROM pragma_table_info('remote_pings')").map(c => c.name);
  const pick = cols.map(c => (c === 'id' ? "'r5h-' || n.v" : c === 'key_version' ? 'n.v' : `p.${c}`)).join(', ');
  raw(`WITH RECURSIVE n(v) AS (SELECT 1001 UNION ALL SELECT v + 1 FROM n WHERE v < 2000)
       INSERT INTO remote_pings (${cols.join(', ')}) SELECT ${pick} FROM n, remote_pings p WHERE p.id = 'r5h-zed'`);
  raw(`WITH RECURSIVE n(v) AS (SELECT 1001 UNION ALL SELECT v + 1 FROM n WHERE v < 2000)
       INSERT INTO wave_encryption_keys (id, wave_id, user_id, encrypted_wave_key, sender_public_key, key_version, created_at)
       SELECT 'r5h-key-' || v, ?, 'u-bob', 'wrapped', 'sender', v, ? FROM n`, copyId, new Date().toISOString());
  // The wave's server jumps past 1,000 versions nobody made
  await inbox('peer.example', 'wave_key_rotated', { originWaveId: 'their-r5h', keyVersion: 5000, keys: [], senderPublicKey: peer.zedKey, sender: { userId: 'u-zed', nodeName: 'peer.example' } });
  const asked = (await api('POST', `/api/waves/${copyId}/key-request`, { token: tokens.bob })).body?.versions || [];
  return {
    sealed: raw("SELECT COUNT(*) AS n FROM remote_pings WHERE wave_id = ? AND key_version BETWEEN 1001 AND 2000", copyId)[0].n,
    n: asked.length, current: asked.includes(5000), needed: asked.includes(2), heldAsked: asked.some(v => v >= 1001 && v <= 2000),
  };
}

test('[3C R5-2] versions held don\'t crowd out a missing version a held ping needs', { timeout: 180000 }, async () => {
  const r = await withHost({}, r5Held);
  assert.deepEqual(r, { sealed: 1000, n: 1000, current: true, needed: true, heldAsked: false }, 'a missing version a held ping needs was crowded out');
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
// Review 3C round 2: the accept route reads the node once, and the re-check
// after the network wait (federationTrustStillHolds) asks for step-up too.
const CF_STEP_UP_ACCEPT = '  if (allyHasStanding(nodeBefore) && !stepUpProven(req)) return stepUpRequired(res);\n';
const CF_STEP_UP_RECHECK = '  if (allyHasStanding(nodeNow) && !stepUpProven(req)) { stepUpRequired(res); return false; }\n';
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
  const r = await withHost({ patches: [[CF_STEP_UP_HANDSHAKE, ''], [CF_STEP_UP_REQUEST, ''], [CF_STEP_UP_ACCEPT, ''], [CF_STEP_UP_RECHECK, '']] }, async (h) => {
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

const CF_R2_VERSION_ROWS = '      if (version > before) this.recordKeyVersion(waveId, version, now);\n';
const CF_R2_VERSION_BOUND = '    if (!validKeyVersion(version)) return false;\n';
const CF_R2_ROTATED_BOUND = "          if (!validKeyVersion(payload.keyVersion)) { reject('key version out of range'); break; }\n";
const CF_R2_UNKNOWN = '  if (next === null) return `sealed with key version ${v}, and when version ${v + 1} was made is not known here`;\n';
const CF_R2_BACKFILL = '    this.backfillKeyVersions();\n';
const CF_R2_RELAY_UNENCRYPTED = "        if (!db.isWaveEncrypted(copy.id)) throw new FederationNotYet('the copy is not encrypted yet, for a relayed request');\n";
const CF_R2_UNMADE = "  if (db.hasOpenFederatedInvitation(originNode, originWaveId)) throw new FederationNotYet('the copy is not made yet');\n";
const CF_R2_TRUST = 'function federationTrustStillHolds(req, res, before, nodeNow) {\n';

test('counterfactual [3C R2-1]: recording every version skipped, and with no bound, a version far ahead writes a row each', { timeout: 180000 }, async () => {
  const r = await withHost({
    patches: [[CF_R2_ROTATED_BOUND, "          if (!Number.isInteger(payload.keyVersion) || payload.keyVersion < 1) break;\n"]],
    dbPatches: [[CF_R2_VERSION_ROWS, '      for (let v = before + 1; v <= version; v++) this.recordKeyVersion(waveId, v, now);\n'], [CF_R2_VERSION_BOUND, '']],
  }, r2Versions);
  assert.equal(r.far.rows, 50000, 'the bug did not reappear');
});

test('counterfactual [3C R2-2]: taking old-key text when nothing says when, and with no boot record, a pre-upgrade copy takes it', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_R2_UNKNOWN, '  if (next === null) return null;\n']], dbPatches: [[CF_R2_BACKFILL, '']] }, r2Unknown);
  assert.deepEqual(r.unknown, { held: 1, rejected: false }, 'unknown time: the bug did not reappear');
  assert.equal(r.backfilled, false);
  assert.deepEqual(r.stale, { held: 1, rejected: false }, 'no boot record: the bug did not reappear');
});

test('counterfactual [3C R2-3]: refusing a relay to a copy not yet encrypted, and dropping messages for a copy being made, loses them', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [
    [CF_R2_RELAY_UNENCRYPTED, "        if (!db.isWaveEncrypted(copy.id)) { reject('malformed or unknown copy'); break; }\n"],
    [CF_R2_UNMADE, ''],
  ] }, r2Relay);
  assert.equal(r.unencrypted, '200:rejected', 'unencrypted: the bug did not reappear');
  assert.equal(r.afterEncrypted, null);
  assert.notEqual(r.unmade.relay, '409:NOT_YET', 'unmade: the bug did not reappear');
  assert.notEqual(r.unmade.rotation, '409:NOT_YET');
});

// v2.185.3: an acceptance also refuses a key other than the one held, which
// stops these two by itself; it is taken out with them, here and in the
// database layer, to show the check each is about.
const CF_KEY_HELD = [["    if (nodeBefore?.publicKey && nodeBefore.publicKey !== request.fromPublicKey) {", '    if (false) {']];
const CF_KEY_HELD_DB = [['      if (existingNode?.publicKey && existingNode.publicKey !== request.fromPublicKey) return null;\n', '']];

test('counterfactual [3C R2-4]: without the check after the wait, a block made meanwhile is overwritten', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_R2_TRUST, CF_R2_TRUST + '  return true;\n'], ...CF_KEY_HELD], dbPatches: CF_KEY_HELD_DB }, r2Race);
  assert.equal(r.handshake.status, 'active', 'handshake: the bug did not reappear');
  // The pairing request is not asserted: without the check its write fails
  // on the existing record anyway (see r2Race).
  assert.equal(r.accept.status, 'active', 'accept: the bug did not reappear');
});

const CF_R3_NOTICE = "        const copy = typeof eWave === 'string' && copyOrNotYet(sourceNode.nodeName, eWave);\n";
const CF_R3_PINGS_COPY = "        const copy = typeof rWave === 'string' && copyOrNotYet(sourceNode.nodeName, rWave);\n";
const CF_R3_PINGS_PLAIN = "        if (!db.isWaveEncrypted(copy.id)) throw new FederationNotYet('the copy is not encrypted yet, for re-encrypted pings');\n";
const CF_R3_ADDRESS = '  return node ? JSON.stringify([node.id, node.status, node.publicKey || null, node.baseUrl || null]) : null;\n';
const CF_R3_NEWEST = '  return [...new Set(versions)].sort((a, b) => b - a).slice(0, MAX_KEY_REQUEST_VERSIONS).sort((a, b) => a - b);\n';
// Round 4 rewrote the walk (versions sealing held pings come first); this
// stands for listing every version from 1, as before round 3.
const CF_R3_MISSING = '  add(current);\n  for (const v of db.missingKeyVersionsSealingWave(waveId, userId, current, MAX_KEY_REQUEST_VERSIONS)) add(v);\n  for (let v = current; v >= 1 && missing.size < MAX_KEY_REQUEST_VERSIONS; v--) add(v);\n';

test('counterfactual [3C R3-1]: dropping an encryption notice or re-encrypted pings that come early leaves the copy, or its pings, plain', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [
    [CF_R3_NOTICE, "        const copy = typeof eWave === 'string' && db.getWaveByOrigin(sourceNode.nodeName, eWave);\n"],
    [CF_R3_PINGS_COPY, "        const copy = typeof rWave === 'string' && db.getWaveByOrigin(sourceNode.nodeName, rWave);\n"],
    [CF_R3_PINGS_PLAIN, '        if (!db.isWaveEncrypted(copy.id)) break;\n'],
  ] }, r3Encrypted);
  assert.deepEqual(r.early, { joined: 200, notice: '200:', pings: '200:' }, 'early: the bug did not reappear');
  assert.equal(r.copyEncrypted, false, 'the copy was encrypted after all');
  assert.deepEqual(r.plainCopy, { batch: '200:', stillPlain: true }, 'plain copy: the bug did not reappear');
  assert.equal(r.replaced, false, 'the pings were replaced after all');
});

test('counterfactual [3C R3-2]: without the address in the check, the old endpoint\'s key is applied and an acceptance writes the old address back', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_R3_ADDRESS, '  return node ? JSON.stringify([node.id, node.status, node.publicKey || null]) : null;\n'], ...CF_KEY_HELD], dbPatches: CF_KEY_HELD_DB }, r3Address);
  assert.deepEqual(r.handshake, { move: 200, answer: '200:', movedKept: true, keyKept: false }, 'handshake: the bug did not reappear');
  assert.deepEqual(r.accept, { move: 200, answer: '200:', movedKept: false, keyKept: false }, 'accept: the bug did not reappear');
  // The pairing request is not asserted: without the check its write fails
  // on the existing record anyway (see r2Race).
});

test('counterfactual [3C R3-3]: listing every version, and keeping the first 1,000, leaves the current key out', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [
    [CF_R3_NEWEST, '  return versions.slice(0, MAX_KEY_REQUEST_VERSIONS);\n'],
    [CF_R3_MISSING, '  for (let v = 1; v <= current; v++) if (!held.has(v)) missing.add(v);\n'],
  ] }, r3Bounded);
  assert.deepEqual(r.copy.route, { n: 5000, first: 1, last: 5000 }, 'copy: the bug did not reappear');
  assert.deepEqual(r.relay, { n: 1000, first: 1, last: 1000 }, 'relay: the bug did not reappear');
  assert.deepEqual(r.origin, { n: 1000, first: 1, last: 1000 }, 'origin: the bug did not reappear');
});

const CF_R4_INCOMPLETE = '    complete = false;\n    console.warn(`⚠️ history of ${wave.id}: ${plainRefused} plain ping(s) refused in an encrypted copy; pulling what is missing again later`);\n';
const CF_R4_EDITED = '            && staleSealRefusal(wave.id, { ...d, ...encryptionFields(d) }, textWrittenAt(d), { live: replaces });\n';
const CF_R4_SEALING = '  for (const v of db.missingKeyVersionsSealingWave(waveId, userId, current, MAX_KEY_REQUEST_VERSIONS)) add(v);\n';

test('counterfactual [3C R4-1]: recording the history as pulled with plain pings refused loses them', { timeout: 180000 }, async () => {
  const r = await withHost({ env: { HISTORY_PULL_DELAY_MS: '1500' }, patches: [[CF_R4_INCOMPLETE, '']] }, r4History);
  assert.deepEqual(r.first, { held: null, pulled: true }, 'the bug did not reappear');
  assert.deepEqual(r.later, { held: null, pulled: true }, 'the ping was fetched after all');
});

test('counterfactual [3C R4-2]: judging a ping not held by when it was sent takes an edit made after the renewal', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_R4_EDITED, '            && staleSealRefusal(wave.id, { ...d, ...encryptionFields(d) }, replaces ? (d.editedAt || d.createdAt) : d.createdAt, { live: replaces });\n']] }, r4Edited);
  assert.deepEqual(r, { status: 200, unedited: 1, edited: 1 }, 'the bug did not reappear');
});

test('counterfactual [3C R4-3]: newest first alone, the version a held ping needs is never asked for', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_R4_SEALING, '']] }, r4Starve);
  assert.deepEqual(r, { held: 1, n: 1000, current: true, needed: false }, 'the bug did not reappear');
});

const CF_R5_UNDATED = '    return unrevised ? d.createdAt : null;\n';
const CF_R5_HELD = "      WHERE typeof(v) = 'integer' AND v BETWEEN 1 AND ?\n        AND v NOT IN (SELECT key_version FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version IS NOT NULL AND reported_at IS NULL)\n";

test('counterfactual [3C R5-1]: falling back to the sending time takes an undated revision', { timeout: 180000 }, async () => {
  const r = await withHost({ patches: [[CF_R5_UNDATED, '    return d.createdAt;\n']] }, r5Undated);
  assert.deepEqual(r, { status: 200, original: 1, unversioned: 1, revised: 1, live: { original: 1, revised: 1, rejected: false } }, 'the bug did not reappear');
});

test('counterfactual [3C R5-2]: limiting before leaving out held versions crowds out the needed one', { timeout: 180000 }, async () => {
  const r = await withHost({ dbPatches: [[CF_R5_HELD, '      WHERE coalesce(?, ?, ?) IS NOT NULL\n']] }, r5Held);
  assert.deepEqual(r, { sealed: 1000, n: 1000, current: true, needed: false, heldAsked: false }, 'the bug did not reappear');
});
