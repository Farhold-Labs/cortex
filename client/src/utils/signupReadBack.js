// After sign-up's save (v2.179.3): what the server holds, read back. The
// write's own answer is never the outcome: it can be lost after the server
// committed, and a read can fail. See SignupRecoveryKey in KeyFingerprint.jsx.

/** States a successful identity read gives when a fingerprint exists. */
export const IDENTITY_EXISTS_STATES = ['ok', 'elsewhere', 'stale', 'mismatch'];
export const READ_TRIES = [0, 1000, 2500, 5000];

/**
 * Each attempt has a deadline (2026-12, inspection of v2.180.0): a read that
 * never answers used to hold this for good. Past it, the attempt counts as no
 * answer and the next one starts; the requests themselves are cancelled by
 * their own time limit (e2ee-context fetchAPI).
 */
const attemptDeadlineMs = () => ((typeof window !== 'undefined' && window.__cortexRecoveryTimeoutMs) || 15000) * 2;
const UNANSWERED = Symbol('unanswered');
function withDeadline(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise(r => { timer = setTimeout(() => r(UNANSWERED), ms); })]).finally(() => clearTimeout(timer));
}

/** What the server holds, read back after a save: 'mine' | 'other' | 'before' | 'none' | 'unknown'. */
export async function readBackIdentity(e2ee, key, wait = (ms) => new Promise(r => setTimeout(r, ms)), tries = READ_TRIES) {
  for (const ms of tries) {
    if (ms) await wait(ms);
    const r = await withDeadline(attempt(e2ee, key), attemptDeadlineMs()).catch(() => UNANSWERED);
    if (r !== UNANSWERED) return r;
  }
  return { kind: 'unknown' };
}

/** One read: an outcome, or UNANSWERED. */
async function attempt(e2ee, key) {
  const v = await e2ee.refreshIdentity().catch(() => null);
  if (!v || v.state === 'unknown' || v.state === 'outdated') return UNANSWERED;
  if (v.state === 'none') return { kind: 'none' };
  if (!v.identityKey || !v.fingerprint) return UNANSWERED;
  let opens;
  try { await e2ee.checkIdentityKey(key); opens = true; }
  catch (err) { if (/doesn't open/.test(err.message || '')) opens = false; else return UNANSWERED; }
  // Not this key's. Made just now elsewhere ('ok': it names these keys), or
  // from before these keys were made (starting over after a reset).
  if (!opens) return { kind: v.state === 'ok' ? 'other' : 'before', fingerprint: v.fingerprint };
  // Stored in the same transaction as the identity; checked all the same.
  if (!(await e2ee.checkRecoveryKey(key).catch(() => false))) return UNANSWERED;
  return { kind: 'mine', fingerprint: v.fingerprint };
}
