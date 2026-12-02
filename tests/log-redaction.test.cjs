'use strict';

// Credentials stay out of logs (CORTEX-SEC-001, v2.179.1).
//
// authenticateToken accepts the session token as `?token=` (media players and
// Android downloads can't send a header). The deprecated /api/messages routes
// logged `req.originalUrl` after authentication, so a legacy call
// authenticated that way wrote a live session token into the server log.
//
// [SECURITY] Counterfactual: the same server with the old log line restored
// (`unredacted`) must leak the token, or this test proves nothing.
//
// Not changed here, deliberately: URL authentication itself still works (the
// scoped media-token design is a separate, later change), and the deprecated
// routes still behave exactly as before.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const password = 'Redaction123!';

// A JWT-shaped placeholder for the text-only checks: not a real credential.
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLXBsYWNlaG9sZGVy';

let redact;
test.before(async () => { redact = await import('../server/lib/redact.js'); });

test('redactUrl and redactSecrets', async (t) => {
  await t.test('a token in the query is replaced, everything else kept', () => {
    const out = redact.redactUrl(`/api/messages/abc/read?token=${FAKE_JWT}&wave=w-1`);
    assert.equal(out, '/api/messages/abc/read?token=[REDACTED]&wave=w-1');
  });
  await t.test('the token is the second parameter, or not a JWT at all', () => {
    assert.equal(redact.redactUrl('/api/x?a=1&token=opaque-value'), '/api/x?a=1&token=[REDACTED]');
  });
  await t.test('other credential names, in any case, encoded or not', () => {
    for (const name of ['access_token', 'refresh_token', 'api_key', 'apikey', 'X-Plex-Token', 'TOKEN', 'password', 'secret', 'key', '%74oken']) {
      const out = redact.redactUrl(`https://feed.example/rss?${name}=s3cr3t&page=2`);
      assert.ok(!out.includes('s3cr3t'), `${name}: ${out}`);
      assert.ok(out.includes('page=2'), `${name}: other parameters stay`);
    }
  });
  await t.test('a JWT is removed wherever it sits: path, fragment, prose', () => {
    for (const text of [`/media/${FAKE_JWT}/x`, `/p#t=${FAKE_JWT}`, `request to /x?foo=${FAKE_JWT} failed`, `Bearer ${FAKE_JWT}`]) {
      assert.ok(!redact.redactSecrets(text).includes(FAKE_JWT), text);
    }
  });
  await t.test('URLs with nothing secret are unchanged', () => {
    for (const url of ['/api/messages', '/api/messages/m-1?wave=w&limit=50', 'https://example.com/feed.xml', '/api/x?tokenizer=on&monkey=1']) {
      assert.equal(redact.redactUrl(url), url);
    }
  });
  await t.test('odd input never throws', () => {
    assert.equal(redact.redactUrl(undefined), undefined);
    assert.equal(redact.redactUrl(null), null);
    assert.equal(redact.redactUrl('/x?%E0%A4%A=1&token=a'), '/x?%E0%A4%A=1&token=[REDACTED]');
    assert.equal(redact.redactSecrets(42), '42');
  });
});

async function startServer(temp, { unredacted = false } = {}) {
  const serverDir = path.join(temp, 'server');
  fs.mkdirSync(serverDir, { recursive: true });
  for (const name of fs.readdirSync(path.join(root, 'server'))) {
    if (/\.(js|sql)$/.test(name) || name === 'package.json') {
      fs.copyFileSync(path.join(root, 'server', name), path.join(serverDir, name));
    }
  }
  fs.cpSync(path.join(root, 'server/lib'), path.join(serverDir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(serverDir, 'node_modules'), 'dir');
  fs.mkdirSync(path.join(serverDir, 'data'));

  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath: path.join(serverDir, 'data/farhold.db') });
  db.createUser({ id: 'writer', handle: 'writer', email: 'writer@example.test', passwordHash: serverRequire('bcryptjs').hashSync(password, 4), displayName: 'Writer' });
  const wave = db.createWave({ title: 'Legacy', createdBy: 'writer', privacy: 'private' });
  db.db.close();

  let source = fs.readFileSync(path.join(serverDir, 'server.js'), 'utf8');
  if (unredacted) {
    const fixed = '${redactUrl(req.originalUrl)}';
    assert.ok(source.includes(fixed), 'could not find the redacted deprecation log to undo');
    source = source.replace(fixed, '${req.originalUrl}');
  }
  source += "\nserver.on('listening', () => console.log('REDACT_TEST_PORT=' + server.address().port));\n";
  fs.writeFileSync(path.join(serverDir, 'server.js'), source);

  const logs = { text: '' };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
      USE_SQLITE: 'true', JWT_SECRET: 'isolated-redaction-test-signing-key', FEDERATION_ENABLED: 'false',
      SEED_DEMO_DATA: 'false', RATE_LIMIT_API_MAX: '10000', RATE_LIMIT_LOGIN_MAX: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { logs.text += b; });
  child.stderr.on('data', b => { logs.text += b; });

  const deadline = Date.now() + 20000;
  while (!/REDACT_TEST_PORT=(\d+)/.test(logs.text)) {
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error('startup failed: ' + logs.text.slice(-4000));
    }
    await new Promise(r => setTimeout(r, 50));
  }
  const base = `http://127.0.0.1:${logs.text.match(/REDACT_TEST_PORT=(\d+)/)[1]}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle: 'writer', password }),
  });
  const { token } = await login.json();
  assert.ok(token, 'login failed');
  return { base, token, waveId: wave.id, logs, stop: () => child.kill('SIGKILL') };
}

/** A legacy post, authenticated only by ?token= (no header), then the log after it. */
async function legacyPostWithQueryToken(server) {
  const res = await fetch(`${server.base}/api/messages?token=${encodeURIComponent(server.token)}&client=old-app`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wave_id: server.waveId, content: 'hello from an old client' }),
  });
  const body = await res.json();
  // The warning is written before the handler answers; give the pipe a moment.
  const until = Date.now() + 2000;
  while (!server.logs.text.includes('DEPRECATED') && Date.now() < until) await new Promise(r => setTimeout(r, 25));
  return { res, body };
}

test('the deprecated routes do not log the caller\'s token', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-'));
  const server = await startServer(temp);
  t.after(() => { server.stop(); fs.rmSync(temp, { recursive: true, force: true }); });

  const { res, body } = await legacyPostWithQueryToken(server);

  await t.test('behaviour is unchanged: query-token auth still works, the post is made', () => {
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(res.headers.get('x-deprecated'), 'true');
    assert.ok(res.headers.get('sunset'));
  });

  await t.test('the warning is still logged, with the route and the harmless parameters', () => {
    const line = server.logs.text.split('\n').find(l => l.includes('DEPRECATED'));
    assert.ok(line, 'the deprecation warning is still diagnostic information worth having');
    assert.match(line, /POST \/api\/messages\?token=\[REDACTED\]&client=old-app called by user writer/);
  });

  await t.test('the token appears nowhere in the server\'s output', () => {
    assert.ok(!server.logs.text.includes(server.token), 'the session token was written to the log');
    assert.ok(!server.logs.text.includes(encodeURIComponent(server.token)));
  });
});

test('counterfactual: the old log line leaks the token', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-cf-'));
  const server = await startServer(temp, { unredacted: true });
  t.after(() => { server.stop(); fs.rmSync(temp, { recursive: true, force: true }); });

  const { res } = await legacyPostWithQueryToken(server);
  assert.equal(res.status, 201);
  assert.ok(server.logs.text.includes(server.token),
    'without the fix the token should be in the log; if not, the test above is not testing the fix');
});
