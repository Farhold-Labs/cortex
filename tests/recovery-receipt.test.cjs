'use strict';

// Confirming a replacement names the replacement (recovery-key receipt).
//
// A replacement credential waits (credential_handovers, v2.146.1) until its
// holder confirms it. The confirmation used to carry no identifier, so it
// promoted whatever waited at that moment: renew twice, confirm the first,
// and the second, which nobody had confirmed saving, replaced the working
// key. For the encryption recovery key that is the backup of the keys and of
// the fingerprint.
//
// 1. Recovery key: every waiting one has a revision; a confirmation names it;
//    a stale or missing one changes nothing; promotion of the recovery wrap
//    and the identity wrap is one transaction.
// 2. The same for MFA recovery codes, a rotated keypair and a bot's key.
//
// Run with RECEIPT_SERVER_DIR=<older server> for the historical counterexample.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverSrc = process.env.RECEIPT_SERVER_DIR ? path.resolve(process.env.RECEIPT_SERVER_DIR) : path.join(root, 'server');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const Sqlite = serverRequire('better-sqlite3');
const { authenticator } = serverRequire('otplib');
const loadCrypto = () => import(path.join(root, 'client/crypto.js'));
const PASSWORD = 'Receipt-pass-1!';
const T = { timeout: 120000, skip: process.platform === 'win32' && 'needs a POSIX environment' };

async function startServer(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-receipt-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(serverSrc)) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(serverSrc, n), path.join(dir, n));
  fs.cpSync(path.join(serverSrc, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.appendFileSync(path.join(dir, 'server.js'), "\nserver.on('listening', () => console.log('RC_PORT=' + server.address().port));\n");
  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
      JWT_SECRET: 'test-secret-for-receipts-0000000000000', FEDERATION_NODE_NAME: 'rc.example.test',
      RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000', RATE_LIMIT_REGISTER_MAX: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/RC_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const port = output.match(/RC_PORT=(\d+)/)[1];
  const dbPath = path.join(dir, 'data/farhold.db');
  const api = async (method, p, { token, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const sql = (q, ...a) => { const c = new Sqlite(dbPath); try { const s = c.prepare(q); return s.reader ? s.all(...a) : s.run(...a); } finally { c.close(); } };
  return { api, sql, output: () => output };
}

/** A person with keys, an identity and recovery key A, made as the app makes them. */
async function person(c, s, handle, { beforeIdentity = null } = {}) {
  const reg = await s.api('POST', '/api/auth/register', { body: { handle, email: `${handle}@example.test`, password: PASSWORD, displayName: handle } });
  assert.ok(reg.status < 300, JSON.stringify(reg.body));
  const login = await s.api('POST', '/api/auth/login', { body: { handle, password: PASSWORD } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const token = login.body.token; const id = login.body.user.id;
  const enc = await c.setupUserE2EE(PASSWORD);
  assert.ok((await s.api('POST', '/api/e2ee/keys/register', { token, body: { publicKey: enc.publicKey, encryptedPrivateKey: enc.encryptedPrivateKey, salt: enc.salt } })).status < 300);
  const recoveryKey = c.generateRecoveryKey();
  const identity = await c.generateSigningKeypair();
  const signing = await c.generateSigningKeypair();
  const signingKey = await c.exportPublicKey(signing.publicKey);
  const issuedAt = new Date().toISOString();
  if (beforeIdentity) beforeIdentity(id, token);
  const r = await s.api('POST', '/api/e2ee/identity', { token, body: {
    mode: 'create',
    identityKey: await c.exportPublicKey(identity.publicKey),
    ...(await c.wrapIdentity(identity.privateKey, recoveryKey)),
    signingKey,
    encryptedSigningKey: await c.wrapSigningKey(signing.privateKey, enc.keyPair.privateKey, enc.keyPair.publicKey, id),
    statement: { seq: 1, issuedAt, signature: await c.signKeyStatement(identity.privateKey, { userId: id, seq: 1, encryptionKey: enc.publicKey, signingKey, issuedAt }) },
    recovery: await c.wrapWithRecoveryKey(enc.keyPair.privateKey, recoveryKey),
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { handle, id, token, enc, identity, recoveryKey };
}

/** A new recovery key, as Settings makes it: wrapping the keys and, proven by the identity, the fingerprint. */
async function renew(c, s, p) {
  const backup = await c.createRecoveryBackup(p.enc.keyPair.privateKey);
  const { wrappedIdentity, identitySalt } = await c.wrapIdentity(p.identity.privateKey, backup.recoveryKey);
  const r = await s.api('POST', '/api/e2ee/recovery/regenerate', { token: p.token, body: {
    encryptedPrivateKey: backup.encryptedPrivateKey, recoverySalt: backup.recoverySalt, wrappedIdentity, identitySalt,
    identityProof: await c.signIdentityRewrap(p.identity.privateKey, { userId: p.id, wrappedIdentity, identitySalt }),
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { key: backup.recoveryKey, revision: r.body.revision };
}

const confirm = (s, p, revision) => s.api('POST', '/api/e2ee/recovery/confirm', { token: p.token, body: revision === undefined ? {} : { revision } });

/** Does this key open the stored recovery wrap, and the stored fingerprint? */
async function opens(c, s, p, key) {
  const rec = (await s.api('GET', '/api/e2ee/recovery', { token: p.token })).body;
  const id = (await s.api('GET', '/api/e2ee/identity', { token: p.token })).body;
  const keys = await c.recoverPrivateKey(key, rec.encryptedPrivateKey, rec.recoverySalt).then(() => true, () => false);
  const fp = await c.unwrapIdentity(id.wrappedIdentity, id.identitySalt, key).then(() => true, () => false);
  return { keys, fp };
}

const stored = (s, id) => JSON.stringify([
  s.sql('SELECT encrypted_private_key, recovery_salt FROM user_recovery_keys WHERE user_id = ?', id),
  s.sql('SELECT identity_key, wrapped_identity, identity_salt FROM user_identity_keys WHERE user_id = ?', id),
  s.sql('SELECT public_key, encrypted_private_key, key_derivation_salt, key_version FROM user_encryption_keys WHERE user_id = ?', id),
]);

test('renew twice, confirm the first: the second is not put in place, and the old key still opens everything', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'twice');
  const B = await renew(c, s, p);
  const C = await renew(c, s, p);
  const before = stored(s, p.id);
  const r = await confirm(s, p, B.revision);
  assert.notEqual(r.body?.confirmed, true, 'a stale confirmation was taken');
  assert.deepEqual(await opens(c, s, p, p.recoveryKey), { keys: true, fp: true }, 'the old recovery key was lost');
  assert.deepEqual(await opens(c, s, p, C.key), { keys: false, fp: false }, 'the unconfirmed key was put in place');
  assert.equal(stored(s, p.id), before);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'RECOVERY_STALE');
  // The one still waiting is confirmed by its own revision.
  const ok = await confirm(s, p, C.revision);
  assert.equal(ok.status, 200); assert.equal(ok.body.confirmed, true);
  assert.deepEqual(await opens(c, s, p, C.key), { keys: true, fp: true });
  assert.deepEqual(await opens(c, s, p, p.recoveryKey), { keys: false, fp: false });
});

test('recovering with the first while a second replaced it: the receipt is refused and nothing is lost', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'recovers');
  const B = await renew(c, s, p);
  // A device reads the waiting wrap and opens it with B...
  const read = (await s.api('GET', '/api/e2ee/recovery', { token: p.token })).body;
  await c.recoverPrivateKey(B.key, read.pending.encryptedPrivateKey, read.pending.recoverySalt);
  assert.equal(read.pending.revision, B.revision, 'the waiting wrap is served with its revision');
  // ...meanwhile another renews...
  await renew(c, s, p);
  // ...and the device's receipt names what it opened.
  const r = await confirm(s, p, read.pending.revision);
  assert.equal(r.status, 409);
  assert.deepEqual(await opens(c, s, p, p.recoveryKey), { keys: true, fp: true });
});

test('a confirmation without a revision (an app from before) changes nothing', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'oldapp');
  const B = await renew(c, s, p);
  const before = stored(s, p.id);
  const r = await confirm(s, p);
  assert.equal(r.status, 409);
  assert.equal(stored(s, p.id), before);
  assert.deepEqual(await opens(c, s, p, p.recoveryKey), { keys: true, fp: true });
  // It is still waiting, and can be confirmed properly after a reload.
  assert.equal((await s.api('GET', '/api/e2ee/recovery', { token: p.token })).body.pending.revision, B.revision);
  assert.equal((await confirm(s, p, B.revision)).body.confirmed, true);
});

test('two confirmations at once: one puts it in place, the other is told; the two wraps always agree', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'together');
  const B = await renew(c, s, p);
  const results = await Promise.all([confirm(s, p, B.revision), confirm(s, p, B.revision)]);
  assert.deepEqual(results.map(r => r.body?.confirmed === true).sort(), [false, true]);
  assert.ok(results.some(r => r.status === 409));
  assert.deepEqual(await opens(c, s, p, B.key), { keys: true, fp: true });
});

test('a failure between the two writes leaves the old key, and the waiting one, in place', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'broken');
  const B = await renew(c, s, p);
  const before = stored(s, p.id);
  s.sql("CREATE TRIGGER f BEFORE UPDATE OF wrapped_identity ON user_identity_keys BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const r = await confirm(s, p, B.revision);
  s.sql('DROP TRIGGER f');
  assert.notEqual(r.body?.confirmed, true);
  assert.equal(stored(s, p.id), before, 'the recovery wrap moved without the fingerprint wrap');
  assert.deepEqual(await opens(c, s, p, p.recoveryKey), { keys: true, fp: true });
  // Nothing was lost: the waiting one can still be confirmed.
  assert.equal((await confirm(s, p, B.revision)).body.confirmed, true);
  assert.deepEqual(await opens(c, s, p, B.key), { keys: true, fp: true });
});

test('the encryption keys and identity themselves never change through any of this', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'keeps');
  const keys = () => JSON.stringify([
    s.sql('SELECT public_key, encrypted_private_key, key_derivation_salt, key_version FROM user_encryption_keys WHERE user_id = ?', p.id),
    s.sql('SELECT identity_key FROM user_identity_keys WHERE user_id = ?', p.id),
  ]);
  const before = keys();
  const B = await renew(c, s, p); await renew(c, s, p);
  await confirm(s, p, B.revision); await confirm(s, p);
  assert.equal(keys(), before);
});

test('a waiting key stored before revisions existed gets one when read, and only once', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'legacy');
  const B = await renew(c, s, p);
  // As an older server stored it.
  const row = s.sql("SELECT payload FROM credential_handovers WHERE kind = 'e2ee-recovery-key' AND subject_id = ?", p.id)[0];
  const payload = JSON.parse(row.payload); delete payload.revision;
  s.sql("UPDATE credential_handovers SET payload = ? WHERE kind = 'e2ee-recovery-key' AND subject_id = ?", JSON.stringify(payload), p.id);
  const [a, b] = await Promise.all([s.api('GET', '/api/e2ee/recovery', { token: p.token }), s.api('GET', '/api/e2ee/identity', { token: p.token })]);
  assert.ok(a.body.pending.revision);
  assert.equal(a.body.pending.revision, b.body.pending.revision);
  assert.equal((await confirm(s, p, a.body.pending.revision)).body.confirmed, true);
  assert.deepEqual(await opens(c, s, p, B.key), { keys: true, fp: true });
});

test('MFA recovery codes: a confirmation names its codes; a stale one keeps the old codes', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'mfacodes');
  const secret = authenticator.generateSecret();
  s.sql(`INSERT INTO user_mfa (user_id, totp_secret, totp_enabled, email_mfa_enabled, recovery_codes, created_at, updated_at) VALUES (?, ?, 1, 0, '["old"]', ?, ?)`, p.id, secret, new Date().toISOString(), new Date().toISOString());
  // A code made just before a 30-second boundary is checked just after it and
  // refused; a fresh code is made for each try.
  const regen = async () => {
    for (let i = 0; ; i++) {
      const r = await s.api('POST', '/api/auth/mfa/recovery/regenerate', { token: p.token, body: { password: PASSWORD, mfaMethod: 'totp', mfaCode: authenticator.generate(secret) } });
      if (r.status === 200 || i === 3 || r.body?.error !== 'Invalid TOTP code') return r;
      await new Promise(ok => setTimeout(ok, 1500));
    }
  };
  const first = await regen();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await regen();
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const before = s.sql('SELECT recovery_codes FROM user_mfa WHERE user_id = ?', p.id)[0].recovery_codes;
  const r = await s.api('POST', '/api/auth/mfa/recovery/confirm', { token: p.token, body: { revision: first.body.revision } });
  assert.notEqual(r.body?.confirmed, true);
  assert.equal(s.sql('SELECT recovery_codes FROM user_mfa WHERE user_id = ?', p.id)[0].recovery_codes, before, 'stale codes replaced the old ones');
  const ok = await s.api('POST', '/api/auth/mfa/recovery/confirm', { token: p.token, body: { revision: second.body.revision } });
  assert.equal(ok.body.confirmed, true);
});

test('a bot key: the admin\'s confirmation names the key it saw', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const admin = await person(c, s, 'boss');
  s.sql("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = ?", admin.id);
  const bot = await s.api('POST', '/api/admin/bots', { token: admin.token, body: { name: 'Receipt bot', description: 'test' } });
  assert.ok(bot.status < 300, JSON.stringify(bot.body));
  const botId = bot.body.bot?.id || bot.body.id;
  const k1 = await s.api('POST', `/api/admin/bots/${botId}/regenerate`, { token: admin.token });
  const k2 = await s.api('POST', `/api/admin/bots/${botId}/regenerate`, { token: admin.token });
  assert.equal(k2.status, 200, JSON.stringify(k2.body));
  const before = s.sql('SELECT api_key_hash FROM bots WHERE id = ?', botId)[0].api_key_hash;
  const r = await s.api('POST', `/api/admin/bots/${botId}/regenerate/confirm`, { token: admin.token, body: { revision: k1.body.revision } });
  assert.notEqual(r.body?.retiredOld, true);
  assert.equal(s.sql('SELECT api_key_hash FROM bots WHERE id = ?', botId)[0].api_key_hash, before, 'the key nobody confirmed took over');
  assert.equal((await s.api('POST', `/api/admin/bots/${botId}/regenerate/confirm`, { token: admin.token, body: { revision: k2.body.revision } })).body.retiredOld, true);
});

// Codex C1: a bot's key regenerated before revisions existed, used for the
// first time after the upgrade, is its own receipt and works, while the old
// key then stops; the admin's stale confirmation is still refused (above).
async function botWithPendingKey(s, { legacy, handle }) {
  const admin = await person(await loadCrypto(), s, handle);
  s.sql("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = ?", admin.id);
  const bot = await s.api('POST', '/api/admin/bots', { token: admin.token, body: { name: 'Upgrade bot', description: 'test' } });
  assert.ok(bot.status < 300, JSON.stringify(bot.body));
  const botId = bot.body.bot?.id || bot.body.id;
  const next = await s.api('POST', `/api/admin/bots/${botId}/regenerate`, { token: admin.token });
  assert.equal(next.status, 200);
  if (legacy) s.sql("UPDATE credential_handovers SET payload = json_remove(payload, '$.revision') WHERE kind = 'bot-key' AND subject_id = ?", botId);
  return { admin, botId, oldKey: bot.body.bot.apiKey, newKey: next.body.apiKey, revision: next.body.revision };
}

test('a bot key regenerated before the upgrade works on first use, and retires the old key', T, async (t) => {
  const s = await startServer(t);
  for (const legacy of [true, false]) {
    const b = await botWithPendingKey(s, { legacy, handle: legacy ? 'legacybotadmin' : 'botadmin' });
    assert.equal((await s.api('GET', '/api/bot/waves', { token: b.oldKey })).status, 200, 'the current key works until first use');
    assert.equal((await s.api('GET', '/api/bot/waves', { token: b.newKey })).status, 200, `${legacy ? 'legacy' : 'revised'} pending key refused on first use`);
    assert.equal((await s.api('GET', '/api/bot/waves', { token: b.newKey })).status, 200);
    assert.equal((await s.api('GET', '/api/bot/waves', { token: b.oldKey })).status, 403, 'the old key still works');
    assert.equal(s.sql("SELECT COUNT(*) AS n FROM credential_handovers WHERE kind = 'bot-key' AND subject_id = ?", b.botId)[0].n, 0);
    // Confirming afterwards changes nothing.
    assert.notEqual((await s.api('POST', `/api/admin/bots/${b.botId}/regenerate/confirm`, { token: b.admin.token, body: { revision: b.revision } })).body?.retiredOld, true);
  }
  // A key that never waited admits nothing and takes nothing.
  const b = await botWithPendingKey(s, { legacy: true, handle: 'thirdbotadmin' });
  assert.equal((await s.api('GET', '/api/bot/waves', { token: 'bot_' + 'f'.repeat(64) })).status, 403);
  assert.equal(s.sql("SELECT COUNT(*) AS n FROM credential_handovers WHERE kind = 'bot-key' AND subject_id = ?", b.botId)[0].n, 1);
});

test('no wrap, salt, code hash or revision is logged', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const p = await person(c, s, 'quiet');
  const B = await renew(c, s, p); await confirm(s, p, 'nope'); await confirm(s, p, B.revision);
  const wrapped = s.sql('SELECT encrypted_private_key, recovery_salt FROM user_recovery_keys WHERE user_id = ?', p.id)[0];
  for (const secret of [wrapped.encrypted_private_key, wrapped.recovery_salt, B.revision, B.key]) {
    assert.equal(s.output().includes(secret), false);
  }
  const acts = s.sql("SELECT metadata FROM activity_log WHERE user_id = ?", p.id).map(r => r.metadata || '').join('\n');
  for (const secret of [wrapped.encrypted_private_key, B.revision, B.key]) assert.equal(acts.includes(secret), false);
});

test('every confirmation the app sends names its revision', () => {
  const files = ['client/e2ee-context.jsx', 'client/src/components/profile/ProfileSettings.jsx', 'client/src/components/admin/BotsAdminPanel.jsx'];
  let seen = 0;
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of src.matchAll(/(?:fetchAPI|fetchJSON)\([^\n]*\/(?:recovery\/confirm|regenerate\/confirm|rotate\/confirm)[^\n]*/g)) {
      seen++;
      assert.match(m[0], /revision/, `${f}: ${m[0].trim()}`);
    }
  }
  assert.equal(seen, 4);
});

test('sign-up\'s owed recovery key is recorded with the keys and cleared only with the identity', T, async (t) => {
  const c = await loadCrypto(); const s = await startServer(t);
  const reg = async (handle, extra) => {
    await s.api('POST', '/api/auth/register', { body: { handle, email: `${handle}@example.test`, password: PASSWORD, displayName: handle } });
    const token = (await s.api('POST', '/api/auth/login', { body: { handle, password: PASSWORD } })).body.token;
    const enc = await c.setupUserE2EE(PASSWORD);
    const r = await s.api('POST', '/api/e2ee/keys/register', { token, body: { publicKey: enc.publicKey, encryptedPrivateKey: enc.encryptedPrivateKey, salt: enc.salt, ...extra } });
    return { token, r };
  };
  const owed = await reg('owes', { enrollmentPending: true });
  assert.equal(owed.r.status, 200);
  assert.equal((await s.api('GET', '/api/e2ee/status', { token: owed.token })).body.enrollmentPending, true);
  assert.equal((await s.api('GET', '/api/e2ee/keys/me', { token: owed.token })).body.enrollmentPending, true);
  // An app from before, or a setup that made the recovery key itself: nothing owed.
  const before = await reg('older', {});
  assert.equal((await s.api('GET', '/api/e2ee/keys/me', { token: before.token })).body.enrollmentPending, false);
  assert.equal((await reg('typo', { enrollmentPending: 'yes' })).r.status, 400);
  // A recovery key set up on its own doesn't clear it; the identity does.
  const p = await person(c, s, 'clears');
  assert.equal((await s.api('GET', '/api/e2ee/keys/me', { token: p.token })).body.enrollmentPending, false);
  s.sql('UPDATE user_encryption_keys SET enrollment_pending = 1 WHERE user_id = ?', p.id);
  await renew(c, s, p);
  assert.equal((await s.api('GET', '/api/e2ee/keys/me', { token: p.token })).body.enrollmentPending, true);
  // Storing the identity (with its recovery key) is what clears it.
  const q = await person(c, s, 'enrolls', { beforeIdentity: (id) => s.sql('UPDATE user_encryption_keys SET enrollment_pending = 1 WHERE user_id = ?', id) });
  assert.equal((await s.api('GET', '/api/e2ee/keys/me', { token: q.token })).body.enrollmentPending, false);
  // Starting over after a reset keeps the identity: nothing is owed then.
  assert.equal((await s.api('POST', '/api/e2ee/keys/reset', { token: q.token })).status, 200);
  const again = await c.setupUserE2EE(PASSWORD);
  assert.equal((await s.api('POST', '/api/e2ee/keys/register', { token: q.token, body: { publicKey: again.publicKey, encryptedPrivateKey: again.encryptedPrivateKey, salt: again.salt, enrollmentPending: true } })).status, 200);
  assert.equal((await s.api('GET', '/api/e2ee/keys/me', { token: q.token })).body.enrollmentPending, false);
});
