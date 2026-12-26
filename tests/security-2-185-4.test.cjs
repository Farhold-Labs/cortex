'use strict';

// v2.185.4: findings NEON-007 and NEON-010 of the independent audit of
// 2026-12-24, and new recovery codes for people who use emailed codes. Each
// group runs against a real server, then against a copy with that fix taken
// out, where the same check must come out the other way.
//
//   007  the second step of signing in: a challenge made by signing in, a
//        method that is on, five tries, and the account lock
//   010  powers in a wave are for people who can read it; who may see it is
//        its owner's choice
//   new recovery codes with an emailed code

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const Sqlite = serverRequire('better-sqlite3');
const { authenticator } = serverRequire('otplib');
const PASSWORD = 'Audit-Fixes-2!';
const T = { timeout: 60000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();

/** Replace exactly one occurrence, or say the counterfactual is out of date. */
const swap = (find, put) => (src) => {
  assert.equal(src.split(find).length, 2, `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replace(find, () => put);
};

async function startServer(t, { patch = [], seed } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21854-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const outbox = path.join(temp, 'outbox');
  const file = path.join(dir, 'server.js');
  // The request limit per address would answer before the account's own does.
  const limiter = swap("  max: 10, // 10 attempts per window\n  message: { error: 'Too many MFA attempts", "  max: 1000,\n  message: { error: 'Too many MFA attempts");
  fs.writeFileSync(file, [limiter, ...patch].reduce((s, f) => f(s), fs.readFileSync(file, 'utf8')) + `
;(() => {
  const mail = getEmailService();
  mail.configured = true;
  mail.sendMFACode = async (to, code) => { fs.appendFileSync(${JSON.stringify(outbox)}, to + ' ' + code + '\\n'); return { success: true }; };
})();
server.on('listening', () => console.log('T21854_PORT=' + server.address().port));
`);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath });
  const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const id of ['ann', 'bob', 'cat', 'dan', 'staff', 'chief']) db.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
  db.db.prepare("UPDATE users SET role = 'user', is_admin = 0").run();
  db.db.prepare("UPDATE users SET role = 'moderator' WHERE id = 'staff'").run();
  db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'chief'").run();
  db.updateInstanceConfig({ features: { communities: true } });
  const seeded = seed?.(db);
  db.db.close();

  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
      JWT_SECRET: 'isolated-2-185-4-signing-key-000000000000', FEDERATION_ENABLED: 'false', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000',
      WAVE_PARTICIPATION_KEY: 'a'.repeat(64),
    },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/T21854_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const base = `http://127.0.0.1:${output.match(/T21854_PORT=(\d+)/)[1]}`;
  const api = async (method, p, { token, body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const sql = (q, ...args) => { const d = new Sqlite(dbPath); try { return d.prepare(q)[/^\s*select/i.test(q) ? 'all' : 'run'](...args); } finally { d.close(); } };
  const start = async (h) => (await api('POST', '/api/auth/login', { body: { handle: h, password: PASSWORD } })).body;
  return {
    api, sql, seeded, output: () => output, start,
    login: async (h) => (await start(h)).token,
    sent: () => (fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8').trim().split('\n').map(l => l.split(' ')[1]) : []),
  };
}

// ------------------------------------------------------- 007 second factor

const SECRET = authenticator.generateSecret();
const mfaRow = (s, id, cols) => {
  const all = { user_id: id, created_at: now(), updated_at: now(), ...cols };
  s.sql(`INSERT INTO user_mfa (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map(() => '?').join(', ')})`, ...Object.values(all));
};
const verify = (s, challengeId, method, code) => s.api('POST', '/api/auth/mfa/verify', { body: { challengeId, method, code } });
const sendCode = (s, challengeId) => s.api('POST', '/api/auth/mfa/send-email-code', { body: { challengeId } });
const otherThan = (code) => (code === '123456' ? '654321' : '123456');
const challenge = (s, userId, type, code) => {
  const id = `ch-${crypto.randomUUID()}`;
  s.sql('INSERT INTO mfa_challenges (id, user_id, challenge_type, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', id, userId, type, code ? sha(code) : null, new Date(Date.now() + 300e3).toISOString(), now());
  return id;
};
/** ann: authenticator and recovery codes. bob: emailed codes, and an authenticator never finished. cat: both. */
const factors = (s) => {
  mfaRow(s, 'ann', { totp_secret: SECRET, totp_enabled: 1, recovery_codes: JSON.stringify([sha('AAAA1111')]) });
  mfaRow(s, 'bob', { totp_secret: SECRET, totp_enabled: 0, email_mfa_enabled: 1 });
  mfaRow(s, 'cat', { totp_secret: SECRET, totp_enabled: 1, email_mfa_enabled: 1, recovery_codes: JSON.stringify([sha('CCCC1111')]) });
};

test('[007] each method that is on still signs in, and someone may change their mind', T, async (t) => {
  const s = await startServer(t); factors(s);
  const first = await s.start('ann');
  assert.deepEqual(first.mfaMethods, ['totp', 'recovery']);
  assert.ok((await verify(s, first.mfaChallenge, 'totp', authenticator.generate(SECRET))).body.token);

  const bob = await s.start('bob');
  const asked = await sendCode(s, bob.mfaChallenge);
  assert.equal(asked.status, 200, asked.text);
  assert.ok((await verify(s, asked.body.challengeId, 'email', s.sent().at(-1))).body.token);

  // Asked for an email, then used the authenticator, or a recovery code.
  for (const [method, code] of [['totp', () => authenticator.generate(SECRET)], ['recovery', () => 'CCCC1111']]) {
    const c = await sendCode(s, (await s.start('cat')).mfaChallenge);
    const r = await verify(s, c.body.challengeId, method, code());
    assert.ok(r.body.token, `${method}: ${r.text}`);
  }
});

test('[007] a method that is off, or a challenge made for something else, signs nobody in', T, async (t) => {
  const s = await startServer(t); factors(s);
  const ann = (await s.start('ann')).mfaChallenge;
  const sent = await sendCode(s, ann);
  assert.equal(sent.status, 400);
  assert.equal(sent.body.code, 'METHOD_OFF');
  assert.deepEqual(s.sent(), [], 'nothing is emailed for an account that uses an authenticator');
  assert.equal((await verify(s, challenge(s, 'ann', 'email', '424242'), 'email', '424242')).body.code, 'METHOD_OFF');
  // An authenticator whose setup was never finished.
  const unfinished = await verify(s, (await s.start('bob')).mfaChallenge, 'totp', authenticator.generate(SECRET));
  assert.equal(unfinished.body.code, 'METHOD_OFF');
  assert.equal(unfinished.body.token, undefined);
  // Codes and challenges made for a setting.
  for (const type of ['email_enable', 'email_disable', 'recovery_regenerate']) {
    const id = challenge(s, 'bob', type, '424242');
    assert.equal((await verify(s, id, 'email', '424242')).status, 400, type);
    assert.equal((await sendCode(s, id)).status, 400, type);
  }
  // A sign-in no code was sent for; and codes that aren't text.
  assert.equal((await verify(s, (await s.start('bob')).mfaChallenge, 'email', '424242')).status, 400);
  for (const code of [123456, ['123456'], { a: 1 }]) assert.equal((await verify(s, ann, 'totp', code)).status, 400);
  assert.deepEqual(s.sent(), []);
});

test('[007] five wrong codes end the sign-in and lock the account, whatever is started again', T, async (t) => {
  const s = await startServer(t); factors(s);
  const wrong = otherThan(authenticator.generate(SECRET));
  const id = (await s.start('ann')).mfaChallenge;
  for (let i = 0; i < 4; i++) { const r = await verify(s, id, 'totp', wrong); assert.equal(r.status, 400); assert.equal(r.body.code, undefined); }
  assert.equal((await verify(s, id, 'totp', wrong)).body.code, 'CODE_SPENT');
  assert.equal((await s.api('POST', '/api/auth/login', { body: { handle: 'ann', password: PASSWORD } })).status, 429);
  assert.equal((await verify(s, challenge(s, 'ann', 'login'), 'totp', authenticator.generate(SECRET))).status, 429, 'locked, right code or not');

  // The password and a new code in between don't start the count again.
  let last;
  for (let i = 0; i < 5; i++) {
    const c = await sendCode(s, (await s.start('bob')).mfaChallenge);
    last = await verify(s, c.body.challengeId, 'email', otherThan(s.sent().at(-1)));
  }
  assert.equal(last.status, 400);
  assert.equal((await s.api('POST', '/api/auth/login', { body: { handle: 'bob', password: PASSWORD } })).status, 429);
  // Signing in clears it.
  const cat = (await s.start('cat')).mfaChallenge;
  for (let i = 0; i < 4; i++) await verify(s, cat, 'totp', wrong);
  assert.ok((await verify(s, cat, 'totp', authenticator.generate(SECRET))).body.token);
  assert.equal(s.sql("SELECT * FROM account_lockouts WHERE handle = 'cat'").length, 0);
});

test('[007] a code sent again carries the tries already used', T, async (t) => {
  const s = await startServer(t); factors(s);
  const first = await sendCode(s, (await s.start('bob')).mfaChallenge);
  for (let i = 0; i < 3; i++) await verify(s, first.body.challengeId, 'email', otherThan(s.sent().at(-1)));
  s.sql('DELETE FROM account_lockouts');
  const again = await sendCode(s, first.body.challengeId);
  assert.equal((await verify(s, again.body.challengeId, 'email', otherThan(s.sent().at(-1)))).body.code, undefined);
  assert.equal((await verify(s, again.body.challengeId, 'email', otherThan(s.sent().at(-1)))).body.code, 'CODE_SPENT');
  assert.equal((await verify(s, again.body.challengeId, 'email', s.sent().at(-1))).status, 400, 'the right code is too late');
});

const METHOD_ON = `    if ((method === 'totp' && !settings?.totpEnabled) || (method === 'email' && !settings?.emailMfaEnabled)) {`;
test('[007] counterfactual: without the checks, each of those signs in', T, async (t) => {
  const s = await startServer(t, { patch: [
    swap(METHOD_ON, '    if (false) {'),
    swap("    if (!challenge || !SIGN_IN_CHALLENGES.includes(challenge.challengeType)) {\n      return res.status(400).json({ error: 'Invalid or expired challenge' });", "    if (!challenge) {\n      return res.status(400).json({ error: 'Invalid or expired challenge' });"),
    swap("verified = challenge.challengeType === 'email' && !!challenge.codeHash && ", 'verified = '),
    swap('    if (!db.getMfaSettings(user.id)?.emailMfaEnabled) {\n      return res.status(400).json({ error: \'Emailed codes', '    if (false) {\n      return res.status(400).json({ error: \'Emailed codes'),
  ] }); factors(s);
  assert.ok((await verify(s, (await s.start('bob')).mfaChallenge, 'totp', authenticator.generate(SECRET))).body.token);
  assert.ok((await verify(s, challenge(s, 'bob', 'email_enable', '424242'), 'email', '424242')).body.token);
  assert.equal((await sendCode(s, (await s.start('ann')).mfaChallenge)).status, 200);
  assert.equal(s.sent().length, 1);
});

test('[007] counterfactual: without the count, wrong codes never run out', T, async (t) => {
  const s = await startServer(t, { patch: [
    swap("      const locked = recordFailedAttempt(user.handle)?.locked;\n      if (db.logActivity) db.logActivity(user.id, 'login_failed', 'user', user.id, { ...getRequestMeta(req), reason: 'invalid_mfa_code' });\n      return refuseMfaCode(res, challenge, locked ? 'You can sign in again in 15 minutes.' : 'Please sign in again.');", "      return res.status(400).json({ error: 'Invalid code' });"),
  ] }); factors(s);
  const id = (await s.start('ann')).mfaChallenge;
  for (let i = 0; i < 12; i++) assert.equal((await verify(s, id, 'totp', otherThan(authenticator.generate(SECRET)))).status, 400);
  assert.ok((await verify(s, id, 'totp', authenticator.generate(SECRET))).body.token);
});

// --------------------------------------------------- recovery codes by email

const askForCode = (s, token, password = PASSWORD) => s.api('POST', '/api/auth/mfa/recovery/email-code', { token, body: { password } });
const regenerate = (s, token, body) => s.api('POST', '/api/auth/mfa/recovery/regenerate', { token, body: { password: PASSWORD, ...body } });

test('[recovery] someone with emailed codes alone replaces their recovery codes', T, async (t) => {
  const s = await startServer(t);
  const token = await s.login('bob');
  mfaRow(s, 'bob', { email_mfa_enabled: 1, recovery_codes: JSON.stringify([sha('BBBB1111')]) });
  const asked = await askForCode(s, token);
  assert.equal(asked.status, 200, asked.text);
  assert.equal((await regenerate(s, token, { mfaMethod: 'email', challengeId: asked.body.challengeId, mfaCode: otherThan(s.sent().at(-1)) })).status, 400);
  const made = await regenerate(s, token, { mfaMethod: 'email', challengeId: asked.body.challengeId, mfaCode: s.sent().at(-1) });
  assert.equal(made.status, 200, made.text);
  assert.ok(made.body.recoveryCodes.length > 1);
  // One use, and the old ones work until the new are confirmed.
  assert.equal((await regenerate(s, token, { mfaMethod: 'email', challengeId: asked.body.challengeId, mfaCode: s.sent().at(-1) })).body.code, 'CODE_SPENT');
  assert.equal(made.body.pendingConfirm, true);
  assert.deepEqual(JSON.parse(s.sql("SELECT recovery_codes c FROM user_mfa WHERE user_id = 'bob'")[0].c), [sha('BBBB1111')]);
  assert.equal((await s.api('POST', '/api/auth/mfa/recovery/confirm', { token, body: { revision: made.body.revision } })).body.confirmed, true);
  assert.ok((await verify(s, (await s.start('bob')).mfaChallenge, 'recovery', made.body.recoveryCodes[0])).body.token);
});

test('[recovery] it takes the password, the right account and a code made for this', T, async (t) => {
  const s = await startServer(t);
  const [ann, bob, cat] = [await s.login('ann'), await s.login('bob'), await s.login('cat')];
  factors(s);
  s.sql("UPDATE user_mfa SET totp_secret = NULL WHERE user_id = 'bob'");
  assert.equal((await askForCode(s, bob, 'not-the-password')).status, 403);
  assert.equal((await askForCode(s, ann)).body.code, 'METHOD_OFF');
  assert.deepEqual(s.sent(), []);
  const his = await askForCode(s, bob);
  const code = s.sent().at(-1);
  assert.equal((await regenerate(s, cat, { mfaMethod: 'email', challengeId: his.body.challengeId, mfaCode: code })).body.code, 'CODE_SPENT', 'another person\'s');
  assert.equal((await regenerate(s, bob, { mfaMethod: 'email', challengeId: challenge(s, 'bob', 'email_disable', '424242'), mfaCode: '424242' })).body.code, 'CODE_SPENT', 'made for something else');
  assert.equal((await regenerate(s, bob, { mfaMethod: 'totp', mfaCode: authenticator.generate(SECRET) })).status, 400, 'a method that is off');
  assert.equal((await regenerate(s, bob, {})).status, 400);
  // Five tries, then a new one is needed.
  for (let i = 0; i < 4; i++) assert.equal((await regenerate(s, bob, { mfaMethod: 'email', challengeId: his.body.challengeId, mfaCode: otherThan(code) })).body.code, undefined);
  assert.equal((await regenerate(s, bob, { mfaMethod: 'email', challengeId: his.body.challengeId, mfaCode: otherThan(code) })).body.code, 'CODE_SPENT');
  assert.equal((await regenerate(s, bob, { mfaMethod: 'email', challengeId: his.body.challengeId, mfaCode: code })).body.code, 'CODE_SPENT');
  // Wrong passwords count towards the lock.
  let r, tries = 0;
  do { r = await askForCode(s, cat, 'not-the-password'); tries++; } while (r.status === 403 && tries < 10);
  assert.equal(r.status, 429);
  assert.ok(tries <= 6);
});

test('[recovery] an empty list is no recovery codes', async () => {
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath: ':memory:' });
  db.createUser({ id: 'u', handle: 'u', passwordHash: 'x', displayName: 'u' });
  db.db.prepare("INSERT INTO user_mfa (user_id, email_mfa_enabled, recovery_codes, created_at) VALUES ('u', 1, '[]', ?)").run(now());
  assert.deepEqual(db.getEnabledMfaMethods('u'), ['email']);
  db.db.prepare('UPDATE user_mfa SET recovery_codes = ?').run(JSON.stringify([sha('x')]));
  assert.deepEqual(db.getEnabledMfaMethods('u'), ['email', 'recovery']);
  db.db.close();
});

// ------------------------------------------------ 010 powers without access

const seedWaves = (db) => {
  const wave = db.createWave({ title: 'Planning', createdBy: 'ann', participants: ['bob', 'cat', 'dan'], privacy: 'private' });
  const crew = db.createGroup({ name: 'Crew of bob', createdBy: 'bob' });
  const ping = (author) => db.createPing({ waveId: wave.id, authorId: author, content: `by ${author}`, privacy: 'private' }).id;
  return { wave: wave.id, crew: crew.id, pings: { bob: ping('bob'), cat: ping('cat') } };
};
const appoint = (s, token, user, role) => s.api('PUT', `/api/waves/${s.seeded.wave}/roles/${user}`, { token, body: { role } });
const settings = (s, token, body) => s.api('PUT', `/api/waves/${s.seeded.wave}`, { token, body });
const remove = (s, token, user) => s.api('DELETE', `/api/waves/${s.seeded.wave}/participants/${user}`, { token });
const privacyOf = (s) => s.sql('SELECT privacy, crew_id FROM waves WHERE id = ?', s.seeded.wave)[0];

test('[010] an appointment ends with being in the wave', T, async (t) => {
  const s = await startServer(t, { seed: seedWaves });
  const [ann, bob] = [await s.login('ann'), await s.login('bob')];
  assert.equal((await appoint(s, ann, 'bob', 'admin')).status, 200);
  assert.equal((await settings(s, bob, { title: 'Planning 2' })).status, 200, 'while in it');
  assert.equal((await remove(s, ann, 'bob')).status, 200);

  const { wave, pings, crew } = s.seeded;
  for (const [what, r] of Object.entries({
    settings: await settings(s, bob, { title: 'Mine' }),
    audience: await settings(s, bob, { privacy: 'group', groupId: crew }),
    appointing: await appoint(s, bob, 'cat', 'moderator'),
    'removing a ping': await s.api('DELETE', `/api/pings/${pings.cat}`, { token: bob }),
    'removing someone': await remove(s, bob, 'cat'),
    'editing an own ping': await s.api('PUT', `/api/pings/${pings.bob}`, { token: bob, body: { content: 'changed' } }),
  })) assert.ok([403, 404].includes(r.status), `${what}: ${r.status} ${r.text}`);
  assert.equal(privacyOf(s).privacy, 'private');
  assert.equal(s.sql('SELECT title FROM waves WHERE id = ?', wave)[0].title, 'Planning 2');
  // Taking back what you said stays yours.
  assert.equal((await s.api('DELETE', `/api/pings/${pings.bob}`, { token: bob })).status, 200);
  // Being let back in is not being appointed again.
  const staff = (await s.api('GET', `/api/waves/${wave}/roles`, { token: ann })).body.staff;
  assert.deepEqual(staff.map(m => m.userId), ['ann']);
});

test('[010] counterfactual: without the access check, someone removed still decides', T, async (t) => {
  const s = await startServer(t, { seed: seedWaves, patch: [
    swap('  if (!canAccessWaveFromCache(wave.id, userId)) return null;\n  if (wave.createdBy === userId)', '  if (wave.createdBy === userId)'),
    swap('    endWaveAppointments([waveId], userId);\n', ''),
    swap("  if (!canAccessWaveFromCache(ping.waveId, req.user.userId)) return res.status(403).json({ error: 'Not authorized' });\n", ''),
  ] });
  const [ann, bob] = [await s.login('ann'), await s.login('bob')];
  await appoint(s, ann, 'bob', 'admin');
  assert.equal((await remove(s, ann, 'bob')).status, 200);
  assert.equal((await settings(s, bob, { title: 'Mine' })).status, 200);
  assert.equal((await s.api('PUT', `/api/pings/${s.seeded.pings.bob}`, { token: bob, body: { content: 'changed' } })).status, 200);
});

test('[010] who can see a wave is its owner\'s choice', T, async (t) => {
  const s = await startServer(t, { seed: (db) => {
    const seeded = seedWaves(db);
    seeded.annsCrew = db.createGroup({ name: 'Crew of ann', createdBy: 'ann' }).id;
    return seeded;
  } });
  const [ann, bob, staff, chief] = [await s.login('ann'), await s.login('bob'), await s.login('staff'), await s.login('chief')];
  await appoint(s, ann, 'bob', 'admin');
  // An appointed admin changes the rest; the app sends the audience as it is.
  assert.equal((await settings(s, bob, { title: 'Named by bob', privacy: 'private', groupId: null })).status, 200);
  for (const body of [{ privacy: 'group', groupId: s.seeded.crew }, { privacy: 'public' }]) {
    const r = await settings(s, bob, { title: 'And more', ...body });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.body.code, 'OWNER_ONLY');
  }
  assert.deepEqual(privacyOf(s), { privacy: 'private', crew_id: null });
  assert.equal(s.sql('SELECT title FROM waves WHERE id = ?', s.seeded.wave)[0].title, 'Named by bob', 'nothing of a refused save is kept');
  // Server staff: not a wave they aren't in, and never to a crew.
  for (const token of [staff, chief]) assert.equal((await settings(s, token, { privacy: 'public' })).body.code, 'OWNER_ONLY');
  s.sql("UPDATE waves SET privacy = 'public' WHERE id = ?", s.seeded.wave);
  assert.equal((await settings(s, staff, { privacy: 'group', groupId: s.seeded.crew })).body.code, 'OWNER_ONLY');
  assert.equal((await settings(s, staff, { privacy: 'private' })).status, 200, 'staff may close one they can read');
  // The owner, to a crew of theirs, and saving again without a change.
  const theirs = { privacy: 'group', groupId: s.seeded.annsCrew };
  assert.equal((await settings(s, ann, theirs)).status, 200);
  assert.equal((await settings(s, ann, { title: 'Same people', ...theirs })).status, 200);
  assert.deepEqual(privacyOf(s), { privacy: 'group', crew_id: s.seeded.annsCrew });
});

test('[010] counterfactual: without that check an appointed admin gives the wave to their crew', T, async (t) => {
  const s = await startServer(t, { seed: seedWaves, patch: [swap('  if (audienceChanges && !mayChooseAudience) {', '  if (false) {')] });
  const [ann, bob] = [await s.login('ann'), await s.login('bob')];
  await appoint(s, ann, 'bob', 'admin');
  assert.equal((await settings(s, bob, { privacy: 'group', groupId: s.seeded.crew })).status, 200);
  assert.equal(privacyOf(s).crew_id, s.seeded.crew);
});

/** ann owns a Community; bob makes a wave in its channel, with a ping by ann. */
async function channelWave(s, tokens) {
  const ok = (r, ...codes) => { assert.ok([200, 201].concat(codes).includes(r.status), `${r.status} ${r.text}`); return r.body; };
  const community = ok(await s.api('POST', '/api/communities', { token: tokens.ann, body: { name: 'Guild' } })).community;
  for (const id of ['bob', 'cat']) ok(await s.api('POST', `/api/communities/${community.id}/members`, { token: tokens.ann, body: { userId: id, handle: id } }));
  const channel = ok(await s.api('POST', `/api/communities/${community.id}/channels`, { token: tokens.ann, body: { name: 'general' } })).channel;
  const made = ok(await s.api('POST', '/api/waves', { token: tokens.bob, body: { title: 'Notices', privacy: 'public', channelId: channel.id } }));
  const id = made.id || made.wave?.id;
  assert.equal(s.sql('SELECT channel_id FROM waves WHERE id = ?', id)[0].channel_id, channel.id);
  return { community: community.id, id };
}

for (const [how, leave] of Object.entries({
  removed: (s, tk, c) => s.api('DELETE', `/api/communities/${c}/members/bob`, { token: tk.ann }),
  banned: (s, tk, c) => s.api('POST', `/api/communities/${c}/bans`, { token: tk.ann, body: { userId: 'bob' } }),
  left: (s, tk, c) => s.api('POST', `/api/communities/${c}/leave`, { token: tk.bob }),
})) {
  test(`[010] someone who ${how === 'left' ? 'left' : `was ${how} from`} a Community has no powers in the wave they made there`, T, async (t) => {
    const s = await startServer(t);
    const tk = { ann: await s.login('ann'), bob: await s.login('bob'), cat: await s.login('cat') };
    const w = await channelWave(s, tk);
    assert.equal((await s.api('PUT', `/api/waves/${w.id}`, { token: tk.bob, body: { topic: 'while a member' } })).status, 200);
    assert.equal((await s.api('PUT', `/api/waves/${w.id}/roles/cat`, { token: tk.bob, body: { role: 'admin' } })).status, 200);
    const left = await leave(s, tk, w.community);
    assert.ok([200, 201].includes(left.status), left.text);
    for (const [what, r] of Object.entries({
      settings: await s.api('PUT', `/api/waves/${w.id}`, { token: tk.bob, body: { postPolicy: 'staff' } }),
      tokens: await s.api('GET', `/api/waves/${w.id}/tokens`, { token: tk.bob }),
      webhooks: await s.api('POST', `/api/waves/${w.id}/incoming-webhooks`, { token: tk.bob, body: { name: 'hook' } }),
      roles: await s.api('DELETE', `/api/waves/${w.id}/roles/cat`, { token: tk.bob }),
      deleting: await s.api('DELETE', `/api/waves/${w.id}`, { token: tk.bob }),
    })) assert.ok([403, 404].includes(r.status), `${what}: ${r.status} ${r.text}`);
    assert.equal(s.sql('SELECT count(*) n FROM waves WHERE id = ?', w.id)[0].n, 1);
    // The others lose nothing; and leaving ends an appointment.
    assert.equal((await s.api('PUT', `/api/waves/${w.id}`, { token: tk.cat, body: { topic: 'by its admin' } })).status, 200);
    assert.equal((await s.api('POST', `/api/communities/${w.community}/leave`, { token: tk.cat })).status, 200);
    // The list shows who is left: its maker, marked as without access.
    const staff = (await s.api('GET', `/api/waves/${w.id}/roles`, { token: tk.ann })).body.staff;
    assert.deepEqual(staff.map(m => [m.userId, m.inactive]), [['bob', true]]);
  });
}

test('[010] counterfactual: without the access check, a banned maker deletes the wave', T, async (t) => {
  const s = await startServer(t, { patch: [swap('  if (!canAccessWaveFromCache(wave.id, userId)) return null;\n  if (wave.createdBy === userId)', '  if (wave.createdBy === userId)')] });
  const tk = { ann: await s.login('ann'), bob: await s.login('bob') };
  const w = await channelWave(s, tk);
  assert.equal((await s.api('POST', `/api/communities/${w.community}/bans`, { token: tk.ann, body: { userId: 'bob' } })).status, 201);
  assert.equal((await s.api('DELETE', `/api/waves/${w.id}`, { token: tk.bob })).status, 200);
});

test('[010] leaving a crew ends an appointment in its waves', T, async (t) => {
  const s = await startServer(t, { seed: (db) => {
    const crew = db.createGroup({ name: 'Cast', createdBy: 'ann' });
    db.addGroupMember(crew.id, 'bob', 'member');
    return { crew: crew.id, wave: db.createWave({ title: 'Cast notices', createdBy: 'ann', groupId: crew.id, privacy: 'group' }).id };
  } });
  const [ann, bob] = [await s.login('ann'), await s.login('bob')];
  assert.equal((await appoint(s, ann, 'bob', 'admin')).status, 200);
  assert.equal((await settings(s, bob, { topic: 'while in the crew' })).status, 200);
  assert.equal((await s.api('DELETE', `/api/groups/${s.seeded.crew}/members/bob`, { token: bob })).status, 200);
  assert.equal((await settings(s, bob, { topic: 'after' })).status, 403);
  const staff = (await s.api('GET', `/api/waves/${s.seeded.wave}/roles`, { token: ann })).body.staff;
  assert.deepEqual(staff.map(m => m.userId), ['ann']);
});
