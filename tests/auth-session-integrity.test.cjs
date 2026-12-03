'use strict';

// Batch 2 of the 2026-12-02 audit: authentication and session integrity.
//
//   CORTEX-SEC-002  a session check that could not be made admitted the request
//   CORTEX-SEC-007  the JSON storage ran without revocation, logout or bans
//   CORTEX-SEC-004  the socket handshake skipped the cross-port standing check,
//                   the sweep closed without revoking, and suspending or
//                   removing a node tore nothing down
//   CORTEX-SEC-003  logout answered success when revocation failed
//   CORTEX-SEC-005  logging out one device closed every device's socket
//   batch 2 finding "Sign out other devices" and revoking one session left
//                   those devices' refresh tokens working
//
// Every scenario runs against a disposable copy of the server, on synthetic
// accounts in a throwaway database. Each counterfactual runs the same scenario
// on a copy with exactly one fix stripped back to the code it replaced (the
// replaced text is quoted here, and the swap fails loudly if it no longer
// matches), and asserts the original defect reappears. That proves each test
// fails for the right reason, not because something is missing.
//
// Failure injection: the copy (never the repository) gets a few lines
// appended that wrap named database methods to throw while a file of that
// name exists in a per-test directory.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const WebSocket = serverRequire('ws');
const PASSWORD = 'Integrity123!';
const SKIP = process.platform === 'win32' && 'needs a POSIX environment';

/** Replace `from` with `to` exactly once; fail if the text is not there. */
function swap(source, from, to, label) {
  const at = source.indexOf(from);
  assert.ok(at >= 0, `counterfactual "${label}" no longer matches the source; update it`);
  assert.equal(source.indexOf(from, at + 1), -1, `counterfactual "${label}" matches more than once`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}

// ---------------------------------------------------------------------------
// What each fix replaced. `fixed` is the current text, `original` what it was
// at the Batch 1 baseline (6ebf8f8).

const STRIP = {
  'SEC-002 validateSession probe': (s) => swap(s,
    `  if (!SESSION_TRACKING_ENABLED) {
    return { valid: true, session: null, tracked: false };
  }`,
    `  if (!SESSION_TRACKING_ENABLED || !db.hasSessionTable || !db.hasSessionTable()) {
    return { valid: true, session: null }; // Graceful degradation
  }`, 'validateSession'),
  'SEC-002 createSession probe': (s) => swap(s,
    `  // Tracking off is an explicit choice, checked at boot (CORTEX-SEC-002).
  if (!SESSION_TRACKING_ENABLED) {
    return null;
  }`,
    `  if (!SESSION_TRACKING_ENABLED || !db.hasSessionTable || !db.hasSessionTable()) {
    return null;
  }`, 'createSession'),
  'SEC-002 boot check': (s) => swap(s, 'if (USE_SQLITE && SESSION_TRACKING_ENABLED) {\n  let sessionTable = false;',
    'if (false) {\n  let sessionTable = false;', 'boot check'),
  'SEC-007 JSON refusals': (s) => swap(swap(s,
    'if (!USE_SQLITE && !ALLOW_INSECURE_JSON_STORAGE) {', 'if (false) {', 'JSON refusal'),
    'if (!USE_SQLITE && SESSION_TRACKING_ENABLED) {', 'if (false) {', 'JSON tracking refusal'),
  'SEC-004 handshake standing': (s) => swap(s,
    "          const withdrawn = crossPortStandingWithdrawn(user);\n          if (withdrawn) {\n            console.warn(`[cross-port] refusing socket",
    "          const withdrawn = null;\n          if (withdrawn) {\n            console.warn(`[cross-port] refusing socket", 'handshake'),
  'SEC-004 handshake missing account': (s) => swap(s,
    "          if (!user) {\n            ws.send(JSON.stringify({ type: 'auth_error', error: 'Account not found'",
    "          if (false) {\n            ws.send(JSON.stringify({ type: 'auth_error', error: 'Account not found'", 'missing account'),
  'SEC-004 sweep revokes': (s) => swap(s,
    "        // client's reconnect, three seconds later, back in.\n        revokeCrossPortLogins(userId);\n",
    "        // client's reconnect, three seconds later, back in.\n", 'sweep'),
  'SEC-004 admin teardown': (s) => swap(swap(s,
    "  if (before?.status === 'active' && node.status !== 'active') {", '  if (false) {', 'PUT teardown'),
    '  const ended = endCrossPortLoginsForNode(before?.nodeName);', '  const ended = 0;', 'DELETE teardown'),
  'SEC-003 logout': (s) => {
    const start = s.indexOf('  // Logging out ends this login: its access session, and its refresh family');
    const endText = '  res.json({ success: true, revoked: true, sessionTracking: SESSION_TRACKING_ENABLED });\n});';
    const end = s.indexOf(endText);
    assert.ok(start > 0 && end > start, 'counterfactual "logout" no longer matches the source; update it');
    // The logout route body at 6ebf8f8, verbatim from "Revoke the current
    // session" to the end of the route.
    const original = `  // Revoke the current session
  if (req.token) {
    const revoked = revokeSessionByToken(req.token);
    if (revoked) {
      // This device's realtime feed goes with the session (v2.105.2).
      disconnectUser(req.user.userId, 'Signed out');
      console.log(\`📱 Session revoked for: \${req.user.handle}\`);
    } else {
      console.log(\`📱 Session revocation skipped for: \${req.user.handle} (no session found or tracking disabled)\`);
    }
  } else {
    console.log(\`📱 Logout without token for: \${req.user.handle}\`);
  }

  const familyId = currentFamilyId(req);
  if (familyId && db.revokeRefreshFamily) {
    try {
      db.revokeRefreshFamily(familyId, 'logout');
    } catch (err) {
      console.error('[Auth] Refresh family revocation on logout failed:', err.message);
    }
  }

  // Log logout
  if (db.logActivity) db.logActivity(req.user.userId, 'logout', 'user', req.user.userId, getRequestMeta(req));
  res.json({ success: true });
});`;
    return s.slice(0, start) + original + s.slice(end + endText.length);
  },
  'SEC-005 device-scoped close': (s) => swap(s,
    "  disconnectLogin(req.user.userId, { token: req.token, familyId }, 'Signed out');",
    "  disconnectUser(req.user.userId, 'Signed out');", 'logout disconnect'),
  'revoke-all refresh tokens': (s) => swap(s,
    `    const revoked = db.revokeOtherLogins
      ? db.revokeOtherLogins(req.user.userId, { exceptSessionId: currentSessionId, exceptFamilyId: currentFamilyId(req) }).sessions
      : db.revokeAllUserSessions(req.user.userId, currentSessionId);`,
    '    const revoked = db.revokeAllUserSessions(req.user.userId, currentSessionId);', 'revoke-all'),
  'single revoke refresh tokens': (s) => swap(s,
    `    const { session: revoked } = db.revokeLoginBySession
      ? db.revokeLoginBySession(req.user.userId, sessionId, { familyId })
      : { session: db.revokeSession(sessionId) };
    // Its socket closes now, not at the next sweep.
    disconnectRevokedSessions(req.user.userId);`,
    '    const revoked = db.revokeSession(sessionId);', 'single revoke'),
};

// ---------------------------------------------------------------------------
// The harness.

const FAULTABLE = ['getSessionByTokenHash', 'revokeSessionByTokenHash', 'revokeRefreshFamily',
  'revokeFamilySessions', 'revokeAllRefreshTokensForUser'];

const APPENDED = `
;(() => {
  const dir = process.env.TEST_FAULT_DIR;
  if (!dir || !db) return;
  for (const name of ${JSON.stringify(FAULTABLE)}) {
    if (typeof db[name] !== 'function') continue;
    const original = db[name].bind(db);
    db[name] = (...args) => {
      if (fs.existsSync(path.join(dir, name))) throw new Error('injected fault: ' + name);
      return original(...args);
    };
  }
})();
server.on('listening', () => console.log('INTEGRITY_PORT=' + server.address().port));
`;

/**
 * Start a disposable server. `strip` names fixes to remove; `sqlite: false`
 * leaves USE_SQLITE unset; `patchDb` edits the copy's database-sqlite.js.
 * Resolves to a handle once listening, or to { exited, code, output } if the
 * process ends first (expectExit).
 */
async function startServer(t, { strip = [], env = {}, sqlite = true, patchDb = null, expectExit = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-integrity-'));
  const children = [];
  t.after(() => {
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const serverDir = path.join(temp, 'server');
  fs.mkdirSync(serverDir);
  for (const name of fs.readdirSync(path.join(root, 'server'))) {
    if (/\.(js|sql)$/.test(name) || name === 'package.json') {
      fs.copyFileSync(path.join(root, 'server', name), path.join(serverDir, name));
    }
  }
  fs.cpSync(path.join(root, 'server/lib'), path.join(serverDir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(serverDir, 'node_modules'), 'dir');
  fs.mkdirSync(path.join(serverDir, 'data'));
  const faultDir = path.join(temp, 'faults');
  fs.mkdirSync(faultDir);

  let source = fs.readFileSync(path.join(serverDir, 'server.js'), 'utf8');
  for (const name of strip) source = STRIP[name](source);
  fs.writeFileSync(path.join(serverDir, 'server.js'), source + APPENDED);
  if (patchDb) {
    const dbFile = path.join(serverDir, 'database-sqlite.js');
    fs.writeFileSync(dbFile, patchDb(fs.readFileSync(dbFile, 'utf8')));
  }

  const dbPath = path.join(serverDir, 'data/farhold.db');
  if (sqlite) {
    const { DatabaseSQLite } = await import('../server/database-sqlite.js');
    const seed = new DatabaseSQLite({ dbPath });
    const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
    for (const id of ['admin', 'local', 'multi', 'guest', 'ghost']) {
      seed.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
    }
    seed.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'admin'").run();
    // A person whose standing is borrowed from a paired node. Its address
    // refuses connections at once, so asking it is a quick, certain failure.
    seed.db.prepare(`INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at)
                     VALUES ('fed-1', 'their.node', 'http://127.0.0.1:9', 'key', 'active', ?)`)
      .run(new Date().toISOString());
    seed.db.prepare("UPDATE users SET is_cross_port = 1, home_node = 'their.node', home_user_id = 'remote-1' WHERE id = 'guest'").run();
    // This server's federation identity, so asking the home node gets as far
    // as the network (without one, the standing check stops before asking).
    const { publicKey, privateKey } = require('node:crypto').generateKeyPairSync('rsa', {
      modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    seed.setServerIdentity({ nodeName: 'us.example', publicKey, privateKey });
    seed.db.close();
  }

  let output = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
      ...(sqlite ? { USE_SQLITE: 'true' } : {}),
      JWT_SECRET: 'test-secret-for-integrity-000000000000', SEED_DEMO_DATA: 'false',
      FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'us.example',
      SOCKET_REVALIDATE_MS: '1500', TEST_FAULT_DIR: faultDir,
      RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000', RATE_LIMIT_REGISTER_MAX: '10000',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });

  const deadline = Date.now() + 25000;
  while (!/INTEGRITY_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null) {
      if (expectExit) return { exited: true, code: child.exitCode, output, dataFiles: fs.readdirSync(path.join(serverDir, 'data')) };
      throw new Error('startup failed: ' + output.slice(-3000));
    }
    if (Date.now() > deadline) throw new Error('startup timed out: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  if (expectExit) assert.fail('the server started; it was expected to refuse:\n' + output.slice(-2000));
  const port = output.match(/INTEGRITY_PORT=(\d+)/)[1];
  const base = `http://127.0.0.1:${port}`;

  const api = async (method, urlPath, { token, body, stepUp } = {}) => {
    const res = await fetch(base + urlPath, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}),
      },
      ...(body !== undefined && method !== 'GET' ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    return { status: res.status, body: json };
  };

  /** A login, as a refresh-capable client makes it. */
  const login = async (handle) => {
    const res = await api('POST', '/api/auth/login', { body: { handle, password: PASSWORD, supportsRefresh: true } });
    assert.equal(res.status, 200, `login failed for ${handle}: ${JSON.stringify(res.body)}`);
    assert.ok(res.body.refreshToken, 'precondition: a refresh-capable login gets a refresh token');
    return { token: res.body.token, refreshToken: res.body.refreshToken };
  };

  const refresh = (refreshToken) => api('POST', '/api/auth/token/refresh', { body: { refreshToken } });

  /** Open a socket and authenticate; resolves to the first auth reply. */
  const connect = async (token) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const state = { closed: false, code: null, reply: null, messages: [] };
    ws.on('close', (code) => { state.closed = true; state.code = code; });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      state.messages.push(msg);
      if (!state.reply && (msg.type === 'auth_success' || msg.type === 'auth_error')) state.reply = msg;
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
      setTimeout(() => reject(new Error('socket never opened')), 8000);
    });
    ws.send(JSON.stringify({ type: 'auth', token }));
    const until = Date.now() + 8000;
    while (!state.reply && !state.closed && Date.now() < until) await new Promise(r => setTimeout(r, 25));
    t.after(() => { try { ws.close(); } catch { /* gone */ } });
    return { ws, state, admitted: state.reply?.type === 'auth_success' };
  };

  const waitFor = async (predicate, ms) => {
    const until = Date.now() + ms;
    while (!predicate() && Date.now() < until) await new Promise(r => setTimeout(r, 50));
    return predicate();
  };

  /** Run SQL on a side connection, as an operator or a fault would. */
  const side = (sql, ...params) => {
    const Sqlite = serverRequire('better-sqlite3');
    const conn = new Sqlite(dbPath);
    try { return conn.prepare(sql).run(...params); } finally { conn.close(); }
  };
  /** A side connection with foreign keys off, for removing an account row. */
  const sideNoFk = (sql, ...params) => {
    const Sqlite = serverRequire('better-sqlite3');
    const conn = new Sqlite(dbPath);
    try { conn.pragma('foreign_keys = OFF'); return conn.prepare(sql).run(...params); } finally { conn.close(); }
  };
  const sideAll = (sql, ...params) => {
    const Sqlite = serverRequire('better-sqlite3');
    const conn = new Sqlite(dbPath, { readonly: true });
    try { return conn.prepare(sql).all(...params); } finally { conn.close(); }
  };

  const fault = (name, on = true) => {
    const f = path.join(faultDir, name);
    if (on) fs.writeFileSync(f, ''); else fs.rmSync(f, { force: true });
  };

  const stepUp = async (token) => {
    const res = await api('POST', '/api/auth/step-up', { token, body: { password: PASSWORD } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.stepUpToken;
  };

  return { exited: false, output: () => output, api, login, refresh, connect, waitFor, side, sideNoFk, sideAll, fault, stepUp };
}

const T = { timeout: 90000, skip: SKIP };

// ===========================================================================
// CORTEX-SEC-002 — a session check that can't be made must not admit

async function sessionTableUnreadable(t, strip) {
  const s = await startServer(t, { strip });
  const old = await s.login('local');
  assert.equal((await s.api('POST', '/api/auth/logout', { token: old.token })).status, 200);
  const live = await s.login('local');

  s.side('ALTER TABLE user_sessions RENAME TO user_sessions_away');
  // /api/waves does not read the session table itself, so its answer is the
  // authentication's answer.
  const revokedRes = await s.api('GET', '/api/waves', { token: old.token });
  const liveRes = await s.api('GET', '/api/waves', { token: live.token });
  const sock = await s.connect(live.token);
  s.side('ALTER TABLE user_sessions_away RENAME TO user_sessions');
  return { s, old, live, revokedRes, liveRes, sock };
}

test('SEC-002: a session table that cannot be read denies REST and sockets with "try again"', T, async (t) => {
  const { s, old, live, revokedRes, liveRes, sock } = await sessionTableUnreadable(t, []);
  assert.equal(revokedRes.status, 503, 'a revoked token must not pass when its session cannot be checked');
  assert.equal(revokedRes.body.code, 'SESSION_CHECK_UNAVAILABLE');
  assert.equal(liveRes.status, 503, 'nor a live one: the check could not be made');
  assert.equal(sock.admitted, false);
  assert.equal(sock.state.reply?.code, 'SESSION_CHECK_UNAVAILABLE');
  // Readable again: the live session works and the revoked one stays revoked.
  assert.equal((await s.api('GET', '/api/waves', { token: live.token })).status, 200);
  assert.equal((await s.api('GET', '/api/waves', { token: old.token })).status, 401);
  assert.equal((await s.connect(live.token)).admitted, true);
});

test('SEC-002 counterfactual: with the table probe restored, a revoked token is admitted', T, async (t) => {
  const { revokedRes, sock } = await sessionTableUnreadable(t, ['SEC-002 validateSession probe']);
  assert.equal(revokedRes.status, 200, 'the original probe treats an unreadable table as "no tracking"');
  assert.equal(sock.admitted, true);
});

test('SEC-002: a failed session lookup is 503 (try again), not 401 (signed out); then it recovers', T, async (t) => {
  const s = await startServer(t);
  const { token } = await s.login('local');
  s.fault('getSessionByTokenHash');
  const res = await s.api('GET', '/api/auth/sessions', { token });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'SESSION_CHECK_UNAVAILABLE');
  const sock = await s.connect(token);
  assert.equal(sock.admitted, false);
  assert.equal(sock.state.code, 1013, 'the socket is told to try again later');
  s.fault('getSessionByTokenHash', false);
  assert.equal((await s.api('GET', '/api/auth/sessions', { token })).status, 200, 'and the same session works once the fault clears');
});

const NO_SESSION_TABLE = (src) => swap(src,
  "        SELECT name FROM sqlite_master WHERE type='table' AND name='user_sessions'\n      `).get();\n      return !!row;",
  "        SELECT name FROM sqlite_master WHERE type='table' AND name='user_sessions'\n      `).get();\n      return false;",
  'hasSessionTable');

test('SEC-002: with tracking on and no usable session table, the server refuses to start', T, async (t) => {
  const r = await startServer(t, { patchDb: NO_SESSION_TABLE, expectExit: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /FATAL: session tracking is enabled, but the user_sessions table is missing or could not be read/);
});

test('SEC-002 counterfactual: without the boot check and probes, it starts and sign-out revokes nothing', T, async (t) => {
  const s = await startServer(t, {
    patchDb: NO_SESSION_TABLE,
    strip: ['SEC-002 boot check', 'SEC-002 validateSession probe', 'SEC-002 createSession probe', 'SEC-003 logout'],
  });
  const { token } = await s.login('local');
  assert.equal((await s.api('POST', '/api/auth/logout', { token })).status, 200);
  assert.equal((await s.api('GET', '/api/auth/sessions', { token })).status, 200, 'the signed-out token still works');
});

test('SEC-002: SESSION_TRACKING_ENABLED=false is an explicit, visible choice and still works', T, async (t) => {
  const s = await startServer(t, { env: { SESSION_TRACKING_ENABLED: 'false' } });
  assert.match(s.output(), /SESSIONS=❌/);
  assert.match(s.output(), /SESSION_TRACKING_ENABLED=false: access tokens cannot be revoked before they expire/);
  const { token, refreshToken } = await s.login('local');
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 200);
  const out = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(out.status, 200);
  assert.equal(out.body.sessionTracking, false);
  assert.equal((await s.refresh(refreshToken)).status, 401, 'the refresh family is still revoked');
});

// ===========================================================================
// CORTEX-SEC-007 — no silent start on storage that can't enforce the rules

test('SEC-007: without USE_SQLITE=true the server refuses to start, before creating any data', T, async (t) => {
  const r = await startServer(t, { sqlite: false, expectExit: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /FATAL: USE_SQLITE is not "true"/);
  assert.match(r.output, /Set USE_SQLITE=true/);
  assert.deepEqual(r.dataFiles, [], 'the refusal comes before the JSON storage creates its files');
});

test('SEC-007: even with the refusal bypassed, JSON storage with tracking on now denies rather than admits', T, async (t) => {
  // Defence in depth: the session check no longer skips itself when the
  // storage has no session methods; it fails closed.
  const s = await startServer(t, { sqlite: false, strip: ['SEC-007 JSON refusals'] });
  const reg = await s.api('POST', '/api/auth/register', {
    body: { handle: 'synthjson', email: 'synthjson@example.test', password: PASSWORD, displayName: 'S' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const res = await s.api('GET', '/api/auth/sessions', { token: reg.body.token });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'SESSION_CHECK_UNAVAILABLE');
});

test('SEC-007 counterfactual: as at the baseline, JSON storage starts, claims sessions, and logout revokes nothing', T, async (t) => {
  const s = await startServer(t, {
    sqlite: false,
    strip: ['SEC-007 JSON refusals', 'SEC-002 validateSession probe', 'SEC-002 createSession probe', 'SEC-003 logout'],
  });
  assert.match(s.output(), /SESSIONS=✅/, 'the banner claimed session tracking');
  const reg = await s.api('POST', '/api/auth/register', {
    body: { handle: 'synthjson', email: 'synthjson@example.test', password: PASSWORD, displayName: 'S' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const token = reg.body.token;
  assert.equal((await s.api('POST', '/api/auth/logout', { token })).status, 200);
  assert.notEqual((await s.api('GET', '/api/auth/sessions', { token })).status, 401, 'the signed-out token still authenticates');
});

test('SEC-007: the JSON opt-in alone is refused while session tracking is claimed', T, async (t) => {
  const r = await startServer(t, { sqlite: false, env: { ALLOW_INSECURE_JSON_STORAGE: 'true' }, expectExit: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /SESSION_TRACKING_ENABLED is not "false"/);
});

test('SEC-007: the explicit restricted JSON mode starts, says so, and logout says it revoked nothing', T, async (t) => {
  const s = await startServer(t, { sqlite: false, env: { ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' } });
  assert.match(s.output(), /STORAGE=⚠️ JSON \(insecure\)/);
  assert.match(s.output(), /INSECURE JSON STORAGE/);
  const reg = await s.api('POST', '/api/auth/register', {
    body: { handle: 'synthjson', email: 'synthjson@example.test', password: PASSWORD, displayName: 'S' },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const out = await s.api('POST', '/api/auth/logout', { token: reg.body.token });
  assert.equal(out.status, 200);
  assert.equal(out.body.revoked, false, 'the client is told nothing was revoked');
});

// ===========================================================================
// CORTEX-SEC-004 — cross-port standing at the socket, and teardown

async function suspendedNodeSocket(t, strip) {
  const s = await startServer(t, { strip });
  const { token } = await s.login('guest');
  // Suspended directly in the database: no route runs, nothing is revoked,
  // and the session row stays valid. Only the handshake can notice.
  s.side("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'their.node'");
  const attempts = [];
  for (let i = 0; i < 3; i++) attempts.push(await s.connect(token));
  return { s, token, attempts };
}

test('SEC-004: a socket is refused while the home node is suspended, on every reconnect', T, async (t) => {
  const { s, token, attempts } = await suspendedNodeSocket(t, []);
  for (const a of attempts) {
    assert.equal(a.admitted, false, 'a still-valid session must not open a socket without standing');
    assert.equal(a.state.reply?.code, 'SESSION_REVOKED');
  }
  // The login was ended, not paused: restoring the node does not revive it.
  s.side("UPDATE federation_nodes SET status = 'active' WHERE node_name = 'their.node'");
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 401);
  assert.equal((await s.connect((await s.login('guest')).token)).admitted, true, 'signing in again works');
});

test('SEC-004 counterfactual: without the handshake check, the suspended node\'s user is admitted', T, async (t) => {
  const { attempts } = await suspendedNodeSocket(t, ['SEC-004 handshake standing']);
  assert.ok(attempts.every(a => a.admitted), 'each reconnect is admitted without standing');
});

async function sweepThenRestore(t, strip) {
  const s = await startServer(t, { strip });
  const { token, refreshToken } = await s.login('guest');
  const sock = await s.connect(token);
  assert.equal(sock.admitted, true, 'precondition: connected while trusted');
  s.side("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'their.node'");
  assert.ok(await s.waitFor(() => sock.state.closed, 10000), 'the sweep closes the socket');
  s.side("UPDATE federation_nodes SET status = 'active' WHERE node_name = 'their.node'");
  return { s, token, refreshToken };
}

test('SEC-004: when the sweep finds standing withdrawn it revokes, so restoring the node revives nothing', T, async (t) => {
  const { s, token, refreshToken } = await sweepThenRestore(t, []);
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 401);
  assert.equal((await s.refresh(refreshToken)).status, 401);
  assert.equal((await s.connect(token)).admitted, false);
});

test('SEC-004 counterfactual: when the sweep only closes, the same token works again', T, async (t) => {
  const { s, token } = await sweepThenRestore(t, ['SEC-004 sweep revokes']);
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 200, 'the sweep paused the login instead of ending it');
});

async function adminSuspends(t, strip, how) {
  // The sweep runs every ten minutes here, so only the route itself can close.
  const s = await startServer(t, { strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const admin = await s.login('admin');
  const guest = await s.login('guest');
  const local = await s.login('local');
  const guestSock = await s.connect(guest.token);
  const localSock = await s.connect(local.token);
  assert.equal(guestSock.admitted && localSock.admitted, true);
  const res = how === 'delete'
    ? await s.api('DELETE', '/api/admin/federation/nodes/fed-1', { token: admin.token })
    : await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, body: { status: 'suspended' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const closed = await s.waitFor(() => guestSock.state.closed, 2500);
  return { s, guest, local, guestSock, localSock, closed };
}

for (const how of ['suspend', 'delete']) {
  test(`SEC-004: an admin who ${how}s a node signs its people out at once, and no one else`, T, async (t) => {
    const { s, guest, local, localSock, closed } = await adminSuspends(t, [], how);
    assert.equal(closed, true, 'the socket closes now, not at the next sweep');
    assert.equal((await s.refresh(guest.refreshToken)).status, 401, 'their refresh token is revoked too');
    assert.equal(localSock.state.closed, false, 'a local person is untouched');
    assert.equal((await s.api('GET', '/api/waves', { token: local.token })).status, 200);
  });
  test(`SEC-004 counterfactual: without the teardown, a ${how === 'delete' ? 'deleted' : 'suspended'} node's user keeps the socket`, T, async (t) => {
    const { closed } = await adminSuspends(t, ['SEC-004 admin teardown'], how);
    assert.equal(closed, false);
  });
}

test('SEC-004: after an admin restores a node, its people sign in again and are admitted', T, async (t) => {
  const { s, guest } = await adminSuspends(t, [], 'suspend');
  const admin = await s.login('admin');
  assert.equal((await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, body: { status: 'active' } })).status, 200);
  assert.equal((await s.api('GET', '/api/waves', { token: guest.token })).status, 401, 'the old login stays ended');
  const again = await s.login('guest');
  assert.equal((await s.connect(again.token)).admitted, true);
  assert.equal((await s.api('GET', '/api/waves', { token: again.token })).status, 200);
});

test('SEC-004: a socket for an account that no longer exists is refused', T, async (t) => {
  for (const strip of [[], ['SEC-004 handshake missing account']]) {
    const s = await startServer(t, { strip });
    const { token } = await s.login('ghost');
    // The row goes, its session row stays (foreign keys off on this side
    // connection): only the account lookup can refuse.
    s.sideNoFk("DELETE FROM users WHERE id = 'ghost'");
    const sock = await s.connect(token);
    if (strip.length) {
      assert.equal(sock.admitted, true, 'counterfactual: the handshake admitted a missing account');
    } else {
      assert.equal(sock.admitted, false);
      assert.equal(sock.state.reply?.code, 'SESSION_REVOKED');
      assert.equal((await s.api('GET', '/api/waves', { token })).status, 401);
    }
  }
});

test('SEC-004: an unreachable home node is not a withdrawal; the offline grace still applies', T, async (t) => {
  const s = await startServer(t);
  const local = await s.login('local');
  // Last confirmed two hours ago: past the hourly re-check, inside the 7-day grace.
  const recent = await s.login('guest');
  s.side("UPDATE users SET cross_port_verified_at = ? WHERE id = 'guest'", new Date(Date.now() - 2 * 3600e3).toISOString());
  const sock = await s.connect(recent.token);
  assert.equal(sock.admitted, true, 'temporary unreachability does not refuse the socket');
  const renewed = await s.refresh(recent.refreshToken);
  assert.equal(renewed.status, 200, `the refresh is allowed within the grace: ${JSON.stringify(renewed.body)}`);
  assert.equal((await s.api('GET', '/api/waves', { token: renewed.body.token })).status, 200);
  await new Promise(r => setTimeout(r, 2000));
  assert.equal(sock.state.closed, false, 'and the sweep leaves it open');
  // Past the grace the existing policy ends the login (unchanged).
  s.side("UPDATE users SET cross_port_verified_at = ? WHERE id = 'guest'", new Date(Date.now() - 8 * 86400e3).toISOString());
  assert.equal((await s.refresh(renewed.body.refreshToken)).status, 401);
  assert.equal((await s.api('GET', '/api/waves', { token: local.token })).status, 200, 'a local person is untouched');
});

// ===========================================================================
// CORTEX-SEC-003 — logout reports what actually happened

const familyState = (s, refreshToken) => {
  const crypto = require('node:crypto');
  const hash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const row = s.sideAll('SELECT family_id FROM refresh_tokens WHERE token_hash = ?', hash)[0];
  assert.ok(row, 'precondition: the refresh token is stored');
  return s.sideAll('SELECT revoked_at FROM refresh_tokens WHERE family_id = ?', row.family_id);
};

for (const failing of ['revokeRefreshFamily', 'revokeSessionByTokenHash']) {
  test(`SEC-003: when ${failing} fails, logout answers 503, changes nothing, and a retry completes`, T, async (t) => {
    const s = await startServer(t);
    const { token, refreshToken } = await s.login('local');
    s.fault(failing);
    const res = await s.api('POST', '/api/auth/logout', { token });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'LOGOUT_INCOMPLETE');
    // All or nothing: the access session and the refresh family are both intact.
    assert.equal((await s.api('GET', '/api/waves', { token })).status, 200);
    assert.ok(familyState(s, refreshToken).every(r => r.revoked_at === null), 'the family was not half-revoked');
    s.fault(failing, false);
    const again = await s.api('POST', '/api/auth/logout', { token });
    assert.equal(again.status, 200);
    assert.equal(again.body.revoked, true);
    assert.equal((await s.api('GET', '/api/waves', { token })).status, 401);
    assert.equal((await s.refresh(refreshToken)).status, 401);
  });
}

test('SEC-003 counterfactual: the original logout answers success while the refresh token still works', T, async (t) => {
  const s = await startServer(t, { strip: ['SEC-003 logout'] });
  const { token, refreshToken } = await s.login('local');
  s.fault('revokeRefreshFamily');
  const res = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(res.status, 200, 'reported as signed out');
  s.fault('revokeRefreshFamily', false);
  assert.equal((await s.refresh(refreshToken)).status, 200, 'yet the refresh token mints a new session');
});

test('SEC-003 counterfactual: the original logout answers success while the access token still works', T, async (t) => {
  const s = await startServer(t, { strip: ['SEC-003 logout'] });
  const { token } = await s.login('local');
  s.fault('revokeSessionByTokenHash');
  assert.equal((await s.api('POST', '/api/auth/logout', { token })).status, 200);
  s.fault('revokeSessionByTokenHash', false);
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 200, 'the "signed out" token still works');
});

test('SEC-003: a normal logout ends the login; a repeat is told the session is already gone', T, async (t) => {
  const s = await startServer(t);
  const { token, refreshToken } = await s.login('local');
  const sock = await s.connect(token);
  const res = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(res.status, 200);
  assert.equal(res.body.revoked, true);
  assert.ok(await s.waitFor(() => sock.state.closed, 3000));
  assert.equal((await s.refresh(refreshToken)).status, 401);
  assert.equal((await s.connect(token)).admitted, false);
  const repeat = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(repeat.status, 401, 'a revoked token cannot call logout; the client reads 401 as "already ended"');
});

test('SEC-003: logout while the session store is down is 503 (try again), and nothing is claimed', T, async (t) => {
  const s = await startServer(t);
  const { token } = await s.login('local');
  s.fault('getSessionByTokenHash');
  const res = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'SESSION_CHECK_UNAVAILABLE');
  s.fault('getSessionByTokenHash', false);
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 200, 'the session was not revoked');
});

// ===========================================================================
// CORTEX-SEC-005 — one device's logout ends that device only

async function twoDevicesOneLogsOut(t, strip) {
  const s = await startServer(t, { strip });
  const a = await s.login('multi');
  const b = await s.login('multi');
  const sockA = await s.connect(a.token);
  const sockB = await s.connect(b.token);
  assert.equal(sockA.admitted && sockB.admitted, true);
  assert.equal((await s.api('POST', '/api/auth/logout', { token: a.token })).status, 200);
  await s.waitFor(() => sockA.state.closed, 3000);
  // Longer than the 1.5 s sweep, so the sweep has also looked at B.
  await new Promise(r => setTimeout(r, 4000));
  return { s, a, b, sockA, sockB };
}

test('SEC-005: logging out device A closes A\'s socket only; B keeps its socket, REST and refresh', T, async (t) => {
  const { s, a, b, sockA, sockB } = await twoDevicesOneLogsOut(t, []);
  assert.equal(sockA.state.closed, true);
  assert.equal(sockB.state.closed, false, 'device B was not signed out');
  assert.equal((await s.api('GET', '/api/waves', { token: b.token })).status, 200);
  assert.equal((await s.refresh(b.refreshToken)).status, 200);
  assert.equal((await s.connect(a.token)).admitted, false, 'A cannot reconnect');
  assert.equal((await s.refresh(a.refreshToken)).status, 401, 'nor refresh');
});

test('SEC-005 counterfactual: the original logout closes device B\'s socket too', T, async (t) => {
  const { sockB } = await twoDevicesOneLogsOut(t, ['SEC-005 device-scoped close']);
  assert.equal(sockB.state.closed, true);
});

test('SEC-005: account-wide actions still close every device (ban)', T, async (t) => {
  const s = await startServer(t, { env: { SOCKET_REVALIDATE_MS: '600000' } });
  const admin = await s.login('admin');
  const a = await s.connect((await s.login('multi')).token);
  const b = await s.connect((await s.login('multi')).token);
  const res = await s.api('POST', '/api/admin/users/multi/ban', { token: admin.token, body: { reason: 'synthetic test' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(await s.waitFor(() => a.state.closed && b.state.closed, 3000));
});

// ===========================================================================
// Batch 2 finding: signing other devices out must end their refresh tokens

async function signOutOthers(t, strip) {
  const s = await startServer(t, { strip });
  const a = await s.login('multi');
  const b = await s.login('multi');
  const sockB = await s.connect(b.token);
  const res = await s.api('POST', '/api/auth/sessions/revoke-all', { token: a.token, stepUp: await s.stepUp(a.token) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await s.waitFor(() => sockB.state.closed, 3000);
  return { s, a, b, sockB, bRefresh: await s.refresh(b.refreshToken) };
}

test('"Logout all other devices" ends their refresh tokens too, and keeps this device', T, async (t) => {
  const { s, a, sockB, bRefresh } = await signOutOthers(t, []);
  assert.equal(sockB.state.closed, true);
  assert.equal(bRefresh.status, 401, 'device B cannot refresh back in');
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 200);
  assert.equal((await s.refresh(a.refreshToken)).status, 200, 'this device\'s own login is kept');
});

test('counterfactual: originally device B refreshed straight back in after "Logout all other devices"', T, async (t) => {
  const { bRefresh } = await signOutOthers(t, ['revoke-all refresh tokens']);
  assert.equal(bRefresh.status, 200);
});

async function revokeOneSession(t, strip) {
  const s = await startServer(t, { strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const a = await s.login('multi');
  const b = await s.login('multi');
  const sockB = await s.connect(b.token);
  const list = await s.api('GET', '/api/auth/sessions', { token: a.token });
  const target = list.body.sessions.find(x => !x.isCurrent);
  assert.ok(target, 'precondition: device B is listed');
  const res = await s.api('POST', `/api/auth/sessions/${target.id}/revoke`, { token: a.token, stepUp: await s.stepUp(a.token) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const closed = await s.waitFor(() => sockB.state.closed, 2000);
  return { s, a, b, closed, bRefresh: await s.refresh(b.refreshToken) };
}

test('revoking one other session ends that device\'s login and closes its socket at once', T, async (t) => {
  const { s, a, closed, bRefresh } = await revokeOneSession(t, []);
  assert.equal(closed, true, 'not left for the next sweep');
  assert.equal(bRefresh.status, 401);
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 200);
  assert.equal((await s.refresh(a.refreshToken)).status, 200);
});

test('counterfactual: originally a revoked session\'s device kept its socket and refreshed back in', T, async (t) => {
  const { closed, bRefresh } = await revokeOneSession(t, ['single revoke refresh tokens']);
  assert.equal(closed, false);
  assert.equal(bRefresh.status, 200);
});
