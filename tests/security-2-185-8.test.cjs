'use strict';

// v2.185.8: findings NEON-008 and 012 of the independent audit of 2026-12-24
// (009, the device side, is in security-2-185-8-keys.test.cjs), and two points
// from the review of v2.185.7.
//   008  an access token is not renewed past its login's end, and a login with
//        a refresh token is extended by that alone
//   012  who is in a wave is decided by the wave's own server
//
// Each check runs against a real server, then against a copy with that fix
// taken out, where it must come out the other way.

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
const Sqlite = serverRequire('better-sqlite3');
const jwt = serverRequire('jsonwebtoken');
const PASSWORD = 'Audit-Fixes-3!';
const SECRET = 'isolated-2-185-8-signing-key-000000000000';
const T = { timeout: 60000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const KEYS = Object.fromEntries(['host.example', 'near.example', 'other.example'].map(n => [n, rsa()]));

/** Replace exactly one occurrence, or say the counterfactual is out of date. */
const swap = (find, put) => (src) => {
  assert.equal(src.split(find).length, 2, `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replace(find, () => put);
};

/** Another server: records what it is sent. `removal`: its answer when asked to remove someone (null: it doesn't answer). `slow`: answers a wave_broadcast once this settles. */
async function ally(t) {
  const got = [];
  const peer = { got, removal: { status: 200, body: { ok: true, removed: true, remaining: 0 } } };
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}'); got.push({ path: req.url, body });
      if (req.url === '/api/federation/wave-members/remove') {
        if (!peer.removal) return req.socket.destroy();
        res.statusCode = peer.removal.status; return res.end(JSON.stringify(peer.removal.body));
      }
      if (peer.slow && body.type === 'wave_broadcast') return peer.slow.then(() => res.end('{"success":true}'));
      return res.end('{"success":true}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections?.(); srv.close(); });
  return Object.assign(peer, { base: `http://127.0.0.1:${srv.address().port}`, of: (type) => got.filter(m => m.body?.type === type).map(m => m.body.payload) });
}

async function startServer(t, { patch = [], patchDb = [], near = null, other = null, seed } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21858-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const rewrite = (name, fns, extra = '') => { const f = path.join(dir, name); fs.writeFileSync(f, fns.reduce((s, fn) => fn(s), fs.readFileSync(f, 'utf8')) + extra); };
  rewrite('server.js', patch, "\nserver.on('listening', () => console.log('T21858_PORT=' + server.address().port));\n");
  rewrite('database-sqlite.js', patchDb);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath });
  const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const id of ['ann', 'bob', 'cat']) db.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
  db.db.prepare("UPDATE users SET role = 'user', is_admin = 0").run();
  db.setServerIdentity({ nodeName: 'host.example', ...KEYS['host.example'] });
  for (const [node, base] of [['near.example', near?.base || 'http://127.0.0.1:9'], ['other.example', other?.base || 'http://127.0.0.1:9']]) {
    db.db.prepare("INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, protocol_version, created_at) VALUES (?, ?, ?, ?, 'active', 4, ?)")
      .run(`fed-${node}`, node, base, KEYS[node].publicKey, new Date().toISOString());
  }
  const seeded = seed?.(db);
  db.db.close();

  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false', JWT_SECRET: SECRET,
      FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000' },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/T21858_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const host = `127.0.0.1:${output.match(/T21858_PORT=(\d+)/)[1]}`;
  const api = async (method, p, { token, body } = {}) => {
    const res = await fetch(`http://${host}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const sql = (q, ...args) => { const d = new Sqlite(dbPath); try { return d.prepare(q)[/^\s*select/i.test(q) ? 'all' : 'run'](...args); } finally { d.close(); } };
  const from = async (nodeName, p, body) => {
    const bodyString = JSON.stringify(body); const date = new Date().toUTCString();
    const digest = `SHA-256=${crypto.createHash('sha256').update(bodyString).digest('base64')}`;
    const signature = crypto.createSign('RSA-SHA256').update(`(request-target): post ${p}\nhost: ${host}\ndate: ${date}\ndigest: ${digest}`).sign(KEYS[nodeName].privateKey, 'base64');
    const res = await fetch(`http://${host}${p}`, { method: 'POST', body: bodyString, headers: { 'Content-Type': 'application/json', Date: date, Digest: digest,
      Signature: `keyId="https://${nodeName}/api/federation/identity#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"` } });
    assert.notEqual(res.status, 401, 'the fixture is wrong, not the server');
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return {
    api, sql, seeded, from, base: `http://${host}`,
    inbox: (nodeName, type, payload) => from(nodeName, '/api/federation/inbox', { id: `env-${crypto.randomUUID()}`, type, protocolVersion: 4, payload }),
    login: async (handle, extra = {}) => (await api('POST', '/api/auth/login', { body: { handle, password: PASSWORD, ...extra } })).body,
    settle: () => new Promise(r => setTimeout(r, 400)),
  };
}

// --------------------------------------------------------- 008 renewing a login

const HOUR = 3600, DAY = 86400;
/** A login as the server records it: signed in `age` seconds ago, for `lasts`. */
function session(s, { age, lasts, ...claims }) {
  const iat = Math.floor(Date.now() / 1000) - age;
  const token = jwt.sign({ userId: 'ann', handle: 'ann', jti: crypto.randomUUID(), iat, exp: iat + lasts, ...claims }, SECRET);
  s.sql('INSERT INTO user_sessions (id, user_id, token_hash, device_info, ip_address, created_at, last_active, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    `sess-${crypto.randomUUID()}`, 'ann', crypto.createHash('sha256').update(token).digest('hex'), 'test', '127.0.0.1', new Date(iat * 1000).toISOString(), new Date().toISOString(), new Date((iat + lasts) * 1000).toISOString());
  return token;
}
const renew = async (s, token) => { const r = await s.api('POST', '/api/auth/renew', { token, body: {} }); return { status: r.status, code: r.body?.code, token: r.body?.token, claims: r.body?.token && jwt.decode(r.body.token) }; };
const NO_ROTATING_RULE = swap("  if (decoded.fam?.startsWith?.('fam-') || familyId?.startsWith?.('fam-')) {", '  if (false) {');
const NO_END = swap('  if (since + allowed <= decoded.exp) {', '  if (false) {');
const NO_CAP = swap('  const end = Math.min(now + duration, since + allowed);', '  const end = now + duration;');

const rotating = async (s) => {
  const first = await s.login('ann', { supportsRefresh: true });
  assert.ok(first.refreshToken, 'precondition: a login with a refresh token');
  const r = await renew(s, first.token);
  const next = await s.api('POST', '/api/auth/token/refresh', { body: { refreshToken: first.refreshToken } });
  return { renewed: r.status, code: r.code, refreshed: next.status };
};
test('[008] a login with a refresh token is extended by that, never by its access token', T, async (t) => {
  assert.deepEqual(await rotating(await startServer(t)), { renewed: 403, code: 'USE_REFRESH_TOKEN', refreshed: 200 });
});
test('[008] counterfactual: without the rule its access token is enough', T, async (t) => {
  assert.equal((await rotating(await startServer(t, { patch: [NO_ROTATING_RULE] }))).renewed, 200);
});

test('[008] a login for this session only can be renewed for a day from the password, however often', T, async (t) => {
  const s = await startServer(t);
  const one = await renew(s, session(s, { age: HOUR / 2, lasts: HOUR }));
  assert.equal(one.status, 200);
  assert.equal(one.claims.so, true);
  const two = await renew(s, one.token);
  assert.equal(two.claims.sit, one.claims.sit, 'renewing again does not move the start');
  // Near the end of the day: no further than the end.
  const since = Math.floor(Date.now() / 1000) - DAY + 600;
  const last = await renew(s, session(s, { age: HOUR - 300, lasts: HOUR, sit: since, so: true }));
  assert.equal(last.status, 200);
  assert.equal(last.claims.exp, since + DAY);
  assert.deepEqual(await renew(s, last.token).then(r => [r.status, r.code]), [403, 'PASSWORD_REQUIRED']);
});
test('[008] a longer login can be renewed until the policy\'s own end', T, async (t) => {
  const s = await startServer(t);
  const fresh = await renew(s, session(s, { age: DAY, lasts: 7 * DAY }));
  assert.equal(fresh.status, 200);
  assert.equal(fresh.claims.so, undefined);
  const old = Math.floor(Date.now() / 1000) - 5000 * DAY;
  assert.deepEqual(await renew(s, session(s, { age: DAY, lasts: 7 * DAY, sit: old })).then(r => [r.status, r.code]), [403, 'PASSWORD_REQUIRED']);
});
test('[008] counterfactual: without the end, one login is renewed for ever', T, async (t) => {
  const s = await startServer(t, { patch: [NO_END, NO_CAP] });
  assert.equal((await renew(s, session(s, { age: DAY, lasts: 7 * DAY, sit: Math.floor(Date.now() / 1000) - 5000 * DAY }))).status, 200);
});

const confirming = async (s, route) => {
  const first = await s.login('ann', { supportsRefresh: true });
  const again = await s.api('POST', route, { token: first.token, body: { password: PASSWORD, supportsRefresh: true } });
  assert.equal(again.status, 200, again.text);
  const open = async (token) => (await s.api('GET', '/api/waves', { token })).status;
  const before = await open(first.token);
  const used = await open(again.body.token);
  return { before, used, after: await open(first.token), refresh: (await s.api('POST', '/api/auth/token/refresh', { body: { refreshToken: first.refreshToken } })).status };
};
test('[008] confirming the password replaces the whole login, once the new one has arrived', T, async (t) => {
  const s = await startServer(t);
  assert.deepEqual(await confirming(s, '/api/auth/refresh'), { before: 200, used: 200, after: 401, refresh: 401 });
  const got = await confirming(s, '/api/auth/reauth');
  assert.deepEqual([got.used, got.after, got.refresh], [200, 401, 401]);
});
test('[008] counterfactual: unlinked, the refresh token it replaced still works', T, async (t) => {
  const s = await startServer(t, { patch: [swap('    ...(replacesFamily ? { repf: replacesFamily } : {}),\n', '')] });
  assert.equal((await confirming(s, '/api/auth/refresh')).refresh, 200);
  assert.equal((await confirming(s, '/api/auth/reauth')).refresh, 200);
});

/** A token from before logins had a lineage, renewed once; then the password is confirmed with the first one. */
const olderPair = async (s) => {
  const old = session(s, { age: HOUR, lasts: 7 * DAY });
  const sibling = await renew(s, old);
  assert.equal(sibling.status, 200);
  assert.match(sibling.claims.fam, /^lin-/, 'precondition: they share a lineage only the row of the first one names');
  const again = await s.api('POST', '/api/auth/reauth', { token: old, body: { password: PASSWORD } });
  assert.equal(again.status, 200, again.text);
  const open = async (token) => (await s.api('GET', '/api/waves', { token })).status;
  return { used: await open(again.body.token), sibling: await open(sibling.token) };
};
test('[008] confirming it with an older token ends what that was renewed into', T, async (t) => {
  assert.deepEqual(await olderPair(await startServer(t)), { used: 200, sibling: 401 });
});
test('[008] counterfactual: by the token\'s own claim alone, that stays signed in', T, async (t) => {
  const s = await startServer(t, { patch: [swap('      replacesFamily: oldFamily,', "      replacesFamily: typeof decoded.fam === 'string' ? decoded.fam : null,")] });
  assert.deepEqual(await olderPair(s), { used: 200, sibling: 200 });
});

// ------------------------------------------------------- 012 who is in a wave

const zed = { nodeName: 'near.example', handle: 'zed', remoteUserId: 'u-zed' };
const sharedWave = ({ encrypted = false, audience = 'people' } = {}) => (db) => {
  const w = db.createWave({ title: 'Shared', createdBy: 'ann', participants: ['bob'], privacy: 'private' }).id;
  db.db.prepare("UPDATE waves SET federation_state = 'origin', federation_audience = ?, encrypted = ? WHERE id = ?").run(audience, encrypted ? 1 : 0, w);
  db.addWaveFederationNode(w, 'near.example');
  db.addWaveRemoteMember(w, zed);
  return w;
};
const post = (s, wave, author, id = `ping-${crypto.randomUUID()}`, extra = {}) => s.inbox('near.example', 'new_ping', {
  originWaveId: wave, author: { nodeName: 'near.example', displayName: author.handle, ...author },
  ping: { id, content: 'hello', createdAt: new Date().toISOString(), ...extra },
}).then(() => s.sql('SELECT id FROM remote_pings WHERE id = ?', id).length === 1);
const listed = (s, wave) => s.sql('SELECT handle, remote_user_id AS id FROM wave_remote_members WHERE wave_id = ? ORDER BY handle', wave).map(r => `${r.handle}:${r.id}`);
const servers = (s, wave) => s.sql("SELECT node_name FROM wave_federation WHERE wave_id = ? AND status = 'active'", wave).map(r => r.node_name);
const remove = async (s, token, wave, who = 'zed') => { const r = await s.api('DELETE', `/api/waves/${wave}/travellers/${who}@near.example`, { token }); await s.settle(); return r; };

const NO_LIST_RULE = swap("        if (isOriginServer && !remoteAuthorListed(localWave, sourceNode.nodeName, author)) {", '        if (false) {');
const LISTED_BY_POSTING = swap("            && (localWave.federationAudience === 'everyone' || db.getWaveRemoteMember(localWave.id, sourceNode.nodeName, author.handle))) {", '            ) {');

const authors = async (s) => ({
  zed: await post(s, s.seeded, { id: 'u-zed', handle: 'zed' }),
  renamed: await post(s, s.seeded, { id: 'u-zed', handle: 'zed2' }),
  never: await post(s, s.seeded, { id: 'u-yan', handle: 'yan' }),
  sameHandle: await post(s, s.seeded, { id: 'u-someone', handle: 'zed' }),
  listed: listed(s, s.seeded),
});
test('[012] only someone in the wave is heard from another server, and nobody joins by posting', T, async (t) => {
  assert.deepEqual(await authors(await startServer(t, { seed: sharedWave() })), { zed: true, renamed: true, never: false, sameHandle: false, listed: ['zed:u-zed'] });
});
test('[012] counterfactual: without the rule, a server adds whoever it names', T, async (t) => {
  const got = await authors(await startServer(t, { seed: sharedWave(), patch: [NO_LIST_RULE, LISTED_BY_POSTING] }));
  assert.equal(got.never, true);
  assert.ok(got.listed.includes('yan:u-yan'));
});
test('[012] a broadcast is for whole servers, so there anyone of theirs may write', T, async (t) => {
  const s = await startServer(t, { seed: sharedWave({ audience: 'everyone' }) });
  assert.equal(await post(s, s.seeded, { id: 'u-yan', handle: 'yan' }), true);
  assert.deepEqual(listed(s, s.seeded), ['yan:u-yan', 'zed:u-zed']);
});
test('[012] someone listed before their id was known is still heard, and it is noted', T, async (t) => {
  const s = await startServer(t, { seed: (db) => { const w = sharedWave()(db); db.addWaveRemoteMember(w, { nodeName: 'near.example', handle: 'old' }); return w; } });
  assert.equal(await post(s, s.seeded, { id: 'u-old', handle: 'old' }), true);
  assert.deepEqual(listed(s, s.seeded), ['old:u-old', 'zed:u-zed']);
});

test('[012] a server with nobody left in the wave is out of it, whatever it counts', T, async (t) => {
  const near = await ally(t); near.removal.body.remaining = 1;
  const s = await startServer(t, { near, seed: sharedWave() });
  const tk = (await s.login('ann')).token;
  const r = await remove(s, tk, s.seeded);
  assert.deepEqual([r.status, r.body.pending, listed(s, s.seeded), servers(s, s.seeded)], [200, undefined, [], []]);
  assert.equal(await post(s, s.seeded, { id: 'u-yan', handle: 'yan' }), false, 'and is not heard');
});
test('[012] counterfactual: taking its word, it stays in the wave', T, async (t) => {
  const near = await ally(t); near.removal.body.remaining = 1;
  const s = await startServer(t, { near, seed: sharedWave(), patch: [swap("  if (wave.federationAudience === 'everyone' && remaining !== 0) return;", '  if (remaining !== 0) return;')] });
  await remove(s, (await s.login('ann')).token, s.seeded);
  assert.deepEqual(servers(s, s.seeded), ['near.example']);
});
test('[012] the same when their server says they left', T, async (t) => {
  const s = await startServer(t, { near: await ally(t), seed: sharedWave() });
  await s.inbox('near.example', 'wave_member_left', { originWaveId: s.seeded, handle: 'zed', remaining: 4 });
  assert.deepEqual([listed(s, s.seeded), servers(s, s.seeded)], [[], []]);
});


// Review round 1: a server that is out of the wave stays out, and gets nothing more.
const say = async (s, token, content) => { assert.ok((await s.api('POST', '/api/pings', { token, body: { wave_id: s.seeded, content } })).status < 300); await s.settle(); };
const wasSent = (peer, content) => peer.of('new_ping').some(p => JSON.stringify(p).includes(content));
const arrives = async (peer, type, n = 1) => { const end = Date.now() + 8000; while (peer.of(type).length < n) { assert.ok(Date.now() < end, `no ${type} arrived`); await new Promise(r => setTimeout(r, 25)); } };
const PUT_BACK = swap(`  if (wave.federationAudience === 'everyone') {
    // Only once the ally actually has it (v2.83.0).`, `  if (true) {
    // Only once the ally actually has it (v2.83.0).`);

const removedWhileAnswering = async (t, patch = []) => {
  const near = await ally(t); let answer; near.slow = new Promise(r => { answer = r; });
  const s = await startServer(t, { near, seed: sharedWave(), patch });
  const tk = (await s.login('ann')).token;
  assert.equal((await s.api('PUT', `/api/waves/${s.seeded}`, { token: tk, body: { pingTtl: 86400 } })).status, 200);
  await arrives(near, 'wave_broadcast');
  assert.equal((await remove(s, tk, s.seeded)).status, 200);
  assert.deepEqual(servers(s, s.seeded), []);
  answer(); await s.settle();
  await say(s, tk, 'said afterwards');
  return { servers: servers(s, s.seeded), sent: wasSent(near, 'said afterwards') };
};
test('[012] a server removed while it holds an answer back is not put in again by it', T, async (t) => {
  assert.deepEqual(await removedWhileAnswering(t), { servers: [], sent: false });
});
test('[012] counterfactual: until the review, its answer did that', T, async (t) => {
  assert.deepEqual(await removedWhileAnswering(t, [PUT_BACK]), { servers: ['near.example'], sent: true });
});

/** A broadcast near and other have; someone on near is in it. Ended by `how`. */
const both = (db) => { const w = sharedWave({ audience: 'everyone' })(db); db.db.prepare("UPDATE waves SET privacy = 'crossServer' WHERE id = ?").run(w); db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'ann'").run(); db.addWaveFederationNode(w, 'other.example'); return w; };
const ENDINGS = {
  'as an admin does': (s, token) => s.api('POST', `/api/waves/${s.seeded}/broadcast`, { token, body: { everyone: false } }),
  'by making it private': (s, token) => s.api('PUT', `/api/waves/${s.seeded}`, { token, body: { privacy: 'private' } }),
};
const ended = async (t, how, patch = []) => {
  const near = await ally(t), other = await ally(t);
  const s = await startServer(t, { near, other, seed: both, patch });
  const tk = (await s.login('ann')).token;
  await say(s, tk, 'said to everyone');
  assert.ok(wasSent(near, 'said to everyone') && wasSent(other, 'said to everyone'), 'precondition: both have it');
  assert.equal((await ENDINGS[how](s, tk)).status, 200);
  await s.settle();
  await say(s, tk, 'said to its people');
  const told = other.of('wave_broadcast').at(-1);
  return { servers: servers(s, s.seeded).sort(), told: told && [told.audience, told.pings.length, told.participants.length], near: wasSent(near, 'said to its people'), other: wasSent(other, 'said to its people') };
};
for (const how of Object.keys(ENDINGS)) {
  test(`[012] a broadcast that is ended ${how} stays only with servers someone in it is on`, T, async (t) => {
    assert.deepEqual(await ended(t, how), { servers: ['near.example'], told: ['people', 0, 0], near: true, other: false });
  });
}
test('[012] counterfactual: until the review, every server that had it went on getting it', T, async (t) => {
  const admin = await ended(t, 'as an admin does', [swap('      sending = endBroadcast(waveId);', "      db.setWaveFederationAudience(waveId, 'people'); sending = broadcastWaveToAlliedNodes(db.getWave(waveId), { awaitResults: true });")]);
  assert.equal(admin.other, true);
});
test('[012] counterfactual: and made private, it was still a broadcast elsewhere', T, async (t) => {
  const got = await ended(t, 'by making it private', [swap('db.updateWavePrivacy(waveId, privacy, groupId); endBroadcast(waveId);', 'db.updateWavePrivacy(waveId, privacy, groupId);')]);
  assert.deepEqual([got.told, got.other], [undefined, true]);
});
test('[012] a server that was still being sent a broadcast when it ended is told so', T, async (t) => {
  const near = await ally(t), other = await ally(t); let answer; other.slow = new Promise(r => { answer = r; });
  const s = await startServer(t, { near, other, seed: (db) => { const w = both(db); db.removeWaveFederationNode(w, 'other.example'); return w; } });
  const tk = (await s.login('ann')).token;
  s.api('POST', `/api/waves/${s.seeded}/broadcast`, { token: tk, body: { everyone: true } }).catch(() => {});
  await arrives(other, 'wave_broadcast');
  assert.equal((await ENDINGS['as an admin does'](s, tk)).status, 200);
  answer(); await arrives(other, 'wave_broadcast', 2); await s.settle();
  assert.deepEqual(other.of('wave_broadcast').map(p => p.audience), ['everyone', 'people']);
  assert.deepEqual(servers(s, s.seeded), ['near.example']);
});
test('[012] a wave with people elsewhere, made a broadcast in its settings, goes to every server', T, async (t) => {
  const near = await ally(t), other = await ally(t);
  const s = await startServer(t, { near, other, seed: (db) => { const w = sharedWave()(db); db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'ann'").run(); return w; } });
  assert.equal((await s.api('PUT', `/api/waves/${s.seeded}`, { token: (await s.login('ann')).token, body: { privacy: 'crossServer' } })).status, 200);
  await arrives(other, 'wave_broadcast'); await s.settle();
  assert.deepEqual(servers(s, s.seeded).sort(), ['near.example', 'other.example']);
});
const encryptedToAll = async (t, patch = []) => {
  const s = await startServer(t, { patch, seed: (db) => { const w = sharedWave({ encrypted: true })(db); db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'ann'").run(); return w; } });
  const r = await s.api('PUT', `/api/waves/${s.seeded}`, { token: (await s.login('ann')).token, body: { privacy: 'crossServer' } });
  return [r.status, r.body?.code];
};
test('[012] an encrypted wave can\'t be made a broadcast in its settings either', T, async (t) => {
  assert.deepEqual(await encryptedToAll(t), [400, 'ENCRYPTED']);
});
test('[012] counterfactual: until the review it could', T, async (t) => {
  assert.equal((await encryptedToAll(t, [swap('  if (changingToCrossServer && wave.encrypted) {', '  if (false) {')]))[0], 200);
});

const AWAY = { 'does not answer': (n) => { n.removal = null; }, 'answers with an error': (n) => { n.removal = { status: 500, body: { error: 'broken' } }; }, 'is too old to know how': (n) => { n.removal = { status: 404, body: {} }; } };
for (const [how, set] of Object.entries(AWAY)) {
  test(`[012] someone is removed even while their server ${how}, and it is told`, T, async (t) => {
    const near = await ally(t); set(near);
    const s = await startServer(t, { near, seed: sharedWave({ encrypted: true }) });
    const tk = (await s.login('ann')).token;
    const r = await remove(s, tk, s.seeded);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.pending, true);
    assert.deepEqual([listed(s, s.seeded), servers(s, s.seeded)], [[], []]);
    assert.equal(s.sql('SELECT rekey_needed_at AS r FROM wave_key_metadata WHERE wave_id = ?', s.seeded).length, 1, 'and the wave needs a new key');
    assert.deepEqual(near.of('wave_member_removed').map(p => [p.originWaveId === s.seeded, p.handle]), [[true, 'zed']]);
  });
}
test('[012] and while it is no longer allied; someone not listed is still not found', T, async (t) => {
  const s = await startServer(t, { near: await ally(t), seed: (db) => { const w = sharedWave()(db); db.db.prepare("UPDATE federation_nodes SET status = 'suspended'").run(); return w; } });
  const tk = (await s.login('ann')).token;
  assert.equal((await remove(s, tk, s.seeded, 'nobody')).status, 409);
  assert.equal((await remove(s, (await s.login('cat')).token, s.seeded)).status >= 400, true, 'only by who may');
  assert.equal((await remove(s, tk, s.seeded)).status, 200);
  assert.deepEqual([listed(s, s.seeded), servers(s, s.seeded)], [[], []]);
});
test('[012] counterfactual: until v2.185.8 their server had to agree', T, async (t) => {
  const near = await ally(t); near.removal = null;
  const s = await startServer(t, { near, seed: sharedWave(), patch: [swap('    if (!listedNow) return res.status(why.status).json(why.body);', '    return res.status(why.status).json(why.body);')] });
  assert.equal((await remove(s, (await s.login('ann')).token, s.seeded)).status, 502);
  assert.deepEqual(listed(s, s.seeded), ['zed:u-zed']);
});

/** bob and cat hold a copy of a wave of near.example's. */
const copyHere = (db) => {
  const w = db.createWave({ title: 'Theirs', createdBy: 'bob', participants: ['cat'], privacy: 'private' }).id;
  db.db.prepare("UPDATE waves SET federation_state = 'participant', origin_node = 'near.example', origin_wave_id = 'far-1' WHERE id = ?").run(w);
  return w;
};
const inCopy = (s) => s.sql('SELECT user_id FROM wave_participants WHERE wave_id = ?', s.seeded).length;
test('[012] a removal that waited takes them off our copy, from the wave\'s own server only', T, async (t) => {
  const s = await startServer(t, { near: await ally(t), seed: copyHere });
  const tk = (await s.login('cat')).token;
  const reads = async () => (await s.api('GET', `/api/waves/${s.seeded}`, { token: tk })).status;
  assert.equal(await reads(), 200);
  await s.inbox('other.example', 'wave_member_removed', { originWaveId: 'far-1', handle: 'cat' });
  assert.equal(await reads(), 200, 'not from another server');
  await s.inbox('near.example', 'wave_member_removed', { originWaveId: 'far-1', handle: 'cat' });
  assert.ok(await reads() >= 400);
  assert.ok(inCopy(s) >= 1, 'and nobody else');
});
test('[012] a late one is ignored for someone who has accepted again since', T, async (t) => {
  const s = await startServer(t, { near: await ally(t), seed: (db) => { const w = copyHere(db); db.raiseFederatedMembershipState('near.example', 'far-1', 'cat', 'accepted_number', 5); return w; } });
  const tk = (await s.login('cat')).token;
  await s.inbox('near.example', 'wave_member_removed', { originWaveId: 'far-1', handle: 'cat' });
  assert.equal((await s.api('GET', `/api/waves/${s.seeded}`, { token: tk })).status, 200);
});

// ------------------------------------------- from the review of v2.185.7

/** bob's crew wave, under the older name for that kind; cat is in the crew and not on the wave's own list. */
const olderCrewWave = (db) => {
  const crew = db.createGroup({ name: 'Alpha', createdBy: 'bob' }).id;
  for (const id of ['bob', 'cat']) db.addGroupMember(crew, id, id === 'bob' ? 'admin' : 'member');
  const w = db.createWave({ title: 'Plans', createdBy: 'bob', privacy: 'group', groupId: crew }).id;
  db.db.prepare("UPDATE waves SET privacy = 'crew' WHERE id = ?").run(w);
  db.db.prepare("DELETE FROM wave_participants WHERE wave_id = ? AND user_id = 'cat'").run(w);
  return w;
};
async function hears(s) {
  const tk = { bob: (await s.login('bob')).token, cat: (await s.login('cat')).token };
  const heard = [];
  const ws = new (serverRequire('ws'))(s.base.replace('http', 'ws'));
  try {
    await new Promise((done, fail) => {
      ws.on('error', fail);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: tk.cat })));
      ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'auth_success') done(); else heard.push(m.type); });
    });
    assert.ok((await s.api('POST', '/api/pings', { token: tk.bob, body: { wave_id: s.seeded, content: 'hello' } })).status < 300);
    await s.settle();
  } finally { ws.close(); }
  return heard.includes('new_ping');
}
test('[015] a crew wave under its older name reaches the whole crew, live', T, async (t) => {
  assert.equal(await hears(await startServer(t, { seed: olderCrewWave })), true);
});
test('[015] counterfactual: looked for under the newer name only, it does not', T, async (t) => {
  const old = "  // For group waves, all group members\n  if (isGroupWave(wave)) {";
  assert.equal(await hears(await startServer(t, { seed: olderCrewWave, patch: [(src) => { assert.ok(src.includes(old)); return src.replaceAll(old, "  // For group waves, all group members\n  if (wave.privacy === 'group' && wave.groupId) {"); }] })), false);
});
