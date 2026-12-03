'use strict';

// The read-only nginx and PM2 check for CORTEX-SEC-006:
// docs/audits/claude/independent-review/06C-nginx-exposure-check.sh (batch
// 1D), which supersedes 06B (batch 1C) and 06A (batch 1B), both kept
// unchanged as the record.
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
//
// Batch 1C (Codex's verification of 1B): 06A's PM2 section threw away gzip's
// errors and printed grep's counts, so a corrupt PM2 archive read as
// "DEPRECATED warnings 0, JWT-shaped strings 0" followed by "Done". 06B gives
// every file, nginx and PM2, a read status (read in full, unreadable, corrupt,
// truncated, not a file, failed) and ends with a COMPLETE/INCOMPLETE verdict.
// The counterfactual below runs 06A on Codex's case and shows the false zero.
//
// Batch 1D (Codex's verification of 1C): 06B read every file with
// `gzip -cdf`, and -f makes gzip pass input it does not recognise straight
// through. A .gz whose magic bytes were damaged was therefore "read in full"
// as text, with zero matches and a COMPLETE verdict. 06C picks one reader per
// file before reading (strict `gzip -cd` for .gz names and gzip content,
// `cat` for plain logs, none for other compression formats) and never falls
// back to text. The counterfactual runs 06B on Codex's damaged-header case.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'docs/audits/claude/independent-review/06C-nginx-exposure-check.sh');
const SCRIPT_06B = path.join(__dirname, '..', 'docs/audits/claude/independent-review/06B-nginx-exposure-check.sh');
const SCRIPT_06A = path.join(__dirname, '..', 'docs/audits/claude/independent-review/06A-nginx-exposure-check.sh');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const jwt = (exp) => `${b64({ alg: 'HS256' })}.${b64({ userId: 'synthetic', exp })}.U1lOVEgtU0lH`;
const FUTURE = jwt(now + 3600);
const PAST = jwt(now - 3600);
const PAST_ROTATED = jwt(now - 7200);
const MALFORMED = 'eyJhYmMiOjF9.enp6enp6.eXk';
const SECRETS = [FUTURE, PAST, PAST_ROTATED, MALFORMED, 'SYNTH'];

// Damaged gzip archives, each failing in a different way (synthetic).
const gz = (text) => zlib.gzipSync(text);
const truncated = (text) => { const g = gz(text); return g.subarray(0, g.length - 30); };
const crcCorrupt = (text) => { const g = Buffer.from(gz(text)); g[g.length - 6] ^= 0xff; return g; };
const formatCorrupt = (text) => { const g = Buffer.from(gz(text)); for (let i = 12; i < 20; i++) g[i] ^= 0x5a; return g; };
// Codex's 1C counterexample: the first two bytes (the gzip magic) replaced by "XX".
const badMagic = (text) => { const g = Buffer.from(gz(text)); g.write('XX', 0, 'latin1'); return g; };
const PM2_TEXT = `⚠️ DEPRECATED: POST /api/messages [query: token] called by user u\nGET /x?token=${'eyJhbGciOiJIUzI1NiJ9'}.eyJleHAiOjF9.c2ln\n`.repeat(40);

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
  fs.writeFileSync(path.join(logs, 'access.log.2.gz'), zlib.gzipSync('x'.repeat(1000)).subarray(0, 20)); // cut off in the header
  fs.writeFileSync(path.join(logs, 'access.log.3.gz'), crcCorrupt(line('GET /api/media/z?token=SYNTH-CRC HTTP/1.1') + '\n'));
  fs.mkdirSync(path.join(logs, 'old'));                                                                 // not a regular file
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
  const pm2 = path.join(dir, 'pm2');
  fs.mkdirSync(pm2);
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log'), PM2_TEXT);
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.1.gz'), gz(PM2_TEXT));
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.2.gz'), crcCorrupt(PM2_TEXT));
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.3.gz'), truncated(PM2_TEXT));
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.4.gz'), formatCorrupt(PM2_TEXT));
  fs.writeFileSync(path.join(pm2, 'cortex-api-error.log'), 'nothing to see\n');
  return { dir, logs, extra, config, pm2 };
}

const run = (script, env) => spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: process.env.PATH, SKIP_HOST_CHECKS: '1', ...env } });

for (const awk of ['gawk', 'mawk']) {
  const have = spawnSync('sh', ['-c', `command -v ${awk}`]).status === 0;
  test(`the 06C nginx and PM2 check (${awk})`, { skip: (!have && `${awk} not installed`) || (process.platform === 'win32' && 'needs bash') }, async (t) => {
    const fx = fixture();
    t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
    const r = run(SCRIPT, { HOME: fx.dir, AWK: awk, LOG_DIR: fx.logs, NGINX_T_FILE: fx.config, PM2_LOG_DIR: fx.pm2 });
    const out = r.stdout + r.stderr;
    const block = (file) => {
      const at = out.indexOf(`  ${file}\n`);
      assert.ok(at >= 0, `no block for ${file}:\n${out}`);
      const ends = ['\n  /', '\n\n', '\n=='].map(e => out.indexOf(e, at + 3)).filter(i => i > 0);
      return out.slice(at, Math.min(...ends));
    };

    await t.test('it finishes', () => assert.equal(r.status, 0, out));

    await t.test('no credential, log line or configuration line reaches the output', () => {
      for (const s of SECRETS) assert.ok(!out.includes(s), `printed ${s.slice(0, 12)}…:\n${out}`);
      assert.doesNotMatch(out, /unexpected end of file|crc error|format violated|gzip:/, 'gzip error text is classified, never printed');
      assert.doesNotMatch(out, /203\.0\.113\.5|Mozilla|upstream timed out|htpasswd|remote_addr|10\.0\.0\.1/);
    });

    await t.test('configuration: presence and counts only', () => {
      assert.match(out, /log_format main\s+query-bearing or client-supplied fields: \$request \$http_referer \$http_user_agent/);
      // 06B and 06C also flag $uri: no query, but a caller still chooses path segments (Codex, 1B).
      assert.match(out, /log_format cortex_noquery\s+query-bearing or client-supplied fields: \$uri\(path segments\)\n/);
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
      assert.match(block(path.join(fx.logs, 'access.log.1.gz')), /status: read in full/);
      assert.match(block(path.join(fx.logs, 'access.log.2.gz')), /status: TRUNCATED ARCHIVE: read only in part; counts are a lower bound/);
      assert.match(block(path.join(fx.logs, 'access.log.2.gz')), /at least 0 matching line\(s\) in the part that was read; NOT a complete count/);
      assert.match(block(path.join(fx.logs, 'access.log.3.gz')), /status: CORRUPT ARCHIVE/);
      assert.doesNotMatch(block(path.join(fx.logs, 'access.log.3.gz')), /zero matches/);
      assert.match(block(path.join(fx.logs, 'old')), /status: NOT A REGULAR FILE: not scanned/);
      if (process.getuid && process.getuid() !== 0) {
        assert.match(block(path.join(fx.logs, 'access-locked.log')), /status: UNREADABLE: not scanned; this is not 0/);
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
      assert.match(out, /\/api\/media\/\* +3/, 'two in access.log, one in what was read of the CRC-corrupt archive');
      assert.match(out, /\/api\/messages\* \(deprecated\) +1/);
      assert.doesNotMatch(out, /v2\.179\.1|sess1|redirect/);
    });

    await t.test('PM2: each archive failure is named, never a zero', () => {
      const n = (s) => PM2_TEXT.split('\n').filter(l => l.includes(s)).length;
      assert.match(block(path.join(fx.pm2, 'cortex-api-out.log')), new RegExp(`status: read in full[\\s\\S]*DEPRECATED warnings: ${n('DEPRECATED')} {3}lines with JWT-shaped strings: ${n('eyJ')}[\\s\\S]*result: ${2 * 40} matching`));
      assert.match(block(path.join(fx.pm2, 'cortex-api-out.log.1.gz')), /status: read in full/);
      assert.match(block(path.join(fx.pm2, 'cortex-api-out.log.2.gz')), /status: CORRUPT ARCHIVE[\s\S]*NOT a complete count/);
      assert.match(block(path.join(fx.pm2, 'cortex-api-out.log.3.gz')), /status: TRUNCATED ARCHIVE[\s\S]*NOT a complete count/);
      assert.match(block(path.join(fx.pm2, 'cortex-api-out.log.4.gz')), /status: CORRUPT ARCHIVE[\s\S]*NOT a complete count/);
      assert.match(block(path.join(fx.pm2, 'cortex-api-error.log')), /result: zero matches \(file read in full\)/);
      assert.match(out, /PM2 logs: 6 file\(s\): 3 read in full \(2 with matches, 1 with zero matches\); 0 unreadable; 2 corrupt archive\(s\); 1 truncated archive\(s\); 0 not a regular file; 0 unsupported compression; 0 failed or incomplete/);
    });

    await t.test('the verdict: INCOMPLETE, with every reason', () => {
      const verdict = out.slice(out.indexOf('== 8. Result =='));
      assert.match(verdict, /INSPECTION INCOMPLETE\. Counts above are LOWER BOUNDS; a zero is not proof of absence\./);
      const unread = process.getuid && process.getuid() !== 0 ? 4 : 3;
      assert.match(verdict, new RegExp(`nginx logs: ${unread} of 8 file\\(s\\) not read in full`));
      assert.match(verdict, /PM2 logs: 3 of 6 file\(s\) not read in full/);
      assert.doesNotMatch(out, /INSPECTION COMPLETE/);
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

test('the 06C check with nothing to scan says so, and the verdict is INCOMPLETE', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-empty-'));
  try {
    const r = run(SCRIPT, { HOME: dir, LOG_DIR: path.join(dir, 'none'), NGINX_T_FILE: path.join(dir, 'missing') });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /could not read the configuration/);
    assert.match(r.stdout, /Nothing scanned: this is NOT the same as 0/);
    assert.match(r.stdout, /INSPECTION INCOMPLETE/);
    assert.match(r.stdout, /- the nginx configuration could not be read/);
    assert.match(r.stdout, /- nginx logs: nothing scanned/);
    assert.match(r.stdout, /- PM2 logs: nothing scanned/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Codex's 1B counterexample: one PM2 log, a corrupt archive (synthetic). */
function corruptPm2Only() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-pm2-'));
  const pm2 = path.join(dir, 'pm2');
  fs.mkdirSync(pm2);
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.1.gz'), formatCorrupt(PM2_TEXT));
  return { dir, env: { HOME: dir, LOG_DIR: path.join(dir, 'none'), NGINX_T_FILE: path.join(dir, 'missing'), PM2_LOG_DIR: pm2 } };
}

test('Codex 1B: a corrupt PM2 archive is reported as corrupt, not as zero', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const fx = corruptPm2Only();
  try {
    const r = run(SCRIPT, fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cortex-api-out\.log\.1\.gz\n {4}status: CORRUPT ARCHIVE: read only in part, if at all; counts are a lower bound/);
    assert.match(r.stdout, /at least 0 matching line\(s\) in the part that was read; NOT a complete count/);
    assert.doesNotMatch(r.stdout, /result: zero matches/);
    assert.match(r.stdout, /PM2 logs: 1 file\(s\): 0 read in full \(0 with matches, 0 with zero matches\); 0 unreadable; 1 corrupt archive/);
    assert.match(r.stdout, /PM2 logs: 1 of 1 file\(s\) not read in full/);
    assert.match(r.stdout, /INSPECTION INCOMPLETE/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('counterfactual: 06A reports Codex\'s corrupt PM2 archive as zero and finishes as if complete', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  // 06A is kept unchanged as the record. If this fails, it no longer
  // reproduces the false zero and the test above stops proving anything.
  const fx = corruptPm2Only();
  try {
    const r = run(SCRIPT_06A, fx.env);
    assert.match(r.stdout, /cortex-api-out\.log\.1\.gz: DEPRECATED warnings 0, JWT-shaped strings 0/);
    assert.match(r.stdout, /Done\. Share this output as is/);
    assert.doesNotMatch(r.stdout, /CORRUPT|DECOMPRESS|INCOMPLETE/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('a run where everything is read in full says COMPLETE, and a zero is a zero', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-clean-'));
  try {
    const logs = path.join(dir, 'nginx');
    const pm2 = path.join(dir, 'pm2');
    fs.mkdirSync(logs); fs.mkdirSync(pm2);
    fs.writeFileSync(path.join(logs, 'access.log'), line('GET /index.html HTTP/1.1') + '\n');
    fs.writeFileSync(path.join(logs, 'access.log.1.gz'), gz(line('GET / HTTP/1.1') + '\n'));
    fs.writeFileSync(path.join(pm2, 'cortex-api-out.log'), 'started\n');
    fs.writeFileSync(path.join(dir, 'nginx-T.txt'), `http { access_log ${logs}/access.log; }\n`);
    const r = run(SCRIPT, { HOME: dir, LOG_DIR: logs, NGINX_T_FILE: path.join(dir, 'nginx-T.txt'), PM2_LOG_DIR: pm2 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((r.stdout.match(/result: zero matches \(file read in full\)/g) || []).length, 3, r.stdout);
    assert.match(r.stdout, /nginx logs: 2 file\(s\): 2 read in full \(0 with matches, 2 with zero matches\)/);
    assert.match(r.stdout, /INSPECTION COMPLETE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a counting step that fails is reported as INCOMPLETE, never as zero', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const fx = corruptPm2Only();
  try {
    fs.writeFileSync(path.join(fx.env.PM2_LOG_DIR, 'cortex-api-out.log'), PM2_TEXT);
    // `false` stands in for an awk that dies: nothing is counted.
    const r = run(SCRIPT, { ...fx.env, AWK: 'false' });
    assert.match(r.stdout, /PM2 logs: the counting step did not finish/);
    assert.match(r.stdout, /INSPECTION INCOMPLETE/);
    assert.doesNotMatch(r.stdout, /result: zero matches|INSPECTION COMPLETE/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Batch 1D: one reader per file, chosen before reading; no fallback to text.

/** Codex's 1C counterexample, exactly: a clean nginx log and config, and one
 * PM2 archive of "DEPRECATED synthetic\n" whose first two bytes are "XX". */
function damagedHeaderOnly() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-magic-'));
  const logs = path.join(dir, 'nginx');
  const pm2 = path.join(dir, 'pm2');
  fs.mkdirSync(logs); fs.mkdirSync(pm2);
  fs.writeFileSync(path.join(logs, 'access.log'), line('GET / HTTP/1.1') + '\n');
  fs.writeFileSync(path.join(dir, 'nginx-T.txt'), `http { access_log ${logs}/access.log; }\n`);
  fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.1.gz'), badMagic('DEPRECATED synthetic\n'));
  return { dir, env: { HOME: dir, LOG_DIR: logs, NGINX_T_FILE: path.join(dir, 'nginx-T.txt'), PM2_LOG_DIR: pm2 } };
}

test('Codex 1C: a .gz with damaged magic bytes is a corrupt archive, never plain text', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const fx = damagedHeaderOnly();
  try {
    const r = run(SCRIPT, fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cortex-api-out\.log\.1\.gz\n {4}status: CORRUPT ARCHIVE: read only in part, if at all; counts are a lower bound/);
    assert.match(r.stdout, /lines: 0 {3}DEPRECATED warnings: 0/, 'nothing of the archive was read as text');
    assert.match(r.stdout, /at least 0 matching line\(s\) in the part that was read; NOT a complete count/);
    assert.match(r.stdout, /PM2 logs: 1 file\(s\): 0 read in full \(0 with matches, 0 with zero matches\); 0 unreadable; 1 corrupt archive/);
    assert.match(r.stdout, /- PM2 logs: 1 of 1 file\(s\) not read in full/);
    assert.match(r.stdout, /INSPECTION INCOMPLETE/);
    assert.doesNotMatch(r.stdout, /INSPECTION COMPLETE|PM2[^\n]*result: zero matches|not in gzip format|gzip:/);
    assert.equal(r.stderr, '');
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('counterfactual: 06B reads Codex\'s damaged-header archive as text and says COMPLETE', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  // 06B is kept unchanged as the record. If this fails, it no longer
  // reproduces the false COMPLETE and the test above stops proving anything.
  const fx = damagedHeaderOnly();
  try {
    const r = run(SCRIPT_06B, fx.env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cortex-api-out\.log\.1\.gz\n {4}status: read in full/);
    assert.match(r.stdout, /PM2 logs: 1 file\(s\): 1 read in full \(0 with matches, 1 with zero matches\)/);
    assert.match(r.stdout, /INSPECTION COMPLETE/);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

for (const awk of ['gawk', 'mawk']) {
  const have = spawnSync('sh', ['-c', `command -v ${awk}`]).status === 0;
  test(`06C readers: damaged headers, gzip without .gz, other compression, plain logs (${awk})`, { skip: (!have && `${awk} not installed`) || (process.platform === 'win32' && 'needs bash') }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nginx-check-readers-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const logs = path.join(dir, 'nginx');
    const pm2 = path.join(dir, 'pm2');
    fs.mkdirSync(logs); fs.mkdirSync(pm2);
    const tokenLine = line(`GET /api/media/q?token=${FUTURE} HTTP/1.1`) + '\n';
    // nginx
    fs.writeFileSync(path.join(logs, 'access.log'), tokenLine);                               // plain
    fs.writeFileSync(path.join(logs, 'access.log.1.gz'), gz(tokenLine));                      // intact gzip
    fs.writeFileSync(path.join(logs, 'access.log.2.gz'), badMagic(tokenLine));                // damaged magic
    fs.writeFileSync(path.join(logs, 'access.log.3.GZ'), badMagic(tokenLine));                // damaged magic, upper-case suffix
    fs.writeFileSync(path.join(logs, 'access.log.4.gz'), Buffer.concat([gz(tokenLine), Buffer.from('SYNTH-TRAILING')])); // trailing garbage
    fs.writeFileSync(path.join(logs, 'access.log.5.gz'), Buffer.concat([gz(tokenLine), gz(tokenLine)]));               // two members
    fs.writeFileSync(path.join(logs, 'access.log.6'), gz(tokenLine));                         // gzip without a .gz name
    fs.writeFileSync(path.join(logs, 'access.log.7.xz'), Buffer.from('\xfd7zXZ\x00SYNTH-XZ', 'latin1'));   // another format, by name
    fs.writeFileSync(path.join(logs, 'access.log.8'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x53, 0x59]));  // zstd, by content
    fs.writeFileSync(path.join(dir, 'nginx-T.txt'), `http { access_log ${logs}/access.log; }\n`);
    // PM2
    fs.writeFileSync(path.join(pm2, 'cortex-api-out.log'), PM2_TEXT);                         // plain
    fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.1.gz'), gz(PM2_TEXT));                // intact gzip
    fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.2.gz'), badMagic(PM2_TEXT));          // damaged magic
    fs.writeFileSync(path.join(pm2, 'cortex-api-out.log.3.bz2'), Buffer.from('BZh9SYNTH-BZ')); // another format

    const r = run(SCRIPT, { HOME: dir, AWK: awk, LOG_DIR: logs, NGINX_T_FILE: path.join(dir, 'nginx-T.txt'), PM2_LOG_DIR: pm2 });
    const out = r.stdout + r.stderr;
    const block = (file) => {
      const at = out.indexOf(`  ${file}\n`);
      assert.ok(at >= 0, `no block for ${file}:\n${out}`);
      const ends = ['\n  /', '\n\n', '\n=='].map(e => out.indexOf(e, at + 3)).filter(i => i > 0);
      return out.slice(at, Math.min(...ends));
    };
    const ok1 = /status: read in full[\s\S]*lines: 1 [\s\S]*JWT-shaped: 1,[\s\S]*result: 1 matching line/;
    const pmOk = new RegExp(`status: read in full[\\s\\S]*result: ${2 * 40} matching line`);

    await t.test('it finishes, and prints no credential, log text or gzip error', () => {
      assert.equal(r.status, 0, out);
      for (const s of [...SECRETS, 'SYNTH-TRAILING', 'SYNTH-XZ', 'SYNTH-BZ']) assert.ok(!out.includes(s), `printed ${s.slice(0, 12)}…`);
      assert.doesNotMatch(out, /gzip:|not in gzip format|trailing garbage|203\.0\.113\.5/);
    });

    await t.test('legitimate archives and plain logs are still read in full', () => {
      assert.match(block(path.join(logs, 'access.log')), ok1);
      assert.match(block(path.join(logs, 'access.log.1.gz')), ok1);
      assert.match(block(path.join(logs, 'access.log.5.gz')), /status: read in full[\s\S]*lines: 2 [\s\S]*result: 2 matching line/);
      assert.match(block(path.join(logs, 'access.log.6')), ok1, 'gzip content without a .gz name is decompressed, not read as bytes');
      assert.match(block(path.join(pm2, 'cortex-api-out.log')), pmOk);
      assert.match(block(path.join(pm2, 'cortex-api-out.log.1.gz')), pmOk);
    });

    await t.test('damaged magic bytes, in any case of suffix, are corrupt and nothing is read as text', () => {
      for (const f of [path.join(logs, 'access.log.2.gz'), path.join(logs, 'access.log.3.GZ'), path.join(pm2, 'cortex-api-out.log.2.gz')]) {
        const b = block(f);
        assert.match(b, /status: CORRUPT ARCHIVE/, b);
        assert.match(b, /lines: 0 /, b);
        assert.match(b, /NOT a complete count/, b);
        assert.doesNotMatch(b, /zero matches/, b);
      }
    });

    await t.test('trailing garbage after an archive is not a clean read', () => {
      const b = block(path.join(logs, 'access.log.4.gz'));
      assert.match(b, /status: CORRUPT ARCHIVE/, b);
      assert.match(b, /at least 1 matching line\(s\) in the part that was read; NOT a complete count/, b);
    });

    await t.test('other compression formats are not read, and are not zero', () => {
      for (const f of [path.join(logs, 'access.log.7.xz'), path.join(logs, 'access.log.8'), path.join(pm2, 'cortex-api-out.log.3.bz2')]) {
        const b = block(f);
        assert.match(b, /status: UNSUPPORTED COMPRESSION: not decompressed, not scanned; this is not 0/, b);
        assert.doesNotMatch(b, /result:|lines:/, b);
      }
    });

    await t.test('the totals and the verdict say what was not read', () => {
      assert.match(out, /nginx logs: 9 file\(s\): 4 read in full \(4 with matches, 0 with zero matches\); 0 unreadable; 3 corrupt archive\(s\); 0 truncated archive\(s\); 0 not a regular file; 2 unsupported compression; 0 failed or incomplete/);
      assert.match(out, /PM2 logs: 4 file\(s\): 2 read in full \(2 with matches, 0 with zero matches\); 0 unreadable; 1 corrupt archive\(s\); 0 truncated archive\(s\); 0 not a regular file; 1 unsupported compression; 0 failed or incomplete/);
      assert.match(out, /- nginx logs: 5 of 9 file\(s\) not read in full/);
      assert.match(out, /- PM2 logs: 2 of 4 file\(s\) not read in full/);
      assert.match(out, /INSPECTION INCOMPLETE/);
      assert.doesNotMatch(out, /INSPECTION COMPLETE/);
    });
  });
}
