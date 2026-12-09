'use strict';

// Batch B1: getting back into encrypted messages after a password reset.
//
// The real gate, provider and encryption (bundled, under jsdom) against a real
// disposable server. What every way back has to prove:
//   - the same key pair and the same fingerprint as before;
//   - an encrypted message from before the reset can be read;
//   - afterwards the new password alone opens everything on a new device;
//   - no key was made, replaced or deleted on the way.
// And every way that fails, or is put off, leaves all of that as it was.
// Counterfactuals remove one safeguard each and show what it prevents.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const nodeCrypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const esbuild = clientRequire('esbuild');
const { JSDOM } = clientRequire('jsdom');
const Sqlite = serverRequire('better-sqlite3');
const OLD = 'Before-reset1';
const NEW = 'After-reset2';
const MESSAGE = 'meet at the old place, nine sharp';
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

async function startServer(t, patchDb = (s) => s) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-recovery-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.appendFileSync(path.join(dir, 'server.js'), "\nserver.on('listening', () => console.log('REC_PORT=' + server.address().port));\n");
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
  /** A reset link, as the email would carry it, used. */
  const emailedReset = async (id, password = NEW) => {
    const token = nodeCrypto.randomBytes(64).toString('hex');
    const all = { id: nodeCrypto.randomUUID(), user_id: id, token_hash: nodeCrypto.createHash('sha256').update(token).digest('hex'), expires_at: new Date(Date.now() + 3.6e6).toISOString(), created_at: new Date().toISOString() };
    const cols = sql('PRAGMA table_info(password_reset_tokens)').map(c => c.name).filter(c => c in all);
    sql(`INSERT INTO password_reset_tokens (${cols}) VALUES (${cols.map(() => '?')})`, ...cols.map(c => all[c]));
    const r = await api('POST', '/auth/reset-password', null, { token, newPassword: password, confirmPassword: password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const keyRow = (id) => sql('SELECT public_key, encrypted_private_key, key_derivation_salt, key_version, enrollment_pending FROM user_encryption_keys WHERE user_id = ?', id)[0];
  return { base, api, sql, login, emailedReset, keyRow };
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
    const f = await g.fault(bare, seen[bare], opts);
    if (f === 'network') throw new window.TypeError('Failed to fetch');
    if (f) { g.calls.push(`${bare} ${f.status}*`); const r = { ok: f.status < 300, status: f.status, json: async () => { if (f.text) throw new SyntaxError('html'); return f.body ?? {}; }, clone() { return this; } }; return r; }
    const res = await fetch(`${s.base}/api${p}`, { method: opts.method || 'GET', headers: { ...opts.headers }, body: opts.body });
    g.calls.push(`${bare} ${res.status}`);
    return res;
  };
  Object.defineProperty(window, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
  Object.assign(window, { TextEncoder, TextDecoder, IS_REACT_ACT_ENVIRONMENT: true, setImmediate, clearImmediate, AbortSignal,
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

const APP = /THE APP/, CHOOSE = /Use My Previous Password/, UNLOCK = /Unlock Encryption/;

/** Someone with a fingerprint, a recovery key they kept, and an encrypted message only they can read. */
async function longStanding(t, s, { handle = 'wash', identity = true } = {}) {
  const c = await import('../client/crypto.js');
  const r = await s.api('POST', '/auth/register', null, { handle, email: `${handle}@example.test`, password: OLD });
  const token = r.body.token; const id = r.body.user.id;
  const k = await c.setupUserE2EE(OLD);
  assert.equal((await s.api('POST', '/e2ee/keys/register', token, { publicKey: k.publicKey, encryptedPrivateKey: k.encryptedPrivateKey, salt: k.salt })).status, 200);
  const rec = await c.createRecoveryBackup(k.keyPair.privateKey);
  assert.equal((await s.api('POST', '/e2ee/recovery/setup', token, { encryptedPrivateKey: rec.encryptedPrivateKey, recoverySalt: rec.recoverySalt })).status, 200);
  let fingerprint = null;
  if (identity) {
    const b = await browser(t, s, handle, OLD);
    await b.until(APP);
    await b.act(() => b.e2ee().createIdentity({ recoveryKey: rec.recoveryKey }));
    const end = Date.now() + 10000; while (!b.e2ee().myFingerprint && Date.now() < end) await b.act(() => sleep(30));
    fingerprint = b.e2ee().myFingerprint;
    assert.ok(fingerprint, 'precondition: a fingerprint');
    await b.close();
  }
  const waveKey = await c.generateWaveKey();
  const w = await c.encryptWaveKey(waveKey, k.keyPair.publicKey, k.keyPair.privateKey);
  const wave = await s.api('POST', '/waves', token, { title: 'Old place', privacy: 'private', participants: [], encrypted: true, keyDistribution: [{ userId: null, encryptedWaveKey: `${w.encryptedKey}:${w.nonce}`, senderPublicKey: k.publicKey }] });
  assert.ok(wave.status < 300, JSON.stringify(wave.body));
  const sealed = await c.encryptPing(MESSAGE, waveKey);
  return { c, id, handle, recoveryKey: rec.recoveryKey, keyPair: k.keyPair, publicKey: k.publicKey, fingerprint, waveId: wave.body.id, sealed, before: s.keyRow(id) };
}

const readsHistory = async (b, p) => { let out; await b.act(async () => { out = await b.e2ee().decryptPing(p.sealed.ciphertext, p.sealed.nonce, p.waveId, 1, { format: 1, authorId: p.id }).catch(e => `FAILED ${e.message}`); }); return out; };

/** Everything as it was, reachable with the new password alone on a new device. */
async function provenBack(t, s, p, b) {
  assert.equal(await readsHistory(b, p), MESSAGE, 'a message from before the reset');
  assert.deepEqual(b.made(), [], 'no key made, replaced or deleted');
  const row = s.keyRow(p.id);
  assert.equal(row.public_key, p.publicKey); assert.equal(row.key_version, p.before.key_version);
  assert.notEqual(row.encrypted_private_key, p.before.encrypted_private_key, 'locked anew');
  if (p.fingerprint) { const end = Date.now() + 10000; while (b.e2ee().myIdentity?.state !== 'ok' && Date.now() < end) await b.act(() => sleep(30)); assert.equal(b.e2ee().myFingerprint, p.fingerprint); assert.equal(b.e2ee().myIdentity.state, 'ok'); }
  const next = await browser(t, s, p.handle, NEW);
  await next.until(APP);
  assert.equal(next.e2ee().isUnlocked, true, 'the new password alone, on a new device');
  assert.equal(await readsHistory(next, p), MESSAGE);
  assert.deepEqual(next.made(), []);
  await next.close();
}
const untouched = (s, p) => { assert.deepEqual(s.keyRow(p.id), p.before, 'the stored keys are exactly as before'); };

// ---------------------------------------------------------------------------

test('after an emailed reset, the previous password brings everything back', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s);
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW);
  await b.until(CHOOSE);
  assert.doesNotMatch(b.body(), /Delete My Keys/, 'starting over is not on the first screen');
  await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  await b.until(APP);
  assert.equal(b.window.__pendingNow(), null, 'the sign-in password is not kept once this is done');
  await provenBack(t, s, p, b);
});

test('after an emailed reset, the recovery key does, however it is typed', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s);
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW);
  await b.until(CHOOSE); await b.press(/Use My Recovery Key/);
  await b.type(` ${p.recoveryKey.toLowerCase().replace(/-/g, ' ')} `); await b.submit();
  await b.until(APP);
  await provenBack(t, s, p, b);
});

test('after a staff reset it works the same, and the keys follow the next password change', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.api('POST', '/auth/register', null, { handle: 'boss', email: 'boss@example.test', password: OLD });
  s.sql("UPDATE users SET role = 'admin', is_admin = 1 WHERE handle = 'boss'"); s.sql("UPDATE users SET role = 'user', is_admin = 0 WHERE id = ?", p.id);
  const boss = await s.login('boss', OLD);
  const proof = (await s.api('POST', '/auth/step-up', boss.token, { password: OLD })).body.stepUpToken;
  assert.equal((await s.api('POST', `/admin/users/${p.id}/reset-password`, boss.token, { temporaryPassword: 'Temporary3' }, { 'X-Step-Up-Token': proof })).status, 200);
  const b = await browser(t, s, p.handle, 'Temporary3');
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit(); await b.until(APP);
  // Their own change, as Settings makes it.
  assert.equal((await s.api('POST', '/profile/password', b.me.token, { currentPassword: 'Temporary3', newPassword: NEW })).status, 200);
  await b.act(() => b.e2ee().reencryptWithPassword(NEW));
  await provenBack(t, s, p, b);
});

test('on a page loaded since signing in, the current password is asked for and checked', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW, { reload: true });
  await b.until(UNLOCK);
  await b.type(NEW); await b.submit(); await b.until(/Incorrect password/);
  await b.press(/Can't unlock\?/); await b.until(CHOOSE);
  await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  await b.until(/Your Keys Are Open/);
  untouched(s, p);
  const before = b.calls.filter(c => c.startsWith('/auth/token/refresh')).length;
  await b.type('A-typo-for-it1'); await b.submit();
  await b.until(/isn't the password you sign in with now/);
  untouched(s, p);
  assert.equal(b.calls.filter(c => c.startsWith('/auth/step-up')).length, 1, 'a wrong password is asked once, not again with a new token');
  assert.equal(b.calls.filter(c => c.startsWith('/auth/token/refresh')).length, before);
  await b.type(NEW); await b.submit(); await b.until(APP);
  await provenBack(t, s, p, b);
});

test('what doesn\'t open the keys changes nothing, and says which it was', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW);
  await b.until(CHOOSE); await b.press(/Use My Previous Password/);
  for (const wrong of ['Never-mine1', NEW]) { await b.type(wrong); await b.submit(); await b.until(/That password doesn't open your encryption keys/); }
  await b.press(/^Back$/); await b.press(/Use My Recovery Key/);
  await b.type('ABCD-1234'); await b.submit(); await b.until(/24 letters and digits/);
  await b.type(p.c.generateRecoveryKey()); await b.submit(); await b.until(/That recovery key doesn't open/);
  untouched(s, p); assert.deepEqual(b.made(), []);
  assert.equal((await s.login(p.handle, NEW)).user.id, p.id, 'and signing in is not locked by it');
  await b.press(/^Back$/); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit(); await b.until(APP);
  // An account without a recovery key is told so.
  const q = await longStanding(t, s, { handle: 'kaylee', identity: false });
  s.sql('DELETE FROM user_recovery_keys WHERE user_id = ?', q.id); await s.emailedReset(q.id);
  const d = await browser(t, s, q.handle, NEW);
  await d.until(CHOOSE); await d.press(/Use My Recovery Key/); await d.type(q.recoveryKey); await d.submit(); await d.until(/no recovery key/);
  untouched(s, q);
});

test('a server that doesn\'t answer at any step costs nothing, and isn\'t called a wrong password', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  for (const bad of [{ status: 503 }, 'network', { status: 200, text: true }]) {
    let broken = null;
    const b = await browser(t, s, p.handle, NEW, { fault: (q) => (q === broken ? bad : undefined) });
    await b.until(CHOOSE);
    broken = '/e2ee/keys/me'; await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
    await b.until(/couldn't be fetched just now/);
    await b.press(/^Back$/); broken = '/e2ee/recovery'; await b.press(/Use My Recovery Key/); await b.type(p.recoveryKey); await b.submit();
    await b.until(/recovery information couldn't be fetched/);
    // Open, but the lock gets no answer: that is "couldn't confirm", never
    // "the old one still works", since the write may still arrive (Codex B1).
    broken = '/e2ee/keys/update'; await b.submit();
    await b.until(/Couldn't confirm whether they were locked/);
    assert.doesNotMatch(b.body(), /still open with what you used/);
    untouched(s, p);
    await b.press(/Continue Anyway/); await b.until(APP);
    assert.equal(await readsHistory(b, p), MESSAGE);
    untouched(s, p);
    await b.close();
  }
  // The server's own refusal: then, and only then, the old lock is said to stand.
  const refused = await browser(t, s, p.handle, NEW, { fault: (q) => (q === '/e2ee/keys/update' ? { status: 400, body: { error: 'Invalid key data' } } : undefined) });
  await refused.until(CHOOSE); await refused.press(/Use My Previous Password/); await refused.type(OLD); await refused.submit();
  await refused.until(/couldn't be locked with your current password/);
  untouched(s, p);
  await refused.close();
  // Asked again at the next sign-in, and trying again stores it.
  let broken = '/e2ee/keys/update';
  const b = await browser(t, s, p.handle, NEW, { fault: (q) => (q === broken ? { status: 503 } : undefined) });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit(); await b.until(/Couldn't confirm whether they were locked/);
  broken = null; await b.press(/Try Again/); await b.until(APP);
  await provenBack(t, s, p, b);
});

test('the current password can\'t be checked: nothing is locked on a guess', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  for (const bad of [{ status: 503 }, { status: 429, body: { error: 'Too many login attempts. Please try again in 15 minutes.' } }, { status: 200, body: {} }, 'network']) {
    const b = await browser(t, s, p.handle, NEW, { reload: true, fault: (q) => (q === '/auth/step-up' ? bad : undefined) });
    await b.until(UNLOCK); await b.press(/Can't unlock\?/); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit(); await b.until(/Your Keys Are Open/);
    await b.type(NEW); await b.submit(); await b.until(/couldn't be checked just now|Too many login attempts/);
    untouched(s, p);
    await b.press(/Continue without saving/); await b.until(APP);
    untouched(s, p);
    await b.close();
  }
});

test('not now: the app opens with messages locked, nothing changes, and it asks again next time', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW);
  await b.until(CHOOSE); await b.press(/Not Now/); await b.until(APP);
  assert.equal(b.e2ee().isUnlocked, false);
  assert.equal(b.window.__pendingNow(), null);
  await b.act(() => b.e2ee().checkE2EEStatus()); assert.match(b.body(), APP, 'a later check does not throw them out of it');
  untouched(s, p); assert.deepEqual(b.made(), []);
  const again = await browser(t, s, p.handle, NEW); await again.until(CHOOSE);
});

test('starting over takes two deliberate steps, says what it costs, and is the only thing that deletes keys', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW);
  await b.until(CHOOSE); await b.press(/I have neither/); await b.until(/can't be undone/);
  assert.match(b.body(), /lost for good/);
  assert.equal(b.button(/Delete My Keys/).disabled, true);
  await b.press(/Delete My Keys/); untouched(s, p);
  await b.press(/^Back$/); await b.until(CHOOSE); await b.press(/I have neither/);
  assert.equal(b.button(/Delete My Keys/).disabled, true, 'the tick is not remembered');
  await b.act(async () => { b.window.document.querySelector('input[type=checkbox]').click(); });
  await b.press(/Delete My Keys/); await b.until(/SIGNED OUT/);
  assert.equal(s.keyRow(p.id), undefined);
  // New keys are a new start: their recovery key and fingerprint are asked
  // for before the app (v2.179.3; kept by the server since 2026-12).
  const next = await browser(t, s, p.handle, NEW); await next.until(/SAVE YOUR RECOVERY KEY/);
  assert.equal(s.keyRow(p.id).enrollment_pending, 1);
  await next.press(/I'VE SAVED IT/); await next.until(/YOUR FINGERPRINT/, 30000);
  await next.press(/^CONTINUE$/); await next.until(APP);
  assert.equal(s.keyRow(p.id).enrollment_pending, 0);
  assert.equal(next.e2ee().isUnlocked, true); assert.notEqual(s.keyRow(p.id).public_key, p.publicKey);
});

// The account's pair was replaced at some time; the recovery key the person kept
// holds the pair from before.
async function keptAnEarlierKey(t, patch = null) {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  const other = await p.c.setupUserE2EE(OLD);
  s.sql('UPDATE user_encryption_keys SET public_key = ?, encrypted_private_key = ?, key_derivation_salt = ?, key_version = 2 WHERE user_id = ?', other.publicKey, other.encryptedPrivateKey, other.salt, p.id);
  p.before = s.keyRow(p.id); await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW, { patch });
  await b.until(CHOOSE); await b.press(/Use My Recovery Key/); await b.type(p.recoveryKey); await b.submit();
  return { s, p, b, other };
}
const recoveryRow = (s, p) => s.sql('SELECT encrypted_private_key FROM user_recovery_keys WHERE user_id = ?', p.id)[0].encrypted_private_key;

test('a recovery key that opens an earlier pair is recognised, not used, and not thrown away', T, async (t) => {
  const { s, p, b } = await keptAnEarlierKey(t);
  const stored = recoveryRow(s, p);
  await b.until(/earlier set of your encryption keys/);
  untouched(s, p); assert.equal(b.e2ee().isUnlocked, false); assert.equal(recoveryRow(s, p), stored);
});

test('counterfactual: without the comparison, keys nobody can use are locked in over the right ones', T, async (t) => {
  const { s, p, b, other } = await keptAnEarlierKey(t, { name: 'no comparison', file: /crypto\.js$/, apply: (src) => swap(src, '  const { kty, crv, x, y } = await crypto.subtle.exportKey(\'jwk\', privateKey);\n',
    '  if (globalThis.__account) return globalThis.__account;\n  const { kty, crv, x, y } = await crypto.subtle.exportKey(\'jwk\', privateKey);\n', 'comparison') });
  // (The account's own public key is what the comparison is made to answer.)
  await b.until(/earlier set/); b.window.__account = other.publicKey; await b.submit(); await b.until(APP);
  const row = s.keyRow(p.id);
  assert.equal(row.public_key, other.publicKey);
  const inside = await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt);
  assert.notEqual(await p.c.publicKeyOf(inside), row.public_key, 'the lock now holds a private key that isn\'t the account\'s');
});

test('a replacement recovery key not yet confirmed works, and using it confirms it', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  const me = await s.login(p.handle, OLD);
  const fresh = await p.c.createRecoveryBackup(p.keyPair.privateKey);
  assert.equal((await s.api('POST', '/e2ee/recovery/setup', me.token, { encryptedPrivateKey: fresh.encryptedPrivateKey, recoverySalt: fresh.recoverySalt })).body.pendingConfirm, true);
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW);
  await b.until(CHOOSE); await b.press(/Use My Recovery Key/); await b.type(fresh.recoveryKey); await b.submit(); await b.until(APP);
  assert.equal(recoveryRow(s, p), fresh.encryptedPrivateKey);
  await provenBack(t, s, p, b);
});

// The pair is replaced on another device between opening and locking it.
async function replacedMeanwhile(t, patchDb) {
  const s = await startServer(t, patchDb); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const other = await p.c.setupUserE2EE(NEW);
  const b = await browser(t, s, p.handle, NEW, { fault: (q) => {
    if (q === '/e2ee/keys/update') s.sql('UPDATE user_encryption_keys SET public_key = ?, encrypted_private_key = ?, key_derivation_salt = ?, key_version = 2 WHERE user_id = ?', other.publicKey, other.encryptedPrivateKey, other.salt, p.id);
  } });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  return { s, p, b, other };
}

test('a lock for a pair that has just been replaced is refused, and the new one stands', T, async (t) => {
  const { s, p, b, other } = await replacedMeanwhile(t);
  await b.until(/changed on another device/);
  assert.equal(b.e2ee().isUnlocked, false);
  assert.equal(s.keyRow(p.id).encrypted_private_key, other.encryptedPrivateKey);
  const again = await browser(t, s, p.handle, NEW); await again.until(APP);
  // An app from before says nothing about the pair and is served as before.
  const me = await s.login(p.handle, NEW);
  const lock = await p.c.reencryptPrivateKey(other.keyPair.privateKey, NEW);
  assert.equal((await s.api('POST', '/e2ee/keys/update', me.token, lock)).status, 200);
  assert.equal((await s.api('POST', '/e2ee/keys/update', me.token, { ...lock, publicKey: 7 })).status, 400);
});

// Since 2026-12 the lock it opened is named too (expectedSalt), which also
// refuses this write; both checks go, to show what they prevent.
test('counterfactual: without those checks the new pair gets a lock that opens another key', T, async (t) => {
  const { s, p, b } = await replacedMeanwhile(t, (src) => swap(src, 'WHERE user_id = ? AND (? IS NULL OR public_key = ?) AND (? IS NULL OR key_derivation_salt = ?)', 'WHERE user_id = ? AND (? IS NULL OR ? IS NOT NULL) AND (? IS NULL OR ? IS NOT NULL)', 'pair and lock checks'));
  await b.until(APP);
  const row = s.keyRow(p.id);
  const inside = await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt);
  assert.notEqual(await p.c.publicKeyOf(inside), row.public_key);
});

test('counterfactual: opened but not locked anew, the next sign-in is back at the same screen', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW, { patch: { name: 'no lock', file: /E2EERecoveryScreen\.jsx$/, apply: (src) => swap(src, '      await lockKeys(keys, password);\n', '', 'lock') } });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit(); await b.until(APP);
  const next = await browser(t, s, p.handle, NEW); await next.until(CHOOSE);
});

test('someone from another server has a passphrase here, not a password: recovery key, then a new one', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  const b = await browser(t, s, p.handle, OLD, { reload: true, user: { isCrossPort: true, homeNode: 'their.node' } });
  await b.until(UNLOCK); await b.press(/Can't unlock\?/); await b.until(/own passphrase/);
  assert.doesNotMatch(b.body(), CHOOSE);
  await b.press(/Use My Recovery Key/); await b.type(p.recoveryKey); await b.submit(); await b.until(/Choose a new passphrase/);
  await b.type('new passphrase', 0); await b.type('new passphrasf', 1); await b.submit(); await b.until(/not the same/);
  untouched(s, p);
  await b.type('new passphrase', 1); await b.submit(); await b.until(APP);
  assert.equal(b.calls.some(c => c.startsWith('/auth/step-up')), false);
  const row = s.keyRow(p.id);
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey('new passphrase', row.encrypted_private_key, row.key_derivation_salt)), p.publicKey);
});

test('it works when the access token has expired on the way', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const jwt = serverRequire('jsonwebtoken'); const me = await s.login(p.handle, NEW); const n = Math.floor(Date.now() / 1000);
  const dead = jwt.sign({ ...jwt.decode(me.token), iat: n - 7200, exp: n - 3600 }, 'test-secret-for-recovery-0000000000000');
  const b = await browser(t, s, p.handle, NEW, { reload: true, token: dead });
  await b.until(UNLOCK); await b.press(/Can't unlock\?/); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit(); await b.until(/Your Keys Are Open/);
  await b.type(NEW); await b.submit(); await b.until(APP);
  assert.equal(b.calls.filter(c => c === '/auth/token/refresh 200').length, 1);
  await provenBack(t, s, p, b);
});


// ---------------------------------------------------------------------------
// Corrections for the independent review of 21ae8ea (2026-12): the receipt
// names the wrap it opened; two locks of the same pair can't both stand; a
// lost answer is read back, never told as "the old one still works".

const NEWER = 'Newer-password-1!';
async function waitingKey(s, p, password) {
  const me = await s.login(p.handle, password);
  const rec = await p.c.createRecoveryBackup(p.keyPair.privateKey);
  const r = await s.api('POST', '/e2ee/recovery/regenerate', me.token, { encryptedPrivateKey: rec.encryptedPrivateKey, recoverySalt: rec.recoverySalt });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { key: rec.recoveryKey, revision: r.body.revision };
}
const storedRecoveryOpens = async (s, p, key) => {
  const row = s.sql('SELECT encrypted_private_key, recovery_salt FROM user_recovery_keys WHERE user_id = ?', p.id)[0];
  return p.c.recoverPrivateKey(key, row.encrypted_private_key, row.recovery_salt).then(() => true, () => false);
};

async function receiptRaced(t, patchDb) {
  const s = await startServer(t, patchDb); const p = await longStanding(t, s, { identity: false });
  const B = await waitingKey(s, p, OLD);
  await s.emailedReset(p.id);
  let C = null;
  // Just before the device's receipt arrives, another renewal replaces B.
  const b = await browser(t, s, p.handle, NEW, { fault: async (q, n) => {
    if (q === '/e2ee/recovery/confirm' && n === 1) C = await waitingKey(s, p, NEW);
  } });
  await b.until(CHOOSE); await b.press(/Use My Recovery Key/); await b.type(B.key); await b.submit();
  await b.until(APP);
  return { s, p, b, B, get C() { return C; } };
}

test('getting back in with a waiting key whose renewal was replaced meanwhile: the receipt changes nothing, the working key stays', T, async (t) => {
  const r = await receiptRaced(t);
  assert.ok(r.C, 'the renewal happened between opening and the receipt');
  assert.equal(r.b.calls.filter(c => c.startsWith('/e2ee/recovery/confirm')).join(), '/e2ee/recovery/confirm 409');
  assert.equal(await storedRecoveryOpens(r.s, r.p, r.p.recoveryKey), true, 'the working recovery key was lost');
  assert.equal(await storedRecoveryOpens(r.s, r.p, r.C.key), false, 'a key nobody confirmed was put in place');
  assert.equal(r.s.keyRow(r.p.id).public_key, r.p.publicKey);
  assert.equal(await readsHistory(r.b, r.p), MESSAGE);
});

test('counterfactual: confirming whichever waits puts the unconfirmed renewal in place, and the working key is lost', T, async (t) => {
  const r = await receiptRaced(t, (src) => swap(src, "AND json_extract(payload, '$.revision') = ? RETURNING payload", "AND ? IS NOT NULL RETURNING payload", 'revision'));
  assert.equal(await storedRecoveryOpens(r.s, r.p, r.p.recoveryKey), false);
  assert.equal(await storedRecoveryOpens(r.s, r.p, r.C.key), true);
});

test('two devices locking the same pair at once: only one lock stands, and the other device is told so', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  // Directly: both opened the lock with salt S0 and lock with different passphrases.
  const me = await s.login(p.handle, OLD);
  const S0 = s.keyRow(p.id).key_derivation_salt;
  const one = await p.c.reencryptPrivateKey(p.keyPair.privateKey, 'first passphrase');
  const two = await p.c.reencryptPrivateKey(p.keyPair.privateKey, 'second passphrase');
  const [a, b] = await Promise.all([one, two].map(l => s.api('POST', '/e2ee/keys/update', me.token, { ...l, publicKey: p.publicKey, expectedSalt: S0 })));
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal((a.status === 409 ? a : b).body.code, 'LOCK_CHANGED');
  const row = s.keyRow(p.id);
  const winner = a.status === 200 ? 'first passphrase' : 'second passphrase';
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey(winner, row.encrypted_private_key, row.key_derivation_salt)), p.publicKey);

  // Through the app: someone from another server chooses a passphrase while
  // another of their devices has just locked the keys with a different one.
  const other = await p.c.reencryptPrivateKey(p.keyPair.privateKey, 'the other device');
  const ui = await browser(t, s, p.handle, OLD, { reload: true, user: { isCrossPort: true, homeNode: 'their.node' }, fault: (q, n) => {
    if (q === '/e2ee/keys/update' && n === 1) s.sql('UPDATE user_encryption_keys SET encrypted_private_key = ?, key_derivation_salt = ? WHERE user_id = ?', other.encryptedPrivateKey, other.salt, p.id);
  } });
  await ui.until(UNLOCK); await ui.press(/Can't unlock\?/); await ui.until(/own passphrase/);
  await ui.press(/Use My Recovery Key/); await ui.type(p.recoveryKey); await ui.submit(); await ui.until(/Choose a new passphrase/);
  await ui.type('my new passphrase', 0); await ui.type('my new passphrase', 1); await ui.submit();
  await ui.until(/locked again on another device/);
  assert.doesNotMatch(ui.body(), /still open with what you used/);
  const now = s.keyRow(p.id);
  assert.equal(now.key_derivation_salt, other.salt, 'the other device\'s lock was replaced');
  await ui.press(/Continue Anyway/); await ui.until(APP);
});

test('a lock stored but its answer lost is read back and counts as stored', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  const b = await browser(t, s, p.handle, NEW, { fault: async (q, n, opts) => {
    if (q === '/e2ee/keys/update' && n === 1) {
      await fetch(`${s.base}/api/e2ee/keys/update`, { method: 'POST', headers: { ...opts.headers }, body: opts.body });
      return 'network';
    }
  } });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  await b.until(APP);
  assert.doesNotMatch(b.body(), /still open with what you used|Couldn't confirm/);
  const row = s.keyRow(p.id);
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt)), p.publicKey);
});

test('a lost answer that cannot be read back is "couldn\'t confirm", never "the old one still works"', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  let lost = false;
  const b = await browser(t, s, p.handle, NEW, { fault: async (q, n, opts) => {
    if (q === '/e2ee/keys/update' && n === 1) {
      await fetch(`${s.base}/api/e2ee/keys/update`, { method: 'POST', headers: { ...opts.headers }, body: opts.body });
      lost = true;
      return 'network';
    }
    if (lost && q === '/e2ee/keys/me') return 'network';
  } });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  await b.until(/Couldn't confirm whether they were locked/);
  assert.doesNotMatch(b.body(), /still open with what you used/);
});

// Codex B1: the write gets no answer, the read-back still sees the old lock,
// and then the write arrives. Saying the old lock still works would be false.
async function lateWrite(t, patch = null) {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  let arrived = null;
  const b = await browser(t, s, p.handle, NEW, { patch, fault: async (q, n, opts) => {
    if (q === '/e2ee/keys/update' && n === 1) {
      arrived = sleep(1500).then(() => fetch(`${s.base}/api/e2ee/keys/update`, { method: 'POST', headers: { ...opts.headers }, body: opts.body }));
      return 'network';
    }
  } });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  await b.until(/Couldn't confirm whether they were locked|still open with what you used/);
  const said = b.body();
  assert.ok(arrived, 'the write was sent');
  assert.equal((await arrived).status, 200, 'the late write committed');
  const row = s.keyRow(p.id);
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt)), p.publicKey, 'now locked with the new password');
  return said;
}

test('a write with no answer that arrives after the read-back is "couldn\'t confirm", never "the old one still works"', T, async (t) => {
  const said = await lateWrite(t);
  assert.match(said, /Couldn't confirm whether they were locked/);
  assert.doesNotMatch(said, /still open with what you used/);
});

test('counterfactual: reading the old lock back as proof, the screen says the old lock works while the late write replaces it', T, async (t) => {
  const said = await lateWrite(t, { name: 'old lock as proof', file: /e2ee-context\.jsx$/, apply: (src) => swap(src,
    "      if (!refused || unsettled.some(w => w.expectedSalt === opened.lockSalt || !w.expectedSalt)) throw fail('LOCK_UNCONFIRMED', \"Couldn't confirm whether your keys were locked with it: the request may still be on its way. Try again.\");\n", '', 'old lock as proof') });
  assert.match(said, /still open with what you used/, 'the bug did not reappear');
});

// Codex B1, round 2: the first write gets no answer and stays on its way; the
// retry is refused. That refusal settles the retry only, so the screen must
// not say the old lock works while the first write can still commit.
async function refusedRetry(t, patch = null) {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  await s.emailedReset(p.id);
  let release; const held = new Promise(r => { release = r; });
  let first = null;
  const b = await browser(t, s, p.handle, NEW, { patch, fault: async (q, n, opts) => {
    if (q !== '/e2ee/keys/update') return undefined;
    if (n === 1) { first = held.then(() => fetch(`${s.base}/api/e2ee/keys/update`, { method: 'POST', headers: { ...opts.headers }, body: opts.body })); return 'network'; }
    if (n === 2) return { status: 400, body: { error: 'Invalid key data' } };
    return undefined;
  } });
  await b.until(CHOOSE); await b.press(/Use My Previous Password/); await b.type(OLD); await b.submit();
  await b.until(/Couldn't confirm whether they were locked/);
  await b.press(/Try Again/);
  // The retry answered (refused) and the screen settled.
  const end = Date.now() + 25000;
  // (A 'network' fault isn't listed in calls: the first write isn't counted.)
  while (!(b.calls.some(c => c === '/e2ee/keys/update 400*') && !/Saving…/.test(b.body()))) {
    assert.ok(Date.now() < end, 'the retry never settled: ' + b.calls.join(', '));
    await b.act(() => sleep(30));
  }
  const said = b.body();
  release();
  assert.equal((await first).status, 200, 'the first write committed after the retry was refused');
  const row = s.keyRow(p.id);
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt)), p.publicKey);
  return { s, p, b, said };
}

test('a refused retry does not settle an earlier write still on its way; trying again once it lands goes in', T, async (t) => {
  const { b, said } = await refusedRetry(t);
  assert.match(said, /Couldn't confirm whether they were locked/);
  assert.doesNotMatch(said, /still open with what you used/);
  // The first write has landed: the next try finds it, opens it with this password, and goes in.
  await b.press(/Try Again/);
  await b.until(APP);
});

test('counterfactual: taking the retry\'s refusal as settling everything, the screen says the old lock works while the first write replaces it', T, async (t) => {
  // Both guards go: the refusal check here, and the round-3 one, which also catches it.
  const { said } = await refusedRetry(t, { name: 'refusal settles all', file: /e2ee-context\.jsx$/, apply: (src) => swap(swap(src,
    'if (!refused || unsettled.some(w => w.expectedSalt === opened.lockSalt || !w.expectedSalt)) throw fail(', 'if (!refused) throw fail(', 'refusal settles all'),
    'if (unsettled.some(w => w.salt !== salt && (!w.expectedSalt || w.expectedSalt === now.keyDerivationSalt))) {', 'if (false) {', 'read-back is success') });
  assert.match(said, /still open with what you used/, 'the bug did not reappear');
});

// Codex B1, round 3: someone from another server chooses a passphrase, gets
// no answer, and on retrying chooses another, which is refused. The lock read
// back opens with the second one, but the first write can still replace it.
async function changedPassphraseRetry(t, patch = null) {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  let release; const held = new Promise(r => { release = r; });
  let first = null;
  const b = await browser(t, s, p.handle, OLD, { reload: true, patch, user: { isCrossPort: true, homeNode: 'their.node' }, fault: (q, n, opts) => {
    if (q !== '/e2ee/keys/update') return undefined;
    if (n === 1) { first = held.then(() => fetch(`${s.base}/api/e2ee/keys/update`, { method: 'POST', headers: { ...opts.headers }, body: opts.body })); return 'network'; }
    if (n === 2) return { status: 400, body: { error: 'Invalid key data' } };
    return undefined;
  } });
  await b.until(UNLOCK); await b.press(/Can't unlock\?/); await b.press(/Use My Recovery Key/);
  await b.type(p.recoveryKey); await b.submit(); await b.until(/Choose a new passphrase/);
  await b.type(NEW, 0); await b.type(NEW, 1); await b.submit();
  await b.until(/Couldn't confirm whether they were locked/);
  await b.press(/^Try Again$/); await b.until(/Choose a new passphrase/);
  // The lock stored now (OLD's) opens with what is chosen this time.
  await b.type(OLD, 0); await b.type(OLD, 1); await b.submit();
  await b.until(/THE APP|Couldn't confirm whether they were locked/);
  assert.ok(b.calls.includes('/e2ee/keys/update 400*'), 'the retry was refused');
  const said = b.body();
  release();
  assert.equal((await first).status, 200, 'the first write committed after the retry');
  const row = s.keyRow(p.id);
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt)), p.publicKey, 'the first passphrase opens the stored lock');
  await assert.rejects(p.c.unlockPrivateKey(OLD, row.encrypted_private_key, row.key_derivation_salt));
  return { b, said };
}

test('a retry with another passphrase is not a success while the first write can still replace the lock; then it says which lock stands', T, async (t) => {
  const { b, said } = await changedPassphraseRetry(t);
  assert.doesNotMatch(said, APP, 'went in on a lock the first write then replaced');
  assert.match(said, /Couldn't confirm whether they were locked/);
  // Once the first write has landed, trying again with the second passphrase says the earlier one stands.
  await b.press(/^Try Again$/); await b.until(/Choose a new passphrase/);
  await b.type(OLD, 0); await b.type(OLD, 1); await b.submit();
  await b.until(/locked with what you entered on an earlier try here/);
  assert.doesNotMatch(b.body(), /another device/);
});

test('counterfactual: taking a lock that opens with this passphrase as success, it goes in while the first write replaces the lock', T, async (t) => {
  const { said } = await changedPassphraseRetry(t, { name: 'read-back is success', file: /e2ee-context\.jsx$/, apply: (src) => swap(src,
    'if (unsettled.some(w => w.salt !== salt && (!w.expectedSalt || w.expectedSalt === now.keyDerivationSalt))) {', 'if (false) {', 'read-back is success') });
  assert.match(said, APP, 'the bug did not reappear');
});

// Codex B2: the relock after a password change in Settings names the lock it
// replaces, so a lock stored meanwhile by recovery on another device stands.
async function settingsRelock(t, patch = null) {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  const other = await p.c.reencryptPrivateKey(p.keyPair.privateKey, 'recovered elsewhere');
  let sent = null;
  const b = await browser(t, s, p.handle, OLD, { patch, fault: async (q, n, opts) => {
    // Recovery on another device stores its lock just as this one relocks.
    if (q === '/e2ee/keys/update' && n === 1) {
      sent = JSON.parse(opts.body);
      s.sql('UPDATE user_encryption_keys SET encrypted_private_key = ?, key_derivation_salt = ? WHERE user_id = ?', other.encryptedPrivateKey, other.salt, p.id);
    }
  } });
  await b.until(APP);
  const S0 = s.keyRow(p.id).key_derivation_salt;
  assert.equal((await s.api('POST', '/profile/password', b.me.token, { currentPassword: OLD, newPassword: NEW })).status, 200);
  let err = null;
  await b.act(async () => { await b.e2ee().reencryptWithPassword(NEW, { currentPassword: OLD }).catch(e => { err = e; }); });
  return { s, p, b, other, sent, S0, err };
}

test('Settings relocks naming the lock it replaces; a lock stored meanwhile elsewhere stands', T, async (t) => {
  const { s, p, other, sent, S0, err } = await settingsRelock(t);
  assert.equal(sent?.expectedSalt, S0, 'the relock named the lock it opened');
  assert.equal(err?.code, 'LOCK_CHANGED');
  assert.equal(s.keyRow(p.id).key_derivation_salt, other.salt, 'the other device\'s lock was replaced');
});

test('Settings leaves a lock it can\'t vouch for alone, and says only that', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  const b = await browser(t, s, p.handle, OLD);
  await b.until(APP);
  // Set before the relock reads it: neither this device's lock, nor one the old or new password opens.
  const other = await p.c.reencryptPrivateKey(p.keyPair.privateKey, 'an older passphrase');
  s.sql('UPDATE user_encryption_keys SET encrypted_private_key = ?, key_derivation_salt = ? WHERE user_id = ?', other.encryptedPrivateKey, other.salt, p.id);
  assert.equal((await s.api('POST', '/profile/password', b.me.token, { currentPassword: OLD, newPassword: NEW })).status, 200);
  let err = null;
  await b.act(async () => { await b.e2ee().reencryptWithPassword(NEW, { currentPassword: OLD }).catch(e => { err = e; }); });
  assert.equal(err?.code, 'LOCK_UNVERIFIED');
  assert.doesNotMatch(err.message, /another device/);
  assert.equal(s.keyRow(p.id).key_derivation_salt, other.salt);
  assert.equal(b.calls.filter(c => c.startsWith('/e2ee/keys/update')).length, 0, 'nothing written');
});

test('Settings relock without a race stores the lock, and a lock already made with the new password is kept', T, async (t) => {
  const s = await startServer(t); const p = await longStanding(t, s, { identity: false });
  const b = await browser(t, s, p.handle, OLD);
  await b.until(APP);
  assert.equal((await s.api('POST', '/profile/password', b.me.token, { currentPassword: OLD, newPassword: NEW })).status, 200);
  await b.act(() => b.e2ee().reencryptWithPassword(NEW, { currentPassword: OLD }));
  const row = s.keyRow(p.id);
  assert.equal(await p.c.publicKeyOf(await p.c.unlockPrivateKey(NEW, row.encrypted_private_key, row.key_derivation_salt)), p.publicKey);
  // Again: already locked with it, so nothing is written.
  const writes = b.calls.filter(c => c.startsWith('/e2ee/keys/update')).length;
  await b.act(() => b.e2ee().reencryptWithPassword(NEW, { currentPassword: OLD }));
  assert.equal(b.calls.filter(c => c.startsWith('/e2ee/keys/update')).length, writes);
  assert.deepEqual(s.keyRow(p.id), row);
});

test('counterfactual: a Settings relock without the lock it replaces overwrites the lock stored meanwhile', T, async (t) => {
  const { s, p, other, sent } = await settingsRelock(t, { name: 'relock unnamed', file: /e2ee-context\.jsx$/, apply: (src) => swap(src,
    'await lockKeys({ privateKey, publicKeyBase64, lockSalt: keys.keyDerivationSalt }, newPassword);', 'await lockKeys({ privateKey, publicKeyBase64 }, newPassword);', 'relock unnamed') });
  assert.equal(sent?.expectedSalt, undefined);
  assert.notEqual(s.keyRow(p.id).key_derivation_salt, other.salt, 'the bug did not reappear');
});

test('recovery acts on the signed-in account only: another account\'s key opens nothing, and naming another account changes nothing', T, async (t) => {
  const s = await startServer(t);
  const x = await longStanding(t, s, { handle: 'xavier', identity: false });
  const y = await longStanding(t, s, { handle: 'yolanda', identity: false });
  await s.emailedReset(y.id);
  const b = await browser(t, s, y.handle, NEW);
  await b.until(CHOOSE); await b.press(/Use My Recovery Key/); await b.type(x.recoveryKey); await b.submit();
  await b.until(/doesn't open your encryption keys/);
  untouched(s, y); untouched(s, x);
  // The routes take the account from the sign-in alone.
  const me = await s.login(y.handle, NEW);
  const lock = await x.c.reencryptPrivateKey(x.keyPair.privateKey, NEW);
  const r = await s.api('POST', '/e2ee/keys/update', me.token, { ...lock, publicKey: x.publicKey, userId: x.id });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'KEYS_CHANGED');
  untouched(s, y); untouched(s, x);
  assert.equal((await s.api('POST', '/e2ee/recovery/confirm', me.token, { revision: 'x', userId: x.id })).status, 409);
});
