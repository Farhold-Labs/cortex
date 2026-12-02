/**
 * Structured, validated log fields (CORTEX-SEC-001, batch 1B).
 *
 * Logging a raw URL or a foreign error message and then trying to scrub it
 * misses whatever the scrubber doesn't recognise (URL userinfo, an encoded
 * embedded URL, an opaque key under an innocent name). So these log sites
 * don't: they log a short list of fields, each derived and checked here, and
 * nothing else. `redact.js` is still applied on top, as defence in depth.
 *
 * Every function here never throws and returns plain text safe to print.
 */
import { redactSecrets } from './redact.js';

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Free text an admin or a client chose: one line, bounded, scrubbed. */
export function safeLabel(text, max = 60) {
  if (typeof text !== 'string') return null;
  const line = redactSecrets(text.replace(CONTROL, ' ').trim());
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The origin of a URL and nothing else: scheme, host and port. No userinfo,
 * no path (a path can carry a key: `/feeds/<key>/rss`), no query, no fragment.
 */
export function urlOrigin(url) {
  try {
    const u = new URL(String(url));
    if (!/^[a-z][a-z0-9+.-]*:$/.test(u.protocol) || !u.host) return '(unparseable URL)';
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(unparseable URL)';
  }
}

/** Whether a URL carries a user name or password (fetch refuses those). */
export function urlHasCredentials(url) {
  try { const u = new URL(String(url)); return !!(u.username || u.password); } catch { return false; }
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * What kind of failure an error was, without its message: the class name and
 * a system/library code (ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT, …), taken
 * from the error or its cause, each checked against a strict pattern.
 * `fetch()` puts the reason in `cause.code`; an abort is `TimeoutError`.
 */
export function errorKind(err) {
  const name = typeof err?.name === 'string' && ERROR_NAME.test(err.name) ? err.name : 'Error';
  const code = [err?.code, err?.cause?.code, err?.cause?.name]
    .find(c => typeof c === 'string' && ERROR_CODE.test(c) && c !== name);
  return code ? `${name} ${code}` : name;
}

const PARAM_NAME = /^[A-Za-z0-9_.\-[\]]{1,40}$/;
const METHOD = /^[A-Z]{1,10}$/;

/**
 * An HTTP request for a log line: method, path without the query, and the
 * NAMES of the query parameters (never their values). A parameter name that
 * isn't plain is counted, not printed.
 */
export function requestForLog(req) {
  const method = METHOD.test(req?.method) ? req.method : 'UNKNOWN';
  let pathname = `${req?.baseUrl || ''}${req?.path || ''}` || '/';
  pathname = redactSecrets(pathname.replace(CONTROL, ''));
  if (pathname.length > 200) pathname = `${pathname.slice(0, 199)}…`;

  const names = Object.keys(req?.query && typeof req.query === 'object' ? req.query : {});
  const plain = names.filter(n => PARAM_NAME.test(n)).slice(0, 10);
  const other = names.length - plain.length;
  const query = plain.length || other
    ? ` [query: ${[...plain, ...(other ? [`+${other} other`] : [])].join(', ')}]`
    : '';
  return `${method} ${pathname}${query}`;
}
