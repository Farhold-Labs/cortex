/**
 * Keep credentials out of logs (CORTEX-SEC-001, v2.179.1; batch 1B).
 *
 * This is the DEFENCE IN DEPTH layer, not the main control. The main control
 * is not to log raw URLs or foreign error text at all: the two sites the audit
 * found now log a few validated fields (`lib/log-fields.js`). This helper is
 * for text that still has to be logged and might carry a credential.
 *
 * Cortex accepts a session token in a `?token=` query (media players and
 * Android downloads can't send a header), so a request URL can carry a live
 * credential. So can an admin-configured feed URL (`?apikey=`, or
 * `https://user:pass@host`), and an error message can quote either.
 *
 * Layers, because each alone misses something:
 *   1. URL userinfo (`scheme://user:pass@`) is removed;
 *   2. anything shaped like a JWT is replaced wherever it appears;
 *   3. query parameters whose NAME says they hold a secret lose their value;
 *   4. percent-encoded text (a parameter value, or a run with no separators,
 *      such as a fully encoded embedded URL) is decoded, up to MAX_DEPTH
 *      times, and if the decoded text holds anything layers 1–3 would remove,
 *      the whole encoded run is replaced.
 *
 * Known limit, by nature: an opaque secret under an innocent name
 * (`?q=hunter2`) is indistinguishable from data. Hence structured logging.
 */

export const REDACTED = '[REDACTED]';

// Matched against the whole parameter name, case-insensitively.
const SENSITIVE_PARAM = /^(token|access_?token|refresh_?token|id_?token|auth|authorization|bearer|jwt|session|sessionid|sid|api_?key|apikey|key|secret|client_?secret|password|passwd|pass|pwd|signature|sig|code|x-plex-token|x-emby-token|manage_?token|feed_?token)$/i;

// header.payload.signature, each base64url. Headers of real JWTs start "eyJ".
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

// scheme://userinfo@ — everything between the scheme and an @ that comes
// before the host's end. Also matches a bare "//user:pass@host".
const USERINFO = /((?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/)[^\s/?#@"'<>]*@/g;

// key=value pairs in a query string, or standing alone in free text
// ("… detail: token=…").
const PAIR = /(^|[?&;\s])([^=&#\s?;]+)=([^&#\s]*)/g;

// A run of URL characters, with no separators, holding at least one %XX.
const ENCODED_RUN = /[^\s?&#=/"'<>]*%[0-9A-Fa-f]{2}[^\s?&#=/"'<>]*/g;

const MAX_DEPTH = 3;

function decodeOnce(text) {
  try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; }
}

// Does this decoded text hold something the layers would remove?
function holdsSecret(decoded, depth) {
  return scrub(decoded, depth + 1) !== decoded;
}

function scrub(text, depth) {
  if (depth > MAX_DEPTH) return text;
  return text
    .replace(USERINFO, (whole, scheme) => `${scheme}${REDACTED}@`)
    .replace(JWT, REDACTED)
    .replace(PAIR, (whole, sep, name, value) => {
      if (value === '') return whole;
      const decodedName = decodeOnce(name);
      if (SENSITIVE_PARAM.test(decodedName)) return `${sep}${name}=${REDACTED}`;
      const decoded = decodeOnce(value);
      if (decoded !== value && holdsSecret(decoded, depth)) return `${sep}${name}=${REDACTED}`;
      return whole;
    })
    .replace(ENCODED_RUN, (run) => {
      const decoded = decodeOnce(run);
      return decoded !== run && holdsSecret(decoded, depth) ? REDACTED : run;
    });
}

/** Redact secrets from any text. Never throws; null and undefined pass through. */
export function redactSecrets(text) {
  if (text === null || text === undefined) return text;
  return scrub(String(text), 0);
}

/**
 * Redact a URL for logging. Accepts absolute URLs and request paths
 * (`req.originalUrl`). Never throws; what can't be parsed is still scrubbed
 * as text.
 */
export function redactUrl(url) {
  return redactSecrets(url);
}
