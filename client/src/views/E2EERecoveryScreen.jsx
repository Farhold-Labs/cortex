import React, { useState } from 'react';

// Getting back into your encrypted messages after a password reset (batch B1).
//
// The keys are still locked by the password from before. Until v2.179.2 this
// moment offered only to reset them, which loses the messages they open, though
// the previous password or the recovery key opens them too. The order here is
// the point: what brings everything back first, starting over last and apart.
//
// Once open, the keys are locked with the current password, or this screen
// would be back at every new sign-in. `signInPassword` is the one just signed in
// with, when there is one; otherwise it is asked for, and checked by the server.
// `remote`: an account from another server has no password here, only a
// passphrase of its own for these keys.

const overlay = { position: 'fixed', inset: 0, backgroundColor: 'var(--bg-base)', overflowY: 'auto', display: 'flex', padding: '20px', zIndex: 10000 };
const card = { margin: 'auto', backgroundColor: 'var(--bg-elevated)', border: '1px solid var(--border-primary)', borderRadius: '8px', padding: '24px', maxWidth: '420px', width: '100%', boxSizing: 'border-box' };
const base = { width: '100%', padding: '12px', borderRadius: '4px', fontFamily: 'inherit', fontSize: '14px', cursor: 'pointer', marginBottom: '10px' };
const primary = { ...base, background: 'var(--accent-green)', border: 'none', color: 'var(--bg-base)', fontWeight: 'bold' };
const plain = { ...base, background: 'transparent', border: '1px solid var(--border-secondary)', color: 'var(--text-secondary)' };
const link = { ...base, background: 'none', border: 'none', color: 'var(--text-secondary)', textDecoration: 'underline', marginBottom: 0 };
const danger = { ...base, background: 'transparent', border: '1px solid var(--accent-orange)', color: 'var(--accent-orange)' };
const input = { width: '100%', boxSizing: 'border-box', padding: '12px', backgroundColor: 'var(--bg-base)', border: '1px solid var(--border-secondary)', borderRadius: '4px', color: 'var(--text-primary)', fontFamily: 'inherit', fontSize: '16px', marginBottom: '12px' };
const text = { color: 'var(--text-secondary)', fontSize: '14px', lineHeight: 1.5, marginTop: 0, marginBottom: '16px' };
const label = { display: 'block', color: 'var(--text-secondary)', fontSize: '12px', marginBottom: '4px' };

const RECOVERY_KEY = /^[A-Z0-9]{24}$/;

export default function E2EERecoveryScreen({ signInPassword, remote = false, openKeys, lockKeys, adoptKeys, isLoginPassword, onBack = null, onNotNow, onStartOver, onLogout }) {
  const [step, setStep] = useState('choose'); // choose | password | recovery | lock | notLocked | startOver
  const [opened, setOpened] = useState(null);
  const [value, setValue] = useState('');
  const [again, setAgain] = useState('');
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Why the keys aren't locked with the current password: only what lockKeys
  // knows (2026-12). LOCK_NOT_STORED alone means the old lock still stands.
  const [notLockedWhy, setNotLockedWhy] = useState(null);

  const go = (next) => { setStep(next); setValue(''); setAgain(''); setUnderstood(false); setError(null); };
  const run = async (fn) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await fn(); } catch (err) { setError(err.message || 'Something went wrong. Please try again.'); } finally { setBusy(false); }
  };

  // Lock with a password known to be the right one, then start using the keys.
  const lockAndEnter = async (keys, password) => {
    try {
      await lockKeys(keys, password);
    } catch (err) {
      // The keys are open here: say exactly what is known about the lock, and
      // let the person in. Only a read-back that found the old lock says it
      // still works (2026-12, Codex on 21ae8ea).
      console.warn('E2EE: the keys could not be locked with the current password:', err.code || err.message);
      if (err.code === 'KEYS_CHANGED') { setOpened(null); go('choose'); throw err; }
      // Trying again replaces the lock found now, by the person's choice.
      setOpened((err.code === 'LOCK_CHANGED' || err.code === 'LOCK_EARLIER_TRY') && err.currentSalt ? { ...keys, lockSalt: err.currentSalt } : keys);
      setNotLockedWhy(err.code || 'LOCK_UNCONFIRMED');
      go('notLocked');
      return;
    }
    await adoptKeys(keys);
  };

  const open = (e) => {
    e.preventDefault();
    run(async () => {
      let keys;
      if (step === 'password') keys = await openKeys({ password: value });
      else {
        const key = value.replace(/[\s-]/g, '').toUpperCase();
        if (!RECOVERY_KEY.test(key)) throw new Error('A recovery key has 24 letters and digits, in six groups of four.');
        keys = await openKeys({ recoveryKey: key });
      }
      setOpened(keys);
      if (signInPassword && !remote) await lockAndEnter(keys, signInPassword);
      else go('lock');
    });
  };

  const lock = (e) => {
    e.preventDefault();
    run(async () => {
      if (remote) {
        if (value.length < 8) throw new Error('Use at least 8 characters.');
        if (value !== again) throw new Error('The two passphrases are not the same.');
      } else if (!(await isLoginPassword(value))) {
        throw new Error("That isn't the password you sign in with now.");
      }
      await lockAndEnter(opened, value);
    });
  };

  const errorLine = error && <p role="alert" style={{ color: 'var(--accent-orange)', fontSize: '13px', marginTop: 0, marginBottom: '12px' }}>{error}</p>;
  const title = (t, color = 'var(--accent-green)') => <h2 style={{ color, marginTop: 0, marginBottom: '8px', fontSize: '20px' }}>{t}</h2>;
  const back = <button type="button" disabled={busy} onClick={() => go('choose')} style={link}>Back</button>;

  let body;
  if (step === 'password' || step === 'recovery') {
    const isKey = step === 'recovery';
    body = (
      <form onSubmit={open}>
        {title(isKey ? 'Use Your Recovery Key' : 'Use Your Previous Password')}
        <p style={text}>{isKey
          ? 'The 24 letters and digits you were given when you set up encryption, or made later in Settings.'
          : 'The password you signed in with before it was changed or reset.'}</p>
        <label style={label} htmlFor="e2ee-open">{isKey ? 'Recovery key' : 'Previous password'}</label>
        <input id="e2ee-open" type={isKey ? 'text' : 'password'} value={value} onChange={(e) => setValue(e.target.value)}
          placeholder={isKey ? 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX' : ''} autoComplete="off" autoCapitalize={isKey ? 'characters' : 'none'} spellCheck={false} autoFocus
          style={isKey ? { ...input, fontFamily: 'monospace', textTransform: 'uppercase' } : input} />
        {errorLine}
        <button type="submit" disabled={busy || !value} style={primary}>{busy ? 'Opening…' : 'Open My Messages'}</button>
        {back}
      </form>
    );
  } else if (step === 'lock') {
    body = (
      <form onSubmit={lock}>
        {title('Your Keys Are Open')}
        <p style={text}>{remote
          ? 'Choose a new passphrase for them, so that you can open them next time. You will need it when you sign in on a new device.'
          : 'Enter the password you sign in with now. Your keys will be locked with it, so you only need that one from here on.'}</p>
        <label style={label} htmlFor="e2ee-lock">{remote ? 'New passphrase (8 characters or more)' : 'Current password'}</label>
        <input id="e2ee-lock" type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete={remote ? 'new-password' : 'current-password'} autoFocus style={input} />
        {remote && (<>
          <label style={label} htmlFor="e2ee-lock2">The same again</label>
          <input id="e2ee-lock2" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" style={input} />
        </>)}
        {errorLine}
        <button type="submit" disabled={busy || !value} style={primary}>{busy ? 'Saving…' : 'Save and Continue'}</button>
        <button type="button" disabled={busy} onClick={() => run(() => adoptKeys(opened))} style={link}>Continue without saving</button>
      </form>
    );
  } else if (step === 'notLocked') {
    body = (
      <div>
        {title('Your Keys Are Open', 'var(--accent-amber)')}
        <p style={text}>{notLockedWhy === 'LOCK_NOT_STORED'
          ? "They couldn't be locked with your current password just now, so they still open with what you used a moment ago. Nothing is lost. If you go on, you will be asked again at your next sign-in."
          : notLockedWhy === 'LOCK_CHANGED'
            ? 'They were locked again on another device meanwhile, with a different password or passphrase, so nothing was stored here. They are open here now. Next time, open them with the one chosen there, or try again to lock them with yours.'
            : notLockedWhy === 'LOCK_EARLIER_TRY'
              ? 'They were locked with what you entered on an earlier try here, not with this. They are open here now. Next time, open them with that, or try again to lock them with this.'
            : "Couldn't confirm whether they were locked with your current password: the connection may have dropped. They are open here now. Try again, or go on; if it wasn't stored you will be asked at your next sign-in."}</p>
        <button type="button" disabled={busy} onClick={() => (signInPassword && !remote ? run(() => lockAndEnter(opened, signInPassword)) : go('lock'))} style={primary}>{busy ? 'Saving…' : 'Try Again'}</button>
        <button type="button" disabled={busy} onClick={() => run(() => adoptKeys(opened))} style={plain}>Continue Anyway</button>
        {errorLine}
      </div>
    );
  } else if (step === 'startOver') {
    body = (
      <div>
        {title('Start Over With New Keys', 'var(--accent-orange)')}
        <p style={text}>This deletes your encryption keys. It can't be undone.</p>
        <ul style={{ ...text, paddingLeft: '20px' }}>
          <li>Your encrypted messages stay unreadable until someone else in the conversation is online to give you its key again.</li>
          <li>Conversations nobody else is in are lost for good.</li>
          <li>Your previous password and your recovery key will no longer open anything older.</li>
        </ul>
        <label style={{ ...text, display: 'flex', gap: '10px', alignItems: 'flex-start', cursor: 'pointer' }}>
          <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} style={{ width: '18px', height: '18px', marginTop: '2px', flexShrink: 0 }} />
          <span>I have neither my previous password nor my recovery key, and I understand what I will lose.</span>
        </label>
        {errorLine}
        <button type="button" disabled={busy || !understood} onClick={() => run(onStartOver)} style={{ ...danger, opacity: understood ? 1 : 0.5 }}>{busy ? 'Deleting…' : 'Delete My Keys and Sign Out'}</button>
        {back}
      </div>
    );
  } else {
    body = (
      <div>
        {title('Unlock Your Encrypted Messages')}
        <p style={text}>{remote
          ? 'Your encryption keys have their own passphrase. If you have forgotten it, your recovery key opens them.'
          : "Your encryption keys aren't open yet. If your password was changed or reset, they are still locked with the one from before. Your messages are not lost."}</p>
        {errorLine}
        {!remote && <button type="button" onClick={() => go('password')} style={primary}>Use My Previous Password</button>}
        <button type="button" onClick={() => go('recovery')} style={remote ? primary : plain}>Use My Recovery Key</button>
        <button type="button" onClick={onNotNow} style={plain}>Not Now</button>
        <p style={{ ...text, fontSize: '12px' }}>Not now: the app opens, encrypted messages stay locked, and you are asked again next time.</p>
        {onBack && <button type="button" onClick={onBack} style={link}>Back to my password</button>}
        <button type="button" onClick={() => go('startOver')} style={link}>I have neither</button>
        <button type="button" onClick={onLogout} style={link}>Log out</button>
      </div>
    );
  }
  return <div style={overlay}><div style={card}>{body}</div></div>;
}
