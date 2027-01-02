// Who someone is, when they may be on another server (v2.185.14 [SECURITY]).
//
// Ids are each server's own. An allied server can give one of its people the id
// that someone here has, by chance or on purpose. Compared by id alone, their
// messages were shown as yours, and their name opened the other person's
// profile, with BLOCK on it. So: an id and the server it is from, always.
// `nodeName` is null for people on this server.

/** The server a ping's author is on; null for this one. */
export const authorNodeOf = (ping) => (ping?.isRemote ? (ping.authorNode || ping.originNode || '?') : null);

/** Is this ping by the person signed in here? Never, if it came from another server. */
export const isOwnPing = (ping, userId) => !!userId && !!ping && !ping.isRemote && ping.author_id === userId;

/** Are two pings by the same person? */
export const sameAuthor = (a, b) => a?.author_id === b?.author_id && authorNodeOf(a) === authorNodeOf(b);

/** Is someone in a list of blocked or muted people (`key`: where it keeps their id) or of contacts ('id')? */
export const inPeopleList = (list, key, userId, nodeName = null) =>
  (list || []).some(u => u[key] === userId && (u.nodeName || null) === (nodeName || null));

/** `?node=` for a person on another server, and nothing for one here. */
export const nodeQuery = (nodeName) => (nodeName ? `?node=${encodeURIComponent(nodeName)}` : '');

/**
 * Would a browser send this somewhere else than it reads (v2.185.14
 * [SECURITY])? Ids from another server go into paths. `encodeURIComponent`
 * keeps `/`, `?` and `#` in one, but leaves `..` as it is, and a browser
 * resolves that. ASCII control characters (tab, CR, LF) are stripped by URL
 * parsers before dot-segment resolution, so they are refused too (v2.185.15).
 * Only the path counts: what follows `?` can't change it.
 */
export const leavesItsPath = (endpoint) => {
  const path = String(endpoint).split('?')[0];
  // eslint-disable-next-line no-control-regex
  return /[#\\\x00-\x1f\x7f]/.test(path) || path.split('/').some(part => /^(\.|%2e){1,2}$/i.test(part));
};
