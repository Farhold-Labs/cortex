// Requests this server makes to an address somebody gave it (v2.185.9,
// NEON-018).
//
// An ally's address, a Jellyfin or Plex server, a webhook, a news feed and a
// browser's push endpoint are all chosen by a person, and this server sits
// somewhere they don't: next to its own database port, on its owner's home
// network, or beside a cloud provider's credentials service. A plain fetch()
// goes wherever the name leads, so every such request goes through here.
//
// The decision is made on the ADDRESS, at the moment of connecting: the lookup
// that opens the socket is the one that is checked, so a name that answers
// differently the second time gains nothing, and neither does a redirect,
// which is a new connection and is checked again.
//
//   public  - allowed.
//   local   - this machine and private networks: only when the operator lists
//             the address in OUTBOUND_ALLOWED_PRIVATE, or on a development or
//             test server (the rule in storage-policy.js).
//   never   - link-local (where cloud credentials services answer), multicast
//             and reserved ranges. No setting opens these.
//
// Fixed addresses written in the code (Giphy, plex.tv, Resend and so on) are
// not a person's to choose and stay on fetch().

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import zlib from 'node:zlib';
import { Readable, Transform, pipeline } from 'node:stream';
import { isDevelopmentEnvironment } from './storage-policy.js';

function blockList(...subnets) {
  const list = new net.BlockList();
  for (const [address, bits, family] of subnets) list.addSubnet(address, bits, family || 'ipv4');
  return list;
}

const V4_NEVER = blockList(
  ['0.0.0.0', 8], ['169.254.0.0', 16], ['100.100.100.200', 32], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]);
const V4_LOCAL = blockList(['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]);
const V6_LOCAL = blockList(['::1', 128, 'ipv6'], ['fc00::', 7, 'ipv6']);
const V6_PUBLIC = blockList(['2000::', 3, 'ipv6']);
// Inside 2000::/3 but not somebody's server: tunnels that carry an IPv4
// address (Teredo, 6to4), documentation and protocol assignments; and one
// cloud credentials service that lives among the private addresses.
const V6_NEVER = blockList(['2001::', 23, 'ipv6'], ['2001:db8::', 32, 'ipv6'], ['2002::', 16, 'ipv6'], ['3fff::', 20, 'ipv6'], ['fd00:ec2::', 32, 'ipv6']);

/** The eight groups of an IPv6 address, or null. */
function groupsOf(address) {
  let text;
  try { text = new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { return null; }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const all = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return all.length === 8 ? all.map(g => parseInt(g, 16)) : null;
}

/** The IPv4 address an IPv6 one stands for (mapped, or through NAT64), or null. */
function embeddedV4(groups) {
  const mapped = groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0);
  if (!mapped && !nat64) return null;
  return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
}

const withoutZone = (address) => String(address).replace(/%.*$/, '');

/** 'public', 'local' or 'never'. Anything unreadable is 'never'. */
export function classifyAddress(raw) {
  const address = withoutZone(raw);
  if (net.isIPv4(address)) {
    if (V4_NEVER.check(address, 'ipv4')) return 'never';
    return V4_LOCAL.check(address, 'ipv4') ? 'local' : 'public';
  }
  if (!net.isIPv6(address)) return 'never';
  const groups = groupsOf(address);
  if (!groups) return 'never';
  const v4 = embeddedV4(groups);
  if (v4) return classifyAddress(v4);
  if (V6_NEVER.check(address, 'ipv6')) return 'never';
  if (V6_LOCAL.check(address, 'ipv6')) return 'local';
  return V6_PUBLIC.check(address, 'ipv6') ? 'public' : 'never';
}

/** As plain IPv4 when it stands for one, so a list names it once. */
function plainAddress(raw) {
  const address = withoutZone(raw);
  if (!net.isIPv6(address)) return address;
  const groups = groupsOf(address);
  return (groups && embeddedV4(groups)) || address;
}

/**
 * OUTBOUND_ALLOWED_PRIVATE: a comma-separated list of addresses or ranges,
 * each with an optional port: 192.168.1.20, 192.168.1.0/24, 127.0.0.1:8096,
 * [fd12::5]:8096. Names are not accepted: whoever runs a name's DNS would be
 * choosing the address. An entry that can't be read opens nothing.
 */
export function parseAllowedPrivate(raw) {
  const entries = [];
  const invalid = [];
  for (const item of String(raw || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const m = item.match(/^\[([^\]]+)\](?::(\d+))?$/) || item.match(/^([\d.]+(?:\/\d+)?)(?::(\d+))?$/) || item.match(/^([0-9a-f:.]+(?:\/\d+)?)$/i);
    const [address, bits] = (m?.[1] || '').split('/');
    const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
    const port = m?.[2] ? Number(m[2]) : null;
    const size = bits === undefined ? (family === 'ipv4' ? 32 : 128) : Number(bits);
    if (!family || size < 1 || size > (family === 'ipv4' ? 32 : 128) || (port !== null && (port < 1 || port > 65535))) {
      invalid.push(item);
      continue;
    }
    entries.push({ list: blockList([address, size, family]), family, port });
  }
  return { entries, invalid };
}

// The ports fetch() refuses, kept: mail, shells, name services and the like
// are not something a web address should reach.
const REFUSED_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103,
  104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

/** The request was not made, because of where it would have gone. */
export class OutboundBlockedError extends Error {
  constructor() {
    // Never the address: this can be logged. Admins see it; anyone else gets
    // UNREACHABLE_TEXT.
    super("The address is on this server's own machine or network, or is one it never connects to (see OUTBOUND_ALLOWED_PRIVATE)");
    this.name = 'OutboundBlockedError';
    this.code = 'OUTBOUND_BLOCKED';
  }
}

/** For the person who typed the address. The same words whether it was refused
 *  or didn't answer, so asking says nothing about what is on this network. */
export const UNREACHABLE_TEXT = "Couldn't connect to that address. If it is on this server's own network, the server's admin has to allow it first (OUTBOUND_ALLOWED_PRIVATE).";

/** Did a request fail before anything answered: refused, unreachable or too slow? */
export function neverAnswered(err) {
  return ['TimeoutError', 'AbortError', 'OutboundBlockedError'].includes(err?.name) || err?.message === 'fetch failed'
    || err?.code === 'OUTBOUND_REDIRECT';
}

const NULL_BODY = new Set([204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// Longer than any caller's own limit: what ends a connection nobody is reading.
const IDLE_MS = 120000;

function sizeLimit(maxBytes) {
  let seen = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      seen += chunk.length;
      if (seen > maxBytes) done(Object.assign(new Error('The answer is too large'), { code: 'UND_ERR_RES_EXCEEDED_MAX_SIZE' }));
      else done(null, chunk);
    },
  });
}

function decoder(encoding) {
  switch (String(encoding || '').trim().toLowerCase()) {
    case 'gzip': case 'x-gzip': return zlib.createGunzip();
    case 'deflate': return zlib.createInflate();
    case 'br': return zlib.createBrotliDecompress();
    default: return null;
  }
}

export function createOutbound(env = {}, { lookup = dns.lookup, interfaces = os.networkInterfaces } = {}) {
  const development = isDevelopmentEnvironment(env);
  const { entries, invalid } = parseAllowedPrivate(env.OUTBOUND_ALLOWED_PRIVATE);

  // One of this machine's own addresses, public or not: a connection to it
  // never leaves the machine, so no firewall in front of it is asked.
  const isOwn = (address) => Object.values(interfaces()).flat().some(i => i && plainAddress(i.address) === address);

  /** May this server connect to this address and port? */
  function allows(raw, port) {
    const kind = classifyAddress(raw);
    if (kind === 'never') return false;
    const address = plainAddress(raw);
    // Two Cortex servers on one machine find each other by its public
    // address: its web ports are open to everyone anyway. Its others aren't.
    if (kind === 'public' && (port === 80 || port === 443 || !isOwn(address))) return true;
    if (development) return true;
    const family = net.isIPv4(address) ? 'ipv4' : 'ipv6';
    return entries.some(e => e.family === family && (e.port === null || e.port === port) && e.list.check(address, family));
  }

  const guardedLookup = (port) => (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, found) => {
      if (err) return callback(err);
      const usable = found.filter(a => allows(a.address, port));
      if (!usable.length) return callback(new OutboundBlockedError());
      if (options?.all) return callback(null, usable);
      return callback(null, usable[0].address, usable[0].family);
    });
  };

  // An agent decides for everything that is sent through it, so a library that
  // makes its own requests (web-push) is held to the same rule.
  const guarded = (Agent) => class extends Agent {
    createConnection(options, callback) {
      const port = Number(options.port);
      const host = String(options.host || '');
      // A literal address is connected to without a lookup.
      if (REFUSED_PORTS.has(port) || !host || (net.isIP(withoutZone(host)) && !allows(host, port))) {
        // Told as a failed connection is: an error event on the request.
        callback(new OutboundBlockedError());
        return undefined;
      }
      return super.createConnection({ ...options, lookup: guardedLookup(port) }, callback);
    }
  };
  // No connection is kept for a later request: each is opened, and so checked, anew.
  const agents = { 'http:': new (guarded(http.Agent))({ keepAlive: false }), 'https:': new (guarded(https.Agent))({ keepAlive: false }) };

  function send(url, { method, headers, body, signal }) {
    return new Promise((resolve, reject) => {
      // As fetch() fails, so callers that knew its errors know these.
      const fail = (err) => reject(signal?.aborted ? signal.reason
        : err instanceof OutboundBlockedError ? err
          : Object.assign(new TypeError('fetch failed', { cause: err }), { code: err.code }));
      const transport = url.protocol === 'https:' ? https : http;
      const request = transport.request({
        protocol: url.protocol, hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search, method, headers, agent: agents[url.protocol], signal,
      }, resolve);
      request.setTimeout(IDLE_MS, () => request.destroy(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })));
      request.on('error', fail);
      request.end(body ?? undefined);
    });
  }

  function toResponse(message, { method, signal, maxBytes }) {
    const headers = new Headers();
    for (let i = 0; i < message.rawHeaders.length; i += 2) headers.append(message.rawHeaders[i], message.rawHeaders[i + 1]);
    const init = { status: message.statusCode, statusText: message.statusMessage, headers };
    // An answer to HEAD describes a body and has none.
    if (method === 'HEAD' || NULL_BODY.has(message.statusCode)) { message.resume(); return new Response(null, init); }
    const steps = [message, decoder(headers.get('content-encoding')), maxBytes ? sizeLimit(maxBytes) : null].filter(Boolean);
    const last = steps[steps.length - 1];
    if (steps.length > 1) pipeline(steps, () => { /* the reader of `last` hears of it */ });
    if (signal) {
      const abort = () => last.destroy(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      last.once('close', () => signal.removeEventListener('abort', abort));
    }
    last.on('error', () => { /* likewise; unread, it must not end the process */ });
    return new Response(Readable.toWeb(last), init);
  }

  /**
   * fetch() for an address somebody gave. Answers with a Response. Different
   * from fetch() in that a redirect is an error unless `redirect: 'follow'` is
   * asked for (GET only, each hop checked), and `maxBytes` limits the answer.
   */
  async function outboundFetch(input, { method = 'GET', headers = {}, body, signal, redirect = 'error', maxBytes = 0 } = {}) {
    let url = new URL(input);
    const sent = { accept: '*/*', 'user-agent': 'Cortex', 'accept-encoding': 'gzip, deflate, br' };
    for (const [name, value] of Object.entries(headers)) if (value !== undefined && value !== null) sent[name.toLowerCase()] = String(value);
    if (body !== undefined && body !== null) sent['content-length'] = Buffer.byteLength(body);
    for (let hop = 0; ; hop++) {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https addresses can be requested');
      if (url.username || url.password) throw new TypeError('An address with a user name or password in it is not requested');
      signal?.throwIfAborted();
      const message = await send(url, { method, headers: sent, body, signal });
      if (!REDIRECTS.has(message.statusCode)) {
        try { return toResponse(message, { method, signal, maxBytes }); } catch (err) { message.destroy(); throw err; } // a status no Response can have
      }
      message.destroy();
      if (redirect !== 'follow' || method !== 'GET' || !message.headers.location || hop >= 5) {
        throw Object.assign(new TypeError('The address sends requests on to another one'), { code: 'OUTBOUND_REDIRECT' });
      }
      const next = new URL(message.headers.location, url);
      if (next.origin !== url.origin) {
        // Only what any stranger's request would say goes on to another site.
        for (const name of Object.keys(sent)) if (!['accept', 'user-agent', 'accept-encoding'].includes(name)) delete sent[name];
      }
      url = next;
    }
  }

  /** A plain http address that is allowed only because it is local and the operator said so. */
  function isAllowedLocal(input) {
    let url;
    try { url = new URL(input); } catch { return false; }
    const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    return !!net.isIP(host) && classifyAddress(host) === 'local' && allows(host, port);
  }

  return { fetch: outboundFetch, httpsAgent: agents['https:'], allows, isAllowedLocal, invalidEntries: invalid, allowedCount: entries.length };
}

const outbound = createOutbound(process.env);
export const outboundFetch = outbound.fetch;
export default outbound;
