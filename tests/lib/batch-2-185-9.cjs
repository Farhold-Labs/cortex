'use strict';

// One disposable server for the v2.185.9 tests: a copy of server/ in a
// throwaway directory, with the changes a counterfactual asks for, its own
// database and its own settings. `env` replaces the usual test settings, so a
// test can run it as a server nobody told what it is.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '../..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const Sqlite = serverRequire('better-sqlite3');
const PASSWORD = 'Audit-Fixes-3!';
const SECRET = crypto.randomBytes(48).toString('hex');
const T = { timeout: 90000, skip: process.platform === 'win32' && 'needs a POSIX environment' };

/** Replace exactly one occurrence, or say the counterfactual is out of date. */
const swap = (find, put) => (src) => {
  assert.equal(src.split(find).length, 2, `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replace(find, () => put);
};
const swapAll = (find, put) => (src) => {
  assert.ok(src.includes(find), `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replaceAll(find, () => put);
};

/** `patch`: { file: [functions] }. `env`: null for the test settings, or exactly these. `boots: false`: wait for it to stop, and answer { code, output }. */
async function startServer(t, { patch = {}, env = null, extra = {}, seed, users = ['ann', 'bob', 'cat', 'adm'], boots = true, fresh = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21859-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const rewrite = (name, fns, more = '') => { const f = path.join(dir, name); fs.writeFileSync(f, fns.reduce((s, fn) => fn(s), fs.readFileSync(f, 'utf8')) + more); };
  for (const [name, fns] of Object.entries(patch)) rewrite(name, fns);
  rewrite('server.js', [], "\nserver.on('listening', () => console.log('T21859_PORT=' + server.address().port));\n");

  const dbPath = path.join(dir, 'data/farhold.db');
  let seeded;
  if (!fresh) {
    const { DatabaseSQLite } = await import('../../server/database-sqlite.js');
    const db = new DatabaseSQLite({ dbPath });
    const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
    for (const id of users) db.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
    db.db.prepare("UPDATE users SET role = 'user', is_admin = 0").run();
    db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'adm'").run();
    seeded = await seed?.(db);
    db.db.close();
  }

  let output = '';
  const base = { PATH: process.env.PATH, HOME: temp, HOST: '127.0.0.1', PORT: '0' };
  const usual = { NODE_ENV: 'test', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false', JWT_SECRET: SECRET, RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000' };
  child = spawn(process.execPath, ['server.js'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...base, ...(env || usual), ...extra } });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 40000;
  const ready = () => output.match(/T21859_PORT=(\d+)/);
  while (!ready()) {
    if (child.exitCode !== null && !boots) return { code: child.exitCode, output };
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  if (!boots) return { code: null, output };
  const host = `127.0.0.1:${ready()[1]}`;
  const api = async (method, p, { token, body, headers = {}, redirect = 'manual' } = {}) => {
    const res = await fetch(`http://${host}${p}`, { method, redirect, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text, headers: res.headers };
  };
  const sql = (q, ...args) => { const d = new Sqlite(dbPath); try { return d.prepare(q)[/^\s*select/i.test(q) ? 'all' : 'run'](...args); } finally { d.close(); } };
  return {
    api, sql, seeded, host, dir, base: `http://${host}`, output: () => output,
    login: async (handle) => {
      const r = await api('POST', '/api/auth/login', { body: { handle, password: PASSWORD } });
      assert.ok(r.body?.token, `precondition: ${handle} signs in (${r.status} ${r.text.slice(0, 200)})`);
      return r.body.token;
    },
  };
}

/** An allied server that signs what it sends, as the inbox expects. `add(db)` seeds it. */
function ally(name = 'near.example') {
  const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const keys = pair();
  return {
    add: (db) => {
      const ours = pair();
      db.setServerIdentity({ nodeName: 'host.example', publicKey: ours.publicKey, privateKey: ours.privateKey });
      db.db.prepare("INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at) VALUES (?, ?, 'http://127.0.0.1:9', ?, 'active', ?)")
        .run(`fed-${name}`, name, keys.publicKey, new Date().toISOString());
    },
    send: async (s, type, payload) => {
      const inbox = '/api/federation/inbox';
      const body = { id: `env-${crypto.randomUUID()}`, type, payload };
      const digest = `SHA-256=${crypto.createHash('sha256').update(JSON.stringify(body)).digest('base64')}`;
      const date = new Date().toUTCString();
      const signature = crypto.sign('RSA-SHA256', Buffer.from(`(request-target): post ${inbox}\nhost: ${s.host}\ndate: ${date}\ndigest: ${digest}`), keys.privateKey).toString('base64');
      return s.api('POST', inbox, { body, headers: { Date: date, Digest: digest,
        Signature: `keyId="https://${name}/api/federation/identity#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"` } });
    },
  };
}

module.exports = { startServer, ally, swap, swapAll, SECRET, PASSWORD, T, root };
