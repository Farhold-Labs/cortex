#!/usr/bin/env node
/**
 * Owner preflight: does this server's configuration meet the production
 * storage and session requirements? (Batch 2B, CORTEX-SEC-007 / SEC-002)
 *
 *   node tools/check-session-config.mjs [path/to/server]
 *
 * The server directory defaults to ../server from this script; give the path
 * of the deployed server/ directory (the one PM2 starts server.js in) when
 * running it elsewhere.
 *
 * It applies exactly the rule the server applies at boot
 * (server/lib/storage-policy.js) to exactly the values the server would see:
 * the variables this process already has, then server/.env for anything not
 * already set (dotenv never overrides, at boot or here). So run it the way the
 * server is run. If your process manager sets any of these variables itself
 * (an ecosystem.config.cjs `env` block, a systemd unit, a shell profile), this
 * check only sees them when it is run with the same environment; the server's
 * own refusal at boot and its "Session storage:" line remain the final word.
 *
 * It prints the effective result and the names of settings that fail, never a
 * value, and reads no other setting. Exit 0 = PASS, 1 = FAIL.
 *
 * It does not open the database. That the session table is present and
 * readable is checked by the server at boot, which refuses to start otherwise
 * and logs "session table readable" when it is.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(process.argv[2] || path.join(here, '..', 'server'));
const repoServer = path.join(here, '..', 'server');

const { evaluateStoragePolicy, meetsProductionRequirements } =
  await import(new URL('../server/lib/storage-policy.js', import.meta.url));

// dotenv from the repository's server dependencies; quiet, so it prints nothing.
const dotenv = createRequire(path.join(repoServer, 'package.json'))('dotenv');
const loaded = dotenv.config({ path: path.join(serverDir, '.env'), quiet: true });

const policy = evaluateStoragePolicy(process.env);
const pass = meetsProductionRequirements(policy);

console.log('Cortex session configuration check');
console.log(`  server/.env:       ${loaded.error ? 'not found (only inherited variables were read)' : 'read'}`);
console.log(`  rules applied:     ${policy.rules}`);
console.log(`  storage:           ${policy.storage === 'sqlite' ? 'SQLite' : 'legacy JSON'}`);
console.log(`  session tracking:  ${policy.sessionTracking ? 'on' : 'OFF'}`);
if (!policy.ok) {
  console.log('  the server would refuse to start:');
  for (const line of policy.refusals) console.log(`    ${line.trim()}`);
}
if (policy.ok && policy.development) {
  console.log('  NODE_ENV is development or test here, which permits weaker modes; a production server must not set it.');
}
if (pass && policy.development) {
  console.log('RESULT: FAIL — storage and tracking are right, but NODE_ENV marks this as a development or test server.');
  process.exitCode = 1;
} else if (pass) {
  console.log('RESULT: PASS — SQLite storage and session tracking, under production rules.');
  console.log('After the restart, confirm the server logged "Session storage: SQLite, session tracking on, session table readable".');
} else {
  console.log('RESULT: FAIL — this configuration does not meet the production requirements.');
  process.exitCode = 1;
}
