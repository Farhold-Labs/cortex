'use strict';

// The CI dependency gate (tools/audit-gate.mjs) must never call a run clean
// without a complete, successful audit report (CORTEX-SUP-001, v2.179.1).
//
// [SECURITY] Counterfactual: the pre-2.179.1 decision is reproduced below
// (`oldDecision`, copied from tools/audit-gate.mjs at 5b4836e). For a missing
// npm, an npm that printed nothing, `{}`, an incomplete report and an npm
// killed after printing, it answered "clean" (0). The same inputs must now be
// exit 2. CI checks out one commit, so the old file can't be read from git
// here; the copy is what the counterfactual runs against.
//
// The fixtures in tests/fixtures/audit-gate are real npm 11 output:
//   clean.json            `npm audit --json --omit=dev` in server/ (2026-12-02)
//   findings.json         the same for a throwaway project pinning lodash
//                         4.17.20, minimist 1.2.0 and node-fetch 2.6.0
//   registry-failure.json the same with the registry set to an unreachable
//                         address (npm exits 1, the error JSON on stdout)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const GATE = path.join(ROOT, 'tools', 'audit-gate.mjs');
const FIX = path.join(__dirname, 'fixtures', 'audit-gate');
const read = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');

const CLEAN = read('clean.json');
const FINDINGS = read('findings.json');
const REGISTRY_FAILURE = read('registry-failure.json');
const run = (stdout, status = 0, extra = {}) => ({ status, signal: null, error: null, stdout, stderr: '', ...extra });

// The decision as it stood before v2.179.1, for the counterfactual.
function oldDecision(stdout) {
  const LEVELS = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
  const report = JSON.parse(stdout || '{}');
  if (report.error) return 2;
  let failing = 0;
  for (const vuln of Object.values(report.vulnerabilities || {})) {
    for (const via of vuln.via) {
      if (typeof via !== 'object' || LEVELS[via.severity] < LEVELS.moderate) continue;
      failing++;
    }
  }
  return failing ? 1 : 0;
}

let gate;
test.before(async () => { gate = await import(require('node:url').pathToFileURL(GATE).href); });

test('the audit gate judges npm audit runs', async (t) => {
  const today = '2026-12-02';
  const judge = (r, opts = {}) => gate.evaluate(r, { today, excused: {}, ...opts });

  await t.test('a complete clean report passes', () => {
    const out = judge(run(CLEAN, 0));
    assert.equal(out.exitCode, 0);
    assert.match(out.lines.at(-1), /audit clean at moderate and above \(461 dependencies audited\)/);
  });

  await t.test('real findings at moderate and above fail, one line per advisory', () => {
    const out = judge(run(FINDINGS, 1));
    assert.equal(out.exitCode, 1);
    const fails = out.lines.filter(l => l.startsWith('FAIL:'));
    assert.equal(fails.length, 7, out.lines.join('\n'));
    assert.ok(fails.some(l => l.includes('GHSA-xvch-5gv4-984h critical minimist')));
    // The low node-fetch advisory is below the line and is not listed.
    assert.ok(!out.lines.some(l => / low /.test(l)));
  });

  await t.test('only advisories below moderate pass (the severity policy is unchanged)', () => {
    const r = JSON.parse(FINDINGS);
    for (const v of Object.values(r.vulnerabilities)) {
      v.severity = 'low';
      v.via = v.via.map(x => (typeof x === 'object' ? { ...x, severity: 'low' } : x));
    }
    r.metadata.vulnerabilities = { info: 0, low: 3, moderate: 0, high: 0, critical: 0, total: 3 };
    assert.equal(judge(run(JSON.stringify(r), 1)).exitCode, 0);
  });

  await t.test('an excused advisory passes before its date and fails on it', () => {
    const r = JSON.parse(FINDINGS);
    const keep = r.vulnerabilities['node-fetch'];
    r.vulnerabilities = { 'node-fetch': keep };
    r.metadata.vulnerabilities = { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 };
    const excused = { 'GHSA-r683-j2x4-v87g': '2026-12-10' };
    const before = judge(run(JSON.stringify(r), 1), { excused });
    assert.equal(before.exitCode, 0, before.lines.join('\n'));
    assert.match(before.lines.join('\n'), /excused until 2026-12-10/);
    const after = judge(run(JSON.stringify(r), 1), { excused, today: '2026-12-10' });
    assert.equal(after.exitCode, 1);
    assert.match(after.lines.join('\n'), /excuse expired 2026-12-10/);
  });

  await t.test('an advisory of unknown severity fails rather than passes', () => {
    const r = JSON.parse(FINDINGS);
    r.vulnerabilities = { 'node-fetch': r.vulnerabilities['node-fetch'] };
    r.vulnerabilities['node-fetch'].via[0].severity = 'severe';
    r.metadata.vulnerabilities = { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 };
    assert.equal(judge(run(JSON.stringify(r), 1)).exitCode, 1);
  });

  // Every one of these is "no usable result": exit 2, never 0.
  const noResult = {
    'npm missing (ENOENT)': run('', null, { error: Object.assign(new Error('spawnSync npm ENOENT'), { code: 'ENOENT' }) }),
    'npm timed out': run(CLEAN, null, { error: Object.assign(new Error('spawnSync npm ETIMEDOUT'), { code: 'ETIMEDOUT' }), signal: 'SIGTERM' }),
    'npm killed after printing a clean report': run(CLEAN, null, { signal: 'SIGKILL' }),
    'npm exited with an unexpected status': run(CLEAN, 3),
    'empty output, exit 1': run('', 1),
    'empty output, exit 0': run('', 0),
    'whitespace only': run('  \n', 0),
    'malformed JSON': run('{"auditReportVersion": 2, "vulnerab', 1),
    'JSON null': run('null', 0),
    'a JSON array': run('[]', 0),
    'an empty object': run('{}', 0),
    'the registry failure npm actually prints': run(REGISTRY_FAILURE, 1),
    'an error object with nothing in it': run('{"error":{}}', 1),
    'no auditReportVersion': run(JSON.stringify({ ...JSON.parse(CLEAN), auditReportVersion: undefined }), 0),
    'a future auditReportVersion': run(JSON.stringify({ ...JSON.parse(CLEAN), auditReportVersion: 3 }), 0),
    'no vulnerabilities map': run(JSON.stringify({ auditReportVersion: 2, metadata: JSON.parse(CLEAN).metadata }), 0),
    'no metadata': run('{"auditReportVersion":2,"vulnerabilities":{}}', 0),
    'incomplete metadata counts': run(JSON.stringify({ ...JSON.parse(CLEAN), metadata: { vulnerabilities: { total: 0 }, dependencies: { total: 461 } } }), 0),
    'no dependency total': run(JSON.stringify({ ...JSON.parse(CLEAN), metadata: { vulnerabilities: JSON.parse(CLEAN).metadata.vulnerabilities } }), 0),
    'counts that disagree with the entries (entries dropped)': run(JSON.stringify({ ...JSON.parse(FINDINGS), vulnerabilities: {} }), 1),
    'exit 1 with nothing found': run(CLEAN, 1),
    'a malformed entry': run(JSON.stringify({ ...JSON.parse(CLEAN), vulnerabilities: { x: { severity: 'high' } }, metadata: { ...JSON.parse(CLEAN).metadata, vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } } }), 1),
    'a package flagged high with no advisory listed': run(JSON.stringify({ ...JSON.parse(CLEAN), vulnerabilities: { x: { name: 'x', severity: 'high', via: ['y'] } }, metadata: { ...JSON.parse(CLEAN).metadata, vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } } }), 1),
  };
  for (const [name, r] of Object.entries(noResult)) {
    await t.test(`no usable result: ${name}`, () => {
      const out = judge(r);
      assert.equal(out.exitCode, 2, out.lines.join('\n'));
      assert.ok(!out.lines.some(l => /audit clean/.test(l)), 'must never say clean');
      assert.match(out.lines.join('\n'), /not a clean audit/);
    });
  }

  await t.test('counterfactual: the old decision called the worst of these clean', () => {
    // If this ever fails, oldDecision no longer reproduces the defect and the
    // cases above stop proving anything.
    for (const name of ['npm missing (ENOENT)', 'empty output, exit 1', 'an empty object', 'no metadata',
      'npm killed after printing a clean report', 'counts that disagree with the entries (entries dropped)']) {
      const stdout = name === 'npm missing (ENOENT)' ? undefined : noResult[name].stdout;
      assert.equal(oldDecision(stdout), 0, `${name}: the old gate should have passed this`);
      assert.equal(judge(noResult[name]).exitCode, 2, `${name}: the new gate must not`);
    }
  });
});

// End to end: the real script, with a fake `npm` first (and only) on PATH.
test('the audit gate as CI runs it', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-gate-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
case "$FAKE_NPM" in
  clean)     /bin/cat "$FIX/clean.json"; exit 0 ;;
  findings)  /bin/cat "$FIX/findings.json"; exit 1 ;;
  registry)  /bin/cat "$FIX/registry-failure.json"; echo "npm error audit endpoint returned an error" >&2; exit 1 ;;
  empty)     echo "npm error something went wrong" >&2; exit 1 ;;
  object)    printf '{}'; exit 0 ;;
  malformed) printf '{"auditReportVersion": 2, "vulnerab'; exit 1 ;;
  killed)    /bin/cat "$FIX/clean.json"; kill -9 $$ ;;
  slow)      /bin/sleep 5; /bin/cat "$FIX/clean.json"; exit 0 ;;
esac
exit 99
`, { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cli = (mode, pathDir = bin) => spawnSync(process.execPath, [GATE], {
    cwd: dir, encoding: 'utf8', env: { PATH: pathDir, FAKE_NPM: mode, FIX },
  });

  await t.test('clean exits 0 and says so', () => {
    const r = cli('clean');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /audit clean at moderate and above/);
  });

  await t.test('findings exit 1 and list each advisory', () => {
    const r = cli('findings');
    assert.equal(r.status, 1);
    assert.equal((r.stderr.match(/^FAIL:/gm) || []).length, 7, r.stderr);
  });

  for (const [mode, why] of [
    ['registry', /npm audit failed: request to http:\/\/127\.0\.0\.1:9/],
    ['empty', /npm printed no report \(exit 1\)/],
    ['object', /auditReportVersion/],
    ['malformed', /not JSON/],
    ['killed', /terminated by SIGKILL/],
    ['unknown', /exited with status 99/],
  ]) {
    await t.test(`${mode}: exit 2, never clean`, () => {
      const r = cli(mode);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout + r.stderr, /audit clean/);
      assert.match(r.stderr, why);
    });
  }

  await t.test('no npm on PATH: exit 2, never clean', () => {
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    const r = cli('clean', empty);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /npm could not be started \(not found\)/);
  });

  await t.test('an npm that hangs is stopped and judged a failure', () => {
    const r = gate.runNpmAudit({ cwd: dir, env: { PATH: bin, FAKE_NPM: 'slow', FIX }, timeoutMs: 300 });
    const out = gate.evaluate(r, { excused: {} });
    assert.equal(out.exitCode, 2, out.lines.join('\n'));
  });
});
