/**
 * Keep credentials out of logs (CORTEX-SEC-001, v2.179.1).
 *
 * Cortex accepts a session token in a `?token=` query (media players and
 * Android downloads can't send a header), so a request URL can carry a live
 * credential. So can an admin-configured feed URL (`?apikey=`), and an error
 * message can quote either. Anything that logs a URL or an error text that
 * might contain one passes it through here first.
 *
 * Two layers, because either alone misses something:
 *   1. query parameters whose NAME says they hold a secret lose their value;
 *   2. anything shaped like a JWT is replaced wherever it appears, whatever
 *      the parameter (or path segment, or sentence) it sits in.
 * Everything else (path, other parameter names and values) is kept, so the
 * log still says which route was called and how.
 */

export const REDACTED = '[REDACTED]';

// Matched against the whole parameter name, case-insensitively.
const SENSITIVE_PARAM = /^(token|access_?token|refresh_?token|id_?token|auth|authorization|bearer|jwt|session|sessionid|sid|api_?key|apikey|key|secret|client_?secret|password|passwd|pass|pwd|signature|sig|code|x-plex-token|x-emby-token|manage_?token|feed_?token)$/i;

// header.payload.signature, each base64url. Headers of real JWTs start "eyJ".
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

// key=value pairs in a query string or a URL-ish fragment of free text.
const PAIR = /([?&;])([^=&#\s]+)=([^&#\s]*)/g;

/** Redact secrets from any text: JWTs anywhere, and sensitive query values. */
export function redactSecrets(text) {
  if (text === null || text === undefined) return text;
  return String(text)
    .replace(JWT, REDACTED)
    .replace(PAIR, (whole, sep, name, value) => {
      let decoded = name;
      try { decoded = decodeURIComponent(name); } catch { /* keep the raw name */ }
      return SENSITIVE_PARAM.test(decoded) && value !== '' ? `${sep}${name}=${REDACTED}` : whole;
    });
}

/**
 * Redact a URL for logging. Accepts absolute URLs and request paths
 * (`req.originalUrl`). Never throws; what can't be parsed is still scrubbed
 * as text.
 */
export function redactUrl(url) {
  return redactSecrets(url);
}
