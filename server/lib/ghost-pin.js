// The PIN of hidden waves, and which logins have entered it (v2.185.10, NEON-023).
//
// The app sends SHA-256 of the PIN, and that was what was stored and compared:
// a PIN of four digits has ten thousand of those, computed in no time. It is
// kept as scrypt of that now, with a salt of its own.

import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const COST = { N: 16384, r: 8, p: 1 };
const CLIENT_HASH = /^[0-9a-f]{64}$/i;

export const isClientPinHash = (v) => typeof v === 'string' && CLIENT_HASH.test(v);
/** Stored before v2.185.10: what the app sent, as it was. */
export const isLegacyPin = isClientPinHash;

export async function hashPin(clientHash) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(clientHash.toLowerCase(), salt, 32, COST);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function pinMatches(stored, clientHash) {
  if (!isClientPinHash(clientHash) || typeof stored !== 'string') return false;
  if (isLegacyPin(stored)) return crypto.timingSafeEqual(Buffer.from(stored.toLowerCase()), Buffer.from(clientHash.toLowerCase()));
  const [kind, salt, key] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !key) return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(clientHash.toLowerCase(), Buffer.from(salt, 'base64'), 32, COST);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/**
 * Entering the PIN opens hidden waves for the login it was entered in, not for
 * the account everywhere, and until `idleMs` after they were last used.
 */
export class GhostUnlocks {
  constructor({ idleMs = 5 * 60 * 1000 } = {}) { this.idleMs = idleMs; this.openUntil = new Map(); }

  open(login, now = Date.now()) { if (login) this.openUntil.set(login, now + this.idleMs); }
  isOpen(login, now = Date.now()) { return !!login && (this.openUntil.get(login) || 0) > now; }
  /** Still in use: whatever is open stays open. Never opens anything. */
  use(login, now = Date.now()) {
    if (!this.isOpen(login, now)) return false;
    this.openUntil.set(login, now + this.idleMs);
    return true;
  }
  /** Close every login of this person (their PIN changed). */
  closeAll(userId) { for (const login of this.openUntil.keys()) if (login.startsWith(`${userId}:`)) this.openUntil.delete(login); }
  sweep(now = Date.now()) { for (const [login, until] of this.openUntil) if (until <= now) this.openUntil.delete(login); }
}

/** Preferences as the app may see them: never the PIN, only elsewhere that there is one. */
export function withoutPin(preferences) {
  if (!preferences || typeof preferences !== 'object' || !('ghostPinHash' in preferences)) return preferences;
  const { ghostPinHash, ...rest } = preferences;
  return rest;
}
