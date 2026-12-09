// Noticing an ended session promptly (2026-12, client session sync).
//
// The server ends logins at once (Log out other devices, a staff password
// reset, Force Logout, a password change) and closes their sockets with
// `auth_error` / SESSION_REVOKED and close code 1008. The app used to note
// only that it was disconnected and try again, so its screen looked signed in
// until some later request failed, and the encryption screens, which have no
// socket, never noticed at all.
//
// A socket's word is a claim, not proof: a proxy or a restart can close a
// socket too. So a claim starts one check of the sign-in itself, and only a
// clear answer that it ended signs this device out. A server that can't be
// reached, a 5xx or a timeout is an outage, and nothing happens.

let claimHandler = null;
let socketAuthenticated = false;

/** AuthProvider listens here for "the session may have ended". */
export function setRevocationClaimHandler(fn) { claimHandler = fn; }
/** A socket said the session ended (auth_error, close 1008). */
export function reportRevocationClaim(why) { try { claimHandler?.(why); } catch { /* never breaks the caller */ } }
/** Whether an authenticated socket is up: then it is the watch, and nothing is polled. */
export function setSocketAuthenticated(v) { socketAuthenticated = !!v; }
export function isSocketAuthenticated() { return socketAuthenticated; }

const ENDED = new Set(['SESSION_REVOKED', 'SESSION_EXPIRED']);
const MODERATED = new Set(['ACCOUNT_DISABLED', 'ACCOUNT_BANNED']);

/**
 * One answer from /auth/session-check: 'alive' | 'revoked' | 'session-ended'
 * (this access token's session row ended; the database answered) |
 * 'stale-token' | 'unknown'.
 */
export function classifySessionCheck(answer) {
  if (!answer || typeof answer.status !== 'number') return 'unknown';
  const { status, code } = answer;
  if (status >= 200 && status < 300) return 'alive';
  if (status === 401 && ENDED.has(code)) return 'revoked';
  if (status === 403 && MODERATED.has(code)) return 'revoked';
  if (status === 401 && code === 'SESSION_ENDED') return 'session-ended';
  if (status === 401) return 'stale-token';
  return 'unknown';
}

/**
 * Is the sign-in still good? 'alive', 'revoked' (the server said it ended,
 * or refused the refresh token), or 'unknown' (couldn't tell: never a reason
 * to sign out).
 */
export async function checkSession({ fetchImpl, apiUrl, token, refresh, hasRefresh, timeoutMs = 10000 }) {
  const ask = async (bearer) => {
    try {
      const res = await fetchImpl(`${apiUrl}/auth/session-check`, {
        headers: { Authorization: `Bearer ${bearer}` }, cache: 'no-store',
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      let body = null;
      try { body = await res.json(); } catch { /* no body */ }
      return { status: res.status, code: body?.code ?? null };
    } catch { return null; }
  };
  if (!token) return 'unknown';
  const first = classifySessionCheck(await ask(token));
  if (first !== 'stale-token' && first !== 'session-ended') return first;
  if (!hasRefresh()) {
    // A login with only an access token: its session row ending is the end
    // of the login, for nothing can renew it (Codex A3). A token that is
    // merely old is left to its own expiry screen.
    return first === 'session-ended' ? 'revoked' : 'unknown';
  }
  // Only this access token is old or retired: one refresh says whether the
  // login stands.
  const fresh = await refresh();
  if (!fresh) return hasRefresh() ? 'unknown' : 'revoked'; // the refresh token was refused, or not answered
  const second = classifySessionCheck(await ask(fresh));
  // A brand-new token refused again: perhaps already replaced elsewhere. Ask later.
  return second === 'stale-token' || second === 'session-ended' ? 'unknown' : second;
}
