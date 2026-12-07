// After sign-up's save (v2.179.3): what the server holds, read back. The
// write's own answer is never the outcome: it can be lost after the server
// committed, and a read can fail. See SignupRecoveryKey in KeyFingerprint.jsx.

/** States a successful identity read gives when a fingerprint exists. */
export const IDENTITY_EXISTS_STATES = ['ok', 'elsewhere', 'stale', 'mismatch'];
export const READ_TRIES = [0, 1000, 2500, 5000];

/** What the server holds, read back after a save: 'mine' | 'other' | 'none' | 'unknown'. */
export async function readBackIdentity(e2ee, key, wait = (ms) => new Promise(r => setTimeout(r, ms)), tries = READ_TRIES) {
  for (const ms of tries) {
    if (ms) await wait(ms);
    const v = await e2ee.refreshIdentity().catch(() => null);
    if (!v || v.state === 'unknown' || v.state === 'outdated') continue;
    if (v.state === 'none') return { kind: 'none' };
    if (!v.identityKey || !v.fingerprint) continue;
    let opens;
    try { await e2ee.checkIdentityKey(key); opens = true; }
    catch (err) { if (/doesn't open/.test(err.message || '')) opens = false; else continue; }
    if (!opens) return { kind: 'other', fingerprint: v.fingerprint };
    // Stored in the same transaction as the identity; checked all the same.
    if (!(await e2ee.checkRecoveryKey(key).catch(() => false))) continue;
    return { kind: 'mine', fingerprint: v.fingerprint };
  }
  return { kind: 'unknown' };
}
