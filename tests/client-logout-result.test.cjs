'use strict';

// CORTEX-SEC-003, client half (A-07): the web client ignored the answer to
// its sign-out request, so a person was shown the sign-in screen as if the
// server had ended the session even when it had not. The native apps load
// the same client, so this covers them too.
//
// Two levels:
//   - the rule that reads the answer (client/src/utils/logoutResult.js);
//   - the real AuthProvider, bundled with esbuild and run under jsdom against
//     a fake server: logout clears this device's credentials whatever the
//     answer, and sets the notice only when the server did not confirm.
// The counterfactual runs the same AuthProvider with its logout block put
// back to the baseline (6ebf8f8) text, and shows no notice is ever set.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const esbuild = clientRequire('esbuild');
const { JSDOM } = clientRequire('jsdom');
const AUTH_PROVIDER = path.join(root, 'client/src/views/AuthProvider.jsx');

const NEW_LOGOUT = `    const remote = await signOutOnServer(fetch, \`\${API_URL}/auth/logout\`, token);
    if (remote === 'unconfirmed') console.error('[Logout] The server did not confirm the sign-out');
    setLogoutNotice(remote === 'unconfirmed' ? LOGOUT_UNCONFIRMED_NOTICE : null);`;
// The baseline's logout request, verbatim: the answer is never read.
const OLD_LOGOUT = `    if (token) {
      try {
        await fetch(\`\${API_URL}/auth/logout\`, {
          method: 'POST',
          headers: { 'Authorization': \`Bearer \${token}\` }
        });
      } catch (err) {
        console.error('Logout API error:', err);
      }
    }`;

test('the rule that reads a sign-out answer', async (t) => {
  const { classifyLogoutResponse: c, signOutOnServer } = await import('../client/src/utils/logoutResult.js');
  await t.test('confirmed: revoked, or already ended', () => {
    assert.equal(c({ status: 200, body: { success: true, revoked: true } }), 'confirmed');
    assert.equal(c({ status: 200, body: { success: true } }), 'confirmed', 'an older server without the field');
    assert.equal(c({ status: 401, body: { error: 'Session revoked' } }), 'confirmed');
    assert.equal(c({ status: 401, body: { code: 'SESSION_REVOKED' } }), 'confirmed');
    assert.equal(c({ status: 403, body: { code: 'ACCOUNT_BANNED' } }), 'confirmed');
  });
  await t.test('unconfirmed: failures, no answer, an expired access token, nothing revoked', () => {
    assert.equal(c({ status: 503, body: { code: 'LOGOUT_INCOMPLETE' } }), 'unconfirmed');
    assert.equal(c({ status: 503, body: { code: 'SESSION_CHECK_UNAVAILABLE' } }), 'unconfirmed');
    assert.equal(c({ status: 500, body: null }), 'unconfirmed');
    assert.equal(c({ status: 429, body: {} }), 'unconfirmed');
    assert.equal(c({ status: 401, body: { code: 'TOKEN_EXPIRED' } }), 'unconfirmed', 'its refresh token may still work');
    assert.equal(c({ status: 200, body: { success: true, revoked: false } }), 'unconfirmed');
    assert.equal(c({ networkError: true }), 'unconfirmed');
    assert.equal(c({}), 'unconfirmed');
  });
  await t.test('signOutOnServer', async () => {
    const answer = (status, body) => async () => ({ status, json: async () => body });
    assert.equal(await signOutOnServer(answer(200, { revoked: true }), 'u', 't'), 'confirmed');
    assert.equal(await signOutOnServer(answer(503, { code: 'LOGOUT_INCOMPLETE' }), 'u', 't'), 'unconfirmed');
    assert.equal(await signOutOnServer(async () => { throw new TypeError('network'); }, 'u', 't'), 'unconfirmed');
    assert.equal(await signOutOnServer(async () => ({ status: 502, json: async () => { throw new SyntaxError('html'); } }), 'u', 't'), 'unconfirmed');
    assert.equal(await signOutOnServer(answer(200, {}), 'u', null), 'none');
  });
});

/** Bundle the real AuthProvider (optionally with its logout block replaced). */
async function bundle(replaceLogout) {
  const entry = `
    import React, { useContext } from 'react';
    import { createRoot } from 'react-dom/client';
    import { act } from 'react';
    import AuthProvider from './views/AuthProvider.jsx';
    import { AuthContext } from './hooks/useAPI.js';
    let ctx = null;
    function Probe() { ctx = useContext(AuthContext); return null; }
    let root = null;
    window.__mount = async () => {
      root = createRoot(document.getElementById('root'));
      await act(async () => { root.render(React.createElement(AuthProvider, null, React.createElement(Probe))); });
    };
    window.__unmount = async () => { await act(async () => { root.unmount(); }); };
    window.__ctx = () => ctx;
    window.__act = act;
  `;
  const plugins = replaceLogout ? [{
    name: 'baseline-logout',
    setup(build) {
      build.onLoad({ filter: /AuthProvider\.jsx$/ }, () => {
        const src = fs.readFileSync(AUTH_PROVIDER, 'utf8');
        assert.ok(src.includes(NEW_LOGOUT), 'counterfactual no longer matches AuthProvider.jsx; update it');
        return { contents: src.replace(NEW_LOGOUT, OLD_LOGOUT), loader: 'jsx' };
      });
    },
  }] : [];
  const out = await esbuild.build({
    stdin: { contents: entry, resolveDir: path.join(root, 'client/src'), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env': '{}' },
    logLevel: 'silent', plugins,
  });
  return out.outputFiles[0].text;
}
// esbuild's build service is a child process that keeps Node running.
test.after(() => esbuild.stop());

/** Sign in from storage, then log out against a server that answers `answer`. */
async function logoutWith(code, answer) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://cortex.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const calls = [];
  window.fetch = async (url, opts = {}) => {
    calls.push(String(url));
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body, clone() { return this; }, headers: new window.Headers() });
    if (String(url).endsWith('/auth/me')) return json(200, { id: 'synthetic-user', handle: 'synthetic' });
    if (String(url).endsWith('/auth/logout')) {
      if (answer === 'network') throw new window.TypeError('Failed to fetch');
      return json(answer.status, answer.body);
    }
    return json(404, {});
  };
  window.IS_REACT_ACT_ENVIRONMENT = true;
  // React schedules work with setImmediate when it exists, else
  // MessageChannel; jsdom has neither. Node's setImmediate does not hold the
  // process open afterwards (a MessageChannel's ports would).
  window.setImmediate = setImmediate;
  window.clearImmediate = clearImmediate;
  window.MessageChannel = class {
    constructor() {
      const a = { onmessage: null, close() {} };
      const b = { onmessage: null, close() {} };
      a.postMessage = (data) => setImmediate(() => b.onmessage?.({ data }));
      b.postMessage = (data) => setImmediate(() => a.onmessage?.({ data }));
      this.port1 = a; this.port2 = b;
    }
  };
  window.localStorage.setItem('farhold_token', 'synthetic.header.token');
  window.localStorage.setItem('farhold_user', JSON.stringify({ id: 'synthetic-user', handle: 'synthetic' }));
  window.console.error = () => {};
  window.console.warn = () => {};
  window.eval(code);
  await window.__mount();
  assert.ok(window.__ctx()?.token, 'precondition: signed in from storage');
  await window.__act(async () => { await window.__ctx().logout(); });
  const ctx = window.__ctx();
  const result = {
    notice: ctx.logoutNotice ?? null,
    token: ctx.token,
    stored: window.localStorage.getItem('farhold_token'),
    calledLogout: calls.some(u => u.endsWith('/auth/logout')),
  };
  await window.__unmount();
  window.close();
  return result;
}

const ANSWERS = {
  'revoked (200)': { status: 200, body: { success: true, revoked: true } },
  'LOGOUT_INCOMPLETE (503)': { status: 503, body: { code: 'LOGOUT_INCOMPLETE', error: 'x' } },
  'already ended (401)': { status: 401, body: { error: 'Session revoked' } },
  'no answer (network)': 'network',
};

test('AuthProvider: logout always clears this device, and says when the server did not confirm', { timeout: 60000 }, async (t) => {
  const code = await bundle(false);
  for (const [label, answer] of Object.entries(ANSWERS)) {
    await t.test(label, async () => {
      const r = await logoutWith(code, answer);
      assert.equal(r.calledLogout, true);
      assert.equal(r.token, null, 'signed out locally');
      assert.equal(r.stored, null, 'credentials removed from storage');
      const expectNotice = label.startsWith('LOGOUT_INCOMPLETE') || label.startsWith('no answer');
      if (expectNotice) assert.match(r.notice || '', /server didn't confirm that this session ended/);
      else assert.equal(r.notice, null);
    });
  }
});

test('AuthProvider counterfactual: the baseline logout never tells the person, whatever the server said', { timeout: 60000 }, async () => {
  const code = await bundle(true);
  for (const answer of [ANSWERS['LOGOUT_INCOMPLETE (503)'], 'network']) {
    const r = await logoutWith(code, answer);
    assert.equal(r.token, null);
    assert.equal(r.notice, null, 'a failed server sign-out looked exactly like a successful one');
  }
});
