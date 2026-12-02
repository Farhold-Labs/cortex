'use strict';

// Credentials stay out of logs (CORTEX-SEC-001, v2.179.1; batch 1B).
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
// [SECURITY] Counterfactuals, in disposable server copies:
//   - the pre-batch-1 deprecation line (`${req.originalUrl}`) leaks the token;
//   - the batch 1 RSS line, with batch 1's helper (tests/fixtures/
//     log-redaction/batch1-redact.mjs, verbatim from e4c6216), leaks the
//     feed's userinfo password.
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

test('structured log fields', async (t) => {
  await t.test('urlOrigin keeps scheme, host and port, nothing else', () => {
    assert.equal(fields.urlOrigin(USERINFO_URL), 'https://feeds.example');
    assert.equal(fields.urlOrigin('http://127.0.0.1:8080/feeds/SYNTH-PATH-KEY/rss?apikey=SYNTH-KEY#x'), 'http://127.0.0.1:8080');
    assert.equal(fields.urlOrigin('not a url'), '(unparseable URL)');
    assert.equal(fields.urlOrigin(undefined), '(unparseable URL)');
  });
  await t.test('errorKind: class and code, never the message', () => {
    assert.equal(fields.errorKind(Object.assign(new TypeError('fetch failed: https://u:SYNTH@h/'), { cause: { code: 'ECONNREFUSED' } })), 'TypeError ECONNREFUSED');
    assert.equal(fields.errorKind(new TypeError(`Request cannot be constructed from a URL that includes credentials: ${USERINFO_URL}`)), 'TypeError');
    assert.equal(fields.errorKind(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'TimeoutError');
    assert.equal(fields.errorKind(Object.assign(new Error('x'), { name: 'Bad name with spaces', code: 'not a code!' })), 'Error');
    assert.equal(fields.errorKind(null), 'Error');
    assert.equal(fields.errorKind('a string thrown'), 'Error');
  });
  await t.test('requestForLog: method, path and parameter names, no values', () => {
    const req = { method: 'POST', baseUrl: '', path: '/api/messages', query: { token: 'SYNTH-TOKEN', client: 'old-app', 'we ird\nname': 'x' } };
    assert.equal(fields.requestForLog(req), 'POST /api/messages [query: token, client, +1 other]');
    assert.equal(fields.requestForLog({ method: 'GET', path: `/api/media/${FAKE_JWT}`, query: {} }), 'GET /api/media/[REDACTED]');
    assert.equal(fields.requestForLog({}), 'UNKNOWN /');
  });
  await t.test('urlHasCredentials says so without saying what they are', () => {
    assert.equal(fields.urlHasCredentials(USERINFO_URL), true);
    assert.equal(fields.urlHasCredentials('https://feeds.example/rss?apikey=x'), false);
    assert.equal(fields.urlHasCredentials('nonsense'), false);
  });
  await t.test('safeLabel: one line, bounded, scrubbed', () => {
    assert.equal(fields.safeLabel('Playbill\nFAKE LINE'), 'Playbill FAKE LINE');
    assert.equal(fields.safeLabel('x'.repeat(100)).length, 60);
    assert.equal(fields.safeLabel(`feed ${USERINFO_URL}`), 'feed https://[REDACTED]@feeds.example/rss');
    assert.equal(fields.safeLabel(''), null);
    assert.equal(fields.safeLabel(7), null);
  });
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
 *   'batch-1-rss'      the RSS catch is batch 1's line, with batch 1's helper.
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
  db.createUser({ id: 'writer', handle: 'writer', email: 'writer@example.test', passwordHash: serverRequire('bcryptjs').hashSync(password, 4), displayName: 'Writer' });
  const wave = db.createWave({ title: 'Legacy', createdBy: 'writer', privacy: 'private' });
  if (feeds.length) db.updateCrawlConfig({ newsEnabled: true, newsSources: feeds });
  db.db.close();

  let source = fs.readFileSync(path.join(serverDir, 'server.js'), 'utf8');
  const swap = (from, to) => {
    assert.ok(source.includes(from), `could not find ${from.slice(0, 60)} to undo`);
    source = source.replace(from, to);
  };
  if (variant === 'pre-batch-1') {
    swap('${requestForLog(req)}', '${req.originalUrl}');
  }
  if (variant === 'batch-1-rss') {
    fs.copyFileSync(BATCH1_REDACT, path.join(serverDir, 'lib/redact-batch1.js'));
    const current = source.match(/ {6}console\.error\(`RSS feed error: [^\n]*\n/);
    assert.ok(current, 'could not find the RSS log line to undo');
    swap(current[0], '      console.error(`RSS feed error (${redactUrl(src.url)}):`, redactSecrets(err.message));\n');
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

  await t.test('the warning is still logged: method, route, parameter names, caller', () => {
    const line = server.logs.text.split('\n').find(l => l.includes('DEPRECATED'));
    assert.ok(line, 'the deprecation warning is still diagnostic information worth having');
    assert.match(line, /DEPRECATED: POST \/api\/messages \[query: token, client, next\] called by user writer$/);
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
  assert.equal(res.status, 201);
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
    { type: 'rss', name: 'Path-key feed', url: `http://127.0.0.1:${refused}/feeds/SYNTH-PATH-KEY/rss?next=${ENCODED_URL}` },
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
  const server = await startServer(temp, { feeds });
  t.after(() => { server.stop(); close(); fs.rmSync(temp, { recursive: true, force: true }); });

  const res = await fetchNewsAs(server);
  const lines = server.logs.text.split('\n').filter(l => l.includes('RSS feed error'));
  // Recorded in the test output (they are shown below to hold no secret).
  if (!SECRET.test(lines.join('\n'))) for (const l of lines) t.diagnostic(l);

  await t.test('the news endpoint still answers', () => assert.equal(res.status, 200));

  await t.test('each failure is still diagnosable: which feed, where, what kind of failure', () => {
    assert.equal(lines.length, 3, server.logs.text.slice(-3000));
    assert.ok(lines.some(l => l.includes(`RSS feed error: "Userinfo feed" at http://127.0.0.1:${ports.refused}: TypeError (the URL contains a user name or password, which fetch refuses)`)), lines.join('\n'));
    assert.ok(lines.some(l => l.includes(`RSS feed error: "Path-key feed" at http://127.0.0.1:${ports.refused}: TypeError ECONNREFUSED`)), lines.join('\n'));
    assert.ok(lines.some(l => new RegExp(`RSS feed error: "Hang-up feed" at http://127\\.0\\.0\\.1:${ports.hangUp}: TypeError [A-Z_]+`).test(l)), lines.join('\n'));
  });

  await t.test('no secret from any feed URL appears anywhere in the output', () => {
    assert.doesNotMatch(server.logs.text, SECRET);
    assert.ok(!server.logs.text.includes('feed-user'), 'userinfo user name');
  });
});

test('counterfactual: batch 1\'s RSS line leaks the userinfo password', { timeout: 60000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-redaction-rss-cf-'));
  const { feeds, close } = await failingFeeds();
  const server = await startServer(temp, { feeds, variant: 'batch-1-rss' });
  t.after(() => { server.stop(); close(); fs.rmSync(temp, { recursive: true, force: true }); });

  await fetchNewsAs(server);
  assert.match(server.logs.text, /SYNTH-FEED-PASS/,
    'batch 1 should have logged the feed password; if not, the test above is not testing the fix');
});
