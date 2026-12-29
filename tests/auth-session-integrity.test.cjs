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
  // Batch 2B moved the Batch 2 refusals into lib/storage-policy.js; stripping
  // the one call removes them all, which is the baseline (no refusal).
  'SEC-007 JSON refusals': (s) => swap(s,
    'if (!STORAGE_POLICY.ok) refuseToStart(STORAGE_POLICY.refusals);', '', 'policy refusal'),
  'SEC-004 handshake standing': (s) => swap(s,
    "          const withdrawn = crossPortStandingWithdrawn(user);\n          if (withdrawn) {\n            console.warn(`[cross-port] refusing socket",
    "          const withdrawn = null;\n          if (withdrawn) {\n            console.warn(`[cross-port] refusing socket", 'handshake'),
  'SEC-004 handshake missing account': (s) => swap(s,
    "          if (!user) {\n            ws.send(JSON.stringify({ type: 'auth_error', error: 'Account not found'",
    "          if (false) {\n            ws.send(JSON.stringify({ type: 'auth_error', error: 'Account not found'", 'missing account'),
  'SEC-004 sweep revokes': (s) => swap(s,
    "        // client's reconnect, three seconds later, back in.\n        revokeCrossPortLogins(userId);\n",
    "        // client's reconnect, three seconds later, back in.\n", 'sweep'),
  // Batch 2B: the revocation half is in database-sqlite.js (DB_STRIP below).
  'SEC-004 admin teardown': (s) => swap(swap(s,
    "    const ended = disconnectCrossPortPeople(people);\n    if (ended) console.log(`[cross-port] ${ended} account(s) signed out: their home node is now",
    "    const ended = 0;\n    if (ended) console.log(`[cross-port] ${ended} account(s) signed out: their home node is now", 'PUT teardown'),
    "  const ended = disconnectCrossPortPeople(people);\n  if (ended) console.log(`[cross-port] ${ended} account(s) signed out: their home node was removed`);",
    "  const ended = 0;\n  if (ended) console.log(`[cross-port] ${ended} account(s) signed out: their home node was removed`);", 'DELETE teardown'),
  'SEC-003 logout': (s) => {
    const start = s.indexOf('  // Logging out ends this login: its access session, and its refresh family');
    const endText = "    refresh: familyId && !familyId.startsWith('lin-') ? 'revoked' : 'none',\n    sessionTracking: true,\n  });\n});";
    const end = s.indexOf(endText, start);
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

// Batch 2B. `fixed` is the current text; `original` the Batch 2 text it
// replaced (0287437), quoted.

Object.assign(STRIP, {
  // Batch 2 had no production rule: these two refusals were all there was,
  // so production honoured the development-only opt-ins (Codex, Batch 2
  // verification: NODE_ENV=production with the JSON flags started).
  'SEC-007B production rules': (s) => swap(s,
    'if (!STORAGE_POLICY.ok) refuseToStart(STORAGE_POLICY.refusals);',
    `const ALLOW_INSECURE_JSON_STORAGE = process.env.ALLOW_INSECURE_JSON_STORAGE === 'true';
if (!USE_SQLITE && !ALLOW_INSECURE_JSON_STORAGE) {
  refuseToStart([
    'FATAL: USE_SQLITE is not "true", so this server would use the legacy JSON storage.',
  ]);
}
if (!USE_SQLITE && SESSION_TRACKING_ENABLED) {
  refuseToStart([
    'FATAL: ALLOW_INSECURE_JSON_STORAGE=true, but SESSION_TRACKING_ENABLED is not "false".',
  ]);
}`, 'production rules'),
  // Batch 2's last line of the logout route, whatever tracking was.
  'SEC-003B tracking-off answer': (s) => {
    const start = s.indexOf('  if (!SESSION_TRACKING_ENABLED) {\n    // Batch 2B: this used to answer `revoked: true`');
    const endText = "    sessionTracking: true,\n  });\n});";
    const end = s.indexOf(endText, start);
    assert.ok(start > 0 && end > start, 'counterfactual "tracking-off answer" no longer matches the source; update it');
    return s.slice(0, start) + '  res.json({ success: true, revoked: true, sessionTracking: SESSION_TRACKING_ENABLED });\n});' + s.slice(end + endText.length);
  },
  // The re-check after the await, removed from each issuing path.
  'renew issuance recheck': (s) => swap(s,
    '        const refusal = authorisationAtIssuance({ token: req.token, userId: req.user.userId, familyId: claimed || stored });',
    '        const refusal = null;', 'renew recheck'),
  'refresh issuance recheck': (s) => swap(s,
    '      const refusal = authorisationAtIssuance({ userId: current.userId, familyId: current.familyId });',
    '      const refusal = null;', 'refresh recheck'),
  // v2.185.8 refuses to renew a rotating login here at all. Taken out, to show
  // that the lineage behind it still holds.
  'renew rotating refusal': (s) => swap(s,
    "  if (decoded.fam?.startsWith?.('fam-') || familyId?.startsWith?.('fam-')) {",
    '  if (false) {', 'renew rotating refusal'),
  // Batch 2's renewal dropped the lineage: no `fam`, no family on either row.
  'renew lineage': (s) => swap(swap(s,
    '        if (!lineage && SESSION_TRACKING_ENABLED && db.adoptSessionLineage) {', '        if (false) {', 'renew lineage row'),
    'jti: crypto.randomUUID(), fam: lineage, rep: hashToken(req.token), ...terms.claims },',
    'jti: crypto.randomUUID(), rep: hashToken(req.token), ...terms.claims },', 'renew lineage claim'),
  // Batch 2's createSession: a failed insert was logged and returned null.
  'createSession swallows': (s) => swap(swap(s,
    '  return db.createSession({\n    userId,\n    tokenHash,',
    '  try { return db.createSession({\n    userId,\n    tokenHash,', 'createSession try'),
    '    familyId,\n  });\n}\n\n/**\n * Run credential issuance',
    "    familyId,\n  }); } catch (err) { console.error('[Session] Failed to create session:', err.message); return null; }\n}\n\n/**\n * Run credential issuance", 'createSession catch'),
  // The route as it was through Batch 2: presence only.
  'force logout': (s) => {
    const route = s.indexOf("app.post('/api/admin/users/:id/force-logout'");
    const from = s.indexOf('    // Cannot moderate users of equal or higher role', route);
    const to = s.indexOf('    // Log the action', route);
    const resFrom = s.indexOf('    if (!SESSION_TRACKING_ENABLED) {\n      // Development only: refresh tokens and sockets are gone', route);
    const resTo = s.indexOf('  } catch (err) {', resFrom);
    assert.ok(route > 0 && from > route && to > from && resFrom > to && resTo > resFrom,
      'counterfactual "force logout" no longer matches the source; update it');
    return s.slice(0, from)
      + "    // Update user status to offline\n    db.updateUserStatus(targetUserId, 'offline');\n\n"
      + s.slice(to, resFrom)
      + "    res.json({\n      success: true,\n      message: 'User status set to offline. Note: Existing tokens remain valid until expiry.'\n    });\n"
      + s.slice(resTo);
  },
});

// Batch 2D: Batch 2B/2C's renewal took the lineage from the request as it was
// before the home-node await, and ignored a lineage written meanwhile.
STRIP['2C renewal lineage snapshot'] = (s) => swap(s,
  `        const tokenHash = hashToken(req.token);
        const claimed = typeof req.user?.fam === 'string' ? req.user.fam : null;
        const stored = !claimed && SESSION_TRACKING_ENABLED ? (db.getSessionByTokenHash(tokenHash)?.familyId || null) : null;
        const refusal = authorisationAtIssuance({ token: req.token, userId: req.user.userId, familyId: claimed || stored });
        if (refusal) return { refuse: refusal };
        const terms = renewalTerms(decoded, claimed || stored);
        if (terms.refuse) return { refuse: terms.refuse };
        let lineage = claimed || stored;
        if (!lineage && SESSION_TRACKING_ENABLED && db.adoptSessionLineage) {
          lineage = db.adoptSessionLineage(tokenHash, \`lin-\${crypto.randomUUID()}\`);
          // The row was just found valid in this transaction; a lineage that
          // can't be read back is a storage failure, so issue nothing.
          if (!lineage) throw new Error('the session lineage could not be recorded');
        }
        // Tracking off (development only): no rows, nothing to share.
        if (!lineage) lineage = \`lin-\${crypto.randomUUID()}\`;
`,
  `        const refusal = authorisationAtIssuance({ token: req.token, userId: req.user.userId, familyId: currentFamilyId(req) });
        if (refusal) return { refuse: refusal };
        const terms = renewalTerms(decoded, currentFamilyId(req));
        const lineage = currentFamilyId(req) || \`lin-\${crypto.randomUUID()}\`;
        if (SESSION_TRACKING_ENABLED && db.setSessionFamily) db.setSessionFamily(hashToken(req.token), lineage);
`, '2C renewal lineage snapshot');

// Batch 2C (CORTEX-SEC-010).
STRIP['sign-in issuance status check'] = (s) => swap(s,
  "  if (standing && (standing.accountStatus === 'disabled' || standing.accountStatus === 'banned')) {\n    throw Object.assign(new Error('account moderated at issuance'), { accountModerated: standing });\n  }\n",
  '', 'sign-in issuance status check');

// Not counterfactuals: test hooks that hold an await open in the disposable
// copy, so an event can be made to land inside it in a known order.
const HOOKS = {
  // Sign-in waits after its password check (the bcrypt await) while the file
  // "hold-login" exists, and drops "login-arrived" when it gets there.
  'hold sign-in': (s) => {
    const route = s.indexOf("app.post('/api/auth/login'");
    assert.ok(route >= 0, 'hook "hold sign-in": login route not found');
    const line = '    const validPassword = await bcrypt.compare(password, user.passwordHash);\n';
    const at = s.indexOf(line, route);
    assert.ok(at >= 0, 'hook "hold sign-in": password check not found');
    const hold = "    { const d = process.env.TEST_FAULT_DIR; fs.writeFileSync(path.join(d, 'login-arrived'), '');\n"
      + "      while (fs.existsSync(path.join(d, 'hold-login'))) await new Promise(r => setTimeout(r, 20)); }\n";
    return s.slice(0, at + line.length) + hold + s.slice(at + line.length);
  },
};

// The same, for database-sqlite.js.
const DB_STRIP = {
  'SEC-004 admin teardown': (s) => swap(swap(s,
    "        this.revokeCrossPortLoginsForNode(before.nodeName,\n          after.status === 'active' ? 'cross-port-node-restored' : 'cross-port-withdrawn');",
    '', 'node update teardown'),
    "      if (node) this.revokeCrossPortLoginsForNode(node.nodeName, 'cross-port-withdrawn');", '', 'node delete teardown'),
  // Batch 2: a teardown failure was logged and the change went ahead.
  'node teardown swallowed': (s) => swap(s,
    "        this.revokeCrossPortLoginsForNode(before.nodeName,\n          after.status === 'active' ? 'cross-port-node-restored' : 'cross-port-withdrawn');",
    "        try { this.revokeCrossPortLoginsForNode(before.nodeName,\n          after.status === 'active' ? 'cross-port-node-restored' : 'cross-port-withdrawn'); } catch (err) { console.error('swallowed:', err.message); }",
    'node teardown swallowed'),
  // Batch 2B and before: a ban or disable ended no refresh token, and lifting
  // it ended nothing (the routes ended access sessions only; see STRIP below).
  'SEC-010 account teardown': (s) => swap(s,
    "      if (before && (before.accountStatus !== 'active' || status !== 'active')) {",
    '      if (false) {', 'account teardown'),
  // Batch 2C without the reinstatement half: only a ban or disable ends logins.
  'reinstatement teardown': (s) => swap(s,
    "      if (before && (before.accountStatus !== 'active' || status !== 'active')) {",
    "      if (before && status !== 'active') {", 'reinstatement teardown'),
  // A teardown failure logged and the status change made anyway.
  'account teardown swallowed': (s) => swap(s,
    "        revoked = this.revokeAllLogins(userId, status === 'active' ? 'account-reinstated' : `account-${status}`);",
    "        try { revoked = this.revokeAllLogins(userId, status === 'active' ? 'account-reinstated' : `account-${status}`); } catch (err) { console.error('swallowed:', err.message); }",
    'account teardown swallowed'),
  // Batch 2: restoring a node ended nothing.
  'restoration teardown': (s) => swap(s,
    "          && (before.status === 'active' || after.status === 'active')) {",
    "          && before.status === 'active') {", 'restoration'),
};

// ---------------------------------------------------------------------------
// The harness.

const FAULTABLE = ['getSessionByTokenHash', 'revokeSessionByTokenHash', 'revokeRefreshFamily',
  'revokeFamilySessions', 'revokeAllRefreshTokensForUser',
  // batch 2B
  'createSession', 'revokeAllUserSessions', 'revokeCrossPortLoginsForNode'];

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
async function startServer(t, { strip = [], hooks = [], env = {}, sqlite = true, patchDb = null, expectExit = false, homeUrl = 'http://127.0.0.1:9', nodeEnv = 'test' } = {}) {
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
  const dbFile = path.join(serverDir, 'database-sqlite.js');
  let dbSource = fs.readFileSync(dbFile, 'utf8');
  for (const name of strip) {
    assert.ok(STRIP[name] || DB_STRIP[name], `unknown counterfactual "${name}"`);
    if (STRIP[name]) source = STRIP[name](source);
    if (DB_STRIP[name]) dbSource = DB_STRIP[name](dbSource);
  }
  for (const name of hooks) source = HOOKS[name](source);
  fs.writeFileSync(path.join(serverDir, 'server.js'), source + APPENDED);
  if (patchDb) dbSource = patchDb(dbSource);
  fs.writeFileSync(dbFile, dbSource);

  const dbPath = path.join(serverDir, 'data/farhold.db');
  if (sqlite) {
    const { DatabaseSQLite } = await import('../server/database-sqlite.js');
    const seed = new DatabaseSQLite({ dbPath });
    const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
    for (const id of ['admin', 'local', 'multi', 'guest', 'ghost', 'mod']) {
      seed.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
    }
    seed.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'admin'").run();
    seed.db.prepare("UPDATE users SET role = 'moderator' WHERE id = 'mod'").run();
    // A person whose standing is borrowed from a paired node. Its address
    // refuses connections at once, so asking it is a quick, certain failure.
    seed.db.prepare(`INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at)
                     VALUES ('fed-1', 'their.node', ?, 'key', 'active', ?)`)
      .run(homeUrl, new Date().toISOString());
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
      PATH: process.env.PATH, HOME: temp, ...(nodeEnv === null ? {} : { NODE_ENV: nodeEnv }), HOST: '127.0.0.1', PORT: '0',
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

  const faultPresent = (name) => fs.existsSync(path.join(faultDir, name));

  return { exited: false, output: () => output, api, login, refresh, connect, waitFor, side, sideNoFk, sideAll, fault, faultPresent, stepUp };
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
  // Batch 2B: issuing now requires the session row to be written, which this
  // storage can't do, so no token is handed out at all (Batch 2 handed one
  // out and refused it on use). Either way nothing is admitted.
  assert.ok(reg.status >= 500, `registration must not succeed: ${reg.status} ${JSON.stringify(reg.body)}`);
  assert.equal(reg.body?.token, undefined);
  const signIn = await s.api('POST', '/api/auth/login', { body: { handle: 'synthjson', password: PASSWORD } });
  assert.notEqual(signIn.status, 200);
  assert.equal(signIn.body?.token, undefined);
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
    ? await s.api('DELETE', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token) })
    : await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token), body: { status: 'suspended' } });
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
  assert.equal((await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token), body: { status: 'active' } })).status, 200);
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
    assert.equal(res.body.outcome, 'failed');
    assert.equal(res.body.revoked, false);
    // All or nothing: the access session and the refresh family are both intact.
    assert.equal((await s.api('GET', '/api/waves', { token })).status, 200);
    assert.ok(familyState(s, refreshToken).every(r => r.revoked_at === null), 'the family was not half-revoked');
    s.fault(failing, false);
    const again = await s.api('POST', '/api/auth/logout', { token });
    assert.equal(again.status, 200);
    assert.equal(again.body.revoked, true);
    assert.equal(again.body.outcome, 'revoked');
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
  assert.equal(res.body.outcome, 'revoked', 'batch 2B: confirmation is stated');
  assert.equal(res.body.access, 'revoked');
  assert.equal(res.body.refresh, 'revoked');
  assert.ok(await s.waitFor(() => sock.state.closed, 3000));
  assert.equal((await s.refresh(refreshToken)).status, 401);
  assert.equal((await s.connect(token)).admitted, false);
  // Batch 2B: the repeat is answered with what the server established (the
  // login's session row is revoked and nothing in its family is live), not a
  // bare 401 the client had to interpret.
  const repeat = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.revoked, true);
  assert.equal(repeat.body.outcome, 'already_revoked');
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

// ===========================================================================
// Batch 2B — corrections after the independent verification of Batch 2
//
// Each section below starts from a counterexample in
// docs/audits/codex/BATCH-02-INDEPENDENT-VERIFICATION.md, reproduces it on a
// copy with the 2B fix stripped back to the Batch 2 text, and checks the fix.

const http = require('node:http');

/**
 * A stand-in for a cross-port person's home node that holds each standing
 * question until the test releases it, so a revocation can be made to land
 * exactly while a renewal or refresh is waiting for the answer.
 */
async function homeGate(t) {
  const held = [];
  let arrivedCount = 0;
  const waiters = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      held.push(res);
      arrivedCount++;
      for (const w of waiters.splice(0)) w();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const r of held.splice(0)) { try { r.destroy(); } catch { /* gone */ } } server.close(); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    /** Resolves once `n` questions in all have arrived and are being held. */
    arrived: (n = 1) => new Promise((resolve, reject) => {
      const check = () => (arrivedCount >= n ? resolve() : waiters.push(check));
      setTimeout(() => reject(new Error('the home node was never asked')), 15000);
      check();
    }),
    release(status = 200, answer = { valid: true }) {
      for (const res of held.splice(0)) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer));
      }
    },
    /** Answer only the oldest held question (batch 2D). */
    releaseOne(status = 200, answer = { valid: true }) {
      const res = held.shift();
      assert.ok(res, 'no question is being held');
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    },
  };
}

/** Make the guest's last confirmation two hours old, so the next renewal asks. */
const staleGuest = (s) => s.side("UPDATE users SET cross_port_verified_at = ? WHERE id = 'guest'",
  new Date(Date.now() - 2 * 3600e3).toISOString());

/** A legacy sign-in (a client that does not rotate): one long-lived token. */
async function legacyLogin(s, handle) {
  const res = await s.api('POST', '/api/auth/login', { body: { handle, password: PASSWORD } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.refreshToken ?? null, null, 'precondition: a legacy token has no refresh token');
  return res.body.token;
}

// ---------------------------------------------------------------------------
// 1. Production storage and session configuration

test('2B unit: the storage policy', async (t) => {
  const { evaluateStoragePolicy: p, meetsProductionRequirements: prod } = await import('../server/lib/storage-policy.js');
  const json = { USE_SQLITE: 'false', ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' };
  await t.test('production rules unless NODE_ENV says development or test', () => {
    for (const NODE_ENV of ['production', undefined, '', 'staging', 'Production', 'dev', 'TEST']) {
      const r = p({ ...json, NODE_ENV });
      assert.equal(r.ok, false, `JSON storage with NODE_ENV=${NODE_ENV}`);
      assert.equal(r.development, false);
      assert.equal(p({ USE_SQLITE: 'true', SESSION_TRACKING_ENABLED: 'false', NODE_ENV }).ok, false, `tracking off with NODE_ENV=${NODE_ENV}`);
      assert.equal(p({ NODE_ENV }).ok, false, `USE_SQLITE missing with NODE_ENV=${NODE_ENV}`);
      assert.ok(prod(p({ USE_SQLITE: 'true', NODE_ENV })), `SQLite with tracking on is fine with NODE_ENV=${NODE_ENV}`);
      assert.ok(prod(p({ USE_SQLITE: 'true', SESSION_TRACKING_ENABLED: 'true', NODE_ENV })));
    }
  });
  await t.test('development and test keep their explicit opt-ins', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const r = p({ ...json, NODE_ENV });
      assert.equal(r.ok, true);
      assert.equal(r.storage, 'json');
      assert.equal(prod(r), false, 'allowed, but not a production configuration');
      assert.equal(p({ USE_SQLITE: 'true', SESSION_TRACKING_ENABLED: 'false', NODE_ENV }).ok, true);
      assert.equal(p({ USE_SQLITE: 'false', NODE_ENV }).ok, false, 'the JSON opt-in is still required');
      assert.equal(p({ USE_SQLITE: 'false', ALLOW_INSECURE_JSON_STORAGE: 'true', NODE_ENV }).ok, false, 'and tracking must be off');
    }
  });
  await t.test('an invalid value is refused everywhere, and never echoed', () => {
    for (const env of [{ USE_SQLITE: 'TRUE' }, { USE_SQLITE: '1' }, { USE_SQLITE: 'yes-SYNTHETIC-VALUE' },
      { USE_SQLITE: 'true', SESSION_TRACKING_ENABLED: 'no-SYNTHETIC-VALUE' },
      { USE_SQLITE: 'true', ALLOW_INSECURE_JSON_STORAGE: 'maybe-SYNTHETIC-VALUE' }]) {
      for (const NODE_ENV of ['production', 'development']) {
        const r = p({ ...env, NODE_ENV });
        assert.equal(r.ok, false, JSON.stringify(env));
        assert.ok(!r.refusals.join('\n').includes('SYNTHETIC'), 'messages name settings, never values');
      }
    }
  });
});

async function bootProduction(t, env, opts = {}) {
  return startServer(t, { nodeEnv: 'production', env, ...opts });
}

test('2B: production refuses the JSON opt-in (the Batch 2 counterexample), before creating any data', T, async (t) => {
  const r = await bootProduction(t, { ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' }, { sqlite: false, expectExit: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /FATAL: USE_SQLITE is not "true", and this is not a development or test server/);
  assert.deepEqual(r.dataFiles, []);
  // The same with USE_SQLITE=false spelled out, as in the verification.
  const r2 = await bootProduction(t, { USE_SQLITE: 'false', ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' }, { sqlite: false, expectExit: true });
  assert.equal(r2.code, 1);
});

test('2B counterfactual: with the Batch 2 refusals only, production starts on JSON storage', T, async (t) => {
  const s = await bootProduction(t, { USE_SQLITE: 'false', ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' },
    { sqlite: false, strip: ['SEC-007B production rules'] });
  assert.match(s.output(), /INSECURE JSON STORAGE/);
  assert.match(s.output(), /STORAGE=⚠️ JSON \(insecure\)/);
});

test('2B: production refuses SESSION_TRACKING_ENABLED=false on SQLite', T, async (t) => {
  const r = await bootProduction(t, { SESSION_TRACKING_ENABLED: 'false' }, { expectExit: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /FATAL: SESSION_TRACKING_ENABLED=false, and this is not a development or test server/);
});

test('2B counterfactual: with the Batch 2 refusals only, production starts without session tracking', T, async (t) => {
  const s = await bootProduction(t, { SESSION_TRACKING_ENABLED: 'false' }, { strip: ['SEC-007B production rules'] });
  assert.match(s.output(), /SESSIONS=❌/);
});

test('2B: production refuses missing or invalid storage settings, naming the setting', T, async (t) => {
  const cases = [
    [{}, { sqlite: false }, /USE_SQLITE is not "true", and this is not a development or test server/],
    [{ USE_SQLITE: 'TRUE' }, { sqlite: false }, /USE_SQLITE is set, but not to "true" or "false"/],
    [{ USE_SQLITE: 'yes' }, { sqlite: false }, /USE_SQLITE is set, but not to "true" or "false"/],
    [{ SESSION_TRACKING_ENABLED: 'off' }, {}, /SESSION_TRACKING_ENABLED is set, but not to "true" or "false"/],
  ];
  for (const [env, opts, message] of cases) {
    const r = await bootProduction(t, env, { ...opts, expectExit: true });
    assert.equal(r.code, 1, JSON.stringify(env));
    assert.match(r.output, message);
  }
});

test('2B: with no NODE_ENV at all, the development opt-ins are refused (production rules)', T, async (t) => {
  const r = await startServer(t, { nodeEnv: null, sqlite: false, expectExit: true,
    env: { ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' } });
  assert.equal(r.code, 1);
  assert.match(r.output, /not a development or test server/);
});

test('2B: production refuses to start when the session table is unusable', T, async (t) => {
  const r = await bootProduction(t, {}, { patchDb: NO_SESSION_TABLE, expectExit: true });
  assert.equal(r.code, 1);
  assert.match(r.output, /FATAL: session tracking is enabled, but the user_sessions table is missing or could not be read/);
});

test('2B: a valid production configuration starts, says so in one line, and signs in and out', T, async (t) => {
  const s = await bootProduction(t, {});
  assert.match(s.output(), /🔒 Session storage: SQLite, session tracking on, session table readable; production \(NODE_ENV is not development or test\) rules/);
  assert.match(s.output(), /SESSIONS=✅/);
  const { token, refreshToken } = await s.login('local');
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 200);
  const out = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(out.body.outcome, 'revoked');
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 401);
  assert.equal((await s.refresh(refreshToken)).status, 401);
});

test('2B: development keeps its explicit opt-ins (JSON storage; tracking off on SQLite)', T, async (t) => {
  const json = await startServer(t, { nodeEnv: 'development', sqlite: false,
    env: { ALLOW_INSECURE_JSON_STORAGE: 'true', SESSION_TRACKING_ENABLED: 'false' } });
  assert.match(json.output(), /Session storage: legacy JSON, session tracking OFF; development\/test/);
  const off = await startServer(t, { nodeEnv: 'development', env: { SESSION_TRACKING_ENABLED: 'false' } });
  assert.match(off.output(), /Session storage: SQLite, session tracking OFF; development\/test/);
});

test('2B: the owner\'s preflight reports the effective result and never prints a value', T, async (t) => {
  const { spawnSync } = require('node:child_process');
  const tool = path.join(root, 'tools/check-session-config.mjs');
  const run = (dotenv, inherited = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-preflight-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, '.env'), dotenv);
    const r = spawnSync(process.execPath, [tool, dir], {
      env: { PATH: process.env.PATH, ...inherited }, encoding: 'utf8', timeout: 20000,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const decoy = 'JWT_SECRET=SYNTHETIC-DECOY-SECRET-0000-LONG-ENOUGH\nEMAIL_ENCRYPTION_KEY=' + 'c0de'.repeat(16) + '\n';
  const good = run(`${decoy}NODE_ENV=production\nUSE_SQLITE=true\n`);
  assert.equal(good.code, 0, good.out);
  assert.match(good.out, /PASS/);
  for (const bad of [
    `${decoy}NODE_ENV=production\nUSE_SQLITE=true\nSESSION_TRACKING_ENABLED=false\n`,
    `${decoy}NODE_ENV=production\nUSE_SQLITE=false\nALLOW_INSECURE_JSON_STORAGE=true\nSESSION_TRACKING_ENABLED=false\n`,
    `${decoy}USE_SQLITE=yes-SYNTHETIC-VALUE\n`,
    `${decoy}NODE_ENV=development\nUSE_SQLITE=true\nSESSION_TRACKING_ENABLED=false\n`,
  ]) {
    const r = run(bad);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL/);
    assert.ok(!/SYNTHETIC|c0dec0de/.test(r.out), 'no configuration value is printed');
  }
  // A variable the process already has wins over .env, as it does for the
  // server under dotenv: the check reads the same effective value.
  const inherited = run(`${decoy}NODE_ENV=production\nUSE_SQLITE=true\n`, { SESSION_TRACKING_ENABLED: 'false' });
  assert.equal(inherited.code, 1, inherited.out);
  assert.ok(!/SYNTHETIC|c0dec0de/.test(inherited.out));
});

// ---------------------------------------------------------------------------
// 2. Logout confirmation

test('2B: with tracking off, logout no longer claims a revocation it could not make', T, async (t) => {
  const s = await startServer(t, { env: { SESSION_TRACKING_ENABLED: 'false' } });
  const { token, refreshToken } = await s.login('local');
  const out = await s.api('POST', '/api/auth/logout', { token });
  assert.equal(out.status, 200);
  assert.equal(out.body.revoked, false);
  assert.equal(out.body.outcome, 'unsupported');
  assert.equal(out.body.access, 'not-revocable');
  assert.equal(out.body.refresh, 'revoked');
  // What the answer says is what is true:
  assert.equal((await s.api('GET', '/api/waves', { token })).status, 200, 'the access token still works');
  assert.equal((await s.refresh(refreshToken)).status, 401, 'the refresh family is revoked');
  // A family-less token (a "this session only" sign-in) has nothing revocable at all.
  const once = await s.api('POST', '/api/auth/login', { body: { handle: 'local', password: PASSWORD, supportsRefresh: true, sessionOnly: true } });
  const out2 = await s.api('POST', '/api/auth/logout', { token: once.body.token });
  assert.equal(out2.body.revoked, false);
  assert.equal(out2.body.refresh, 'none');
});

test('2B counterfactual: Batch 2 answered revoked: true with tracking off while the access token kept working', T, async (t) => {
  const s = await startServer(t, { env: { SESSION_TRACKING_ENABLED: 'false' }, strip: ['SEC-003B tracking-off answer'] });
  const once = await s.api('POST', '/api/auth/login', { body: { handle: 'local', password: PASSWORD, supportsRefresh: true, sessionOnly: true } });
  const out = await s.api('POST', '/api/auth/logout', { token: once.body.token });
  assert.equal(out.body.revoked, true);
  assert.equal(out.body.sessionTracking, false);
  assert.equal((await s.api('GET', '/api/waves', { token: once.body.token })).status, 200, 'yet the token still works');
});

test('2B: "already revoked" is said only when the whole login is gone', T, async (t) => {
  const s = await startServer(t, { env: { SOCKET_REVALIDATE_MS: '600000' } });
  // A login with a live family: revoke one of its own older session rows (as
  // the person might from the session list) while its newer token lives.
  const a = await s.login('multi');
  const rotated = await s.refresh(a.refreshToken);
  assert.equal(rotated.status, 200);
  const list = await s.api('GET', '/api/auth/sessions', { token: rotated.body.token });
  const older = list.body.sessions.find(x => !x.isCurrent);
  assert.ok(older, 'precondition: the first access session is listed');
  const step = await s.stepUp(rotated.body.token);
  assert.equal((await s.api('POST', `/api/auth/sessions/${older.id}/revoke`, { token: rotated.body.token, stepUp: step })).status, 200);
  const stale = await s.api('POST', '/api/auth/logout', { token: a.token });
  assert.equal(stale.status, 401, 'the row is revoked, but its family is live: not "already revoked"');
  assert.notEqual(stale.body?.outcome, 'already_revoked');
  // A legacy token has no lineage to check: a plain 401, which the client reads as unconfirmed.
  const legacy = await legacyLogin(s, 'local');
  assert.equal((await s.api('POST', '/api/auth/logout', { token: legacy })).body.outcome, 'revoked');
  const again = await s.api('POST', '/api/auth/logout', { token: legacy });
  assert.equal(again.status, 401);
  // A forged or expired token never gets the verdict.
  assert.equal((await s.api('POST', '/api/auth/logout', { token: 'not.a.token' })).status, 401);
});

// ---------------------------------------------------------------------------
// 3. Renewal and refresh against a revocation that lands during the await

const REVOCATIONS = {
  'sign-out': async (s, ctx) => {
    const r = await s.api('POST', '/api/auth/logout', { token: ctx.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.revoked, true);
  },
  'admin force logout': async (s) => {
    const admin = await s.login('admin');
    const r = await s.api('POST', '/api/admin/users/guest/force-logout', { token: admin.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  },
  'ban': async (s) => {
    const admin = await s.login('admin');
    const r = await s.api('POST', '/api/admin/users/guest/ban', { token: admin.token, body: { reason: 'synthetic test' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  },
  // Batch 2C
  'disable': async (s) => {
    const mod = await s.login('mod');
    const r = await s.api('POST', '/api/admin/users/guest/disable', { token: mod.token, body: { reason: 'synthetic test' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  },
};

/** Renew a legacy guest token while its home node is asked; revoke meanwhile. */
async function renewDuringRevocation(t, revoke, strip = []) {
  const gate = await homeGate(t);
  const s = await startServer(t, { strip, homeUrl: gate.url });
  const token = await legacyLogin(s, 'guest');
  staleGuest(s);
  const pending = s.api('POST', '/api/auth/renew', { token });
  await gate.arrived();
  await REVOCATIONS[revoke](s, { token });   // completed before the answer comes back
  gate.release(200, { valid: true });
  const renewed = await pending;
  return { s, token, renewed };
}

for (const revoke of Object.keys(REVOCATIONS)) {
  test(`2B: a legacy renewal waiting on the home node issues nothing after a ${revoke}`, T, async (t) => {
    const { s, renewed } = await renewDuringRevocation(t, revoke);
    assert.ok(renewed.status === 401 || renewed.status === 403, `refused: ${renewed.status} ${JSON.stringify(renewed.body)}`);
    assert.equal(renewed.body.token, undefined, 'no replacement credential');
    const live = s.sideAll("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = 'guest' AND revoked = 0")[0].n;
    assert.equal(live, 0, 'and no live session row for it');
  });
}

test('2B counterfactual: without the re-check, a renewal waiting on the home node outlives the sign-out', T, async (t) => {
  const { s, renewed } = await renewDuringRevocation(t, 'sign-out', ['renew issuance recheck']);
  assert.equal(renewed.status, 200, 'Batch 2 issued a replacement after the sign-out had completed');
  assert.equal((await s.api('GET', '/api/waves', { token: renewed.body.token })).status, 200, 'and it works');
});

/** Refresh a rotating guest login while its home node is asked; revoke meanwhile. */
async function refreshDuringRevocation(t, revoke, strip = []) {
  const gate = await homeGate(t);
  const s = await startServer(t, { strip, homeUrl: gate.url });
  const login = await s.login('guest');
  staleGuest(s);
  const pending = s.refresh(login.refreshToken);
  await gate.arrived();
  await REVOCATIONS[revoke](s, login);
  gate.release(200, { valid: true });
  return { s, login, refreshed: await pending };
}

for (const revoke of Object.keys(REVOCATIONS)) {
  test(`2B: a refresh waiting on the home node issues nothing after a ${revoke}`, T, async (t) => {
    const { s, refreshed } = await refreshDuringRevocation(t, revoke);
    assert.ok(refreshed.status === 401 || refreshed.status === 403, `refused: ${refreshed.status} ${JSON.stringify(refreshed.body)}`);
    assert.equal(refreshed.body.refreshToken, undefined);
    const live = s.sideAll("SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = 'guest' AND revoked_at IS NULL")[0].n;
    assert.equal(live, 0, 'no live refresh token remains');
  });
}

test('2B counterfactual: without the re-check, a refresh waiting on the home node mints tokens for a banned account', T, async (t) => {
  // (Sign-out and force logout were already caught by Batch 2's re-read of the
  // token row; a ban, which left refresh rows alone, was not. Since 2C a ban
  // revokes the refresh rows too, so that re-read also catches it: the 2C
  // teardown is stripped as well, to show what the issuance re-check alone does.)
  const { s, refreshed } = await refreshDuringRevocation(t, 'ban', ['refresh issuance recheck', 'SEC-010 account teardown']);
  assert.equal(refreshed.status, 200);
  const live = s.sideAll("SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = 'guest' AND revoked_at IS NULL")[0].n;
  assert.ok(live > 0, 'a new refresh token was issued to the banned account and is waiting for its unban');
});

test('2B: normal renewal and refresh still work, including within the offline grace', T, async (t) => {
  const gate = await homeGate(t);
  const s = await startServer(t, { homeUrl: gate.url });
  // A local person: no await at all.
  const legacy = await legacyLogin(s, 'local');
  const renewed = await s.api('POST', '/api/auth/renew', { token: legacy });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.equal((await s.api('GET', '/api/waves', { token: renewed.body.token })).status, 200);
  const login = await s.login('local');
  const r = await s.refresh(login.refreshToken);
  assert.equal(r.status, 200);
  assert.equal((await s.api('GET', '/api/waves', { token: r.body.token })).status, 200);
  // A cross-port person whose home answers yes.
  const g = await legacyLogin(s, 'guest');
  staleGuest(s);
  const pending = s.api('POST', '/api/auth/renew', { token: g });
  await gate.arrived(1);
  gate.release(200, { valid: true });
  const ok = await pending;
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await s.api('GET', '/api/waves', { token: ok.body.token })).status, 200);
  // And whose home can't answer (503), two hours after the last yes: the grace holds.
  const gl = await s.login('guest');
  staleGuest(s);
  const pendingRefresh = s.refresh(gl.refreshToken);
  await gate.arrived(2);
  gate.release(503, { error: 'down' });
  const graced = await pendingRefresh;
  assert.equal(graced.status, 200, JSON.stringify(graced.body));
  assert.equal((await s.api('GET', '/api/waves', { token: graced.body.token })).status, 200);
});

async function renewThenSignOut(t, strip, { rotating }) {
  const s = await startServer(t, { strip: rotating ? [...strip, 'renew rotating refusal'] : strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const first = rotating ? await s.login('local') : { token: await legacyLogin(s, 'local'), refreshToken: null };
  const renewed = await s.api('POST', '/api/auth/renew', { token: first.token });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  return { s, first, renewedToken: renewed.body.token };
}

test('2B: a renewed token keeps its lineage, so signing out with it ends the refresh family', T, async (t) => {
  const { s, first, renewedToken } = await renewThenSignOut(t, [], { rotating: true });
  const out = await s.api('POST', '/api/auth/logout', { token: renewedToken });
  assert.equal(out.status, 200);
  assert.equal((await s.refresh(first.refreshToken)).status, 401);
  assert.equal((await s.api('GET', '/api/waves', { token: first.token })).status, 401);
  assert.equal(out.body.outcome, 'revoked');
  assert.equal(out.body.refresh, 'revoked');
});

test('2B counterfactual: Batch 2\'s renewal dropped the family, and the refresh token outlived the sign-out', T, async (t) => {
  const { s, first, renewedToken } = await renewThenSignOut(t, ['renew lineage'], { rotating: true });
  assert.equal((await s.api('POST', '/api/auth/logout', { token: renewedToken })).body.revoked, true);
  assert.equal((await s.refresh(first.refreshToken)).status, 200, 'the "signed out" login refreshed back in');
});

test('2B: signing out with a legacy token also ends the renewal it was replaced by', T, async (t) => {
  // The renewal's answer and the sign-out crossed: the client signed out with
  // the token it still held. Both carry one lineage now.
  const { s, first, renewedToken } = await renewThenSignOut(t, [], { rotating: false });
  const out = await s.api('POST', '/api/auth/logout', { token: first.token });
  assert.equal(out.status, 200);
  assert.equal((await s.api('GET', '/api/waves', { token: renewedToken })).status, 401);
  assert.equal(out.body.outcome, 'revoked');
});

test('2B counterfactual: Batch 2 left the renewed legacy token working after the sign-out', T, async (t) => {
  const { s, first, renewedToken } = await renewThenSignOut(t, ['renew lineage'], { rotating: false });
  assert.equal((await s.api('POST', '/api/auth/logout', { token: first.token })).status, 200);
  assert.equal((await s.api('GET', '/api/waves', { token: renewedToken })).status, 200);
});

async function refreshWhileSessionWriteFails(t, strip) {
  const s = await startServer(t, { strip });
  const login = await s.login('local');
  const legacy = await legacyLogin(s, 'local');
  s.fault('createSession');
  const failed = await s.refresh(login.refreshToken);
  return { s, login, legacy, failed };
}

test('2B: when the access session cannot be written, refresh says so, changes nothing, and a retry works', T, async (t) => {
  const { s, login, legacy, failed } = await refreshWhileSessionWriteFails(t, []);
  assert.equal(failed.status, 503, JSON.stringify(failed.body));
  assert.equal(failed.body.code, 'SESSION_UNAVAILABLE');
  assert.equal(failed.body.token, undefined);
  const rows = s.sideAll("SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = 'local'")[0].n;
  assert.equal(rows, 1, 'no new refresh token was left behind');
  // Sign-in and renewal fail the same way rather than handing out a dead token.
  const signIn = await s.api('POST', '/api/auth/login', { body: { handle: 'local', password: PASSWORD, supportsRefresh: true } });
  assert.notEqual(signIn.status, 200);
  assert.equal(signIn.body?.token, undefined);
  assert.equal(s.sideAll("SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = 'local'")[0].n, 1, 'nor by the failed sign-in');
  assert.equal((await s.api('POST', '/api/auth/renew', { token: legacy })).status, 503);
  s.fault('createSession', false);
  const retry = await s.refresh(login.refreshToken);
  assert.equal(retry.status, 200, 'the presented token was not spent: no reuse alarm');
  assert.equal((await s.api('GET', '/api/waves', { token: retry.body.token })).status, 200);
});

test('2B counterfactual: Batch 2 answered the refresh with success and a token that does not work', T, async (t) => {
  const { s, failed } = await refreshWhileSessionWriteFails(t, ['createSession swallows']);
  assert.equal(failed.status, 200);
  s.fault('createSession', false);
  assert.equal((await s.api('GET', '/api/waves', { token: failed.body.token })).status, 401);
});

// ---------------------------------------------------------------------------
// 4. Administrative Force Logout

async function forceLogout(t, strip = []) {
  const s = await startServer(t, { strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const admin = await s.login('admin');
  const a = await s.login('multi');
  const b = await s.login('multi');
  const other = await s.login('local');
  const sockA = await s.connect(a.token);
  const sockB = await s.connect(b.token);
  const sockOther = await s.connect(other.token);
  assert.equal(sockA.admitted && sockB.admitted && sockOther.admitted, true);
  const res = await s.api('POST', '/api/admin/users/multi/force-logout', { token: admin.token });
  const closed = await s.waitFor(() => sockA.state.closed && sockB.state.closed, 2500);
  return { s, admin, a, b, other, sockOther, res, closed };
}

test('2B: Force Logout ends every login the person has, closes their sockets, and no one else\'s', T, async (t) => {
  const { s, a, b, other, sockOther, res, closed } = await forceLogout(t);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(closed, true, 'both devices\' sockets close at once');
  for (const d of [a, b]) {
    assert.equal((await s.api('GET', '/api/waves', { token: d.token })).status, 401);
    assert.equal((await s.refresh(d.refreshToken)).status, 401);
    assert.equal((await s.connect(d.token)).admitted, false, 'and cannot reconnect');
  }
  assert.equal(res.body.revoked, true);
  assert.equal(res.body.outcome, 'revoked');
  assert.equal(sockOther.state.closed, false);
  assert.equal((await s.api('GET', '/api/waves', { token: other.token })).status, 200);
  assert.equal((await s.refresh(other.refreshToken)).status, 200);
  assert.equal((await s.connect((await s.login('multi')).token)).admitted, true, 'signing in again works');
});

test('2B counterfactual: Batch 2\'s Force Logout changed presence and nothing else', T, async (t) => {
  const { s, a, res, closed } = await forceLogout(t, ['force logout']);
  assert.equal(res.status, 200);
  assert.equal(closed, false);
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 200);
  assert.equal((await s.refresh(a.refreshToken)).status, 200);
});

test('2B: a Force Logout whose revocation fails is reported as failed, and changes nothing', T, async (t) => {
  const s = await startServer(t, { env: { SOCKET_REVALIDATE_MS: '600000' } });
  const admin = await s.login('admin');
  const a = await s.login('multi');
  const sock = await s.connect(a.token);
  s.fault('revokeAllRefreshTokensForUser');
  const res = await s.api('POST', '/api/admin/users/multi/force-logout', { token: admin.token });
  assert.equal(res.status, 503);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'FORCE_LOGOUT_INCOMPLETE');
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 200, 'the access sessions were rolled back with it');
  assert.equal(sock.state.closed, false, 'nothing was disconnected on a failure');
  s.fault('revokeAllRefreshTokensForUser', false);
  assert.equal((await s.api('POST', '/api/admin/users/multi/force-logout', { token: admin.token })).status, 200);
  assert.equal((await s.refresh(a.refreshToken)).status, 401);
});

test('2B: Force Logout follows the moderation hierarchy', T, async (t) => {
  const s = await startServer(t);
  const mod = await s.login('mod');
  const local = await s.login('local');
  const admin = await s.login('admin');
  assert.equal((await s.api('POST', '/api/admin/users/admin/force-logout', { token: mod.token })).status, 403, 'not upward');
  assert.equal((await s.api('POST', '/api/admin/users/multi/force-logout', { token: local.token })).status, 403, 'not by an ordinary user');
  assert.equal((await s.api('GET', '/api/waves', { token: admin.token })).status, 200);
  const ok = await s.api('POST', '/api/admin/users/multi/force-logout', { token: mod.token });
  assert.equal(ok.status, 200, 'a moderator may force out an ordinary user');
});

// ---------------------------------------------------------------------------
// 5. Durable peer invalidation

async function suspendWithFault(t, strip, how = 'suspend') {
  const s = await startServer(t, { strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const admin = await s.login('admin');
  const guest = await s.login('guest');
  const sock = await s.connect(guest.token);
  s.fault('revokeCrossPortLoginsForNode');
  const res = how === 'delete'
    ? await s.api('DELETE', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token) })
    : await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token), body: { status: 'suspended' } });
  return { s, admin, guest, sock, res };
}

for (const how of ['suspend', 'delete']) {
  test(`2B: a node ${how} whose teardown fails is refused whole, and a retry completes it`, T, async (t) => {
    const { s, admin, guest, sock, res } = await suspendWithFault(t, [], how);
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.code, 'FEDERATION_UPDATE_INCOMPLETE');
    const node = await s.api('GET', '/api/admin/federation/nodes/fed-1', { token: admin.token });
    assert.equal(node.status, 200, 'the node is still there');
    assert.equal(node.body.node.status, 'active', 'and still active: nothing was half-done');
    assert.equal(sock.state.closed, false);
    s.fault('revokeCrossPortLoginsForNode', false);
    const again = how === 'delete'
      ? await s.api('DELETE', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token) })
      : await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token), body: { status: 'suspended' } });
    assert.equal(again.status, 200);
    assert.ok(await s.waitFor(() => sock.state.closed, 2500));
    assert.equal((await s.api('GET', '/api/waves', { token: guest.token })).status, 401);
    assert.equal((await s.refresh(guest.refreshToken)).status, 401);
    const cached = s.sideAll("SELECT cross_port_verified_at AS v FROM users WHERE id = 'guest'")[0].v;
    assert.equal(cached, null, 'the cached confirmation from their home is cleared');
  });
}

test('2B counterfactual: Batch 2 reported a suspension as done while its people\'s logins survived', T, async (t) => {
  const { s, guest, res } = await suspendWithFault(t, ['node teardown swallowed']);
  assert.equal(res.status, 200, 'reported as done');
  const live = s.sideAll("SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = 'guest' AND revoked_at IS NULL")[0].n;
  assert.ok(live > 0, 'yet the refresh token was never revoked');
  assert.ok(guest.refreshToken);
});

async function failedWithdrawalThenRestore(t, strip) {
  const s = await startServer(t, { strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const admin = await s.login('admin');
  const guest = await s.login('guest');
  // Standing withdrawn outside the admin route, and the per-request teardown fails.
  s.side("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'their.node'");
  s.fault('revokeAllUserSessions');
  assert.equal((await s.api('GET', '/api/waves', { token: guest.token })).status, 401, 'denied while withdrawn, whatever the teardown did');
  assert.equal((await s.connect(guest.token)).admitted, false, 'and a reconnect is refused');
  s.fault('revokeAllUserSessions', false);
  const restore = await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token), body: { status: 'active' } });
  assert.equal(restore.status, 200, JSON.stringify(restore.body));
  return { s, guest };
}

test('2B: restoring a node never brings back a login whose teardown had failed', T, async (t) => {
  const { s, guest } = await failedWithdrawalThenRestore(t, []);
  assert.equal((await s.api('GET', '/api/waves', { token: guest.token })).status, 401);
  assert.equal((await s.refresh(guest.refreshToken)).status, 401);
  assert.equal((await s.connect(guest.token)).admitted, false);
  const again = await s.login('guest');
  assert.equal((await s.api('GET', '/api/waves', { token: again.token })).status, 200, 'a fresh sign-in is fine');
});

test('2B counterfactual: in Batch 2, restoring the node revived that login', T, async (t) => {
  const { s, guest } = await failedWithdrawalThenRestore(t, ['restoration teardown']);
  assert.equal((await s.api('GET', '/api/waves', { token: guest.token })).status, 200);
});

test('2B: a restoration whose teardown fails leaves the node withdrawn', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  const guest = await s.login('guest');
  s.side("UPDATE federation_nodes SET status = 'suspended' WHERE node_name = 'their.node'");
  s.fault('revokeCrossPortLoginsForNode');
  const res = await s.api('PUT', '/api/admin/federation/nodes/fed-1', { token: admin.token, stepUp: await s.stepUp(admin.token), body: { status: 'active' } });
  assert.equal(res.status, 503);
  const node = await s.api('GET', '/api/admin/federation/nodes/fed-1', { token: admin.token });
  assert.equal(node.body.node.status, 'suspended');
  assert.equal((await s.api('GET', '/api/waves', { token: guest.token })).status, 401);
});

// ===========================================================================
// Batch 2C — CORTEX-SEC-010: a ban or disable ends every login, and lifting it
// brings none back

const MODERATE = {
  ban: { as: 'admin', path: 'ban', status: 'banned', code: 'ACCOUNT_BANNED' },
  disable: { as: 'mod', path: 'disable', status: 'disabled', code: 'ACCOUNT_DISABLED' },
};

const accountStatus = (s, id) => s.sideAll('SELECT account_status AS a FROM users WHERE id = ?', id)[0].a || 'active';
const liveRefresh = (s, id) => s.sideAll('SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL', id)[0].n;
const liveSessions = (s, id) => s.sideAll('SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ? AND revoked = 0', id)[0].n;

/** Two devices of 'multi' with sockets, and an unrelated 'local' with one; then moderate 'multi'. */
async function moderateTwoDevices(t, how, strip = []) {
  const s = await startServer(t, { strip, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const m = MODERATE[how];
  const actor = await s.login(m.as);
  const admin = await s.login('admin');
  const a = await s.login('multi');
  const b = await s.login('multi');
  const other = await s.login('local');
  const sockA = await s.connect(a.token);
  const sockB = await s.connect(b.token);
  const sockOther = await s.connect(other.token);
  assert.ok(sockA.admitted && sockB.admitted && sockOther.admitted, 'precondition: all three connect');
  const res = await s.api('POST', `/api/admin/users/multi/${m.path}`, { token: actor.token, body: { reason: 'synthetic test' } });
  const closed = await s.waitFor(() => sockA.state.closed && sockB.state.closed, 2500);
  return { s, m, actor, admin, a, b, other, sockOther, res, closed };
}

const reinstate = (s, admin) => s.api('POST', '/api/admin/users/multi/reinstate', { token: admin.token });

for (const how of Object.keys(MODERATE)) {
  test(`2C: a ${how} ends every login and socket the account has, and no one else's`, T, async (t) => {
    const { s, m, a, b, other, sockOther, res, closed } = await moderateTwoDevices(t, how);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.success, true);
    assert.equal(closed, true, 'both sockets close at once');
    assert.equal(accountStatus(s, 'multi'), m.status);
    // Counted before any probe: a refresh attempt while banned ends its own
    // family on refusal, which would hide a refresh token the ban left behind.
    assert.equal(liveRefresh(s, 'multi'), 0, 'the ban itself ended every refresh token');
    assert.equal(liveSessions(s, 'multi'), 0, 'and every access session');
    for (const d of [a, b]) {
      const rest = await s.api('GET', '/api/waves', { token: d.token });
      assert.ok(rest.status === 401 || rest.status === 403, `access token refused: ${rest.status}`);
      const r = await s.refresh(d.refreshToken);
      assert.ok(r.status === 401 || r.status === 403, `refresh refused: ${r.status}`);
      assert.equal(r.body.refreshToken, undefined);
      assert.equal((await s.connect(d.token)).admitted, false, 'and cannot reconnect');
    }
    assert.equal(liveRefresh(s, 'multi'), 0, 'no refresh token is left waiting');
    assert.equal(liveSessions(s, 'multi'), 0);
    const signIn = await s.api('POST', '/api/auth/login', { body: { handle: 'multi', password: PASSWORD, supportsRefresh: true } });
    assert.equal(signIn.status, 403);
    assert.equal(signIn.body.code, m.code);
    // Unrelated account untouched.
    assert.equal(sockOther.state.closed, false);
    assert.equal((await s.api('GET', '/api/waves', { token: other.token })).status, 200);
    assert.equal((await s.refresh(other.refreshToken)).status, 200);
    // The answer says what was ended (checked last: an interface addition).
    assert.equal(res.body.revoked, true);
    assert.equal(res.body.refreshTokens, 2, 'both devices\' refresh tokens');
    assert.ok(res.body.sessions >= 2, 'and their access sessions');
  });

  test(`2C: lifting a ${how} restores sign-in, never an earlier login`, T, async (t) => {
    const { s, admin, a, b, other, res } = await moderateTwoDevices(t, how);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const back = await reinstate(s, admin);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.success, true);
    assert.equal(accountStatus(s, 'multi'), 'active');
    for (const d of [a, b]) {
      assert.equal((await s.api('GET', '/api/waves', { token: d.token })).status, 401, 'the old access token stays dead');
      assert.equal((await s.refresh(d.refreshToken)).status, 401, 'the old refresh token stays dead');
      assert.equal((await s.connect(d.token)).admitted, false, 'and its socket is refused');
    }
    // A new sign-in works in full.
    const fresh = await s.login('multi');
    assert.equal((await s.api('GET', '/api/waves', { token: fresh.token })).status, 200);
    const rotated = await s.refresh(fresh.refreshToken);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.equal((await s.connect(rotated.body.token)).admitted, true);
    assert.equal((await s.api('GET', '/api/waves', { token: other.token })).status, 200, 'the unrelated account is still signed in');
  });
}

test('2C counterfactual: without the teardown, lifting a ban revives the unused refresh token', T, async (t) => {
  const { s, admin, a, res } = await moderateTwoDevices(t, 'ban', ['SEC-010 account teardown']);
  assert.equal(res.status, 200);
  assert.ok(liveRefresh(s, 'multi') >= 2, 'the ban left the refresh tokens live');
  assert.equal((await reinstate(s, admin)).status, 200);
  const r = await s.refresh(a.refreshToken);
  assert.equal(r.status, 200, 'the pre-ban login is back without signing in');
  assert.equal((await s.api('GET', '/api/waves', { token: r.body.token })).status, 200);
});

/** An account banned before this rule: its logins were never ended. */
async function bannedUnderOldRule(t, strip) {
  const s = await startServer(t, { strip });
  const admin = await s.login('admin');
  const a = await s.login('multi');
  s.side("UPDATE users SET account_status = 'banned', moderation_reason = 'synthetic' WHERE id = 'multi'");
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 403, 'precondition: refused while banned');
  assert.ok(liveRefresh(s, 'multi') > 0, 'precondition: its refresh token was left live');
  const back = await reinstate(s, admin);
  assert.equal(back.status, 200, JSON.stringify(back.body));
  return { s, a };
}

test('2C: reinstating an account banned before this rule ends the logins that ban left behind', T, async (t) => {
  const { s, a } = await bannedUnderOldRule(t, []);
  assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 401);
  assert.equal((await s.refresh(a.refreshToken)).status, 401);
  assert.equal((await s.connect(a.token)).admitted, false);
  assert.equal(liveRefresh(s, 'multi'), 0);
  assert.equal((await s.api('GET', '/api/waves', { token: (await s.login('multi')).token })).status, 200, 'signing in again works');
});

test('2C counterfactual: if only the ban ends logins, a pre-rule ban\'s login comes back on reinstatement', T, async (t) => {
  const { s, a } = await bannedUnderOldRule(t, ['reinstatement teardown']);
  assert.equal((await s.refresh(a.refreshToken)).status, 200);
});

test('2C: approving an appeal reinstates without reviving a login', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  const a = await s.login('multi');
  assert.equal((await s.api('POST', '/api/admin/users/multi/ban', { token: admin.token, body: { reason: 'synthetic test' } })).status, 200);
  s.side("INSERT INTO moderation_appeals (id, user_id, appeal_text, status, created_at) VALUES ('appeal-syn', 'multi', 'synthetic', 'pending', ?)",
    new Date().toISOString());
  const res = await s.api('POST', '/api/admin/moderation-appeals/appeal-syn/resolve', { token: admin.token, body: { status: 'approved' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(accountStatus(s, 'multi'), 'active');
  assert.equal((await s.refresh(a.refreshToken)).status, 401);
  assert.equal((await s.api('GET', '/api/waves', { token: (await s.login('multi')).token })).status, 200);
});

// --- Failures are reported as failures, and change nothing

for (const how of Object.keys(MODERATE)) {
  test(`2C: a ${how} whose revocation fails is reported as failed, changes nothing, and a retry completes`, T, async (t) => {
    const s = await startServer(t, { env: { SOCKET_REVALIDATE_MS: '600000' } });
    const m = MODERATE[how];
    const actor = await s.login(m.as);
    const a = await s.login('multi');
    const sock = await s.connect(a.token);
    s.fault('revokeAllRefreshTokensForUser');
    const res = await s.api('POST', `/api/admin/users/multi/${m.path}`, { token: actor.token, body: { reason: 'synthetic test' } });
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.success, false);
    assert.equal(res.body.revoked, false);
    assert.equal(res.body.code, 'MODERATION_INCOMPLETE');
    assert.equal(accountStatus(s, 'multi'), 'active', 'the status change was rolled back with it');
    assert.equal((await s.api('GET', '/api/waves', { token: a.token })).status, 200, 'and the access sessions');
    assert.equal(sock.state.closed, false, 'nothing was disconnected on a failure');
    const logged = s.sideAll("SELECT COUNT(*) AS n FROM moderation_log WHERE target_id = 'multi'")[0].n;
    assert.equal(logged, 0, 'nor recorded in the moderation log as done');
    s.fault('revokeAllRefreshTokensForUser', false);
    const again = await s.api('POST', `/api/admin/users/multi/${m.path}`, { token: actor.token, body: { reason: 'synthetic test' } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.ok(await s.waitFor(() => sock.state.closed, 2500));
    assert.equal(accountStatus(s, 'multi'), m.status);
    assert.equal(liveRefresh(s, 'multi'), 0, 'the retry ended the refresh token (counted before any probe)');
    assert.notEqual((await s.refresh(a.refreshToken)).status, 200);
  });
}

test('2C: a reinstatement whose revocation fails leaves the account banned, and says so', T, async (t) => {
  const s = await startServer(t);
  const admin = await s.login('admin');
  assert.equal((await s.api('POST', '/api/admin/users/multi/ban', { token: admin.token, body: { reason: 'synthetic test' } })).status, 200);
  s.fault('revokeAllUserSessions');
  const res = await reinstate(s, admin);
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'MODERATION_INCOMPLETE');
  assert.equal(accountStatus(s, 'multi'), 'banned');
  s.fault('revokeAllUserSessions', false);
  assert.equal((await reinstate(s, admin)).status, 200);
  assert.equal(accountStatus(s, 'multi'), 'active');
});

test('2C counterfactual: with the teardown failure swallowed, a ban is reported done and a login survives it', T, async (t) => {
  const s = await startServer(t, { strip: ['account teardown swallowed'] });
  const admin = await s.login('admin');
  const a = await s.login('multi');
  s.fault('revokeAllRefreshTokensForUser');
  const res = await s.api('POST', '/api/admin/users/multi/ban', { token: admin.token, body: { reason: 'synthetic test' } });
  // (the database copy has the failure swallowed)
  assert.equal(res.status, 200, 'reported as done');
  s.fault('revokeAllRefreshTokensForUser', false);
  assert.ok(liveRefresh(s, 'multi') > 0, 'yet the refresh token was never revoked');
  assert.equal(accountStatus(s, 'multi'), 'banned', 'and the ban is recorded as in force');
  // (Lifting it would still end that token: the reinstatement teardown is the
  // second line of defence. The defect shown is the false "done".)
  assert.ok(a.refreshToken && admin.token);
});

// --- Concurrency: a sign-in, renewal or refresh in flight cannot outlive it

/** A sign-in held after its password check while the account is moderated. */
async function signInDuringModeration(t, how, strip = []) {
  const s = await startServer(t, { strip, hooks: ['hold sign-in'] });
  const m = MODERATE[how];
  const actor = await s.login(m.as);
  const admin = await s.login('admin');
  s.fault('hold-login');
  const pending = s.api('POST', '/api/auth/login', { body: { handle: 'multi', password: PASSWORD, supportsRefresh: true } });
  assert.ok(await s.waitFor(() => s.faultPresent('login-arrived'), 8000), 'the sign-in reached its hold');
  const res = await s.api('POST', `/api/admin/users/multi/${m.path}`, { token: actor.token, body: { reason: 'synthetic test' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));   // completed before the sign-in resumes
  s.fault('hold-login', false);
  return { s, m, admin, signIn: await pending };
}

for (const how of Object.keys(MODERATE)) {
  test(`2C: a sign-in waiting on its password check issues nothing after a ${how}`, T, async (t) => {
    const { s, m, admin, signIn } = await signInDuringModeration(t, how);
    assert.equal(signIn.status, 403, JSON.stringify(signIn.body));
    assert.equal(signIn.body.code, m.code);
    assert.equal(signIn.body.token, undefined);
    assert.equal(signIn.body.refreshToken, undefined);
    assert.equal(liveRefresh(s, 'multi'), 0);
    assert.equal(liveSessions(s, 'multi'), 0);
    assert.equal((await reinstate(s, admin)).status, 200);
    assert.equal((await s.api('GET', '/api/waves', { token: (await s.login('multi')).token })).status, 200, 'after reinstatement a fresh sign-in works');
  });
}

test('2C counterfactual: without the issuance check, that sign-in mints a refresh token after the ban completed', T, async (t) => {
  // The reinstatement teardown would also end that token (defence in depth),
  // so it is stripped too, to show what the issuance check alone prevents.
  const { s, admin, signIn } = await signInDuringModeration(t, 'ban', ['sign-in issuance status check', 'reinstatement teardown']);
  assert.equal(signIn.status, 200, 'credentials were issued to an account banned during the wait');
  assert.ok(signIn.body.refreshToken);
  assert.ok(liveRefresh(s, 'multi') > 0, 'a live refresh token exists after the ban had completed');
  assert.equal((await reinstate(s, admin)).status, 200);
  assert.equal((await s.refresh(signIn.body.refreshToken)).status, 200, 'and it works once the ban is lifted');
});

for (const how of Object.keys(MODERATE)) {
  test(`2C: a refresh in flight during a ${how} is not revived when it is lifted`, T, async (t) => {
    const { s, login, refreshed } = await refreshDuringRevocation(t, how);
    assert.ok(refreshed.status === 401 || refreshed.status === 403, `refused: ${refreshed.status}`);
    const admin = await s.login('admin');
    assert.equal((await s.api('POST', '/api/admin/users/guest/reinstate', { token: admin.token })).status, 200);
    assert.equal((await s.refresh(login.refreshToken)).status, 401, 'the pre-ban refresh token stays dead');
    assert.equal((await s.api('GET', '/api/waves', { token: login.token })).status, 401);
    assert.equal(liveRefresh(s, 'guest'), 0);
  });
}

// ===========================================================================
// Batch 2D — 1. Two concurrent legacy renewals of one login (Codex, BATCH-02BC)

const famOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).fam;

/**
 * Codex's scenario: one family-less legacy token, renewed twice at once. Both
 * renewals wait on the home node, so both saw "no lineage" before their wait.
 * The first is answered and commits; only then is the second answered.
 * A second legacy login of the same person is an unrelated device.
 */
async function twoRenewalsOfOneLogin(t, strip = []) {
  const gate = await homeGate(t);
  const s = await startServer(t, { strip, homeUrl: gate.url, env: { SOCKET_REVALIDATE_MS: '600000' } });
  const original = await legacyLogin(s, 'guest');
  const unrelated = await legacyLogin(s, 'guest');
  assert.equal(s.sideAll("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = 'guest' AND family_id IS NOT NULL")[0].n, 0,
    'precondition: neither login has a lineage yet');
  staleGuest(s);
  const a = s.api('POST', '/api/auth/renew', { token: original }).then(r => ['a', r]);
  const b = s.api('POST', '/api/auth/renew', { token: original }).then(r => ['b', r]);
  await gate.arrived(2);                      // both are waiting
  gate.releaseOne();
  const [firstName, first] = await Promise.race([a, b]);   // the first commits
  gate.releaseOne();
  const [, second] = await (firstName === 'a' ? b : a);    // then the second resumes
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(second.status, 200, JSON.stringify(second.body));
  return { s, original, unrelated, first: first.body.token, second: second.body.token };
}

test('2D: two concurrent renewals of one login stay one login, and signing out ends both replacements', T, async (t) => {
  const { s, original, unrelated, first, second } = await twoRenewalsOfOneLogin(t);
  const out = await s.api('POST', '/api/auth/logout', { token: original });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.revoked, true);
  for (const [name, token] of [['the original', original], ['the first replacement', first], ['the second replacement', second]]) {
    assert.equal((await s.api('GET', '/api/waves', { token })).status, 401, `${name} is refused after the sign-out`);
    assert.equal((await s.connect(token)).admitted, false, `${name} cannot open a socket`);
    assert.notEqual((await s.api('POST', '/api/auth/renew', { token })).status, 200, `${name} cannot be renewed`);
  }
  // One lineage, on every row.
  assert.equal(famOf(first), famOf(second), 'both replacements carry the same lineage');
  const lineages = s.sideAll("SELECT DISTINCT family_id AS f FROM user_sessions WHERE user_id = 'guest' AND family_id IS NOT NULL");
  assert.deepEqual(lineages.map(r => r.f), [famOf(first)], 'the original row and both replacements share it');
  // Signing out with a replacement now confirms the whole login is gone.
  const again = await s.api('POST', '/api/auth/logout', { token: second });
  assert.equal(again.body.outcome, 'already_revoked', JSON.stringify(again.body));
  // The other device is untouched.
  assert.equal((await s.api('GET', '/api/waves', { token: unrelated })).status, 200);
  assert.equal((await s.connect(unrelated)).admitted, true);
});

test('2D counterfactual: with 2C\'s lineage snapshot, the second replacement outlives a successful sign-out', T, async (t) => {
  const { s, original, first, second } = await twoRenewalsOfOneLogin(t, ['2C renewal lineage snapshot']);
  assert.notEqual(famOf(first), famOf(second), 'two lineages for one login');
  const out = await s.api('POST', '/api/auth/logout', { token: original });
  assert.equal(out.status, 200);
  assert.equal(out.body.revoked, true, 'the sign-out is reported as complete');
  assert.equal((await s.api('GET', '/api/waves', { token: first })).status, 401, 'the first replacement is ended');
  assert.equal((await s.api('GET', '/api/waves', { token: second })).status, 200, 'the second still works');
  assert.equal((await s.connect(second)).admitted, true, 'and opens a socket');
});

test('2D: a renewal racing a renewal of its own replacement stays in the same lineage', T, async (t) => {
  // The replacement carries the lineage in its claim; the original's row holds
  // it. Renewing both at once must not fork it either.
  const gate = await homeGate(t);
  const s = await startServer(t, { homeUrl: gate.url });
  const original = await legacyLogin(s, 'guest');
  staleGuest(s);
  const p1 = s.api('POST', '/api/auth/renew', { token: original });
  await gate.arrived(1);
  gate.release();
  const r1 = (await p1).body.token;
  staleGuest(s);
  const p2 = s.api('POST', '/api/auth/renew', { token: original });
  const p3 = s.api('POST', '/api/auth/renew', { token: r1 });
  await gate.arrived(3);
  gate.release();
  const [res2, res3] = await Promise.all([p2, p3]);
  // Presenting r1 retires the original (its `rep`, v2.146.1), so the original's
  // own renewal may be refused; whatever is issued must share the lineage.
  assert.equal(res3.status, 200, JSON.stringify(res3.body));
  assert.ok(res2.status === 200 || res2.status === 401, `original renewed or retired: ${res2.status}`);
  const issued = [r1, res3.body.token, ...(res2.status === 200 ? [res2.body.token] : [])];
  assert.equal(new Set(issued.map(famOf)).size, 1, 'one lineage');
  assert.equal((await s.api('POST', '/api/auth/logout', { token: res3.body.token })).body.revoked, true);
  for (const token of [original, ...issued]) assert.equal((await s.api('GET', '/api/waves', { token })).status, 401);
});

// ===========================================================================
// Batch 2D — 2. The preflight loads settings exactly as the server does

/**
 * One synthetic configuration, judged three ways: by the preflight, by a
 * reference that is the server's own loader (`import 'dotenv/config'` run in
 * the server directory, then the shared policy), and optionally by the
 * preflight from an earlier commit.
 */
function preflightCase(t, { dotenv = null, files = {}, env = {}, args = [] }) {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-preflight-2d-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const serverDir = path.join(dir, 'server');
  fs.mkdirSync(serverDir);
  if (dotenv !== null) fs.writeFileSync(path.join(serverDir, '.env'), dotenv);
  for (const [name, body] of Object.entries(files)) {
    const f = path.isAbsolute(name) ? name : path.join(dir, name.replace('<dir>/', ''));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  const resolved = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace('<dir>', dir)]));
  const argv = args.map(a => a.replace('<dir>', dir));
  const childEnv = { PATH: process.env.PATH, ...resolved };
  const run = (tool) => {
    const r = spawnSync(process.execPath, [tool, serverDir, ...argv], { env: childEnv, encoding: 'utf8', timeout: 20000 });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const reference = () => {
    const src = `import { createRequire } from 'node:module';
      createRequire(${JSON.stringify(path.join(root, 'server/package.json'))})('dotenv/config');
      const { evaluateStoragePolicy, meetsProductionRequirements } = await import(${JSON.stringify(new URL('file://' + path.join(root, 'server/lib/storage-policy.js')).href)});
      process.exitCode = meetsProductionRequirements(evaluateStoragePolicy(process.env)) ? 0 : 1;`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', src, ...argv], { cwd: serverDir, env: childEnv, encoding: 'utf8', timeout: 20000 });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { dir, serverDir, run, reference, current: () => run(path.join(root, 'tools/check-session-config.mjs')) };
}

const DECOY = 'JWT_SECRET=SYNTHETIC-DECOY-SECRET-0000-LONG-ENOUGH\n';
const GOOD = `${DECOY}NODE_ENV=production\nUSE_SQLITE=true\n`;
const JSON_PROD = `${DECOY}NODE_ENV=production\nUSE_SQLITE=false\n`;

const PREFLIGHT_CASES = {
  'Codex counterexample: DOTENV_CONFIG_PATH names a JSON-storage file; server/.env is fine':
    { dotenv: GOOD, files: { 'alt/custom.env': JSON_PROD }, env: { DOTENV_CONFIG_PATH: '<dir>/alt/custom.env' }, expect: 1 },
  'DOTENV_CONFIG_PATH names a good file; server/.env would fail':
    { dotenv: JSON_PROD, files: { 'alt/custom.env': GOOD }, env: { DOTENV_CONFIG_PATH: '<dir>/alt/custom.env' }, expect: 0 },
  'a relative DOTENV_CONFIG_PATH is taken from the server directory':
    { dotenv: GOOD, files: { 'server/conf/prod.env': JSON_PROD }, env: { DOTENV_CONFIG_PATH: 'conf/prod.env' }, expect: 1 },
  'DOTENV_CONFIG_OVERRIDE lets the file win over a good inherited value':
    { dotenv: `${DECOY}NODE_ENV=production\nSESSION_TRACKING_ENABLED=false\nUSE_SQLITE=true\n`,
      env: { SESSION_TRACKING_ENABLED: 'true', DOTENV_CONFIG_OVERRIDE: 'true' }, expect: 1 },
  'without override, the inherited value still wins (unchanged)':
    { dotenv: `${DECOY}NODE_ENV=production\nSESSION_TRACKING_ENABLED=false\nUSE_SQLITE=true\n`,
      env: { SESSION_TRACKING_ENABLED: 'true' }, expect: 0 },
  'a dotenv_config_path= argument, as the server would be given it':
    { dotenv: GOOD, files: { 'alt/arg.env': JSON_PROD }, args: ['dotenv_config_path=<dir>/alt/arg.env'], expect: 1 },
  'a missing custom file: only inherited variables, as at boot':
    { dotenv: GOOD, env: { DOTENV_CONFIG_PATH: '<dir>/nowhere.env', NODE_ENV: 'production' }, expect: 1 },
  'the ordinary case: server/.env, no loader options':
    { dotenv: GOOD, expect: 0 },
};

test('2D: the preflight agrees with the server\'s own loader in every case, and prints no value or path', T, async (t) => {
  for (const [name, c] of Object.entries(PREFLIGHT_CASES)) {
    const k = preflightCase(t, c);
    const ref = k.reference();
    const pre = k.current();
    assert.equal(ref.code, c.expect, `${name}: reference ${ref.out}`);
    assert.equal(pre.code, ref.code, `${name}: the preflight disagrees with the server's loader:\n${pre.out}`);
    assert.match(pre.out, c.expect === 0 ? /RESULT: PASS/ : /RESULT: FAIL/, name);
    assert.ok(!/SYNTHETIC/.test(pre.out), `${name}: no configuration value is printed`);
    assert.ok(!pre.out.includes(k.dir), `${name}: no file path is printed`);
  }
});

test('2D: under the Codex counterexample the server itself refuses to start, as the preflight now says', T, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-preflight-2d-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'custom.env'), JSON_PROD);
  const r = await startServer(t, { sqlite: false, nodeEnv: null, expectExit: true, env: { DOTENV_CONFIG_PATH: path.join(dir, 'custom.env') } });
  assert.equal(r.code, 1);
  assert.match(r.output, /USE_SQLITE is not "true", and this is not a development or test server/);
  assert.deepEqual(r.dataFiles, [], 'before creating any data');
});

// The preflight before batch 2D, kept verbatim as a fixture so this
// counterfactual needs no Git history (CI checks out one commit; reading it
// with `git show` failed there, PR #1249). Source: tools/check-session-config.mjs
// at ebe5eacd36a32620f695d60f65476d6366fefbe9, Git blob
// b49e5bfbd316b382519bccadaf2d2dda7757edcd; the test checks that hash, so an
// edited fixture can't pass for the original.
const PREFLIGHT_2C_FIXTURE = path.join(root, 'tests/fixtures/preflight-ebe5eac/check-session-config.mjs');
const PREFLIGHT_2C_BLOB = 'b49e5bfbd316b382519bccadaf2d2dda7757edcd';

test('2D counterfactual: the 2C preflight passes the Codex counterexample that the server refuses', T, async (t) => {
  const c = PREFLIGHT_CASES['Codex counterexample: DOTENV_CONFIG_PATH names a JSON-storage file; server/.env is fine'];
  const k = preflightCase(t, c);
  // The fixture is byte-for-byte the tool at ebe5eac (Git's blob hash, computed here).
  const bytes = fs.readFileSync(PREFLIGHT_2C_FIXTURE);
  const blob = require('node:crypto').createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest('hex');
  assert.equal(blob, PREFLIGHT_2C_BLOB, 'the historical fixture is unchanged');
  // Placed as it sat in the repository (tools/, beside server/), since it
  // finds the storage policy and dotenv through ../server.
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-preflight-old-'));
  t.after(() => fs.rmSync(old, { recursive: true, force: true }));
  fs.mkdirSync(path.join(old, 'tools'));
  fs.symlinkSync(path.join(root, 'server'), path.join(old, 'server'), 'dir');
  fs.copyFileSync(PREFLIGHT_2C_FIXTURE, path.join(old, 'tools/check.mjs'));
  const before = k.run(path.join(old, 'tools/check.mjs'));
  assert.equal(before.code, 0, 'the 2C preflight reported PASS');
  assert.match(before.out, /RESULT: PASS/);
  assert.equal(k.reference().code, 1, 'while the server\'s own loading fails the policy');
  const after = k.current();
  assert.equal(after.code, 1, 'and the corrected preflight rejects it');
  assert.match(after.out, /RESULT: FAIL/);
});
