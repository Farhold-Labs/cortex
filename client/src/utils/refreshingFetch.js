// A request that survives an access token expiring (CORTEX-SEC-012).
//
// The access token lasts about an hour. The app's own requests refresh it and
// ask again (useAPI.js); the encryption requests did not, so opening the app
// after an hour asked "does this person have encryption?" with a dead token.
// Same rules as useAPI: a token stored meanwhile is tried first, the refresh is
// the shared single-flight one, and a login that has ended is not refreshed.
//
// The retry is only ever made as the same person. Someone else may have signed
// in on this page while the request was out, and it must not be sent as them.

import { storage } from './storage.js';
import { refreshAccessToken, hasRefreshToken } from './sessionRefresh.js';

const FINAL = new Set(['SESSION_REVOKED', 'SESSION_EXPIRED', 'STEP_UP_REQUIRED']);

function personOf(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part)).userId || null;
  } catch {
    return null;
  }
}

async function codeOf(res) {
  try { return (await res.clone().json())?.code ?? null; } catch { return null; }
}

export async function refreshingFetch(url, options, token) {
  const person = personOf(token);
  const samePerson = (other) => !!person && personOf(other) === person;
  const send = (bearer) => fetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${bearer}` } });

  let res = await send(token);
  if (res.status !== 401 || FINAL.has(await codeOf(res))) return res;

  const stored = storage.getToken();
  if (stored && stored !== token) {
    if (!samePerson(stored)) return res;
    res = await send(stored);
    if (res.status !== 401 || FINAL.has(await codeOf(res))) return res;
  }
  if (hasRefreshToken()) {
    const fresh = await refreshAccessToken();
    if (fresh && samePerson(fresh)) res = await send(fresh);
  }
  return res;
}
