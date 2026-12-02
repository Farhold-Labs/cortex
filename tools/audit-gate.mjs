#!/usr/bin/env node
/**
 * CI dependency gate: `npm audit --omit=dev` at moderate and above, with a
 * short, dated list of advisories excused for a stated reason.
 *
 *   node tools/audit-gate.mjs            (run in server/ or client/)
 *
 * Every other advisory fails the build, as plain `npm audit` did. An excused
 * advisory fails again on its review date, so an exception cannot quietly
 * become permanent: on that date either upstream has moved (delete the
 * entry) or someone decides again and writes down why.
 *
 * Exit codes: 0 clean (or only excused), 1 an advisory fails the policy,
 * 2 there is no trustworthy audit result to judge.
 *
 * A clean result needs POSITIVE evidence (CORTEX-SUP-001, v2.179.1). Until
 * then a missing npm, an npm that printed nothing, or any JSON object without
 * vulnerabilities in it (`{}` included) was reported as "audit clean". Now the
 * report must be a complete npm 7+ audit report (auditReportVersion 2, the
 * vulnerabilities map, the metadata counts) whose counts agree with its
 * entries, produced by an npm run that finished on its own with exit 0 or 1.
 * Anything else is exit 2, never a pass.
 *
 * Batch 1B (CORTEX-SUP-001, after Codex's verification) adds:
 *   - the report must have audited the tree the lockfile describes: npm's
 *     metadata.dependencies.total is its virtual tree's inventory less the
 *     root, which for a lockfile v2/v3 is exactly the number of entries under
 *     `packages` other than "" (dev ones included; --omit only filters what
 *     is reported). A zero-dependency "clean" report for a project whose
 *     lockfile lists 461 packages is not a clean audit. Zero stays legitimate
 *     for a project whose lockfile lists nothing;
 *   - every entry and every advisory is checked field by field, severities by
 *     own property only, and every `via` reference must name an entry in the
 *     report; a package must trace, through its references, to an advisory at
 *     least as severe as itself. A dangling reference can no longer ride on
 *     an excuse granted to a different advisory;
 *   - npm's diagnostics are scrubbed of credentials before they are printed.
 *
 * Supported producers: npm 7 and later (auditReportVersion 2). Verified
 * against real output of npm 11.6.2 (Node 24, what CI uses) and npm 10.9.11:
 * same shape, same totals. stderr alone is never a failure: npm writes
 * warnings there ("npm warn Unknown env config …") on clean runs. What IS a
 * failure is listed in evaluate(), in order. The checks guard against
 * incomplete and inconsistent reports; they cannot authenticate a report made
 * up by a compromised npm.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactSecrets } from '../server/lib/redact.js';

export const EXCUSED = {
  // Empty again since v2.179.0 (2026-12-02). tar (GHSA-25mm-r35j-6hgm and,
  // the next day, sixteen more fixed only in tar 8) came in only through the
  // Capacitor CLI, a build tool, which now sits in devDependencies beside
  // electron-builder (as Capacitor's docs install it), where this gate
  // doesn't look. The build machine gets tar 7.5.24 through an override.
  // Before 2026-12-01 empty since v2.169.0 (2026-11-30). The minimatch (GHSA-g3hv-75wg-m249)
  // and glob (GHSA-3g3m-2fjr-6pw4) excuses expired that day and upstream had
  // moved: firebase-admin's Firestore 9.4 uses google-gax 6, which no longer
  // pulls in rimraf/glob, and the Capacitor CLI's rimraf 6.1.4 uses glob 14.
  // electron-builder still carries old copies, but it is a dev dependency,
  // which this gate (--omit=dev) does not audit.
};

const LEVELS = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const SEVERITIES = Object.keys(LEVELS);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isSeverity = (s) => typeof s === 'string' && Object.hasOwn(LEVELS, s);
const isText = (v) => typeof v === 'string' && v.length > 0;
const isStrings = (v) => Array.isArray(v) && v.every(x => typeof x === 'string');

/**
 * What npm should have audited, from the lockfile in `cwd`. npm audit reads
 * npm-shrinkwrap.json in preference to package-lock.json, and so does this.
 *   { count: n, source }      lockfile v2/v3: the report's total must be n
 *   { count: null, source }   no lockfile, or a v1 one: not checked exactly
 *                             (npm refuses to audit without a lockfile anyway)
 */
export function expectedInventory(cwd = process.cwd()) {
  for (const name of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const file = path.join(cwd, name);
    if (!fs.existsSync(file)) continue;
    let lock;
    try { lock = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { count: null, source: `${name} (unreadable)` }; }
    if (isObject(lock) && lock.lockfileVersion >= 2 && isObject(lock.packages)) {
      return { count: Object.keys(lock.packages).filter(k => k !== '').length, source: `${name} v${lock.lockfileVersion}` };
    }
    return { count: null, source: `${name} v${lock?.lockfileVersion ?? '?'}` };
  }
  return { count: null, source: 'no lockfile' };
}

/** Run npm audit. Never throws: whatever happened comes back to be judged. */
export function runNpmAudit({ cwd = process.cwd(), env = process.env, timeoutMs = 5 * 60 * 1000 } = {}) {
  const r = spawnSync('npm', ['audit', '--json', '--omit=dev'], {
    cwd, env, encoding: 'utf8', maxBuffer: 64 << 20, timeout: timeoutMs,
  });
  return { status: r.status, signal: r.signal, error: r.error || null, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// npm's own words can quote a registry URL, with its credentials. Scrubbed,
// one line, bounded.
const npmSays = (text) => redactSecrets(String(text)).replace(/[\u0000-\u001f]+/g, ' ').slice(0, 300);
const noResult = (why) => ({ exitCode: 2, lines: [`npm audit gave no usable result: ${why}. This is not a clean audit.`] });

/**
 * Judge one npm audit run. Pure: the run, today's date and the excuses in,
 * an exit code and the lines to print out.
 */
export function evaluate(run, { today = new Date().toISOString().slice(0, 10), excused = EXCUSED, expected } = {}) {
  if (!isObject(expected) || !(expected.count === null || isCount(expected.count))) {
    return noResult('the gate was not told what the lockfile holds');
  }
  // 1. Did npm run and finish on its own?
  if (run.error) {
    const code = run.error.code || run.error.message;
    return noResult(code === 'ENOENT' ? 'npm could not be started (not found)' : `npm could not be run (${code})`);
  }
  if (run.signal) return noResult(`npm was terminated by ${run.signal}`);
  if (run.status !== 0 && run.status !== 1) return noResult(`npm exited with status ${run.status}`);

  // 2. Is there a report at all?
  const text = String(run.stdout || '').trim();
  if (!text) return noResult(`npm printed no report (exit ${run.status})`);
  let report;
  try { report = JSON.parse(text); } catch { return noResult('npm printed something that is not JSON'); }
  if (!isObject(report)) return noResult('the report is not a JSON object');

  // 3. npm's own failure report (a registry that can't be reached, for one).
  if ('error' in report) {
    const e = isObject(report.error) ? report.error : {};
    const why = [report.message, e.code, e.summary, e.detail].filter(x => typeof x === 'string' && x.trim()).join(' — ');
    return noResult(`npm audit failed${why ? `: ${npmSays(why)}` : ''}`);
  }

  // 4. Is it a complete report of the shape this gate understands?
  if (report.auditReportVersion !== 2) {
    return noResult(`unsupported or missing auditReportVersion (${JSON.stringify(report.auditReportVersion)}); update this gate before trusting it`);
  }
  if (!isObject(report.vulnerabilities)) return noResult('the report has no vulnerabilities map');
  const counts = report.metadata?.vulnerabilities;
  if (!isObject(counts) || ![...SEVERITIES, 'total'].every(k => isCount(counts[k]))) {
    return noResult('the report has no complete metadata.vulnerabilities counts');
  }
  if (!isObject(report.metadata.dependencies) || !isCount(report.metadata.dependencies.total)) {
    return noResult('the report has no metadata.dependencies total');
  }

  // 5. Did it audit the tree the lockfile describes? (Not "is it nonzero":
  //    an empty project legitimately has 0.)
  const audited = report.metadata.dependencies.total;
  if (expected.count !== null && audited !== expected.count) {
    return noResult(`the report covers ${audited} dependencies but ${expected.source} lists ${expected.count}`);
  }

  // 6. Is every entry well formed, and do its parts agree? npm derives the
  //    counts from the entries, one per package, so a disagreement means a
  //    truncated or altered report.
  const vulns = report.vulnerabilities;
  const names = Object.keys(vulns);
  const entries = Object.values(vulns);
  const seen = Object.fromEntries(SEVERITIES.map(s => [s, 0]));
  for (const key of names) {
    const v = vulns[key];
    if (!isObject(v) || v.name !== key || typeof v.isDirect !== 'boolean' || !Array.isArray(v.via) || !v.via.length
      || !isStrings(v.effects) || typeof v.range !== 'string' || !isStrings(v.nodes)
      || !(typeof v.fixAvailable === 'boolean' || isObject(v.fixAvailable))) {
      return noResult(`the entry for ${JSON.stringify(key)} is malformed`);
    }
    if (!isSeverity(v.severity)) return noResult(`a vulnerability has an unknown severity (${JSON.stringify(v.severity)})`);
    seen[v.severity]++;
    for (const via of v.via) {
      if (typeof via === 'string') {
        // A reference to another entry (npm's "metavulnerability"): the
        // dependency that makes this package vulnerable. It must be there.
        if (!Object.hasOwn(vulns, via)) return noResult(`${key} refers to ${JSON.stringify(via)}, which the report does not contain`);
      } else if (!isObject(via) || !Number.isInteger(via.source) || !isText(via.name) || !isText(via.dependency)
        || !isText(via.title) || !isText(via.url) || typeof via.range !== 'string') {
        return noResult(`an advisory for ${JSON.stringify(key)} is malformed`);
      }
      // An advisory with an unknown severity is NOT malformed: the policy
      // below fails it, as it always has.
    }
  }
  if (counts.total !== entries.length || SEVERITIES.some(s => counts[s] !== seen[s])) {
    return noResult('the report\'s counts do not match its entries');
  }
  // npm exits 1 when it found something. Exit 1 with nothing found is a failure
  // npm didn't describe, not a clean tree.
  if (run.status === 1 && entries.length === 0) return noResult('npm exited 1 but reported no vulnerabilities');

  // 7. Does every package trace to its cause? Follow the references to the
  //    advisories behind each package; npm takes a package's severity from
  //    those, so at least one must be as severe as the package. A package
  //    with no such advisory (an orphaned or circular reference) can't be
  //    judged, whatever else in the report is excused.
  const causes = (key) => {
    const found = [];
    const stack = [key];
    const visited = new Set();
    while (stack.length) {
      const k = stack.pop();
      if (visited.has(k)) continue;
      visited.add(k);
      for (const via of vulns[k].via) (typeof via === 'string' ? stack.push(via) : found.push(via));
    }
    return found;
  };
  for (const key of names) {
    const level = LEVELS[vulns[key].severity];
    if (!causes(key).some(a => !isSeverity(a.severity) || LEVELS[a.severity] >= level)) {
      return noResult(`${key} is ${vulns[key].severity} but no advisory behind it is`);
    }
  }

  // 8. The policy (unchanged): every advisory at moderate or above fails
  //    unless excused, and an excuse lapses on its date. An advisory whose
  //    severity isn't recognised counts as failing.
  const failing = new Map();
  const excusedNow = new Map();
  let advisories = 0;
  for (const vuln of entries) {
    for (const via of vuln.via) {
      if (!isObject(via) || (isSeverity(via.severity) && LEVELS[via.severity] < LEVELS.moderate)) continue;
      advisories++;
      const id = String(via.url || '').split('/').pop() || `(no id: ${via.name || vuln.name || 'unknown package'})`;
      const until = excused[id];
      const entry = `${id} ${via.severity} ${via.name} ${via.range} — ${via.title}`;
      if (until && today < until) excusedNow.set(id, `${entry} (excused until ${until})`);
      else failing.set(id, until ? `${entry} (excuse expired ${until}: review it)` : entry);
    }
  }
  // A package at moderate or above must trace to at least one advisory at
  // moderate or above somewhere in the report; if none does, the report is
  // missing the advisories and can't be judged clean.
  const flagged = entries.filter(v => LEVELS[v.severity] >= LEVELS.moderate).length;
  if (flagged && !advisories) return noResult(`${flagged} package(s) are at moderate or above but no advisory is listed`);

  const lines = [
    ...[...excusedNow.values()].map(l => `excused: ${l}`),
    ...[...failing.values()].map(l => `FAIL: ${l}`),
  ];
  if (failing.size) return { exitCode: 1, lines };
  lines.push(`audit clean at moderate and above${excusedNow.size ? `, ${excusedNow.size} excused` : ''} (${audited} dependencies audited${expected.count === null ? `; ${expected.source}, so the total was not checked` : ''})`);
  return { exitCode: 0, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = runNpmAudit();
  const { exitCode, lines } = evaluate(run, { expected: expectedInventory() });
  for (const line of lines) (exitCode ? console.error : console.log)(line);
  if (exitCode === 2 && run.stderr.trim()) {
    console.error(`npm stderr (last lines, scrubbed):\n${run.stderr.trim().split('\n').slice(-10).map(npmSays).join('\n')}`);
  }
  process.exit(exitCode);
}
