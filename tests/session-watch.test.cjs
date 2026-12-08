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
