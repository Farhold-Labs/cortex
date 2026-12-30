// Which storage and session rules a server may start with (CORTEX-SEC-007,
// CORTEX-SEC-002; batch 2B).
//
// The owner's production requirements (2026-12-03): SQLite storage and session
// tracking are mandatory; the legacy JSON storage is prohibited; a missing or
// invalid setting must never quietly select something less safe.
//
// How a production server is recognised. Cortex is started by PM2
// (`pm2 start server.js`), and its settings come from server/.env through
// dotenv, which never overrides a variable the process already has. The
// documented production .env sets NODE_ENV=production, but nothing guarantees
// that line is present, so "NODE_ENV is production" is not used as the test.
// The weaker modes need the opposite: an explicit NODE_ENV=development or
// NODE_ENV=test. Anything else, including no NODE_ENV at all, gets the
// production rules. A forgotten line therefore fails closed.
//
// The weaker modes, all for development and tests only:
//   - SESSION_TRACKING_ENABLED=false on SQLite: access tokens can't be revoked
//     before they expire;
//   - the legacy JSON storage, which also needs ALLOW_INSECURE_JSON_STORAGE=true
//     and SESSION_TRACKING_ENABLED=false: nothing is revoked, bans are not
//     checked at sign-in.
//
// The messages name settings, never their values, so this can be printed by
// the owner's preflight (tools/check-session-config.mjs) without showing any
// configuration.

const DEVELOPMENT_ENVIRONMENTS = new Set(['development', 'test']);

/** The one test for "this is a development or test server" (shared since v2.185.9). */
export function isDevelopmentEnvironment(env = {}) {
  return DEVELOPMENT_ENVIRONMENTS.has(env.NODE_ENV);
}

/** '' and absent are "not set"; otherwise only the exact words count. */
function readSwitch(raw) {
  if (raw === undefined || raw === '') return 'unset';
  if (raw === 'true') return 'true';
  if (raw === 'false') return 'false';
  return 'invalid';
}

export function evaluateStoragePolicy(env = {}) {
  const development = isDevelopmentEnvironment(env);
  const useSqlite = readSwitch(env.USE_SQLITE);
  const tracking = readSwitch(env.SESSION_TRACKING_ENABLED);
  const allowJson = readSwitch(env.ALLOW_INSECURE_JSON_STORAGE);

  const sqlite = useSqlite === 'true';
  const sessionTracking = tracking !== 'false';
  const refusals = [];

  if (useSqlite === 'invalid') {
    refusals.push(
      'FATAL: USE_SQLITE is set, but not to "true" or "false"; refusing to guess which storage is meant.',
      '   Set USE_SQLITE=true in server/.env (the supported storage).',
    );
  }
  if (tracking === 'invalid') {
    refusals.push(
      'FATAL: SESSION_TRACKING_ENABLED is set, but not to "true" or "false"; refusing to guess.',
      '   Remove it (session tracking is on by default) or set SESSION_TRACKING_ENABLED=true.',
    );
  }
  if (allowJson === 'invalid') {
    refusals.push('FATAL: ALLOW_INSECURE_JSON_STORAGE is set, but not to "true" or "false"; refusing to guess.');
  }

  if (useSqlite !== 'invalid' && !sqlite) {
    if (!development) {
      refusals.push(
        'FATAL: USE_SQLITE is not "true", and this is not a development or test server.',
        '   The legacy JSON storage cannot revoke sessions, end a login on sign-out, or check bans at sign-in,',
        '   and it is not permitted in production. Set USE_SQLITE=true in server/.env.',
        '   (It is available only with NODE_ENV=development or NODE_ENV=test, and only as an explicit opt-in.)',
      );
    } else if (allowJson !== 'true') {
      refusals.push(
        'FATAL: USE_SQLITE is not "true", so this server would use the legacy JSON storage.',
        '   JSON storage cannot revoke sessions, end a login on sign-out, or check bans at sign-in.',
        '   Set USE_SQLITE=true in server/.env (the supported storage).',
        '   For a throwaway local experiment only: ALLOW_INSECURE_JSON_STORAGE=true and SESSION_TRACKING_ENABLED=false.',
      );
    } else if (sessionTracking) {
      refusals.push(
        'FATAL: ALLOW_INSECURE_JSON_STORAGE=true, but SESSION_TRACKING_ENABLED is not "false".',
        '   JSON storage cannot track or revoke sessions. Set SESSION_TRACKING_ENABLED=false to acknowledge that,',
        '   or set USE_SQLITE=true.',
      );
    }
  }

  if (sqlite && tracking === 'false' && !development) {
    refusals.push(
      'FATAL: SESSION_TRACKING_ENABLED=false, and this is not a development or test server.',
      '   Without session tracking a signed-out or revoked access token keeps working until it expires,',
      '   which production does not permit. Remove SESSION_TRACKING_ENABLED=false from server/.env.',
    );
  }

  return {
    ok: refusals.length === 0,
    storage: sqlite ? 'sqlite' : 'json',
    sessionTracking,
    development,
    // What the decision was based on, in words safe to print.
    rules: development ? 'development/test (NODE_ENV says so)' : 'production (NODE_ENV is not development or test)',
    refusals,
  };
}

/** True when a configuration meets the production requirements as such. */
export function meetsProductionRequirements(policy) {
  return policy.ok && policy.storage === 'sqlite' && policy.sessionTracking === true;
}
