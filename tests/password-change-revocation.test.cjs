'use strict';

// CORTEX-SEC-015: a person's own password change and an emailed reset end the
// logins they should, always, or change nothing and say so.
//
// Policy (docs: ~/cortex-private/auth-batch-2026-12/REQUIREMENTS.md, part 1):
// - own change: this login stays; every other login, pending refresh swap,
//   socket, reset link and half-finished MFA sign-in ends; "must change" clears.
// - emailed reset: every login ends; the link is used up; the rest as above.
// - either way, one transaction: a failure anywhere is 503 and nothing changed.
// - an own change re-checks, inside the transaction, that the password proved,
//   the asking login and the account all still stand.
//
// Run against an older server with SEC015_SERVER_DIR=<dir> for the
// counterfactual of the whole correction; the in-file counterfactuals each
// remove one part of it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverSrc = process.env.SEC015_SERVER_DIR ? path.resolve(process.env.SEC015_SERVER_DIR) : path.join(root, 'server');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const bcrypt = serverRequire('bcryptjs');
const Sqlite = serverRequire('better-sqlite3');
const { authenticator } = serverRequire('otplib');
const WebSocket = serverRequire('ws');
const PASSWORD = 'Staffrules123!';
const NEW = 'Newpass123!';
const NEWER = 'Newerpass456!';
const T = { timeout: 120000, skip: process.platform === 'win32' && 'needs a POSIX environment' };

function swap(source, from, to, label) {
  const at = source.indexOf(from);
  assert.ok(at >= 0, `counterfactual "${label}" no longer matches the source; update it`);
  assert.equal(source.indexOf(from, at + 1), -1, `counterfactual "${label}" matches more than once`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}

const DB_STRIP = {
  // The re-checks inside the own change's transaction.
  'recheck': (s) => swap(s, "      if (!row || row.password_hash !== provenHash) return { refused: 'PASSWORD_CHANGED' };\n      if ((row.account_status || 'active') !== 'active') return { refused: 'ACCOUNT_INACTIVE' };\n      if (sessionId) {",
    "      if (false) {", 'recheck').replace("      if (familyId && !this.loginHasLiveCredentials(userId, familyId)) return { refused: 'SESSION_ENDED' };\n", '')
    .replace("WHERE id = ? AND password_hash = ?')\n        .run(newHash, userId, provenHash);", "WHERE id = ?')\n        .run(newHash, userId);"),
};

// Into the copy only: named database methods throw while a file of that name
// exists, and password hashing waits while its file exists. And the origin
// an emailed link would carry, for three requests.
const APPENDED = `
;(() => {
  const dir = process.env.TEST_FAULT_DIR;
  for (const name of ['revokeAllRefreshTokensForUser', 'revokeAllUserSessions']) {
    const original = db[name].bind(db);
    db[name] = (...args) => { if (fs.existsSync(path.join(dir, name))) throw new Error('injected fault: ' + name); return original(...args); };
  }
  for (const name of ['hash']) {
    const original = bcrypt[name];
    bcrypt[name] = async (...args) => {
      const out = await original(...args);
      const f = path.join(dir, name);
      // The file may name the one password whose hashing waits.
      if (fs.existsSync(f) && (!fs.readFileSync(f, 'utf8') || fs.readFileSync(f, 'utf8') === args[0])) {
        fs.writeFileSync(path.join(dir, name + '-waiting-' + Math.random().toString(36).slice(2)), '');
        while (fs.existsSync(path.join(dir, name))) await new Promise(r => setTimeout(r, 10));
      }
      return out;
    };
  }
})();
// Mail is written to a file (D1 tests); with a 'mailfail' file present, sending throws.
// With TEST_REAL_MAILER the real sendEmail runs over a synthetic transport,
// whose failure quotes the recipient the way real transports do.
;(() => {
  const dir = process.env.TEST_FAULT_DIR;
  const mail = getEmailService();
  mail.configured = true;
  if (process.env.TEST_REAL_MAILER) {
    mail.transporter = {
      sendMail: async ({ to, subject, html, text }) => {
        if (fs.existsSync(path.join(dir, 'mailfail'))) { const e = new Error('550 mailbox unavailable: <' + to + '>'); e.responseCode = 550; throw e; }
        fs.appendFileSync(path.join(dir, 'outbox'), JSON.stringify({ to, subject, html, text }) + '\\n');
        return { messageId: '<synthetic@example.test>' };
      },
    };
    return;
  }
  mail.transporter = mail.transporter || {}; // never used: sendEmail is replaced
  mail.sendEmail = async ({ to, subject, html, text }) => {
    if (fs.existsSync(path.join(dir, 'mailfail'))) throw new Error('injected mail failure');
    fs.appendFileSync(path.join(dir, 'outbox'), JSON.stringify({ to, subject, html, text }) + '\\n');
    return { success: true };
  };
})();
try {
  const probe = (origin) => emailLinkOrigin({ headers: origin ? { origin } : {} });
  console.log('LINK_ORIGINS=' + JSON.stringify({ foreign: probe('https://evil.example'), missing: probe(null), allowed: probe('http://second.example') }));
} catch { console.log('LINK_ORIGINS=null'); }
server.on('listening', () => console.log('PW_PORT=' + server.address().port));
`;

const PEOPLE = { admin: 'admin', user: 'user', user2: 'user' };

// Strips from the copy of server.js, for counterfactuals.
const SERVER_STRIP = {
  // A2: the notice sent without its operation label takes the older log lines.
  'notice-label': { file: 'email-service.js', fn: (s) => swap(s, ", logAs: 'password-changed notice' }", ' }', 'notice-label') },
  // A1: the reset route falls back as other email links do (to localhost).
  'reset-origin': { file: 'server.js', fn: (s) => swap(s, 'const linkOrigin = trustedLinkOrigin(req);', 'const linkOrigin = emailLinkOrigin(req);', 'reset-origin') },
};

async function startServer(t, strip = [], { env = {} } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pw-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(serverSrc)) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(serverSrc, n), path.join(dir, n));
  fs.cpSync(path.join(serverSrc, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const faults = path.join(temp, 'faults');
  fs.mkdirSync(faults);
  let dbSrc = fs.readFileSync(path.join(dir, 'database-sqlite.js'), 'utf8');
  for (const n of strip) {
    assert.ok(DB_STRIP[n] || SERVER_STRIP[n], n);
    if (DB_STRIP[n]) { dbSrc = DB_STRIP[n](dbSrc); continue; }
    const f = path.join(dir, SERVER_STRIP[n].file);
    fs.writeFileSync(f, SERVER_STRIP[n].fn(fs.readFileSync(f, 'utf8')));
  }
  fs.writeFileSync(path.join(dir, 'database-sqlite.js'), dbSrc);
  fs.appendFileSync(path.join(dir, 'server.js'), APPENDED);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import(path.join(dir, 'database-sqlite.js'));
  const seed = new DatabaseSQLite({ dbPath });
  const passwordHash = bcrypt.hashSync(PASSWORD, 4);
  for (const id of Object.keys(PEOPLE)) seed.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash, displayName: id });
  for (const [id, role] of Object.entries(PEOPLE)) seed.db.prepare('UPDATE users SET role = ?, is_admin = ? WHERE id = ?').run(role, role === 'admin' ? 1 : 0, id);
  seed.db.close();

  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
      JWT_SECRET: 'test-secret-for-passwords-000000000000', TEST_FAULT_DIR: faults, SOCKET_REVALIDATE_MS: '600000',
      RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000', RATE_LIMIT_REGISTER_MAX: '10000',
      ALLOWED_ORIGINS: 'http://first.example,http://second.example',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/PW_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const port = output.match(/PW_PORT=(\d+)/)[1];
  const linkOrigins = JSON.parse(output.match(/LINK_ORIGINS=(.*)/)?.[1] || 'null');
  const api = async (method, p, { token, body, stepUp, origin } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}), ...(origin ? { Origin: origin } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const signIn = (handle, password = PASSWORD) => api('POST', '/api/auth/login', { body: { handle, password, supportsRefresh: true } });
  const login = async (handle, password = PASSWORD) => { const r = await signIn(handle, password); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
  const sql = (q, ...a) => { const c = new Sqlite(dbPath); try { const s = c.prepare(q); return s.reader ? s.all(...a) : s.run(...a); } finally { c.close(); } };
  const fault = (n, on = true, only = '') => { const f = path.join(faults, n); if (on) fs.writeFileSync(f, only); else fs.rmSync(f, { force: true }); };
  const waiting = (n) => fs.readdirSync(faults).filter(f => f.startsWith(n + '-waiting')).length;
  const reached = async (n, count = 1) => { const u = Date.now() + 20000; while (waiting(n) < count) { assert.ok(Date.now() < u, `never reached ${n} x${count}`); await new Promise(r => setTimeout(r, 10)); } };
  const connect = async (token) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`); const state = { closed: false };
    ws.on('close', () => { state.closed = true; });
    await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
    const reply = new Promise(ok => ws.on('message', m => { const d = JSON.parse(m); if (/^auth_/.test(d.type)) ok(d.type); }));
    ws.send(JSON.stringify({ type: 'auth', token }));
    assert.equal(await reply, 'auth_success');
    t.after(() => { try { ws.close(); } catch { /* gone */ } });
    return state;
  };
  /** A reset link for someone, as the forgot-password route stores it. */
  const link = (userId, minutes = 60) => {
    const token = crypto.randomBytes(64).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    sql('DELETE FROM password_reset_tokens WHERE user_id = ?', userId);
    sql('INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
      crypto.randomUUID(), userId, hash, new Date(Date.now() + minutes * 60000).toISOString(), new Date().toISOString());
    return token;
  };
  const withMfa = (id) => {
    const secret = authenticator.generateSecret();
    sql('DELETE FROM user_mfa WHERE user_id = ?', id);
    sql(`INSERT INTO user_mfa (user_id, totp_secret, totp_enabled, email_mfa_enabled, recovery_codes, created_at, updated_at) VALUES (?, ?, 1, 0, '[]', ?, ?)`, id, secret, new Date().toISOString(), new Date().toISOString());
    return secret;
  };
  /** Everything a failed change must leave as it was. */
  const snapshot = (id) => JSON.stringify([
    sql('SELECT password_hash, require_password_change, account_status FROM users WHERE id = ?', id),
    sql('SELECT id, revoked FROM user_sessions WHERE user_id = ? ORDER BY id', id),
    sql('SELECT id, revoked_at FROM refresh_tokens WHERE user_id = ? ORDER BY id', id),
    sql('SELECT token_hash, used_at FROM password_reset_tokens WHERE user_id = ? ORDER BY id', id),
    sql('SELECT id FROM mfa_challenges WHERE user_id = ? ORDER BY id', id),
  ]);
  const outbox = () => { const f = path.join(faults, 'outbox'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []; };
  const notices = async (to) => { await new Promise(r => setTimeout(r, 300)); return outbox().filter(m => m.subject === 'Your password was changed' && (!to || m.to === to)); };
  const log = () => output;
  return { api, signIn, login, sql, fault, reached, connect, link, withMfa, snapshot, linkOrigins, outbox, notices, log };
}

const change = (s, d, currentPassword = PASSWORD, newPassword = NEW) => s.api('POST', '/api/profile/password', { token: d.token, body: { currentPassword, newPassword } });
const resetWith = (s, token, newPassword = NEW) => s.api('POST', '/api/auth/reset-password', { body: { token, newPassword, confirmPassword: newPassword } });
const refresh = (s, refreshToken) => s.api('POST', '/api/auth/token/refresh', { body: { refreshToken } });
const settle = () => new Promise(ok => setTimeout(ok, 400));

/** Another device with everything a login can hold mid-flight. */
async function otherDevice(s, id) {
  const d = await s.login(id);
  // A refresh swap answered but not yet used: the new token is pending.
  const swapped = await refresh(s, d.refreshToken);
  assert.equal(swapped.status, 200, JSON.stringify(swapped.body));
  return { ...d, pendingRefresh: swapped.body.refreshToken, pendingToken: swapped.body.token };
}

async function assertEnded(s, d) {
  assert.equal((await s.api('GET', '/api/waves', { token: d.token })).status, 401, 'access token still works');
  assert.equal((await s.api('GET', '/api/waves', { token: d.pendingToken })).status, 401, 'pending access token still works');
  assert.equal((await refresh(s, d.refreshToken)).status, 401, 'refresh token still works');
  assert.equal((await refresh(s, d.pendingRefresh)).status, 401, 'pending refresh token still works');
}

test('an own change keeps this login and ends every other one, its swaps, sockets, links and MFA steps', T, async (t) => {
  const s = await startServer(t);
  const me = await s.login('user');
  const other = await otherDevice(s, 'user');
  const bystander = await s.login('user2');
  const sockMe = await s.connect(me.token); const sockOther = await s.connect(other.token); const sockBy = await s.connect(bystander.token);
  const oldLink = s.link('user');
  s.sql('UPDATE users SET require_password_change = 1 WHERE id = ?', 'user');
  const secret = s.withMfa('user');
  const half = await s.signIn('user'); // someone with the old password, at the MFA step
  assert.equal(half.body.mfaRequired, true);

  const r = await change(s, me);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await settle();

  await assertEnded(s, other);
  assert.equal(sockOther.closed, true, 'the other socket stays open');
  const late = await s.api('POST', '/api/auth/mfa/verify', { body: { challengeId: half.body.mfaChallenge, method: 'totp', code: authenticator.generate(secret), supportsRefresh: true } });
  assert.notEqual(late.status, 200, 'an MFA step begun with the old password signs in');
  assert.equal((await resetWith(s, oldLink, NEWER)).status, 400, 'a reset link from before still works');
  assert.equal(s.sql('SELECT require_password_change FROM users WHERE id = ?', 'user')[0].require_password_change, 0);

  // This device carries on, through its next refresh too.
  assert.equal(sockMe.closed, false);
  assert.equal((await s.api('GET', '/api/waves', { token: me.token })).status, 200);
  const next = await refresh(s, me.refreshToken);
  assert.equal(next.status, 200);
  assert.equal((await s.api('GET', '/api/waves', { token: next.body.token })).status, 200);
  // Others untouched; the passwords are what they should be.
  assert.equal(sockBy.closed, false);
  assert.equal((await s.api('GET', '/api/waves', { token: bystander.token })).status, 200);
  assert.equal((await refresh(s, bystander.refreshToken)).status, 200);
  assert.equal((await s.signIn('user2')).status, 200);
  s.sql('DELETE FROM user_mfa WHERE user_id = ?', 'user');
  assert.equal((await s.signIn('user')).status, 401);
  assert.equal((await s.signIn('user', NEW)).status, 200);
});

test('an emailed reset ends every login, swap, socket and MFA step, and uses the link up', T, async (t) => {
  const s = await startServer(t);
  const a = await otherDevice(s, 'user');
  const b = await s.login('user');
  const bystander = await s.login('user2');
  const sockA = await s.connect(a.token); const sockB = await s.connect(b.token); const sockBy = await s.connect(bystander.token);
  s.sql('UPDATE users SET require_password_change = 1 WHERE id = ?', 'user');
  const secret = s.withMfa('user');
  const half = await s.signIn('user');
  assert.equal(half.body.mfaRequired, true);
  const token = s.link('user');

  const r = await resetWith(s, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await settle();
  await assertEnded(s, a);
  assert.equal((await s.api('GET', '/api/waves', { token: b.token })).status, 401);
  assert.equal((await refresh(s, b.refreshToken)).status, 401);
  assert.equal(sockA.closed, true); assert.equal(sockB.closed, true);
  const late = await s.api('POST', '/api/auth/mfa/verify', { body: { challengeId: half.body.mfaChallenge, method: 'totp', code: authenticator.generate(secret), supportsRefresh: true } });
  assert.notEqual(late.status, 200, 'an MFA step begun with the old password signs in after a reset');
  assert.equal((await resetWith(s, token, NEWER)).status, 400, 'the link works twice');
  assert.equal(s.sql('SELECT require_password_change FROM users WHERE id = ?', 'user')[0].require_password_change, 0);
  assert.equal(sockBy.closed, false);
  assert.equal((await refresh(s, bystander.refreshToken)).status, 200);
  s.sql('DELETE FROM user_mfa WHERE user_id = ?', 'user');
  assert.equal((await s.signIn('user', NEW)).status, 200);
});

// Each statement of both transactions fails in turn, by a trigger or a fault
// in the revocation itself. Nothing may change, and the answer must say so.
const TRIGGERS = {
  'the new hash': "CREATE TRIGGER f BEFORE UPDATE OF password_hash ON users BEGIN SELECT RAISE(ABORT, 'injected'); END",
  'the reset links': "CREATE TRIGGER f BEFORE DELETE ON password_reset_tokens BEGIN SELECT RAISE(ABORT, 'injected'); END",
  'the MFA steps': "CREATE TRIGGER f BEFORE DELETE ON mfa_challenges BEGIN SELECT RAISE(ABORT, 'injected'); END",
  'the access sessions': "CREATE TRIGGER f BEFORE UPDATE OF revoked ON user_sessions BEGIN SELECT RAISE(ABORT, 'injected'); END",
  'the refresh tokens': "CREATE TRIGGER f BEFORE UPDATE OF revoked_at ON refresh_tokens BEGIN SELECT RAISE(ABORT, 'injected'); END",
};

async function failEverywhere(t, kind) {
  const s = await startServer(t);
  const failures = [];
  const ways = [...Object.entries(TRIGGERS).map(([n, q]) => [n, () => s.sql(q), () => s.sql('DROP TRIGGER f')]),
    ...['revokeAllRefreshTokensForUser', 'revokeAllUserSessions'].map(n => [n, () => s.fault(n), () => s.fault(n, false)])];
  for (const [label, on, off] of ways) {
    const me = await s.login('user');
    const other = await s.login('user2'); // unaffected account
    const victim = await s.login('user');
    s.withMfa('user'); const half = await s.signIn('user'); s.sql('DELETE FROM user_mfa WHERE user_id = ?', 'user');
    assert.ok(half.body.mfaRequired || half.status === 200);
    const token = s.link('user');
    const before = s.snapshot('user');
    on();
    const r = kind === 'own' ? await change(s, me) : await resetWith(s, token);
    off();
    if (r.status !== 503) failures.push(`${label}: ${r.status} ${JSON.stringify(r.body)}`);
    else {
      assert.equal(s.snapshot('user'), before, `${label}: something changed`);
      assert.match(r.body.error, /Nothing was changed/);
    }
    assert.equal(s.snapshot('user') === before || r.status !== 503, true);
    // The old password, the link and the other device all still work.
    if (r.status === 503) {
      assert.equal((await refresh(s, victim.refreshToken)).status, 200, `${label}: the other device lost its login`);
      assert.equal((await s.api('GET', `/api/auth/reset-password/${token}`)).body.valid, true, `${label}: the link is gone`);
      assert.equal((await s.signIn('user')).status, 200, `${label}: the old password is gone`);
    }
    assert.equal((await refresh(s, other.refreshToken)).status, 200);
    // Back to the start for the next one.
    s.sql('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(PASSWORD, 4), 'user');
  }
  assert.deepEqual(failures, []);
}

test('an own change that cannot end the other logins changes nothing and answers 503', T, (t) => failEverywhere(t, 'own'));
test('an emailed reset that cannot end the logins changes nothing and answers 503', T, (t) => failEverywhere(t, 'link'));

/** Hold the own change in its hash, do `meanwhile`, then let it finish. */
async function raceOwnChange(s, meanwhile) {
  const me = await s.login('user');
  s.fault('hash', true, NEW);
  const pending = change(s, me);
  await s.reached('hash');
  await meanwhile(me);
  s.fault('hash', false);
  return pending;
}

test('Force Logout, a ban or a staff reset landing during the hash: the change is refused, nothing changed', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  const cases = {
    'Force Logout': () => s.api('POST', '/api/admin/users/user/force-logout', { token: admin.token }),
    'a ban': () => s.api('POST', '/api/admin/users/user/ban', { token: admin.token, body: { reason: 'test' } }),
    // With a step-up proof: staff re-authentication requires one (ignored where it doesn't).
    'a staff reset': async () => {
      const proof = (await s.api('POST', '/api/auth/step-up', { token: admin.token, body: { password: PASSWORD } })).body?.stepUpToken;
      return s.api('POST', '/api/admin/users/user/reset-password', { token: admin.token, stepUp: proof, body: { temporaryPassword: 'Temporary456' } });
    },
  };
  for (const [label, act] of Object.entries(cases)) {
    let acted;
    const r = await raceOwnChange(s, async () => { acted = await act(); });
    assert.equal(acted.status, 200, `${label}: ${JSON.stringify(acted.body)}`);
    assert.notEqual(r.status, 200, `${label}: the password changed anyway`);
    assert.ok([401, 403, 409].includes(r.status), `${label}: ${r.status}`);
    assert.notEqual(s.sql('SELECT password_hash FROM users WHERE id = ?', 'user')[0].password_hash, null);
    assert.equal(await bcrypt.compare(NEW, s.sql('SELECT password_hash FROM users WHERE id = ?', 'user')[0].password_hash), false, `${label}: the new password was stored`);
    // Back to the start.
    s.sql("UPDATE users SET password_hash = ?, account_status = 'active', require_password_change = 0 WHERE id = ?", bcrypt.hashSync(PASSWORD, 4), 'user');
  }
});

test('counterfactual: without the re-check, a change outlives the Force Logout made during it', T, async (t) => {
  const s = await startServer(t, ['recheck']);
  const admin = await s.login('admin');
  const r = await raceOwnChange(s, async () => {
    assert.equal((await s.api('POST', '/api/admin/users/user/force-logout', { token: admin.token })).status, 200);
  });
  assert.equal(r.status, 200);
  assert.equal((await s.signIn('user', NEW)).status, 200, 'the evicted login set the next password');
});

test('two changes, or a change and a reset, at once: exactly one wins and the other changes nothing', T, async (t) => {
  const s = await startServer(t);
  // Two own changes from two devices.
  const a = await s.login('user'); const b = await s.login('user');
  s.fault('hash');
  const pa = change(s, a, PASSWORD, NEW); const pb = change(s, b, PASSWORD, NEWER);
  await s.reached('hash', 2);
  s.fault('hash', false);
  const [ra, rb] = await Promise.all([pa, pb]);
  assert.deepEqual([ra.status, rb.status].filter(x => x === 200).length, 1, `${ra.status} ${rb.status}`);
  const winner = ra.status === 200 ? NEW : NEWER;
  const loser = ra.status === 200 ? NEWER : NEW;
  assert.equal((await s.signIn('user', winner)).status, 200);
  assert.equal((await s.signIn('user', loser)).status, 401);

  // A change and a reset by link.
  s.sql('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(PASSWORD, 4), 'user');
  const c = await s.login('user');
  const token = s.link('user');
  s.fault('hash');
  const pc = change(s, c, PASSWORD, NEW); const pr = resetWith(s, token, NEWER);
  await s.reached('hash', 4);
  s.fault('hash', false);
  const [rc, rr] = await Promise.all([pc, pr]);
  assert.equal([rc.status, rr.status].filter(x => x === 200).length, 1, `${rc.status} ${rr.status}`);
});

test('one link used twice at the same moment resets once', T, async (t) => {
  const s = await startServer(t);
  const token = s.link('user');
  s.fault('hash');
  const p1 = resetWith(s, token, NEW); const p2 = resetWith(s, token, NEWER);
  await s.reached('hash', 2);
  s.fault('hash', false);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 400]);
});

test('the sign-up rules apply to a change and a reset, and a refused password keeps the link', T, async (t) => {
  const s = await startServer(t);
  const me = await s.login('user');
  const token = s.link('user');
  for (const weak of ['aaaaaaaa', 'AAAAAAAA1', 'aaaaaaaa1', 'Short1', 'A1' + 'a'.repeat(130)]) {
    assert.equal((await change(s, me, PASSWORD, weak)).status, 400, weak);
    assert.equal((await resetWith(s, token, weak)).status, 400, weak);
  }
  assert.equal((await s.api('GET', `/api/auth/reset-password/${token}`)).body.valid, true);
  assert.equal((await s.signIn('user')).status, 200);
});

test('wrong current passwords are limited per account, and being limited ends nothing', T, async (t) => {
  const s = await startServer(t);
  const me = await s.login('user');
  const second = await s.login('user');
  let limited = null;
  for (let i = 0; i < 12; i++) {
    const r = await change(s, me, 'Wrongpass999', NEW);
    if (r.status === 429) { limited = i; break; }
    assert.equal(r.status, 400);
  }
  assert.equal(limited, 10, 'ten wrong guesses, then limited');
  // From another login of the same account too: the limit is the account's.
  assert.equal((await change(s, second, 'Wrongpass999', NEW)).status, 429);
  assert.equal((await s.api('GET', '/api/waves', { token: me.token })).status, 200);
  assert.equal((await refresh(s, me.refreshToken)).status, 200);
  // Another account isn't limited, and an emailed reset still works.
  const other = await s.login('user2');
  assert.equal((await change(s, other, 'Wrongpass999', NEW)).status, 400);
  assert.equal((await resetWith(s, s.link('user'))).status, 200);
});

test('"must change" clears only with a change; the clearing route is gone', T, async (t) => {
  const s = await startServer(t);
  const me = await s.login('user');
  s.sql('UPDATE users SET require_password_change = 1 WHERE id = ?', 'user');
  assert.equal((await s.api('POST', '/api/auth/clear-password-change', { token: me.token })).status, 410);
  assert.equal(s.sql('SELECT require_password_change FROM users WHERE id = ?', 'user')[0].require_password_change, 1);
  assert.equal((await change(s, me)).status, 200);
  assert.equal(s.sql('SELECT require_password_change FROM users WHERE id = ?', 'user')[0].require_password_change, 0);
});

test('an emailed link points only at a configured site, never at the request\'s Origin', T, async (t) => {
  const s = await startServer(t);
  assert.deepEqual(s.linkOrigins, { foreign: 'http://first.example', missing: 'http://first.example', allowed: 'http://second.example' });
  const src = fs.readFileSync(path.join(serverSrc, 'server.js'), 'utf8');
  const forgot = src.slice(src.indexOf("app.post('/api/auth/forgot-password'"), src.indexOf("app.get('/api/auth/reset-password/:token'"));
  assert.match(forgot, /trustedLinkOrigin\(req\)/);
  assert.doesNotMatch(forgot, /headers\.origin/);
});

// Codex A1: with no site configured there is no usable link, so none is made or sent.
const forgot = (s, origin) => s.api('POST', '/api/auth/forgot-password', { body: { email: 'user@example.test' }, origin });
const noSite = { ALLOWED_ORIGINS: '', CLIENT_URL: '', FEDERATION_NODE_NAME: '' };

test('a reset with no configured site makes no link, sends nothing, answers as always and logs why', T, async (t) => {
  const s = await startServer(t, [], { env: noSite });
  const r = await forgot(s, 'https://evil.example');
  assert.equal(r.status, 200);
  assert.equal(r.body.success, true);
  assert.equal(s.sql('SELECT COUNT(*) AS n FROM password_reset_tokens')[0].n, 0, 'a link was made');
  assert.equal(s.outbox().length, 0, 'an email was sent');
  assert.match(s.log(), /Password reset not sent: no site configured for email links/);
  // Unchanged when a site is configured: the link points at it, not at the request.
  const c = await startServer(t, [], { env: { ALLOWED_ORIGINS: '', FEDERATION_NODE_NAME: '', CLIENT_URL: 'https://app.example/' } });
  assert.equal((await forgot(c, 'https://evil.example')).status, 200);
  const sent = c.outbox();
  assert.equal(sent.length, 1);
  assert.match(sent[0].html, /https:\/\/app\.example\/reset-password\?token=[0-9a-f]{128}/);
  assert.doesNotMatch(sent[0].html, /evil\.example|localhost/);
  assert.equal(c.sql('SELECT COUNT(*) AS n FROM password_reset_tokens')[0].n, 1);
});

test('counterfactual: falling back like other email links mails a localhost reset link', T, async (t) => {
  const s = await startServer(t, ['reset-origin'], { env: noSite });
  assert.equal((await forgot(s, 'https://evil.example')).status, 200);
  const sent = s.outbox();
  assert.equal(sent.length, 1, 'the bug did not reappear');
  assert.match(sent[0].html, /http:\/\/localhost:3000\/reset-password\?token=/);
  assert.equal(s.sql('SELECT COUNT(*) AS n FROM password_reset_tokens')[0].n, 1);
});

test('nothing secret reaches the log or the answer', T, async (t) => {
  // Read the routes: they log kinds and counts, never the password, hash or link.
  const src = fs.readFileSync(path.join(serverSrc, 'server.js'), 'utf8');
  for (const route of ["app.post('/api/profile/password'", "app.post('/api/auth/reset-password'"]) {
    const at = src.indexOf(route);
    const body = src.slice(at, src.indexOf('\n});\n', at));
    for (const line of body.split('\n').filter(l => /console\.|logActivity|res\.(status|json)/.test(l))) {
      assert.doesNotMatch(line, /[(,{:]\s*(newPassword|currentPassword|newHash|provenHash|tokenHash|token|passwordHash)\s*[,)}]/, line.trim());
    }
  }
});

// Owner decision D1 (2026-12-08): the person is told by email after a change
// that committed, and only then; a failure to send never undoes it; the email
// carries no credential and no link.
test('D1: a committed change, reset or staff reset is followed by one notice, without credentials or links', T, async (t) => {
  const s = await startServer(t);
  const me = await s.login('user');
  assert.equal((await change(s, me)).status, 200);
  const changed = await s.notices('user@example.test');
  assert.equal(changed.length, 1);
  assert.match(changed[0].text, /changed from your account settings/);
  assert.equal((await resetWith(s, s.link('user'), NEWER)).status, 200);
  const reset = await s.notices('user@example.test');
  assert.equal(reset.length, 2);
  assert.match(reset[1].text, /reset using a link/);
  const admin = await s.login('admin');
  const proof = (await s.api('POST', '/api/auth/step-up', { token: admin.token, body: { password: PASSWORD } })).body?.stepUpToken;
  assert.equal((await s.api('POST', '/api/admin/users/user2/reset-password', { token: admin.token, stepUp: proof, body: { temporaryPassword: 'Temporary456' } })).status, 200);
  const staff = await s.notices('user2@example.test');
  assert.equal(staff.length, 1);
  assert.match(staff[0].text, /An administrator reset your password/);
  // Emailed the temporary password instead: that email is the notice, no second one.
  await s.api('POST', '/api/admin/users/user2/reset-password', { token: admin.token, stepUp: proof, body: { temporaryPassword: 'Temporary789', sendEmail: true } });
  assert.equal((await s.notices('user2@example.test')).length, 1);
  for (const m of [...changed, ...reset, ...staff]) {
    const all = m.html + '\n' + m.text;
    for (const secret of [PASSWORD, NEW, NEWER, 'Temporary456']) assert.equal(all.includes(secret), false, 'a password in the notice');
    assert.doesNotMatch(all, /https?:\/\/|href=|token=|\$2[aby]\$/, 'a link, token or hash in the notice');
  }
});

test('D1: no notice for a change that failed or was refused; a failure to send leaves the change in place', T, async (t) => {
  const s = await startServer(t);
  const me = await s.login('user');
  s.fault('revokeAllRefreshTokensForUser');
  assert.equal((await change(s, me)).status, 503);
  s.fault('revokeAllRefreshTokensForUser', false);
  assert.equal((await change(s, me, 'Wrongpass999', NEW)).status, 400);
  assert.equal((await resetWith(s, 'f'.repeat(128), NEW)).status, 400);
  assert.equal((await s.notices()).length, 0, 'a notice for nothing');
  // The mail system fails: the change stands, and says so.
  s.fault('mailfail');
  const r = await change(s, me);
  assert.equal(r.status, 200);
  await new Promise(ok => setTimeout(ok, 300));
  s.fault('mailfail', false);
  assert.equal((await s.signIn('user', NEW)).status, 200);
  assert.equal((await s.signIn('user')).status, 401);
});

// Codex A2: through the real mail service, the notice's log lines name the
// operation and account, never the address or the transport's own words.
test('D1: the real mailer logs a notice without the address, sent or failed', T, async (t) => {
  const s = await startServer(t, [], { env: { TEST_REAL_MAILER: '1' } });
  const me = await s.login('user');
  // Signing in sends its own (older) new-device mail; read only what follows.
  await new Promise(ok => setTimeout(ok, 300));
  const from = s.log().length;
  assert.equal((await change(s, me)).status, 200);
  assert.equal((await s.notices('user@example.test')).length, 1, 'the real mailer did not send');
  s.fault('mailfail');
  assert.equal((await change(s, me, NEW, NEWER)).status, 200, 'a failure to send undid the change');
  await new Promise(ok => setTimeout(ok, 300));
  s.fault('mailfail', false);
  const log = s.log().slice(from);
  assert.match(log, /Email sent \(password-changed notice\)/);
  assert.match(log, /Failed to send email \(password-changed notice\): send_failed/);
  assert.match(log, /Password-changed notice not sent \(changed\) for user user: send_failed/);
  assert.equal(log.includes('user@example.test'), false, 'the address reached the log: ' + log.split('\n').filter(l => l.includes('user@example.test')).join(' / '));
  assert.doesNotMatch(log, /550 mailbox unavailable/, 'the transport text reached the log');
  assert.equal((await s.signIn('user', NEWER)).status, 200);
});

test('counterfactual: without the operation label the real mailer logs the address and the transport text', T, async (t) => {
  const s = await startServer(t, ['notice-label'], { env: { TEST_REAL_MAILER: '1' } });
  const me = await s.login('user');
  await new Promise(ok => setTimeout(ok, 300));
  const from = s.log().length;
  s.fault('mailfail');
  assert.equal((await change(s, me)).status, 200);
  await new Promise(ok => setTimeout(ok, 300));
  const log = s.log().slice(from);
  assert.ok(log.includes('user@example.test'), 'the bug did not reappear');
  assert.match(log, /550 mailbox unavailable/);
});
