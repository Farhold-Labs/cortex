'use strict';

// CORTEX-SEC-013: staff actions on someone's account, and who may take them.
//
// 0. Presence: resetting a password and removing MFA ask staff for their own
//    password again, with the mechanism role changes use.
// 1. The rule: staff act only on people of lower rank. Every staff route that
//    changes an account, its credentials or its role is tried by every rank on
//    every rank, on a disposable server.
// 2. A staff password reset ends every login made with the old password, in
//    one transaction with the new password, half-finished sign-ins included.
// 3. A sign-in that was comparing the old password while it was changed gets
//    nothing.
// Each counterfactual removes one fix from a copy and shows the defect again.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const bcrypt = serverRequire('bcryptjs');
const Sqlite = serverRequire('better-sqlite3');
const { authenticator } = serverRequire('otplib');
const WebSocket = serverRequire('ws');
const PASSWORD = 'Staffrules123!';
const TEMP = 'Temporary456';
const T = { timeout: 120000, skip: process.platform === 'win32' && 'needs a POSIX environment' };

function swap(source, from, to, label) {
  const at = source.indexOf(from);
  assert.ok(at >= 0, `counterfactual "${label}" no longer matches the source; update it`);
  assert.equal(source.indexOf(from, at + 1), -1, `counterfactual "${label}" matches more than once`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}

const REFUSE = `    if (!outranks(admin, targetUser)) {
      return res.status(403).json({ error: 'Cannot moderate users of equal or higher role' });
    }
`;
const STRIP = {
  // The rank rule, on this issue's two routes only. The re-check inside the
  // reset's transaction goes with it.
  'rank rule': (s) => {
    assert.equal(s.split(REFUSE).length, 3, 'counterfactual "rank rule" no longer matches the source; update it');
    return swap(s.split(REFUSE).join(''), ' || !outranks(actorNow, targetNow)', '', 'rank re-check');
  },
  'rank re-check': (s) => swap(s, ' || !outranks(actorNow, targetNow)', '', 'rank re-check'),
  'password at issuance': (s) => swap(s, '  if (provenHash !== null && !passwordStillCurrent(user.id, provenHash)) {', '  if (false) {', 'issuance'),
  // v2.185.3: reauth also looks at the session again, which a reset ends.
  'reauth session re-check': (s) => swap(s, '    refused = sessionRefusal();\n', '', 'reauth session'),
  'password at challenge': (s) => swap(s, "      if (!passwordStillCurrent(user.id, user.passwordHash)) return res.status(401).json({ error: 'Invalid credentials' });\n", '', 'challenge'),
};
Object.assign(STRIP, {
  'step-up': (s) => swap(swap(s, "reset-password', authenticateToken, requireStepUp, async", "reset-password', authenticateToken, async", 'step-up reset'),
    "disable-mfa', authenticateToken, requireStepUp, (", "disable-mfa', authenticateToken, (", 'step-up mfa'),
});
const DB_STRIP = {
  'reset ends logins': (s) => swap(s, "      return this.revokeAllLogins(userId, 'staff-password-reset');", '      return { sessions: 0, refreshTokens: 0 };', 'reset revocation'),
  'reset ends challenges': (s) => swap(s, "      this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(userId);\n      return this.revokeAllLogins", '      return this.revokeAllLogins', 'reset challenges'),
};

// Into the copy only: named database methods throw while a file of that name
// exists, and password work waits while its file exists.
const APPENDED = `
;(() => {
  const dir = process.env.TEST_FAULT_DIR;
  for (const name of ['revokeAllRefreshTokensForUser', 'disableEmailMfa']) {
    const original = db[name].bind(db);
    db[name] = (...args) => { if (fs.existsSync(path.join(dir, name))) throw new Error('injected fault: ' + name); return original(...args); };
  }
  for (const name of ['compare', 'hash']) {
    const original = bcrypt[name];
    bcrypt[name] = async (...args) => {
      const out = await original(...args);
      if (fs.existsSync(path.join(dir, name))) {
        fs.writeFileSync(path.join(dir, name + '-waiting'), '');
        while (fs.existsSync(path.join(dir, name))) await new Promise(r => setTimeout(r, 10));
      }
      return out;
    };
  }
})();
server.on('listening', () => console.log('STAFF_PORT=' + server.address().port));
`;

const PEOPLE = { admin: 'admin', admin2: 'admin', mod: 'moderator', mod2: 'moderator', user: 'user', user2: 'user', odd: 'superuser' };

async function startServer(t, strip = []) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-staff-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const faults = path.join(temp, 'faults');
  fs.mkdirSync(faults);
  let src = fs.readFileSync(path.join(dir, 'server.js'), 'utf8');
  let dbSrc = fs.readFileSync(path.join(dir, 'database-sqlite.js'), 'utf8');
  for (const n of strip) { assert.ok(STRIP[n] || DB_STRIP[n], n); if (STRIP[n]) src = STRIP[n](src); else dbSrc = DB_STRIP[n](dbSrc); }
  fs.writeFileSync(path.join(dir, 'server.js'), src + APPENDED);
  fs.writeFileSync(path.join(dir, 'database-sqlite.js'), dbSrc);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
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
      JWT_SECRET: 'test-secret-for-staff-00000000000000000', TEST_FAULT_DIR: faults, SOCKET_REVALIDATE_MS: '600000',
      RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000', RATE_LIMIT_REGISTER_MAX: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/STAFF_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const port = output.match(/STAFF_PORT=(\d+)/)[1];
  const api = async (method, p, { token, body, stepUp } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const signIn = (handle, password = PASSWORD) => api('POST', '/api/auth/login', { body: { handle, password, supportsRefresh: true } });
  // A signed-in person, with the proof of presence staff actions ask for.
  const prove = async (token) => { const r = await api('POST', '/api/auth/step-up', { token, body: { password: PASSWORD } }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.stepUpToken; };
  const login = async (handle) => { const r = await signIn(handle); assert.equal(r.status, 200, JSON.stringify(r.body)); return { ...r.body, stepUp: await prove(r.body.token) }; };
  const sql = (q, ...a) => { const c = new Sqlite(dbPath); try { const s = c.prepare(q); return s.reader ? s.all(...a) : s.run(...a); } finally { c.close(); } };
  const fault = (n, on = true) => { const f = path.join(faults, n); if (on) fs.writeFileSync(f, ''); else fs.rmSync(f, { force: true }); };
  const reached = async (n) => { const until2 = Date.now() + 15000; while (!fs.existsSync(path.join(faults, n + '-waiting'))) { assert.ok(Date.now() < until2, `never reached ${n}`); await new Promise(r => setTimeout(r, 10)); } };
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
  /** What a person's credentials and standing are, to prove nothing moved. */
  const snapshot = (id) => JSON.stringify([
    sql('SELECT password_hash, role, is_admin, account_status, require_password_change FROM users WHERE id = ?', id),
    sql('SELECT totp_secret, totp_enabled, email_mfa_enabled, recovery_codes FROM user_mfa WHERE user_id = ?', id),
    sql('SELECT public_key FROM user_encryption_keys WHERE user_id = ?', id),
    sql('SELECT id, revoked FROM user_sessions WHERE user_id = ? ORDER BY id', id),
    sql('SELECT id, revoked_at FROM refresh_tokens WHERE user_id = ? ORDER BY id', id),
  ]);
  const withMfa = (id) => {
    const secret = authenticator.generateSecret();
    sql('DELETE FROM user_mfa WHERE user_id = ?', id);
    sql(`INSERT INTO user_mfa (user_id, totp_secret, totp_enabled, email_mfa_enabled, recovery_codes, created_at, updated_at) VALUES (?, ?, 1, 1, '["x"]', ?, ?)`, id, secret, new Date().toISOString(), new Date().toISOString());
    return secret;
  };
  return { api, signIn, login, sql, fault, reached, connect, snapshot, withMfa };
}

const reset = (s, by, id, body = { temporaryPassword: TEMP }) => s.api('POST', `/api/admin/users/${id}/reset-password`, { token: by.token, stepUp: by.stepUp, body });
const noMfa = (s, by, id) => s.api('POST', `/api/admin/users/${id}/disable-mfa`, { token: by.token, stepUp: by.stepUp });

test('every staff action on an account is refused upward and sideways, and changes nothing', T, async (t) => {
  const s = await startServer(t);
  const who = {};
  for (const h of ['admin', 'mod', 'user']) who[h] = await s.login(h);
  for (const h of ['admin2', 'mod2', 'user2']) { await s.login(h); s.withMfa(h); }
  const reason = { reason: 'test' };
  const actions = {
    'reset-password': { temporaryPassword: TEMP }, 'disable-mfa': {}, 'force-logout': {}, disable: reason, ban: reason, delete: {}, 'reset-encryption': reason,
  };
  const denied = { admin: ['admin2', 'odd'], mod: ['admin2', 'mod2', 'odd'], user: ['admin2', 'mod2', 'user2', 'odd'] };
  for (const [actor, targets] of Object.entries(denied)) {
    for (const target of targets) {
      for (const [action, body] of Object.entries(actions)) {
        // An unknown role: this issue's two routes must refuse it. The others
        // compare ranks the older way and are not changed here.
        if (target === 'odd' && !['reset-password', 'disable-mfa'].includes(action)) continue;
        const before = s.snapshot(target);
        const r = await s.api('POST', `/api/admin/users/${target}/${action}`, { token: who[actor].token, stepUp: who[actor].stepUp, body });
        assert.equal(r.status, 403, `${actor} -> ${target} ${action}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.temporaryPassword, undefined);
        assert.equal(s.snapshot(target), before, `${actor} -> ${target} ${action} changed something`);
      }
    }
  }
  // Role changes: administrators only, and never without proving presence.
  const role = { body: { role: 'admin' } };
  const proof = who.mod.stepUp;
  assert.equal((await s.api('PUT', '/api/admin/users/mod/role', { token: who.mod.token, stepUp: proof, ...role })).status, 403);
  assert.equal((await s.api('PUT', '/api/admin/users/user2/role', { token: who.mod.token, stepUp: proof, ...role })).status, 403);
  assert.equal((await s.api('PUT', '/api/admin/users/user2/role', { token: who.admin.token, ...role })).status, 401);
  for (const elevated of ['moderator', 'admin']) assert.equal((await s.api('POST', '/api/admin/invites', { token: who.mod.token, body: { role: elevated } })).status, 403);
  // Nobody resets their own this way, whatever their rank.
  assert.equal((await reset(s, who.mod, 'mod')).status, 400);
  assert.equal((await noMfa(s, who.admin, 'admin')).status, 400);
});

test('staff still can do their work on people below them', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  const mod = await s.login('mod');
  for (const [by, id] of [[mod, 'user'], [admin, 'mod2'], [admin, 'user2']]) {
    s.withMfa(id);
    assert.equal((await noMfa(s, by, id)).status, 200);
    assert.deepEqual(s.sql('SELECT totp_enabled, email_mfa_enabled, recovery_codes FROM user_mfa WHERE user_id = ?', id)[0], { totp_enabled: 0, email_mfa_enabled: 0, recovery_codes: '[]' });
    const r = await reset(s, by, id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.temporaryPassword, TEMP);
    assert.equal((await s.signIn(id)).status, 401, 'the old password is over');
    const now = await s.signIn(id, TEMP);
    assert.equal(now.status, 200);
    assert.equal(now.body.requirePasswordChange, true);
  }
  // An administrator who must help another one lowers their role first: a
  // separate act, with the password, and logged.
  assert.equal((await reset(s, admin, 'admin2')).status, 403);
  const { stepUp } = admin;
  assert.equal((await s.api('PUT', '/api/admin/users/admin2/role', { token: admin.token, stepUp, body: { role: 'user' } })).status, 200);
  assert.equal((await reset(s, admin, 'admin2')).status, 200);
});

test('counterfactual: without the rank rule a moderator takes over an administrator', T, async (t) => {
  const s = await startServer(t, ['rank rule']);
  const mod = await s.login('mod');
  s.withMfa('admin');
  assert.equal((await noMfa(s, mod, 'admin')).status, 200);
  const r = await reset(s, mod, 'admin', {});
  assert.equal(r.status, 200);
  assert.equal((await s.signIn('admin', r.body.temporaryPassword)).status, 200);
});

async function sessionsAfterReset(t, strip) {
  const s = await startServer(t, strip);
  const admin = await s.login('admin');
  const a = await s.login('user'); const b = await s.login('user'); const other = await s.login('user2');
  const sockA = await s.connect(a.token); const sockOther = await s.connect(other.token);
  const r = await reset(s, admin, 'user');
  assert.equal(r.status, 200);
  await new Promise(ok => setTimeout(ok, 500));
  return { s, admin, a, b, other, sockA, sockOther, r };
}

test('a staff password reset ends every login and socket of that person, and no one else\'s', T, async (t) => {
  const { s, admin, a, b, other, sockA, sockOther, r } = await sessionsAfterReset(t, []);
  assert.equal(r.body.revoked, true);
  assert.equal(r.body.sessions, 2);
  for (const d of [a, b]) {
    assert.equal((await s.api('GET', '/api/waves', { token: d.token })).status, 401);
    assert.equal((await s.api('POST', '/api/auth/token/refresh', { body: { refreshToken: d.refreshToken } })).status, 401);
  }
  assert.equal(sockA.closed, true);
  assert.equal(sockOther.closed, false);
  for (const d of [other, admin]) assert.equal((await s.api('GET', '/api/waves', { token: d.token })).status, 200);
});

test('counterfactual: a reset without its revocation left the old logins working', T, async (t) => {
  const { s, a } = await sessionsAfterReset(t, ['reset ends logins']);
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 200);
  assert.equal((await s.api('POST', '/api/auth/token/refresh', { body: { refreshToken: a.refreshToken } })).status, 200);
});

test('a reset or MFA change that can\'t be completed changes nothing and says so', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  const u = await s.login('user');
  s.withMfa('user');
  const before = s.snapshot('user');
  s.fault('revokeAllRefreshTokensForUser');
  const r = await reset(s, admin, 'user');
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'PASSWORD_RESET_INCOMPLETE');
  assert.equal(r.body.temporaryPassword, undefined);
  s.fault('revokeAllRefreshTokensForUser', false);
  s.fault('disableEmailMfa');
  assert.equal((await noMfa(s, admin, 'user')).status, 500);
  assert.equal(s.snapshot('user'), before);
  assert.equal((await s.api('GET', '/api/waves', { token: u.token })).status, 200);
  s.fault('disableEmailMfa', false);
  assert.equal((await reset(s, admin, 'user')).status, 200, 'and works when tried again');
});

// A sign-in is comparing the old password when the reset lands.
async function signInDuringReset(t, strip, route = 'login') {
  const s = await startServer(t, strip);
  const admin = await s.login('admin');
  const old = await s.login('user');
  s.fault('compare');
  const pending = route === 'login' ? s.signIn('user')
    : s.api('POST', '/api/auth/reauth', { token: old.token, body: { password: PASSWORD, supportsRefresh: true } });
  await s.reached('compare');
  assert.equal((await reset(s, admin, 'user')).status, 200);
  s.fault('compare', false);
  return { s, r: await pending };
}

for (const route of ['login', 'reauth']) {
  test(`${route}: an old password that was being checked during a reset gets nothing`, T, async (t) => {
    const { s, r } = await signInDuringReset(t, [], route);
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(r.body.token, undefined);
    assert.equal(s.sql('SELECT COUNT(*) c FROM user_sessions WHERE user_id = ? AND revoked = 0', 'user')[0].c, 0);
    assert.equal(s.sql('SELECT COUNT(*) c FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL', 'user')[0].c, 0);
  });
  test(`counterfactual, ${route}: without the check at issue, the old password signs in after the reset`, T, async (t) => {
    const { s, r } = await signInDuringReset(t, route === 'reauth' ? ['password at issuance', 'reauth session re-check'] : ['password at issuance'], route);
    assert.equal(r.status, 200);
    assert.equal((await s.api('GET', '/api/waves', { token: r.body.token })).status, 200);
  });
}

// Someone with MFA has given the old password and still owes the code.
async function challengeAcrossReset(t, strip, { during }) {
  const s = await startServer(t, strip);
  const admin = await s.login('admin');
  const secret = s.withMfa('user');
  let first;
  if (during) {
    s.fault('compare'); const pending = s.signIn('user'); await s.reached('compare');
    assert.equal((await reset(s, admin, 'user')).status, 200);
    s.fault('compare', false); first = await pending;
  } else {
    first = await s.signIn('user');
    assert.equal(first.body.mfaRequired, true);
    assert.equal((await reset(s, admin, 'user')).status, 200);
  }
  if (first.status !== 200) return first;
  return s.api('POST', '/api/auth/mfa/verify', { body: { challengeId: first.body.mfaChallenge, method: 'totp', code: authenticator.generate(secret), supportsRefresh: true } });
}

test('a sign-in that still owed its MFA code does not survive the reset', T, async (t) => {
  assert.equal((await challengeAcrossReset(t, [], { during: false })).status, 400);
  assert.equal((await challengeAcrossReset(t, [], { during: true })).status, 401);
});

test('counterfactual: it did, either way', T, async (t) => {
  assert.equal((await challengeAcrossReset(t, ['reset ends challenges'], { during: false })).status, 200);
  assert.equal((await challengeAcrossReset(t, ['password at challenge'], { during: true })).status, 200);
});

// The ranks change while the new password is being hashed.
async function promotedDuringReset(t, strip) {
  const s = await startServer(t, strip);
  const mod = await s.login('mod');
  s.fault('hash');
  const pending = reset(s, mod, 'user');
  await s.reached('hash');
  s.sql("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'user'");
  s.fault('hash', false);
  return { s, r: await pending };
}

test('the rank is judged again when the reset is written', T, async (t) => {
  const { s, r } = await promotedDuringReset(t, []);
  assert.equal(r.status, 403);
  assert.equal((await s.signIn('user')).status, 200, 'the password is unchanged');
});

test('counterfactual: judged once, it resets someone who has since been promoted', T, async (t) => {
  const { r } = await promotedDuringReset(t, ['rank re-check']);
  assert.equal(r.status, 200);
});

// ---------------------------------------------------------------------------
// Proof of presence

const jwt = serverRequire('jsonwebtoken');
const SECRET = 'test-secret-for-staff-00000000000000000';

test('a staff session alone can\'t reset a password or remove MFA: the password is asked again', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  const mod = await s.login('mod');
  s.withMfa('user');
  const before = s.snapshot('user');
  const bad = {
    'no proof': undefined,
    'another staff member\'s proof': mod.stepUp,
    'the access token as proof': admin.token,
    'an expired proof': jwt.sign({ userId: 'admin', purpose: 'step-up' }, SECRET, { expiresIn: -10 }),
    'a proof for something else': jwt.sign({ userId: 'admin', purpose: 'attachment' }, SECRET),
    'a proof signed by someone else': jwt.sign({ userId: 'admin', purpose: 'step-up' }, 'not-the-secret'),
  };
  for (const [label, stepUp] of Object.entries(bad)) {
    for (const action of ['reset-password', 'disable-mfa']) {
      const r = await s.api('POST', `/api/admin/users/user/${action}`, { token: admin.token, stepUp, body: {} });
      assert.equal(r.status, 401, `${label}: ${action}`);
      assert.equal(r.body.code, 'STEP_UP_REQUIRED', 'the code the app answers by asking for the password');
      assert.equal(r.body.temporaryPassword, undefined);
    }
  }
  assert.equal(s.snapshot('user'), before);
  // A proof doesn't stand in for a session, or for rank.
  assert.equal((await s.api('POST', '/api/admin/users/user/reset-password', { stepUp: admin.stepUp, body: {} })).status, 401);
  assert.equal((await reset(s, mod, 'admin2')).status, 403);
  assert.equal((await reset(s, mod, 'user')).status, 200);
});

test('staff who use MFA themselves can do it: signed in with their code, then their password', T, async (t) => {
  const s = await startServer(t);
  const secret = s.withMfa('admin');
  const first = await s.signIn('admin');
  assert.equal(first.body.mfaRequired, true);
  const me = (await s.api('POST', '/api/auth/mfa/verify', { body: { challengeId: first.body.mfaChallenge, method: 'totp', code: authenticator.generate(secret), supportsRefresh: true } })).body;
  assert.equal((await reset(s, me, 'user')).status, 401);
  const proof = (await s.api('POST', '/api/auth/step-up', { token: me.token, body: { password: PASSWORD } })).body.stepUpToken;
  assert.equal((await reset(s, { token: me.token, stepUp: proof }, 'user')).status, 200);
  // Proved once, it holds for the instance's step-up time, as for role changes.
  assert.equal((await noMfa(s, { token: me.token, stepUp: proof }, 'user2')).status, 200);
});

test('counterfactual: without step-up an open staff session was enough', T, async (t) => {
  const s = await startServer(t, ['step-up']);
  const admin = await s.login('admin');
  assert.equal((await reset(s, { token: admin.token }, 'user')).status, 200);
  assert.equal((await noMfa(s, { token: admin.token }, 'user2')).status, 200);
});
