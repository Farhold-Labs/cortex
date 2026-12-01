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
 */
import { execFileSync } from 'node:child_process';

const EXCUSED = {
  // tar (GHSA-25mm-r35j-6hgm, high, published 2026-12-01): UnpackSync can hang
  // after a failing entry, in tar >=7.5.22 <8. It comes only through build
  // tools run on a build machine (the Capacitor CLI, and electron-builder's
  // node-gyp); neither the servers nor the apps contain it. The fix is tar 8,
  // a major version those tools don't use yet, and forcing it under them
  // risks the Android and desktop builds. Review: has @capacitor/cli moved to
  // tar 8? Then delete this; else decide again.
  'GHSA-25mm-r35j-6hgm': '2026-12-15',
  // Before 2026-12-01 empty since v2.169.0 (2026-11-30). The minimatch (GHSA-g3hv-75wg-m249)
  // and glob (GHSA-3g3m-2fjr-6pw4) excuses expired that day and upstream had
  // moved: firebase-admin's Firestore 9.4 uses google-gax 6, which no longer
  // pulls in rimraf/glob, and the Capacitor CLI's rimraf 6.1.4 uses glob 14.
  // electron-builder still carries old copies, but it is a dev dependency,
  // which this gate (--omit=dev) does not audit.
};

const LEVELS = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const today = new Date().toISOString().slice(0, 10);

let out;
try {
  out = execFileSync('npm', ['audit', '--json', '--omit=dev'], { encoding: 'utf8', maxBuffer: 64 << 20 });
} catch (err) {
  out = err.stdout; // npm audit exits non-zero whenever it finds anything
}
const report = JSON.parse(out || '{}');
if (report.error) {
  console.error('npm audit failed:', report.error.summary || report.error);
  process.exit(2);
}

const failing = new Map();
const excused = new Map();
for (const vuln of Object.values(report.vulnerabilities || {})) {
  for (const via of vuln.via) {
    if (typeof via !== 'object' || LEVELS[via.severity] < LEVELS.moderate) continue;
    const id = String(via.url || '').split('/').pop();
    const until = EXCUSED[id];
    const entry = `${id} ${via.severity} ${via.name} ${via.range} — ${via.title}`;
    if (until && today < until) excused.set(id, `${entry} (excused until ${until})`);
    else failing.set(id, until ? `${entry} (excuse expired ${until}: review it)` : entry);
  }
}

for (const line of excused.values()) console.log('excused:', line);
for (const line of failing.values()) console.log('FAIL:', line);
if (failing.size) process.exit(1);
console.log(`audit clean at moderate and above${excused.size ? `, ${excused.size} excused` : ''}`);
