// The secrets and switches a server may start with (v2.185.9, NEON-020).
//
// storage-policy.js decided in batch 2B that a server is a development or test
// one only when NODE_ENV says exactly so, because nothing guarantees that a
// production .env has the line. The other start-up checks went on asking
// "is NODE_ENV production?", so on a server without it they all stood aside:
// it would start with the signing secret printed in this repository. They
// share the one rule now.
//
// Messages name settings, never values: the owner's preflight prints them.

import { isDevelopmentEnvironment } from './storage-policy.js';

/** Used when none is set, on a development or test server only. */
export const DEVELOPMENT_JWT_SECRET = 'cortex-dev-secret-DO-NOT-USE-IN-PROD';

// Anyone can read these in the source or its history.
const PUBLISHED_JWT_SECRETS = new Set([
  DEVELOPMENT_JWT_SECRET,
  'your-super-secret-key-change-me-in-production', // server/.env.example
  'cortex-default-secret-CHANGE-ME',
  'your-secret-key', // README.md
]);
const MIN_JWT_SECRET_LENGTH = 32;

/** AES-256 keys, each 32 bytes written as 64 hex characters. */
const HEX_KEYS = ['EMAIL_ENCRYPTION_KEY', 'WAVE_PARTICIPATION_KEY', 'PUSH_SUBSCRIPTION_KEY', 'CREW_MEMBERSHIP_KEY', 'CRAWL_SECRET_KEY'];

const NEW_SECRET = '   Make one with: node -e "console.log(require(\'crypto\').randomBytes(64).toString(\'hex\'))"';
const SIGNS_OUT = '   and put it in server/.env. Everyone signs in again, and Jellyfin and Plex are connected again.';

/** What is wrong with the signing secret, or null. */
export function jwtSecretProblem(secret) {
  if (!secret) return 'missing';
  if (PUBLISHED_JWT_SECRETS.has(secret.trim())) return 'published';
  return secret.length < MIN_JWT_SECRET_LENGTH ? 'short' : null;
}

export function evaluateStartupPolicy(env = {}) {
  const development = isDevelopmentEnvironment(env);
  const refusals = [];
  const warnings = [];

  const problem = jwtSecretProblem(env.JWT_SECRET);
  if (problem) {
    const what = {
      missing: 'JWT_SECRET is not set.',
      published: 'JWT_SECRET is an example value from Cortex\'s own files, which anyone can read and use to sign in as anyone.',
      short: `JWT_SECRET is shorter than ${MIN_JWT_SECRET_LENGTH} characters, which can be guessed.`,
    }[problem];
    if (development) warnings.push(`⚠️  WARNING: ${what} Allowed on a development or test server only.`);
    else refusals.push(`FATAL: ${what}`, NEW_SECRET, problem === 'missing' ? '   and put it in server/.env.' : SIGNS_OUT);
  }

  // A key of the wrong shape encrypts nothing: each write fails and falls back
  // to plain text. Refused everywhere, as EMAIL_ENCRYPTION_KEY's length was.
  for (const name of HEX_KEYS) {
    if (env[name] && !/^[0-9a-f]{64}$/i.test(env[name])) {
      refusals.push(`FATAL: ${name} must be exactly 64 hexadecimal characters (32 bytes).`,
        '   Make one with: openssl rand -hex 32. If data was already encrypted with the old value, ask before replacing it.');
    }
  }

  // Asked for by name, so honoured whatever kind of server this is.
  if (env.REQUIRE_DB_ENCRYPTION && !['true', 'false'].includes(env.REQUIRE_DB_ENCRYPTION)) {
    refusals.push('FATAL: REQUIRE_DB_ENCRYPTION is set, but not to "true" or "false"; refusing to guess.');
  } else if (env.REQUIRE_DB_ENCRYPTION === 'true' && !env.DB_ENCRYPTION_KEY) {
    refusals.push('FATAL: REQUIRE_DB_ENCRYPTION is true but DB_ENCRYPTION_KEY is not set');
  }

  if (env.SEED_DEMO_DATA === 'true' && !development) {
    warnings.push('⚠️  SEED_DEMO_DATA=true is ignored: demo accounts have a published password, so only a server with NODE_ENV=development or test makes them.');
  }
  return { ok: refusals.length === 0, development, refusals, warnings };
}

const hostOf = (value) => { try { return new URL(value).host.toLowerCase(); } catch { return null; } };

/**
 * Whether the page asking is this same site. A browser sends Origin on its own
 * site's POSTs too, so "no Origin" is not the test. Sec-Fetch-Site is the
 * browser's own word for it, which a page can't set and a proxy doesn't change:
 * where it is given, it decides. Without it (an older browser) the name the
 * request was sent to is compared, and an http page is not this site's when
 * the request came over https.
 */
export function isSameOrigin(origin, headers = {}) {
  const site = headers['sec-fetch-site'];
  if (site && site !== 'none') return site === 'same-origin';
  const host = hostOf(origin);
  if (!host || host !== String(headers.host || '').toLowerCase()) return false;
  const cameOver = String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return cameOver !== 'https' || new URL(origin).protocol === 'https:';
}

/** May a page at `origin` read this server's answers? */
export function originAllowed(origin, { headers, allowedOrigins, strict, development }) {
  if (!origin) return true;
  if (development && (!strict || !allowedOrigins?.length)) return true;
  if (!allowedOrigins?.length) return isSameOrigin(origin, headers);
  return allowedOrigins.includes(origin);
}

/**
 * The host an http request is sent on to over https: the one it asked for when
 * this server is known by that name, else the first name it is known by. Host
 * is the request's word, so an unknown one never becomes a redirect.
 * With no name configured, only a well-formed one.
 */
export function httpsRedirectHost(asked, knownUrls = []) {
  const known = knownUrls.map(hostOf).filter(Boolean);
  const host = String(asked || '').toLowerCase();
  if (known.length) return known.includes(host) ? host : known[0];
  return /^[a-z0-9.-]+(:\d{1,5})?$/.test(host) ? host : null;
}
