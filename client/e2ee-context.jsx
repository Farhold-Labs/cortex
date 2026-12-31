/**
 * E2EE Context and Hooks (v1.20.2)
 *
 * Manages end-to-end encryption state and operations.
 * Integrates with AuthContext to provide E2EE after login.
 *
 * Password-based E2EE: Encryption key derived from login password.
 * Session caching: Private key cached with configurable TTL.
 *   - 'session': sessionStorage (cleared when browser closes)
 *   - 'days7'/'days30': localStorage with expiry (persists across restarts)
 */

import { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import * as crypto from './crypto.js';
import { emptyKeyRecords, noteKey, acknowledgeKeyChange as ackKeyChange, unacknowledgedChanges, mergeKeyRecords,
  markVerified, unmarkVerified, keyStanding, noteIdentity, markUnsigned, wrapperIsTheirs, unprovenAuthorStatus } from './src/utils/keyRecords.js';
import { askE2EEStatus, statesNoKeys } from './src/utils/e2eeStatus.js';
import { refreshingFetch } from './src/utils/refreshingFetch.js';
import { storage } from './src/utils/storage.js';

// ============ Constants ============
// Paths whose requests are time-limited (see fetchAPI): recovery and identity.
const BOUNDED_PATHS = /^\/e2ee\/(identity|recovery|keys\/update)(\/|\?|$)/;
// 15 s; a test may shorten it.
const recoveryTimeoutMs = () => (typeof window !== 'undefined' && window.__cortexRecoveryTimeoutMs) || 15000;
const WAVE_KEY_CACHE_MAX = 100;  // Max cached wave keys

// Session storage keys (cleared when browser closes)
const SESSION_KEY_STORAGE = 'farhold_e2ee_session_key';
const SESSION_DATA_STORAGE = 'farhold_e2ee_session_data';
const SESSION_PUBLIC_KEY = 'farhold_e2ee_public_key';

// Persistent storage keys (localStorage with TTL)
const PERSISTENT_KEY_STORAGE = 'farhold_e2ee_persistent_key';
const PERSISTENT_DATA_STORAGE = 'farhold_e2ee_persistent_data';
const PERSISTENT_PUBLIC_KEY = 'farhold_e2ee_persistent_public';
const PERSISTENT_EXPIRY = 'farhold_e2ee_persistent_expiry';
const PERSISTENT_DURATION = 'farhold_e2ee_persistent_duration';  // remembered duration mode (e.g. 'auto')

// Remember duration options (in milliseconds)
// 'auto' is handled separately — it reads the JWT expiry and matches session length
export const REMEMBER_DURATIONS = {
  session: 0,  // Use sessionStorage (clears when app closes)
  days7: 7 * 24 * 60 * 60 * 1000,
  days30: 30 * 24 * 60 * 60 * 1000,
};

function getJWTRemainingMs(token) {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    return Math.max((payload.exp * 1000) - Date.now(), 0);
  } catch {
    return 0;
  }
}

// How long "until my session expires" should actually last (v2.75.0).
//
// This used to read the JWT's exp, which was right when the JWT *was* the
// session. Now the access token lives about an hour and rotates, so reading it
// would re-lock E2EE hourly — turning a feature meant to reduce interruptions
// into a much worse one. The session's real end is the refresh token's expiry,
// which the server sends on login and on every rotation.
function getSessionRemainingMs(token) {
  try {
    const stored = localStorage.getItem('farhold_session_expires')
      || sessionStorage.getItem('farhold_session_expires');
    if (stored) {
      const at = Date.parse(stored);
      if (Number.isFinite(at)) return Math.max(at - Date.now(), 0);
    }
  } catch { /* fall through to the token */ }
  // No session expiry recorded: a legacy long-lived JWT, or a session-only
  // login. In both cases the access token really is the session.
  return getJWTRemainingMs(token);
}

// ============ Context ============
const E2EEContext = createContext(null);

export const useE2EE = () => {
  const context = useContext(E2EEContext);
  if (!context) {
    throw new Error('useE2EE must be used within E2EEProvider');
  }
  return context;
};

// ============ Provider ============
// Review 3C (browser check): the key to seal with is on its way (asked for,
// or being redistributed). Coded, so the composer shows this message rather
// than its generic "Failed to encrypt message".
function keyPending() {
  return Object.assign(new Error('Your encryption key is being redistributed — please try again in a moment'), { code: 'KEY_PENDING' });
}

// v2.185.12: this person's own copy of the key won't open, and others were
// asked for another. KEY_PENDING, so the composer shows this message.
function keyUnreadable() {
  return Object.assign(new Error("Your copy of this wave's key can't be opened. Others in it were asked for a new one."), { code: 'KEY_PENDING' });
}
/** Failures that say something about the copy itself, not about this moment. */
const isBadCopy = (err) => err?.code === 'KEY_UNREADABLE' || err?.code === 'KEY_UNTRUSTED';

export function E2EEProvider({ children, token, API_URL }) {
  // E2EE State
  const [e2eeStatus, setE2eeStatus] = useState(null);  // null = loading, { enabled: bool }
  const [privateKey, setPrivateKey] = useState(null);  // CryptoKey in memory only
  const [publicKey, setPublicKey] = useState(null);    // CryptoKey
  const [publicKeyBase64, setPublicKeyBase64] = useState(null);  // For API calls
  const [needsPassphrase, setNeedsPassphrase] = useState(false);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState(null);

  // Wave key cache (waveId -> { waveKey: CryptoKey, version: number })
  const waveKeyCacheRef = useRef(new Map());
  // The salt of the stored lock this device itself opened or made, when known
  // (not after a restore from the session cache). See reencryptWithPassword.
  const lockSaltRef = useRef(null);
  // Lock writes sent and never answered, which might still commit: { expectedSalt, salt }.
  const unsettledLocksRef = useRef([]);
  const gmKeysRef = useRef(new Map()); // the GM key per table (v2.162.0)
  // In-flight key work, shared (v2.117.2). Opening an encrypted wave decrypts
  // its 50 pings in parallel, and with a cold cache each one fetched and
  // unwrapped the key itself: farhold's logs showed 50 simultaneous
  // /keys/all requests per open (100–150 on some), queued six at a time over
  // HTTP/1.1. Now concurrent callers wait on the one request.
  const waveKeyInFlightRef = useRef(new Map());     // waveId -> Promise<CryptoKey|null>
  const versionKeyInFlightRef = useRef(new Map());  // `${waveId}:${v}` -> Promise<CryptoKey|null>
  const keyListInFlightRef = useRef(new Map());     // waveId -> Promise<keys[]|null>
  // Bumped whenever cached keys are dropped (sign-out, rotation,
  // invalidation), so work that was already in flight can't write a key back
  // into a cache that has just been cleared.
  const keyGenerationRef = useRef(0);
  // Batch 3C: waves this device has asked for a renewed key in, once each until it comes.
  const staleAskedRef = useRef(new Set());
  // The last status check that could not be answered: { reason }, a new object
  // each time, or null (CORTEX-SEC-012). It never changes what is known.
  const [statusProblem, setStatusProblem] = useState(null);
  // Only the newest check may say anything: an older answer may be for a token,
  // or a person, that is no longer the one signed in.
  const statusRunRef = useRef(0);
  const sessionRestoreAttempted = useRef(false);
  const restorePromiseRef = useRef(null);
  // The unlocked key, readable from checkE2EEStatus without re-creating it.
  // The gate that calls checkE2EEStatus unmounts whenever the app leaves its
  // shell for a full-page route (/about, /watch, /broadcast, /recording) and
  // re-checks when it comes back. With the key still in memory, that re-check
  // must not ask for the passphrase again (v2.114.1).
  const privateKeyRef = useRef(null);
  useEffect(() => { privateKeyRef.current = privateKey; }, [privateKey]);

  // Keys seen for other people (v2.143.0): { records, version, ready: Promise }.
  const keyRecordsRef = useRef(null);
  const keyRecordsSaveRef = useRef(Promise.resolve());
  const [keyChanges, setKeyChanges] = useState([]);  // [{ personId, changedAt, verificationLost }]
  // Bumped whenever the record changes, so fingerprint views re-read it (v2.149.0).
  const [keyRecordsTick, setKeyRecordsTick] = useState(0);
  // This person's identity (v2.150.0): { state, identityKey, fingerprint, seq,
  // createdAt, changedAt }. state: 'ok', 'none' (not made yet), 'stale' (from
  // before a reset: keep it or start a new one), 'elsewhere' (keys replaced on
  // another device), 'outdated' (this page holds keys the server no longer
  // has, v2.150.1), 'mismatch' (the statement served doesn't check), 'unknown'.
  const [myIdentity, setMyIdentity] = useState(null);
  // Sign-up's recovery key and fingerprint, still owed (2026-12): null not
  // known yet, 'owed', 'done', or 'unknown' when it couldn't be asked. Read
  // from the server after every unlock, never kept only in a screen's state,
  // so a reload or an outage can't let the app open without them.
  const [enrollment, setEnrollment] = useState(null);
  const myFingerprint = myIdentity?.fingerprint || null;
  // Who this device is, as format-2 seals name people: { userId, nodeName } (v2.149.0).
  const sealIdentityRef = useRef(null);
  // Statements of ping authors, checked once each (v2.150.0): userId -> Promise<Map seq -> statement>.
  const statementsRef = useRef(new Map());
  const statementsReadRef = useRef(new Map()); // when each was asked for
  // Across servers (v2.153.0): a wave's id on its own server, by local id;
  // people elsewhere, by `${userId}@${node}` -> Promise<info|null>; and the
  // wrapper check, defined below the lookups it uses.
  const originIdsRef = useRef(new Map());
  const remoteInfoRef = useRef(new Map());
  const checkWrapperRef = useRef(null);
  const remoteInfoFnRef = useRef(null);
  // Wave keys that trace to nobody: they open, and never seal (v2.185.8).
  const unprovenKeysRef = useRef(new WeakSet());
  // Signed pings (v2.151.0): pingId -> { status: 'signed'|'forged'|'replay', identityKey, authorId },
  // `${waveId}:${messageId}` -> the ping it first appeared as, and this
  // person's signing key, ready: Promise<{ privateKey, seq }|null>.
  const verdictsRef = useRef(new Map());
  const messageIdsRef = useRef(new Map());
  const signerRef = useRef(null);
  const [verdictTick, setVerdictTick] = useState(0);
  const verdictTimerRef = useRef(null);
  const rotationRunRef = useRef(null);
  // Waves this session has asked older key versions for (v2.145.4).
  const historyAskedRef = useRef(new Set());
  // Copies of wave keys that won't open (v2.185.12), by `${waveId}:${version}`:
  // the copy found bad, so that each ping doesn't try it again; what this
  // session has reported; the timers that ask, one request per wave; and what
  // the wave view shows.
  const badCopiesRef = useRef(new Map());
  const reportedCopiesRef = useRef(new Set());
  const askTimersRef = useRef(new Map());
  const [unreadableKeys, setUnreadableKeys] = useState([]);

  // Always-current token. saveToSessionCache reads this so the 'auto' duration
  // computes against the live JWT — the provider mounts on the login screen with
  // token=null, so closing over `token` directly would freeze it at null and
  // silently downgrade every first-login unlock to sessionStorage (cleared on
  // browser close), forcing a re-unlock no matter what session length was chosen.
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);

  // ============ Session Cache Helpers ============
  const saveToSessionCache = useCallback(async (privKey, pubKeyBase64, duration = 'auto') => {
    try {
      // Generate a session key and encrypt the private key
      const { key: sessionKey, keyBase64 } = await crypto.generateSessionKey();
      const jwkString = await crypto.exportPrivateKeyForSession(privKey);
      const encryptedData = await crypto.encryptForSession(jwkString, sessionKey);

      // 'auto': match the JWT session lifetime so E2EE stays unlocked as long as the user is logged in
      const durationMs = duration === 'auto'
        ? getSessionRemainingMs(tokenRef.current)
        : (REMEMBER_DURATIONS[duration] ?? 0);

      if (durationMs > 0) {
        // Use localStorage with expiry for persistent storage
        const expiryTime = Date.now() + durationMs;
        localStorage.setItem(PERSISTENT_KEY_STORAGE, keyBase64);
        localStorage.setItem(PERSISTENT_DATA_STORAGE, encryptedData);
        localStorage.setItem(PERSISTENT_PUBLIC_KEY, pubKeyBase64);
        localStorage.setItem(PERSISTENT_EXPIRY, expiryTime.toString());
        localStorage.setItem(PERSISTENT_DURATION, duration);
        // Clear sessionStorage to avoid confusion
        sessionStorage.removeItem(SESSION_KEY_STORAGE);
        sessionStorage.removeItem(SESSION_DATA_STORAGE);
        sessionStorage.removeItem(SESSION_PUBLIC_KEY);
        console.log(`E2EE: Saved to persistent cache (expires in ${duration})`);
      } else {
        // Use sessionStorage (clears when browser closes)
        sessionStorage.setItem(SESSION_KEY_STORAGE, keyBase64);
        sessionStorage.setItem(SESSION_DATA_STORAGE, encryptedData);
        sessionStorage.setItem(SESSION_PUBLIC_KEY, pubKeyBase64);
        // Clear localStorage to avoid confusion
        localStorage.removeItem(PERSISTENT_KEY_STORAGE);
        localStorage.removeItem(PERSISTENT_DATA_STORAGE);
        localStorage.removeItem(PERSISTENT_PUBLIC_KEY);
        localStorage.removeItem(PERSISTENT_EXPIRY);
        localStorage.removeItem(PERSISTENT_DURATION);
        console.log('E2EE: Saved to session cache');
      }
    } catch (err) {
      console.error('E2EE: Failed to save to cache:', err);
    }
  }, []);

  const restoreFromSessionCache = useCallback(async () => {
    try {
      // First, try localStorage (persistent cache with TTL)
      const persistentKeyBase64 = localStorage.getItem(PERSISTENT_KEY_STORAGE);
      const persistentData = localStorage.getItem(PERSISTENT_DATA_STORAGE);
      const persistentPubKey = localStorage.getItem(PERSISTENT_PUBLIC_KEY);
      const persistentExpiry = localStorage.getItem(PERSISTENT_EXPIRY);

      if (persistentKeyBase64 && persistentData && persistentPubKey && persistentExpiry) {
        const expiryTime = parseInt(persistentExpiry, 10);
        if (Date.now() < expiryTime) {
          // Not expired - restore from localStorage
          const sessionKey = await crypto.importSessionKey(persistentKeyBase64);
          const jwkString = await crypto.decryptFromSession(persistentData, sessionKey);
          const privKey = await crypto.importPrivateKeyFromSession(jwkString);
          const pubKey = await crypto.importPublicKey(persistentPubKey);

          console.log('E2EE: Restored from persistent cache');
          return { privateKey: privKey, publicKey: pubKey, publicKeyBase64: persistentPubKey };
        } else {
          // Expired - clear persistent cache
          console.log('E2EE: Persistent cache expired, clearing');
          localStorage.removeItem(PERSISTENT_KEY_STORAGE);
          localStorage.removeItem(PERSISTENT_DATA_STORAGE);
          localStorage.removeItem(PERSISTENT_PUBLIC_KEY);
          localStorage.removeItem(PERSISTENT_EXPIRY);
        }
      }

      // Fall back to sessionStorage
      const sessionKeyBase64 = sessionStorage.getItem(SESSION_KEY_STORAGE);
      const encryptedData = sessionStorage.getItem(SESSION_DATA_STORAGE);
      const pubKeyBase64 = sessionStorage.getItem(SESSION_PUBLIC_KEY);

      if (!sessionKeyBase64 || !encryptedData || !pubKeyBase64) {
        return null;
      }

      // Import session key and decrypt private key
      const sessionKey = await crypto.importSessionKey(sessionKeyBase64);
      const jwkString = await crypto.decryptFromSession(encryptedData, sessionKey);
      const privKey = await crypto.importPrivateKeyFromSession(jwkString);
      const pubKey = await crypto.importPublicKey(pubKeyBase64);

      console.log('E2EE: Restored from session cache');
      return { privateKey: privKey, publicKey: pubKey, publicKeyBase64: pubKeyBase64 };
    } catch (err) {
      console.error('E2EE: Failed to restore from cache:', err);
      clearSessionCache();
      return null;
    }
  }, []);

  const clearSessionCache = useCallback(() => {
    // Clear sessionStorage
    sessionStorage.removeItem(SESSION_KEY_STORAGE);
    sessionStorage.removeItem(SESSION_DATA_STORAGE);
    sessionStorage.removeItem(SESSION_PUBLIC_KEY);
    // Clear localStorage (persistent cache)
    localStorage.removeItem(PERSISTENT_KEY_STORAGE);
    localStorage.removeItem(PERSISTENT_DATA_STORAGE);
    localStorage.removeItem(PERSISTENT_PUBLIC_KEY);
    localStorage.removeItem(PERSISTENT_EXPIRY);
    localStorage.removeItem(PERSISTENT_DURATION);
  }, []);

  // Keep the persistent E2EE cache aligned with the live session when the user
  // chose "Until my session expires" ('auto'). The session slides forward as the
  // user stays active — without this the E2EE cache keeps its original (shorter)
  // expiry and forces a re-unlock while still logged in.
  useEffect(() => {
    if (!token) return;
    if (localStorage.getItem(PERSISTENT_DURATION) !== 'auto') return;
    if (!localStorage.getItem(PERSISTENT_KEY_STORAGE)) return;
    const remaining = getSessionRemainingMs(token);
    if (remaining > 0) {
      localStorage.setItem(PERSISTENT_EXPIRY, (Date.now() + remaining).toString());
    }
  }, [token]);

  // Fetch helper. Refreshes an expired access token and asks again.
  //
  // Requests about the recovery key and the fingerprint have a time limit
  // (2026-12): one that never answers used to hold the screen that depends on
  // it for good. Past the limit the request is cancelled and the call fails
  // with `code: 'TIMEOUT'`, which callers treat as "unknown", never as "it
  // failed": a write may have committed, so they read back before trying again.
  const fetchAPI = useCallback((path, options = {}) => {
    const { timeoutMs, ...rest } = options;
    const opts = { ...rest, headers: { 'Content-Type': 'application/json', ...rest.headers } };
    const ms = timeoutMs ?? (BOUNDED_PATHS.test(path) ? recoveryTimeoutMs() : 0);
    if (!ms) return refreshingFetch(`${API_URL}${path}`, opts, token);
    const controller = new AbortController();
    if (rest.signal) rest.signal.addEventListener('abort', () => controller.abort(), { once: true });
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error('The server did not answer in time.'), { code: 'TIMEOUT' }));
      }, ms);
    });
    return Promise.race([refreshingFetch(`${API_URL}${path}`, { ...opts, signal: controller.signal }, token), late])
      .finally(() => clearTimeout(timer));
  }, [API_URL, token]);

  // ============ E2EE Status Check ============
  const checkE2EEStatus = useCallback(async () => {
    if (!token) return;
    const run = ++statusRunRef.current;

    try {
      // First, try to restore from session cache (for page refreshes).
      // One restore per sign-in, and every check waits for it (v2.155.1). The
      // start-up token rotation re-runs this check while the first is still
      // asking the server about the remembered key; the second used to skip the
      // restore, find nothing unlocked and ask for the password, which on a
      // slow phone stayed up long enough to be typed into.
      if (!sessionRestoreAttempted.current) {
        sessionRestoreAttempted.current = true;
        restorePromiseRef.current = (async () => {
          let cached = await restoreFromSessionCache();
          // v2.150.1: the key remembered here may be from before a password
          // reset or a key replacement on another device. Using it went on
          // signing for keys the server no longer has, with errors that said
          // nothing about why. If the server definitely holds a different key,
          // forget this one and ask for the password. (Offline, keep it: the
          // app must still start on a bad connection.)
          if (cached) {
            try {
              const mine = await fetchAPI('/e2ee/keys/me');
              const body = await mine.json();
              const current = mine.ok ? body.publicKey : null;
              // Only a server that says so has no keys for this person: any
              // other 404 must not make this device forget a working one.
              if (statesNoKeys(mine.status, body) || (current && current !== cached.publicKeyBase64)) {
                console.warn('E2EE: the key remembered here is out of date; asking for the password');
                clearSessionCache();
                cached = null;
              }
            } catch { /* offline: keep it */ }
          }
          return cached;
        })();
      }
      if (restorePromiseRef.current) {
        const restoring = restorePromiseRef.current;
        const cached = await restoring;
        // Signed out (or signed in again) while restoring: not ours any more.
        if (restorePromiseRef.current !== restoring) return;
        // A key already in memory (unlocked, or replaced since) wins.
        if (cached && !privateKeyRef.current) {
          setPrivateKey(cached.privateKey);
          setPublicKey(cached.publicKey);
          setPublicKeyBase64(cached.publicKeyBase64);
          setE2eeStatus({ enabled: true });
          setStatusProblem(null);
          setNeedsPassphrase(false);
          setNeedsSetup(false);
          console.log('E2EE: Restored from session cache - no passphrase needed');
          return;
        }
      }

      // Already unlocked in this page's memory: nothing to ask.
      if (privateKeyRef.current) {
        setE2eeStatus(prev => prev || { enabled: true });
        setNeedsPassphrase(false);
        setNeedsSetup(false);
        return;
      }

      const answer = await askE2EEStatus(() => fetchAPI('/e2ee/status', { cache: 'no-store' }));
      // Superseded by a newer check, or signed out; or unlocked meanwhile.
      if (run !== statusRunRef.current || privateKeyRef.current) return;

      if (answer.state === 'unknown') {
        // Nothing is concluded (CORTEX-SEC-012): whatever was known stands,
        // and the gate offers to ask again.
        console.warn(`E2EE: the encryption check got no answer (${answer.reason})`);
        setStatusProblem({ reason: answer.reason });
        return;
      }
      const hasKeys = answer.state === 'keys';
      setStatusProblem(null);
      setE2eeStatus({ enabled: hasKeys, keyVersion: hasKeys ? answer.keyVersion : null });
      setNeedsPassphrase(hasKeys);
      setNeedsSetup(!hasKeys);
    } catch (err) {
      console.error('E2EE status check failed:', err);
      if (run === statusRunRef.current) setStatusProblem({ reason: 'error' });
    }
  }, [token, fetchAPI, restoreFromSessionCache, clearSessionCache]);

  // ============ E2EE Setup ============
  // { identity: true } makes your fingerprint with the recovery key, for a
  // setup that shows the person that key; automatic setup at registration
  // doesn't, so it leaves the fingerprint to IdentityPrompt (v2.150.0).
  // { enrollment: true } (sign-up, 2026-12): the recovery key and fingerprint
  // come after the keys, so the server records them as owed with the keys,
  // in the same request; see `enrollment`.
  const setupE2EE = useCallback(async (passphrase, createRecoveryKey = true, rememberDuration = 'auto', { identity = false, enrollment: owed = false } = {}) => {
    if (!token) throw new Error('Not authenticated');

    try {
      // Generate keys
      const { publicKey: pubKeyBase64, encryptedPrivateKey, salt, keyPair } = await crypto.setupUserE2EE(passphrase);

      // Register with server
      const res = await fetchAPI('/e2ee/keys/register', {
        method: 'POST',
        body: JSON.stringify({
          publicKey: pubKeyBase64,
          encryptedPrivateKey,
          salt,
          ...(owed ? { enrollmentPending: true } : {}),
        })
      });

      if (!res.ok) {
        const err = await res.json();
        if (err.code === 'KEYS_EXIST') {
          // The account has keys after all, and still has them: they are to be
          // unlocked, not made (CORTEX-SEC-012).
          setE2eeStatus({ enabled: true });
          setNeedsSetup(false);
          setNeedsPassphrase(true);
        }
        throw Object.assign(new Error(err.error || 'Failed to register keys'), { code: err.code });
      }

      // Generate and store recovery key if requested
      let recoveryKey = null;
      if (createRecoveryKey) {
        const recovery = await crypto.createRecoveryBackup(keyPair.privateKey);
        const recoveryRes = await fetchAPI('/e2ee/recovery/setup', {
          method: 'POST',
          body: JSON.stringify({
            encryptedPrivateKey: recovery.encryptedPrivateKey,
            recoverySalt: recovery.recoverySalt
          })
        });

        if (recoveryRes.ok) {
          recoveryKey = recovery.recoveryKey;  // Return to show user
        } else {
          console.warn('Recovery setup failed, but main keys are registered');
        }
      }

      // Your identity (v2.150.0), wrapped by the recovery key just made. After
      // a reset you may already have one: Settings offers to keep it.
      if (recoveryKey && identity) {
        try {
          await createIdentityRef.current?.({
            recoveryKey, isNewRecoveryKey: false,
            keys: { privateKey: keyPair.privateKey, publicKey: keyPair.publicKey, publicKeyBase64: pubKeyBase64 },
          });
        } catch (err) {
          if (err.code !== 'IDENTITY_EXISTS') console.warn('E2EE: identity not made at setup:', err.message);
        }
      }

      // Store keys in memory
      statusRunRef.current++; // a check still out asked before there were keys
      lockSaltRef.current = salt;
      setPrivateKey(keyPair.privateKey);
      setPublicKey(keyPair.publicKey);
      setPublicKeyBase64(pubKeyBase64);
      setNeedsSetup(false);
      setNeedsPassphrase(false);
      setE2eeStatus({ enabled: true });

      // Save to cache with specified duration
      await saveToSessionCache(keyPair.privateKey, pubKeyBase64, rememberDuration);

      return { success: true, recoveryKey };
    } catch (err) {
      console.error('E2EE setup error:', err);
      throw err;
    }
  }, [token, fetchAPI, saveToSessionCache]);

  // The account's key pair as the server has it, the private half locked. Not
  // getting it says nothing about a password, and must not be reported as a
  // wrong one (CORTEX-SEC-012).
  const fetchMyKeys = useCallback(async () => {
    let keys = null;
    try {
      const res = await fetchAPI('/e2ee/keys/me');
      if (res.ok) keys = await res.json();
    } catch { /* no answer, or not JSON */ }
    if (!keys?.encryptedPrivateKey || !keys.keyDerivationSalt || !keys.publicKey) {
      throw Object.assign(new Error("Your encryption keys couldn't be fetched just now. Nothing was changed. Please try again."), { code: 'KEYS_UNAVAILABLE' });
    }
    return keys;
  }, [fetchAPI]);

  // ============ Unlock with Passphrase ============
  const unlockE2EE = useCallback(async (passphrase, rememberDuration = 'auto') => {
    if (!token) throw new Error('Not authenticated');

    setIsUnlocking(true);
    setUnlockError(null);

    try {
      const keys = await fetchMyKeys();
      const { encryptedPrivateKey, keyDerivationSalt, publicKey: pubKeyBase64 } = keys;

      // Decrypt private key
      let privKey;
      try {
        privKey = await crypto.unlockPrivateKey(passphrase, encryptedPrivateKey, keyDerivationSalt);
      } catch {
        throw Object.assign(new Error('Incorrect password'), { code: 'WRONG_PASSWORD' });
      }
      const pubKey = await crypto.importPublicKey(pubKeyBase64);

      // Store in memory
      statusRunRef.current++;
      lockSaltRef.current = keyDerivationSalt;
      setPrivateKey(privKey);
      setPublicKey(pubKey);
      setPublicKeyBase64(pubKeyBase64);
      setNeedsPassphrase(false);
      setIsUnlocking(false);

      // Save to cache with specified duration
      await saveToSessionCache(privKey, pubKeyBase64, rememberDuration);

      return { success: true };
    } catch (err) {
      console.error('E2EE unlock error:', err);
      setUnlockError(err.message || 'Incorrect passphrase');
      setIsUnlocking(false);
      throw err;
    }
  }, [token, fetchMyKeys, saveToSessionCache]);

  // ============ Getting back in (batch B1) ============
  //
  // After a password reset the keys are still locked by the password from
  // before. Nothing is lost: the previous password or the recovery key opens
  // them. Three steps, so that nothing is in use before it has been checked and
  // the screen can say exactly where it got to:
  //   openKeys   opens the account's own pair, and changes nothing
  //   lockKeys   stores the same pair under another password
  //   adoptKeys  puts it to use here
  // None of them makes a key. Only material that holds the original works.

  /**
   * @param {{ password?: string, recoveryKey?: string }} with one of the two
   * @throws code KEYS_UNAVAILABLE (not asked, or no answer), WRONG_PASSWORD,
   *   WRONG_RECOVERY_KEY, NO_RECOVERY_KEY, or EARLIER_KEYS: it opened, but a
   *   pair that is no longer the account's.
   */
  const openKeys = useCallback(async ({ password, recoveryKey }) => {
    const keys = await fetchMyKeys();
    // `lockSalt`: the lock these keys were read under, named when relocking
    // so that a lock stored meanwhile elsewhere isn't silently replaced.
    const opened = async (privKey) => ({ privateKey: privKey, publicKey: await crypto.importPublicKey(keys.publicKey), publicKeyBase64: keys.publicKey, lockSalt: keys.keyDerivationSalt });
    const belongs = async (privKey) => (await crypto.publicKeyOf(privKey)) === keys.publicKey;
    const earlier = () => Object.assign(new Error('That opened an earlier set of your encryption keys, not the one in use now. Nothing was changed. Keep it: it may still be needed for old messages.'), { code: 'EARLIER_KEYS' });

    if (recoveryKey === undefined) {
      const privKey = await crypto.unlockPrivateKey(password, keys.encryptedPrivateKey, keys.keyDerivationSalt).catch(() => {
        throw Object.assign(new Error("That password doesn't open your encryption keys."), { code: 'WRONG_PASSWORD' });
      });
      if (!(await belongs(privKey))) throw earlier();
      return opened(privKey);
    }

    let recovery = null;
    let missing = false;
    try {
      const res = await fetchAPI('/e2ee/recovery');
      const body = await res.json();
      if (res.ok && body.encryptedPrivateKey && body.recoverySalt) recovery = body;
      missing = res.status === 404 && body.error === 'No recovery key configured';
    } catch { /* no answer, or not JSON */ }
    if (missing) throw Object.assign(new Error('This account has no recovery key.'), { code: 'NO_RECOVERY_KEY' });
    if (!recovery) throw Object.assign(new Error("Your recovery information couldn't be fetched just now. Nothing was changed. Please try again."), { code: 'KEYS_UNAVAILABLE' });

    // A replacement recovery key not yet confirmed is tried too (v2.146.1): the
    // person may hold either. Opening the pair in use with it is its receipt.
    let sawEarlier = false;
    for (const box of [recovery, recovery.pending]) {
      if (!box?.encryptedPrivateKey) continue;
      const privKey = await crypto.recoverPrivateKey(recoveryKey, box.encryptedPrivateKey, box.recoverySalt).catch(() => null);
      if (!privKey) continue;
      if (!(await belongs(privKey))) { sawEarlier = true; continue; }
      // The receipt names the waiting wrap this key opened (2026-12): if a
      // newer renewal replaced it meanwhile, nothing is put in place. Its
      // failure doesn't fail getting back in.
      if (box === recovery.pending) await fetchAPI('/e2ee/recovery/confirm', { method: 'POST', body: JSON.stringify({ revision: box.revision }) }).catch(() => {});
      return opened(privKey);
    }
    if (sawEarlier) throw earlier();
    throw Object.assign(new Error("That recovery key doesn't open your encryption keys. Check it for typing mistakes."), { code: 'WRONG_RECOVERY_KEY' });
  }, [fetchMyKeys, fetchAPI]);

  /**
   * Store the same key pair locked with another password. The old lock works
   * until this succeeds.
   *
   * Only a stored lock read back is reported as stored (2026-12, Codex on
   * 21ae8ea): when the answer is a refusal or never comes, what the server
   * holds is read and compared. Resolves when this password opens the stored
   * lock; otherwise throws with a code that says only what is known:
   *   KEYS_CHANGED      the pair itself was replaced elsewhere
   *   LOCK_NOT_STORED   the server refused it, and the lock opened a moment
   *                     ago still stands
   *   LOCK_CHANGED      locked again elsewhere with something else
   *                     (`currentSalt` names that lock, for trying again)
   *   LOCK_UNCONFIRMED  no answer either way; nothing is claimed
   *
   * The old lock read back after a write that got no answer (none, a 5xx or a
   * page from something in between) proves nothing: the write may still be on
   * its way and commit after the read. Only a refusal from the server itself
   * says it didn't and won't (Codex B1). A different lock read back does: the
   * write names the lock it replaces, so it can no longer commit.
   *
   * A refusal settles only its own request (Codex B1, round 2). Every write
   * left without an answer is remembered with the lock it names
   * (`unsettledLocksRef`), and while one naming the lock read back might still
   * commit, a later refusal is still "couldn't confirm". One is settled when
   * the stored lock is no longer the one it names (then it can't commit) or
   * is its own (it did).
   *
   * Nor is a lock read back a success while a write still on its way can
   * replace it (Codex B1, round 3): a retry with another passphrase opens the
   * lock it read, and an earlier write naming that lock then lands. Every
   * conclusion waits until no such write is left. A lock that turns out to be
   * an earlier try's from here is said as such (LOCK_EARLIER_TRY).
   */
  const lockKeys = useCallback(async (opened, password) => {
    const unsettled = unsettledLocksRef.current;
    let landedEarlier = false; // the stored lock is an earlier unanswered try's from here
    const settleAgainst = (storedSalt) => {
      for (let i = unsettled.length - 1; i >= 0; i--) {
        const w = unsettled[i];
        if (w.salt === storedSalt && w.salt !== salt) landedEarlier = true;
        if (w.salt === storedSalt || (w.expectedSalt && w.expectedSalt !== storedSalt)) unsettled.splice(i, 1);
      }
    };
    const { encryptedPrivateKey, salt } = await crypto.reencryptPrivateKey(opened.privateKey, password);
    // Before it replaces the only lock there is: it opens, and opens the same pair.
    const check = await crypto.unlockPrivateKey(password, encryptedPrivateKey, salt);
    if ((await crypto.publicKeyOf(check)) !== opened.publicKeyBase64) throw new Error('The new lock could not be checked. Nothing was stored.');
    const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
    let res = null; let body = null;
    try {
      res = await fetchAPI('/e2ee/keys/update', {
        method: 'POST',
        body: JSON.stringify({ encryptedPrivateKey, salt, publicKey: opened.publicKeyBase64, ...(opened.lockSalt ? { expectedSalt: opened.lockSalt } : {}) })
      });
      body = await res.json().catch(() => null);
    } catch { /* no answer: read back below */ }
    // Stored only when the server says so; a page from something in between isn't that.
    if (res?.ok && body?.success === true) { lockSaltRef.current = salt; settleAgainst(salt); return; }
    if (body?.code === 'KEYS_CHANGED') throw fail('KEYS_CHANGED', body.error);
    // The server's own refusal (a 4xx with its JSON error): this write was
    // not stored and never will be. Anything else may yet commit.
    const refused = !!res && res.status >= 400 && res.status < 500 && res.status !== 408
      && body !== null && typeof body === 'object' && typeof body.error === 'string';
    if (!refused) unsettled.push({ expectedSalt: opened.lockSalt || null, salt });

    let now = null;
    try {
      const r = await fetchAPI('/e2ee/keys/me', { timeoutMs: recoveryTimeoutMs() });
      if (r.ok) now = await r.json();
    } catch { /* no answer */ }
    if (!now?.publicKey || !now.keyDerivationSalt) {
      throw fail('LOCK_UNCONFIRMED', "Couldn't confirm whether your keys were locked with it: the connection may have dropped. Try again.");
    }
    if (now.publicKey !== opened.publicKeyBase64) throw fail('KEYS_CHANGED', 'Your encryption keys were changed on another device. Nothing was stored; reload the app.');
    settleAgainst(now.keyDerivationSalt);
    // An earlier write from here, still on its way, that can replace what was
    // just read: nothing read now is an outcome yet. (This request's own write
    // locks with this same password, so it can't turn a yes into a no.)
    if (unsettled.some(w => w.salt !== salt && (!w.expectedSalt || w.expectedSalt === now.keyDerivationSalt))) {
      throw fail('LOCK_UNCONFIRMED', "Couldn't confirm whether your keys were locked with it: an earlier try may still be on its way. Try again.");
    }
    if (now.keyDerivationSalt === salt) { lockSaltRef.current = salt; return; } // ours, its answer lost
    // Locked meanwhile, perhaps on another device, with this same password.
    const opensWithThis = await crypto.unlockPrivateKey(password, now.encryptedPrivateKey, now.keyDerivationSalt)
      .then(k => crypto.publicKeyOf(k)).catch(() => null);
    if (opensWithThis === opened.publicKeyBase64) { lockSaltRef.current = now.keyDerivationSalt; return; }
    if (opened.lockSalt && now.keyDerivationSalt === opened.lockSalt) {
      // This request's refusal says nothing of an earlier one still on its way.
      if (!refused || unsettled.some(w => w.expectedSalt === opened.lockSalt || !w.expectedSalt)) throw fail('LOCK_UNCONFIRMED', "Couldn't confirm whether your keys were locked with it: the request may still be on its way. Try again.");
      throw fail('LOCK_NOT_STORED', body?.error || "Your keys couldn't be locked with it just now. Nothing was stored.");
    }
    // Without a named lock the write could replace any lock, so a different one
    // read back proves nothing either.
    if (!opened.lockSalt && !refused) throw fail('LOCK_UNCONFIRMED', "Couldn't confirm whether your keys were locked with it. Try again.");
    if (landedEarlier) throw fail('LOCK_EARLIER_TRY', 'Your encryption keys were locked with what you entered on an earlier try here, not with this.', { currentSalt: now.keyDerivationSalt });
    throw fail('LOCK_CHANGED', 'Your encryption keys were locked again on another device meanwhile, with a different password or passphrase. Nothing was stored here.', { currentSalt: now.keyDerivationSalt });
  }, [fetchAPI]);

  /** Use an opened key pair on this device from now on. */
  const adoptKeys = useCallback(async (opened, rememberDuration = 'auto') => {
    statusRunRef.current++;
    setPrivateKey(opened.privateKey);
    setPublicKey(opened.publicKey);
    setPublicKeyBase64(opened.publicKeyBase64);
    setE2eeStatus(prev => prev || { enabled: true });
    setNeedsPassphrase(false);
    await saveToSessionCache(opened.privateKey, opened.publicKeyBase64, rememberDuration);
  }, [saveToSessionCache]);

  /**
   * Whether this is the account's sign-in password now, as the server says. It
   * is asked before the keys are locked with it, so a typo can't become the lock.
   * @returns {Promise<boolean>} throws when the server didn't say
   */
  const isLoginPassword = useCallback(async (password) => {
    // Refreshes an expired sign-in first. The question itself is asked once: a
    // wrong password is answered 401 too, and must not look like an old token.
    const ready = await fetchAPI('/e2ee/status', { cache: 'no-store' });
    let res = null;
    let body = null;
    if (ready.ok) {
      try {
        res = await fetch(`${API_URL}/auth/step-up`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${storage.getToken() || token}` },
          body: JSON.stringify({ password }),
        });
        body = await res.json();
      } catch { /* no answer */ }
    }
    if (res?.ok && body?.stepUpToken) return true;
    if (res?.status === 401 && body?.error === 'Incorrect password') return false;
    throw Object.assign(new Error(res?.status === 429 && body?.error ? body.error : "Your password couldn't be checked just now. Please try again."), { code: 'NOT_CHECKED' });
  }, [API_URL, fetchAPI, token]);

  // Re-encrypt private key with new password (used after password change).
  //
  // It names the lock it replaces (Codex B2), like recovery does: the lock as
  // stored now, but only once it is known to be the one this device stands
  // behind, because it opens with the password just replaced or is the very
  // lock this device unlocked. A lock that opens with the new password already
  // is done. Any other lock was made elsewhere meanwhile and is not replaced.
  const reencryptWithPassword = useCallback(async (newPassword, { currentPassword = null } = {}) => {
    if (!token) throw new Error('Not authenticated');
    if (!privateKey) throw new Error('E2EE not unlocked');

    try {
      const keys = await fetchMyKeys();
      if (keys.publicKey !== publicKeyBase64) {
        throw Object.assign(new Error('Your encryption keys were changed on another device. Nothing was stored; reload the app.'), { code: 'KEYS_CHANGED' });
      }
      const opensWith = (pw) => crypto.unlockPrivateKey(pw, keys.encryptedPrivateKey, keys.keyDerivationSalt)
        .then(k => crypto.publicKeyOf(k)).then(pub => pub === publicKeyBase64).catch(() => false);
      if (await opensWith(newPassword)) {
        lockSaltRef.current = keys.keyDerivationSalt;
        await saveToSessionCache(privateKey, publicKeyBase64);
        return { success: true };
      }
      const ours = keys.keyDerivationSalt === lockSaltRef.current || (currentPassword && await opensWith(currentPassword));
      if (!ours) {
        // Not necessarily another device: it may be an older passphrase this
        // device can't check (keys restored from its cache). Say only what is known.
        throw Object.assign(new Error("Your encryption keys are locked with a password or passphrase this device couldn't check, so they were left as they are and still open with it."), { code: 'LOCK_UNVERIFIED', currentSalt: keys.keyDerivationSalt });
      }
      await lockKeys({ privateKey, publicKeyBase64, lockSalt: keys.keyDerivationSalt }, newPassword);

      // Update session cache with new encryption
      await saveToSessionCache(privateKey, publicKeyBase64);

      console.log('E2EE: Private key re-encrypted with new password');
      return { success: true };
    } catch (err) {
      console.error('E2EE re-encryption error:', err);
      throw err;
    }
  }, [token, privateKey, publicKeyBase64, lockKeys, fetchMyKeys, saveToSessionCache]);

  // ============ Wave Key Management ============

  // Request a wave key from other participants (v2.47.3 — redistribution)
  // Called when this user has lost their wave key (e.g. after an E2EE reset).
  // Silent — callers should treat the wave as temporarily unreadable while pending.
  // Resolves true once the request is made (Batch 3C: callers that ask once
  // ask again after a failure).
  const requestWaveKey = useCallback(async (waveId) => {
    if (!token) return false;
    try {
      const res = await fetchAPI(`/waves/${waveId}/key-request`, { method: 'POST' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        console.warn(`Wave key request failed for ${waveId}:`, err.error);
        return false;
      }
      console.log(`E2EE: Wave key requested for ${waveId}`);
      return true;
    } catch (err) {
      console.warn('Wave key request error:', err);
      return false;
    }
  }, [token, fetchAPI]);

  /**
   * Who this device is in a format-2 seal (v2.149.0): its person's id and the
   * server's name. Asked once, and only when a format-2 seal turns up.
   */
  const getSealIdentity = useCallback(() => {
    if (!sealIdentityRef.current) {
      sealIdentityRef.current = (async () => {
        const res = await fetchAPI('/e2ee/status');
        if (!res.ok) throw new Error('E2EE status unavailable');
        const { userId, nodeName } = await res.json();
        if (!userId) throw new Error('E2EE status has no user');
        return { userId, nodeName: nodeName || null };
      })();
      sealIdentityRef.current.catch(() => { sealIdentityRef.current = null; });
    }
    return sealIdentityRef.current;
  }, [fetchAPI]);

  /**
   * Open a wrapped wave key of either format. Format 2 is bound to the wave,
   * the key version and this person (crypto.js); phase 1 has no encrypted
   * copies of other servers' waves, so the wave here is the origin.
   */
  const unwrapWaveKey = useCallback(async (waveId, row, keyVersion) => {
    const [encKeyBase64, nonceBase64] = row.encryptedWaveKey.split(':');
    const senderPubKey = await crypto.importPublicKey(row.senderPublicKey)
      .catch((err) => { throw Object.assign(new Error("This wave key names no usable sender's key", { cause: err }), { code: 'KEY_UNREADABLE' }); });
    if (row.format !== 2) {
      // From before keys were bound (v2.153.0), and not checked at all until
      // v2.185.8 [SECURITY] (NEON-009): a server could hand over a key of its
      // own making as an old one, and read what was sealed with it. One made by
      // this keypair is this person's. Any other must trace to whoever the
      // server says wrapped it. One that doesn't still opens what was sealed
      // with it, so no history is lost, and seals nothing (refuseStaleSeal).
      const key = await crypto.decryptWaveKey(encKeyBase64, nonceBase64, senderPubKey, privateKey);
      const proven = row.senderPublicKey === publicKeyBase64
        || (!!row.senderUserId && await checkWrapperRef.current(row).then(() => true, () => false));
      if (!proven) unprovenKeysRef.current.add(key);
      return key;
    }
    // v2.153.0: bound to the wave's id on its own server, and the wrapper's
    // key must be one their fingerprint signed.
    if (row.originWaveId) originIdsRef.current.set(waveId, row.originWaveId);
    const origin = row.originWaveId || originIdsRef.current.get(waveId) || waveId;
    let unsure = null;
    if (checkWrapperRef.current) await checkWrapperRef.current(row).catch((err) => { if (err.code) throw err; unsure = err; });
    const me = await getSealIdentity();
    const context = crypto.waveKeyContext(origin, keyVersion, crypto.personAddress(me.userId, me.nodeName));
    const key = await crypto.decryptWaveKey(encKeyBase64, nonceBase64, senderPubKey, privateKey, { format: 2, context });
    // Who wrapped it can't be told just now, so it isn't used. One that doesn't
    // open is no use whoever wrapped it, and said so above (v2.185.12).
    if (unsure) throw unsure;
    return key;
  }, [privateKey, publicKeyBase64, getSealIdentity]);

  // ============ A copy that won't open (v2.185.12) ============
  // docs/federated-e2ee/03-unreadable-keys.md. The server can't tell, and never
  // writes over a key, so this device says which copy won't open, tries what
  // others offer in its place, and says which one opened.

  /** What was found bad was found with a keypair that is gone. */
  const forgetBadCopies = useCallback(() => {
    badCopiesRef.current.clear();
    reportedCopiesRef.current.clear();
    for (const timer of askTimersRef.current.values()) clearTimeout(timer);
    askTimersRef.current.clear();
    setUnreadableKeys([]);
  }, []);

  const setUnreadable = useCallback((id, on) => {
    setUnreadableKeys(prev => (prev.includes(id) === on ? prev : on ? [...prev, id] : prev.filter(x => x !== id)));
  }, []);

  /**
   * Does an offered key open what was sealed with that version? Whoever offers
   * a key can also have said something with it, so their own ping counts only
   * if nobody else wrote any, or if they could give the wave a new key anyway
   * (its owner and moderators). Without that, one member's rubbish would be
   * the only thing to try a good key on, and would keep it out.
   */
  const opensWhatWasSealed = useCallback(async (waveId, waveKey, samples, offer) => {
    // Nothing sealed with it yet. If this one failed on something that has
    // expired or been deleted since, it is still the wrong one.
    if (!samples?.length) return offer.state !== 'tried';
    const me = await getSealIdentity();
    const giver = `${offer.senderUserId}@${offer.senderNode && offer.senderNode !== me.nodeName ? offer.senderNode : ''}`;
    // A ping by whoever offers it proves nothing, unless nobody else wrote any.
    const others = samples.filter(p => `${p.authorId}@${p.authorNode && p.authorNode !== me.nodeName ? p.authorNode : ''}` !== giver);
    for (const p of others.length && !offer.giverMayRenew ? others : samples) {
      try {
        if (p.format === 2) {
          const elsewhere = p.authorNode ? await remoteInfoFnRef.current(p.authorId, p.authorNode).catch(() => null) : null;
          const authorServer = p.authorNode ? (elsewhere?.sealNodeName || p.authorNode) : me.nodeName;
          await crypto.openSignedPing(p.content, p.nonce, waveKey, {
            originWaveId: originIdsRef.current.get(waveId) || waveId, authorAddress: crypto.personAddress(p.authorId, authorServer) });
        } else await crypto.decryptPing(p.content, p.nonce, waveKey);
        return true;
      } catch { /* not this one */ }
    }
    return false;
  }, [getSealIdentity]);

  /** Ask for what is reported, once for all versions found bad together. */
  const askForNewCopy = useCallback((waveId) => {
    clearTimeout(askTimersRef.current.get(waveId));
    askTimersRef.current.set(waveId, setTimeout(() => { askTimersRef.current.delete(waveId); requestWaveKey(waveId); }, 400));
  }, [requestWaveKey]);

  /** The key from an offer that opens, now this person's copy; or null, with the bad copy reported. */
  const replaceBadCopy = useCallback(async (waveId, row, keyVersion, bad) => {
    const id = `${waveId}:${keyVersion}`;
    let askAgain = false;
    if (row.reported) {
      const res = await fetchAPI(`/waves/${waveId}/key-offers`).catch(() => null);
      // Not known what was offered (offline, or a hidden wave's PIN not given yet): looked up again next time.
      if (!res?.ok) throw new Error("Couldn't see what was offered");
      const { offers = [], samples = {}, originWaveId = null } = await res.json();
      if (originWaveId) originIdsRef.current.set(waveId, originWaveId);
      for (const offer of offers) {
        if (offer.keyVersion !== keyVersion || offer.format !== 2) continue;
        const answer = (body) => fetchAPI(`/waves/${waveId}/key-offers/${offer.id}`, { method: 'POST', body: JSON.stringify(body) });
        // No use, or not now. Said to the server, so that it holds no place a
        // good one needs, and the others are asked again, once for each offer.
        const setAside = async (later) => {
          // Already known; and not being able to check it now doesn't undo that it failed.
          if (later && (offer.state === later || offer.state === 'tried')) return;
          const res = await answer({ accept: false, later }).catch(() => null);
          if (res?.ok && (await res.json()).first) askAgain = true;
        };
        let waveKey;
        try {
          waveKey = await unwrapWaveKey(waveId, { ...offer, originWaveId }, keyVersion);
        } catch (err) {
          if (isBadCopy(err)) await setAside();
          else { bad.recheck = Date.now() + 30000; await setAside('unchecked'); }
          continue;
        }
        if (!(await opensWhatWasSealed(waveId, waveKey, samples[keyVersion], offer))) { await setAside('tried'); continue; }
        const res = await answer({ accept: true }).catch(() => null);
        // No answer: it may be in place already. It opens either way, and the
        // next time this device looks, it finds it there or takes it again.
        if (res && !res.ok) continue;
        console.log(`E2EE: a copy of the key for ${waveId} (version ${keyVersion}) that wouldn't open was replaced`);
        return waveKey;
      }
    }
    const first = !reportedCopiesRef.current.has(id);
    if (first) {
      reportedCopiesRef.current.add(id);
      const res = await fetchAPI(`/waves/${waveId}/key/unreadable`, {
        method: 'POST', body: JSON.stringify({ publicKey: publicKeyBase64, keys: [{ keyVersion, encryptedWaveKey: row.encryptedWaveKey }] }),
      }).catch(() => null);
      if (!res?.ok) reportedCopiesRef.current.delete(id);
      if (!res || res.status >= 500) throw new Error("The server couldn't be told"); // tried again next time
      if (!res.ok) return null; // not this device's to say (KEYS_CHANGED)
    }
    if (first || askAgain) askForNewCopy(waveId);
    return null;
  }, [fetchAPI, unwrapWaveKey, opensWhatWasSealed, askForNewCopy, publicKeyBase64]);

  /** Open this person's own copy of a key, or see to getting another. */
  const openOwnCopy = useCallback(async (waveId, row, keyVersion) => {
    const id = `${waveId}:${keyVersion}`;
    const known = badCopiesRef.current.get(id);
    if (known?.copy === row.encryptedWaveKey && !(known.recheck < Date.now())) {
      const key = await known.work.catch(() => null);
      if (key) return key;
      throw keyUnreadable();
    }
    const generation = keyGenerationRef.current;
    let key;
    try {
      key = await unwrapWaveKey(waveId, row, keyVersion);
    } catch (err) {
      if (!isBadCopy(err)) throw err;
      console.warn(`E2EE: the key for ${waveId} (version ${keyVersion}) can't be used:`, err.message);
      // Found by two at once: one of them sees to it.
      let bad = badCopiesRef.current.get(id);
      if (bad?.copy !== row.encryptedWaveKey || bad.recheck < Date.now()) {
        bad = { copy: row.encryptedWaveKey };
        bad.work = replaceBadCopy(waveId, row, keyVersion, bad);
        badCopiesRef.current.set(id, bad);
      }
      const found = await bad.work.catch(() => { if (badCopiesRef.current.get(id) === bad) badCopiesRef.current.delete(id); return null; });
      if (generation === keyGenerationRef.current) setUnreadable(id, !found); // not after signing out
      if (found) return found;
      throw keyUnreadable();
    }
    setUnreadable(id, false);
    if (row.reported) {
      // It opens after all (reported by a device that couldn't check it then).
      fetchAPI(`/waves/${waveId}/key/unreadable`, {
        method: 'POST', body: JSON.stringify({ readable: true, publicKey: publicKeyBase64, keys: [{ keyVersion, encryptedWaveKey: row.encryptedWaveKey }] }),
      }).catch(() => {});
    }
    return key;
  }, [unwrapWaveKey, replaceBadCopy, setUnreadable, fetchAPI, publicKeyBase64]);

  const hasUnreadableKey = useCallback((waveId) => unreadableKeys.some(id => id.startsWith(`${waveId}:`)), [unreadableKeys]);

  const getWaveKey = useCallback(async (waveId) => {
    // Check cache first
    const cached = waveKeyCacheRef.current.get(waveId);
    if (cached) {
      return cached.waveKey;
    }

    if (!privateKey) {
      throw new Error('E2EE not unlocked');
    }

    const pending = waveKeyInFlightRef.current.get(waveId);
    if (pending) return pending;
    const generation = keyGenerationRef.current;
    const work = (async () => {
      try {
        // Fetch from server
        const res = await fetchAPI(`/waves/${waveId}/key`);

        if (!res.ok) {
          if (res.status === 404) {
            // Encrypted wave but no key for this user — trigger redistribution from other participants
            requestWaveKey(waveId);
            return null;  // Temporarily unreadable; wave_key_granted WS event triggers reload
          }
          const err = await res.json();
          throw new Error(err.error || 'Failed to fetch wave key');
        }

        const { encrypted, encryptedWaveKey, senderPublicKey, keyVersion, format, originWaveId, senderUserId, senderNode, currentKeyVersion, reported } = await res.json();

        if (!encrypted) {
          return null;  // Wave not encrypted
        }
        if (originWaveId) originIdsRef.current.set(waveId, originWaveId);

        // The stored key is "encryptedKey:nonce", wrapped by senderPublicKey.
        const waveKey = await openOwnCopy(waveId, { encryptedWaveKey, senderPublicKey, format, originWaveId, senderUserId, senderNode, reported }, keyVersion);

        // Cache it (with LRU eviction) — unless the cache was cleared meanwhile
        if (generation === keyGenerationRef.current) {
          if (waveKeyCacheRef.current.size >= WAVE_KEY_CACHE_MAX) {
            const firstKey = waveKeyCacheRef.current.keys().next().value;
            waveKeyCacheRef.current.delete(firstKey);
          }
          // Batch 3C: and the wave's current version, which may be newer than
          // any held (left out of a renewal): such a key opens, never seals.
          waveKeyCacheRef.current.set(waveId, { waveKey, version: keyVersion, current: currentKeyVersion || keyVersion });
        }

        return waveKey;
      } catch (err) {
        console.error('Get wave key error:', err);
        throw err;
      }
    })();
    waveKeyInFlightRef.current.set(waveId, work);
    work.finally(() => {
      if (waveKeyInFlightRef.current.get(waveId) === work) waveKeyInFlightRef.current.delete(waveId);
    }).catch(() => {}); // the caller handles the rejection; this chain must not
    return work;
  }, [privateKey, fetchAPI, requestWaveKey, openOwnCopy]);

  /**
   * The key for one specific version of a wave's key (v2.117.2).
   *
   * Every ping carries the key version it was encrypted under, so this is the
   * path nearly every decrypt takes. One /keys/all request per wave is shared
   * by everyone waiting on it, and each version is unwrapped once.
   * Resolves null when the server has no such version, and the caller falls
   * back to the current key, as before.
   */
  const getVersionedWaveKey = useCallback((waveId, keyVersion) => {
    const id = `${waveId}:${keyVersion}`;
    const pending = versionKeyInFlightRef.current.get(id);
    if (pending) return pending;
    const generation = keyGenerationRef.current;
    const work = (async () => {
      let list = keyListInFlightRef.current.get(waveId);
      if (!list) {
        list = (async () => {
          const res = await fetchAPI(`/waves/${waveId}/keys/all`);
          if (!res.ok) return null;
          const body = await res.json();
          if (body.originWaveId) originIdsRef.current.set(waveId, body.originWaveId);
          return body.keys || [];
        })();
        keyListInFlightRef.current.set(waveId, list);
        list.finally(() => {
          if (keyListInFlightRef.current.get(waveId) === list) keyListInFlightRef.current.delete(waveId);
        }).catch(() => {});
      }
      const keys = await list;
      const versionKey = keys?.find(k => k.keyVersion === keyVersion);
      if (!versionKey) return null;
      const waveKey = await openOwnCopy(waveId, versionKey, keyVersion);
      if (generation === keyGenerationRef.current) {
        waveKeyCacheRef.current.set(id, { waveKey, version: keyVersion });
      }
      return waveKey;
    })();
    versionKeyInFlightRef.current.set(id, work);
    work.finally(() => {
      if (versionKeyInFlightRef.current.get(id) === work) versionKeyInFlightRef.current.delete(id);
    }).catch(() => {});
    return work;
  }, [fetchAPI, openOwnCopy]);

  // ============ Keys seen (v2.143.0) ============

  const loadKeyRecords = useCallback(() => {
    if (!privateKey || !publicKey) return Promise.resolve(null);
    if (keyRecordsRef.current?.ready) return keyRecordsRef.current.ready;
    const state = { records: emptyKeyRecords(), version: 0, ready: null };
    keyRecordsRef.current = state;
    state.ready = (async () => {
      try {
        const res = await fetchAPI('/e2ee/key-records');
        if (res.ok) {
          const data = await res.json();
          state.version = data.version || 0;
          if (data.encryptedData && data.nonce) {
            try {
              state.records = await crypto.decryptKeyRecords(data.encryptedData, data.nonce, privateKey, publicKey);
            } catch {
              // Made under an earlier keypair (an E2EE reset): start again over it.
              state.records = emptyKeyRecords();
            }
          }
        } else { state.failed = true; }
      } catch (err) {
        state.failed = true;
        console.warn('E2EE: key records unavailable:', err.message);
      }
      // Not read is not empty (v2.185.8): say so, and ask again next time.
      if (state.failed && keyRecordsRef.current === state) keyRecordsRef.current = null;
      if (keyRecordsRef.current === state) {
        setKeyChanges(unacknowledgedChanges(state.records));
        setKeyRecordsTick(t => t + 1);
      }
      return state;
    })();
    return state.ready;
  }, [privateKey, publicKey, fetchAPI]);

  // Saves one at a time; another device saving meanwhile is merged, not lost.
  const saveKeyRecords = useCallback((state) => {
    const run = keyRecordsSaveRef.current.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const { encryptedData, nonce } = await crypto.encryptKeyRecords(state.records, privateKey, publicKey);
        const res = await fetchAPI('/e2ee/key-records', {
          method: 'PUT',
          body: JSON.stringify({ encryptedData, nonce, expectedVersion: state.version }),
        });
        if (res.ok) { state.version = (await res.json()).version; return; }
        if (res.status !== 409) throw new Error(`key records save failed (${res.status})`);
        const theirs = await res.json();
        state.version = theirs.version || 0;
        try {
          state.records = mergeKeyRecords(state.records, await crypto.decryptKeyRecords(theirs.encryptedData, theirs.nonce, privateKey, publicKey));
          setKeyRecordsTick(t => t + 1);
        } catch { /* theirs is unreadable to this key; ours replaces it */ }
      }
    }).catch(err => console.warn('E2EE:', err.message));
    keyRecordsSaveRef.current = run;
    return run;
  }, [privateKey, publicKey, fetchAPI]);

  // Put a changed record in place: shown at once, saved behind.
  const applyRecords = useCallback((state, records) => {
    if (!state || records === state.records) return;
    state.records = records;
    setKeyRecordsTick(t => t + 1);
    setKeyChanges(unacknowledgedChanges(records));
    saveKeyRecords(state);
  }, [saveKeyRecords]);

  /**
   * Look someone's keys up and judge them (v2.150.0). Someone with an identity
   * must come with a statement, signed by it, naming the key served, no older
   * than one seen: anything else is 'unsigned', which their own device never
   * makes, so it is flagged and they are given no wave key (Jared,
   * 2026-11-24). Someone without an identity yet ('legacy', an app from
   * before v2.150.0) is judged by key as before: a change is flagged and
   * still used (2026-11-20).
   * @returns {Promise<{ publicKey, identityKey, statement, verdict: 'ok'|'legacy'|'unsigned' }|null>}
   */
  /**
   * Someone on another server, through this server (v2.153.0): their keys,
   * statements and the name their server uses in seals. One request per
   * person per session unless `fresh`.
   */
  const remoteInfo = useCallback((userId, nodeName, { fresh = false } = {}) => {
    const id = `${userId}@${nodeName}`;
    if (!fresh && remoteInfoRef.current.has(id)) return remoteInfoRef.current.get(id);
    const p = (async () => {
      const res = await fetchAPI(`/e2ee/keys/remote?node=${encodeURIComponent(nodeName)}&userId=${encodeURIComponent(userId)}`);
      return res.ok ? res.json() : null;
    })();
    remoteInfoRef.current.set(id, p);
    p.catch(() => remoteInfoRef.current.delete(id));
    return p;
  }, [fetchAPI]);
  remoteInfoFnRef.current = remoteInfo;

  /** Someone elsewhere replaced their keys (v2.185.12): what is remembered of theirs is out of date. */
  const forgetRemoteKeys = useCallback((userId, nodeName) => { remoteInfoRef.current.delete(`${userId}@${nodeName}`); }, []);

  const inspectKey = useCallback(async (userId, nodeName = null) => {
    let body;
    if (nodeName) {
      body = await remoteInfo(userId, nodeName, { fresh: true });
      if (!body) return null;
    } else {
      const res = await fetchAPI(`/e2ee/keys/user/${encodeURIComponent(userId)}`);
      if (!res.ok) return null;
      body = await res.json();
    }
    const { publicKey: theirKey, identityKey = null, statement = null, sealNodeName = null } = body;
    if (!theirKey) return null;
    // Records of people elsewhere are kept per address, so a statement
    // can't stand in for someone on another server (02-identity-keys.md).
    const recordId = nodeName ? `${userId}@${nodeName}` : userId;
    const state = await loadKeyRecords();
    const records = state?.records || emptyKeyRecords();
    let verdict;
    if (identityKey) {
      const signed = await crypto.verifyKeyStatement(identityKey, userId, statement, theirKey);
      const out = signed ? noteIdentity(records, recordId, { identity: identityKey, seq: statement.seq, key: theirKey }) : null;
      verdict = out && out.status !== 'rollback' ? 'ok' : 'unsigned';
      if (verdict === 'ok') applyRecords(state, out.records);
    } else {
      const out = noteKey(records, recordId, theirKey);
      verdict = out.status === 'downgrade' ? 'unsigned' : 'legacy';
      if (verdict === 'legacy') {
        applyRecords(state, out.records);
        if (out.status === 'changed') console.warn(`E2EE: the key for ${recordId} has changed`);
      }
    }
    if (verdict === 'unsigned') {
      console.warn(`E2EE: the keys served for ${recordId} are not signed by their identity; no wave key for them`);
      applyRecords(state, markUnsigned(state?.records || records, recordId));
    }
    return { publicKey: theirKey, identityKey, statement, verdict, sealNodeName, nodeName };
  }, [fetchAPI, remoteInfo, loadKeyRecords, applyRecords]);

  /**
   * The public key to give someone a wave key with: looked up here, never
   * taken from a request (v2.143.0 [SECURITY]), and judged by inspectKey.
   * @returns {Promise<string|null>} base64 SPKI, or null: no key, or keys not
   *   signed by their identity
   */
  const lookUpKey = useCallback(async (userId, nodeName = null) => {
    const info = await inspectKey(userId, nodeName);
    return info && info.verdict !== 'unsigned' ? info.publicKey : null;
  }, [inspectKey]);

  /**
   * Who to wrap a wave key for (v2.153.0): their key, looked up and judged
   * by inspectKey, and their address as their server names them in seals.
   * @returns {Promise<{ publicKey, address }|null>}
   */
  const recipientOf = useCallback(async (userId, nodeName = null) => {
    const info = await inspectKey(userId, nodeName);
    if (!info || info.verdict === 'unsigned') return null;
    const me = await getSealIdentity();
    const node = nodeName ? (info.sealNodeName || nodeName) : me.nodeName;
    return { publicKey: info.publicKey, address: crypto.personAddress(userId, node) };
  }, [inspectKey, getSealIdentity]);

  /** A wave key wrapped for one person, bound to its wave, version and them (format 2). */
  const wrapFor = useCallback(async (waveKey, originWaveId, keyVersion, recipient) => {
    const { encryptedKey, nonce } = await crypto.encryptWaveKey(waveKey, await crypto.importPublicKey(recipient.publicKey), privateKey,
      { format: 2, context: crypto.waveKeyContext(originWaveId, keyVersion, recipient.address) });
    return `${encryptedKey}:${nonce}`;
  }, [privateKey]);

  /** The wave's id on its own server (v2.153.0). */
  const originOf = useCallback(async (waveId) => {
    if (originIdsRef.current.has(waveId)) return originIdsRef.current.get(waveId);
    const res = await fetchAPI(`/waves/${waveId}/keys/all`);
    if (!res.ok) return waveId; // not remembered: it may be a server that is busy just now
    const origin = (await res.json()).originWaveId || waveId;
    originIdsRef.current.set(waveId, origin);
    return origin;
  }, [fetchAPI]);

  const acknowledgeKeyChange = useCallback(async (personId) => {
    const state = await loadKeyRecords();
    if (!state) return;
    state.records = ackKeyChange(state.records, personId);
    setKeyChanges(unacknowledgedChanges(state.records));
    setKeyRecordsTick(t => t + 1);
    await saveKeyRecords(state);
  }, [loadKeyRecords, saveKeyRecords]);

  // ============ Fingerprints and verification (v2.149.0, identities v2.150.0) ============

  /**
   * Someone's fingerprint as people compare it: their identity's, looked up
   * the same way a wave key is given, so what is shown is what this device
   * would act on.
   * @returns {Promise<{ publicKey, identityKey, fingerprint, standing }|null>}
   *   null if they have not set up encryption; fingerprint null if they have
   *   no identity yet, or their keys aren't signed by it
   */
  const describeKey = useCallback(async (userId) => {
    const info = await inspectKey(userId);
    if (!info) return null;
    const state = await loadKeyRecords();
    const signed = info.verdict === 'ok';
    return {
      publicKey: info.publicKey,
      identityKey: signed ? info.identityKey : null,
      fingerprint: signed ? await crypto.identityFingerprint(info.identityKey) : null,
      standing: info.verdict === 'unsigned' ? 'unsigned' : keyStanding(state?.records, userId, signed ? info.identityKey : null),
    };
  }, [inspectKey, loadKeyRecords]);

  /** After comparing fingerprints: this identity is theirs. */
  const markKeyVerified = useCallback(async (userId, identityKey) => {
    const state = await loadKeyRecords();
    if (!state) return false;
    const next = markVerified(state.records, userId, identityKey);
    if (next === state.records) return false;
    state.records = next;
    setKeyChanges(unacknowledgedChanges(next));
    setKeyRecordsTick(t => t + 1);
    await saveKeyRecords(state);
    return true;
  }, [loadKeyRecords, saveKeyRecords]);

  const unmarkKeyVerified = useCallback(async (userId) => {
    const state = await loadKeyRecords();
    if (!state) return;
    state.records = unmarkVerified(state.records, userId);
    setKeyRecordsTick(t => t + 1);
    await saveKeyRecords(state);
  }, [loadKeyRecords, saveKeyRecords]);

  /** How someone stands on record, without a lookup. */
  const keyStandingOf = useCallback((userId) => {
    const records = keyRecordsRef.current?.records;
    return keyStanding(records, userId, records?.people?.[userId]?.identity || null);
  }, []);

  /** Someone elsewhere's statements, each checked, by seq (v2.153.0). */
  const checkedStatements = useCallback(async (userId, info) => {
    const checked = new Map();
    for (const st of info?.statements || []) {
      if (await crypto.verifyKeyStatement(st.identityKey, userId, st)) checked.set(st.seq, st);
    }
    return checked;
  }, []);
  const remoteStatements = useCallback(async (userId, nodeName) => checkedStatements(userId, await remoteInfo(userId, nodeName)), [remoteInfo, checkedStatements]);

  /**
   * The same, asked of their server now (v2.185.12). `sure`: it answered, so
   * a key that isn't there was never signed. What is remembered is replaced.
   */
  const remoteStatementsNow = useCallback(async (userId, nodeName) => {
    const res = await fetchAPI(`/e2ee/keys/remote?node=${encodeURIComponent(nodeName)}&userId=${encodeURIComponent(userId)}&fresh=1`);
    if (!res.ok) return { list: new Map(), sure: false };
    const info = await res.json();
    remoteInfoRef.current.set(`${userId}@${nodeName}`, Promise.resolve(info));
    return { list: await checkedStatements(userId, info), sure: info.confirmed === true };
  }, [fetchAPI, checkedStatements]);

  /**
   * Ask for a local person's statements now, and remember them checked. Fails
   * if they can't be had just now, and then nothing is remembered: "none" and
   * "not answered" are different things (v2.185.10).
   */
  const loadStatements = useCallback((userId) => {
    const p = (async () => {
      const res = await fetchAPI(`/e2ee/keys/user/${encodeURIComponent(userId)}/statements`);
      if (!res.ok) throw Object.assign(new Error(`Someone's key statements can't be read just now (${res.status})`), { refused: true });
      const checked = new Map();
      for (const st of (await res.json()).statements || []) {
        if (await crypto.verifyKeyStatement(st.identityKey, userId, st)) checked.set(st.seq, st);
      }
      return checked;
    })();
    statementsRef.current.set(userId, p);
    statementsReadRef.current.set(userId, Date.now());
    p.catch(() => { if (statementsRef.current.get(userId) === p) statementsRef.current.delete(userId); });
    return p;
  }, [fetchAPI]);

  /**
   * One of someone's statements, by seq, checked against the identity that
   * signed it (v2.150.0). Pings carry the seq they were signed under, so a
   * ping from before someone replaced their keys still checks.
   */
  const statementOf = useCallback(async (userId, seq, nodeName = null) => {
    if (nodeName) return (await remoteStatements(userId, nodeName)).get(seq) || null;
    const load = () => loadStatements(userId).catch((err) => { if (err.refused) return new Map(); throw err; });
    let found = (await (statementsRef.current.get(userId) || load())).get(seq);
    if (!found) found = (await load()).get(seq); // a statement made since
    return found || null;
  }, [loadStatements, remoteStatements]);

  /** A local person's checked statements, all of them (v2.153.0). */
  const localStatements = useCallback(async (userId) => {
    await statementOf(userId, 1).catch(() => null);
    return (await statementsRef.current.get(userId)?.catch?.(() => null)) || new Map();
  }, [statementOf]);

  /**
   * v2.153.0: a format-2 wave key must name who wrapped it, and their key
   * must be one their fingerprint signed. Someone without a fingerprint yet
   * (legacy) can't be checked and is accepted, as a key lookup would be.
   */
  // v2.185.8 [SECURITY] (NEON-009): judged by this device's own record of them
  // first (wrapperIsTheirs), once that record has been read. `signed`: a
  // signature is required, whoever they are (GM keys, below).
  //
  // v2.185.12: "never signed" is said only on statements read after the check
  // began. The key was wrapped before then, so one signed by them is in there;
  // with older ones, someone who has just replaced their keys looks like a
  // forger. When they can't be read, or were just asked for, it isn't known.
  const wrapperChecksRef = useRef(new Map());
  const wrapperAskedRef = useRef(new Map());
  const checkWrapper = useCallback(async (row, { signed = false } = {}) => {
    if (!row.senderUserId) throw Object.assign(new Error('A bound wave key must say who wrapped it'), { code: 'KEY_UNTRUSTED' });
    const id = `${row.senderUserId}@${row.senderNode || ''}:${row.senderPublicKey}${signed ? ':signed' : ''}`;
    if (!wrapperChecksRef.current.has(id)) {
      const started = Date.now();
      const check = (async () => {
        const [state, statements] = await Promise.all([
          loadKeyRecords(),
          row.senderNode ? remoteStatements(row.senderUserId, row.senderNode) : localStatements(row.senderUserId),
        ]);
        // The record couldn't be read just now: "nothing known of them" would be a guess.
        if (state?.failed) throw new Error("Who wrapped this wave key can't be checked just now");
        const theirs = (list) => wrapperIsTheirs({
          records: state?.records, personId: row.senderNode ? `${row.senderUserId}@${row.senderNode}` : row.senderUserId,
          wrapperKey: row.senderPublicKey, statements: [...list.values()], signed,
        });
        if (theirs(statements)) return true;
        const verdict = ({ list, sure }) => theirs(list) || (sure && list.size ? false : null);
        if (!row.senderNode && (statementsReadRef.current.get(row.senderUserId) || 0) >= started) return verdict({ list: statements, sure: true });
        // They may have replaced their keys since theirs were read (v2.185.10);
        // asked again, but not each time the same key fails.
        if (started - (wrapperAskedRef.current.get(id) || 0) < 10000) return null;
        wrapperAskedRef.current.set(id, started);
        if (row.senderNode) return verdict(await remoteStatementsNow(row.senderUserId, row.senderNode));
        const again = await loadStatements(row.senderUserId);
        return verdict({ list: again, sure: true });
      })();
      wrapperChecksRef.current.set(id, check);
      check.catch(() => wrapperChecksRef.current.delete(id));
    }
    const verdict = await wrapperChecksRef.current.get(id);
    if (!verdict) {
      wrapperChecksRef.current.delete(id);
      throw Object.assign(new Error("This wave key was wrapped with a key its sender's fingerprint never signed"), verdict === false ? { code: 'KEY_UNTRUSTED' } : {});
    }
  }, [remoteStatements, remoteStatementsNow, localStatements, loadStatements, loadKeyRecords]);
  checkWrapperRef.current = checkWrapper;

  // A page of pings decrypts at once; redraw marks once for all of them.
  const noteVerdict = useCallback((pingId, verdict) => {
    if (!pingId) return;
    const prev = verdictsRef.current.get(pingId);
    if (prev && prev.status === verdict.status && prev.identityKey === verdict.identityKey) return;
    verdictsRef.current.set(pingId, verdict);
    if (!verdictTimerRef.current) {
      verdictTimerRef.current = setTimeout(() => { verdictTimerRef.current = null; setVerdictTick(t => t + 1); }, 150);
    }
  }, []);

  /**
   * The mark beside a ping's author (v2.151.0, docs/federated-e2ee/02):
   *   { mark: 'verified' }  signed by the identity you verified
   *   { mark: 'warn', reason: 'forged'|'replay'|'changed' }  the signature
   *     doesn't check, it's a copy of an earlier ping, or it was signed by an
   *     identity other than the one you verified
   *   null  nothing to say: unverified author, or a format-1 ping
   */
  const pingMark = useCallback((ping) => {
    const v = ping?.id ? verdictsRef.current.get(ping.id) : null;
    if (!v) return null;
    if (v.status === 'unchecked') return null;
    if (v.status !== 'signed') return { mark: 'warn', reason: v.status };
    const e = keyRecordsRef.current?.records?.people?.[v.personId];
    if (e?.verifiedIdentity && e.verifiedIdentity === v.identityKey) return { mark: 'verified' };
    if ((e?.verifiedIdentity && e.verifiedIdentity !== v.identityKey) || (e?.verificationLost && e.identity !== v.identityKey)) {
      return { mark: 'warn', reason: 'changed' };
    }
    return null;
  }, []);

  // ============ Identity (v2.150.0) ============

  const fetchJSON = useCallback(async (path, options) => {
    const res = await fetchAPI(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.code = data.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }, [fetchAPI]);

  /** Where this person's identity stands; see myIdentity. */
  const refreshIdentity = useCallback(async () => {
    signerRef.current = null; // keys or identity may have changed
    if (!privateKey || !publicKeyBase64) { setMyIdentity(null); return null; }
    try {
      const me = await getSealIdentity();
      // Keys changed on another device while this page held the old ones
      // (v2.150.1): nothing can be signed for them here, so say so first.
      const mine = await fetchAPI('/e2ee/keys/me', { timeoutMs: recoveryTimeoutMs() });
      if (mine.ok && (await mine.json()).publicKey !== publicKeyBase64) {
        const v = { state: 'outdated' }; setMyIdentity(v); return v;
      }
      const res = await fetchAPI('/e2ee/identity');
      if (res.status === 404) { const v = { state: 'none' }; setMyIdentity(v); return v; }
      if (!res.ok) throw new Error(`identity ${res.status}`);
      const data = await res.json();
      const st = data.statement;
      const valid = !!st && await crypto.verifyKeyStatement(data.identityKey, me.userId, st);
      let state;
      if (st && !valid) state = 'mismatch';
      else if (valid && st.encryptionKey === publicKeyBase64) state = 'ok';
      else if (valid && data.current) state = 'elsewhere';
      else state = 'stale';
      // Your own identity goes in your record too, so a change you didn't
      // make on this device is said, with its date.
      let changedAt = null;
      if (state === 'ok') {
        const rec = await loadKeyRecords();
        if (rec) {
          const out = noteIdentity(rec.records, me.userId, { identity: data.identityKey, seq: st.seq, key: st.encryptionKey });
          if (out.status !== 'rollback') applyRecords(rec, out.records);
          const e = (out.status === 'rollback' ? rec.records : out.records).people?.[me.userId];
          if (e?.previousIdentity && e.unacknowledged) changedAt = e.changedAt;
        }
      }
      const v = {
        state, identityKey: data.identityKey, fingerprint: await crypto.identityFingerprint(data.identityKey),
        seq: st?.seq || null, createdAt: data.createdAt, changedAt, userId: me.userId,
      };
      setMyIdentity(v);
      return v;
    } catch (err) {
      console.warn('E2EE: identity unavailable:', err.message);
      setMyIdentity({ state: 'unknown' });
      return null;
    }
  }, [privateKey, publicKeyBase64, getSealIdentity, fetchAPI, loadKeyRecords, applyRecords]);

  /**
   * Is sign-up's recovery key and fingerprint still owed? Asked of the server
   * (`enrollmentPending` on /e2ee/keys/me), a few times, each time-limited.
   * Only an answer moves `enrollment`; no answer is 'unknown', which the gate
   * never treats as "nothing owed". This server always sends the flag as a
   * Boolean, and only `false` means nothing is owed. A server from before the
   * flag sends no such field at all; that, and only that, is read as nothing
   * owed (it never recorded any). A field that is present but not a Boolean is
   * no answer (Codex C2).
   */
  const enrollmentRunRef = useRef(0);
  const checkEnrollment = useCallback(async (tries = [0, 1000, 2500]) => {
    const run = ++enrollmentRunRef.current;
    setEnrollment(prev => (prev === 'unknown' ? null : prev));
    for (const ms of tries) {
      if (ms) await new Promise(r => setTimeout(r, ms));
      if (run !== enrollmentRunRef.current) return null;
      try {
        const res = await fetchAPI('/e2ee/keys/me', { timeoutMs: recoveryTimeoutMs() });
        if (!res.ok) continue;
        const body = await res.json();
        if (!body || typeof body.publicKey !== 'string') continue;
        if (run !== enrollmentRunRef.current) return null;
        const olderServer = !Object.prototype.hasOwnProperty.call(body, 'enrollmentPending');
        if (!olderServer && typeof body.enrollmentPending !== 'boolean') continue;
        const v = body.enrollmentPending === true ? 'owed' : 'done';
        setEnrollment(v);
        return v;
      } catch { /* time limit, network: try again */ }
    }
    if (run === enrollmentRunRef.current) setEnrollment('unknown');
    return 'unknown';
  }, [fetchAPI]);

  // After every unlock, before the app opens (the gate waits for it).
  useEffect(() => {
    if (privateKey && publicKeyBase64) checkEnrollment();
    else { enrollmentRunRef.current++; setEnrollment(null); }
  }, [privateKey, publicKeyBase64]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The recovery key and fingerprint are stored, shown by a read-back: nothing is owed. */
  const enrollmentFinished = useCallback(() => { enrollmentRunRef.current++; setEnrollment('done'); }, []);

  /**
   * This person's signing key, for signing pings (v2.151.0): only when their
   * identity's latest statement names the keys this page holds, so what they
   * sign is what everyone else's devices will check.
   */
  const getSigner = useCallback(() => {
    if (!privateKey || !publicKey || !publicKeyBase64) return Promise.resolve(null);
    if (!signerRef.current) {
      signerRef.current = (async () => {
        const me = await getSealIdentity();
        const [keysRes, idRes] = await Promise.all([fetchAPI('/e2ee/keys/me'), fetchAPI('/e2ee/identity')]);
        if (!keysRes.ok || !idRes.ok) return null;
        const keys = await keysRes.json();
        const id = await idRes.json();
        const st = id.statement;
        if (!keys.encryptedSigningKey || keys.publicKey !== publicKeyBase64 || !st
          || st.encryptionKey !== publicKeyBase64 || st.signingKey !== keys.signingKey
          || !(await crypto.verifyKeyStatement(id.identityKey, me.userId, st))) return null;
        const signing = await crypto.unwrapSigningKey(keys.encryptedSigningKey, privateKey, publicKey, me.userId);
        return { privateKey: signing, seq: st.seq };
      })();
      signerRef.current.catch(() => { signerRef.current = null; });
    }
    return signerRef.current;
  }, [privateKey, publicKey, publicKeyBase64, getSealIdentity, fetchAPI]);

  /** Is this the person's recovery key? Checked against the recovery wrap of their key. */
  const checkRecoveryKey = useCallback(async (recoveryKey) => {
    const res = await fetchAPI('/e2ee/recovery');
    if (!res.ok) return false;
    const { encryptedPrivateKey, recoverySalt, pending } = await res.json();
    for (const wrap of [{ encryptedPrivateKey, recoverySalt }, pending].filter(Boolean)) {
      try { await crypto.recoverPrivateKey(recoveryKey, wrap.encryptedPrivateKey, wrap.recoverySalt); return true; } catch { /* next */ }
    }
    return false;
  }, [fetchAPI]);

  /**
   * Open your identity with your recovery key, current or waiting.
   * @returns {Promise<{ privateKey, identityKey, nextSeq }>}
   */
  const openIdentity = useCallback(async (recoveryKey) => {
    const data = await fetchJSON('/e2ee/identity');
    for (const wrap of [data, data.pending].filter(Boolean)) {
      let priv;
      try { priv = await crypto.unwrapIdentity(wrap.wrappedIdentity, wrap.identitySalt, recoveryKey); } catch { continue; }
      // The identity served must be the one this opens.
      const probe = new TextEncoder().encode('cortex-identity-probe');
      if (!(await crypto.verifyBytes(data.identityKey, probe, await crypto.signBytes(priv, probe)))) continue;
      return { privateKey: priv, identityKey: data.identityKey, nextSeq: data.nextSeq };
    }
    throw new Error("That recovery key doesn't open your fingerprint.");
  }, [fetchJSON]);

  /** Does this recovery key open your identity? Throws if not. */
  const checkIdentityKey = useCallback(async (recoveryKey) => { await openIdentity(recoveryKey); return true; }, [openIdentity]);

  /**
   * Sign a statement for `keys` with `identity` and send it with what goes
   * with it. `recoveryKey` wraps the identity; `newRecovery` also wraps the
   * encryption key with it (a new recovery key the person has saved).
   */
  const sendIdentity = useCallback(async ({ mode, identity, recoveryKey, newRecovery, keys, nextSeq }) => {
    const me = await getSealIdentity();
    const signing = await crypto.generateSigningKeypair();
    const signingKey = await crypto.exportPublicKey(signing.publicKey);
    const encryptedSigningKey = await crypto.wrapSigningKey(signing.privateKey, keys.privateKey, keys.publicKey, me.userId);
    const issuedAt = new Date().toISOString();
    const seq = nextSeq || 1;
    const signature = await crypto.signKeyStatement(identity.privateKey,
      { userId: me.userId, seq, encryptionKey: keys.publicKeyBase64, signingKey, issuedAt });
    const { wrappedIdentity, identitySalt } = await crypto.wrapIdentity(identity.privateKey, recoveryKey);
    await fetchJSON('/e2ee/identity', {
      method: 'POST',
      body: JSON.stringify({
        mode, identityKey: identity.identityKey, wrappedIdentity, identitySalt,
        signingKey, encryptedSigningKey, statement: { seq, issuedAt, signature },
        recovery: newRecovery ? await crypto.wrapWithRecoveryKey(keys.privateKey, recoveryKey) : undefined,
      }),
    });
  }, [getSealIdentity, fetchJSON]);

  const newIdentity = async () => {
    const kp = await crypto.generateSigningKeypair();
    return { privateKey: kp.privateKey, identityKey: await crypto.exportPublicKey(kp.publicKey) };
  };

  const currentKeys = () => ({ privateKey, publicKey, publicKeyBase64 });

  /**
   * Make your identity. With the recovery key you have (checked), or with a
   * new one the person has saved (`isNewRecoveryKey`), which then replaces it.
   */
  const createIdentity = useCallback(async ({ recoveryKey, isNewRecoveryKey = false, keys = null }) => {
    const k = keys || currentKeys();
    if (!k.privateKey) throw new Error('E2EE not unlocked');
    if (!isNewRecoveryKey && !(await checkRecoveryKey(recoveryKey))) throw new Error("That isn't your recovery key.");
    const info = await fetchAPI('/e2ee/identity').then(r => r.json()).catch(() => ({}));
    await sendIdentity({ mode: 'create', identity: await newIdentity(), recoveryKey, newRecovery: isNewRecoveryKey, keys: k, nextSeq: info.nextSeq });
    return refreshIdentity();
  }, [privateKey, publicKey, publicKeyBase64, checkRecoveryKey, fetchAPI, sendIdentity, refreshIdentity]); // eslint-disable-line react-hooks/exhaustive-deps

  /** A new identity, and a new recovery key the person has saved. Everyone who verified you sees the change. */
  const replaceIdentity = useCallback(async ({ newRecoveryKey }) => {
    if (!privateKey) throw new Error('E2EE not unlocked');
    const info = await fetchJSON('/e2ee/identity');
    await sendIdentity({ mode: 'replace', identity: await newIdentity(), recoveryKey: newRecoveryKey, newRecovery: true, keys: currentKeys(), nextSeq: info.nextSeq });
    return refreshIdentity();
  }, [privateKey, publicKey, publicKeyBase64, fetchJSON, sendIdentity, refreshIdentity]); // eslint-disable-line react-hooks/exhaustive-deps

  /** After a reset: keep your identity, opened with your previous recovery key, under a new one. */
  const keepIdentity = useCallback(async ({ oldRecoveryKey, newRecoveryKey }) => {
    if (!privateKey) throw new Error('E2EE not unlocked');
    const identity = await openIdentity(oldRecoveryKey);
    await sendIdentity({ mode: 'keep', identity, recoveryKey: newRecoveryKey, newRecovery: true, keys: currentKeys(), nextSeq: identity.nextSeq });
    return refreshIdentity();
  }, [privateKey, publicKey, publicKeyBase64, openIdentity, sendIdentity, refreshIdentity]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Replace my keys: a new encryption keypair and signing key under the same
   * identity, so your fingerprint and everyone's verification stay. Needs the
   * password that unlocks encryption (it wraps the new key) and the recovery
   * key (it opens the identity, and wraps the new key too). Everything sealed
   * to the old keypair is re-sealed and sent in the same request. A GM key
   * this device can't check or open is left behind only if `leaveOut` says
   * so; without it, that fails with GM_KEYS_UNCHECKED and changes nothing.
   */
  const replaceKeys = useCallback(async ({ password, recoveryKey, leaveOut = false }) => {
    if (!privateKey || !publicKey) throw new Error('E2EE not unlocked');
    const mine = await fetchJSON('/e2ee/keys/me');
    if (mine.publicKey !== publicKeyBase64) throw new Error('Your keys changed on another device. Lock and unlock encryption first.');
    try { await crypto.unlockPrivateKey(password, mine.encryptedPrivateKey, mine.keyDerivationSalt); }
    catch { throw new Error("That isn't the password that unlocks your encryption."); }
    const identity = await openIdentity(recoveryKey);
    const me = await getSealIdentity();

    const kp = await crypto.generateUserKeypair();
    const newKey = await crypto.exportPublicKey(kp.publicKey);
    const salt = crypto.generateSalt();
    const encryptedPrivateKey = await crypto.wrapPrivateKey(kp.privateKey, await crypto.deriveKeyFromPassphrase(password, salt));
    const recovery = await crypto.wrapWithRecoveryKey(kp.privateKey, recoveryKey);

    // Every wave key you hold, rewrapped for the new keypair. One that won't
    // open is dropped; a member's device gives it again on request.
    const { keys: rows, gmKeys: gmRows = [] } = await fetchJSON('/e2ee/wave-keys');
    const address = crypto.personAddress(me.userId, me.nodeName);
    // What the keys are judged by is read first, afresh (v2.185.10): whatever
    // can't be had just now stops here, with nothing changed. From there on, a
    // key that fails fails for good, and not because of a lost connection.
    const notNow = (what) => new Error(`${what} can't be read just now. Nothing was changed; try again.`);
    if ((await loadKeyRecords())?.failed) throw notNow('Your record of keys');
    const wrappers = new Map();
    for (const r of rows) if (r.senderUserId) wrappers.set(`${r.senderUserId}@${r.senderNode || ''}`, [r.senderUserId, r.senderNode || null]);
    for (const r of gmRows) wrappers.set(`${r.wrappedBy}@`, [r.wrappedBy, null]);
    const toRead = [...wrappers.values()];
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let w = toRead.shift(); w; w = toRead.shift()) {
        const [userId, node] = w;
        // Another server that has gone doesn't stop it: that answers null, and
        // this device's record of its people stands in (wrapperIsTheirs).
        if (node) { await remoteInfo(userId, node, { fresh: true }).catch(() => { throw notNow('What your keys are checked against'); }); continue; }
        const known = await loadStatements(userId).catch(() => null);
        if (!known || (userId === me.userId && !known.size)) throw notNow('What your keys are checked against');
      }
    }));
    wrapperChecksRef.current.clear();
    const waveKeys = [];
    for (const row of rows) {
      try {
        const waveKey = await unwrapWaveKey(row.waveId, row, row.keyVersion);
        const opts = row.format === 2 ? { format: 2, context: crypto.waveKeyContext(row.originWaveId || row.waveId, row.keyVersion, address) } : {};
        // One that traces to nobody stays that way (v2.185.8): rewrapped by a
        // keypair used once, not by the new one, which would make it ours.
        const once = unprovenKeysRef.current.has(waveKey) ? await crypto.generateUserKeypair() : null;
        const { encryptedKey, nonce } = await crypto.encryptWaveKey(waveKey, kp.publicKey, (once || kp).privateKey, opts);
        waveKeys.push({ waveId: row.waveId, keyVersion: row.keyVersion, encryptedWaveKey: `${encryptedKey}:${nonce}`,
          senderPublicKey: once ? await crypto.exportPublicKey(once.publicKey) : newKey, format: row.format });
      } catch {
        // `was`: the copy that was tried; a new one that took its place since is kept (v2.185.12).
        waveKeys.push({ waveId: row.waveId, keyVersion: row.keyVersion, drop: true, was: row.encryptedWaveKey });
      }
    }

    // Your record of keys seen and your contacts are sealed to the keypair too.
    const state = await loadKeyRecords();
    // Not read is not empty: going on would leave it sealed to the old key.
    if (state?.failed) throw new Error("Your record of keys can't be read just now. Nothing was changed; try again.");

    // Every GM key too (v2.185.10): only the GMs hold them, so for a sole GM
    // there is nobody to ask again. This device never decides alone to leave
    // one behind: a server that kept back a statement could make it.
    const gmKeys = [];
    for (const row of gmRows) {
      try {
        const own = row.wrappedBy === me.userId && row.wrapperPublicKey === publicKeyBase64;
        if (!own) await checkWrapperRef.current({ senderUserId: row.wrappedBy, senderPublicKey: row.wrapperPublicKey }, { signed: true });
        const context = crypto.gmKeyContext(row.originWaveId || row.waveId, row.version, address);
        const gmKey = await crypto.decryptWaveKey(row.encryptedKey, row.nonce, await crypto.importPublicKey(row.wrapperPublicKey), privateKey, { format: 2, context });
        gmKeys.push({ waveId: row.waveId, version: row.version, ...(await crypto.encryptWaveKey(gmKey, kp.publicKey, kp.privateKey, { format: 2, context })) });
      } catch (err) {
        console.warn(`GM key version ${row.version} for ${row.waveId} can't be carried over:`, err.message);
        gmKeys.push({ waveId: row.waveId, version: row.version, drop: true });
      }
    }
    const unchecked = gmKeys.filter(k => k.drop).length;
    if (unchecked && !leaveOut) {
      throw Object.assign(new Error(`${unchecked} GM key(s) can't be checked or opened. Nothing was changed.`), { code: 'GM_KEYS_UNCHECKED', count: unchecked });
    }
    await keyRecordsSaveRef.current;
    const keyRecords = state && state.version > 0
      ? { ...(await crypto.encryptKeyRecords(state.records, kp.privateKey, kp.publicKey)), expectedVersion: state.version }
      : null;
    let contacts = null;
    const c = await fetchJSON('/contacts/encrypted').catch(() => null);
    if (c?.encrypted) {
      try {
        const list = await crypto.decryptContactList(c.encryptedData, c.nonce, privateKey, publicKey);
        contacts = { ...(await crypto.encryptContactList(list, kp.privateKey, kp.publicKey)), expectedVersion: c.version };
      } catch { console.warn('E2EE: contacts could not be opened, so they stay sealed to the old key'); }
    }

    const signing = await crypto.generateSigningKeypair();
    const signingKey = await crypto.exportPublicKey(signing.publicKey);
    const issuedAt = new Date().toISOString();
    const seq = identity.nextSeq;
    const signature = await crypto.signKeyStatement(identity.privateKey, { userId: me.userId, seq, encryptionKey: newKey, signingKey, issuedAt });
    await fetchJSON('/e2ee/keys/replace', {
      method: 'POST',
      body: JSON.stringify({
        publicKey: newKey, encryptedPrivateKey, salt, recovery, waveKeys, gmKeys, keyRecords, contacts,
        signingKey, encryptedSigningKey: await crypto.wrapSigningKey(signing.privateKey, kp.privateKey, kp.publicKey, me.userId),
        statement: { seq, issuedAt, signature },
      }),
    });

    // In place: drop everything held for the old keypair.
    keyGenerationRef.current++;
    waveKeyCacheRef.current.clear();
    gmKeysRef.current?.clear();
    waveKeyInFlightRef.current.clear();
    versionKeyInFlightRef.current.clear();
    keyListInFlightRef.current.clear();
    forgetBadCopies();
    keyRecordsRef.current = null;
    setPrivateKey(kp.privateKey);
    setPublicKey(kp.publicKey);
    setPublicKeyBase64(newKey);
    await saveToSessionCache(kp.privateKey, newKey);
    return { success: true, dropped: waveKeys.filter(k => k.drop).length, gmDropped: gmKeys.filter(k => k.drop).length };
  }, [privateKey, publicKey, publicKeyBase64, fetchJSON, openIdentity, getSealIdentity, remoteInfo, loadStatements, unwrapWaveKey, loadKeyRecords, saveToSessionCache, forgetBadCopies]);

  // Regenerate recovery key (requires unlocked E2EE). Since v2.150.0 the new
  // key must wrap your identity too, which only the current one opens.
  const regenerateRecoveryKey = useCallback(async (currentRecoveryKey = null) => {
    if (!token) throw new Error('Not authenticated');
    if (!privateKey) throw new Error('E2EE not unlocked');
    const recovery = await crypto.createRecoveryBackup(privateKey);
    const body = { encryptedPrivateKey: recovery.encryptedPrivateKey, recoverySalt: recovery.recoverySalt };
    const hasIdentity = (await fetchAPI('/e2ee/identity')).ok;
    if (hasIdentity) {
      if (!currentRecoveryKey) throw new Error('Enter your current recovery key: it carries your fingerprint to the new one.');
      const identity = await openIdentity(currentRecoveryKey);
      const me = await getSealIdentity();
      const { wrappedIdentity, identitySalt } = await crypto.wrapIdentity(identity.privateKey, recovery.recoveryKey);
      Object.assign(body, {
        wrappedIdentity, identitySalt,
        identityProof: await crypto.signIdentityRewrap(identity.privateKey, { userId: me.userId, wrappedIdentity, identitySalt }),
      });
    }
    const answer = await fetchJSON('/e2ee/recovery/regenerate', { method: 'POST', body: JSON.stringify(body) });
    // `revision` names this key when confirming it (2026-12).
    return { success: true, recoveryKey: recovery.recoveryKey, revision: answer?.revision || null };
  }, [token, privateKey, fetchAPI, fetchJSON, openIdentity, getSealIdentity]);

  /**
   * Where a recovery key stands, read from the server, for an answer that
   * was lost or refused: 'current' (it is the recovery key now), 'waiting'
   * (still waiting to be confirmed), 'neither' (it was replaced, or never
   * stored), or 'unknown' (couldn't ask). Never guesses.
   */
  const recoveryKeyStanding = useCallback(async (recoveryKey) => {
    let data;
    try {
      const res = await fetchAPI('/e2ee/recovery');
      if (!res.ok) return 'unknown';
      data = await res.json();
    } catch { return 'unknown'; }
    const opensWrap = (w) => w?.encryptedPrivateKey
      ? crypto.recoverPrivateKey(recoveryKey, w.encryptedPrivateKey, w.recoverySalt).then(() => true, () => false)
      : Promise.resolve(false);
    if (await opensWrap(data)) return 'current';
    if (await opensWrap(data.pending)) return 'waiting';
    return 'neither';
  }, [fetchAPI]);

  useEffect(() => {
    if (privateKey && publicKeyBase64) refreshIdentity();
  }, [privateKey, publicKeyBase64]); // eslint-disable-line react-hooks/exhaustive-deps

  // Made at setup, when the recovery key is in hand (see setupE2EE).
  const createIdentityRef = useRef(null);
  createIdentityRef.current = createIdentity;

  useEffect(() => {
    if (privateKey && publicKey) loadKeyRecords();
  }, [privateKey, publicKey, loadKeyRecords]);

  // Grant a pending wave key request from another participant (v2.47.4).
  // v2.143.0 [SECURITY]: the key comes from lookUpKey(requesterId). The public
  // key carried in the push is ignored: it used to be used as given, so the
  // server could get any wave's key from every online member by sending one.
  /**
   * Someone in a wave asked for keys they lack (v2.47.3). Wraps each version
   * they are missing that this device holds (v2.145.4: older versions too, so
   * a newcomer can read the pings from before they joined; it used to send
   * only the current one).
   */
  const grantWaveKey = useCallback(async (waveId, requestId, requesterId, versions = null, remote = null) => {
    if (!privateKey || !publicKeyBase64 || (!requesterId && !remote?.userId)) return;
    try {
      // v2.153.0: someone on another server is looked up through this one
      // and given keys bound to them, through the wave's server.
      const recipient = await recipientOf(remote ? remote.userId : requesterId, remote ? remote.nodeName : null);
      if (!recipient) {
        console.warn(`E2EE: Cannot grant wave key for ${waveId} — they have no key, or it isn't signed`);
        return;
      }
      const listRes = await fetchAPI(`/waves/${waveId}/keys/all`);
      if (!listRes.ok) return;
      const listed = await listRes.json();
      const origin = listed.originWaveId || waveId;
      originIdsRef.current.set(waveId, origin);
      const mine = (listed.keys || []).map(k => k.keyVersion);
      const wanted = Array.isArray(versions) && versions.length ? mine.filter(v => versions.includes(v)) : mine;
      const keys = [];
      for (const keyVersion of wanted) {
        // v2.185.12: one of ours that won't open doesn't keep back the others.
        const waveKey = await getVersionedWaveKey(waveId, keyVersion).catch(() => null);
        // v2.185.8: wrapped by us it would look like ours, so one that traces to nobody isn't passed on.
        if (!waveKey || unprovenKeysRef.current.has(waveKey)) continue;
        keys.push({ keyVersion, encryptedWaveKey: await wrapFor(waveKey, origin, keyVersion, recipient), format: 2 });
      }
      if (keys.length === 0) {
        console.warn(`E2EE: Cannot grant wave key for ${waveId} — no key available`);
        return;
      }
      const res = await fetchAPI(`/waves/${waveId}/${remote ? 'key-grant-remote' : 'key-grant'}`, {
        method: 'POST',
        body: JSON.stringify({ requestId, keys, senderPublicKey: publicKeyBase64 })
      });
      if (res.ok) {
        console.log(`E2EE: ${keys.length} wave key version(s) granted for request ${requestId}`);
      } else {
        const err = await res.json().catch(() => ({}));
        console.warn('Wave key grant failed:', err.error);
      }
    } catch (err) {
      console.warn('Wave key grant error:', err);
    }
  }, [privateKey, publicKeyBase64, fetchAPI, getVersionedWaveKey, recipientOf, wrapFor]);

  /**
   * Version 1 of a wave's key for its first holders, bound to the wave
   * (v2.153.1): this person, and each of `userIds` whose keys their
   * fingerprint signed. Someone left out asks later, as a newcomer does.
   */
  const bindInitialKeys = useCallback(async (waveKey, waveId, userIds) => {
    const me = await getSealIdentity();
    const self = { publicKey: publicKeyBase64, address: crypto.personAddress(me.userId, me.nodeName) };
    const out = [{ userId: null, senderPublicKey: publicKeyBase64, format: 2, encryptedWaveKey: await wrapFor(waveKey, waveId, 1, self) }];
    for (const userId of [...new Set(userIds)]) {
      // People elsewhere ("@handle@server") are given it once they accept (v2.153.0).
      if (!userId || userId === me.userId || String(userId).startsWith('@')) continue;
      const recipient = await recipientOf(userId).catch(() => null);
      if (!recipient) continue;
      out.push({ userId, senderPublicKey: publicKeyBase64, format: 2, encryptedWaveKey: await wrapFor(waveKey, waveId, 1, recipient) });
    }
    return out;
  }, [publicKeyBase64, getSealIdentity, recipientOf, wrapFor]);

  // v2.153.1: the wave's id is reserved first, so every key is bound to the
  // wave, version 1 and its holder (format 2), as later keys are. A server
  // that can't reserve one (older) gets format 1, as before.
  const createWaveWithEncryption = useCallback(async (participants) => {
    if (!privateKey || !publicKeyBase64) {
      throw new Error('E2EE not unlocked');
    }

    try {
      const reserved = await fetchAPI('/waves/reserve-id', { method: 'POST' })
        .then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (reserved?.waveId && reserved?.reservation) {
        const waveKey = await crypto.generateWaveKey();
        const keyDistribution = await bindInitialKeys(waveKey, reserved.waveId, participants);
        return { waveKey, keyDistribution, waveId: reserved.waveId, waveIdReservation: reserved.reservation };
      }

      // Get participant public keys
      const participantKeys = await Promise.all(
        participants.map(async (userId) => ({ userId, publicKey: await lookUpKey(userId) }))
      );

      // Add self
      participantKeys.push({ userId: 'self', publicKey: publicKeyBase64 });

      // Generate and distribute wave key
      const { waveKey, keyDistribution } = await crypto.setupWaveEncryption(
        participantKeys.filter(p => p.publicKey),
        privateKey,
        publicKeyBase64
      );

      // Format for API (combine encryptedKey and nonce)
      const formattedDistribution = keyDistribution
        .filter(k => !k.error)
        .map(({ userId, encryptedWaveKey, nonce, senderPublicKey }) => ({
          userId: userId === 'self' ? null : userId,  // Server will use req.user.userId for self
          encryptedWaveKey: `${encryptedWaveKey}:${nonce}`,
          senderPublicKey
        }));

      return { waveKey, keyDistribution: formattedDistribution };
    } catch (err) {
      console.error('Create encrypted wave error:', err);
      throw err;
    }
  }, [privateKey, publicKeyBase64, lookUpKey, fetchAPI, bindInitialKeys]);

  // Batch 3C (K2): never seal with a version older than the wave's current
  // one: whoever the renewal removed holds it. This device was left out of
  // the renewal (no key for it yet), so it asks, as a newcomer does.
  const refuseStaleSeal = useCallback((waveId, waveKey) => {
    const entry = waveKeyCacheRef.current.get(waveId);
    // v2.185.8: nor with a key that traces to nobody (unwrapWaveKey). The
    // wave's owner or staff renew it; the server lists it for them. It is the
    // key about to be used that counts, whether or not it is in the cache.
    if (unprovenKeysRef.current.has(waveKey)) {
      waveKeyCacheRef.current.delete(waveId); // looked at again on the next try
      throw Object.assign(new Error("Nothing was sent: this wave's key can't be traced to anyone in it. It is replaced when its owner or a moderator next opens the app."), { code: 'KEY_UNPROVEN' });
    }
    // Dropped or renewed while it was being fetched: which version this one is
    // can't be told any more. The next try fetches it again.
    if (entry?.waveKey !== waveKey) throw keyPending();
    if (entry.current && entry.version < entry.current) {
      if (!staleAskedRef.current.has(waveId)) {
        staleAskedRef.current.add(waveId);
        // Review 3C: a request that failed is asked again on the next try.
        requestWaveKey(waveId).then(ok => { if (!ok) staleAskedRef.current.delete(waveId); });
      }
      throw keyPending();
    }
  }, [requestWaveKey]);

  // ============ Encrypt/Decrypt Pings ============
  // Returns the version of the key it actually used (v2.143.0). Callers used
  // to ask the server for the current version separately, which, once keys
  // rotate, labels a ping with a version its ciphertext wasn't made with.
  const encryptPing = useCallback(async (content, waveId) => {
    let waveKey = await getWaveKey(waveId);
    let version = waveKeyCacheRef.current.get(waveId)?.version;
    if (waveKey && !version) {
      // Dropped from the cache in between (a rotation): fetch it again.
      waveKey = await getWaveKey(waveId);
      version = waveKeyCacheRef.current.get(waveId)?.version;
    }
    if (!waveKey || !version) {
      throw keyPending();
    }
    refuseStaleSeal(waveId, waveKey);

    // v2.151.0: signed (format 2) when this person has a fingerprint whose
    // statement names the keys in use; otherwise format 1, as before.
    const signer = await getSigner().catch(() => null);
    if (signer) {
      const me = await getSealIdentity();
      const sealed = await crypto.sealSignedPing(content, waveKey, {
        originWaveId: await originOf(waveId), authorAddress: crypto.personAddress(me.userId, me.nodeName),
        seq: signer.seq, signingPrivateKey: signer.privateKey,
      });
      return { ciphertext: sealed.ciphertext, nonce: sealed.nonce, keyVersion: version, format: 2 };
    }
    const { ciphertext, nonce } = await crypto.encryptPing(content, waveKey);
    return { ciphertext, nonce, keyVersion: version };
  }, [getWaveKey, getSigner, getSealIdentity, originOf, refuseStaleSeal]);

  // `seal` (v2.149.0): { format, authorId } from the ping. Format 2 is bound
  // to the wave and its author, so a ping moved to another wave or credited to
  // someone else does not open.
  const decryptPing = useCallback(async (ciphertext, nonce, waveId, keyVersion = null, seal = null) => {
    // For key rotation: may need to get specific version
    let waveKey;

    if (keyVersion !== null) {
      // Fetch specific version
      const cached = waveKeyCacheRef.current.get(`${waveId}:${keyVersion}`);
      const current = waveKeyCacheRef.current.get(waveId);
      if (cached) {
        waveKey = cached.waveKey;
      } else if (current && current.version === keyVersion) {
        // The ping was encrypted under the current key, which is already here
        waveKey = current.waveKey;
      } else {
        waveKey = await getVersionedWaveKey(waveId, keyVersion);
        // A ping sealed with a version of the key we were never given: we
        // joined after it (v2.145.4). Ask the others for the older versions,
        // once a session per wave; wave_key_granted reloads the wave.
        if (!waveKey && !historyAskedRef.current.has(waveId)) {
          historyAskedRef.current.add(waveId);
          requestWaveKey(waveId);
        }
      }
    }

    // If we still don't have a key (no version match, or keyVersion was null), use getWaveKey.
    // This also handles the 404 case, which triggers redistribution via requestWaveKey.
    if (!waveKey) {
      waveKey = await getWaveKey(waveId);
    }

    if (!waveKey) {
      throw new Error('Wave key not found');
    }

    if (seal?.format === 2) {
      // v2.150.0: signed by its author's signing key, named by one of their
      // statements. A ping whose signature doesn't check is not shown.
      if (!seal.authorId) throw new Error('A format-2 ping needs its author');
      const personId = seal.authorNode ? `${seal.authorId}@${seal.authorNode}` : seal.authorId; // as in the key record
      const me = await getSealIdentity();
      // v2.153.0: the wave's id on its own server, and someone elsewhere
      // named as their server names them in seals.
      const remoteAuthor = seal.authorNode ? await remoteInfo(seal.authorId, seal.authorNode).catch(() => null) : null;
      const authorServer = seal.authorNode ? (remoteAuthor?.sealNodeName || seal.authorNode) : me.nodeName;
      const ctx = { originWaveId: await originOf(waveId), authorAddress: crypto.personAddress(seal.authorId, authorServer) };
      const opened = await crypto.openSignedPing(ciphertext, nonce, waveKey, ctx);
      const statement = await statementOf(seal.authorId, opened.seq, seal.authorNode || null);
      // v2.153.0: nothing known of the author's keys at all (their server
      // gone, or never reachable) can't be checked either way: shown like an
      // unsigned ping, with no mark. Keys known and a signature that doesn't
      // check is a forgery.
      if (!statement) {
        const known = seal.authorNode ? await remoteStatements(seal.authorId, seal.authorNode).catch(() => new Map()) : await localStatements(seal.authorId);
        if (known.size === 0) {
          // v2.185.8 [SECURITY] (NEON-009): unless this device knows them to
          // have an identity. Then their keys are being left out, and the ping
          // says so (⚠). It is still shown: a server that has closed for good
          // looks the same, and what its people wrote stays readable.
          const state = await loadKeyRecords();
          noteVerdict(seal.pingId, { status: state?.failed ? 'unverifiable' : unprovenAuthorStatus(state?.records, personId), identityKey: null, personId });
          return opened.text;
        }
      }
      const signed = !!statement && await crypto.verifyPingSignature(statement.signingKey, opened, ctx);
      // v2.151.0: what's known about who wrote it, for the mark beside their
      // name. A message id is one ping: the same one again under another ping
      // is the server replaying it.
      const seen = `${waveId}:${opened.messageId}`;
      const first = signed ? (messageIdsRef.current.get(seen) || seal.pingId) : null;
      if (signed && seal.pingId) messageIdsRef.current.set(seen, first);
      const status = !signed ? 'forged' : (seal.pingId && first !== seal.pingId ? 'replay' : 'signed');
      noteVerdict(seal.pingId, { status, identityKey: statement?.identityKey || null, personId });
      if (status === 'forged') throw new Error('The signature on this ping does not check');
      if (status === 'replay') throw new Error('This ping is a copy of an earlier one');
      return opened.text;
    }
    return crypto.decryptPing(ciphertext, nonce, waveKey);
  }, [getWaveKey, getVersionedWaveKey, requestWaveKey, getSealIdentity, statementOf, noteVerdict, remoteInfo, originOf, remoteStatements, localStatements, loadKeyRecords]);

  // ============ Character sheets (v2.159.0) ============
  // A sheet is sealed under the wave key like a ping, bound to the wave and the
  // sheet's id. Unsigned: who changed it is the server's record, and a GM may.
  // v2.160.0: a GM's document is sealed the same way with its own context
  // (wave, id and kind), so neither can be passed off as the other.
  const sealBlob = useCallback(async (text, waveId, makeContext) => {
    let waveKey = await getWaveKey(waveId);
    let version = waveKeyCacheRef.current.get(waveId)?.version;
    if (waveKey && !version) { waveKey = await getWaveKey(waveId); version = waveKeyCacheRef.current.get(waveId)?.version; }
    if (!waveKey || !version) throw keyPending();
    refuseStaleSeal(waveId, waveKey);
    const sealed = await crypto.sealSheet(text, waveKey, makeContext(await originOf(waveId)));
    return { data: sealed.data, nonce: sealed.nonce, keyVersion: version };
  }, [getWaveKey, originOf, refuseStaleSeal]);

  const openBlob = useCallback(async (data, nonce, waveId, keyVersion, makeContext) => {
    const current = waveKeyCacheRef.current.get(waveId);
    let waveKey = waveKeyCacheRef.current.get(`${waveId}:${keyVersion}`)?.waveKey
      || (current && current.version === keyVersion ? current.waveKey : null);
    if (!waveKey) waveKey = await getVersionedWaveKey(waveId, keyVersion);
    if (!waveKey) waveKey = await getWaveKey(waveId);
    if (!waveKey) throw new Error('Wave key not found');
    return crypto.openSheet(data, nonce, waveKey, makeContext(await originOf(waveId)));
  }, [getWaveKey, getVersionedWaveKey, originOf]);

  const encryptSheet = useCallback((text, waveId, sheetId) =>
    sealBlob(text, waveId, (origin) => crypto.sheetContext(origin, sheetId)), [sealBlob]);
  const decryptSheet = useCallback((data, nonce, waveId, sheetId, keyVersion) =>
    openBlob(data, nonce, waveId, keyVersion, (origin) => crypto.sheetContext(origin, sheetId)), [openBlob]);
  const encryptTableDoc = useCallback((text, waveId, docId, kind) =>
    sealBlob(text, waveId, (origin) => crypto.tableDocContext(origin, docId, kind)), [sealBlob]);
  const decryptTableDoc = useCallback((data, nonce, waveId, docId, kind, keyVersion) =>
    openBlob(data, nonce, waveId, keyVersion, (origin) => crypto.tableDocContext(origin, docId, kind)), [openBlob]);

  // ============ The GM key (v2.162.0) ============
  // A table's key only its GMs hold, for GM-only documents. Each GM's copy is
  // wrapped by a GM's device (ECDH, bound to wave, version and recipient) and
  // checked against the wrapper's fingerprint before use. The current version
  // must have been wrapped by one of the table's GMs (or by this device), so
  // a server can't slip in a key someone else knows.
  const loadGmKeys = useCallback(async (waveId, { fresh = false } = {}) => {
    if (!privateKey) throw Object.assign(new Error('Unlock encryption to use the GM screen'), { locked: true });
    const cached = gmKeysRef.current.get(waveId);
    if (cached && !fresh) return cached;
    const body = await fetchJSON(`/waves/${encodeURIComponent(waveId)}/table/gm-keys`);
    const me = await getSealIdentity();
    const origin = await originOf(waveId);
    const keys = new Map();
    for (const k of body.mine || []) {
      if (k.version === body.version && k.wrappedBy !== me.userId && !body.gms.includes(k.wrappedBy)) continue;
      try {
        // v2.185.8 [SECURITY] (NEON-009): signed, always. GM keys came after
        // identities, so there is no older kind to allow for; only a copy made
        // by this keypair needs no statement, as nobody else could have made it.
        if (!(k.wrappedBy === me.userId && k.wrapperPublicKey === publicKeyBase64)) {
          await checkWrapperRef.current({ senderUserId: k.wrappedBy, senderPublicKey: k.wrapperPublicKey }, { signed: true });
        }
        const context = crypto.gmKeyContext(origin, k.version, crypto.personAddress(me.userId, me.nodeName));
        keys.set(k.version, await crypto.decryptWaveKey(k.encryptedKey, k.nonce, await crypto.importPublicKey(k.wrapperPublicKey), privateKey, { format: 2, context }));
      } catch (err) {
        console.warn(`GM key version ${k.version} for ${waveId} can't be used:`, err.message);
      }
    }
    const state = { version: body.version, gms: body.gms, missing: body.missing, needsRotation: body.needsRotation, lost: !!body.lost, keys };
    gmKeysRef.current.set(waveId, state);
    return state;
  }, [privateKey, publicKeyBase64, fetchJSON, getSealIdentity, originOf]);

  // Wrap a key for each GM named; each must have a fingerprint-signed key.
  const wrapGmKeyFor = useCallback(async (waveId, version, gmKey, userIds) => {
    const origin = await originOf(waveId);
    // Their devices accept it only from someone with a fingerprint (v2.185.8).
    const me = await getSealIdentity();
    if (userIds.some(id => id !== me.userId) && !(await getSigner().catch(() => null))) {
      throw Object.assign(new Error('Set up your fingerprint first, in Settings → Security: the other GMs\' devices check it before they accept the GM key.'), { code: 'GM_NEEDS_FINGERPRINT' });
    }
    const out = [];
    for (const userId of userIds) {
      const recipient = await recipientOf(userId);
      if (!recipient) throw Object.assign(new Error('A GM has no verified encryption keys yet'), { userId, code: 'GM_NO_KEYS' });
      const { encryptedKey, nonce } = await crypto.encryptWaveKey(gmKey, await crypto.importPublicKey(recipient.publicKey), privateKey,
        { format: 2, context: crypto.gmKeyContext(origin, version, recipient.address) });
      out.push({ userId, encryptedKey, nonce });
    }
    return out;
  }, [originOf, recipientOf, privateKey, getSealIdentity, getSigner]);

  /** Make the next version for every GM (the first, or after a GM left). */
  const rotateGmKey = useCallback(async (waveId) => {
    const state = await loadGmKeys(waveId, { fresh: true });
    const version = state.version + 1;
    const gmKey = await crypto.generateWaveKey();
    const keys = await wrapGmKeyFor(waveId, version, gmKey, state.gms);
    const res = await fetchAPI(`/waves/${encodeURIComponent(waveId)}/table/gm-keys`, { method: 'POST', body: JSON.stringify({ version, keys }) });
    if (!res.ok && res.status !== 409) throw new Error((await res.json().catch(() => ({}))).error || 'Could not make the GM key');
    return loadGmKeys(waveId, { fresh: true });
  }, [loadGmKeys, wrapGmKeyFor, fetchAPI]);

  /** Pass every version this device holds to a GM who lacks them. */
  const grantGmKey = useCallback(async (waveId, userId) => {
    const state = await loadGmKeys(waveId, { fresh: true });
    const keys = [];
    for (const [version, key] of state.keys) keys.push({ version, ...(await wrapGmKeyFor(waveId, version, key, [userId]))[0] });
    if (!keys.length) throw new Error('This device has no GM key to pass on');
    const res = await fetchAPI(`/waves/${encodeURIComponent(waveId)}/table/gm-keys/grant`, { method: 'POST', body: JSON.stringify({ userId, keys }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not share the GM key');
    return loadGmKeys(waveId, { fresh: true });
  }, [loadGmKeys, wrapGmKeyFor, fetchAPI]);

  const encryptGmDoc = useCallback(async (text, waveId, docId, kind) => {
    let state = await loadGmKeys(waveId);
    if (!state.keys.has(state.version)) state = await loadGmKeys(waveId, { fresh: true });
    const key = state.keys.get(state.version);
    if (!key) throw Object.assign(new Error("You don't have the GM key yet: another GM has to share it with you"), { code: 'NO_GM_KEY' });
    const sealed = await crypto.sealSheet(text, key, crypto.gmDocContext(await originOf(waveId), docId, kind));
    return { data: sealed.data, nonce: sealed.nonce, keyVersion: state.version };
  }, [loadGmKeys, originOf]);

  const decryptGmDoc = useCallback(async (data, nonce, waveId, docId, kind, keyVersion) => {
    let state = await loadGmKeys(waveId);
    if (!state.keys.has(keyVersion)) state = await loadGmKeys(waveId, { fresh: true });
    const key = state.keys.get(keyVersion);
    if (!key) throw Object.assign(new Error("You don't have this version of the GM key"), { code: 'NO_GM_KEY' });
    return crypto.openSheet(data, nonce, key, crypto.gmDocContext(await originOf(waveId), docId, kind));
  }, [loadGmKeys, originOf]);

  // ============ Audio Encryption (v2.3.0) ============

  // Encrypt audio chunk for voice calls
  const encryptAudioChunk = useCallback(async (audioBuffer, waveId) => {
    if (!privateKey) {
      throw new Error('E2EE not unlocked');
    }

    // Get wave key
    const waveKey = await getWaveKey(waveId);
    if (!waveKey) {
      throw new Error('Wave key not found');
    }
    refuseStaleSeal(waveId, waveKey);

    // Generate random nonce (12 bytes for AES-GCM)
    const nonce = window.crypto.getRandomValues(new Uint8Array(12));

    // Encrypt the audio data
    const ciphertext = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      waveKey,
      audioBuffer
    );

    // Convert to base64 for transmission
    const ciphertextBase64 = btoa(String.fromCharCode(...new Uint8Array(ciphertext)));
    const nonceBase64 = btoa(String.fromCharCode(...nonce));

    return { ciphertext: ciphertextBase64, nonce: nonceBase64 };
  }, [privateKey, getWaveKey, refuseStaleSeal]);

  // Decrypt audio chunk for voice calls
  const decryptAudioChunk = useCallback(async (encryptedData, waveId) => {
    if (!privateKey) {
      throw new Error('E2EE not unlocked');
    }

    // Get wave key
    const waveKey = await getWaveKey(waveId);
    if (!waveKey) {
      throw new Error('Wave key not found');
    }

    // Parse encrypted data
    let ciphertextBase64, nonceBase64;
    if (typeof encryptedData === 'string') {
      // Assume format: "ciphertext:nonce" or just base64 ciphertext
      const parts = encryptedData.split(':');
      if (parts.length === 2) {
        ciphertextBase64 = parts[0];
        nonceBase64 = parts[1];
      } else {
        throw new Error('Invalid encrypted audio format');
      }
    } else if (encryptedData.ciphertext && encryptedData.nonce) {
      // Object format
      ciphertextBase64 = encryptedData.ciphertext;
      nonceBase64 = encryptedData.nonce;
    } else {
      throw new Error('Invalid encrypted audio data');
    }

    // Decode from base64
    const ciphertext = Uint8Array.from(atob(ciphertextBase64), c => c.charCodeAt(0));
    const nonce = Uint8Array.from(atob(nonceBase64), c => c.charCodeAt(0));

    // Decrypt
    const decrypted = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce },
      waveKey,
      ciphertext
    );

    return decrypted; // Returns ArrayBuffer
  }, [privateKey, getWaveKey]);

  // ============ Legacy Wave Migration ============

  // Get wave encryption status and progress
  const getWaveEncryptionStatus = useCallback(async (waveId) => {
    try {
      const res = await fetchAPI(`/waves/${waveId}/encryption-status`);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to get encryption status');
      }
      return await res.json();
    } catch (err) {
      console.error('Get encryption status error:', err);
      throw err;
    }
  }, [fetchAPI]);

  // Enable encryption for a legacy wave (starts the migration process)
  const enableWaveEncryption = useCallback(async (waveId, participantIds) => {
    if (!privateKey || !publicKeyBase64) {
      throw new Error('E2EE not unlocked');
    }

    try {
      // Get participant public keys
      const participantKeys = await Promise.all(
        participantIds.map(async (userId) => ({ userId, publicKey: await lookUpKey(userId) }))
      );

      // Add self
      participantKeys.push({ userId: 'self', publicKey: publicKeyBase64 });

      // Check if all participants have E2EE
      const participantsWithE2EE = participantKeys.filter(p => p.publicKey);
      const allHaveE2EE = participantsWithE2EE.length === participantKeys.length;

      const waveKey = await crypto.generateWaveKey();

      // v2.153.1: the wave exists, so its keys are bound to it (format 2).
      // Only its own server may turn encryption on (v2.155.0), so its id
      // here is its id everywhere; people elsewhere ask for the key.
      const formattedDistribution = await bindInitialKeys(waveKey, waveId, participantIds);

      // Call encrypt endpoint to enable encryption on the wave
      const res = await fetchAPI(`/waves/${waveId}/encrypt`, {
        method: 'POST',
        body: JSON.stringify({ keyDistribution: formattedDistribution })
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to enable encryption');
      }

      // Cache the wave key
      waveKeyCacheRef.current.set(waveId, { waveKey, version: 1 });

      return { success: true, waveKey, allParticipantsHaveE2EE: allHaveE2EE };
    } catch (err) {
      console.error('Enable wave encryption error:', err);
      throw err;
    }
  }, [privateKey, publicKeyBase64, fetchAPI, lookUpKey, bindInitialKeys]);

  // Encrypt a batch of pings from a legacy wave
  const encryptLegacyWaveBatch = useCallback(async (waveId, batchSize = 50) => {
    if (!privateKey) {
      throw new Error('E2EE not unlocked');
    }

    try {
      // Get wave key
      const waveKey = await getWaveKey(waveId);
      if (!waveKey) {
        throw new Error('Wave key not found - enable encryption first');
      }
      refuseStaleSeal(waveId, waveKey);

      // Fetch unencrypted pings
      const res = await fetchAPI(`/waves/${waveId}/unencrypted-pings?limit=${batchSize}`);
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to fetch unencrypted pings');
      }

      const data = await res.json();
      const unencryptedPings = data.pings || data.droplets || [];

      if (unencryptedPings.length === 0) {
        return { success: true, encrypted: 0, hasMore: false, remaining: 0 };
      }

      // Encrypt each ping
      const encryptedPings = await Promise.all(
        unencryptedPings.map(async (ping) => {
          const { ciphertext, nonce } = await crypto.encryptPing(ping.content, waveKey);
          return {
            id: ping.id,
            content: ciphertext,
            nonce
          };
        })
      );

      // Get current key version from cache
      const cached = waveKeyCacheRef.current.get(waveId);
      const keyVersion = cached?.version || 1;

      // Send encrypted pings to server
      const uploadRes = await fetchAPI(`/waves/${waveId}/encrypt-pings`, {
        method: 'POST',
        body: JSON.stringify({
          pings: encryptedPings,
          keyVersion
        })
      });

      if (!uploadRes.ok) {
        const err = await uploadRes.json();
        throw new Error(err.error || 'Failed to upload encrypted pings');
      }

      const result = await uploadRes.json();
      return {
        success: true,
        encrypted: encryptedPings.length,
        hasMore: result.hasMore,
        remaining: result.remaining,
        progress: result.progress,
        encryptionState: result.encryptionState
      };
    } catch (err) {
      console.error('Encrypt legacy batch error:', err);
      throw err;
    }
  }, [privateKey, getWaveKey, fetchAPI, refuseStaleSeal]);

  // ============ Key Rotation ============
  // v2.143.0: a new key whenever someone who held the current one has left.
  // Only the wave's owner, admins and moderators may (Jared, 2026-11-20); the
  // server says which waves, and checks the new key reaches exactly the
  // people still in the wave.
  // onlyIfNeeded (v2.153.0): for pending renewals, re-checked just before
  // renewing, so two pages or devices that both saw it pending renew once.
  const rotateWaveKey = useCallback(async (waveId, { onlyIfNeeded = false } = {}) => {
    if (!privateKey || !publicKeyBase64) {
      throw new Error('E2EE not unlocked');
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const [membersRes, keysRes, waveRes] = await Promise.all([
        fetchAPI(`/waves/${waveId}/participants/keys`), fetchAPI(`/waves/${waveId}/keys/all`), fetchAPI(`/waves/${waveId}`),
      ]);
      if (!membersRes.ok || !keysRes.ok) throw new Error('Failed to list the people in this wave');
      const { participants = [] } = await membersRes.json();
      const { currentKeyVersion = 1, originWaveId } = await keysRes.json();
      const waveInfo = waveRes.ok ? await waveRes.json() : {};
      if (onlyIfNeeded && waveRes.ok && !waveInfo.rekeyNeeded) return { success: true, skipped: true };
      const travellers = waveInfo.travellers || [];
      const origin = originWaveId || waveId;
      const nextVersion = currentKeyVersion + 1;
      const me = participants.find(p => p.publicKey === publicKeyBase64)?.userId;
      const sealMe = await getSealIdentity();

      // v2.153.0: bound to the new version, for everyone here and, through
      // their servers, everyone elsewhere whose signed keys can be found.
      // Someone left out asks for it later.
      const waveKey = await crypto.generateWaveKey();
      const keyDistribution = [{
        userId: null, senderPublicKey: publicKeyBase64, format: 2,
        encryptedWaveKey: await wrapFor(waveKey, origin, nextVersion, { publicKey: publicKeyBase64, address: crypto.personAddress(sealMe.userId, sealMe.nodeName) }),
      }];
      for (const p of participants) {
        if (!p.publicKey || p.userId === me) continue;
        const recipient = await recipientOf(p.userId);
        if (!recipient) continue;
        keyDistribution.push({ userId: p.userId, senderPublicKey: publicKeyBase64, format: 2, encryptedWaveKey: await wrapFor(waveKey, origin, nextVersion, recipient) });
      }
      for (const t of travellers) {
        if (!t.userId || !t.nodeName) continue;
        const recipient = await recipientOf(t.userId, t.nodeName).catch(() => null);
        if (!recipient) continue;
        keyDistribution.push({ remote: { nodeName: t.nodeName, userId: t.userId }, senderPublicKey: publicKeyBase64, format: 2,
          encryptedWaveKey: await wrapFor(waveKey, origin, nextVersion, recipient) });
      }

      const res = await fetchAPI(`/waves/${waveId}/key/rotate`, {
        method: 'POST',
        body: JSON.stringify({ keyDistribution, keyVersion: nextVersion, ...(onlyIfNeeded ? { ifNeeded: true } : {}) })
      });
      if (res.ok) {
        const { newKeyVersion, skipped } = await res.json();
        if (skipped) return { success: true, skipped: true, newKeyVersion };
        keyGenerationRef.current++;
        waveKeyCacheRef.current.delete(waveId);
        waveKeyInFlightRef.current.delete(waveId);
        keyListInFlightRef.current.delete(waveId);
        waveKeyCacheRef.current.set(waveId, { waveKey, version: newKeyVersion });
        return { success: true, newKeyVersion };
      }
      const err = await res.json().catch(() => ({}));
      if (err.code !== 'KEY_MEMBERS_CHANGED') throw new Error(err.error || 'Failed to rotate wave key');
      // Renewed meanwhile, by another device or page (v2.153.0): done, unless
      // it still needs one.
      const still = await fetchAPI(`/waves/${waveId}`).then(r => r.ok ? r.json() : null).catch(() => null);
      if (still && !still.rekeyNeeded) return { success: true, skipped: true };
    }
    throw new Error('The people in this wave kept changing; the key will be renewed later');
  }, [privateKey, publicKeyBase64, fetchAPI, getSealIdentity, recipientOf, wrapFor]);

  // Renew every wave this person should, and answer key requests made while
  // this device was away: on unlock, when told, on reconnect, every ten minutes.
  const runPendingRotations = useCallback(() => {
    if (!privateKey || !publicKeyBase64) return Promise.resolve();
    if (rotationRunRef.current) return rotationRunRef.current;
    const run = (async () => {
      try {
        const res = await fetchAPI('/e2ee/rekey-needed');
        if (!res.ok) return;
        const { waves = [] } = await res.json();
        for (const { id } of waves) {
          try {
            const done = await rotateWaveKey(id, { onlyIfNeeded: true });
            if (!done?.skipped) console.log(`E2EE: renewed the key for wave ${id}`);
          } catch (err) {
            console.warn(`E2EE: could not renew the key for wave ${id}:`, err.message);
          }
        }
      } catch (err) {
        console.warn('E2EE: pending rotations unavailable:', err.message);
      }
      // Key requests made while this device was away (v2.145.5): a request
      // was only pushed to whoever was online at that moment.
      try {
        const res = await fetchAPI('/e2ee/key-requests');
        if (res.ok) {
          const { requests = [] } = await res.json();
          for (const r of requests) await grantWaveKey(r.waveId, r.requestId, r.requesterId, r.versions, r.remote || null);
        }
      } catch (err) {
        console.warn('E2EE: pending key requests unavailable:', err.message);
      }
    })().finally(() => { rotationRunRef.current = null; });
    rotationRunRef.current = run;
    return run;
  }, [privateKey, publicKeyBase64, fetchAPI, rotateWaveKey, grantWaveKey]);

  useEffect(() => {
    if (!privateKey || !publicKeyBase64) return undefined;
    runPendingRotations();
    const timer = setInterval(runPendingRotations, 10 * 60 * 1000);
    return () => clearInterval(timer);
  }, [privateKey, publicKeyBase64, runPendingRotations]);

  // ============ Self-Service Key Reset ============
  // Called when the user's E2EE keys can't be unlocked (e.g. after a password reset).
  // Wipes server-side keys so fresh setup runs on next login.
  const resetE2EEKeys = useCallback(async () => {
    if (!token) throw new Error('Not authenticated');

    const res = await fetchAPI('/e2ee/keys/reset', { method: 'POST' });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Failed to reset keys');
    }

    clearSessionCache();
    return await res.json();
  }, [token, fetchAPI, clearSessionCache]);

  // ============ Clear on Logout ============
  const clearE2EE = useCallback(() => {
    historyAskedRef.current.clear();
    lockSaltRef.current = null;
    unsettledLocksRef.current = [];
    setPrivateKey(null);
    setPublicKey(null);
    setPublicKeyBase64(null);
    setE2eeStatus(null);
    statusRunRef.current++;
    setStatusProblem(null);
    setNeedsPassphrase(false);
    setNeedsSetup(false);
    keyGenerationRef.current++;
    waveKeyCacheRef.current.clear();
    gmKeysRef.current?.clear();
    waveKeyInFlightRef.current.clear();
    versionKeyInFlightRef.current.clear();
    keyListInFlightRef.current.clear();
    forgetBadCopies();
    keyRecordsRef.current = null;
    sealIdentityRef.current = null;
    statementsRef.current.clear();
    verdictsRef.current.clear();
    messageIdsRef.current.clear();
    originIdsRef.current.clear();
    remoteInfoRef.current.clear();
    wrapperAskedRef.current.clear();
    wrapperChecksRef.current.clear();
    signerRef.current = null;
    setMyIdentity(null);
    setEnrollment(null);
    setKeyChanges([]);
    clearSessionCache();
    sessionRestoreAttempted.current = false;
    restorePromiseRef.current = null;
  }, [clearSessionCache, forgetBadCopies]);

  // Signed out, by any route, means the key goes (v2.114.1). Only the gate's
  // own logout button used to call clearE2EE: Settings → LOGOUT, a revoked or
  // expired session all left the unlocked key in memory and the remembered one
  // in localStorage, next to the session key that decrypts it. AuthProvider
  // reads the token synchronously from storage, so a null token on mount is a
  // real sign-out too — which also sweeps keys those older sign-outs left behind.
  useEffect(() => {
    if (!token) clearE2EE();
  }, [token, clearE2EE]);

  // ============ Invalidate wave key cache ============
  // Batch 3C (K2): the server refused something sealed with an older key
  // (KEY_RENEWED, raised by useAPI): this device missed a renewal. Drop every
  // wave's current key and the GM keys, so the next seal fetches them; the
  // older versions, which only open, stay.
  useEffect(() => {
    const onRenewed = () => {
      keyGenerationRef.current++;
      waveKeyInFlightRef.current.clear();
      for (const key of [...waveKeyCacheRef.current.keys()]) if (!key.includes(':')) waveKeyCacheRef.current.delete(key);
      gmKeysRef.current.clear();
      staleAskedRef.current.clear();
    };
    window.addEventListener('cortex:key-renewed', onRenewed);
    return () => window.removeEventListener('cortex:key-renewed', onRenewed);
  }, []);

  const invalidateWaveKey = useCallback((waveId) => {
    keyGenerationRef.current++;
    staleAskedRef.current.delete(waveId);
    waveKeyInFlightRef.current.delete(waveId);
    keyListInFlightRef.current.delete(waveId);
    for (const key of [...versionKeyInFlightRef.current.keys()]) {
      if (key.startsWith(`${waveId}:`)) versionKeyInFlightRef.current.delete(key);
    }
    waveKeyCacheRef.current.delete(waveId);
    for (const key of [...waveKeyCacheRef.current.keys()]) {
      if (key.startsWith(`${waveId}:`)) waveKeyCacheRef.current.delete(key);
    }
    // Something offered in place of a bad copy is looked for again (v2.185.12).
    for (const key of [...badCopiesRef.current.keys()]) if (key.startsWith(`${waveId}:`)) badCopiesRef.current.delete(key);
  }, []);

  // ============ Distribute key to new participant ============
  const distributeKeyToParticipant = useCallback(async (waveId, userId) => {
    if (!privateKey || !publicKeyBase64) {
      throw new Error('E2EE not unlocked');
    }

    // v2.143.0: this passed the cache entry ({ waveKey, version }) as the key
    // and sent an unserialised body, so it never worked; newcomers got the key
    // through a key request instead, which is still the usual way.
    const waveKey = await getWaveKey(waveId);
    if (!waveKey) {
      throw new Error('Wave key not found - reload the wave first');
    }
    refuseStaleSeal(waveId, waveKey);

    try {
      const recipient = await recipientOf(userId);
      if (!recipient) {
        throw new Error('Participant does not have E2EE set up');
      }

      // Bound to the wave, its current version and them (v2.153.0).
      const version = waveKeyCacheRef.current.get(waveId)?.version || 1;
      const distributeRes = await fetchAPI(`/waves/${waveId}/key/distribute`, {
        method: 'POST',
        body: JSON.stringify({
          userId,
          encryptedWaveKey: await wrapFor(waveKey, await originOf(waveId), version, recipient),
          senderPublicKey: publicKeyBase64,
          format: 2,
        })
      });

      if (!distributeRes.ok) {
        const error = await distributeRes.json().catch(() => ({}));
        throw new Error(error.error || 'Failed to distribute key');
      }

      return true;
    } catch (err) {
      console.error('Distribute key to participant error:', err);
      throw err;
    }
  }, [privateKey, publicKeyBase64, fetchAPI, getWaveKey, recipientOf, wrapFor, originOf, refuseStaleSeal]);

  // ============ Encrypted Contacts (v2.18.0) ============

  // Get encrypted contacts from server and decrypt
  const getEncryptedContacts = useCallback(async () => {
    if (!privateKey || !publicKey) {
      throw new Error('E2EE not unlocked');
    }

    try {
      const res = await fetchAPI('/contacts/encrypted');
      if (!res.ok) {
        throw new Error('Failed to fetch encrypted contacts');
      }

      const data = await res.json();

      if (!data.encrypted) {
        return { contacts: null, needsMigration: true };
      }

      // Decrypt the contact list
      const contacts = await crypto.decryptContactList(
        data.encryptedData,
        data.nonce,
        privateKey,
        publicKey
      );

      return {
        contacts,
        version: data.version,
        updatedAt: data.updatedAt,
        needsMigration: false
      };
    } catch (err) {
      console.error('Get encrypted contacts error:', err);
      throw err;
    }
  }, [privateKey, publicKey, fetchAPI]);

  // Encrypt and save contacts to server
  const saveEncryptedContacts = useCallback(async (contacts, expectedVersion = null) => {
    if (!privateKey || !publicKey) {
      throw new Error('E2EE not unlocked');
    }

    try {
      // Encrypt the contact list
      const { encryptedData, nonce } = await crypto.encryptContactList(
        contacts,
        privateKey,
        publicKey
      );

      // Save to server
      const res = await fetchAPI('/contacts/encrypted', {
        method: 'PUT',
        body: JSON.stringify({
          encryptedData,
          nonce,
          expectedVersion
        })
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to save encrypted contacts');
      }

      const data = await res.json();
      return { success: true, version: data.version };
    } catch (err) {
      console.error('Save encrypted contacts error:', err);
      throw err;
    }
  }, [privateKey, publicKey, fetchAPI]);

  // Get migration status for encrypted contacts
  const getContactsMigrationStatus = useCallback(async () => {
    try {
      const res = await fetchAPI('/contacts/encrypted/status');
      if (!res.ok) {
        throw new Error('Failed to get contacts migration status');
      }
      return await res.json();
    } catch (err) {
      console.error('Get contacts migration status error:', err);
      throw err;
    }
  }, [fetchAPI]);

  // Migrate existing plaintext contacts to encrypted storage
  const migrateContactsToEncrypted = useCallback(async () => {
    if (!privateKey || !publicKey) {
      throw new Error('E2EE not unlocked');
    }

    try {
      // Fetch current plaintext contacts
      const res = await fetchAPI('/contacts');
      if (!res.ok) {
        throw new Error('Failed to fetch contacts for migration');
      }

      const plaintextContacts = await res.json();

      if (plaintextContacts.length === 0) {
        // No contacts to migrate, just create empty encrypted storage
        return await saveEncryptedContacts([]);
      }

      // Encrypt and save the contacts
      const result = await saveEncryptedContacts(plaintextContacts);

      console.log(`E2EE: Migrated ${plaintextContacts.length} contacts to encrypted storage`);
      return result;
    } catch (err) {
      console.error('Migrate contacts to encrypted error:', err);
      throw err;
    }
  }, [privateKey, publicKey, fetchAPI, saveEncryptedContacts]);

  // ============ Context Value ============
  const value = {
    // Status
    e2eeStatus,
    statusProblem,
    isE2EEEnabled: e2eeStatus?.enabled || false,
    isUnlocked: !!privateKey,
    needsPassphrase,
    needsSetup,
    isUnlocking,
    unlockError,

    // Keys (for display/verification only)
    publicKeyBase64,

    // Actions
    checkE2EEStatus,
    setupE2EE,
    unlockE2EE,
    openKeys,
    lockKeys,
    adoptKeys,
    isLoginPassword,
    regenerateRecoveryKey,
    recoveryKeyStanding,
    reencryptWithPassword,
    resetE2EEKeys,
    clearE2EE,

    // Wave operations
    getWaveKey,
    requestWaveKey,
    grantWaveKey,
    hasUnreadableKey, // v2.185.12
    forgetRemoteKeys,
    createWaveWithEncryption,
    invalidateWaveKey,
    rotateWaveKey,
    runPendingRotations,
    distributeKeyToParticipant,

    // Keys seen (v2.143.0)
    lookUpKey,
    keyChanges,
    acknowledgeKeyChange,

    // Fingerprints and verification (v2.149.0; of the identity since v2.150.0)
    myFingerprint,
    myIdentity,
    refreshIdentity,
    enrollment,
    checkEnrollment,
    enrollmentFinished,
    checkRecoveryKey,
    checkIdentityKey,
    createIdentity,
    replaceIdentity,
    keepIdentity,
    replaceKeys,
    newRecoveryKey: crypto.generateRecoveryKey,
    describeKey,
    markKeyVerified,
    unmarkKeyVerified,
    keyStandingOf,
    keyRecordsTick,

    // Signed pings (v2.151.0)
    pingMark,
    verdictTick,

    // Legacy wave migration
    getWaveEncryptionStatus,
    enableWaveEncryption,
    encryptLegacyWaveBatch,

    // Ping operations
    encryptPing,
    decryptPing,
    encryptSheet,
    decryptSheet,
    encryptTableDoc,
    decryptTableDoc,
    loadGmKeys,
    rotateGmKey,
    grantGmKey,
    encryptGmDoc,
    decryptGmDoc,

    // Audio operations (v2.3.0)
    encryptAudioChunk,
    decryptAudioChunk,

    // Encrypted contacts (v2.18.0)
    getEncryptedContacts,
    saveEncryptedContacts,
    getContactsMigrationStatus,
    migrateContactsToEncrypted,

    // Crypto availability check
    isCryptoAvailable: crypto.isCryptoAvailable()
  };

  return (
    <E2EEContext.Provider value={value}>
      {children}
    </E2EEContext.Provider>
  );
}

export default E2EEContext;
