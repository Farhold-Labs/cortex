'use strict';

// A federation lab: two or three real Cortex servers, paired with each other,
// on a network that the test controls, with a clock it can move.
//
// - Isolation. Every lab run happens inside a network namespace that has only
//   loopback (bubblewrap, --unshare-net). The lab refuses to start a server
//   anywhere else: loopback addresses and proxy settings are not isolation, a
//   server that boots will try mail, push, GIF and feed providers, and a
//   mistyped ally address must not reach anything real. A test file calls
//   `isolate(__filename)` first; outside a namespace it re-runs itself in one
//   and reports each test from inside. Unix sockets on the host (/run, /tmp)
//   are hidden too, and the environment is cleared.
// - Synthetic everything: node names under .example, keys made per run, users
//   created per run, databases in a throwaway directory.
// - Links. Each server reaches each ally through its own proxy, so a test can
//   take a link down, make it answer an error, or make it *ambiguous*: the
//   request is delivered and applied, and the answer is lost.
// - Faults go into the test copy of the server only: a named database method
//   throws (`fault`) or the process dies inside it (`crashIn`). Only methods
//   the server under test has are wrapped, so the same test runs unchanged
//   against an older release (CORTEX_LAB_SERVER=<its server directory>).
// - Time. `advance(ms)` moves every server's clock together (lab-preload.cjs).
//   The outgoing queue is polled every 300 ms instead of 20-40 s, so moving
//   the clock past a backoff is enough to make a retry happen.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');

const repo = path.resolve(__dirname, '../..');
const SERVER_DIR = path.resolve(process.env.CORTEX_LAB_SERVER || path.join(repo, 'server'));
const PRELOAD = path.join(__dirname, 'lab-preload.cjs');
const PASSWORD = 'FederationLab123!';
const REQUEST_TIMEOUT_MS = 15000;

// ---------------------------------------------------------------- isolation

/** True only when the only network interface is loopback. */
function networkIsolated() {
  let text;
  try { text = fs.readFileSync('/proc/net/dev', 'utf8'); } catch { return false; }
  const names = text.split('\n').slice(2).map(l => l.split(':')[0].trim()).filter(Boolean);
  return names.length > 0 && names.every(n => n === 'lo');
}

function findBwrap() {
  for (const p of ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']) if (fs.existsSync(p)) return p;
  return null;
}

/**
 * Call first in a lab test file. Returns true when the tests should be
 * registered here (we are isolated). Otherwise registers one test that runs
 * this file inside a namespace and reports each of its tests, and returns
 * false; the caller then registers nothing.
 */
function isolate(file) {
  if (networkIsolated()) return true;
  if (process.env.CORTEX_LAB_INSIDE) {
    // We asked for a namespace and didn't get one: fail closed.
    test('federation lab: network isolation', () => { throw new Error('inside the lab runner but the network is not isolated'); });
    return false;
  }
  const bwrap = findBwrap();
  test(`federation lab (isolated): ${path.basename(file)}`, { timeout: 30 * 60 * 1000 }, async (t) => {
    assert.ok(bwrap, 'the federation lab needs bubblewrap (apt install bubblewrap) to isolate its network; it will not run without it');
    const keep = ['PATH', 'CORTEX_LAB_SERVER', 'CORTEX_LAB_KEEP', 'CORTEX_LAB_LOGDIR', 'NODE_OPTIONS'];
    const env = ['--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'CORTEX_LAB_INSIDE', '1'];
    for (const k of keep) if (process.env[k]) env.push('--setenv', k, process.env[k]);
    const args = [
      '--unshare-net', '--unshare-ipc', '--unshare-pid', '--unshare-uts', '--die-with-parent', '--new-session',
      '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
      '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/var/tmp',
      // Server logs, when asked for, are the one thing written outside.
      ...(process.env.CORTEX_LAB_LOGDIR ? ['--bind', process.env.CORTEX_LAB_LOGDIR, process.env.CORTEX_LAB_LOGDIR] : []),
      ...env,
      '--chdir', repo,
      process.execPath, '--test', '--test-reporter=tap', '--test-concurrency=1',
      // CORTEX_LAB_ONLY=<pattern> runs only the matching tests inside.
      ...(process.env.CORTEX_LAB_ONLY ? ['--test-name-pattern', process.env.CORTEX_LAB_ONLY] : []),
      file,
    ];
    const child = spawn(bwrap, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // Timed out or cancelled out here: stop the run inside too. Without this
    // a hung run inside outlived its 30 minutes by hours.
    t.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    let out = '';
    child.stdout.on('data', b => { out += b; });
    child.stderr.on('data', b => { out += b; });
    const code = await new Promise(r => child.on('close', r));
    const results = parseTap(out);
    assert.ok(results.length > 0, `the isolated run reported no tests (exit ${code}):\n${out.slice(-4000)}`);
    for (const r of results) {
      if (r.skipped) { await t.test(r.name, { skip: 'skipped inside the namespace' }, () => {}); continue; }
      await t.test(r.name, () => { if (!r.ok) throw new Error(`failed inside the namespace:\n${r.detail}`); });
    }
    assert.equal(code, 0, `isolated run exited ${code}`);
  });
  return false;
}

/** Top-level results of a TAP stream, with each failure's details. */
function parseTap(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(not ok|ok) \d+ - (.*?)(?: # (.*))?$/.exec(lines[i]);
    if (!m) continue;
    const skipped = /^SKIP\b/i.test(m[3] || '');
    let detail = '';
    if (m[1] === 'not ok') {
      const d = [];
      for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]); j++) d.push(lines[j]);
      detail = d.join('\n').slice(0, 6000);
    }
    out.push({ ok: m[1] === 'ok', skipped, name: m[2], detail });
  }
  return out;
}

// ------------------------------------------------------------------ helpers

const rsa = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitFor(fn, what, ms = 30000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Appended to each server copy. Only methods present are wrapped, so an older
// server runs the same tests. A file in data/ arms a fault once.
const HOOKS = `
// Which port it was given: each start takes a free one itself (see lab.start).
server.on('listening', () => process.send({ labPort: server.address().port }));
;(() => {
  const dataDir = path.join(process.cwd(), 'data');
  for (const m of Object.getOwnPropertyNames(Object.getPrototypeOf(db))) {
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(db), m);
    if (m === 'constructor' || !d || d.get || d.set || typeof d.value !== 'function') continue;
    const orig = db[m].bind(db);
    db[m] = (...a) => {
      const f = path.join(dataDir, 'fail-' + m);
      if (fs.existsSync(f)) { fs.unlinkSync(f); throw new Error('injected fault in ' + m); }
      const c = path.join(dataDir, 'crash-' + m);
      if (fs.existsSync(c)) { fs.unlinkSync(c); process.kill(process.pid, 'SIGKILL'); }
      return orig(...a);
    };
  }
  // Diagnostics only: why a request to another server failed at the
  // connection ("fetch failed" says nothing more).
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...a) => {
    try { return await realFetch(...a); } catch (e) {
      const c = e && e.cause;
      console.error('lab fetch error: ' + (() => { try { return new URL(String(a[0])).pathname; } catch { return String(a[0]); } })() + ': ' + (e && e.name) + ' ' + (c ? (c.code || '') + ' ' + (c.message || '') : (e && e.message)));
      throw e;
    }
  };
})();
`;

// --------------------------------------------------------------------- links

/**
 * The way from one server to one ally. Modes:
 *   pass       deliver and answer
 *   down       refuse the connection (as an unreachable server)
 *   status:N   answer N without delivering
 *   ambiguous  deliver, let the ally apply it, then drop the answer
 *   hang       accept the request and never answer or deliver it
 *   slow:N     deliver after N ms
 *   late:N     deliver, let the ally apply it, and hold its answer N ms
 *   not-ack    answer 200 with a page that is not the inbox's (a proxy in the way), delivering nothing
 *   stall      answer 200 headers and part of a body, then nothing more, delivering nothing
 */
async function makeLink(from, to) {
  const link = { from, to, mode: 'pass', targetPort: null, log: [] };
  link.srv = http.createServer((req, res) => {
    // One request per connection. With keep-alive, a sender reused a socket
    // the link had just closed (keepAliveTimeout below) and its next request
    // failed at the connection: "read ECONNRESET", a 502 NODE_UNREACHABLE from
    // a call made at once (seen in setup steps of S6 and a review test, with
    // the lab fetch error log). That is the lab's doing, not the server's.
    res.shouldKeepAlive = false;
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let env = null;
      try { env = JSON.parse(body.toString() || 'null'); } catch { /* not JSON */ }
      const entry = { path: req.url, type: env?.type, id: env?.id, mode: link.mode, status: null };
      link.log.push(entry);
      const mode = link.mode;
      if (mode === 'down') { entry.status = 'refused'; return req.socket.destroy(); }
      if (mode === 'hang') { entry.status = 'hung'; return; }
      const forced = /^status:(\d{3})$/.exec(mode);
      if (forced) {
        entry.status = Number(forced[1]);
        res.writeHead(entry.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'lab: forced answer' }));
      }
      if (mode === 'not-ack') {
        entry.status = 200;
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html><body>lab: a page in the way <script>x</script></body></html>');
      }
      if (mode === 'stall') {
        entry.status = 'stalled';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.write('{"succ');
      }
      const slow = /^slow:(\d+)$/.exec(mode);
      const go = () => forward(req, res, body, mode, entry);
      if (slow) return setTimeout(go, Number(slow[1]));
      go();
    });
  });
  const forward = (req, res, body, mode, entry) => {
      // Not running: nobody else may be met on the port it had.
      if (!link.targetPort) { entry.status = 'upstream-error'; return req.socket.destroy(); }
      const fwd = http.request({ host: '127.0.0.1', port: link.targetPort, path: req.url, method: req.method, headers: req.headers }, (up) => {
        const out = [];
        up.on('data', c => out.push(c));
        up.on('end', () => {
          entry.status = up.statusCode;
          if (mode === 'ambiguous') { entry.status = `lost(${up.statusCode})`; return req.socket.destroy(); }
          const { connection: _c, 'keep-alive': _k, ...headers } = up.headers;
          const answer = () => { res.writeHead(up.statusCode, headers); res.end(Buffer.concat(out)); };
          const late = /^late:(\d+)$/.exec(mode);
          if (late) { entry.answeredAt = null; return setTimeout(() => { entry.answeredAt = Date.now(); answer(); }, Number(late[1])); }
          answer();
        });
      });
      fwd.on('error', () => { entry.status = 'upstream-error'; req.socket.destroy(); });
      fwd.end(body);
  };
  link.srv.keepAliveTimeout = 1;
  await new Promise(r => link.srv.listen(0, '127.0.0.1', r));
  link.port = link.srv.address().port;
  link.set = (mode) => { link.mode = mode; };
  link.inbox = (type) => link.log.filter(e => e.path === '/api/federation/inbox' && (!type || e.type === type));
  return link;
}

// ---------------------------------------------------------------------- lab

/**
 * nodes: names, e.g. ['a', 'b', 'c'] -> a.example, b.example, c.example.
 * users: { a: ['alice'], b: ['bob'] } (the first user on each server is its admin).
 * patches: { a: [[from, to], ...] } applied to that server's copy, by exact text.
 * extra: { a: 'code' } appended to that server's copy (counterfactuals).
 * filePatches: { a: { 'database-sqlite.js': [[from, to], ...] } } for other files of that copy.
 */
async function createLab(t, { nodes = ['a', 'b'], users = {}, patches = {}, extra = {}, env = {}, filePatches = {} } = {}) {
  assert.ok(networkIsolated(), 'refusing to start servers outside an isolated network namespace');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-fedlab-'));
  const lab = { temp, nodes: {}, links: {}, clockOffsetMs: 0, serverDir: SERVER_DIR };
  const keys = Object.fromEntries(nodes.map(n => [n, rsa()]));

  for (const a of nodes) for (const b of nodes) if (a !== b) lab.links[`${a}->${b}`] = await makeLink(a, b);
  // The links listen from here on. If setting up fails before the teardown
  // below is registered (a patch that doesn't match, a node that won't
  // build), they must still close: an open listener kept the run alive
  // until the outer timeout, and then the inner run outlived it.
  let linksClosed = false;
  let tornDownLater = false;
  const closeLinks = () => {
    if (linksClosed) return;
    linksClosed = true;
    for (const l of Object.values(lab.links)) { l.srv.closeAllConnections?.(); l.srv.close(); }
  };
  t.after(() => { if (!tornDownLater) closeLinks(); });

  for (const name of nodes) {
    const dir = path.join(temp, name);
    fs.mkdirSync(dir);
    for (const f of fs.readdirSync(SERVER_DIR)) {
      if (/\.(js|sql)$/.test(f) || f === 'package.json') fs.copyFileSync(path.join(SERVER_DIR, f), path.join(dir, f));
    }
    fs.cpSync(path.join(SERVER_DIR, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(SERVER_DIR, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(dir, 'data'));

    let src = fs.readFileSync(path.join(dir, 'server.js'), 'utf8');
    const jitter = 'const jitter = 20000 + Math.floor(Math.random() * 20000);';
    assert.equal(src.split(jitter).length - 1, 1, 'could not find the queue interval');
    src = src.replace(jitter, 'const jitter = 300;');
    for (const [from, to] of patches[name] || []) {
      const n = src.split(from).length - 1;
      if (n !== 1) throw new Error(`patch for ${name} found ${n} times: ${from.slice(0, 100)}`);
      src = src.replace(from, to);
    }
    fs.writeFileSync(path.join(dir, 'server.js'), src + HOOKS + (extra[name] || ''));
    for (const [file, list] of Object.entries(filePatches[name] || {})) {
      assert.ok(/^[\w.-]+\.js$/.test(file) && file !== 'server.js', `filePatches: ${file}`);
      let text = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const [from, to] of list) {
        const n = text.split(from).length - 1;
        if (n !== 1) throw new Error(`patch for ${name}/${file} found ${n} times: ${from.slice(0, 100)}`);
        text = text.replace(from, to);
      }
      fs.writeFileSync(path.join(dir, file), text);
    }

    const dbPath = path.join(dir, 'data/farhold.db');
    const { DatabaseSQLite } = await import(path.join(dir, 'database-sqlite.js'));
    const setup = new DatabaseSQLite({ dbPath });
    const hash = require(path.join(SERVER_DIR, 'node_modules/bcryptjs')).hashSync(PASSWORD, 4);
    const handles = ['admin', ...(users[name] || [])];
    for (const h of handles) {
      setup.createUser({ id: `u-${h}-${name}`, handle: h, email: `${h}@${name}.example`, passwordHash: hash, displayName: `${h} (${name})` });
    }
    setup.setServerIdentity({ nodeName: `${name}.example`, publicKey: keys[name].publicKey, privateKey: keys[name].privateKey });
    const now = new Date().toISOString();
    for (const other of nodes) {
      if (other === name) continue;
      setup.db.prepare(`INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, protocol_version, created_at)
                        VALUES (?, ?, ?, ?, 'active', 4, ?)`)
        .run(`fed-${other}`, `${other}.example`, `http://127.0.0.1:${lab.links[`${name}->${other}`].port}`, keys[other].publicKey, now);
    }
    setup.db.close();

    const node = {
      name, nodeName: `${name}.example`, dir, dbPath, port: null, child: null, output: '', tokens: {},
    };
    node.base = () => {
      if (!node.port) throw new Error(`${name} is not running`);
      return `http://127.0.0.1:${node.port}`;
    };
    node.setPort = (port) => {
      node.port = port;
      for (const other of nodes) if (other !== name) lab.links[`${other}->${name}`].targetPort = port;
    };
    node.env = {
      PATH: process.env.PATH, NODE_ENV: 'test', HOST: '127.0.0.1',
      USE_SQLITE: 'true', JWT_SECRET: `federation-lab-${name}-${crypto.randomUUID()}`,
      FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: `${name}.example`, SEED_DEMO_DATA: 'false',
      FEDERATION_KEY_RETRY_MS: '1000', RATE_LIMIT_API_MAX: '100000', RATE_LIMIT_LOGIN_MAX: '1000',
      ...env,
    };
    lab.nodes[name] = node;
  }

  // --- process control
  // The server takes a free port itself (PORT=0) and says which. The lab used
  // to look for one, let go of it and pass it on, so two servers could be given
  // the same one: the second took the first's answers for its own, and its
  // people "could not sign in" (seen in CI, 2026-12-31). A server that stopped
  // has no port, so nothing that takes it over is mistaken for it.
  lab.start = async (name) => {
    const node = lab.nodes[name];
    node.output = '';
    node.setPort(null);
    const child = node.child = spawn(process.execPath, ['--require', PRELOAD, 'server.js'], {
      cwd: node.dir, env: { ...node.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    node.allOutput = (node.allOutput || '') + `\n===== start at clock +${lab.clockOffsetMs / 60000} min\n`;
    node.child.stdout.on('data', b => { node.output += b; node.allOutput += b; });
    node.child.stderr.on('data', b => { node.output += b; node.allOutput += b; });
    child.on('message', (m) => { if (m?.labPort && node.child === child) node.setPort(m.labPort); });
    child.once('exit', () => { if (node.child === child) node.setPort(null); });
    const deadline = Date.now() + 30000;
    for (;;) {
      if (node.child.exitCode !== null || node.child.signalCode) throw new Error(`${name} exited at start:\n${node.output.slice(-3000)}`);
      if (Date.now() > deadline) throw new Error(`${name} did not start:\n${node.output.slice(-3000)}`);
      try { if (node.port && (await fetch(node.base() + '/api/health', { signal: AbortSignal.timeout(2000) })).ok) break; } catch { /* not yet */ }
      await sleep(100);
    }
    await lab.setClock(name, lab.clockOffsetMs);
    node.tokens = {};
  };
  lab.kill = async (name) => {
    const c = lab.nodes[name].child;
    if (!c || c.exitCode !== null || c.signalCode) return;
    c.kill('SIGKILL');
    await new Promise(r => c.once('exit', r));
  };
  lab.restart = async (name) => { await lab.kill(name); await lab.start(name); };
  lab.exited = (name) => { const c = lab.nodes[name].child; return !!c && (c.exitCode !== null || !!c.signalCode); };
  lab.waitExit = (name, ms = 15000) => waitFor(() => lab.exited(name), `${name} to exit`, ms);

  // --- clock
  let seq = 0;
  lab.setClock = (name, offsetMs) => new Promise((resolve, reject) => {
    const c = lab.nodes[name].child;
    const s = ++seq;
    const timer = setTimeout(() => reject(new Error(`${name} did not take the clock`)), 5000);
    const on = (m) => { if (m?.clockAck === s) { clearTimeout(timer); c.off('message', on); resolve(); } };
    c.on('message', on);
    c.send({ clockOffsetMs: offsetMs, seq: s });
  });
  lab.advance = async (ms) => {
    lab.clockOffsetMs += ms;
    for (const n of Object.values(lab.nodes)) {
      n.allOutput = (n.allOutput || '') + `\n----- clock +${lab.clockOffsetMs / 60000} min\n`;
      n.tokens = {};   // access tokens last an hour: sign in again after moving the clock
    }
    for (const name of Object.keys(lab.nodes)) if (!lab.exited(name)) await lab.setClock(name, lab.clockOffsetMs);
  };

  // --- faults
  lab.fault = (name, method) => fs.writeFileSync(path.join(lab.nodes[name].dir, 'data', 'fail-' + method), '');
  lab.crashIn = (name, method) => fs.writeFileSync(path.join(lab.nodes[name].dir, 'data', 'crash-' + method), '');
  lab.link = (from, to) => lab.links[`${from}->${to}`];

  // --- data
  lab.sql = (name, q, ...args) => {
    const Sqlite = require(path.join(SERVER_DIR, 'node_modules/better-sqlite3'));
    const d = new Sqlite(lab.nodes[name].dbPath);
    d.pragma('busy_timeout = 5000');
    try { return /^\s*(select|pragma)/i.test(q) ? d.prepare(q).all(...args) : d.prepare(q).run(...args); } finally { d.close(); }
  };
  lab.hasTable = (name, table) => lab.sql(name, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table).length > 0;

  // --- API, as a person
  // `stepUp` (Batch 3C): confirm `as`'s password first, for routes that ask.
  lab.api = async (name, method, urlPath, { as, body, stepUp = false } = {}) => {
    const node = lab.nodes[name];
    const headers = { 'Content-Type': 'application/json' };
    if (as) headers.Authorization = `Bearer ${await lab.token(name, as)}`;
    if (stepUp) {
      const r = await fetch(node.base() + '/api/auth/step-up', {
        method: 'POST', headers: { ...headers }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), body: JSON.stringify({ password: PASSWORD }),
      });
      const j = await r.json().catch(() => null);
      assert.ok(j?.stepUpToken, `${as}@${name} could not confirm their password: ${r.status} ${JSON.stringify(j)}`);
      headers['X-Step-Up-Token'] = j.stepUpToken;
    }
    const res = await fetch(node.base() + urlPath, {
      method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json };
  };
  lab.token = async (name, handle) => {
    const node = lab.nodes[name];
    if (!node.tokens[handle]) {
      const r = await fetch(node.base() + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ handle, password: PASSWORD }),
      });
      const j = await r.json().catch(() => null);
      assert.ok(j?.token, `${handle}@${name} could not sign in: ${r.status} ${JSON.stringify(j)}`);
      node.tokens[handle] = j.token;
    }
    return node.tokens[handle];
  };

  /**
   * A wave on `origin`, started by `owner`, with people on other servers who
   * accept through their own servers, the real way. Returns the wave's id
   * and each copy's id by server.
   */
  lab.sharedWave = async ({ origin, owner, people, title = `Lab wave ${crypto.randomUUID().slice(0, 8)}` }) => {
    const participants = people.map(([n, h]) => `@${h}@${n}.example`);
    const made = await lab.api(origin, 'POST', '/api/waves', { as: owner, body: { title, privacy: 'private', participants } });
    assert.ok(made.body?.id, `wave not made: ${made.status} ${JSON.stringify(made.body)}`);
    const copies = {};
    for (const [n, h] of people) {
      const inv = await waitFor(async () => {
        const list = (await lab.api(n, 'GET', '/api/wave-invitations', { as: h })).body?.invitations || [];
        return list.find(i => (i.wave?.title || i.waveTitle || i.title) === title || JSON.stringify(i).includes(made.body.id));
      }, `${h}@${n} to be invited`);
      const acc = await lab.api(n, 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: h });
      assert.ok(acc.status < 300, `${h}@${n} could not accept: ${acc.status} ${JSON.stringify(acc.body)}`);
      copies[n] = await waitFor(async () => {
        const rows = lab.sql(n, 'SELECT id FROM waves WHERE title = ?', title);
        return rows[0]?.id;
      }, `the copy on ${n}`);
      // Accepting pulls the wave's history. Let that finish, so a test's
      // first ping can only arrive the way the test means it to.
      const pulls = () => lab.links[`${n}->${origin}`].log.filter(e => e.path === '/api/federation/wave-backfill');
      await waitFor(() => pulls().some(e => e.status !== null), `the history pull from ${n}`);
      await sleep(300);
    }
    return { id: made.body.id, title, copies };
  };

  // A wait that times out says what every server and link was doing.
  lab.waitFor = (fn, what, ms = 30000) => waitFor(fn, what, ms).catch((err) => {
    const tails = Object.values(lab.nodes).map(n => `--- ${n.name} (last lines)\n${(n.allOutput || '').split('\n').slice(-40).join('\n')}`).join('\n');
    const links = Object.entries(lab.links).map(([k, l]) => `${k}: ${l.log.map(e => `${e.type || e.path}=${e.status}`).join(' ')}`).join('\n');
    err.message += `\n${tails}\n--- links\n${links}`;
    throw err;
  });
  lab.sleep = sleep;
  lab.output = (name) => lab.nodes[name].output;

  tornDownLater = true;
  t.after(async () => {
    for (const name of Object.keys(lab.nodes)) { try { await lab.kill(name); } catch { /* already gone */ } }
    // Close the links first: an open listener keeps the run alive until its
    // 30-minute timeout, so nothing below may stop them closing.
    closeLinks();
    if (process.env.CORTEX_LAB_LOGDIR) {
      const tag = t.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80);
      // A node that never started has no output (allOutput is undefined).
      for (const [name, node] of Object.entries(lab.nodes)) fs.writeFileSync(path.join(process.env.CORTEX_LAB_LOGDIR, `${tag}.${name}.log`), node.allOutput || '');
      const links = Object.fromEntries(Object.entries(lab.links).map(([k, l]) => [k, l.log]));
      fs.writeFileSync(path.join(process.env.CORTEX_LAB_LOGDIR, `${tag}.links.json`), JSON.stringify(links, null, 1));
    }
    if (!process.env.CORTEX_LAB_KEEP) fs.rmSync(temp, { recursive: true, force: true });
  });

  for (const name of nodes) await lab.start(name);
  return lab;
}

module.exports = { isolate, createLab, networkIsolated, waitFor, sleep, PASSWORD };
