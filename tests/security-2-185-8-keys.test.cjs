'use strict';

// v2.185.8: finding NEON-009 of the independent audit of 2026-12-24. What a
// device already knows of a person decides, not what the server leaves out.
//
// The real provider and encryption (bundled, under jsdom) against a real
// disposable server; one answer of the server's is replaced to stand for one
// that isn't honest. The harness is e2ee-account-recovery's.
//   - a wave key is accepted only from the key on record for who wrapped it;
//   - one that traces to nobody opens what was sealed with it, and seals nothing;
//   - a signed ping whose author's keys are left out is marked;
//   - a GM key always needs a signature.
// Counterfactuals put the old rule back and show it accepts them.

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
    const f = await g.fault(bare, seen[bare], opts);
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
// The rules on their own

test('who wrapped a key is judged by what is on record first', async () => {
  const { wrapperIsTheirs: is, unprovenAuthorStatus: status } = await import('../client/src/utils/keyRecords.js');
  const records = { people: { zoe: { key: 'K2', previousKey: 'K1', identity: 'I1' }, moved: { key: 'K2', identity: 'I2', previousIdentity: 'I1' }, old: { key: 'K1' }, off: { key: 'K3', identity: 'I1', unsigned: true } } };
  const st = (identityKey, encryptionKey) => [{ identityKey, encryptionKey }];
  const ask = (personId, wrapperKey, statements = [], signed = false) => is({ records, personId, wrapperKey, statements, signed });
  // Known to have an identity.
  assert.equal(ask('zoe', 'K9', st('I1', 'K9')), true, 'signed by the identity on record');
  assert.equal(ask('zoe', 'K9', st('I9', 'K9')), false, 'signed by another');
  assert.equal(ask('moved', 'K9', st('I1', 'K9')), true, 'or by the one before it');
  assert.equal(ask('zoe', 'K9'), false, 'no statements, and not a key on record');
  assert.equal(ask('zoe', 'K2'), true, 'no statements, but a key on record');
  assert.equal(ask('zoe', 'K1'), true);
  assert.equal(ask('zoe', undefined), false);
  assert.equal(ask('off', 'K3'), false, 'a key noted as unsigned is no proof');
  // Not known to have one.
  assert.equal(ask('old', 'K9'), true, 'someone from before identities');
  assert.equal(ask('nobody', 'K9'), true);
  assert.equal(ask('nobody', 'K9', st('I9', 'K9')), true);
  assert.equal(ask('nobody', 'K9', st('I9', 'K8')), false, 'their statements name another key');
  // A signature required.
  assert.equal(ask('nobody', 'K9', [], true), false);
  assert.equal(ask('old', 'K1', [], true), false);
  assert.equal(ask('nobody', 'K9', st('I9', 'K9'), true), true);
  assert.equal(ask('zoe', 'K2', [], true), true, 'one on record was checked when it was noted');
  assert.equal(is({ records: null, personId: 'zoe', wrapperKey: 'K' }), true);
  assert.deepEqual(['zoe', 'old', 'nobody'].map(p => status(records, p)), ['unverifiable', 'unchecked', 'unchecked']);
});

// ---------------------------------------------------------------------------
// In the app

/** Someone with keys and, unless `identity` is false, a fingerprint. */
async function person(t, s, handle, { identity = true } = {}) {
  const c = await import('../client/crypto.js');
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

/** A wave of zoe's with wash in it, encrypted, with a ping of hers. wash's device has seen her keys if `met`. */
async function conversation(t, s, { met = true, identity = true } = {}) {
  const [zoe, wash] = await Promise.all([person(t, s, 'zoe', { identity }), person(t, s, 'wash')]);
  const z = await browser(t, s, 'zoe', PASSWORD); await z.until(APP);
  const { value: made, error } = await asked(z, e => e.createWaveWithEncryption([wash.id])); assert.ok(made, error);
  const w = await s.api('POST', '/waves', zoe.token, { title: 'Two of us', privacy: 'private', participants: [wash.id], encrypted: true, keyDistribution: made.keyDistribution, waveId: made.waveId, waveIdReservation: made.waveIdReservation });
  assert.ok(w.status < 300, JSON.stringify(w.body));
  const waveId = w.body.id;
  for (const i of (await s.api('GET', '/wave-invitations', wash.token)).body.invitations) await s.api('POST', `/wave-invitations/${i.id}/accept`, wash.token, {});
  const sealed = (await asked(z, e => e.encryptPing('hello wash', waveId))).value;
  await z.close();
  const first = await browser(t, s, 'wash', PASSWORD); await first.until(APP);
  if (met) assert.equal((await asked(first, e => e.lookUpKey(zoe.id))).value, zoe.publicKey);
  await first.act(() => sleep(200)); // the record is saved
  await first.close();
  const ping = { id: 'ping-1', seal: { format: sealed.format, authorId: zoe.id, pingId: 'ping-1' } };
  return { zoe, wash, waveId, sealed, ping, noStatements: (p) => (p === `/e2ee/keys/user/${zoe.id}/statements` ? { status: 200, body: { statements: [] } } : undefined) };
}
const readsPing = (b, v) => asked(b, e => e.decryptPing(v.sealed.ciphertext, v.sealed.nonce, v.waveId, v.sealed.keyVersion || 1, v.ping.seal));
const open = async (t, s, fault, patch = null) => { const b = await browser(t, s, 'wash', PASSWORD, { fault, patch }); await b.until(APP); return b; };

/** A wave key for wash made by a keypair that is nobody's, said to be from zoe. */
async function notHers(v, { format = 2, senderUserId = v.zoe.id, context = null } = {}) {
  const other = await v.wash.c.generateUserKeypair();
  const waveKey = await v.wash.c.generateWaveKey();
  const opts = format === 2 ? { format: 2, context: context || v.wash.c.waveKeyContext(v.waveId, 1, v.wash.c.personAddress(v.wash.id, v.node)) } : {};
  const w = await v.wash.c.encryptWaveKey(waveKey, v.wash.keyPair.publicKey, other.privateKey, opts);
  const publicKey = await v.wash.c.exportPublicKey(other.publicKey);
  return { waveKey, publicKey, wrapped: w, row: { encryptedWaveKey: `${w.encryptedKey}:${w.nonce}`, senderPublicKey: publicKey, keyVersion: 1, format, currentKeyVersion: 1, originWaveId: v.waveId, senderUserId, senderNode: null } };
}
const servesInstead = (v, row, more = () => undefined) => (p) => {
  if (p === `/waves/${v.waveId}/key`) return { status: 200, body: { encrypted: true, ...row } };
  if (p === `/waves/${v.waveId}/keys/all`) return { status: 200, body: { keys: [row], currentKeyVersion: 1, originWaveId: v.waveId } };
  return more(p);
};
const sealNode = async (s, v) => { v.node = (await s.api('GET', '/e2ee/status', v.wash.token)).body.nodeName; return v; };
const OLD_RULE = { name: 'accepts-when-left-out', file: /keyRecords\.js$/, apply: (src) => swap(src, "  const e = records?.people?.[personId];\n  const known = e?.identity ?", "  const e = records?.people?.[personId];\n  if (statements.length === 0) return true;\n  const known = e?.identity ?", 'old rule') };

test('a wave key not from the key on record is refused, though the server leaves out the statements', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v);
  const b = await open(t, s, servesInstead(v, key.row, v.noStatements));
  assert.match((await asked(b, e => e.getWaveKey(v.waveId))).error, /never signed/);
  assert.ok((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).error, 'so nothing is sealed with it');
  await b.close();
  // Hers is accepted from the same server: known already, it needs no statement.
  const honest = await open(t, s, v.noStatements);
  assert.ok((await asked(honest, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
  await honest.close();
  // And when the record itself can't be read, nothing is guessed.
  const blind = await open(t, s, servesInstead(v, key.row, (p) => (p === '/e2ee/key-records' ? { status: 503 } : v.noStatements(p))));
  assert.match((await asked(blind, e => e.getWaveKey(v.waveId))).error, /can't be checked just now/);
});
test('counterfactual: with the old rule that key is taken, and used', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v);
  const b = await open(t, s, servesInstead(v, key.row, v.noStatements), OLD_RULE);
  assert.ok((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
});

test('an old-format key that traces to nobody opens what it sealed, and seals nothing', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  for (const senderUserId of [null, v.zoe.id]) {
    const key = await notHers(v, { format: 1, senderUserId });
    const old = await v.wash.c.encryptPing('from long ago', key.waveKey);
    const b = await open(t, s, servesInstead(v, key.row, v.noStatements));
    assert.equal((await asked(b, e => e.decryptPing(old.ciphertext, old.nonce, v.waveId, 1, { format: 1, authorId: v.zoe.id }))).value, 'from long ago');
    assert.equal((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).code, 'KEY_UNPROVEN');
    assert.equal((await asked(b, e => e.encryptSheet('{}', v.waveId, 'sheet-1'))).code, 'KEY_UNPROVEN');
    await b.close();
  }
  // One zoe did wrap in the old format, by her key on record, seals as before.
  const waveKey = await v.wash.c.generateWaveKey();
  const w = await v.wash.c.encryptWaveKey(waveKey, v.wash.keyPair.publicKey, v.zoe.keyPair.privateKey);
  const row = { encryptedWaveKey: `${w.encryptedKey}:${w.nonce}`, senderPublicKey: v.zoe.publicKey, keyVersion: 1, format: 1, currentKeyVersion: 1, originWaveId: v.waveId, senderUserId: v.zoe.id, senderNode: null };
  const b = await open(t, s, servesInstead(v, row));
  assert.ok((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
});

/** Seals in each way with such a key, whose cache is cleared (a renewal) while it is being fetched. */
const whileFetching = async (t, patch = null) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v, { format: 1, senderUserId: null });
  const serve = servesInstead(v, key.row, v.noStatements);
  let b = null;
  b = await open(t, s, (p) => { if (b && p === `/waves/${v.waveId}/key`) b.e2ee().invalidateWaveKey(v.waveId); return serve(p); }, patch);
  const audio = await asked(b, e => e.encryptAudioChunk(new Uint8Array([1, 2, 3]).buffer, v.waveId));
  const older = await asked(b, e => e.encryptLegacyWaveBatch(v.waveId));
  const given = await asked(b, e => e.distributeKeyToParticipant(v.waveId, v.zoe.id));
  return { audio, older, given };
};
test('nor when the key kept is cleared while it is being fetched', T, async (t) => {
  const got = await whileFetching(t);
  assert.deepEqual([got.audio.code, got.older.code, got.given.code], ['KEY_UNPROVEN', 'KEY_UNPROVEN', 'KEY_UNPROVEN']);
});
test('counterfactual: asked only of the key that is kept, it is used', T, async (t) => {
  const got = await whileFetching(t, { name: 'asks-the-cache', file: /e2ee-context\.jsx$/, apply: (src) => swap(swap(src,
    'if (unprovenKeysRef.current.has(waveKey)) {', 'if (entry && unprovenKeysRef.current.has(entry.waveKey)) {', 'unproven'),
  '    if (entry?.waveKey !== waveKey) throw keyPending();\n    if (entry.current', '    if (entry?.current', 'dropped') });
  assert.ok(got.audio.value?.ciphertext, got.audio.error);
});

test('replacing your keys keeps it readable, and still traces it to nobody', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v, { format: 1, senderUserId: null });
  s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_public_key = ?, format = 1, sender_user_id = NULL WHERE user_id = ?', key.row.encryptedWaveKey, key.publicKey, v.wash.id);
  assert.equal((await s.api('GET', `/waves/${v.waveId}/key`, v.wash.token)).body.senderUserId, null);
  assert.deepEqual((await s.api('GET', '/e2ee/rekey-needed', v.zoe.token)).body.waves, [{ id: v.waveId }], 'its owner is asked to renew it');
  const b = await open(t, s);
  const done = await asked(b, e => e.replaceKeys({ password: PASSWORD, recoveryKey: v.wash.recoveryKey }));
  assert.equal(done.value?.dropped, 0, done.error);
  const old = await v.wash.c.encryptPing('from long ago', key.waveKey);
  assert.equal((await asked(b, e => e.decryptPing(old.ciphertext, old.nonce, v.waveId, 1, { format: 1, authorId: v.zoe.id }))).value, 'from long ago');
  assert.equal((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).code, 'KEY_UNPROVEN');
  await b.close();
  // Her device renews it, and then it seals again.
  const z = await browser(t, s, 'zoe', PASSWORD); await z.until(APP);
  await asked(z, e => e.runPendingRotations());
  assert.deepEqual((await s.api('GET', '/e2ee/rekey-needed', v.zoe.token)).body.waves, []);
  const again = await open(t, s);
  assert.ok((await asked(again, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
});

test('an old-format key from the server\'s own rows is traced to whoever wrapped it', T, async (t) => {
  const s = await startServer(t); const v = await conversation(t, s);
  s.sql('UPDATE wave_encryption_keys SET format = 1, sender_user_id = NULL WHERE user_id = ?', v.wash.id);
  assert.equal((await s.api('GET', `/waves/${v.waveId}/key`, v.wash.token)).body.senderUserId, v.zoe.id);
  assert.equal((await s.api('GET', `/waves/${v.waveId}/keys/all`, v.wash.token)).body.keys[0].senderUserId, v.zoe.id);
  assert.deepEqual((await s.api('GET', '/e2ee/rekey-needed', v.zoe.token)).body.waves, []);
});

test('a signed ping says so when its author\'s keys are left out, for someone known here', T, async (t) => {
  const s = await startServer(t); const v = await conversation(t, s);
  assert.equal(v.sealed.format, 2, 'precondition: a signed ping');
  const usual = await open(t, s);
  assert.equal((await readsPing(usual, v)).value, 'hello wash');
  assert.equal(usual.e2ee().pingMark(v.ping), null);
  await usual.close();
  const b = await open(t, s, v.noStatements);
  assert.equal((await readsPing(b, v)).value, 'hello wash', 'still readable');
  assert.deepEqual({ ...b.e2ee().pingMark(v.ping) }, { mark: 'warn', reason: 'unverifiable' });
  const KEYS_TEXT = fs.readFileSync(path.join(root, 'client/messages.js'), 'utf8');
  assert.match(KEYS_TEXT, /unverifiable: \(name\)/, 'with words of its own');
});
test('and not for someone this device knows nothing of', T, async (t) => {
  const s = await startServer(t); const v = await conversation(t, s, { met: false });
  const b = await open(t, s, v.noStatements);
  assert.equal((await readsPing(b, v)).value, 'hello wash');
  assert.equal(b.e2ee().pingMark(v.ping), null);
});

const gmKeys = async (v, key, by) => ({ version: 1, gms: [v.zoe.id, v.wash.id], missing: [], needsRotation: false,
  mine: [{ version: 1, encryptedKey: key.encryptedKey, nonce: key.nonce, wrappedBy: v.zoe.id, wrapperPublicKey: by }] });
const gmContext = (v) => v.wash.c.gmKeyContext(v.waveId, 1, v.wash.c.personAddress(v.wash.id, v.node));
const servesGm = (v, body) => (p) => (p === `/waves/${v.waveId}/table/gm-keys` ? { status: 200, body } : v.noStatements(p));
test('a GM key needs a signature, whether or not its maker is known here', T, async (t) => {
  const s = await startServer(t);
  const v = await sealNode(s, await conversation(t, s, { met: false }));
  const key = await notHers(v, { context: gmContext(v) });
  const b = await open(t, s, servesGm(v, await gmKeys(v, key.wrapped, key.publicKey)));
  assert.equal((await asked(b, e => e.loadGmKeys(v.waveId))).value.keys.size, 0);
  assert.equal((await asked(b, e => e.encryptGmDoc('{}', v.waveId, 'doc-1', 'note'))).code, 'NO_GM_KEY');
  await b.close();
  // Hers, signed for.
  const hers = await v.zoe.c.encryptWaveKey(key.waveKey, v.wash.keyPair.publicKey, v.zoe.keyPair.privateKey, { format: 2, context: gmContext(v) });
  const body = await gmKeys(v, hers, v.zoe.publicKey);
  const good = await open(t, s, (p) => (p === `/waves/${v.waveId}/table/gm-keys` ? { status: 200, body } : undefined));
  assert.equal((await asked(good, e => e.loadGmKeys(v.waveId))).value.keys.size, 1);
});
test('counterfactual: with the old rule that GM key is taken', T, async (t) => {
  const s = await startServer(t);
  const v = await sealNode(s, await conversation(t, s, { met: false }));
  const key = await notHers(v, { context: gmContext(v) });
  const b = await open(t, s, servesGm(v, await gmKeys(v, key.wrapped, key.publicKey)), OLD_RULE);
  assert.equal((await asked(b, e => e.loadGmKeys(v.waveId))).value.keys.size, 1);
});
