'use strict';

// CORTEX-SEC-012: existing encryption keys are never replaced by accident.
//
// "This account has no keys" opens first-time setup, which makes new ones. The
// client used to read it into every answer but a 2xx, and the server used to
// let the registration that followed overwrite the keys the account had.
//
// 1. Server: registering never replaces keys, whatever client asks. What people
//    do on purpose (a new account, a reset, a confirmed rotation) still works.
// 2. The rule that reads the answer, and the request that asks.
// 3. The real provider and the real gate, bundled with esbuild and run under
//    jsdom with real encryption against a fake server that misbehaves.
// The counterfactuals put the old rule and the old server behaviour back, and
// lose the keys. One of them is the mix that matters most while apps update:
// the old client against the corrected server.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { webcrypto } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const esbuild = clientRequire('esbuild');
const { JSDOM } = clientRequire('jsdom');
const PASSWORD = 'Keysafety123!';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
test.after(() => esbuild.stop());

function swap(source, from, to, label) {
  const at = source.indexOf(from);
  assert.ok(at >= 0, `counterfactual "${label}" no longer matches the source; update it`);
  assert.equal(source.indexOf(from, at + 1), -1, `counterfactual "${label}" matches more than once`);
  return source.slice(0, at) + to + source.slice(at + from.length);
}

// ============ 1. Server ============

// What registration did until v2.179.1.
// (Since Batch 3A the write sits inside commitWithOutbox, with its notice to allies.)
const oldRegister = (s) => swap(s, `const result = commitWithOutbox(() => {
      const registered = db.registerUserEncryptionKeys(req.user.userId, publicKey, encryptedPrivateKey, salt, { enrollmentPending: enrollmentPending === true && !db.getIdentity(req.user.userId) });`,
  `if (db.hasUserEncryptionKeys(req.user.userId) && db.getIdentity(req.user.userId)) return res.status(409).json({ code: 'USE_REPLACE_KEYS' });
    const result = commitWithOutbox(() => {
      const registered = db.createUserEncryptionKeys(req.user.userId, publicKey, encryptedPrivateKey, salt);`, 'register');

async function startServer(t, patch = null) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-keysafe-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const file = path.join(dir, 'server.js');
  const src = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, (patch ? patch(src) : src) + "\nserver.on('listening', () => console.log('KEYS_PORT=' + server.address().port));\n");
  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false', JWT_SECRET: 'test-secret-for-key-safety-00000000000',
      RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '10000', RATE_LIMIT_REGISTER_MAX: '10000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/KEYS_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await sleep(50);
  }
  const port = output.match(/KEYS_PORT=(\d+)/)[1];
  const api = async (method, p, token, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const rows = (q, ...a) => { const d = new (serverRequire('better-sqlite3'))(path.join(dir, 'data/farhold.db'), { readonly: true }); try { return d.prepare(q).all(...a); } finally { d.close(); } };
  const person = async (handle) => {
    const r = await api('POST', '/auth/register', null, { handle, email: `${handle}@example.test`, password: PASSWORD });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { id: r.body.user.id, token: r.body.token };
  };
  return { api, rows, person };
}

const wire = (k) => ({ publicKey: k.publicKey, encryptedPrivateKey: k.encryptedPrivateKey, salt: k.salt });
const T = { timeout: 120000, skip: process.platform === 'win32' && 'needs a POSIX environment' };

/** Someone with keys, no fingerprint, and an encrypted wave only they can open. */
async function registeredTwice(t, patch) {
  const c = await import('../client/crypto.js');
  const s = await startServer(t, patch);
  const p = await s.person('wash');
  const first = await c.setupUserE2EE(PASSWORD);
  assert.equal((await s.api('POST', '/e2ee/keys/register', p.token, wire(first))).status, 200);
  const waveKey = await c.generateWaveKey();
  const wrapped = await c.encryptWaveKey(waveKey, first.keyPair.publicKey, first.keyPair.privateKey);
  const wave = await s.api('POST', '/waves', p.token, { title: 'Mine', privacy: 'private', participants: [], encrypted: true,
    keyDistribution: [{ userId: null, encryptedWaveKey: `${wrapped.encryptedKey}:${wrapped.nonce}`, senderPublicKey: first.publicKey }] });
  assert.ok(wave.status < 300, JSON.stringify(wave.body));
  const second = await s.api('POST', '/e2ee/keys/register', p.token, wire(await c.setupUserE2EE('Another-password1')));
  // Can the password still open the key that opens the wave?
  const mine = (await s.api('GET', '/e2ee/keys/me', p.token)).body;
  const held = (await s.api('GET', `/waves/${wave.body.id}/key`, p.token)).body;
  const opens = await (async () => {
    const priv = await c.unlockPrivateKey(PASSWORD, mine.encryptedPrivateKey, mine.keyDerivationSalt);
    const [ek, nonce] = held.encryptedWaveKey.split(':');
    await c.decryptWaveKey(ek, nonce, await c.importPublicKey(held.senderPublicKey), priv);
    return true;
  })().catch(() => false);
  return { s, p, c, first, second, opens, mine };
}

test('server: registering over existing keys is refused, and they still open the history', T, async (t) => {
  const { s, p, c, first, second, opens, mine } = await registeredTwice(t);
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'KEYS_EXIST');
  assert.equal(mine.publicKey, first.publicKey);
  assert.equal(mine.keyVersion, 1);
  assert.equal(opens, true);
  assert.equal(s.rows("SELECT COUNT(*) c FROM activity_log WHERE user_id = ? AND action_type = 'e2ee_setup'", p.id)[0].c, 1, 'a refusal is not logged as a setup');
  // On purpose: a reset, then a first registration.
  assert.equal((await s.api('POST', '/e2ee/keys/reset', p.token)).status, 200);
  assert.equal((await s.api('GET', '/e2ee/status', p.token)).body.e2eeEnabled, false);
  const fresh = await c.setupUserE2EE(PASSWORD);
  assert.equal((await s.api('POST', '/e2ee/keys/register', p.token, wire(fresh))).status, 200);
  // On purpose: a rotation, which waits for its confirmation.
  const next = await c.setupUserE2EE(PASSWORD);
  const rotated = await s.api('POST', '/e2ee/keys/rotate', p.token, wire(next));
  assert.equal(rotated.body.pendingConfirm, true);
  assert.equal((await s.api('GET', '/e2ee/keys/me', p.token)).body.publicKey, fresh.publicKey);
  assert.equal((await s.api('POST', '/e2ee/keys/rotate/confirm', p.token, { revision: rotated.body.revision })).body.confirmed, true);
  assert.equal((await s.api('GET', '/e2ee/keys/me', p.token)).body.publicKey, next.publicKey);
  // A new password for the same keys, as a password change does.
  const again = await c.reencryptPrivateKey(next.keyPair.privateKey, 'Changed-password1');
  assert.equal((await s.api('POST', '/e2ee/keys/update', p.token, again)).status, 200);
  assert.equal((await s.api('GET', '/e2ee/keys/me', p.token)).body.publicKey, next.publicKey);
});

test('server counterfactual: until v2.179.1 the second registration won, and the history was lost', T, async (t) => {
  const { second, opens, mine } = await registeredTwice(t, oldRegister);
  assert.equal(second.status, 200);
  assert.equal(mine.keyVersion, 2);
  assert.equal(opens, false);
});

test('server: of several first registrations at once, exactly one is kept', T, async (t) => {
  const c = await import('../client/crypto.js');
  const s = await startServer(t);
  const p = await s.person('zoe');
  const tries = await Promise.all(Array.from({ length: 5 }, () => c.setupUserE2EE(PASSWORD)));
  const answers = await Promise.all(tries.map(k => s.api('POST', '/e2ee/keys/register', p.token, wire(k))));
  assert.deepEqual(answers.map(a => a.status).sort(), [200, 409, 409, 409, 409]);
  const won = tries[answers.findIndex(a => a.status === 200)];
  assert.equal((await s.api('GET', '/e2ee/keys/me', p.token)).body.publicKey, won.publicKey);
});

// ============ 2. The rule, and the request ============

test('only a 200 that states it means "no keys"', async () => {
  const { readE2EEStatus: r, askE2EEStatus, statesNoKeys } = await import('../client/src/utils/e2eeStatus.js');
  assert.deepEqual(r({ status: 200, body: { e2eeEnabled: false } }), { state: 'none' });
  assert.deepEqual(r({ status: 200, body: { e2eeEnabled: true, keyVersion: 3 } }), { state: 'keys', keyVersion: 3 });
  const unknown = [[401, {}], [403, { code: 'ACCOUNT_BANNED' }], [404, {}], [429, {}], [500, {}], [502, null], [503, { code: 'SESSION_CHECK_UNAVAILABLE' }],
    [200, null], [200, {}], [200, []], [200, 'x'], [200, { e2eeEnabled: 'false' }], [200, { e2eeEnabled: 0 }], [200, { e2eeEnabled: null }],
    [204, { e2eeEnabled: false }], [206, { e2eeEnabled: false }], [304, { e2eeEnabled: false }], [503, { e2eeEnabled: false }], [undefined, { e2eeEnabled: false }]];
  for (const [status, body] of unknown) assert.equal(r({ status, body }).state, 'unknown', `${status} ${JSON.stringify(body)}`);
  assert.equal(r().state, 'unknown');
  assert.equal((await askE2EEStatus(async () => { throw new TypeError('network'); })).reason, 'network');
  assert.equal((await askE2EEStatus(async () => ({ status: 200, json: async () => { throw new SyntaxError('html'); } }))).reason, 'malformed');
  assert.equal(statesNoKeys(404, { needsSetup: true }), true);
  for (const [s, b] of [[404, null], [404, {}], [404, { needsSetup: 'true' }], [200, { needsSetup: true }], [503, { needsSetup: true }]]) assert.equal(statesNoKeys(s, b), false);
});

// ============ 3. The real provider and gate ============

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenFor = (userId, n) => `${b64({ alg: 'HS256' })}.${b64({ userId, n, iat: 1, exp: 4102444800 })}.sig`;

// The old reading: anything but a 2xx, or a 2xx that isn't true, is "no keys".
const OLD_RULE = `  if (status >= 200 && status < 300 && body && body.e2eeEnabled) return { state: 'keys', keyVersion: body.keyVersion ?? null };
  return { state: 'none' };
}`;

const bundles = new Map();
function bundle({ oldRule = false } = {}) {
  if (!bundles.has(oldRule)) bundles.set(oldRule, (async () => {
    const entry = `
      import React, { useContext, useEffect, useState, act } from 'react';
      import { createRoot } from 'react-dom/client';
      import { AuthContext } from './src/hooks/useAPI.js';
      import { E2EEProvider, useE2EE } from './e2ee-context.jsx';
      import E2EEAuthenticatedApp from './src/views/E2EEAuthenticatedApp.jsx';
      let e2ee = null; let setTok = null; let root = null; let pending = window.__pending;
      const Probe = () => { e2ee = useE2EE(); return null; };
      const noop = () => {};
      const auth = { getPendingPassword: () => pending, clearPendingPassword: () => { pending = null; }, sessionExpiring: false, sessionExpired: false, reauth: async () => {} };
      function Shell() {
        const [token, set] = useState(window.__token); setTok = set;
        useEffect(() => { const on = (e) => set(e.detail.token); window.addEventListener('cortex:token-refreshed', on); return () => window.removeEventListener('cortex:token-refreshed', on); }, []);
        return React.createElement(AuthContext.Provider, { value: auth },
          React.createElement(E2EEProvider, { token, API_URL: 'https://cortex.test/api' }, React.createElement(Probe),
            token ? React.createElement(E2EEAuthenticatedApp, { logout: () => set(null) }) : null));
      }
      window.__mount = () => act(async () => { root = createRoot(document.getElementById('root')); root.render(React.createElement(Shell)); });
      window.__unmount = () => act(async () => root.unmount());
      window.__e2ee = () => e2ee; window.__setToken = (t) => setTok(t); window.__setPending = (p) => { pending = p; }; window.__act = act;`;
    const out = await esbuild.build({
      stdin: { contents: entry, resolveDir: path.join(root, 'client'), loader: 'jsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
      define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env': '{}' },
      plugins: [{ name: 'test', setup(build) {
        build.onLoad({ filter: /MainApp\.jsx$/ }, () => ({ contents: 'export default () => <div id="app">THE APP</div>;', loader: 'jsx' }));
        if (oldRule) build.onLoad({ filter: /e2eeStatus\.js$/ }, (a) => {
          const src = fs.readFileSync(a.path, 'utf8');
          const head = 'export function readE2EEStatus({ status, body } = {}) {\n';
          const start = src.indexOf(head); const end = src.indexOf('\n}\n', start);
          assert.ok(start > 0 && end > start, 'counterfactual "old rule" no longer matches e2eeStatus.js; update it');
          return { contents: src.slice(0, start) + head + OLD_RULE + src.slice(end + 2), loader: 'js' };
        });
      } }],
    });
    return out.outputFiles[0].text;
  })());
  return bundles.get(oldRule);
}

let account = null; // one real key pair, reused: PBKDF2 is slow on purpose
async function existing() {
  if (!account) {
    const c = await import('../client/crypto.js');
    const k = await c.setupUserE2EE(PASSWORD);
    account = { publicKey: k.publicKey, encryptedPrivateKey: k.encryptedPrivateKey, keyDerivationSalt: k.salt, keyVersion: 1 };
  }
  return { ...account };
}

/**
 * A browser with the real gate. `keys`: what the account has (null: none).
 * `fault(path, n)` may answer instead of the server: a response spec, 'network',
 * or undefined. `oldServer`: registration overwrites.
 */
async function open(t, { keys = null, pending = null, fault = () => undefined, oldServer = false, oldRule = false, user = {}, refresh = null, storage = {}, enrollmentPending = false, timeoutMs = null, seed = {} } = {}) {
  const code = await bundle({ oldRule });
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://cortex.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const server = { keys, calls: [], seen: {}, registers: 0, refreshes: 0, live: tokenFor('wash', 1), fault, enrollmentPending, ...seed };
  const json = (status, body, text) => ({ ok: status >= 200 && status < 300, status, headers: new window.Headers(), clone() { return this; }, json: async () => { if (text) throw new SyntaxError('not JSON'); return body; } });
  window.fetch = async (url, opts = {}) => {
    const p = String(url).replace('https://cortex.test/api', '').split('?')[0];
    const bearer = opts.headers?.Authorization?.slice(7);
    server.seen[p] = (server.seen[p] || 0) + 1;
    server.calls.push(`${opts.method || 'GET'} ${p}`);
    await sleep(1);
    // A fault may also be a promise: the request waits on it (held).
    const f = await server.fault(p, server.seen[p], opts.method || 'GET');
    if (f === 'network') throw new window.TypeError('Failed to fetch');
    if (f && f !== 'store-then-lose') return json(f.status, f.body, f.text);
    if (p === '/auth/token/refresh') { server.refreshes++; if (!refresh) return json(401, { code: 'REFRESH_INVALID' }); server.live = refresh; return json(200, { token: refresh, refreshToken: 'r2' }); }
    if (p === '/auth/token/confirm') return json(200, {});
    if (bearer !== server.live) return json(401, { error: 'Token expired', code: 'TOKEN_EXPIRED' });
    if (p === '/e2ee/status') return json(200, { e2eeEnabled: !!server.keys, keyVersion: server.keys?.keyVersion ?? null, userId: 'wash', nodeName: null, enrollmentPending: !!server.keys && server.enrollmentPending });
    if (p === '/e2ee/keys/me') return server.keys ? json(200, { ...server.keys, enrollmentPending: server.enrollmentPending }) : json(404, { error: 'No encryption keys found', needsSetup: true });
    if (p === '/e2ee/keys/register') {
      server.registers++;
      if (server.keys && !oldServer) return json(409, { error: 'This account already has encryption keys, and they were not changed. Reload the app, then unlock.', code: 'KEYS_EXIST' });
      const b = JSON.parse(opts.body);
      server.keys = { publicKey: b.publicKey, encryptedPrivateKey: b.encryptedPrivateKey, keyDerivationSalt: b.salt, keyVersion: (server.keys?.keyVersion || 0) + 1 };
      server.enrollmentPending = b.enrollmentPending === true && !server.identity;
      if (f === 'store-then-lose') throw new window.TypeError('Failed to fetch');
      return json(200, { success: true, keyVersion: server.keys.keyVersion });
    }
    if (p === '/e2ee/keys/reset') { server.keys = null; server.enrollmentPending = false; return json(200, { success: true }); }
    if (p === '/e2ee/recovery/setup') return json(200, { success: true });
    // Identity and recovery (v2.179.3 sign-up tests): kept as the client sends
    // them, answered in the real server's shapes. Signatures are checked by the
    // client on reading, with real crypto.
    if (p === '/e2ee/identity' && (opts.method || 'GET') === 'GET') {
      if (!server.identity) return json(404, { error: 'No identity yet', needsIdentity: true, nextSeq: 1 });
      return json(200, { ...server.identity, pending: null, statement: server.statement, current: true, nextSeq: (server.statement?.seq || 0) + 1 });
    }
    if (p === '/e2ee/identity') {
      const b = JSON.parse(opts.body);
      if (b.mode !== 'create') return json(400, { error: 'only create here' });
      if (server.identity) return json(409, { error: 'You already have an identity', code: 'IDENTITY_EXISTS' });
      server.identity = { identityKey: b.identityKey, wrappedIdentity: b.wrappedIdentity, identitySalt: b.identitySalt, createdAt: new Date().toISOString() };
      server.statement = { seq: b.statement.seq, issuedAt: b.statement.issuedAt, signature: b.statement.signature, encryptionKey: server.keys.publicKey, signingKey: b.signingKey };
      if (b.recovery) server.recovery = b.recovery;
      server.enrollmentPending = false; // cleared with the identity, as the real server does
      server.identityWrites = (server.identityWrites || 0) + 1;
      if (f === 'store-then-lose') throw new window.TypeError('Failed to fetch');
      return json(200, { success: true, seq: b.statement.seq });
    }
    if (p === '/e2ee/recovery') return server.recovery ? json(200, { ...server.recovery, pending: null }) : json(404, { error: 'No recovery key configured' });
    return json(404, {});
  };
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  Object.assign(window, { TextEncoder, TextDecoder, IS_REACT_ACT_ENVIRONMENT: true, setImmediate, clearImmediate, AbortSignal,
    MessageChannel: class { constructor() { const a = { onmessage: null, close() {} }, b = { onmessage: null, close() {} }; a.postMessage = d => setImmediate(() => b.onmessage?.({ data: d })); b.postMessage = d => setImmediate(() => a.onmessage?.({ data: d })); this.port1 = a; this.port2 = b; } } });
  for (const m of ['error', 'warn', 'log']) window.console[m] = () => {};
  window.__token = storage.token || server.live; window.__pending = pending;
  if (timeoutMs) window.__cortexRecoveryTimeoutMs = timeoutMs;
  window.localStorage.setItem('farhold_token', window.__token);
  window.localStorage.setItem('farhold_user', JSON.stringify({ id: 'wash', ...user }));
  if (refresh) window.localStorage.setItem('farhold_refresh', 'r1');
  for (const [k, v] of Object.entries(storage.local || {})) window.localStorage.setItem(k, v);
  window.eval(code);
  await window.__mount();
  const text = () => window.document.body.textContent;
  const settle = async (ms = 60) => window.__act(async () => { await sleep(ms); });
  const until = async (re, ms = 15000) => { const end = Date.now() + ms; while (!re.test(text())) { assert.ok(Date.now() < end, `waited for ${re}; screen: ${text().slice(0, 300)}; calls: ${server.calls.join(', ')}`); await settle(30); } };
  const press = async (re) => { const b = [...window.document.querySelectorAll('button')].find(x => re.test(x.textContent)); assert.ok(b, `no button ${re}: ${text().slice(0, 200)}`); await window.__act(async () => { b.click(); }); };
  const enter = async (value) => window.__act(async () => {
    const e = window.document.querySelector('input[type=password]');
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(e, value);
    e.dispatchEvent(new window.Event('input', { bubbles: true }));
    await sleep(5);
    e.form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  });
  const close = async () => { try { await window.__unmount(); } catch { /* already */ } window.close(); };
  t.after(close);
  return { window, server, text, settle, until, press, enter, close, e2ee: () => window.__e2ee() };
}

// Since v2.179.3 sign-up shows the new recovery key before the app (SignupRecoveryKey).
const SIGNUP = /SAVE YOUR RECOVERY KEY/;
const APP = /THE APP/, UNLOCK = /Unlock Encryption/, SETUP = /Enable End-to-End Encryption/, PROBLEM = /Couldn't Check Your Encryption/, RESET = /Use My Previous Password|Start Over/;

const BAD = {
  '503 (session check unavailable)': { status: 503, body: { code: 'SESSION_CHECK_UNAVAILABLE' } },
  '500': { status: 500, body: { error: 'x' } },
  '502 page from a proxy': { status: 502, text: true },
  '429': { status: 429, body: { error: 'Too many' } },
  '404': { status: 404, body: {} },
  '401, not recoverable': { status: 401, body: { error: 'Invalid token' } },
  'no answer': 'network',
  '200 that is not JSON': { status: 200, text: true },
  '200 {}': { status: 200, body: {} },
  '200 "false"': { status: 200, body: { e2eeEnabled: 'false' } },
  '503 that says false': { status: 503, body: { e2eeEnabled: false } },
};

for (const [label, answer] of Object.entries(BAD)) {
  test(`gate: existing person, the check answers ${label}: nothing is made, then they get in`, { timeout: 60000 }, async (t) => {
    const keys = await existing();
    for (const pending of [PASSWORD, null]) {
      let broken = true;
      const g = await open(t, { keys, pending, fault: (p) => (broken && p === '/e2ee/status' ? answer : undefined) });
      await g.until(PROBLEM);
      await g.settle(100);
      assert.doesNotMatch(g.text(), SETUP); assert.doesNotMatch(g.text(), RESET); assert.doesNotMatch(g.text(), APP);
      broken = false;
      await g.press(/Try Again/);
      if (pending) await g.until(APP);
      else { await g.until(UNLOCK); await g.enter(PASSWORD); await g.until(APP); }
      assert.equal(g.server.registers, 0);
      assert.deepEqual(g.server.keys, keys);
      await g.close();
    }
  });
}

test('gate counterfactual: the old rule with the old server replaces the keys, with no screen', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const g = await open(t, { keys, pending: PASSWORD, oldRule: true, oldServer: true, fault: (p, n) => (p === '/e2ee/status' && n === 1 ? BAD['503 (session check unavailable)'] : undefined) });
  await g.until(SIGNUP); // as for a new account: no warning, and new keys
  assert.equal(g.server.keys.keyVersion, 2);
  assert.notEqual(g.server.keys.publicKey, keys.publicKey);
});

test('gate: an older client against the corrected server keeps the keys, and a reload unlocks', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  for (const pending of [PASSWORD, null]) {
    const fault = (p, n) => (p === '/e2ee/status' && n === 1 ? BAD['503 (session check unavailable)'] : undefined);
    const g = await open(t, { keys, pending, oldRule: true, fault });
    if (!pending) { await g.until(SETUP); await g.enter(PASSWORD); }
    const end = Date.now() + 15000;
    while (!g.server.registers) { assert.ok(Date.now() < end, 'the old rule never tried to register'); await g.settle(30); }
    await g.settle(200);
    assert.deepEqual(g.server.keys, keys);
    await g.close();
    const again = await open(t, { keys: g.server.keys, oldRule: true });
    await again.until(UNLOCK); await again.enter(PASSWORD); await again.until(APP);
    await again.close();
  }
});

test('gate: it keeps asking by itself, and never makes anything meanwhile', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const g = await open(t, { keys, fault: (p, n) => (p === '/e2ee/status' && n <= 2 ? 'network' : undefined) });
  await g.until(PROBLEM);
  await g.until(UNLOCK, 15000);
  assert.equal(g.server.registers, 0);
});

test('gate: opening with encryption locked opens the app and makes nothing', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const g = await open(t, { keys, fault: (p) => (p === '/e2ee/status' ? 'network' : undefined) });
  await g.until(PROBLEM); await g.press(/Open With Encryption Locked/); await g.until(APP);
  assert.equal(g.e2ee().isUnlocked, false);
  assert.equal(g.server.registers, 0);
});

test('gate: someone back after the access token expired is asked to unlock, after one refresh', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const g = await open(t, { keys, refresh: tokenFor('wash', 2), storage: { token: tokenFor('wash', 0) } });
  await g.until(UNLOCK);
  await g.enter(PASSWORD); await g.until(APP);
  assert.equal(g.server.refreshes, 1);
  assert.equal(g.server.registers, 0);
});

test('gate: what is known stands when a later check fails', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  let broken = false;
  const g = await open(t, { keys, fault: (p) => (broken && p === '/e2ee/status' ? 'network' : undefined) });
  await g.until(UNLOCK);
  broken = true;
  await g.window.__act(async () => { await g.e2ee().checkE2EEStatus(); });
  assert.match(g.text(), UNLOCK);
  await g.enter(PASSWORD); await g.until(APP);
  await g.window.__act(async () => { await g.e2ee().checkE2EEStatus(); });
  assert.match(g.text(), APP);
});

test('gate: the setup screen closes when the account turns out to have keys', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  // Told "none" once, then the truth: by a later check, or by trying.
  const none = { status: 200, body: { e2eeEnabled: false } };
  const a = await open(t, { keys, fault: (p, n) => (p === '/e2ee/status' && n === 1 ? none : undefined) });
  await a.until(SETUP);
  await a.window.__act(async () => { await a.e2ee().checkE2EEStatus(); });
  await a.until(UNLOCK);
  await a.close();
  const b = await open(t, { keys, fault: (p, n) => (p === '/e2ee/status' && n === 1 ? none : undefined) });
  await b.until(SETUP); await b.enter(PASSWORD); await b.until(UNLOCK);
  assert.deepEqual(b.server.keys, keys);
  // With the password still there from signing in, it goes on to unlock.
  const c = await open(t, { keys, pending: PASSWORD, fault: (p, n) => (p === '/e2ee/status' && n === 1 ? none : undefined) });
  await c.until(APP);
  assert.deepEqual(c.server.keys, keys);
  assert.equal(c.e2ee().isUnlocked, true);
});

test('gate: an answer about the person before is not used for the person now', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  let release; const held = new Promise(r => { release = r; });
  const g = await open(t, { keys });
  await g.until(UNLOCK);
  const real = g.window.fetch;
  g.window.fetch = async (url, o) => {
    if (String(url).endsWith('/e2ee/status') && o.headers.Authorization.includes(tokenFor('newcomer', 1))) { await held; return { ok: true, status: 200, clone() { return this; }, json: async () => ({ e2eeEnabled: false }) }; }
    return real(url, o);
  };
  await g.window.__act(async () => { g.window.__setPending(PASSWORD); g.window.__setToken(tokenFor('newcomer', 1)); await sleep(20); });
  await g.window.__act(async () => { g.window.__setToken(g.server.live); });
  // The newer answer is in before the older one arrives.
  while (g.server.seen['/e2ee/status'] < 2) await g.settle(20);
  await g.settle(300);
  release();
  await g.settle(1500); // long enough to have made keys with the password at hand
  assert.doesNotMatch(g.text(), SETUP);
  assert.equal(g.server.registers, 0);
  await g.enter(PASSWORD); await g.until(APP);
  assert.deepEqual(g.server.keys, keys);
});

test('request: an expired request is not repeated as somebody else', { timeout: 60000 }, async (t) => {
  const g = await open(t, { keys: await existing(), refresh: tokenFor('mal', 1), storage: { token: tokenFor('wash', 0) } });
  await g.until(PROBLEM);
  assert.equal(g.server.calls.filter(c => c === 'GET /e2ee/status').length >= 1, true);
  assert.equal(g.server.registers, 0);
});

test('gate: a new account is set up, once, with and without the password at hand', { timeout: 60000 }, async (t) => {
  const a = await open(t, { pending: PASSWORD });
  await a.until(SIGNUP);
  assert.equal(a.server.registers, 1);
  assert.equal(a.e2ee().isUnlocked, true);
  // v2.179.3: the recovery key is on screen and nothing has been made with it
  // yet. It is stored, with the fingerprint, only once the person says it is
  // saved (tested end to end in the real app; see the CHANGELOG).
  assert.match(a.window.document.querySelector('[data-recovery-key]')?.textContent || '', /^[A-Z0-9]{4}(-[A-Z0-9]{4}){5}$/);
  assert.ok(!a.server.calls.some(c => /\/e2ee\/recovery|POST \/e2ee\/identity/.test(c)), a.server.calls.join(', '));
  assert.doesNotMatch(a.text(), /CREATE MY FINGERPRINT|Your recovery key/);
  await a.close();
  for (const user of [{}, { isCrossPort: true }]) {
    const b = await open(t, { user });
    await b.until(SETUP);
    if (user.isCrossPort) {
      await b.window.__act(async () => {
        for (const e of b.window.document.querySelectorAll('input[type=password]')) { Object.getOwnPropertyDescriptor(b.window.HTMLInputElement.prototype, 'value').set.call(e, PASSWORD); e.dispatchEvent(new b.window.Event('input', { bubbles: true })); await sleep(5); }
      });
    }
    await b.enter(PASSWORD);
    // The account has keys from here on; the recovery key must stay on screen.
    await b.until(/Save Your Recovery Key/);
    await b.window.__act(async () => { await b.e2ee().checkE2EEStatus(); });
    assert.match(b.text(), /Save Your Recovery Key/);
    assert.equal(b.server.registers, 1);
    await b.close();
  }
});

test('gate: a check that lands while keys are being made does not take the recovery key off the screen', { timeout: 60000 }, async (t) => {
  const g = await open(t, {});
  await g.until(SETUP);
  let release; const held = new Promise(r => { release = r; });
  const real = g.window.fetch;
  g.window.fetch = async (url, o) => { if (String(url).endsWith('/recovery/setup')) await held; return real(url, o); };
  await g.enter(PASSWORD);
  const end = Date.now() + 15000;
  while (!g.server.keys) { assert.ok(Date.now() < end); await g.settle(30); }
  await g.window.__act(async () => { await g.e2ee().checkE2EEStatus(); }); // "there are keys": the ones just made
  release();
  await g.until(/Save Your Recovery Key/);
  assert.equal(g.server.registers, 1);
});

test('gate: a new account whose registration was kept but not answered is unlocked, not made again', { timeout: 60000 }, async (t) => {
  const g = await open(t, { pending: PASSWORD, fault: (p, n) => (p === '/e2ee/keys/register' && n === 1 ? 'store-then-lose' : undefined) });
  await g.until(SETUP);
  const kept = { ...g.server.keys };
  await g.enter(PASSWORD); await g.until(UNLOCK);
  await g.enter(PASSWORD);
  // The registration was sign-up's, so its recovery key is still owed
  // (2026-12, an interrupted registration): asked for before the app opens.
  await g.until(SIGNUP);
  assert.deepEqual(g.server.keys, kept);
  assert.equal(g.server.registers, 2, 'the second registration was refused, not made');
  await g.press(/I'VE SAVED IT/);
  await g.until(/YOUR FINGERPRINT/, 30000);
  await g.press(/^CONTINUE$/);
  await g.until(APP);
  assert.deepEqual(g.server.keys, kept);
});

test('gate: keys that could not be fetched are not a wrong password', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  for (const answer of [{ status: 503, body: {} }, 'network', { status: 200, text: true }, { status: 200, body: {} }]) {
    const g = await open(t, { keys, pending: PASSWORD, fault: (p, n) => (p === '/e2ee/keys/me' && n === 1 ? answer : undefined) });
    await g.until(UNLOCK);
    assert.doesNotMatch(g.text(), RESET);
    assert.match(g.text(), /couldn't be fetched just now/);
    await g.enter(PASSWORD); await g.until(APP);
    await g.close();
  }
  const wrong = await open(t, { keys, pending: 'Not-the-password1' });
  await wrong.until(RESET);
  assert.deepEqual(wrong.server.keys, keys, 'and only offered');
});

test('gate: a remembered key survives a 404 that is not the server\'s, and not one that is', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const first = await open(t, { keys });
  await first.until(UNLOCK); await first.enter(PASSWORD); await first.until(APP); await first.settle(100);
  const local = Object.fromEntries(Object.keys(first.window.localStorage).filter(k => k.startsWith('farhold_e2ee')).map(k => [k, first.window.localStorage.getItem(k)]));
  assert.ok(Object.keys(local).length >= 4, 'precondition: remembered');
  await first.close();
  const kept = await open(t, { keys, storage: { local }, fault: (p, n) => (p === '/e2ee/keys/me' && n === 1 ? { status: 404, body: { error: 'nginx' } } : undefined) });
  await kept.until(APP);
  assert.ok(kept.window.localStorage.getItem('farhold_e2ee_persistent_key'));
  await kept.close();
  const gone = await open(t, { keys: null, storage: { local } });
  await gone.until(SETUP);
  assert.equal(gone.window.localStorage.getItem('farhold_e2ee_persistent_key'), null);
});

// ============ 4. Sign-up: the recovery key and the fingerprint (v2.179.3) ============
//
// Codex's review of b69adf0 found two ways to finish without proof: a failed
// identity read closed the key screen before anything was saved, and a save
// whose read-back failed showed "…" with CONTINUE. The screen now moves on only
// on what a read-back shows the server holds. Each fault below is injected
// into the real component with real crypto.

const FP = (w) => w.document.querySelector('[data-signup-fingerprint] [aria-label]')?.getAttribute('aria-label')?.replace(/^Fingerprint /, '') || null;
const shownKey = (w) => w.document.querySelector('[data-recovery-key]')?.textContent || null;
const NOT_SAVED = /It wasn't saved/, UNCONFIRMED = /Couldn't confirm it was saved/, ELSEWHERE = /already set up in another window/;

/** What the server holds is ours: the key shown opens both wraps, and the fingerprint shown is the stored one's. */
async function assertStoredIsShown(g, key) {
  const c = await import('../client/crypto.js');
  assert.ok(g.server.identity && g.server.recovery, 'identity and recovery stored');
  await c.unwrapIdentity(g.server.identity.wrappedIdentity, g.server.identity.identitySalt, key);
  await c.recoverPrivateKey(key, g.server.recovery.encryptedPrivateKey, g.server.recovery.recoverySalt);
  assert.equal(FP(g.window), await c.identityFingerprint(g.server.identity.identityKey), 'the fingerprint shown is derived from the stored identity');
  assert.equal(g.server.identityWrites, 1, 'made once');
}

/** A failed save offers only TRY AGAIN, never a way into the app (no CONTINUE, no LATER: Codex review of e1639e3), and stays put. */
async function assertStaysInSetup(g, key) {
  const buttons = () => [...g.window.document.querySelectorAll('button')].map(b => b.textContent.trim());
  for (let i = 0; i < 10; i++) await g.settle(100);
  assert.deepEqual(buttons().filter(b => !/^(COPY|DOWNLOAD|I'VE SAVED IT|TRY AGAIN)$/.test(b)), [], 'no exit from a failed save');
  assert.ok(buttons().includes('TRY AGAIN'));
  assert.match(g.text(), SIGNUP); assert.doesNotMatch(g.text(), APP);
  assert.doesNotMatch(g.text(), /YOUR FINGERPRINT|CONTINUE|LATER|…/);
  assert.equal(shownKey(g.window), key, 'the same key stays on screen');
}

test('sign-up: a failed identity read before the tap keeps the key on screen and saves nothing (Codex blocker 1)', { timeout: 60000 }, async (t) => {
  const g = await open(t, { pending: PASSWORD, fault: (p, n, m) => (p === '/e2ee/identity' && m === 'GET' ? BAD['500'] : undefined) });
  await g.until(SIGNUP);
  for (let i = 0; i < 20; i++) await g.settle(100); // reads fail meanwhile
  assert.ok((g.server.seen['/e2ee/identity'] || 0) >= 1, 'the identity read was attempted and failed');
  assert.match(g.text(), SIGNUP); assert.doesNotMatch(g.text(), APP);
  assert.ok(shownKey(g.window));
  assert.ok(!g.server.identity && !g.server.recovery);
});

test('sign-up: saved, the answer lost, reads failing for a while: the stored fingerprint is shown (Codex blocker 2)', { timeout: 60000 }, async (t) => {
  let failReads = 0;
  const g = await open(t, { pending: PASSWORD, fault: (p, n, m) => {
    if (p === '/e2ee/identity' && m === 'POST') { failReads = 2; return 'store-then-lose'; }
    if (p === '/e2ee/identity' && m === 'GET' && failReads > 0) { failReads--; return BAD['500']; }
  } });
  await g.until(SIGNUP); const key = shownKey(g.window);
  await g.press(/I'VE SAVED IT/);
  await g.until(/YOUR FINGERPRINT/, 30000);
  assert.doesNotMatch(g.text(), /…/);
  await assertStoredIsShown(g, key);
  await g.press(/^CONTINUE$/); await g.until(APP);
});

test('sign-up: saved but no read succeeds: says it couldn\'t confirm, offers no way out; trying again shows the stored fingerprint, made once', { timeout: 60000 }, async (t) => {
  let reads = 'ok';
  const g = await open(t, { pending: PASSWORD, fault: (p, n, m) => {
    if (p === '/e2ee/identity' && m === 'POST' && !g?.server.identity) { reads = 'fail'; return 'store-then-lose'; }
    if (p === '/e2ee/identity' && m === 'GET' && reads === 'fail') return BAD['500'];
  } });
  await g.until(SIGNUP); const key = shownKey(g.window);
  await g.press(/I'VE SAVED IT/);
  await g.until(UNCONFIRMED, 30000);
  assert.ok(g.server.identity, 'the server did commit');
  await assertStaysInSetup(g, key);
  reads = 'ok';
  await g.press(/^TRY AGAIN$/);
  await g.until(/YOUR FINGERPRINT/, 30000);
  await assertStoredIsShown(g, key);
});

test('sign-up: a save that did not commit says so, offers no way out, and trying again saves it', { timeout: 60000 }, async (t) => {
  let posts = 0; // GETs and POSTs share the per-path count, so count the saves here
  const g = await open(t, { pending: PASSWORD, fault: (p, n, m) => (p === '/e2ee/identity' && m === 'POST' && ++posts === 1 ? BAD['500'] : undefined) });
  await g.until(SIGNUP); const key = shownKey(g.window);
  await g.press(/I'VE SAVED IT/);
  await g.until(NOT_SAVED, 30000);
  assert.ok(!g.server.identity && !g.server.recovery);
  await assertStaysInSetup(g, key);
  await g.press(/^TRY AGAIN$/);
  await g.until(/YOUR FINGERPRINT/, 30000);
  await assertStoredIsShown(g, key);
});

test('sign-up: a fingerprint made meanwhile elsewhere with another key: told this key was not used, shown the stored fingerprint', { timeout: 60000 }, async (t) => {
  const c = await import('../client/crypto.js');
  const g = await open(t, { pending: PASSWORD });
  await g.until(SIGNUP); const key = shownKey(g.window);
  // Another session of the same account wins the race with its own key.
  const other = c.generateRecoveryKey(); const id = await c.generateSigningKeypair(); const identityKey = await c.exportPublicKey(id.publicKey);
  const signing = await c.generateSigningKeypair(); const signingKey = await c.exportPublicKey(signing.publicKey); const issuedAt = new Date().toISOString();
  g.server.identity = { identityKey, ...(await c.wrapIdentity(id.privateKey, other)), createdAt: issuedAt };
  g.server.statement = { seq: 1, issuedAt, encryptionKey: g.server.keys.publicKey, signingKey, signature: await c.signKeyStatement(id.privateKey, { userId: 'wash', seq: 1, encryptionKey: g.server.keys.publicKey, signingKey, issuedAt }) };
  await g.press(/I'VE SAVED IT/);
  await g.until(ELSEWHERE, 30000);
  assert.equal(FP(g.window), await c.identityFingerprint(identityKey));
  assert.ok(!g.server.identityWrites, 'nothing of this screen was stored');
  await assert.rejects(c.unwrapIdentity(g.server.identity.wrappedIdentity, g.server.identity.identitySalt, key));
});

// ---- Inspection of v2.180.0 (2026-12): concurrent sessions, reload during an
// identity outage, a held request after the save. Each reproduces a confirmed
// finding; the counterfactuals below put the v2.180.0 files back.

test('sign-up: a fingerprint made elsewhere before the tap is said, not closed over, after the key was copied', { timeout: 60000 }, async (t) => {
  const c = await import('../client/crypto.js');
  let finishRead; const held = new Promise(r => { finishRead = r; });
  const g = await open(t, { pending: PASSWORD, fault: (p, n, m) => (p === '/e2ee/identity' && m === 'GET' ? held : undefined) });
  await g.until(SIGNUP);
  const key = shownKey(g.window);
  let clipboard;
  Object.defineProperty(g.window.navigator, 'clipboard', { value: { writeText: async (v) => { clipboard = v; } } });
  await g.press(/^COPY$/);
  assert.equal(clipboard, key);
  // Another session of the account makes the fingerprint with its own key.
  const other = c.generateRecoveryKey(); const id = await c.generateSigningKeypair(); const identityKey = await c.exportPublicKey(id.publicKey);
  const signing = await c.generateSigningKeypair(); const signingKey = await c.exportPublicKey(signing.publicKey); const issuedAt = new Date().toISOString();
  g.server.identity = { identityKey, ...(await c.wrapIdentity(id.privateKey, other)), createdAt: issuedAt };
  g.server.statement = { seq: 1, issuedAt, encryptionKey: g.server.keys.publicKey, signingKey, signature: await c.signKeyStatement(id.privateKey, { userId: 'wash', seq: 1, encryptionKey: g.server.keys.publicKey, signingKey, issuedAt }) };
  g.server.enrollmentPending = false;
  finishRead();
  await g.until(ELSEWHERE, 30000);
  assert.match(g.text(), /key shown here was not used/);
  assert.equal(FP(g.window), await c.identityFingerprint(identityKey));
  assert.doesNotMatch(g.text(), APP, 'closed over as if the copied key were in use');
  assert.ok(!g.server.identityWrites);
  await assert.rejects(c.unwrapIdentity(g.server.identity.wrappedIdentity, g.server.identity.identitySalt, clipboard));
  await g.press(/^CONTINUE$/);
  await g.until(APP);
});

test('sign-up owed is kept by the server: a reload during an identity outage shows a recovery key, not the app', { timeout: 60000 }, async (t) => {
  const fault = (p, n, m) => (p === '/e2ee/identity' && m === 'GET' ? BAD['500'] : undefined);
  const fresh = await open(t, { pending: PASSWORD, fault });
  await fresh.until(SIGNUP);
  assert.equal(fresh.server.enrollmentPending, true, 'registered as owed, with the keys');
  const keys = fresh.server.keys; const firstKey = shownKey(fresh.window);
  await fresh.close();
  // Reload: the password signs in again, the identity read is still failing.
  const reloaded = await open(t, { keys, pending: PASSWORD, fault, enrollmentPending: true });
  await reloaded.until(SIGNUP);
  for (let i = 0; i < 10; i++) await reloaded.settle(100);
  assert.doesNotMatch(reloaded.text(), APP);
  assert.ok(shownKey(reloaded.window) && shownKey(reloaded.window) !== firstKey, 'a new key, never the unsaved one');
  assert.ok(!reloaded.server.identity && !reloaded.server.recovery);
  // Back up: saving it finishes, and the server no longer owes it.
  reloaded.server.fault = () => undefined;
  const secondKey = shownKey(reloaded.window);
  await reloaded.press(/I'VE SAVED IT/);
  await reloaded.until(/YOUR FINGERPRINT/, 30000);
  await assertStoredIsShown(reloaded, secondKey);
  assert.equal(reloaded.server.enrollmentPending, false);
  await reloaded.press(/^CONTINUE$/);
  await reloaded.until(APP);
});

test('an account from before (keys, no fingerprint, nothing owed) still opens during an identity outage', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const g = await open(t, { keys, pending: PASSWORD, fault: (p, n, m) => (p === '/e2ee/identity' && m === 'GET' ? BAD['500'] : undefined) });
  await g.until(APP);
  assert.doesNotMatch(g.text(), SIGNUP);
});

test('when whether it is owed cannot be read, the app does not open; it opens once it can', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  let down = true;
  const g = await open(t, { keys, pending: PASSWORD, enrollmentPending: true, timeoutMs: 200,
    fault: (p, n, m) => (down && p === '/e2ee/keys/me' && n > 1 ? new Promise(() => {}) : undefined) });
  await g.until(/Couldn't Check Your Recovery Key/, 30000);
  assert.doesNotMatch(g.text(), APP);
  down = false;
  await g.press(/Try Again/);
  await g.until(SIGNUP, 30000);
});

// Codex C2: only a Boolean from this server is an answer. A flag that is
// present but malformed keeps enrollment unconfirmed; it opens once a real
// answer comes. An older server's answer, without the field, owes nothing.
test('a malformed enrollment flag never opens the app; a real answer then does', { timeout: 60000 }, async (t) => {
  for (const bad of ['unknown', 'false', 0, 1, null, {}, []]) {
    const keys = await existing();
    let broken = true;
    const g = await open(t, { keys, pending: PASSWORD, enrollmentPending: true, timeoutMs: 200,
      fault: (p, n) => (broken && p === '/e2ee/keys/me' && n > 1 ? { status: 200, body: { ...keys, enrollmentPending: bad } } : undefined) });
    await g.until(/Couldn't Check Your Recovery Key/, 30000);
    assert.doesNotMatch(g.text(), APP, `opened on enrollmentPending ${JSON.stringify(bad)}`);
    broken = false;
    await g.press(/Try Again/);
    await g.until(SIGNUP, 30000);
    await g.close();
  }
});

test('an older server, which sends no enrollment flag, owes nothing', { timeout: 60000 }, async (t) => {
  const keys = await existing();
  const g = await open(t, { keys, pending: PASSWORD, enrollmentPending: true, timeoutMs: 200,
    fault: (p, n) => (p === '/e2ee/keys/me' && n > 1 ? { status: 200, body: { ...keys } } : undefined) });
  await g.until(APP, 30000);
});

test('sign-up: a read held after the save ends in "couldn\'t confirm"; TRY AGAIN reads first and writes nothing twice', { timeout: 60000 }, async (t) => {
  let committed = false; let holding = true; let heldReads = 0;
  const g = await open(t, { pending: PASSWORD, timeoutMs: 1500, fault: (p, n, m) => {
    if (p === '/e2ee/identity' && m === 'POST') committed = true;
    if (holding && committed && p === '/e2ee/identity' && m === 'GET') { heldReads++; return new Promise(() => {}); }
  } });
  await g.until(SIGNUP); const key = shownKey(g.window);
  await g.press(/I'VE SAVED IT/);
  await g.until(UNCONFIRMED, 30000);
  assert.ok(heldReads > 1, 'each held read was given up and asked again');
  assert.ok(g.server.identity, 'the save itself was stored');
  await assertStaysInSetup(g, key);
  holding = false;
  await g.press(/^TRY AGAIN$/);
  await g.until(/YOUR FINGERPRINT/, 30000);
  await assertStoredIsShown(g, key);
  assert.equal(g.server.identityWrites, 1, 'trying again wrote again');
});

test('sign-up: a save whose answer never comes is read back, not taken as failed', { timeout: 60000 }, async (t) => {
  const g = await open(t, { pending: PASSWORD, timeoutMs: 1500 });
  // The real server stores, then its answer is held for good.
  const realFetch = g.window.fetch;
  g.window.fetch = async (url, opts = {}) => {
    const r = await realFetch(url, opts);
    if (String(url).endsWith('/e2ee/identity') && opts.method === 'POST') return new Promise(() => {});
    return r;
  };
  await g.until(SIGNUP); const key = shownKey(g.window);
  await g.press(/I'VE SAVED IT/);
  await g.until(/YOUR FINGERPRINT/, 30000);
  await assertStoredIsShown(g, key);
  assert.equal(g.server.identityWrites, 1);
});

test('starting over with a fingerprint from before: nothing owed, and the screen says this key was not used', { timeout: 60000 }, async (t) => {
  const c = await import('../client/crypto.js');
  const old = await existing();
  // The identity from before the reset, naming the keys from before; no keys now.
  const id = await c.generateSigningKeypair(); const identityKey = await c.exportPublicKey(id.publicKey);
  const signing = await c.generateSigningKeypair(); const signingKey = await c.exportPublicKey(signing.publicKey); const issuedAt = new Date().toISOString();
  const g = await open(t, { pending: PASSWORD, seed: {
    identity: { identityKey, ...(await c.wrapIdentity(id.privateKey, c.generateRecoveryKey())), createdAt: issuedAt },
    statement: { seq: 1, issuedAt, encryptionKey: old.publicKey, signingKey, signature: await c.signKeyStatement(id.privateKey, { userId: 'wash', seq: 1, encryptionKey: old.publicKey, signingKey, issuedAt }) },
  } });
  await g.until(/You already have a fingerprint, from before/, 30000);
  assert.equal(g.server.enrollmentPending, false, 'an account with an identity owes no sign-up recovery key');
  assert.equal(FP(g.window), await c.identityFingerprint(identityKey));
  assert.ok(!g.server.identityWrites);
  await g.press(/^CONTINUE$/);
  await g.until(APP);
});

test('sign-up: COPY puts the key on the clipboard, DOWNLOAD saves it in a file made in the browser; neither sends it', { timeout: 60000 }, async (t) => {
  const g = await open(t, { pending: PASSWORD });
  await g.until(SIGNUP); const key = shownKey(g.window); const w = g.window;
  let clip = null, blob = null, name = null;
  Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (s) => { clip = s; } }, configurable: true });
  w.URL.createObjectURL = (b) => { blob = b; return 'blob:test'; }; w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () { name = this.download; };
  const calls = g.server.calls.length;
  await g.press(/^COPY$/); await g.settle(50);
  await g.press(/^DOWNLOAD$/); await g.settle(50);
  assert.equal(clip, key);
  assert.equal(name, 'cortex-recovery-key.txt');
  assert.ok((await new Promise(r => { const fr = new w.FileReader(); fr.onload = () => r(fr.result); fr.readAsText(blob); })).includes(key));
  assert.ok(!g.server.calls.slice(calls).some(c => /POST/.test(c)), 'no request sent by copying or downloading');
});

test('existing account with a saved recovery key and no fingerprint: I HAVE MY RECOVERY KEY keeps that key; MAKE A RECOVERY KEY replaces it', { timeout: 90000 }, async (t) => {
  const c = await import('../client/crypto.js');
  for (const choice of ['have', 'make']) {
    const keys = await existing();
    const priv = await c.unlockPrivateKey(PASSWORD, keys.encryptedPrivateKey, keys.keyDerivationSalt);
    const old = await c.createRecoveryBackup(priv);
    const g = await open(t, { keys, pending: PASSWORD });
    g.server.recovery = { encryptedPrivateKey: old.encryptedPrivateKey, recoverySalt: old.recoverySalt };
    await g.until(/You don't have a fingerprint yet/, 30000);
    assert.match(g.text(), /MAKE A RECOVERY KEY/); assert.ok(!g.window.document.querySelector('input[placeholder^=XXXX]'), 'no key field until asked for');
    if (choice === 'have') {
      await g.press(/^I HAVE MY RECOVERY KEY$/);
      await g.window.__act(async () => { const e = g.window.document.querySelector('input[placeholder^=XXXX]'); Object.getOwnPropertyDescriptor(g.window.HTMLInputElement.prototype, 'value').set.call(e, old.recoveryKey); e.dispatchEvent(new g.window.Event('input', { bubbles: true })); });
      await g.press(/CREATE MY FINGERPRINT/);
      await g.until(/fingerprint is set up/, 30000);
      assert.equal(g.server.recovery.encryptedPrivateKey, old.encryptedPrivateKey, 'the saved recovery wrap is kept');
      await c.unwrapIdentity(g.server.identity.wrappedIdentity, g.server.identity.identitySalt, old.recoveryKey);
    } else {
      await g.press(/^MAKE A RECOVERY KEY$/);
      await g.until(/It replaces your old one/);
      const key = shownKey(g.window); assert.notEqual(key, old.recoveryKey);
      await g.press(/I'VE SAVED IT/);
      await g.until(/fingerprint is set up/, 30000);
      await c.recoverPrivateKey(key, g.server.recovery.encryptedPrivateKey, g.server.recovery.recoverySalt);
      await assert.rejects(c.recoverPrivateKey(old.recoveryKey, g.server.recovery.encryptedPrivateKey, g.server.recovery.recoverySalt), undefined, 'the old key no longer opens it');
      await c.unwrapIdentity(g.server.identity.wrappedIdentity, g.server.identity.identitySalt, key);
    }
    await g.close();
  }
});
