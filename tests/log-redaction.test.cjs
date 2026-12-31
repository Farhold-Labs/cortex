'use strict';

// Credentials stay out of logs (CORTEX-SEC-001, v2.179.1; batches 1B and 1C).
//
// authenticateToken accepts the session token as `?token=` (media players and
// Android downloads can't send a header). The deprecated /api/messages routes
// logged `req.originalUrl` after authentication, so a legacy call
// authenticated that way wrote a live session token into the server log. The
// RSS fetcher logged the feed URL and fetch's error text, either of which can
// carry the feed's key.
//
// Batch 1 scrubbed those strings with a pattern-based helper. Codex's
// verification found what the patterns missed: URL userinfo
// (`https://user:pass@host`, which fetch quotes whole in its error message)
// and fully percent-encoded embedded URLs. Batch 1B stops logging the raw
// strings at all: both sites now log a few validated fields
// (server/lib/log-fields.js), and the helper, kept as defence in depth, also
// handles userinfo and encoded text.
//
// Codex's verification of 1B then showed those fields were projections of
// outside text: a marker survived in the feed label, the host, a path
// segment, a query parameter NAME and a code-shaped error field. Batch 1C
// logs fixed values only: method from a list, the matched route template,
// recognised parameter names (others counted), the generated user id, the
// feed's position in its list, its scheme, and a failure class from a fixed
// table. The 1B helpers and lines are kept verbatim as fixtures
// (fixtures/log-redaction/batch1b-*) and shown to print every marker.
//
// [SECURITY] Counterfactuals, in disposable server copies:
//   - the pre-batch-1 deprecation line (`${req.originalUrl}`) leaks the token;
//   - the batch 1 RSS line, with batch 1's helper (tests/fixtures/
//     log-redaction/batch1-redact.mjs, verbatim from e4c6216), leaks the
//     feed's userinfo password;
//   - batch 1B's two lines and helpers print the label, path and query-name
//     markers over HTTP, and all five markers at unit level.
// And at unit level, batch 1's helper is shown to keep Codex's examples.
//
// Not changed here, deliberately: URL authentication itself still works (the
// scoped media-token design is a separate, later change), and the deprecated
// routes still behave exactly as before.
//
// Every credential below is synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const BATCH1_REDACT = path.join(__dirname, 'fixtures/log-redaction/batch1-redact.mjs');
const password = 'Redaction123!';

// A JWT-shaped placeholder for the text-only checks: not a real credential.
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLXBsYWNlaG9sZGVy';

// Codex's counterexamples (batch 1 verification), with synthetic secrets.
const USERINFO_URL = 'https://feed-user:SYNTH-USERINFO-PASS@feeds.example/rss';
const ENCODED_URL = encodeURIComponent('https://login.example/cb?token=SYNTH-ENCODED-TOKEN');
const CODEX_EXAMPLES = {
  'URL userinfo': USERINFO_URL,
  'URL userinfo quoted by fetch': `Request cannot be constructed from a URL that includes credentials: ${USERINFO_URL}`,
  'an encoded embedded URL in a parameter': `/api/messages?next=${ENCODED_URL}&wave=w-1`,
  'a fully encoded URL as a path segment': `/api/redirect/${ENCODED_URL}`,
  'a doubly encoded embedded URL': `/api/messages?next=${encodeURIComponent(ENCODED_URL)}`,
  'an encoded URL carrying userinfo': `/x?u=${encodeURIComponent(USERINFO_URL)}`,
};
const SECRET = /SYNTH-[A-Z-]+/;

let redact;
let fields;
let batch1;
test.before(async () => {
  redact = await import('../server/lib/redact.js');
  fields = await import('../server/lib/log-fields.js');
  batch1 = await import(pathToFileURL(BATCH1_REDACT).href);
});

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
  for (const [name, text] of Object.entries(CODEX_EXAMPLES)) {
    await t.test(`batch 1B: ${name}`, () => {
      const out = redact.redactSecrets(text);
      assert.doesNotMatch(out, SECRET, out);
    });
  }
  await t.test('batch 1B: a bare key=value in prose', () => {
    assert.equal(redact.redactSecrets('E401 detail: token=SYNTH-PROSE'), 'E401 detail: token=[REDACTED]');
  });
  await t.test('what is redacted keeps its context', () => {
    assert.equal(redact.redactSecrets(USERINFO_URL), 'https://[REDACTED]@feeds.example/rss');
    assert.equal(redact.redactUrl(`/api/messages?next=${ENCODED_URL}&wave=w-1`), '/api/messages?next=[REDACTED]&wave=w-1');
  });
  await t.test('URLs and text with nothing secret are unchanged', () => {
    for (const url of ['/api/messages', '/api/messages/m-1?wave=w&limit=50', 'https://example.com/feed.xml', '/api/x?tokenizer=on&monkey=1',
      `/api/x?next=${encodeURIComponent('https://example.com/a?b=c')}`, '/files/My%20Report%20(final).pdf', 'mail me at someone@example.com',
      'a=b and c=d', 'fetch failed: connect ECONNREFUSED 127.0.0.1:9']) {
      assert.equal(redact.redactUrl(url), url);
    }
  });
  await t.test('odd input never throws', () => {
    assert.equal(redact.redactUrl(undefined), undefined);
    assert.equal(redact.redactUrl(null), null);
    assert.equal(redact.redactUrl('/x?%E0%A4%A=1&token=a'), '/x?%E0%A4%A=1&token=[REDACTED]');
    assert.equal(redact.redactSecrets(42), '42');
    assert.equal(typeof redact.redactSecrets('%25'.repeat(50) + '%'), 'string');
  });
  await t.test('counterfactual: batch 1\'s helper kept Codex\'s examples', () => {
    // If this fails, batch1-redact.mjs no longer reproduces the gap and the
    // cases above stop proving anything.
    for (const name of ['URL userinfo', 'URL userinfo quoted by fetch', 'an encoded embedded URL in a parameter', 'a fully encoded URL as a path segment']) {
      const old = batch1.redactSecrets(CODEX_EXAMPLES[name]);
      assert.match(decodeURIComponent(decodeURIComponent(old)), SECRET, `${name}: batch 1 should have kept the secret`);
    }
  });
});

// Codex's batch 1B counterexamples: text from outside that 1B's field
// projections still printed. Every marker is synthetic and harmless.
const MARKER = /SYNTH-[A-Z-]*MARKER/i;
const WRITER = 'user-6f1c2a4e-3b5d-4e7f-8a9b-0c1d2e3f4a5b';
const B1B = {
  label: { name: 'SYNTH-LABEL-MARKER', url: 'https://feeds.example/rss', position: 2, list: 'settings' },
  host: { name: 'News', url: 'https://synth-host-marker.example/rss', position: 1, list: 'settings' },
  pathReq: { method: 'PUT', baseUrl: '', path: '/api/messages/SYNTH-PATH-MARKER', route: { path: '/api/messages/:id' }, query: { token: 'x' }, user: { userId: WRITER } },
  queryNameReq: { method: 'POST', baseUrl: '', path: '/api/messages', route: { path: '/api/messages' }, query: { token: 'x', 'SYNTH-QUERYNAME-MARKER': '1' }, user: { userId: WRITER } },
  codeErr: Object.assign(new TypeError('fetch failed'), { code: 'SYNTH-CODE-MARKER', cause: { code: 'SYNTH-CAUSE-MARKER', name: 'SYNTHCAUSENAMEMARKER' } }),
};
const DEP = { routes: ['/api/messages', '/api/messages/:id', '/api/messages/:id/react', '/api/messages/:id/read'], queryNames: ['token'] };

test('fixed log fields (batch 1C)', async (t) => {
  await t.test('Codex 1B: a feed label is never printed', () => {
    const line = fields.feedFailureLine(B1B.label, new TypeError('x'));
    assert.doesNotMatch(line, MARKER, line);
    assert.equal(line, 'RSS feed error: feed 2 in the crawl bar settings (https): other failure');
  });
  await t.test('Codex 1B: a feed host is never printed', () => {
    const line = fields.feedFailureLine(B1B.host, Object.assign(new TypeError('x'), { cause: { code: 'ENOTFOUND' } }));
    assert.doesNotMatch(line, MARKER, line);
    assert.equal(line, 'RSS feed error: feed 1 in the crawl bar settings (https): name lookup failed');
  });
  await t.test('Codex 1B: a request path segment is never printed, the route template is', () => {
    const line = fields.deprecatedCallLine(B1B.pathReq, DEP);
    assert.doesNotMatch(line, MARKER, line);
    assert.equal(line, `DEPRECATED: PUT /api/messages/:id [query: token] called by user ${WRITER}`);
  });
  await t.test('Codex 1B: an unrecognised query parameter name is counted, never printed', () => {
    const line = fields.deprecatedCallLine(B1B.queryNameReq, DEP);
    assert.doesNotMatch(line, MARKER, line);
    assert.equal(line, `DEPRECATED: POST /api/messages [query: token, +1 other] called by user ${WRITER}`);
  });
  await t.test('Codex 1B: an error code or name is never printed, only a fixed class', () => {
    const line = fields.feedFailureLine({ url: 'http://127.0.0.1:9/rss', position: 3 }, B1B.codeErr);
    assert.doesNotMatch(line, MARKER, line);
    assert.equal(line, 'RSS feed error: feed 3 in the crawl bar settings (http): other failure');
    assert.equal(fields.feedFailureClass(Object.assign(new Error('x'), { name: 'SYNTH-NAME-MARKER' }), 'https://h/'), 'other failure');
  });
  await t.test('method, route and user id come from closed sets', () => {
    assert.equal(fields.methodForLog('SYNTHMARKER'), 'OTHER');
    assert.equal(fields.methodForLog('delete'), 'OTHER');
    assert.equal(fields.routeForLog({ route: { path: '/api/SYNTH-ROUTE-MARKER' } }, DEP.routes), 'unlisted route');
    assert.equal(fields.routeForLog({ path: '/api/messages' }, DEP.routes), 'unlisted route', 'no matched route: never fall back to the path');
    assert.equal(fields.userIdForLog('SYNTH-USER-MARKER'), '(id not in the generated form)');
    assert.equal(fields.userIdForLog(`user-cp-${WRITER.slice(5)}`), `user-cp-${WRITER.slice(5)}`);
    assert.equal(fields.queryForLog({}, DEP.queryNames), '');
  });
  await t.test('known failures map to fixed classes', () => {
    const e = (code, name = 'TypeError') => Object.assign(new Error('m'), { name, cause: { code } });
    assert.equal(fields.feedFailureClass(e('ECONNREFUSED'), 'http://h/'), 'connection refused');
    assert.equal(fields.feedFailureClass(e('UND_ERR_SOCKET'), 'http://h/'), 'connection closed by the server');
    assert.equal(fields.feedFailureClass(e(undefined, 'TimeoutError'), 'https://h/'), 'timed out');
    assert.equal(fields.feedFailureClass(e('CERT_HAS_EXPIRED'), 'https://h/'), 'TLS certificate refused');
    assert.equal(fields.feedFailureClass(e('ECONNREFUSED'), USERINFO_URL), 'the URL contains a user name or password, which fetch refuses');
    assert.equal(fields.feedFailureClass(new TypeError('x'), 'ftp://h/'), 'unsupported scheme');
    assert.equal(fields.feedFailureClass(new TypeError('x'), 'not a url'), 'invalid URL');
    assert.equal(fields.urlSchemeForLog({ toString() { return 'https://SYNTH-COERCE-MARKER/'; } }), 'invalid URL', 'objects are not coerced');
  });
  await t.test('hostile inputs: getters that throw, proxies, odd types; never throws, never leaks', () => {
    const boom = { get method() { throw new Error('SYNTH-GETTER-MARKER'); } };
    const proxyQuery = new Proxy({}, { ownKeys() { throw new Error('SYNTH-PROXY-MARKER'); } });
    const throwingErr = { get code() { throw new Error('SYNTH-ERRGET-MARKER'); } };
    const outputs = [
      fields.deprecatedCallLine(boom, DEP),
      fields.deprecatedCallLine({ method: 'GET', route: { path: '/api/messages' }, query: proxyQuery, user: { userId: WRITER } }, DEP),
      fields.deprecatedCallLine(null, DEP),
      fields.deprecatedCallLine({ user: { get userId() { throw new Error('SYNTH-USERGET-MARKER'); } } }, DEP),
      fields.feedFailureLine({ url: 'http://h/', get position() { throw new Error('SYNTH-POS-MARKER'); } }, null),
      fields.feedFailureLine({ url: 'http://h/', position: 1 }, throwingErr),
      fields.feedFailureLine(undefined, undefined),
      fields.feedFailureLine({ url: 'http://h/', position: 1.5, list: 'SYNTH-LIST-MARKER' }, 'a thrown string'),
    ];
    for (const line of outputs) {
      assert.equal(typeof line, 'string');
      assert.doesNotMatch(line, MARKER, line);
    }
    assert.equal(outputs[1], `DEPRECATED: GET /api/messages [query: not readable] called by user ${WRITER}`);
    assert.equal(outputs[7], 'RSS feed error: feed ? in the crawl bar settings (http): other failure');
  });
  await t.test('urlHasCredentials', () => {
    assert.equal(fields.urlHasCredentials(USERINFO_URL), true);
    assert.equal(fields.urlHasCredentials('https://feeds.example/rss?apikey=x'), false);
    assert.equal(fields.urlHasCredentials('nonsense'), false);
    assert.equal(fields.urlHasCredentials({}), false);
  });
});

test('counterfactual: batch 1B\'s field helpers printed each of Codex\'s markers', async () => {
  // tests/fixtures/log-redaction/batch1b-log-fields.mjs is verbatim from
  // 05d0691. If this fails, the fixture no longer reproduces the gaps and
  // the cases above stop proving anything.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-1b-fields-'));
  try {
    fs.copyFileSync(path.join(__dirname, 'fixtures/log-redaction/batch1b-log-fields.mjs'), path.join(dir, 'log-fields.mjs'));
    fs.copyFileSync(path.join(root, 'server/lib/redact.js'), path.join(dir, 'redact.js'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const old = await import(pathToFileURL(path.join(dir, 'log-fields.mjs')).href);
    assert.match(old.safeLabel(B1B.label.name), MARKER, 'label');
    assert.match(old.urlOrigin(B1B.host.url), MARKER, 'host');
    assert.match(old.requestForLog(B1B.pathReq), MARKER, 'path segment');
    assert.match(old.requestForLog(B1B.queryNameReq), MARKER, 'query parameter name');
    assert.match(old.errorKind(B1B.codeErr), MARKER, 'error code');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A port nothing listens on, and a server that accepts and hangs up at once.
async function closedPort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}
async function hangUpServer() {
  const s = net.createServer(sock => sock.destroy());
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  return s;
}

/**
 * A disposable server copy. `variant`:
 *   'current'          as committed;
 *   'pre-batch-1'      the deprecation line logs req.originalUrl raw;
 *   'batch-1-rss'      the RSS catch is batch 1's line, with batch 1's helper;
 *   'batch-1b'         both lines as batch 1B wrote them, with 1B's helpers
 *                      (fixtures/log-redaction/batch1b-*, verbatim from 05d0691).
 */
async function startServer(temp, { variant = 'current', feeds = [] } = {}) {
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
  db.createUser({ id: WRITER, handle: 'writer', email: 'writer@example.test', passwordHash: serverRequire('bcryptjs').hashSync(password, 4), displayName: 'Writer' });
  const wave = db.createWave({ title: 'Legacy', createdBy: WRITER, privacy: 'private' });
  if (feeds.length) db.updateCrawlConfig({ newsEnabled: true, newsSources: feeds });
  db.db.close();

  let source = fs.readFileSync(path.join(serverDir, 'server.js'), 'utf8');
  const swap = (from, to) => {
    assert.ok(source.includes(from), `could not find ${from.slice(0, 60)} to undo`);
    source = source.replace(from, to);
  };
  const currentDeprecation = source.match(/ {2}console\.warn\(`⚠️ \$\{deprecatedCallLine[^\n]*\n/);
  const currentRss = source.match(/ {6}console\.error\(feedFailureLine\(src, err\)\);\n/);
  assert.ok(currentDeprecation && currentRss, 'could not find the current log lines');
  if (variant === 'pre-batch-1') {
    swap(currentDeprecation[0], '  console.warn(`⚠️ DEPRECATED: ${req.method} ${req.originalUrl} called by user ${req.user?.userId || \'unknown\'}`);\n');
  }
  if (variant === 'batch-1b') {
    fs.copyFileSync(path.join(__dirname, 'fixtures/log-redaction/batch1b-log-fields.mjs'), path.join(serverDir, 'lib/log-fields-batch1b.js'));
    const [rss1b, dep1b] = fs.readFileSync(path.join(__dirname, 'fixtures/log-redaction/batch1b-log-lines.txt'), 'utf8').split('\n');
    swap(currentRss[0], `${rss1b}\n`);
    swap(currentDeprecation[0], `${dep1b}\n`);
    source = `import { safeLabel, urlOrigin, urlHasCredentials, errorKind, requestForLog } from './lib/log-fields-batch1b.js';\n${source}`;
  }
  if (variant === 'batch-1-rss') {
    fs.copyFileSync(BATCH1_REDACT, path.join(serverDir, 'lib/redact-batch1.js'));
    swap(currentRss[0], '      console.error(`RSS feed error (${redactUrl(src.url)}):`, redactSecrets(err.message));\n');
    source = `import { redactUrl, redactSecrets } from './lib/redact-batch1.js';\n${source}`;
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

async function waitForLog(server, pattern, count = 1) {
  const until = Date.now() + 5000;
  while ((server.logs.text.match(new RegExp(pattern, 'g')) || []).length < count && Date.now() < until) {
    await new Promise(r => setTimeout(r, 25));
  }
}

const LEGACY_NEXT = `https://login.example/cb?token=SYNTH-NEXT-TOKEN`;

/** A legacy post, authenticated only by ?token= (no header), then the log after it. */
async function legacyPostWithQueryToken(server) {
  const res = await fetch(`${server.base}/api/messages?token=${encodeURIComponent(server.token)}&client=old-app&next=${encodeURIComponent(LEGACY_NEXT)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wave_id: server.waveId, content: 'hello from an old client' }),
  });
  const body = await res.json();
  // The warning is written before the handler answers; give the pipe a moment.
  await waitForLog(server, 'DEPRECATED');
  return { res, body };
}

/**
 * Codex's 1B counterexamples over HTTP: a marker in a path segment and in a
 * query parameter NAME, on a legacy route authenticated by ?token=.
 */
async function legacyCallWithMarkers(server) {
  const res = await fetch(`${server.base}/api/messages/SYNTH-PATH-MARKER?token=${encodeURIComponent(server.token)}&SYNTH-QUERYNAME-MARKER=1`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'edit' }),
  });
  await res.text();
  await waitForLog(server, 'DEPRECATED', 2);
  return res;
}

test('the deprecated routes do not log the caller\'s token', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-'));
  const server = await startServer(temp);
  t.after(() => { server.stop(); fs.rmSync(temp, { recursive: true, force: true }); });

  const { res, body } = await legacyPostWithQueryToken(server);
  const marked = await legacyCallWithMarkers(server);

  await t.test('query-token auth still works, and the address says it is retired (v2.185.11)', () => {
    assert.equal(res.status, 410, JSON.stringify(body));
    assert.equal(body.code, 'ENDPOINT_RETIRED');
    assert.equal(res.headers.get('x-deprecated'), 'true');
    assert.ok(res.headers.get('sunset'));
  });

  await t.test('the warning is still logged: method, route template, recognised parameters, caller', () => {
    const lines = server.logs.text.split('\n').filter(l => l.includes('DEPRECATED'));
    assert.equal(lines.length, 2, server.logs.text.slice(-3000));
    assert.ok(lines[0].endsWith(`DEPRECATED: POST /api/messages [query: token, +2 other] called by user ${WRITER}`), lines[0]);
    assert.ok(lines[1].endsWith(`DEPRECATED: PUT /api/messages/:id [query: token, +1 other] called by user ${WRITER}`), lines[1]);
  });

  await t.test('Codex 1B: a path segment and a query parameter name never reach the log', () => {
    assert.notEqual(marked.status, 401, 'the marker call must be authenticated, or the middleware never logs');
    assert.doesNotMatch(server.logs.text, MARKER);
  });

  await t.test('neither the token nor anything inside the encoded URL appears anywhere in the output', () => {
    assert.ok(!server.logs.text.includes(server.token), 'the session token was written to the log');
    assert.ok(!server.logs.text.includes(encodeURIComponent(server.token)));
    assert.doesNotMatch(server.logs.text, SECRET);
  });
});

test('counterfactual: the pre-batch-1 log line leaks the token', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-cf-'));
  const server = await startServer(temp, { variant: 'pre-batch-1' });
  t.after(() => { server.stop(); fs.rmSync(temp, { recursive: true, force: true }); });

  const { res } = await legacyPostWithQueryToken(server);
  assert.equal(res.status, 410);
  assert.ok(server.logs.text.includes(server.token),
    'without the fix the token should be in the log; if not, the test above is not testing the fix');
});

/** Three feeds, each failing differently, each URL carrying a synthetic secret. */
async function failingFeeds() {
  const refused = await closedPort();
  const hangUp = await hangUpServer();
  const feeds = [
    // fetch refuses this URL and quotes it, credentials and all, in its error.
    { type: 'rss', name: 'Userinfo feed', url: `http://feed-user:SYNTH-FEED-PASS@127.0.0.1:${refused}/rss?apikey=SYNTH-FEED-KEY` },
    // Connection refused; the key is in the path and in an encoded parameter.
    { type: 'rss', name: 'SYNTH-LABEL-MARKER', url: `http://127.0.0.1:${refused}/feeds/SYNTH-PATH-KEY/rss?next=${ENCODED_URL}` },
    // The connection is accepted and dropped.
    { type: 'rss', name: 'Hang-up feed', url: `http://127.0.0.1:${hangUp.address().port}/rss?token=SYNTH-QUERY-TOKEN` },
  ];
  return { feeds, close: () => hangUp.close(), ports: { refused, hangUp: hangUp.address().port } };
}

async function fetchNewsAs(server) {
  const res = await fetch(`${server.base}/api/crawl/news`, { headers: { Authorization: `Bearer ${server.token}` } });
  await res.json();
  await waitForLog(server, 'RSS feed error', 3);
  return res;
}

test('RSS feed errors are logged as fields, without the feed\'s secrets', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-rss-'));
  const { feeds, close, ports } = await failingFeeds();
  t.after(() => { close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const server = await startServer(temp, { feeds });
  t.after(() => server.stop());

  const res = await fetchNewsAs(server);
  const lines = server.logs.text.split('\n').filter(l => l.includes('RSS feed error'));
  // Recorded in the test output (they are shown below to hold no secret).
  if (!SECRET.test(lines.join('\n'))) for (const l of lines) t.diagnostic(l);

  await t.test('the news endpoint still answers', () => assert.equal(res.status, 200));

  await t.test('each failure is still diagnosable: which feed, where, what kind of failure', () => {
    assert.equal(lines.length, 3, server.logs.text.slice(-3000));
    const has = (re) => assert.ok(lines.some(l => re.test(l)), lines.join('\n'));
    has(/RSS feed error: feed 1 in the crawl bar settings \(http\): the URL contains a user name or password, which fetch refuses$/);
    has(/RSS feed error: feed 2 in the crawl bar settings \(http\): connection refused$/);
    has(/RSS feed error: feed 3 in the crawl bar settings \(http\): connection (closed by the server|reset)$/);
  });

  await t.test('no secret from any feed URL, and no label, host or port, appears anywhere in the output', () => {
    assert.doesNotMatch(server.logs.text, SECRET);
    assert.ok(!server.logs.text.includes('feed-user'), 'userinfo user name');
    for (const port of [ports.refused, ports.hangUp]) {
      assert.ok(!lines.some(l => l.includes(`:${port}`)), 'feed host and port are no longer logged');
    }
    assert.ok(!lines.some(l => l.includes('Hang-up feed') || l.includes('Userinfo feed')), 'labels are no longer logged');
  });
});

test('counterfactual: batch 1\'s RSS line leaks the userinfo password', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-rss-cf-'));
  const { feeds, close } = await failingFeeds();
  t.after(() => { close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const server = await startServer(temp, { feeds, variant: 'batch-1-rss' });
  t.after(() => server.stop());

  await fetchNewsAs(server);
  assert.match(server.logs.text, /SYNTH-FEED-PASS/,
    'batch 1 should have logged the feed password; if not, the test above is not testing the fix');
});

test('counterfactual: batch 1B\'s lines print Codex\'s label, path and query-name markers', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-1b-cf-'));
  const { feeds, close } = await failingFeeds();
  t.after(() => { close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const server = await startServer(temp, { feeds, variant: 'batch-1b' });
  t.after(() => server.stop());

  await legacyCallWithMarkers(server);
  await fetchNewsAs(server);
  const out = server.logs.text;
  // If any of these fails, the fixtures no longer reproduce 1B and the
  // integration tests above stop proving anything.
  assert.match(out, /SYNTH-PATH-MARKER/, '1B printed the request path');
  assert.match(out, /SYNTH-QUERYNAME-MARKER/, '1B printed unrecognised query parameter names');
  assert.match(out, /"SYNTH-LABEL-MARKER"/, '1B printed the feed label');
  // And 1B's fixes to batch 1 still held: no query VALUE or password.
  assert.ok(!out.includes(server.token));
  assert.doesNotMatch(out, /SYNTH-FEED-PASS|SYNTH-FEED-KEY|SYNTH-QUERY-TOKEN/);
});
