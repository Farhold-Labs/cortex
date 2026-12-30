#!/usr/bin/env node
/**
 * Owner preflight: does this server's configuration meet the production
 * storage and session requirements? (Batch 2B, CORTEX-SEC-007 / SEC-002)
 * And would it start with the secrets and switches it has? (v2.185.9)
 *
 *   node tools/check-session-config.mjs [path/to/server] [dotenv_config_<option>=…]
 *
 * The server directory defaults to ../server from this script; give the path
 * of the deployed server/ directory (the one PM2 starts server.js in) when
 * running it elsewhere.
 *
 * It applies exactly the rule the server applies at boot
 * (server/lib/storage-policy.js, startup-policy.js) to exactly the values the server would see.
 * The server loads its settings with `import 'dotenv/config'`, run in the
 * server directory; this does the same (batch 2D): from the server
 * directory, with the options dotenv/config itself builds, namely
 * DOTENV_CONFIG_PATH, _ENCODING, _OVERRIDE and _DOTENV_KEY from the
 * environment and `dotenv_config_<option>=…` arguments. A custom path is
 * read, not the server's .env; a relative one is taken from the server
 * directory, as at boot; DOTENV_CONFIG_OVERRIDE lets the file win over
 * inherited variables, as at boot. If the server is started with
 * `dotenv_config_…=` arguments, pass the same ones here.
 *
 * So run it the way the server is run. If your process manager sets any of
 * these variables itself (an ecosystem.config.cjs `env` block, a systemd unit,
 * a shell profile), this check only sees them when it is run with the same
 * environment; the server's own refusal at boot and its "Session storage:"
 * line remain the final word.
 *
 * It prints the effective result and the names of settings that fail, never a
 * value or a file path, and reports on no other setting. dotenv's own logging is
 * kept off here (it would print the file path, and in debug, setting names);
 * that changes nothing that is loaded. Exit 0 = PASS, 1 = FAIL.
 *
 * It does not open the database. That the session table is present and
 * readable is checked by the server at boot, which refuses to start otherwise
 * and logs "session table readable" when it is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const DOTENV_ARG = /^dotenv_config_/;
const dirArg = process.argv.slice(2).find(a => !DOTENV_ARG.test(a));
const serverDir = path.resolve(dirArg || path.join(here, '..', 'server'));
const repoServer = path.join(here, '..', 'server');

const { evaluateStoragePolicy, meetsProductionRequirements } =
  await import(new URL('../server/lib/storage-policy.js', import.meta.url));
const { evaluateStartupPolicy } = await import(new URL('../server/lib/startup-policy.js', import.meta.url));
const { parseAllowedPrivate } = await import(new URL('../server/lib/outbound.js', import.meta.url));

// The dotenv the server would load: its own dependencies when it has them,
// otherwise this repository's.
const fromServer = fs.existsSync(path.join(serverDir, 'node_modules', 'dotenv'));
const need = createRequire(path.join(fromServer ? serverDir : repoServer, 'package.json'));
const dotenv = need('dotenv');

// Exactly what dotenv/config does (config.js in dotenv 17): options from the
// environment, then from the command line, with dotenv's default path being
// .env in the working directory. The server's working directory is its
// server/ directory, so ours is too.
process.chdir(serverDir);
const options = Object.assign({}, need('dotenv/lib/env-options'), need('dotenv/lib/cli-options')(process.argv));
const custom = ['path', 'override', 'encoding', 'DOTENV_KEY'].filter(k => k in options);
const loaded = dotenv.config({ ...options, quiet: true, debug: false });

const policy = evaluateStoragePolicy(process.env);
const startup = evaluateStartupPolicy(process.env);
const pass = meetsProductionRequirements(policy) && startup.ok;

console.log('Cortex session configuration check');
const source = 'path' in options ? 'the file named by DOTENV_CONFIG_PATH / dotenv_config_path' : 'server/.env';
console.log(`  settings file:     ${source}, ${loaded.error ? 'not read (only inherited variables were used)' : 'read'}`);
if (custom.length) console.log(`  loader options:    ${custom.join(', ')} (as the server's dotenv/config applies them)`);
console.log(`  rules applied:     ${policy.rules}`);
console.log(`  storage:           ${policy.storage === 'sqlite' ? 'SQLite' : 'legacy JSON'}`);
console.log(`  session tracking:  ${policy.sessionTracking ? 'on' : 'OFF'}`);
console.log(`  secrets and keys:  ${startup.ok ? 'usable' : 'REFUSED'}`);
const local = parseAllowedPrivate(process.env.OUTBOUND_ALLOWED_PRIVATE);
console.log(`  private addresses: ${local.entries.length} allowed${local.invalid.length ? `, ${local.invalid.length} entry(ies) can't be read` : ''}`);
const refusals = [...policy.refusals, ...startup.refusals];
if (refusals.length) {
  console.log('  the server would refuse to start:');
  for (const line of refusals) console.log(`    ${line.trim()}`);
}
for (const line of startup.warnings) console.log(`  ${line}`);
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
