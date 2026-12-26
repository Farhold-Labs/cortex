import React, { useState, useEffect, useCallback, useRef } from 'react';
import { VERSION, API_URL, BASE_URL, PRIVACY_LEVELS, isNativeApp } from '../config/constants.js';
import { CONFIRM_DIALOG, SERVER } from '../../messages.js';
import { storage } from '../utils/storage.js';
import { useAuth } from '../hooks/useAPI.js';
import { useWindowSize } from '../hooks/useWindowSize.js';
import { LoadingSpinner, Toast, Avatar, GlowText, ScanLines } from '../components/ui/SimpleComponents.jsx';

const CrossPortLoginSection = () => {
  const [expanded, setExpanded] = useState(false);
  const [homeNode, setHomeNode] = useState('');
  const [initiating, setInitiating] = useState(false);
  const [crossPortError, setCrossPortError] = useState('');

  const handleInitiate = async () => {
    let node = homeNode.trim();
    if (!node) return;
    if (!/^https?:\/\//i.test(node)) node = `https://${node}`;
    node = node.replace(/\/+$/, '');
    setInitiating(true);
    setCrossPortError('');
    try {
      const res = await fetch(`${API_URL}/cross-port/initiate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ homeServerUrl: node }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to initiate cross-port login');
      sessionStorage.setItem('crossPortHomeUrl', node);
      window.location.href = data.redirectUrl;
    } catch (err) {
      setCrossPortError(err.message || 'Could not reach the home server.');
      setInitiating(false);
    }
  };

  return (
    <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border-subtle)' }}>
      <button
        onClick={() => { setExpanded(e => !e); setCrossPortError(''); }}
        style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem', width: '100%', textAlign: 'center' }}
      >
        Sign in from another Cortex {expanded ? '▲' : '▼'}
      </button>
      {expanded && (
        <div style={{ marginTop: '12px' }}>
          <div style={{ color: 'var(--text-dim)', fontSize: '0.7rem', marginBottom: '8px' }}>HOME SERVER HOSTNAME</div>
          <input
            type="text"
            value={homeNode}
            onChange={e => { setHomeNode(e.target.value); setCrossPortError(''); }}
            placeholder="e.g. cortex.example.com"
            style={{
              width: '100%', padding: '10px 12px', boxSizing: 'border-box',
              background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
              color: 'var(--text-primary)', fontSize: '0.85rem', fontFamily: 'inherit',
            }}
            onKeyDown={e => e.key === 'Enter' && handleInitiate()}
            autoComplete="off"
          />
          {crossPortError && (
            <div style={{ color: 'var(--accent-orange)', fontSize: '0.8rem', marginTop: '8px', padding: '8px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>
              {crossPortError}
            </div>
          )}
          <button
            onClick={handleInitiate}
            disabled={initiating || !homeNode.trim()}
            style={{
              width: '100%', padding: '10px', marginTop: '10px',
              background: initiating ? 'var(--border-subtle)' : 'var(--accent-teal)15',
              border: `1px solid ${initiating ? 'var(--border-primary)' : 'var(--accent-teal)'}`,
              color: initiating ? 'var(--text-muted)' : 'var(--accent-teal)',
              cursor: initiating || !homeNode.trim() ? 'not-allowed' : 'pointer',
              fontFamily: 'monospace', fontSize: '0.8rem',
            }}
          >
            {initiating ? 'CONNECTING...' : 'CONTINUE →'}
          </button>
        </div>
      )}
    </div>
  );
};

const LoginScreen = ({ onAbout }) => {
  const { login, completeMfaLogin, register, logoutNotice, dismissLogoutNotice } = useAuth();
  const [isRegistering, setIsRegistering] = useState(false);
  // Invite links (v2.67.0): ?invite=<token> lands here. Validated up front so a bad or
  // spent link says so immediately instead of after the form is filled in.
  const [inviteToken, setInviteToken] = useState(null);
  const [inviteInfo, setInviteInfo] = useState(null);
  const [inviteError, setInviteError] = useState('');

  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [handle, setHandle] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotStatus, setForgotStatus] = useState({ loading: false, message: '', error: '' });

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('invite');
    if (!token) return;
    setInviteToken(token);
    setIsRegistering(true);
    fetch(`${API_URL}/invites/${encodeURIComponent(token)}`)
      .then(r => r.json())
      .then(data => {
        if (data.valid) {
          setInviteInfo(data);
          if (data.email) setEmail(data.email);
        } else {
          setInviteError(data.error || 'This invitation is not valid');
          setInviteToken(null);
        }
      })
      .catch(() => setInviteError('Could not check that invitation — try again'));
  }, []);

  // MFA state
  const [mfaRequired, setMfaRequired] = useState(false);
  const [mfaChallenge, setMfaChallenge] = useState(null);
  const [mfaMethods, setMfaMethods] = useState([]);
  const [mfaMethod, setMfaMethod] = useState('totp');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaLoading, setMfaLoading] = useState(false);
  const [emailCodeSent, setEmailCodeSent] = useState(false);
  const [emailCodeSending, setEmailCodeSending] = useState(false);
  const [sessionDuration, setSessionDuration] = useState(() => storage.getSessionDuration());
  // Account moderation state (v2.37.0)
  const [moderationInfo, setModerationInfo] = useState(null);
  const [showAppealForm, setShowAppealForm] = useState(false);
  const [appealText, setAppealText] = useState('');
  const [appealStatus, setAppealStatus] = useState({ loading: false, message: '', error: '' });
  // Change Server state (v2.30.0)
  const [showChangeServer, setShowChangeServer] = useState(false);
  const [serverUrl, setServerUrl] = useState(storage.getServerUrl() || BASE_URL);
  const [serverUrlError, setServerUrlError] = useState('');
  const [testingServer, setTestingServer] = useState(false);
  // Support ticket state
  const [showHavingTrouble, setShowHavingTrouble] = useState(false);
  const [showSupportForm, setShowSupportForm] = useState(false);
  const [supportHandle, setSupportHandle] = useState('');
  const [supportEmail, setSupportEmail] = useState('');
  const [supportMessage, setSupportMessage] = useState('');
  const [supportStatus, setSupportStatus] = useState({ loading: false, message: '', error: '' });
  const { isMobile, isTablet, isDesktop } = useWindowSize();

  const handleSupportTicket = async (e) => {
    e.preventDefault();
    if (!supportMessage.trim()) {
      setSupportStatus({ loading: false, message: '', error: 'Please describe your issue.' });
      return;
    }
    setSupportStatus({ loading: true, message: '', error: '' });
    try {
      const baseUrl = storage.getServerUrl() || BASE_URL;
      const res = await fetch(`${baseUrl}/api/support/ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle: supportHandle.trim() || undefined, email: supportEmail.trim() || undefined, message: supportMessage.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to submit ticket');
      setSupportStatus({ loading: false, message: 'Your report has been submitted. Thank you!', error: '' });
      setSupportHandle('');
      setSupportEmail('');
      setSupportMessage('');
    } catch (err) {
      setSupportStatus({ loading: false, message: '', error: err.message });
    }
  };

  const handleForgotPassword = async (e) => {
    e.preventDefault();
    if (!forgotEmail || !forgotEmail.includes('@')) {
      setForgotStatus({ loading: false, message: '', error: 'Please enter a valid email address' });
      return;
    }
    setForgotStatus({ loading: true, message: '', error: '' });
    try {
      const res = await fetch(`${API_URL}/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: forgotEmail }),
      });
      const data = await res.json();
      if (res.ok) {
        setForgotStatus({ loading: false, message: data.message || 'Check your email for reset instructions.', error: '' });
      } else {
        setForgotStatus({ loading: false, message: '', error: data.error || 'Failed to send reset email' });
      }
    } catch (err) {
      setForgotStatus({ loading: false, message: '', error: 'Network error. Please try again.' });
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    // Validate password confirmation during registration
    if (isRegistering && password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setLoading(true);
    try {
      if (isRegistering) {
        await register(handle, email, password, displayName, sessionDuration, inviteToken);
      } else {
        const result = await login(handle, password, sessionDuration);
        if (result?.mfaRequired) {
          setMfaRequired(true);
          setMfaChallenge(result.mfaChallenge);
          setMfaMethods(result.mfaMethods || []);
          setMfaMethod(result.mfaMethods?.[0] || 'totp');
        }
      }
    } catch (err) {
      // Handle moderation errors (v2.37.0)
      if (err.code === 'ACCOUNT_DISABLED' || err.code === 'ACCOUNT_BANNED') {
        setModerationInfo({
          code: err.code,
          reason: err.reason,
          moderatedAt: err.moderatedAt,
          canAppeal: err.canAppeal,
          handle: handle,
        });
      } else {
        setError(err.message);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmitAppeal = async (e) => {
    e.preventDefault();
    if (!appealText.trim() || appealText.trim().length < 10) {
      setAppealStatus({ loading: false, message: '', error: 'Appeal must be at least 10 characters' });
      return;
    }
    setAppealStatus({ loading: true, message: '', error: '' });
    try {
      const res = await fetch(`${API_URL}/auth/moderation-appeal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle: moderationInfo.handle, appealText: appealText.trim() }),
      });
      const data = await res.json();
      if (res.ok) {
        setAppealStatus({ loading: false, message: data.message || 'Appeal submitted successfully.', error: '' });
        setShowAppealForm(false);
      } else {
        setAppealStatus({ loading: false, message: '', error: data.error || 'Failed to submit appeal' });
      }
    } catch (err) {
      setAppealStatus({ loading: false, message: '', error: 'Network error. Please try again.' });
    }
  };

  const handleMfaSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setMfaLoading(true);
    try {
      await completeMfaLogin(mfaChallenge, mfaMethod, mfaCode);
    } catch (err) {
      // Too many wrong codes: only the password starts another try (v2.185.4).
      if (err.code === 'CODE_SPENT') handleMfaCancel();
      setError(err.message);
    } finally {
      setMfaLoading(false);
    }
  };

  const handleMfaCancel = () => {
    setMfaRequired(false);
    setMfaChallenge(null);
    setMfaMethods([]);
    setMfaCode('');
    setError('');
    setEmailCodeSent(false);
    setEmailCodeSending(false);
  };

  const handleSendEmailCode = async () => {
    setEmailCodeSending(true);
    setError('');
    try {
      const res = await fetch(`${API_URL}/auth/mfa/send-email-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: mfaChallenge }),
      });
      const data = await res.json();
      if (res.ok) {
        setMfaChallenge(data.challengeId); // Update to new challenge ID
        setEmailCodeSent(true);
      } else {
        setError(data.error || 'Failed to send email code');
      }
    } catch (err) {
      console.error('Send email code error:', err);
      setError('Network error. Please try again.');
    } finally {
      setEmailCodeSending(false);
    }
  };

  const isCapacitorNative = typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.();

  const handleChangeServer = async () => {
    setServerUrlError('');
    let url = serverUrl.trim();
    if (!url) { setServerUrlError(SERVER.enterUrl); return; }
    // Auto-prepend https:// if no protocol
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    // Strip trailing slashes
    url = url.replace(/\/+$/, '');
    // Validate URL format
    try { new URL(url); } catch { setServerUrlError(SERVER.invalidUrl); return; }

    setTestingServer(true);
    try {
      await fetch(`${url}/api/server/info`, { signal: AbortSignal.timeout(5000) });
    } catch {
      setTestingServer(false);
      if (!confirm(`Could not reach ${url}. Connect anyway?`)) return;
    }
    setTestingServer(false);

    storage.removeToken();
    storage.removeUser();
    storage.removeSessionStart();

    if (isCapacitorNative) {
      // Capacitor native: save to Preferences (cross-origin safe) and redirect
      const { Preferences } = await import('@capacitor/preferences');
      await Preferences.set({ key: 'cortex_server_url', value: url });
      window.location.replace(url);
    } else if (window.electronAPI?.setServerUrl) {
      // Electron: persist in userData then reload local assets with new server param
      window.electronAPI.setServerUrl(url);
      window.electronAPI.clearCacheAndReload();
    } else {
      // Web: use localStorage and reload
      storage.setServerUrl(url);
      window.location.reload();
    }
  };

  const handleResetServer = async () => {
    storage.removeToken();
    storage.removeUser();
    storage.removeSessionStart();

    if (isCapacitorNative) {
      // Capacitor native: clear Preferences and redirect to default
      const { Preferences } = await import('@capacitor/preferences');
      await Preferences.remove({ key: 'cortex_server_url' });
      window.location.replace('https://cortex.farhold.com');
    } else if (window.electronAPI?.removeServerUrl) {
      // Electron: clear userData preference and navigate to default
      window.electronAPI.removeServerUrl();
      window.location.replace('https://cortex.farhold.com');
    } else {
      // Web: clear localStorage and reload
      storage.removeServerUrl();
      window.location.reload();
    }
  };

  const inputStyle = {
    width: '100%', padding: '12px 16px', boxSizing: 'border-box',
    background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)', fontSize: '0.9rem', fontFamily: 'inherit',
  };

  return (
    <div style={{
      minHeight: '100vh', background: 'linear-gradient(180deg, var(--bg-surface), var(--bg-base))',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontFamily: "'Courier New', monospace", padding: isMobile ? '20px' : '0',
    }}>
      <ScanLines />
      <div style={{
        width: '100%', maxWidth: '400px', padding: isMobile ? '24px' : '40px',
        background: 'linear-gradient(135deg, var(--bg-surface), var(--bg-hover))',
        border: '2px solid var(--accent-amber)40',
      }}>
        <div style={{ textAlign: 'center', marginBottom: '32px' }}>
          <GlowText color="var(--accent-amber)" size={isMobile ? '2rem' : '2.5rem'} weight={700}>CORTEX</GlowText>
          <div style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '8px' }}>SECURE COMMUNICATIONS</div>
        </div>

        {moderationInfo ? (
          <div>
            <div style={{
              padding: '16px',
              background: moderationInfo.code === 'ACCOUNT_BANNED' ? 'var(--accent-orange)15' : 'var(--accent-amber)15',
              border: `1px solid ${moderationInfo.code === 'ACCOUNT_BANNED' ? 'var(--accent-orange)' : 'var(--accent-amber)'}`,
              marginBottom: '20px',
            }}>
              <div style={{
                color: moderationInfo.code === 'ACCOUNT_BANNED' ? 'var(--accent-orange)' : 'var(--accent-amber)',
                fontSize: '0.95rem',
                fontWeight: 700,
                marginBottom: '12px',
              }}>
                {moderationInfo.code === 'ACCOUNT_BANNED' ? 'ACCOUNT BANNED' : 'ACCOUNT DISABLED'}
              </div>
              <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginBottom: '8px' }}>
                <strong>Reason:</strong> {moderationInfo.reason || 'No reason provided'}
              </div>
              {moderationInfo.moderatedAt && (
                <div style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>
                  Since: {new Date(moderationInfo.moderatedAt).toLocaleDateString()}
                </div>
              )}
            </div>

            {appealStatus.message && (
              <div style={{ color: 'var(--accent-green)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-green)10', border: '1px solid var(--accent-green)30' }}>
                {appealStatus.message}
              </div>
            )}

            {appealStatus.error && (
              <div style={{ color: 'var(--accent-orange)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>
                {appealStatus.error}
              </div>
            )}

            {moderationInfo.canAppeal && !appealStatus.message && (
              <>
                {!showAppealForm ? (
                  <button
                    onClick={() => setShowAppealForm(true)}
                    style={{
                      width: '100%', padding: '12px',
                      background: 'var(--accent-teal)20',
                      border: '1px solid var(--accent-teal)',
                      color: 'var(--accent-teal)',
                      cursor: 'pointer',
                      fontFamily: 'monospace', fontSize: '0.85rem',
                      marginBottom: '12px',
                    }}
                  >
                    SUBMIT APPEAL
                  </button>
                ) : (
                  <form onSubmit={handleSubmitAppeal}>
                    <div style={{ marginBottom: '12px' }}>
                      <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
                        APPEAL (min 10 characters)
                      </label>
                      <textarea
                        value={appealText}
                        onChange={(e) => setAppealText(e.target.value.slice(0, 2000))}
                        placeholder="Explain why your account should be reinstated..."
                        rows={4}
                        style={{
                          ...inputStyle,
                          resize: 'vertical',
                          minHeight: '80px',
                        }}
                      />
                      <div style={{ color: 'var(--text-dim)', fontSize: '0.65rem', marginTop: '4px', textAlign: 'right' }}>
                        {appealText.length}/2000
                      </div>
                    </div>
                    <button
                      type="submit"
                      disabled={appealStatus.loading || appealText.trim().length < 10}
                      style={{
                        width: '100%', padding: '12px',
                        background: appealStatus.loading ? 'var(--border-subtle)' : 'var(--accent-teal)20',
                        border: `1px solid ${appealStatus.loading ? 'var(--border-primary)' : 'var(--accent-teal)'}`,
                        color: appealStatus.loading ? 'var(--text-muted)' : 'var(--accent-teal)',
                        cursor: appealStatus.loading || appealText.trim().length < 10 ? 'not-allowed' : 'pointer',
                        fontFamily: 'monospace', fontSize: '0.85rem',
                      }}
                    >
                      {appealStatus.loading ? 'SUBMITTING...' : 'SUBMIT APPEAL'}
                    </button>
                  </form>
                )}
              </>
            )}

            <div style={{ textAlign: 'center', marginTop: '16px' }}>
              <button
                onClick={() => {
                  setModerationInfo(null);
                  setShowAppealForm(false);
                  setAppealText('');
                  setAppealStatus({ loading: false, message: '', error: '' });
                  setError('');
                }}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem' }}
              >
                ← Back to login
              </button>
            </div>
          </div>
        ) : mfaRequired ? (
          <div>
            <div style={{ color: 'var(--accent-teal)', fontSize: '0.9rem', marginBottom: '24px', textAlign: 'center' }}>
              🔐 Two-Factor Authentication Required
            </div>

            {mfaMethods.length > 1 && (
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
                  VERIFICATION METHOD
                </label>
                <select
                  value={mfaMethod}
                  onChange={(e) => { setMfaMethod(e.target.value); setMfaCode(''); setError(''); setEmailCodeSent(false); }}
                  style={{ ...inputStyle, cursor: 'pointer' }}
                >
                  {mfaMethods.includes('totp') && <option value="totp">Authenticator App</option>}
                  {mfaMethods.includes('email') && <option value="email">Email Code</option>}
                  {mfaMethods.includes('recovery') && <option value="recovery">Recovery Code</option>}
                </select>
              </div>
            )}

            <form onSubmit={handleMfaSubmit}>
              <div style={{ marginBottom: '24px' }}>
                <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
                  {mfaMethod === 'totp' ? 'AUTHENTICATOR CODE' : mfaMethod === 'email' ? 'EMAIL CODE' : 'RECOVERY CODE'}
                </label>
                <input
                  type="text"
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value.replace(/\s/g, ''))}
                  placeholder={mfaMethod === 'totp' ? '6-digit code' : mfaMethod === 'email' ? '6-digit code' : '8-character code'}
                  style={{ ...inputStyle, fontFamily: 'monospace', letterSpacing: '0.2em', textAlign: 'center' }}
                  autoFocus
                  autoComplete="one-time-code"
                />
                {mfaMethod === 'totp' && (
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginTop: '8px' }}>
                    Enter the code from your authenticator app
                  </div>
                )}
                {mfaMethod === 'email' && (
                  <div style={{ marginTop: '8px' }}>
                    {!emailCodeSent ? (
                      <button
                        type="button"
                        onClick={handleSendEmailCode}
                        disabled={emailCodeSending}
                        style={{
                          width: '100%', padding: '10px',
                          background: emailCodeSending ? 'var(--border-subtle)' : 'var(--accent-amber)20',
                          border: `1px solid ${emailCodeSending ? 'var(--border-primary)' : 'var(--accent-amber)'}`,
                          color: emailCodeSending ? 'var(--text-muted)' : 'var(--accent-amber)',
                          cursor: emailCodeSending ? 'not-allowed' : 'pointer',
                          fontFamily: 'monospace', fontSize: '0.8rem',
                        }}
                      >
                        {emailCodeSending ? 'SENDING...' : '📧 SEND CODE TO EMAIL'}
                      </button>
                    ) : (
                      <div style={{ color: 'var(--accent-green)', fontSize: '0.7rem' }}>
                        ✓ Code sent! Check your email and enter the 6-digit code above.
                        <button
                          type="button"
                          onClick={handleSendEmailCode}
                          disabled={emailCodeSending}
                          style={{
                            background: 'none', border: 'none', color: 'var(--accent-amber)',
                            cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.7rem',
                            marginLeft: '8px', textDecoration: 'underline',
                          }}
                        >
                          {emailCodeSending ? 'Sending...' : 'Resend'}
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {mfaMethod === 'recovery' && (
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginTop: '8px' }}>
                    Enter one of your recovery codes (each can only be used once)
                  </div>
                )}
              </div>

              {error && <div style={{ color: 'var(--accent-orange)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>{error}</div>}

              <button type="submit" disabled={mfaLoading || !mfaCode} style={{
                width: '100%', padding: '14px',
                background: mfaLoading ? 'var(--border-subtle)' : 'var(--accent-teal)20',
                border: `1px solid ${mfaLoading ? 'var(--border-primary)' : 'var(--accent-teal)'}`,
                color: mfaLoading ? 'var(--text-muted)' : 'var(--accent-teal)',
                cursor: mfaLoading || !mfaCode ? 'not-allowed' : 'pointer',
                fontFamily: 'monospace', fontSize: '0.9rem',
              }}>
                {mfaLoading ? 'VERIFYING...' : 'VERIFY'}
              </button>
            </form>

            <div style={{ textAlign: 'center', marginTop: '16px' }}>
              <button onClick={handleMfaCancel}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem' }}>
                ← Cancel and try again
              </button>
            </div>
          </div>
        ) : (
        <>
        <form onSubmit={handleSubmit}>
          <div style={{ marginBottom: '16px' }}>
            <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
              {isRegistering ? 'HANDLE' : 'HANDLE / EMAIL'}
            </label>
            <input type="text" value={handle} onChange={(e) => setHandle(e.target.value)}
              placeholder={isRegistering ? 'Choose handle' : 'Enter handle or email'} style={inputStyle} />
          </div>

          {isRegistering && (
            <>
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>EMAIL</label>
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                  placeholder="your@email.com" style={inputStyle} />
              </div>
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>DISPLAY NAME</label>
                <input type="text" value={displayName} onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="How others see you" style={inputStyle} />
              </div>
            </>
          )}

          <div style={{ marginBottom: '16px' }}>
            <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>SESSION DURATION</label>
            <select value={sessionDuration} onChange={(e) => setSessionDuration(e.target.value)} style={inputStyle}>
              <option value="7d">7 days</option>
              <option value="24h">24 hours</option>
              <option value="30d">30 days</option>
              <option value="session">This session only</option>
            </select>
            <div style={{ color: 'var(--text-dim)', fontSize: '0.65rem', marginTop: '4px' }}>
              {sessionDuration === 'session'
                ? 'You will be logged out when you close this tab or browser'
                : 'Your session will expire after this duration for security'}
            </div>
          </div>

          <div style={{ marginBottom: isRegistering ? '16px' : '24px' }}>
            <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>PASSWORD</label>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
              placeholder={isRegistering ? 'Min 8 chars, upper, lower, number' : 'Enter password'} style={inputStyle} />
          </div>

          {isRegistering && (
            <div style={{ marginBottom: '24px' }}>
              <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>CONFIRM PASSWORD</label>
              <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter password" style={inputStyle} />
            </div>
          )}

          {inviteInfo && (
            <div style={{ color: 'var(--accent-green)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-green)10', border: '1px solid var(--accent-green)30' }}>
              ✉️ You've been invited{inviteInfo.invitedBy ? ` by @${inviteInfo.invitedBy}` : ''}
              {inviteInfo.instanceName ? ` to ${inviteInfo.instanceName}` : ''}. Create your account below.
            </div>
          )}
          {inviteError && (
            <div style={{ color: 'var(--accent-orange)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>
              {inviteError}
            </div>
          )}
          {/* The last sign-out wasn't confirmed by the server (CORTEX-SEC-003). */}
          {logoutNotice && (
            <div role="status" data-testid="logout-notice" style={{ color: 'var(--accent-orange)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>
              {logoutNotice}
              <button type="button" onClick={dismissLogoutNotice} aria-label="Dismiss" style={{
                marginLeft: '8px', background: 'transparent', border: 'none', color: 'var(--accent-orange)', cursor: 'pointer', fontFamily: 'monospace',
              }}>✕</button>
            </div>
          )}
          {error && <div style={{ color: 'var(--accent-orange)', fontSize: '0.85rem', marginBottom: '16px', padding: '10px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>{error}</div>}

          <button type="submit" disabled={loading} style={{
            width: '100%', padding: '14px',
            background: loading ? 'var(--border-subtle)' : 'var(--accent-amber)20',
            border: `1px solid ${loading ? 'var(--border-primary)' : 'var(--accent-amber)'}`,
            color: loading ? 'var(--text-muted)' : 'var(--accent-amber)',
            cursor: loading ? 'not-allowed' : 'pointer',
            fontFamily: 'monospace', fontSize: '0.9rem',
          }}>
            {loading ? 'PROCESSING...' : isRegistering ? 'CREATE ACCOUNT' : 'LOGIN'}
          </button>
        </form>

        <div style={{ textAlign: 'center', marginTop: '24px' }}>
          <button onClick={() => { setIsRegistering(!isRegistering); setError(''); setConfirmPassword(''); setShowForgotPassword(false); }}
            style={{ background: 'none', border: 'none', color: 'var(--accent-teal)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.8rem' }}>
            {isRegistering ? '← BACK TO LOGIN' : 'NEW USER? CREATE ACCOUNT →'}
          </button>
        </div>

        {!isRegistering && <CrossPortLoginSection />}

        {!isRegistering && (
          <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border-subtle)' }}>
            <button
              onClick={() => { setShowHavingTrouble(t => !t); setShowForgotPassword(false); setShowSupportForm(false); }}
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem', width: '100%', textAlign: 'center' }}
            >
              Having trouble? {showHavingTrouble ? '▲' : '▼'}
            </button>

            {showHavingTrouble && (
              <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>

                {/* Forgot password */}
                {!showForgotPassword && !showSupportForm && (
                  <button
                    onClick={() => { setShowForgotPassword(true); setForgotStatus({ loading: false, message: '', error: '' }); }}
                    style={{ background: 'none', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-secondary)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem', padding: '8px' }}
                  >
                    Forgot password?
                  </button>
                )}

                {showForgotPassword && (
                  <div style={{ padding: '12px', border: '1px solid var(--border-subtle)', borderRadius: '6px' }}>
                    <div style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', marginBottom: '12px' }}>
                      Enter your email and we'll send a reset link.
                    </div>
                    <form onSubmit={handleForgotPassword}>
                      <input
                        type="email"
                        value={forgotEmail}
                        onChange={(e) => setForgotEmail(e.target.value)}
                        placeholder="Enter your email"
                        style={{ ...inputStyle, marginBottom: '10px' }}
                      />
                      {forgotStatus.error && (
                        <div style={{ color: 'var(--accent-orange)', fontSize: '0.8rem', marginBottom: '10px', padding: '8px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>
                          {forgotStatus.error}
                        </div>
                      )}
                      {forgotStatus.message && (
                        <div style={{ color: 'var(--accent-green)', fontSize: '0.8rem', marginBottom: '10px', padding: '8px', background: 'var(--accent-green)10', border: '1px solid var(--accent-green)30' }}>
                          {forgotStatus.message}
                        </div>
                      )}
                      <button type="submit" disabled={forgotStatus.loading} style={{
                        width: '100%', padding: '10px',
                        background: forgotStatus.loading ? 'var(--border-subtle)' : 'var(--accent-teal)20',
                        border: `1px solid ${forgotStatus.loading ? 'var(--border-primary)' : 'var(--accent-teal)'}`,
                        color: forgotStatus.loading ? 'var(--text-muted)' : 'var(--accent-teal)',
                        cursor: forgotStatus.loading ? 'not-allowed' : 'pointer',
                        fontFamily: 'monospace', fontSize: '0.85rem',
                      }}>
                        {forgotStatus.loading ? 'SENDING...' : 'SEND RESET LINK'}
                      </button>
                    </form>
                    <button onClick={() => { setShowForgotPassword(false); setForgotStatus({ loading: false, message: '', error: '' }); }}
                      style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.72rem', marginTop: '8px', display: 'block', width: '100%', textAlign: 'center' }}>
                      ← Back
                    </button>
                  </div>
                )}

                {/* Clear all data */}
                {!showForgotPassword && !showSupportForm && (
                  <button
                    onClick={async () => {
                      if (confirm(CONFIRM_DIALOG.clearLocalData)) {
                        try {
                          const savedServerUrl = localStorage.getItem('farhold_server_url');
                          localStorage.clear();
                          if (savedServerUrl) localStorage.setItem('farhold_server_url', savedServerUrl);
                          sessionStorage.clear();
                          const databases = await indexedDB.databases?.() || [];
                          for (const db of databases) { if (db.name) indexedDB.deleteDatabase(db.name); }
                          const registrations = await navigator.serviceWorker?.getRegistrations() || [];
                          for (const registration of registrations) { await registration.unregister(); }
                          const cacheNames = await caches?.keys() || [];
                          for (const cacheName of cacheNames) { await caches.delete(cacheName); }
                          alert('All data cleared. The page will now reload.');
                          window.location.reload();
                        } catch (err) {
                          console.error('Failed to clear data:', err);
                          alert('Failed to clear some data. Try clearing manually in browser settings.');
                        }
                      }
                    }}
                    style={{ background: 'none', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem', padding: '8px' }}
                  >
                    Clear all local data ✕
                  </button>
                )}

                {/* Report an issue */}
                {!showForgotPassword && !showSupportForm && (
                  <button
                    onClick={() => { setShowSupportForm(true); setSupportStatus({ loading: false, message: '', error: '' }); }}
                    style={{ background: 'none', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem', padding: '8px' }}
                  >
                    Report an issue
                  </button>
                )}

                {showSupportForm && (
                  <div style={{ padding: '12px', border: '1px solid var(--border-subtle)', borderRadius: '6px' }}>
                    {supportStatus.message ? (
                      <p style={{ color: 'var(--accent)', fontFamily: 'monospace', fontSize: '0.75rem', margin: 0 }}>{supportStatus.message}</p>
                    ) : (
                      <form onSubmit={handleSupportTicket}>
                        <input
                          type="text"
                          placeholder="Your handle (optional)"
                          value={supportHandle}
                          onChange={e => setSupportHandle(e.target.value.replace(/^@/, ''))}
                          style={{ width: '100%', padding: '8px', marginBottom: '8px', background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.75rem', boxSizing: 'border-box' }}
                        />
                        <input
                          type="email"
                          placeholder="Your email (optional)"
                          value={supportEmail}
                          onChange={e => setSupportEmail(e.target.value)}
                          style={{ width: '100%', padding: '8px', marginBottom: '8px', background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.75rem', boxSizing: 'border-box' }}
                        />
                        <textarea
                          placeholder="Describe the issue you're experiencing..."
                          value={supportMessage}
                          onChange={e => setSupportMessage(e.target.value)}
                          rows={4}
                          required
                          style={{ width: '100%', padding: '8px', marginBottom: '8px', background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)', borderRadius: '4px', color: 'var(--text-primary)', fontFamily: 'monospace', fontSize: '0.75rem', resize: 'vertical', boxSizing: 'border-box' }}
                        />
                        {supportStatus.error && (
                          <p style={{ color: 'var(--error)', fontFamily: 'monospace', fontSize: '0.7rem', margin: '0 0 8px' }}>{supportStatus.error}</p>
                        )}
                        <button
                          type="submit"
                          disabled={supportStatus.loading}
                          style={{ width: '100%', padding: '8px', background: 'var(--accent)', color: 'var(--bg-primary)', border: 'none', borderRadius: '4px', fontFamily: 'monospace', fontSize: '0.75rem', cursor: supportStatus.loading ? 'not-allowed' : 'pointer', opacity: supportStatus.loading ? 0.7 : 1 }}
                        >
                          {supportStatus.loading ? 'Submitting...' : 'Submit Report'}
                        </button>
                      </form>
                    )}
                    <button onClick={() => setShowSupportForm(false)}
                      style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.72rem', marginTop: '8px', display: 'block', width: '100%', textAlign: 'center' }}>
                      ← Back
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        </>
        )}

        {onAbout && (
          <div style={{ textAlign: 'center', marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border-subtle)' }}>
            <button onClick={onAbout}
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem' }}>
              About this server ◇
            </button>
          </div>
        )}

        {/* Change Server (v2.30.0) */}
        <div style={{ textAlign: 'center', marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border-subtle)' }}>
          {!showChangeServer ? (
            <button onClick={() => setShowChangeServer(true)}
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem' }}>
              {storage.getServerUrl() ? `Port: ${new URL(storage.getServerUrl()).hostname} ◈` : `${SERVER.changeServer} ◈`}
            </button>
          ) : (
            <div style={{ textAlign: 'left' }}>
              <label style={{ display: 'block', color: 'var(--text-dim)', fontSize: '0.75rem', marginBottom: '8px' }}>
                {SERVER.serverUrl}
              </label>
              <input
                type="text"
                value={serverUrl}
                onChange={(e) => { setServerUrl(e.target.value); setServerUrlError(''); }}
                placeholder={SERVER.serverUrlPlaceholder}
                style={inputStyle}
              />
              <div style={{ color: 'var(--text-dim)', fontSize: '0.65rem', marginTop: '4px', marginBottom: '12px' }}>
                {SERVER.serverUrlHint}
              </div>
              {serverUrlError && (
                <div style={{ color: 'var(--accent-orange)', fontSize: '0.8rem', marginBottom: '12px', padding: '8px', background: 'var(--accent-orange)10', border: '1px solid var(--accent-orange)30' }}>
                  {serverUrlError}
                </div>
              )}
              <button
                onClick={handleChangeServer}
                disabled={testingServer}
                style={{
                  width: '100%', padding: '12px',
                  background: testingServer ? 'var(--border-subtle)' : 'var(--accent-amber)20',
                  border: `1px solid ${testingServer ? 'var(--border-primary)' : 'var(--accent-amber)'}`,
                  color: testingServer ? 'var(--text-muted)' : 'var(--accent-amber)',
                  cursor: testingServer ? 'not-allowed' : 'pointer',
                  fontFamily: 'monospace', fontSize: '0.85rem',
                }}
              >
                {testingServer ? SERVER.testing : SERVER.connect}
              </button>
              {storage.getServerUrl() && (
                <button
                  onClick={handleResetServer}
                  style={{
                    width: '100%', padding: '10px', marginTop: '8px',
                    background: 'none', border: '1px solid var(--border-subtle)',
                    color: 'var(--text-muted)', cursor: 'pointer',
                    fontFamily: 'monospace', fontSize: '0.75rem',
                  }}
                >
                  {SERVER.resetToDefault}
                </button>
              )}
              <div style={{ textAlign: 'center', marginTop: '10px' }}>
                <button onClick={() => { setShowChangeServer(false); setServerUrlError(''); }}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'monospace', fontSize: '0.75rem' }}>
                  ← Cancel
                </button>
              </div>
            </div>
          )}
        </div>

      </div>
    </div>
  );
};

// ============ RESET PASSWORD PAGE ============
export default LoginScreen;
