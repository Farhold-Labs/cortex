// What the server's answer to a sign-out means (CORTEX-SEC-003).
//
// The client always clears its own credentials. Until batch 2 it also ignored
// the answer, so a person was shown the sign-in screen as if everything had
// ended even when the server had failed to revoke the session or its refresh
// token. This decides only whether the person is told the server confirmed it.
//
//   'confirmed'   the server revoked this login (2xx with `revoked` not false),
//                 or had already ended it: a 401 other than an expired access
//                 token, or a 403 for a disabled or banned account (whose
//                 sessions moderation ended).
//   'unconfirmed' anything else: 503 LOGOUT_INCOMPLETE or SESSION_CHECK_UNAVAILABLE,
//                 any other error, no answer at all, an expired access token
//                 (its refresh token may still work), or a server that says it
//                 revoked nothing (`revoked: false`).
//   'none'        there was no token to sign out with.

export const LOGOUT_UNCONFIRMED_NOTICE =
  "You're signed out on this device, but the server didn't confirm that this session ended. "
  + 'To be sure, sign in again and use Settings → Security → Active sessions → Logout all other devices.';

export function classifyLogoutResponse({ status, body, networkError = false } = {}) {
  if (networkError || typeof status !== 'number') return 'unconfirmed';
  if (status >= 200 && status < 300) return body && body.revoked === false ? 'unconfirmed' : 'confirmed';
  if (status === 401) return body && body.code === 'TOKEN_EXPIRED' ? 'unconfirmed' : 'confirmed';
  if (status === 403 && body && (body.code === 'ACCOUNT_DISABLED' || body.code === 'ACCOUNT_BANNED')) return 'confirmed';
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
