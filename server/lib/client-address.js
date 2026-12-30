// Whose address a request came from (v2.185.10, NEON-021).
//
// X-Forwarded-For is written by every proxy on the way, each adding the address
// it was reached from at the END. What stands before that was sent by the
// client, and can say anything. Until v2.185.10 the first entry was taken: the
// one address in the list that anyone can choose. It decided the limit on new
// sockets and was written into the activity log and the list of signed-in
// devices.
//
// Express already knows how to read the list from the trusted end, given how
// many proxies there are. This asks it, for sockets too, which Express never
// sees.

import net from 'node:net';

const NAMED = new Set(['loopback', 'linklocal', 'uniquelocal']);
const MAX_HOPS = 10;

/**
 * TRUST_PROXY: how many proxies are in front of the server (default 1), or
 * which addresses they have: a comma-separated list of addresses, ranges, and
 * `loopback`, `linklocal`, `uniquelocal`. 0: none, the server is reached
 * directly. "true" is refused: it would believe the client.
 * @returns {{ value: number|string[] } | { error: string }}
 */
export function parseTrustProxy(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: 1 };
  if (/^\d{1,2}$/.test(text) && Number(text) <= MAX_HOPS) return { value: Number(text) };
  const list = text.split(',').map(s => s.trim()).filter(Boolean);
  const valid = (entry) => {
    if (NAMED.has(entry)) return true;
    const [address, bits, ...more] = entry.split('/');
    const family = net.isIP(address);
    if (!family || more.length) return false;
    // A range of everything is "true" by another name.
    return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) >= 1 && Number(bits) <= (family === 4 ? 32 : 128));
  };
  if (!list.length || !list.every(valid)) {
    return { error: 'TRUST_PROXY must be the number of proxies in front of this server (0 to 10), or a comma-separated list of their addresses.' };
  }
  return { value: list };
}

const plain = (address) => {
  const text = String(address || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
  return net.isIP(text) ? text.toLowerCase() : null;
};

/**
 * The address of whoever made this request: the nearest one that isn't a
 * trusted proxy's. `trust` is Express's own compiled setting
 * (`app.get('trust proxy fn')`), so a socket and a request are judged alike.
 * An entry that isn't an address is never used as one.
 */
export function clientAddress(req, trust) {
  const direct = plain(req.socket?.remoteAddress) || 'unknown';
  const header = req.headers?.['x-forwarded-for'];
  const named = header ? String(header).split(',').map(s => s.trim()).reverse() : [];
  let address = direct;
  for (let hop = 0; hop < named.length; hop++) {
    if (!trust(address, hop)) break;
    const next = plain(named[hop]);
    if (!next) break;
    address = next;
  }
  return address;
}

/**
 * What to count an address under. An IPv6 subscriber has a whole /64 to pick
 * addresses from, so it is counted as one.
 */
export function addressKey(address) {
  if (net.isIP(address) !== 6) return address;
  const [head, tail = ''] = address.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = address.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${full.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
