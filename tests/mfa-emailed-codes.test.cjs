'use strict';

// CORTEX-SEC-014: codes sent by email as a second factor are made by a secure
// generator, in all three places that make one.
//
// On a copy of the server, Math.random() always answers the same and mail is
// written to a file. Codes made from it would all be equal; the counterfactual
// puts that back and they are. What people see (six digits), how long a code
// lasts and how often one may be tried are checked unchanged.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const bcrypt = serverRequire('bcryptjs');
const Sqlite = serverRequire('better-sqlite3');
const PASSWORD = 'Emailcodes123!';
const T = { timeout: 60000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const SECURE = 'return crypto.randomInt(100000, 1000000).toString();';
const FIXED = 0.25; // what Math.random() answers in the copy
const PREDICTED = String(Math.floor(100000 + FIXED * 900000));

async function startServer(t, patch = (s) => s) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-mfacodes-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const outbox = path.join(temp, 'outbox');
  const file = path.join(dir, 'server.js');
  fs.writeFileSync(file, patch(fs.readFileSync(file, 'utf8')) + `
;(() => {
  const mail = getEmailService();
  mail.configured = true;
  mail.sendMFACode = async (to, code) => { fs.appendFileSync(${JSON.stringify(outbox)}, code + '\\n'); return { success: true }; };
})();
server.on('listening', () => { Math.random = () => ${FIXED}; console.log('MFA_PORT=' + server.address().port); });
`);
  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const seed = new DatabaseSQLite({ dbPath });
  seed.createUser({ id: 'ann', handle: 'ann', email: 'ann@example.test', passwordHash: bcrypt.hashSync(PASSWORD, 4), displayName: 'ann' });
  seed.db.close();
  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false', JWT_SECRET: 'test-secret-for-mfa-codes-000000000000', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000' },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/MFA_PORT=(\d+)/.test(output)) { if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000)); await new Promise(r => setTimeout(r, 50)); }
  const port = output.match(/MFA_PORT=(\d+)/)[1];
  const api = async (p, body, token, stepUp) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(stepUp ? { 'X-Step-Up-Token': stepUp } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const sent = () => (fs.existsSync(outbox) ? fs.readFileSync(outbox, 'utf8').trim().split('\n') : []);
  const challenge = () => { const d = new Sqlite(dbPath, { readonly: true }); try { return d.prepare('SELECT * FROM mfa_challenges').get(); } finally { d.close(); } };
  return { api, sent, challenge };
}

/** Turn it on, ask to turn it off, sign in with it: a code from each route. */
async function everyCode(t, patch) {
  const s = await startServer(t, patch);
  const me = (await s.api('/login', { handle: 'ann', password: PASSWORD })).body;
  const minutes = () => { const c = s.challenge(); return Math.round((new Date(c.expires_at) - new Date(c.created_at)) / 60000); };
  const lifetimes = [];
  const { stepUpToken } = (await s.api('/step-up', { password: PASSWORD }, me.token)).body; // v2.185.3
  const on = await s.api('/mfa/email/enable', {}, me.token, stepUpToken);
  assert.equal(on.status, 200, JSON.stringify(on.body)); lifetimes.push(minutes());
  assert.equal((await s.api('/mfa/email/verify-setup', { challengeId: on.body.challengeId, code: s.sent().at(-1) }, me.token)).status, 200);
  assert.equal((await s.api('/mfa/email/disable/request', { password: PASSWORD }, me.token)).status, 200); lifetimes.push(minutes());
  const signIn = await s.api('/login', { handle: 'ann', password: PASSWORD });
  assert.equal(signIn.body.mfaRequired, true);
  const asked = await s.api('/mfa/send-email-code', { challengeId: signIn.body.mfaChallenge });
  assert.equal(asked.status, 200); lifetimes.push(minutes());
  return { s, codes: s.sent(), lifetimes, challengeId: asked.body.challengeId };
}

test('emailed codes do not follow Math.random(), and look and last as before', T, async (t) => {
  const { s, codes, lifetimes, challengeId } = await everyCode(t);
  assert.equal(codes.length, 3, 'one from each route');
  for (const code of codes) assert.match(code, /^[1-9][0-9]{5}$/);
  // One in 900,000 that a secure code equals the prediction; all three never.
  assert.ok(codes.filter(c => c === PREDICTED).length < 2, `codes ${codes} follow the predictable generator`);
  assert.ok(new Set(codes).size > 1);
  assert.deepEqual(lifetimes, [10, 10, 5], 'minutes');
  // The right code signs in; the limit on attempts still ends guessing.
  const last = codes.at(-1);
  const wrong = last === '123456' ? '654321' : '123456';
  assert.equal((await s.api('/mfa/verify', { challengeId, method: 'email', code: wrong })).status, 400);
  const ok = await s.api('/mfa/verify', { challengeId, method: 'email', code: last });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  let tries = 0; let r;
  do { r = await s.api('/mfa/verify', { challengeId, method: 'email', code: wrong }); tries++; } while (r.status !== 429 && tries < 30);
  assert.equal(r.status, 429);
  assert.ok(tries <= 10, 'ten in a quarter of an hour, all MFA requests together');
});

test('counterfactual: with the old generator every code is the predicted one', T, async (t) => {
  const { codes } = await everyCode(t, (s) => {
    assert.equal(s.split(SECURE).length, 2, 'counterfactual no longer matches server.js; update it');
    return s.replace(SECURE, 'return Math.floor(100000 + Math.random() * 900000).toString();');
  });
  assert.deepEqual(codes, [PREDICTED, PREDICTED, PREDICTED]);
});
