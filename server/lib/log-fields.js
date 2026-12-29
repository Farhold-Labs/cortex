/**
 * Fixed diagnostic fields for two log lines (CORTEX-SEC-001, batch 1C).
 *
 * Batch 1B logged validated *projections* of outside text: the admin's feed
 * label, the feed's host, the request path, query parameter names and an
 * error's own name/code, each trimmed or pattern-checked. Codex's verification
 * of 1B showed a synthetic marker survives each of them: a credential can sit
 * in a label, a host, a path segment, a query parameter NAME or a code-shaped
 * error field. Checking the shape of outside text does not make it safe.
 *
 * So these lines print only values chosen here, from closed sets:
 *   - an HTTP method from a fixed list, else OTHER;
 *   - the route TEMPLATE Express matched (code-defined, e.g. /api/messages/:id),
 *     and only if it is one the caller lists, else "unlisted route";
 *   - query parameter names only from a fixed list of recognised names, and
 *     a count of the rest;
 *   - a user id only in the form the server generates (user-<uuid>);
 *   - for a feed: its position in the configured list (a number), where the
 *     list came from (settings or NEWS_RSS_FEEDS), the scheme (http, https,
 *     or a fixed word), and a failure CLASS from a fixed table keyed on known
 *     error codes. The code itself, the label, the host, the path and the
 *     message are never printed.
 *
 * Each builder catches everything (getters, odd prototypes) and falls back to
 * a fixed line, and never coerces an object to a string. The result still
 * passes through redactSecrets() as defence in depth; for fixed text it is a
 * no-op.
 */
import { redactSecrets } from './redact.js';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** GET, POST, … from a fixed list; anything else is OTHER. */
export function methodForLog(method) {
  return typeof method === 'string' && METHODS.has(method) ? method : 'OTHER';
}

/**
 * The route template Express matched, if it is one of `known` (literal
 * strings from the code). Never the request's own path: a caller can put
 * anything in a path segment.
 */
export function routeForLog(req, known) {
  try {
    const template = req?.route?.path;
    return typeof template === 'string' && known.includes(template) ? template : 'unlisted route';
  } catch {
    return 'unlisted route';
  }
}

/**
 * Which recognised query parameters were present (names from `known`, in
 * that order), and how many others. A caller chooses parameter names, so an
 * unrecognised one is counted, never printed.
 */
export function queryForLog(query, known) {
  try {
    if (!query || typeof query !== 'object') return '';
    const names = Object.keys(query);
    const present = known.filter(n => Object.hasOwn(query, n));
    const other = names.length - present.length;
    if (!present.length && !other) return '';
    return ` [query: ${[...present, ...(other ? [`+${other} other`] : [])].join(', ')}]`;
  } catch {
    return ' [query: not readable]';
  }
}

// The forms the server generates: `user-${uuidv4()}` at registration and
// `user-cp-${randomUUID()}` for cross-port accounts.
const USER_ID = /^user-(?:cp-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A user id only in the server-generated form; anything else is not printed. */
export function userIdForLog(id) {
  return typeof id === 'string' && USER_ID.test(id) ? id : '(id not in the generated form)';
}

/** The deprecation warning for a legacy route. */
export function deprecatedCallLine(req, { routes, queryNames }) {
  try {
    return redactSecrets(`DEPRECATED: ${methodForLog(req?.method)} ${routeForLog(req, routes)}${queryForLog(req?.query, queryNames)} called by user ${userIdForLog(req?.user?.userId)}`);
  } catch {
    return 'DEPRECATED: a legacy route was called (details not readable)';
  }
}

/** http or https; anything else is a fixed word. */
export function urlSchemeForLog(url) {
  try {
    if (typeof url !== 'string') return 'invalid URL';
    const { protocol } = new URL(url);
    if (protocol === 'https:') return 'https';
    if (protocol === 'http:') return 'http';
    return 'unsupported scheme';
  } catch {
    return 'invalid URL';
  }
}

/** Whether a URL carries a user name or password (fetch refuses those). */
export function urlHasCredentials(url) {
  try {
    if (typeof url !== 'string') return false;
    const u = new URL(url);
    return !!(u.username || u.password);
  } catch {
    return false;
  }
}

// Known failure codes (Node, undici, OpenSSL) → a fixed description. The code
// only selects a row; it is never printed.
const FAILURE_BY_CODE = new Map([
  ['ECONNREFUSED', 'connection refused'],
  ['ECONNRESET', 'connection reset'],
  ['EPIPE', 'connection reset'],
  ['UND_ERR_SOCKET', 'connection closed by the server'],
  ['UND_ERR_CLOSED', 'connection closed by the server'],
  ['ENOTFOUND', 'name lookup failed'],
  ['EAI_AGAIN', 'name lookup failed'],
  ['ETIMEDOUT', 'timed out'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timed out'],
  ['UND_ERR_HEADERS_TIMEOUT', 'timed out'],
  ['UND_ERR_BODY_TIMEOUT', 'timed out'],
  ['EHOSTUNREACH', 'host unreachable'],
  ['ENETUNREACH', 'network unreachable'],
  ['CERT_HAS_EXPIRED', 'TLS certificate refused'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'TLS certificate refused'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'TLS certificate refused'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'TLS certificate refused'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'TLS certificate refused'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'TLS certificate refused'],
  ['ERR_INVALID_URL', 'invalid URL'],
  ['UND_ERR_RES_EXCEEDED_MAX_SIZE', 'response too large'],
  ['OUTBOUND_BLOCKED', 'the address is one this server does not connect to'],
  ['OUTBOUND_REDIRECT', 'too many redirects'],
]);
const FAILURE_BY_NAME = new Map([
  ['TimeoutError', 'timed out'],
  ['AbortError', 'aborted'],
]);

/** What kind of failure, from fixed tables; unknown is "other failure". */
export function feedFailureClass(err, url) {
  try {
    if (urlHasCredentials(url)) return 'the URL contains a user name or password, which fetch refuses';
    const scheme = urlSchemeForLog(url);
    if (scheme === 'invalid URL' || scheme === 'unsupported scheme') return scheme;
    for (const code of [err?.code, err?.cause?.code]) {
      if (typeof code === 'string' && FAILURE_BY_CODE.has(code)) return FAILURE_BY_CODE.get(code);
    }
    for (const name of [err?.name, err?.cause?.name]) {
      if (typeof name === 'string' && FAILURE_BY_NAME.has(name)) return FAILURE_BY_NAME.get(name);
    }
  } catch { /* fall through */ }
  return 'other failure';
}

/**
 * The RSS failure line: which feed by position and list, its scheme and the
 * failure class. `src.position` and `src.list` are set by the server from
 * the configured list, never from the feed.
 */
export function feedFailureLine(src, err) {
  try {
    const position = Number.isSafeInteger(src?.position) && src.position > 0 ? src.position : '?';
    const list = src?.list === 'env' ? 'NEWS_RSS_FEEDS' : 'the crawl bar settings';
    return redactSecrets(`RSS feed error: feed ${position} in ${list} (${urlSchemeForLog(src?.url)}): ${feedFailureClass(err, src?.url)}`);
  } catch {
    return 'RSS feed error: a feed failed (details not readable)';
  }
}
