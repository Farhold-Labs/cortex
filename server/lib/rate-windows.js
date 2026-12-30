// Counts per key in fixed windows, in bounded memory (v2.185.10, NEON-021).
//
// Two hand-written maps did this. One was only swept above 10,000 keys, and
// then on every call, over all of them; the other never was. Whoever could
// choose the key (an address in a header) could fill the memory with them.

export class RateWindows {
  /** `maxKeys`: above it, expired windows go, and then the oldest ones. */
  constructor({ maxKeys = 10000 } = {}) {
    this.maxKeys = maxKeys;
    this.windows = new Map();
  }

  get size() { return this.windows.size; }

  /** Count one. False when this key already had `max` in the running window. */
  hit(key, max, windowMs, now = Date.now()) {
    const entry = this.windows.get(key);
    if (entry && entry.resetAt > now) {
      if (entry.count >= max) return false;
      entry.count += 1;
      return true;
    }
    this.windows.delete(key); // so that a renewed window counts as the newest
    if (this.windows.size >= this.maxKeys) this.makeRoom(now);
    this.windows.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }

  /** Clears a tenth at once, so a full map isn't walked again for every key. */
  makeRoom(now = Date.now()) {
    this.sweep(now);
    const target = Math.floor(this.maxKeys * 0.9);
    for (const key of this.windows.keys()) {
      if (this.windows.size <= target) break;
      this.windows.delete(key);
    }
  }

  sweep(now = Date.now()) {
    for (const [key, entry] of this.windows) if (entry.resetAt <= now) this.windows.delete(key);
  }
}
