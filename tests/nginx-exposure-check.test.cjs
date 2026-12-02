'use strict';

// The revised read-only nginx check for CORTEX-SEC-006 (batch 1B):
// docs/audits/claude/independent-review/06A-nginx-exposure-check.sh.
//
// Codex's verification of batch 1 found the original commands (06, steps 1-7)
// could print configuration and script lines, mistook request-shaped text in
// other fields for requests, missed differently cased or encoded names, could
// not tell a failed search from zero, and described a decoded expiry as if it
// meant a live session. The script replaces them. This runs it against
// synthetic logs only (every credential below is made up) and checks that:
//   - nothing secret, and no log or configuration line, reaches the output;
//   - the counts are right, including encoded, upper-case, referer-only,
//     malformed and binary lines, a rotated .gz, a corrupt .gz, an unreadable
//     file and a path named only in the configuration;
//   - expiry is reported as a CLAIM, with malformed tokens counted, not hidden;
//   - it behaves the same under gawk and mawk (Ubuntu's default awk).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'docs/audits/claude/independent-review/06A-nginx-exposure-check.sh');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const jwt = (exp) => `${b64({ alg: 'HS256' })}.${b64({ userId: 'synthetic', exp })}.U1lOVEgtU0lH`;
const FUTURE = jwt(now + 3600);
const PAST = jwt(now - 3600);
const PAST_ROTATED = jwt(now - 7200);
const MALFORMED = 'eyJhYmMiOjF9.enp6enp6.eXk';
const SECRETS = [FUTURE, PAST, PAST_ROTATED, MALFORMED, 'SYNTH'];

const line = (req, { status = 200, referer = '-', ua = 'Mozilla/5.0' } = {}) =>
  `203.0.113.5 - - [02/Dec/2026:10:00:00 +0000] "${req}" ${status} 512 "${referer}" "${ua}"`;

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-'));
  const logs = path.join(dir, 'nginx');
  const extra = path.join(dir, 'elsewhere');
  fs.mkdirSync(logs);
  fs.mkdirSync(extra);
  fs.writeFileSync(path.join(logs, 'access.log'), [
    line(`GET /api/plex/hls/sess1/index.m3u8?token=${FUTURE} HTTP/1.1`),
    line(`GET /api/plex/hls/sess1/seg1.ts?token=${FUTURE} HTTP/1.1`),           // same token again
    line('GET /api/jellyfin/thumb/abc?TOKEN=SYNTH-OPAQUE&w=200 HTTP/1.1'),       // upper case, opaque
    line('GET /api/redirect?next=https%3A%2F%2Fx%2Fcb%3Ftoken%3DSYNTH-ENC HTTP/1.1'), // encoded
    line(`GET /api/media/x?token=${PAST} HTTP/1.1`),
    line('GET /index.html HTTP/1.1', { referer: 'https://elsewhere.example/?token=SYNTH-REF' }),
    line('GET / HTTP/1.1', { ua: 'Bot GET /api/x?token=SYNTH-UA HTTP/1.1' }),   // request-shaped text in UA
    line('GET /static/v2.179.1/app.js HTTP/1.1'),                               // dotted path, nothing secret
    'garbage line with token=SYNTH-GARBAGE and no format',
    '\u0000\u0001ÿþ binary junk ?token=SYNTH-BINARY',
    line(`GET /api/media/y?token=${MALFORMED} HTTP/1.1`),
    line(`POST /api/messages?token=${FUTURE}&client=old HTTP/1.1`, { status: 201 }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(logs, 'access.log.1.gz'), zlib.gzipSync(line(`GET /api/plex/hls/s0/seg9.ts?token=${PAST_ROTATED} HTTP/1.1`) + '\n'));
  fs.writeFileSync(path.join(logs, 'access.log.2.gz'), zlib.gzipSync('x'.repeat(1000)).subarray(0, 20)); // corrupt
  fs.writeFileSync(path.join(logs, 'error.log'), [
    `2026/12/02 10:00:00 [error] 1#1: *45 upstream timed out (110: Connection timed out) while reading response header from upstream, client: 203.0.113.5, server: cortex.example, request: "GET /api/plex/hls/s/seg2.ts?token=${FUTURE} HTTP/1.1", upstream: "http://127.0.0.1:3001/api/plex/hls/s/seg2.ts?token=${FUTURE}", host: "cortex.example"`,
    '2026/12/02 10:00:01 [notice] 1#1: signal process started',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(logs, 'access-locked.log'), line('GET /api/x?token=SYNTH-LOCKED HTTP/1.1') + '\n', { mode: 0o000 });
  fs.writeFileSync(path.join(extra, 'api-access.log'), line(`GET /api/jellyfin/stream/1?api_key=SYNTH-EXTRA HTTP/1.1`) + '\n');

  const config = path.join(dir, 'nginx-T.txt');
  fs.writeFileSync(config, `# configuration file /etc/nginx/nginx.conf:
http {
    log_format main '$remote_addr [$time_local] "$request" $status '
                    '"$http_referer" "$http_user_agent"';
    log_format cortex_noquery '$remote_addr [$time_local] "$request_method $uri $server_protocol" $status';
    access_log ${logs}/access.log;
    error_log ${logs}/error.log;   # trailing comment with SYNTH-COMMENT
    server {
        location /api/ { access_log ${extra}/api-access.log main; }
        access_log syslog:server=10.0.0.1 main;
        auth_basic_user_file /etc/nginx/SYNTH-htpasswd;
    }
}
`);
  return { dir, logs, extra, config };
}

for (const awk of ['gawk', 'mawk']) {
  const have = spawnSync('sh', ['-c', `command -v ${awk}`]).status === 0;
  test(`the 06A nginx check (${awk})`, { skip: (!have && `${awk} not installed`) || (process.platform === 'win32' && 'needs bash') }, async (t) => {
    const fx = fixture();
    t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: fx.dir, AWK: awk, LOG_DIR: fx.logs, NGINX_T_FILE: fx.config, SKIP_HOST_CHECKS: '1', PM2_LOG_DIR: path.join(fx.dir, 'pm2') },
    });
    const out = r.stdout + r.stderr;
    const block = (file) => {
      const at = out.indexOf(`  ${file}\n`);
      assert.ok(at >= 0, `no block for ${file}:\n${out}`);
      return out.slice(at, out.indexOf('\n  /', at + 3) > 0 ? out.indexOf('\n  /', at + 3) : out.indexOf('\n==', at));
    };

    await t.test('it finishes', () => assert.equal(r.status, 0, out));

    await t.test('no credential, log line or configuration line reaches the output', () => {
      for (const s of SECRETS) assert.ok(!out.includes(s), `printed ${s.slice(0, 12)}…:\n${out}`);
      assert.doesNotMatch(out, /203\.0\.113\.5|Mozilla|upstream timed out|htpasswd|remote_addr|10\.0\.0\.1/);
    });

    await t.test('configuration: presence and counts only', () => {
      assert.match(out, /log_format main\s+query-bearing or client-supplied fields: \$request \$http_referer \$http_user_agent/);
      assert.match(out, /log_format cortex_noquery\s+query-bearing or client-supplied fields: none/);
      assert.match(out, /access_log directives: 2 to files, 1 to syslog, 0 off/);
    });

    await t.test('access log: every kind of line counted correctly', () => {
      const b = block(path.join(fx.logs, 'access.log'));
      assert.match(b, /lines: 12 {3}request field parsed: 10 {3}unparsed: 2/, b);
      assert.match(b, /credential-named parameter: 7 {2}\(JWT-shaped: 5, other value: 1, percent-encoded: 1\)/, b);
      assert.match(b, /outside the request field \(Referer etc\.\): 3/, b);
    });

    await t.test('rotated, corrupt, unreadable and configured-elsewhere files', () => {
      assert.match(block(path.join(fx.logs, 'access.log.1.gz')), /JWT-shaped: 1,/);
      assert.match(block(path.join(fx.logs, 'access.log.2.gz')), /status: DECOMPRESS FAILED/);
      if (process.getuid && process.getuid() !== 0) {
        assert.match(block(path.join(fx.logs, 'access-locked.log')), /status: UNREADABLE \(not scanned; not 0\)/);
      }
      assert.match(block(path.join(fx.extra, 'api-access.log')), /other value: 1,/);
    });

    await t.test('error log: the request field only, not the upstream field', () => {
      const b = block(path.join(fx.logs, 'error.log'));
      assert.match(b, /lines: 2 {3}request field parsed: 1 .*error lines without a request: 1/, b);
      assert.match(b, /credential-named parameter: 1 {2}\(JWT-shaped: 1,/, b);
    });

    await t.test('routes are buckets, with dotted and other paths never printed', () => {
      assert.match(out, /\/api\/plex\/hls\/\* +4/);
      assert.match(out, /\/api\/media\/\* +2/);
      assert.match(out, /\/api\/messages\* \(deprecated\) +1/);
      assert.doesNotMatch(out, /v2\.179\.1|sess1|redirect/);
    });

    await t.test('expiry is a claim, malformed values are counted', () => {
      assert.match(out, /signature, issuer, purpose and revocation are NOT checked/);
      assert.match(out, /distinct JWT-shaped strings: +4/);
      assert.match(out, /with a future CLAIMED expiry: +1/);
      assert.match(out, /with a past claimed expiry: +2/);
      assert.match(out, /not decodable \(malformed\): +1/);
    });
  });
}

test('the 06A check with nothing to scan says so instead of reporting 0', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-empty-'));
  try {
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, LOG_DIR: path.join(dir, 'none'), NGINX_T_FILE: path.join(dir, 'missing'), SKIP_HOST_CHECKS: '1' },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /could not read the configuration/);
    assert.match(r.stdout, /Nothing scanned: this is NOT the same as 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
