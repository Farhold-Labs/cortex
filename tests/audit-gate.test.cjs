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
//   metavuln.json         a throwaway project depending on express 4.17.1
//                         (lodash 4.17.20 as a dev dependency): entries that
//                         refer to other entries by name. npm 11.6.2 and
//                         npm 10.9.11 printed byte-identical reports.
//   npm-warning.stderr    what npm 11 writes to stderr on a CLEAN run when it
//                         meets an unknown config: stderr alone is not failure.
//
// Batch 1B (after Codex's independent verification): the gate also checks the
// report against the lockfile, checks every entry and advisory, and resolves
// every reference. batch1-audit-gate.mjs is tools/audit-gate.mjs exactly as
// committed in e4c6216 (batch 1), so each of Codex's counterexamples is shown
// passing there and failing here.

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
const METAVULN = read('metavuln.json');
const NPM_WARNING = read('npm-warning.stderr');
const run = (stdout, status = 0, extra = {}) => ({ status, signal: null, error: null, stdout, stderr: '', ...extra });

// What each fixture's lockfile held: npm's dependency total must equal it.
const LOCK = {
  server: { count: 461, source: 'package-lock.json v3' },    // clean.json
  findings: { count: 3, source: 'package-lock.json v3' },    // lodash, minimist, node-fetch
  metavuln: { count: 51, source: 'package-lock.json v3' },   // express 4.17.1's tree + lodash (dev)
};
const withCounts = (r) => {
  const counts = Object.fromEntries(['info', 'low', 'moderate', 'high', 'critical'].map(s => [s, 0]));
  for (const v of Object.values(r.vulnerabilities)) counts[v.severity] = (counts[v.severity] || 0) + 1;
  r.metadata.vulnerabilities = { ...counts, total: Object.keys(r.vulnerabilities).length };
  return r;
};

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
let batch1;
const { pathToFileURL } = require('node:url');
test.before(async () => {
  gate = await import(pathToFileURL(GATE).href);
  batch1 = await import(pathToFileURL(path.join(FIX, 'batch1-audit-gate.mjs')).href);
});

test('the audit gate judges npm audit runs', async (t) => {
  const today = '2026-12-02';
  // `expected: { count: null }` is "no v2/v3 lockfile": the total isn't
  // checked. The lockfile cases below pass the real counts.
  const judge = (r, opts = {}) => gate.evaluate(r, { today, excused: {}, expected: { count: null, source: 'no lockfile' }, ...opts });

  await t.test('a complete clean report passes', () => {
    const out = judge(run(CLEAN, 0), { expected: LOCK.server });
    assert.equal(out.exitCode, 0);
    assert.match(out.lines.at(-1), /audit clean at moderate and above \(461 dependencies audited\)/);
  });

  await t.test('without a v2/v3 lockfile the total is not checked, and the line says so', () => {
    const out = judge(run(CLEAN, 0));
    assert.equal(out.exitCode, 0);
    assert.match(out.lines.at(-1), /461 dependencies audited; no lockfile, so the total was not checked/);
  });

  await t.test('the gate refuses to judge without being told what the lockfile holds', () => {
    assert.equal(gate.evaluate(run(CLEAN, 0), { today, excused: {} }).exitCode, 2);
  });

  await t.test('real findings at moderate and above fail, one line per advisory', () => {
    const out = judge(run(FINDINGS, 1), { expected: LOCK.findings });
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

  await t.test('references between entries are supported (real npm 10/11 output)', () => {
    const out = judge(run(METAVULN, 1), { expected: LOCK.metavuln });
    assert.equal(out.exitCode, 1, out.lines.join('\n'));
    // Each advisory once, wherever it is referred to from.
    const fails = out.lines.filter(l => l.startsWith('FAIL:'));
    assert.equal(fails.length, new Set(fails).size);
    assert.ok(fails.some(l => / high body-parser /.test(l)), fails.join('\n'));
    // The same report, every advisory low: passes (the policy is unchanged).
    const r = JSON.parse(METAVULN);
    for (const v of Object.values(r.vulnerabilities)) {
      v.severity = 'low';
      v.via = v.via.map(x => (typeof x === 'object' ? { ...x, severity: 'low' } : x));
    }
    assert.equal(judge(run(JSON.stringify(withCounts(r)), 1), { expected: LOCK.metavuln }).exitCode, 0);
  });

  await t.test('an empty project (empty lockfile) is legitimately clean with 0 dependencies', () => {
    const r = JSON.parse(CLEAN);
    r.metadata.dependencies = { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 0 };
    const out = judge(run(JSON.stringify(r), 0), { expected: { count: 0, source: 'package-lock.json v3' } });
    assert.equal(out.exitCode, 0, out.lines.join('\n'));
  });

  await t.test('a warning on stderr does not fail a clean run (real npm 11 warning)', () => {
    const out = judge(run(CLEAN, 0, { stderr: NPM_WARNING }), { expected: LOCK.server });
    assert.equal(out.exitCode, 0, out.lines.join('\n'));
  });

  await t.test('an excused advisory does not cover a different, dangling entry', () => {
    const out = judge(run(JSON.stringify(danglingBesideExcused()), 1), { expected: LOCK.findings, excused: { 'GHSA-r683-j2x4-v87g': '2026-12-10' } });
    assert.equal(out.exitCode, 2, out.lines.join('\n'));
    assert.match(out.lines.join('\n'), /ghost refers to "nowhere", which the report does not contain/);
  });

  await t.test('npm\'s failure text is scrubbed of credentials before it is printed', () => {
    const r = { message: 'request to https://ci-user:SYNTH-REGISTRY-PASS@registry.example/-/npm/v1/security/advisories/bulk failed',
      error: { code: 'E401', summary: 'Unable to authenticate', detail: 'token=SYNTH-NPM-TOKEN' } };
    const out = judge(run(JSON.stringify(r), 1));
    assert.equal(out.exitCode, 2);
    assert.ok(!/SYNTH-REGISTRY-PASS|SYNTH-NPM-TOKEN/.test(out.lines.join('\n')), out.lines.join('\n'));
    assert.match(out.lines.join('\n'), /registry\.example/);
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
    // Batch 1B. Each is checked against the batch 1 gate below as well.
    'a zero-dependency clean report for a project whose lockfile lists 461': run(JSON.stringify(zeroDependencies()), 0),
    'a dangling reference beside an excused advisory': run(JSON.stringify(danglingBesideExcused()), 1),
    'an entry whose severity is an inherited property name': run(JSON.stringify(inheritedSeverity('constructor')), 0),
    'an entry whose severity is __proto__': run(JSON.stringify(inheritedSeverity('__proto__')), 0),
    'entries that refer only to each other': run(JSON.stringify(circular()), 1),
    'a package more severe than any advisory behind it': run(JSON.stringify(understated()), 1),
    'an advisory object with no title or url': run(JSON.stringify(mutate(FINDINGS, r => { delete r.vulnerabilities.lodash.via[0].url; delete r.vulnerabilities.lodash.via[0].title; })), 1),
    'an advisory that is a number': run(JSON.stringify(mutate(FINDINGS, r => { r.vulnerabilities.lodash.via.push(42); })), 1),
    'an entry filed under a different name': run(JSON.stringify(mutate(FINDINGS, r => { r.vulnerabilities.lodash.name = 'not-lodash'; })), 1),
    'an entry with no via at all': run(JSON.stringify(mutate(FINDINGS, r => { r.vulnerabilities.lodash.via = []; })), 1),
    'an entry missing its nodes and effects': run(JSON.stringify(mutate(FINDINGS, r => { delete r.vulnerabilities.lodash.nodes; delete r.vulnerabilities.lodash.effects; })), 1),
    'a report that covers more than the lockfile lists': run(JSON.stringify(mutate(FINDINGS, r => { r.metadata.dependencies.total = 4; })), 1),
  };
  // Which lockfile each case is judged against (default: none, so unchecked).
  const lockFor = {
    'a zero-dependency clean report for a project whose lockfile lists 461': LOCK.server,
    'a dangling reference beside an excused advisory': LOCK.findings,
    'a report that covers more than the lockfile lists': LOCK.findings,
  };
  const excusesFor = { 'a dangling reference beside an excused advisory': { 'GHSA-r683-j2x4-v87g': '2026-12-10' } };
  for (const [name, r] of Object.entries(noResult)) {
    await t.test(`no usable result: ${name}`, () => {
      const out = judge(r, { ...(lockFor[name] && { expected: lockFor[name] }), ...(excusesFor[name] && { excused: excusesFor[name] }) });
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

  await t.test('counterfactual: the batch 1 gate (e4c6216) passed the batch 1B cases', () => {
    // Codex's two counterexamples, and the inherited-severity hole found while
    // fixing them. Batch 1's evaluate() takes no lockfile; it said 0.
    for (const name of ['a zero-dependency clean report for a project whose lockfile lists 461',
      'a dangling reference beside an excused advisory', 'an entry whose severity is an inherited property name']) {
      const old = batch1.evaluate(noResult[name], { today, excused: excusesFor[name] || {} });
      assert.equal(old.exitCode, 0, `${name}: batch 1 should have passed this; if not, this case proves nothing`);
      assert.equal(judge(noResult[name], { ...(lockFor[name] && { expected: lockFor[name] }), ...(excusesFor[name] && { excused: excusesFor[name] }) }).exitCode, 2, name);
    }
  });
});

// Codex's counterexample 1: npm "audited" nothing, cleanly.
function zeroDependencies() {
  const r = JSON.parse(CLEAN);
  r.metadata.dependencies = { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 0 };
  return r;
}

// Codex's counterexample 2: a high package whose cause can't be resolved, in a
// report whose only real advisory is excused. Batch 1 checked only that SOME
// advisory existed somewhere, found the excused one, and passed.
function danglingBesideExcused() {
  const r = JSON.parse(FINDINGS);
  r.vulnerabilities = {
    'node-fetch': r.vulnerabilities['node-fetch'],
    ghost: { name: 'ghost', severity: 'high', isDirect: true, via: ['nowhere'], effects: [], range: '*', nodes: ['node_modules/ghost'], fixAvailable: false },
  };
  return withCounts(r);
}

// Batch 1 counted severities with `in`, so an inherited name passed as one.
function inheritedSeverity(severity) {
  const r = JSON.parse(CLEAN);
  r.vulnerabilities = { x: { name: 'x', severity, isDirect: true, via: [{ source: 1, name: 'x', dependency: 'x', title: 't', url: 'https://github.com/advisories/GHSA-test-0000-0000', severity: 'low', range: '*' }], effects: [], range: '*', nodes: ['node_modules/x'], fixAvailable: true } };
  r.metadata.vulnerabilities = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 1 };
  return r;
}

function circular() {
  const r = JSON.parse(FINDINGS);
  const entry = (name, other) => ({ name, severity: 'high', isDirect: false, via: [other], effects: [other], range: '*', nodes: [`node_modules/${name}`], fixAvailable: true });
  r.vulnerabilities = { a: entry('a', 'b'), b: entry('b', 'a') };
  return withCounts(r);
}

function understated() {
  const r = JSON.parse(FINDINGS);
  r.vulnerabilities = { 'node-fetch': r.vulnerabilities['node-fetch'] };
  r.vulnerabilities['node-fetch'].severity = 'critical';
  r.vulnerabilities['node-fetch'].via = r.vulnerabilities['node-fetch'].via.filter(v => v.severity !== 'critical');
  return withCounts(r);
}

function mutate(text, change) {
  const r = JSON.parse(text);
  change(r);
  return withCounts(r);
}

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
  zero)      /bin/cat "$ZERO"; exit 0 ;;
  warn)      /bin/cat "$FIX/clean.json"; /bin/cat "$FIX/npm-warning.stderr" >&2; exit 0 ;;
  leaky)     printf '{"error":{"code":"E401","summary":"auth failed for https://ci:SYNTH-PASS@registry.example/"}}'
             echo "npm error 401 https://ci:SYNTH-PASS@registry.example/-/npm/v1/security/advisories/bulk?token=SYNTH-TOKEN" >&2; exit 1 ;;
esac
exit 99
`, { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The gate reads the lockfile in the directory it runs in. Two projects:
  // one whose lockfile lists 461 packages (clean.json's total), one 3
  // (findings.json's).
  const project = (name, count) => {
    const p = path.join(dir, name);
    fs.mkdirSync(p);
    const packages = { '': { name } };
    for (let i = 0; i < count; i++) packages[`node_modules/p${i}`] = { version: '1.0.0' };
    fs.writeFileSync(path.join(p, 'package-lock.json'), JSON.stringify({ name, lockfileVersion: 3, requires: true, packages }));
    return p;
  };
  const p461 = project('p461', 461);
  const p3 = project('p3', 3);
  const ZERO = path.join(dir, 'zero.json');
  const zero = JSON.parse(CLEAN);
  zero.metadata.dependencies.total = 0;
  fs.writeFileSync(ZERO, JSON.stringify(zero));

  const cli = (mode, pathDir = bin, cwd = p461) => spawnSync(process.execPath, [GATE], {
    cwd, encoding: 'utf8', env: { PATH: pathDir, FAKE_NPM: mode, FIX, ZERO },
  });

  await t.test('clean exits 0 and says so', () => {
    const r = cli('clean');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /audit clean at moderate and above/);
  });

  await t.test('findings exit 1 and list each advisory', () => {
    const r = cli('findings', bin, p3);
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
    ['zero', /covers 0 dependencies but package-lock\.json v3 lists 461/],
  ]) {
    await t.test(`${mode}: exit 2, never clean`, () => {
      const r = cli(mode);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout + r.stderr, /audit clean/);
      assert.match(r.stderr, why);
    });
  }

  await t.test('a clean run with an npm warning on stderr still passes', () => {
    const r = cli('warn');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /audit clean at moderate and above \(461 dependencies audited\)/);
  });

  await t.test('credentials in npm\'s failure output are not printed', () => {
    const r = cli('leaky');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /SYNTH-PASS|SYNTH-TOKEN/);
    assert.match(r.stderr, /registry\.example/, 'the diagnostic itself is kept');
  });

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
