import React, { useState, useEffect, useRef } from 'react';
import { storage } from '../utils/storage.js';
import { useAuth } from '../hooks/useAPI.js';
import { useE2EE } from '../../e2ee-context.jsx';
import { E2EESetupModal, PassphraseUnlockModal } from '../../e2ee-components.jsx';
import { LoadingSpinner } from '../components/ui/SimpleComponents.jsx';
import SessionExpiryModal from '../components/session/SessionExpiryModal.jsx';
import MainApp from './MainApp.jsx';
import { IdentityPrompt, SignupRecoveryKey } from '../components/ui/KeyFingerprint.jsx';

// Shown when auto-unlock fails because login password ≠ E2EE passphrase.
// Gives the user a clear exit: reset their keys (wiped server-side, re-setup on
// next login) or log out to try the forgot-password flow.
function E2EEMismatchScreen({ onReset, onLogout }) {
  const [confirming, setConfirming] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [resetError, setResetError] = useState(null);

  const handleConfirmReset = async () => {
    setIsResetting(true);
    setResetError(null);
    try {
      await onReset();
    } catch (err) {
      setResetError(err.message || 'Reset failed. Please try again.');
      setIsResetting(false);
    }
  };

  const overlayStyle = { position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', zIndex: 10000 };
  const cardStyle = { backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-primary)', borderRadius: '8px', padding: '24px', maxWidth: '400px', width: '100%', boxShadow: '0 0 30px var(--glow-green)' };
  const primaryBtn = { width: '100%', padding: '12px', backgroundColor: 'var(--accent-orange)', border: 'none', borderRadius: '4px', color: 'var(--bg-base)', fontFamily: 'inherit', fontSize: '14px', fontWeight: 'bold', cursor: 'pointer', marginBottom: '10px' };
  const secondaryBtn = { width: '100%', padding: '12px', backgroundColor: 'transparent', border: '1px solid var(--border-secondary)', borderRadius: '4px', color: 'var(--text-secondary)', fontFamily: 'inherit', fontSize: '14px', cursor: 'pointer' };

  return (
    <div style={overlayStyle}>
      <div style={cardStyle}>
        <h2 style={{ color: 'var(--accent-orange)', marginBottom: '8px', fontSize: '20px' }}>Encryption Locked</h2>
        <p style={{ color: 'var(--text-secondary)', marginBottom: '20px', fontSize: '14px' }}>
          Your encryption keys couldn't be unlocked with your current password. This can happen after a password reset.
        </p>

        {!confirming ? (
          <>
            <button onClick={() => setConfirming(true)} style={primaryBtn}>
              Reset Encryption Keys
            </button>
            <button onClick={onLogout} style={secondaryBtn}>
              Log Out
            </button>
          </>
        ) : (
          <>
            <div style={{ backgroundColor: 'var(--overlay-amber)', padding: '12px', borderRadius: '4px', marginBottom: '16px', border: '1px solid var(--accent-amber)' }}>
              <p style={{ color: 'var(--accent-amber)', fontSize: '13px', margin: 0 }}>
                Some content may be temporarily unreadable.
              </p>
            </div>
            {resetError && (
              <p style={{ color: 'var(--accent-orange)', fontSize: '12px', marginBottom: '8px' }}>{resetError}</p>
            )}
            <button onClick={handleConfirmReset} disabled={isResetting} style={primaryBtn}>
              {isResetting ? 'Resetting...' : 'Confirm Reset'}
            </button>
            <button onClick={() => setConfirming(false)} disabled={isResetting} style={secondaryBtn}>
              Cancel
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// The server couldn't be asked whether this person has encryption keys
// (CORTEX-SEC-012). That is never taken as "no": it asks again by itself, and
// nothing here can make, replace or remove a key.
const RETRY_MS = [3000, 6000, 12000, 30000];

function E2EEStatusProblem({ problem, onRetry, onOpenLocked, onLogout }) {
  const tries = useRef(0);
  useEffect(() => {
    const timer = setTimeout(onRetry, RETRY_MS[Math.min(tries.current++, RETRY_MS.length - 1)]);
    window.addEventListener('online', onRetry);
    return () => { clearTimeout(timer); window.removeEventListener('online', onRetry); };
  }, [problem, onRetry]);

  const button = { width: '100%', padding: '12px', borderRadius: '4px', fontFamily: 'inherit', fontSize: '14px', cursor: 'pointer', marginBottom: '10px' };
  const quiet = { ...button, background: 'transparent', border: '1px solid var(--border-secondary)', color: 'var(--text-secondary)' };
  return (
    <div style={{ position: 'fixed', inset: 0, backgroundColor: 'var(--bg-base)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', zIndex: 10000 }}>
      <div role="alert" style={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-primary)', borderRadius: '8px', padding: '24px', maxWidth: '400px', width: '100%' }}>
        <h2 style={{ color: 'var(--accent-amber)', marginBottom: '8px', fontSize: '20px' }}>Couldn't Check Your Encryption</h2>
        <p style={{ color: 'var(--text-secondary)', marginBottom: '20px', fontSize: '14px' }}>
          The server didn't give a clear answer. This is usually a passing connection problem. Your encryption keys have not been changed. Cortex will keep trying.
        </p>
        <button onClick={onRetry} style={{ ...button, background: 'var(--accent-green)', border: 'none', color: 'var(--bg-base)', fontWeight: 'bold' }}>Try Again</button>
        <button onClick={onOpenLocked} style={quiet}>Open With Encryption Locked</button>
        <button onClick={onLogout} style={quiet}>Log Out</button>
      </div>
    </div>
  );
}

// Sign-up's recovery key couldn't be checked (2026-12). Nothing is assumed:
// the app opens only once the server says whether it is still owed.
function EnrollmentCheckProblem({ onRetry, onLogout }) {
  const tries = useRef(0);
  useEffect(() => {
    const timer = setTimeout(onRetry, RETRY_MS[Math.min(tries.current++, RETRY_MS.length - 1)]);
    window.addEventListener('online', onRetry);
    return () => { clearTimeout(timer); window.removeEventListener('online', onRetry); };
  }, [onRetry]);
  const button = { width: '100%', padding: '12px', borderRadius: '4px', fontFamily: 'inherit', fontSize: '14px', cursor: 'pointer', marginBottom: '10px' };
  return (
    <div style={{ position: 'fixed', inset: 0, backgroundColor: 'var(--bg-base)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', zIndex: 10000 }}>
      <div role="alert" style={{ backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-primary)', borderRadius: '8px', padding: '24px', maxWidth: '400px', width: '100%' }}>
        <h2 style={{ color: 'var(--accent-amber)', marginBottom: '8px', fontSize: '20px' }}>Couldn't Check Your Recovery Key</h2>
        <p style={{ color: 'var(--text-secondary)', marginBottom: '20px', fontSize: '14px' }}>
          The server didn't answer whether your recovery key is set up. This is usually a passing connection problem. Nothing has been changed. Cortex will keep trying.
        </p>
        <button onClick={onRetry} style={{ ...button, background: 'var(--accent-green)', border: 'none', color: 'var(--bg-base)', fontWeight: 'bold' }}>Try Again</button>
        <button onClick={onLogout} style={{ ...button, background: 'transparent', border: '1px solid var(--border-secondary)', color: 'var(--text-secondary)' }}>Log Out</button>
      </div>
    </div>
  );
}

function E2EEAuthenticatedApp({ sharePingId, logout }) {
  const { getPendingPassword, clearPendingPassword, sessionExpiring, sessionExpired, reauth } = useAuth();
  const {
    e2eeStatus,
    statusProblem,
    needsPassphrase,
    needsSetup,
    isUnlocking,
    unlockError,
    checkE2EEStatus,
    setupE2EE,
    unlockE2EE,
    recoverWithPassphrase,
    resetE2EEKeys,
    clearE2EE,
    isCryptoAvailable,
    isUnlocked,
    enrollment,
    checkEnrollment,
    enrollmentFinished,
  } = useE2EE();

  const [isSettingUp, setIsSettingUp] = useState(false);
  const [autoUnlockAttempted, setAutoUnlockAttempted] = useState(false);
  const [autoUnlockFailed, setAutoUnlockFailed] = useState(false);
  const [passwordMismatch, setPasswordMismatch] = useState(false); // True if auto-unlock failed due to wrong password
  // Encryption has to be set up and there is no login password to derive it
  // from (v2.108.0). That is every account arriving from another server — it
  // has no password here — and anyone who reloaded before auto-setup ran.
  // They were shown a bare spinner forever: the passphrase dialog for exactly
  // this case existed, imported and never rendered. Once open it stays open
  // until it finishes, because its last step (the recovery key) comes AFTER
  // setup succeeds, when needsSetup has already gone false.
  const [manualSetup, setManualSetup] = useState(false);
  // True from the moment that dialog starts making keys, so that the account
  // having keys then is its own doing and not a reason to close it.
  const makingKeysRef = useRef(false);
  const [openLocked, setOpenLocked] = useState(false);
  // Sign-up just made this person's keys: show their recovery key, then make
  // the fingerprint with it (v2.179.3). The key itself is never kept across a
  // reload: a key never shown must never be stored (see SignupRecoveryKey).
  // That it is owed is kept, by the server (`enrollment`, 2026-12): a reload
  // or an outage then shows a new key instead of opening the app without one.
  const [signupKey, setSignupKey] = useState(false);

  // Check E2EE status on mount
  useEffect(() => {
    checkE2EEStatus();
  }, [checkE2EEStatus]);

  // Auto-unlock E2EE with pending password (from login)
  useEffect(() => {
    const pendingPassword = getPendingPassword();
    if (needsPassphrase && pendingPassword && !autoUnlockAttempted && !isUnlocking) {
      setAutoUnlockAttempted(true);
      console.log('E2EE: Auto-unlocking with login password...');
      unlockE2EE(pendingPassword)
        .then(() => {
          console.log('E2EE: Auto-unlock successful');
          clearPendingPassword();
        })
        .catch((err) => {
          console.error('E2EE: Auto-unlock failed:', err);
          setAutoUnlockFailed(true);
          // Only when the keys were there and the password didn't open them.
          // Keys that couldn't be fetched get the ordinary unlock screen, not
          // the one that offers to reset them (CORTEX-SEC-012).
          setPasswordMismatch(err.code === 'WRONG_PASSWORD');
          clearPendingPassword();
        });
    }
    // If we need passphrase but there's no pending password (page refresh/PWA reopen),
    // mark auto-unlock as attempted so we show the unlock modal
    if (needsPassphrase && !pendingPassword && !autoUnlockAttempted && !isUnlocking) {
      console.log('E2EE: No pending password, showing unlock modal');
      setAutoUnlockAttempted(true);
      setAutoUnlockFailed(true); // This triggers the unlock modal
      // Don't set passwordMismatch - this is just a reopen, not a failed unlock
    }
  }, [needsPassphrase, autoUnlockAttempted, isUnlocking, getPendingPassword, clearPendingPassword, unlockE2EE]);

  // Auto-setup E2EE with pending password (from registration). Until v2.179.3
  // this also made a recovery key and never showed it, so the fingerprint
  // prompt then asked new people for a key they had never seen. Now no
  // recovery key is made here: SignupRecoveryKey makes one, shows it, and
  // stores it only with the fingerprint, once the person says it is saved.
  useEffect(() => {
    const pendingPassword = getPendingPassword();
    if (needsSetup && pendingPassword && !isSettingUp) {
      console.log('E2EE: Auto-setting up with login password...');
      setIsSettingUp(true);
      setupE2EE(pendingPassword, false, 'auto', { enrollment: true })
        .then(() => {
          console.log('E2EE: Auto-setup successful');
          clearPendingPassword();
          setSignupKey(true);
        })
        .catch((err) => {
          console.error('E2EE: Auto-setup failed:', err);
          // The account has keys already: keep the password, which unlocks them.
          if (err.code !== 'KEYS_EXIST') clearPendingPassword();
        })
        .finally(() => {
          setIsSettingUp(false);
        });
    }
  }, [needsSetup, isSettingUp, getPendingPassword, clearPendingPassword, setupE2EE]);

  useEffect(() => {
    if (needsSetup && !isSettingUp && !getPendingPassword()) setManualSetup(true);
  }, [needsSetup, isSettingUp, getPendingPassword]);

  // It turned out there are keys: this person has to unlock, not set up.
  useEffect(() => {
    if (manualSetup && needsPassphrase && !makingKeysRef.current) setManualSetup(false);
  }, [manualSetup, needsPassphrase]);

  const handleManualSetup = async (passphrase, createRecoveryKey, rememberDuration) => {
    makingKeysRef.current = true;
    try {
      return await setupE2EE(passphrase, createRecoveryKey, rememberDuration, { identity: true });
    } catch (err) {
      makingKeysRef.current = false;
      if (err.code === 'KEYS_EXIST') setManualSetup(false);
      throw err;
    }
  };

  // Handle logout (also clears E2EE state)
  const handleLogout = () => {
    clearPendingPassword();
    clearE2EE();
    logout();
  };

  // Reset E2EE keys then log out — user re-logs in and auto-setup runs with new password
  const handleMismatchReset = async () => {
    await resetE2EEKeys();
    handleLogout();
  };

  // Check if Web Crypto is available
  if (!isCryptoAvailable) {
    return (
      <div style={{ padding: '40px', textAlign: 'center', color: 'var(--text-primary)' }}>
        <h2 style={{ color: 'var(--accent-orange)' }}>Encryption Not Available</h2>
        <p style={{ color: 'var(--text-secondary)' }}>
          Your browser does not support the Web Crypto API required for end-to-end encryption.
          Please use a modern browser (Chrome, Firefox, Safari, Edge) with HTTPS.
        </p>
        <button
          onClick={handleLogout}
          style={{ marginTop: '20px', padding: '10px 20px', backgroundColor: 'var(--accent-orange)', border: 'none', borderRadius: '4px', cursor: 'pointer' }}
        >
          Log Out
        </button>
      </div>
    );
  }

  if (manualSetup) {
    return (
      <E2EESetupModal
        onSetup={handleManualSetup}
        onSkip={handleLogout}
        isLoading={false}
        mode={(() => { const u = storage.getUser(); return (u?.isCrossPort || u?.is_cross_port) ? 'new-passphrase' : 'login-password'; })()}
      />
    );
  }

  // Nothing is known yet, and the check got no answer. Once something is known,
  // a later check that fails changes nothing on screen.
  if (e2eeStatus === null && statusProblem && !openLocked) {
    return (
      <E2EEStatusProblem
        problem={statusProblem}
        onRetry={checkE2EEStatus}
        onOpenLocked={() => setOpenLocked(true)}
        onLogout={handleLogout}
      />
    );
  }

  // Show loading while checking E2EE status
  if (e2eeStatus === null && !openLocked) {
    return <LoadingSpinner message="Checking encryption status..." />;
  }

  // Show loading during auto-setup
  if (needsSetup && isSettingUp) {
    return <LoadingSpinner message="Setting up encryption..." />;
  }

  // Show loading during auto-unlock (only if we have a pending password)
  if (needsPassphrase && isUnlocking && !autoUnlockFailed) {
    return <LoadingSpinner message="Unlocking encryption..." />;
  }

  // Password mismatch: login password ≠ E2EE passphrase (common after password reset)
  // Show simple reset/logout screen — no complex "enter old password" dead-end
  if (needsPassphrase && autoUnlockFailed && passwordMismatch) {
    return <E2EEMismatchScreen onReset={handleMismatchReset} onLogout={handleLogout} />;
  }

  // Page refresh / PWA reopen with no pending password — ask for current passphrase
  if (needsPassphrase && autoUnlockFailed && !passwordMismatch) {
    return (
      <PassphraseUnlockModal
        onUnlock={async (passphrase, rememberDuration) => {
          const result = await unlockE2EE(passphrase, rememberDuration);
          if (sessionExpired) {
            reauth(passphrase).catch(() => {});
          }
          return result;
        }}
        onRecover={recoverWithPassphrase}
        onLogout={handleLogout}
        isLoading={isUnlocking}
        error={unlockError}
      />
    );
  }

  // Waiting for auto-unlock/setup - shouldn't get here but just in case
  if (needsPassphrase && !autoUnlockAttempted) {
    return <LoadingSpinner message="Preparing encryption..." />;
  }
  if (needsSetup && !isSettingUp) {
    return <LoadingSpinner message="Preparing encryption setup..." />;
  }

  // Just signed up, or the server says sign-up's recovery key and fingerprint
  // are still owed: they come before anything else. Until the server has said
  // which (after each unlock), the app doesn't open; with no answer it keeps
  // asking (2026-12).
  if (isUnlocked && (signupKey || enrollment === 'owed')) {
    return <SignupRecoveryKey onDone={() => { setSignupKey(false); enrollmentFinished(); }} />;
  }
  if (isUnlocked && enrollment === 'unknown') {
    return <EnrollmentCheckProblem onRetry={() => checkEnrollment()} onLogout={handleLogout} />;
  }
  if (isUnlocked && enrollment === null) {
    return <LoadingSpinner message="Checking your recovery key..." />;
  }

  // E2EE is unlocked - render the main app
  return (
    <>
      <MainApp sharePingId={sharePingId} />
      <IdentityPrompt />
      {(sessionExpiring || sessionExpired) && <SessionExpiryModal />}
    </>
  );
}
export default E2EEAuthenticatedApp;
