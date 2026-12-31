'use strict';

// The real encryption provider and app gate (bundled, under jsdom) against a
// real disposable server. Made for tests/security-2-185-8-keys.test.cjs and
// shared since v2.185.10. The harness is e2ee-account-recovery's.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const nodeCrypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '../..');
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const esbuild = clientRequire('esbuild');
const { JSDOM } = clientRequire('jsdom');
const Sqlite = serverRequire('better-sqlite3');
const PASSWORD = 'Keys-tested-1';
const T = { timeout: 120000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
test.after(() => esbuild.stop());

function swap(source, from, to, label) {
  const at = source.indexOf(from);
  assert.ok(at >= 0, `counterfactual "${label}" no longer matches the source; update it`);
  assert.equal(source.indexOf(from, at + 1), -1, `counterfactual "${label}" matches more than once`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}

// ---------------------------------------------------------------------------
// The server

async function startServer(t, patchDb = (s) => s, patchServer = (s) => s) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-recovery-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const serverFile = path.join(dir, 'server.js');
  fs.writeFileSync(serverFile, patchServer(fs.readFileSync(serverFile, 'utf8')));
  fs.appendFileSync(serverFile, "\nserver.on('listening', () => console.log('REC_PORT=' + server.address().port));\n");
  const dbFile = path.join(dir, 'database-sqlite.js');
  fs.writeFileSync(dbFile, patchDb(fs.readFileSync(dbFile, 'utf8')));
  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false', JWT_SECRET: 'test-secret-for-recovery-0000000000000',
      FEDERATION_NODE_NAME: 'rec.example.test', RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000', RATE_LIMIT_REGISTER_MAX: '10000' },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/REC_PORT=(\d+)/.test(output)) { if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000)); await sleep(50); }
  const base = `http://127.0.0.1:${output.match(/REC_PORT=(\d+)/)[1]}`;
  const api = async (method, p, token, body, headers = {}) => {
    const res = await fetch(`${base}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const sql = (q, ...a) => { const d = new Sqlite(path.join(dir, 'data/farhold.db')); try { const st = d.prepare(q); return st.reader ? st.all(...a) : st.run(...a); } finally { d.close(); } };
  const login = async (handle, password) => { const r = await api('POST', '/auth/login', null, { handle, password, supportsRefresh: true }); assert.equal(r.status, 200, `${handle}: ${JSON.stringify(r.body)}`); return r.body; };
  const keyRow = (id) => sql('SELECT public_key, encrypted_private_key, key_derivation_salt, key_version, enrollment_pending FROM user_encryption_keys WHERE user_id = ?', id)[0];
  return { base, api, sql, login, keyRow };
}

// ---------------------------------------------------------------------------
// The client

const bundles = new Map();
function bundle(patch = null) {
  const key = patch ? patch.name : '';
  if (!bundles.has(key)) bundles.set(key, (async () => {
    const entry = `
      import React, { useEffect, useState, act } from 'react';
      import { createRoot } from 'react-dom/client';
      import { AuthContext } from './src/hooks/useAPI.js';
      import { E2EEProvider, useE2EE } from './e2ee-context.jsx';
      import E2EEAuthenticatedApp from './src/views/E2EEAuthenticatedApp.jsx';
      let e2ee = null; let root = null; let pending = window.__pending;
      const Probe = () => { e2ee = useE2EE(); return null; };
      const auth = { getPendingPassword: () => pending, clearPendingPassword: () => { pending = null; }, sessionExpiring: false, sessionExpired: false, reauth: async () => {} };
      function Shell() {
        const [token, set] = useState(window.__token);
        useEffect(() => { const on = (e) => set(e.detail.token); window.addEventListener('cortex:token-refreshed', on); return () => window.removeEventListener('cortex:token-refreshed', on); }, []);
        return React.createElement(AuthContext.Provider, { value: auth },
          React.createElement(E2EEProvider, { token, API_URL: 'https://cortex.test/api' }, React.createElement(Probe),
            token ? React.createElement(E2EEAuthenticatedApp, { logout: () => set(null) }) : React.createElement('div', null, 'SIGNED OUT')));
      }
      window.__mount = () => act(async () => { root = createRoot(document.getElementById('root')); root.render(React.createElement(Shell)); });
      window.__unmount = () => act(async () => root.unmount());
      window.__e2ee = () => e2ee; window.__pendingNow = () => pending; window.__act = act;`;
    const out = await esbuild.build({
      stdin: { contents: entry, resolveDir: path.join(root, 'client'), loader: 'jsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
      define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env': '{}' },
      plugins: [{ name: 'test', setup(build) {
        build.onLoad({ filter: /MainApp\.jsx$/ }, () => ({ contents: 'export default () => <div id="app">THE APP</div>;', loader: 'jsx' }));
        if (patch) build.onLoad({ filter: patch.file }, (a) => ({ contents: patch.apply(fs.readFileSync(a.path, 'utf8')), loader: 'jsx' }));
      } }],
    });
    return out.outputFiles[0].text;
  })());
  return bundles.get(key);
}

/**
 * A new browser, signed in as `handle`. `password`: what was just typed to sign
 * in and is still at hand; `reload`: signed in, but the page was loaded since.
 */
async function browser(t, s, handle, password, { reload = false, fault = () => undefined, patch = null, user = {}, token = null } = {}) {
  const code = await bundle(patch);
  const me = await s.login(handle, password);
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://cortex.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const g = { calls: [], fault };
  const seen = {};
  window.fetch = async (url, opts = {}) => {
    const p = String(url).replace('https://cortex.test/api', '');
    const bare = p.split('?')[0];
    seen[bare] = (seen[bare] || 0) + 1;
    const f = await g.fault(bare, seen[bare], opts, p);
    if (f === 'network') throw new window.TypeError('Failed to fetch');
    if (f) { g.calls.push(`${bare} ${f.status}*`); const r = { ok: f.status < 300, status: f.status, json: async () => { if (f.text) throw new SyntaxError('html'); return f.body ?? {}; }, clone() { return this; } }; return r; }
    const res = await fetch(`${s.base}/api${p}`, { method: opts.method || 'GET', headers: { ...opts.headers }, body: opts.body });
    g.calls.push(`${bare} ${res.status}`);
    return res;
  };
  Object.defineProperty(window, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
  Object.assign(window, { TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, IS_REACT_ACT_ENVIRONMENT: true, setImmediate, clearImmediate, AbortSignal,
    MessageChannel: class { constructor() { const a = { onmessage: null, close() {} }, b = { onmessage: null, close() {} }; a.postMessage = d => setImmediate(() => b.onmessage?.({ data: d })); b.postMessage = d => setImmediate(() => a.onmessage?.({ data: d })); this.port1 = a; this.port2 = b; } } });
  for (const m of ['error', 'warn', 'log']) window.console[m] = () => {};
  window.__token = token || me.token; window.__pending = reload ? null : password;
  window.localStorage.setItem('farhold_token', window.__token);
  window.localStorage.setItem('farhold_refresh', me.refreshToken);
  window.localStorage.setItem('farhold_user', JSON.stringify({ ...me.user, ...user }));
  window.eval(code);
  await window.__mount();
  const body = () => window.document.body.textContent;
  const until = async (re, ms = 25000) => { const end = Date.now() + ms; while (!re.test(body())) { assert.ok(Date.now() < end, `waited for ${re}; screen: ${body().slice(0, 400)}; calls: ${g.calls.join(', ')}`); await window.__act(async () => { await sleep(30); }); } };
  const button = (re) => { const b = [...window.document.querySelectorAll('button')].find(x => re.test(x.textContent)); assert.ok(b, `no button ${re}: ${body().slice(0, 300)}`); return b; };
  const press = (re) => window.__act(async () => { button(re).click(); });
  const type = async (value, n = 0) => window.__act(async () => {
    const e = window.document.querySelectorAll('form input:not([type=radio])')[n];
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(e, value);
    e.dispatchEvent(new window.Event('input', { bubbles: true })); await sleep(5);
  });
  const submit = () => window.__act(async () => { window.document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  const close = async () => { try { await window.__unmount(); } catch { /* already */ } window.close(); };
  t.after(close);
  return Object.assign(g, { window, me, body, until, press, button, type, submit, close, e2ee: () => window.__e2ee(), act: (fn) => window.__act(fn), made: () => g.calls.filter(c => /keys\/(register|reset|rotate|replace)/.test(c)) });
}

const APP = /THE APP/;

// ---------------------------------------------------------------------------
// People

/** Someone with keys and, unless `identity` is false, a fingerprint. */
async function person(t, s, handle, { identity = true } = {}) {
  const c = await import('../../client/crypto.js');
  const r = await s.api('POST', '/auth/register', null, { handle, email: `${handle}@example.test`, password: PASSWORD });
  const token = r.body.token; const id = r.body.user.id;
  const k = await c.setupUserE2EE(PASSWORD);
  assert.equal((await s.api('POST', '/e2ee/keys/register', token, { publicKey: k.publicKey, encryptedPrivateKey: k.encryptedPrivateKey, salt: k.salt })).status, 200);
  const rec = await c.createRecoveryBackup(k.keyPair.privateKey);
  assert.equal((await s.api('POST', '/e2ee/recovery/setup', token, { encryptedPrivateKey: rec.encryptedPrivateKey, recoverySalt: rec.recoverySalt })).status, 200);
  const p = { c, id, handle, token, keyPair: k.keyPair, publicKey: k.publicKey, recoveryKey: rec.recoveryKey };
  if (identity) {
    const b = await browser(t, s, handle, PASSWORD);
    await b.until(APP);
    await b.act(() => b.e2ee().createIdentity({ recoveryKey: rec.recoveryKey }));
    const end = Date.now() + 10000; while (!b.e2ee().myFingerprint && Date.now() < end) await b.act(() => sleep(30));
    assert.ok(b.e2ee().myFingerprint, 'precondition: a fingerprint');
    await b.close();
  }
  return p;
}
const asked = async (b, fn) => { let out; await b.act(async () => { out = await fn(b.e2ee()).then(v => ({ value: v }), e => ({ error: e.message, code: e.code })); }); return out; };

module.exports = { root, PASSWORD, T, sleep, swap, startServer, browser, person, asked, APP };
