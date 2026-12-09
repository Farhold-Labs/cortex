'use strict';

// The app notices an ended session (2026-12, client session sync): a socket's
// word is a claim, checked once against the server; only a clear "it ended"
// signs the device out, and an outage never does. The browser run is in the
// private evidence (two Chromes: other-devices logout, Force Logout, staff
// reset, the encryption screen, a server outage).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('../client/src/utils/sessionWatch.js');
const answer = (status, code = null) => async () => ({ status, json: async () => (code ? { code } : {}) });

test('what one answer means', async () => {
  const { classifySessionCheck: c } = await load();
  assert.equal(c({ status: 200 }), 'alive');
  assert.equal(c({ status: 401, code: 'SESSION_REVOKED' }), 'revoked');
  assert.equal(c({ status: 401, code: 'SESSION_EXPIRED' }), 'revoked');
  assert.equal(c({ status: 403, code: 'ACCOUNT_BANNED' }), 'revoked');
  assert.equal(c({ status: 403, code: 'ACCOUNT_DISABLED' }), 'revoked');
  assert.equal(c({ status: 401, code: 'TOKEN_EXPIRED' }), 'stale-token');
  for (const [status, code] of [[500], [502], [503, 'SESSION_CHECK_UNAVAILABLE'], [429], [404], [403, 'FORBIDDEN'], [0]]) {
    assert.equal(c({ status, code }), 'unknown', `${status} ${code}`);
  }
  assert.equal(c(null), 'unknown');
});

test('a session ends on the device only when the server says so', async () => {
  const { checkSession } = await load();
  const base = { apiUrl: 'https://x/api', token: 't', refresh: async () => 'fresh', hasRefresh: () => true };
  assert.equal(await checkSession({ ...base, fetchImpl: answer(200) }), 'alive');
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401, 'SESSION_REVOKED') }), 'revoked');
  // Outages are never a sign-out.
  assert.equal(await checkSession({ ...base, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } }), 'unknown');
  assert.equal(await checkSession({ ...base, fetchImpl: answer(503) }), 'unknown');
  assert.equal(await checkSession({ ...base, fetchImpl: answer(502) }), 'unknown');
  // Only the access token is old: one refresh decides.
  let calls = 0;
  const seq = (...answers) => async () => answers[Math.min(calls++, answers.length - 1)]();
  assert.equal(await checkSession({ ...base, fetchImpl: seq(answer(401, 'TOKEN_EXPIRED'), answer(200)) }), 'alive');
  // The refresh token was refused: the refresh helper drops it, and that is the end.
  let held = true;
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401, 'TOKEN_EXPIRED'), refresh: async () => { held = false; return null; }, hasRefresh: () => held }), 'revoked');
  // The refresh couldn't be asked: the refresh token is kept, and nothing is concluded.
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401, 'TOKEN_EXPIRED'), refresh: async () => null, hasRefresh: () => true }), 'unknown');
  // No refresh token (an older sign-in): its own expiry screen handles it.
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401, 'TOKEN_EXPIRED'), hasRefresh: () => false }), 'unknown');
  assert.equal(await checkSession({ ...base, token: null, fetchImpl: answer(401, 'SESSION_REVOKED') }), 'unknown');
});

test('the socket reports a claim, the provider checks it, and nothing signs out on a socket\'s word alone', () => {
  const ws = fs.readFileSync(path.join(__dirname, '../client/src/hooks/useWebSocket.js'), 'utf8');
  assert.match(ws, /reportRevocationClaim\(data\.code \|\| 'auth_error'\)/);
  assert.match(ws, /event\?\.code === 1008/);
  assert.doesNotMatch(ws, /logout|removeToken/);
  const auth = fs.readFileSync(path.join(__dirname, '../client/src/views/AuthProvider.jsx'), 'utf8');
  assert.match(auth, /if \(verdict === 'revoked'/);
  assert.match(auth, /isSocketAuthenticated\(\)/);
  const server = fs.readFileSync(path.join(__dirname, '../server/server.js'), 'utf8');
  assert.match(server, /app\.get\('\/api\/auth\/session-check', authenticateToken,/);
});

// Codex A3: a login with only an access token, whose tracked session was
// ended, must be told so, while an outage still concludes nothing and a login
// with a refresh token confirms through its refresh.
test('what a session-ended answer means, with and without a refresh token', async () => {
  const { classifySessionCheck: c, checkSession } = await load();
  assert.equal(c({ status: 401, code: 'SESSION_ENDED' }), 'session-ended');
  const base = { apiUrl: 'https://x/api', token: 't' };
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401, 'SESSION_ENDED'), refresh: async () => 'fresh', hasRefresh: () => false }), 'revoked');
  let calls = 0;
  const seq = (...answers) => async () => answers[Math.min(calls++, answers.length - 1)]();
  assert.equal(await checkSession({ ...base, fetchImpl: seq(answer(401, 'SESSION_ENDED'), answer(200)), refresh: async () => 'fresh', hasRefresh: () => true }), 'alive');
  calls = 0;
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401, 'SESSION_ENDED'), refresh: async () => 'fresh', hasRefresh: () => true }), 'unknown');
  // Older servers: a bare 401 for an access-only login still concludes nothing.
  assert.equal(await checkSession({ ...base, fetchImpl: answer(401), refresh: async () => null, hasRefresh: () => false }), 'unknown');
});

const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const T = { timeout: 120000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const PASSWORD = 'Sessionwatch123!';

async function startServer(t, { strip = false } = {}) {
  const bcrypt = serverRequire('bcryptjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-sw-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const src = path.join(root, 'server');
  for (const n of fs.readdirSync(src)) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(src, n), path.join(dir, n));
  fs.cpSync(path.join(src, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(src, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  const faults = path.join(temp, 'faults');
  fs.mkdirSync(faults);
  let js = fs.readFileSync(path.join(dir, 'server.js'), 'utf8');
  if (strip) {
    // The counterfactual: the 401 without its code, as before.
    const from = "return res.status(401).json({ error: validation.reason, code: 'SESSION_ENDED', ended: validation.ended });";
    assert.equal(js.split(from).length, 2, 'counterfactual no longer matches the source');
    js = js.replace(from, 'return res.status(401).json({ error: validation.reason });');
  }
  fs.writeFileSync(path.join(dir, 'server.js'), js + `
;(() => {
  const original = db.getSessionByTokenHash.bind(db);
  db.getSessionByTokenHash = (...a) => { if (fs.existsSync(path.join(process.env.TEST_FAULT_DIR, 'sessions'))) throw new Error('injected fault'); return original(...a); };
})();
server.on('listening', () => console.log('SW_PORT=' + server.address().port));
`);
  const { DatabaseSQLite } = await import(path.join(dir, 'database-sqlite.js'));
  const seed = new DatabaseSQLite({ dbPath: path.join(dir, 'data/farhold.db') });
  seed.createUser({ id: 'user', handle: 'user', email: 'user@example.test', passwordHash: bcrypt.hashSync(PASSWORD, 4), displayName: 'user' });
  seed.db.close();
  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
      JWT_SECRET: 'test-secret-for-session-watch-0000000', TEST_FAULT_DIR: faults,
      RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/SW_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const apiUrl = `http://127.0.0.1:${output.match(/SW_PORT=(\d+)/)[1]}/api`;
  const api = async (method, p, { token, body, stepUp } = {}) => {
    const res = await fetch(apiUrl + p, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const login = async (supportsRefresh, sessionOnly = false) => {
    const r = await api('POST', '/auth/login', { body: { handle: 'user', password: PASSWORD, supportsRefresh, sessionOnly } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const fault = (on) => { const f = path.join(faults, 'sessions'); if (on) fs.writeFileSync(f, ''); else fs.rmSync(f, { force: true }); };
  return { apiUrl, api, login, fault };
}

test('a revoked access-only login is signed out; an outage and a refreshable login are not', T, async (t) => {
  const { checkSession } = await load();
  const s = await startServer(t);
  // Both kinds of login with only an access token: "this session only", and an older app's.
  const accessOnly = await s.login(true, true);
  const legacy = await s.login(false);
  assert.ok(!accessOnly.refreshToken && !legacy.refreshToken, 'an access-only login got a refresh token');
  const modern = await s.login(true);
  const ask = (token, { refreshToken = null } = {}) => {
    let held = refreshToken;
    return checkSession({
      fetchImpl: fetch, apiUrl: s.apiUrl, token,
      hasRefresh: () => !!held,
      refresh: async () => {
        const r = await s.api('POST', '/auth/token/refresh', { body: { refreshToken: held } });
        if (r.status === 401) { held = null; return null; }
        return r.status === 200 ? r.body.token : null;
      },
    });
  };
  assert.equal(await ask(accessOnly.token), 'alive');
  // The outage first: nothing is concluded for either login.
  s.fault(true);
  assert.equal((await s.api('GET', '/auth/session-check', { token: accessOnly.token })).status, 503);
  assert.equal(await ask(accessOnly.token), 'unknown');
  assert.equal(await ask(modern.token, { refreshToken: modern.refreshToken }), 'unknown');
  s.fault(false);
  // Log out other devices, from the modern login: the access-only one ends.
  const proof = (await s.api('POST', '/auth/step-up', { token: modern.token, body: { password: PASSWORD } })).body.stepUpToken;
  assert.equal((await s.api('POST', '/auth/sessions/revoke-all', { token: modern.token, stepUp: proof })).status, 200);
  const r = await s.api('GET', '/auth/session-check', { token: accessOnly.token });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'SESSION_ENDED');
  assert.equal(r.body.ended, 'revoked');
  assert.equal(await ask(accessOnly.token), 'revoked');
  assert.equal(await ask(legacy.token), 'revoked');
  // The modern login, which ended the others, stands.
  assert.equal(await ask(modern.token, { refreshToken: modern.refreshToken }), 'alive');
});

test('counterfactual: with the old bare 401, the revoked access-only login stays signed in', T, async (t) => {
  const { checkSession } = await load();
  const s = await startServer(t, { strip: true });
  const accessOnly = await s.login(true, true);
  const modern = await s.login(true);
  const proof = (await s.api('POST', '/auth/step-up', { token: modern.token, body: { password: PASSWORD } })).body.stepUpToken;
  assert.equal((await s.api('POST', '/auth/sessions/revoke-all', { token: modern.token, stepUp: proof })).status, 200);
  assert.equal(await checkSession({ fetchImpl: fetch, apiUrl: s.apiUrl, token: accessOnly.token, hasRefresh: () => false, refresh: async () => null }), 'unknown', 'the bug did not reappear');
});
