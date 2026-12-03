// What the server's answer to a sign-out means (CORTEX-SEC-003, batch 2B).
//
// The client always clears its own credentials. Until batch 2 it also ignored
// the answer, so a person was shown the sign-in screen as if everything had
// ended even when the server had failed to revoke the session or its refresh
// token. This decides only whether the person is told the server confirmed it.
//
// Batch 2B: confirmation has to be stated, not inferred. Batch 2 counted any
// 2xx without `revoked: false`, every 401 but an expired token, and a
// moderation 403 as confirmed; none of those proves the login's credentials
// are gone (a tracking-off server even answered `revoked: true` while the
// access token kept working).
//
//   'confirmed'   a 2xx whose body says `revoked: true` and names the outcome:
//                 'revoked' (this login was revoked now) or 'already_revoked'
//                 (the server established it had already ended).
//   'unconfirmed' anything else: 503 LOGOUT_INCOMPLETE or SESSION_CHECK_UNAVAILABLE,
//                 any 401 or 403, any other error, no answer, no body, a body
//                 without `outcome` (an older server), `outcome: 'unsupported'`
//                 (the server can't revoke the access token), or `revoked: false`.
//   'none'        there was no token to sign out with.

const CONFIRMED_OUTCOMES = new Set(['revoked', 'already_revoked']);

export const LOGOUT_UNCONFIRMED_NOTICE =
  "You're signed out on this device, but the server didn't confirm that this session ended. "
  + 'To be sure, sign in again and use Settings → Security → Active sessions → Logout all other devices.';

export function classifyLogoutResponse({ status, body, networkError = false } = {}) {
  if (networkError || typeof status !== 'number') return 'unconfirmed';
  if (status < 200 || status >= 300) return 'unconfirmed';
  if (!body || typeof body !== 'object') return 'unconfirmed';
  if (body.revoked === true && CONFIRMED_OUTCOMES.has(body.outcome)) return 'confirmed';
  return 'unconfirmed';
}

/** Ask the server to end this login; resolves to one of the three outcomes. */
export async function signOutOnServer(fetchImpl, url, token) {
  if (!token) return 'none';
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return classifyLogoutResponse({ networkError: true });
  }
  let body = null;
  try { body = await res.json(); } catch { /* no body */ }
  return classifyLogoutResponse({ status: res.status, body });
}
