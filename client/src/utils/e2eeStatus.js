// What the server said about someone's encryption (CORTEX-SEC-012).
//
// "This person has no encryption keys yet" opens first-time setup, which makes
// new keys. So it has to be said, not inferred: only a 200 whose body states
// `e2eeEnabled: false` means it. Until v2.179.2 every answer but a 2xx meant
// it, and an expired sign-in or a moment's 503 took existing people to setup.
//
//   { state: 'keys', keyVersion }  the account has keys
//   { state: 'none' }              the server states that it has none
//   { state: 'unknown', reason }   anything else. Nothing may be concluded, and
//                                  nothing may be made, replaced or dropped.
//                                  reason: 'auth' | 'server' | 'network' | 'malformed'

export function readE2EEStatus({ status, body } = {}) {
  if (status === 401 || status === 403) return { state: 'unknown', reason: 'auth' };
  if (status !== 200) return { state: 'unknown', reason: 'server' };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { state: 'unknown', reason: 'malformed' };
  if (body.e2eeEnabled === true) return { state: 'keys', keyVersion: body.keyVersion ?? null };
  if (body.e2eeEnabled === false) return { state: 'none' };
  return { state: 'unknown', reason: 'malformed' };
}

/** Ask through `request` (a fetch to /e2ee/status). Never throws. */
export async function askE2EEStatus(request) {
  let res;
  try {
    res = await request();
  } catch {
    return { state: 'unknown', reason: 'network' };
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON: says nothing */ }
  return readE2EEStatus({ status: res.status, body });
}

/** Whether a refused /e2ee/keys/me states that the account has no keys (and isn't some proxy's 404). */
export function statesNoKeys(status, body) {
  return status === 404 && body?.needsSetup === true;
}
