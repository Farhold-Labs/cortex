/**
 * Cortex SQLite Database Module
 *
 * This module provides the Database class that uses SQLite for persistence.
 * It's a drop-in replacement for the JSON file-based database.
 *
 * Terminology (v2.0.0):
 *   pings (formerly droplets) - individual messages
 *   crews (formerly groups) - user groups
 *   burst (formerly ripple) - break-out threads
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { v4 as uuidv4 } from 'uuid';
import bcrypt from 'bcryptjs';
import sanitizeHtml from 'sanitize-html';
import crypto from 'crypto';
import { canInviteConferRole, canChooseRoleFor, canDiscoverChannel, effectiveCapabilities } from './lib/communities/authorize.js';
import { CAPS as COMMUNITY_CAPS } from './lib/communities/limits.js';
import { isDevelopmentEnvironment } from './lib/storage-policy.js';

/** Shared with the HTTP admission paths — see lib/communities/limits.js. */
const COMMUNITY_MEMBER_CAP = COMMUNITY_CAPS.membersPerCommunity;
// Review 3B round 12/13: the highest membership number (server.js isMembershipNumber).
const MEMBERSHIP_NUMBER_MAX = 2 ** 52;
// Review 3C round 2: the highest wave key version taken from another server.
// A wave renews its key when someone leaves; a million renewals is far past
// any real wave, and the bound keeps a version from another server an
// ordinary number.
export const MAX_KEY_VERSION = 1_000_000;
export function validKeyVersion(v) {
  return Number.isInteger(v) && v >= 1 && v <= MAX_KEY_VERSION;
}
import * as crawlSecrets from './lib/crawl-secret-crypto.js';
import { BUILT_IN_ROLES, VOICE_CAPABILITIES, isCapability, unionCapabilities } from './lib/communities/capabilities.js';
import { isReservedHandle } from './lib/reserved-handles.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The participation key also protects list order (v2.121.0): see getUserListOrder.
function listOrderKey() {
  const hex = process.env.WAVE_PARTICIPATION_KEY;
  return hex && /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

/**
 * Expiring pings (v2.122.0). The sweep erases a ping shortly after its time;
 * until it does, every read shows it as already gone, so nobody can catch the
 * content in the gap between the expiry and the sweep.
 */
/**
 * Batch 3B: is `incoming` newer text than `held` (a remote_pings row)? By
 * version when both say one, else by edit time. The same is not newer: it
 * was applied already. A ping that was never edited is newer than nothing
 * held only, so a repeat of it changes nothing.
 */
function remotePingIsNewer(held, incoming) {
  if (Number.isInteger(held.version) && Number.isInteger(incoming.version)) return incoming.version > held.version;
  const at = typeof incoming.editedAt === 'string' ? incoming.editedAt : null;
  if (!at) return false;
  return !held.editedAt || at > held.editedAt;
}

function normaliseExpiry(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Offers of one version of a wave key kept waiting for one person (v2.185.12). */
const MAX_KEY_OFFERS = 5;
/** And of those their device has looked at and couldn't use, kept to try again. */
const MAX_SET_ASIDE_OFFERS = 20;

function hideIfExpired(ping, now) {
  if (!ping.expiresAt || ping.deleted || ping.expiresAt > now) return ping;
  return {
    ...ping,
    content: '', deleted: true, expired: true, reactions: {}, readBy: [], is_unread: false,
    nonce: null, media_type: null, media_url: null, media_duration: null,
    event_id: null, pinned_at: null, pinned_by: null,
  };
}

// ============ Privacy Hardening: Email Encryption (v2.16.0) ============
// These functions mirror those in server.js but are needed here for database operations

const EMAIL_ENCRYPTION_KEY = process.env.EMAIL_ENCRYPTION_KEY || null;

/**
 * Hash email for lookup (deterministic)
 * @param {string} email - Email address
 * @returns {string|null} SHA-256 hash (hex)
 */
// ============ Instance timezone (v2.79.0) ============
//
// Events are stored as a plain date + a plain time with **no zone** — "6:00 PM"
// means six in the evening where the event happens. Turning that into an actual
// instant needs a timezone, and the code used to take the *server's*.
//
// Both production droplets run UTC, so a 6:00 PM Eastern rehearsal was read as
// 6:00 PM UTC — 2:00 PM Eastern — and every reminder fired four hours early.
// The "in 1 hour" email arrived at 1:04 PM for a 6:00 PM event. It was invisible
// in development because the dev box runs America/New_York, where server time
// and user time happen to agree.
//
// The instance therefore states its own timezone, and naive event times are
// interpreted in it. Unset, it falls back to the environment and then the
// system zone, which is exactly the old behaviour.
let cachedTimezone;
function setInstanceTimezone(tz) { cachedTimezone = tz || null; }
function instanceTimezone() {
  return cachedTimezone
    || process.env.INSTANCE_TIMEZONE
    || Intl.DateTimeFormat().resolvedOptions().timeZone
    || 'UTC';
}

// How far `tz` is from UTC at a given instant, in ms. DST-aware because it asks
// the zone what the wall clock actually reads then.
function zoneOffsetMs(utcMs, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const asIfUTC = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
  return asIfUTC - utcMs;
}

// Wall-clock date+time in `tz` → absolute ms.
function zonedToMs(dateStr, timeStr, tz) {
  const [y, mo, d] = String(dateStr).split('-').map(Number);
  const [h, mi] = String(timeStr).split(':').map(Number);
  if (!y || !mo || !d || Number.isNaN(h) || Number.isNaN(mi)) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  // Two passes: the first offset is sampled at the wrong instant, which only
  // matters within an hour of a DST change — the second pass settles it.
  let ms = guess - zoneOffsetMs(guess, tz);
  ms = guess - zoneOffsetMs(ms, tz);
  return ms;
}

// YYYY-MM-DD as it reads in the instance's timezone. Previously the server's
// own zone, so on a UTC box "today" rolled over at 8pm Eastern and evening
// events fell off the day they belonged to.
function localDateString(d = new Date()) {
  const tz = instanceTimezone();
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(d).map(x => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day}`;
}

// Expand recurring events into their occurrences within [from, to].
// Shared by the in-app calendar and the public event pages so the rules stay in
// one place. Events are camelCase (post rowToEvent). Non-recurring events pass
// through when they fall in range.
function expandRecurrences(events, from, to) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate   = to   instanceof Date ? to   : new Date(to);
  const fromYear = fromDate.getFullYear();
  const toYear   = toDate.getFullYear();
  const result = [];

  // Never project further than this, so an endless rule can't fill a page.
  const CAP_YEARS = 2;
  const hardCap = new Date();
  hardCap.setFullYear(hardCap.getFullYear() + CAP_YEARS);

  for (const ev of events) {
    if (ev.recurrence) {
      // Midday anchor keeps the date stable against DST shifts.
      const anchor = new Date(ev.eventDate + 'T12:00:00');
      if (isNaN(anchor)) continue;   // legacy bare MM-DD rows
      const endBound = ev.recurrenceEndDate
        ? new Date(ev.recurrenceEndDate + 'T23:59:59')
        : hardCap;

      if (ev.recurrence === 'yearly') {
        for (let y = fromYear; y <= toYear; y++) {
          const mm = String(anchor.getMonth() + 1).padStart(2, '0');
          const dd = String(anchor.getDate()).padStart(2, '0');
          const dateStr = `${y}-${mm}-${dd}`;
          const d = new Date(dateStr + 'T12:00:00');
          if (!isNaN(d) && d >= fromDate && d <= toDate && d <= endBound) {
            result.push({ ...ev, eventDate: dateStr, recurringInstance: true });
          }
        }
      } else {
        const step = (d) => {
          if (ev.recurrence === 'weekly')        d.setDate(d.getDate() + 7);
          else if (ev.recurrence === 'biweekly') d.setDate(d.getDate() + 14);
          else if (ev.recurrence === 'monthly')  d.setMonth(d.getMonth() + 1);
          else return false;
          return true;
        };
        let cur = new Date(anchor);
        while (cur < fromDate) { if (!step(cur)) break; }
        while (cur <= toDate) {
          if (cur >= fromDate && cur <= endBound) {
            result.push({ ...ev, eventDate: localDateString(cur), recurringInstance: true });
          }
          if (cur > endBound) break;
          if (!step(cur)) break;
        }
      }
    } else {
      const d = new Date(ev.eventDate + 'T12:00:00');
      if (!isNaN(d) && d >= fromDate && d <= toDate) result.push(ev);
    }
  }
  return result;
}

// Expand + sort + trim, for callers that have already mapped rows to camelCase.
function expandForPublicRows(events, { includePast = false, horizonDays = 365, limit = 100 } = {}) {
  const from = includePast ? new Date(2000, 0, 1) : new Date(new Date().setHours(0, 0, 0, 0));
  const to = new Date();
  to.setDate(to.getDate() + horizonDays);
  const expanded = expandRecurrences(events, from, to);
  expanded.sort((a, b) =>
    a.eventDate.localeCompare(b.eventDate) ||
    String(a.eventTime || '00:00').localeCompare(String(b.eventTime || '00:00')));
  return expanded.slice(0, limit);
}

function hashEmail(email) {
  if (!email) return null;
  const normalized = email.toLowerCase().trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/**
 * Encrypt email for storage (for password reset)
 * @param {string} email - Email address to encrypt
 * @returns {{encrypted: string, iv: string}|null} Encrypted data or null if no key
 */
function encryptEmail(email) {
  if (!EMAIL_ENCRYPTION_KEY || !email) return null;

  try {
    const key = Buffer.from(EMAIL_ENCRYPTION_KEY, 'hex');
    const iv = crypto.randomBytes(12); // AES-GCM uses 12-byte IV
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    let encrypted = cipher.update(email.toLowerCase().trim(), 'utf8', 'base64');
    encrypted += cipher.final('base64');
    const authTag = cipher.getAuthTag();

    // Combine ciphertext + auth tag
    const combined = Buffer.concat([Buffer.from(encrypted, 'base64'), authTag]).toString('base64');

    return {
      encrypted: combined,
      iv: iv.toString('base64')
    };
  } catch (err) {
    console.error('Email encryption error:', err.message);
    return null;
  }
}

/**
 * Whether a users row's plaintext address only repeats its encrypted one, so
 * that clearing it loses nothing (v2.185.3). Never true when the encrypted one
 * doesn't open with this server's key.
 */
function plaintextIsCopy(row) {
  if (!row?.email || !row.email_encrypted) return false;
  const opened = decryptEmail(row.email_encrypted, row.email_iv);
  // '[protected:…]' is the placeholder shown for an address that didn't open.
  return !!opened && (opened.toLowerCase().trim() === row.email.toLowerCase().trim() || row.email.startsWith('[protected:'));
}

/**
 * Decrypt email for password reset
 * @param {string} encrypted - Base64 encrypted email (ciphertext + auth tag)
 * @param {string} iv - Base64 initialization vector
 * @returns {string|null} Decrypted email or null on error
 */
function decryptEmail(encrypted, iv) {
  if (!EMAIL_ENCRYPTION_KEY || !encrypted || !iv) return null;

  try {
    const key = Buffer.from(EMAIL_ENCRYPTION_KEY, 'hex');
    const ivBuffer = Buffer.from(iv, 'base64');
    const combined = Buffer.from(encrypted, 'base64');

    // Split ciphertext and auth tag (auth tag is last 16 bytes)
    const authTag = combined.slice(-16);
    const ciphertext = combined.slice(0, -16);

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuffer);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertext, undefined, 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  } catch (err) {
    console.error('Email decryption error:', err.message);
    return null;
  }
}

/**
 * Round timestamp to interval for privacy (reduces timing analysis)
 * @param {Date|string} date - Date to round
 * @param {number} minutes - Interval in minutes (default: 15)
 * @returns {string} ISO string rounded to interval
 */
function roundTimestamp(date, minutes = 15) {
  const d = date instanceof Date ? date : new Date(date);
  const ms = minutes * 60 * 1000;
  return new Date(Math.floor(d.getTime() / ms) * ms).toISOString();
}

// ============ Security: Input Sanitization ============
const sanitizeMessageOptions = {
  allowedTags: ['img', 'a', 'br', 'p', 'strong', 'em', 'code', 'pre', 'video'],
  allowedAttributes: {
    'img': ['src', 'alt', 'width', 'height', 'class', 'style'],
    'a': ['href', 'target', 'rel', 'class', 'data-filename', 'data-size', 'download'],
    // Klipy clips and other embedded videos (v2.60.0) — no autoplay
    'video': ['src', 'controls', 'playsinline', 'preload', 'loop', 'width', 'height', 'class', 'poster'],
  },
  allowedSchemes: ['http', 'https', 'data'],
  allowedSchemesByTag: {
    img: ['http', 'https', 'data'],
    video: ['http', 'https']
  },
  transformTags: {
    'a': (tagName, attribs) => ({
      tagName: 'a',
      attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer' }
    }),
    'img': (tagName, attribs) => {
      const src = attribs.src || '';
      const isGif = src.match(/\.gif(\?|$)/i) ||
                    src.match(/(giphy\.com|tenor\.com)/i);
      return {
        tagName: 'img',
        attribs: {
          ...attribs,
          style: attribs.style || 'max-width: 100%; height: auto;',
          loading: isGif ? 'eager' : 'lazy',
          class: 'message-media'
        }
      };
    }
  }
};

function sanitizeMessage(content) {
  if (typeof content !== 'string') return '';
  return sanitizeHtml(content, sanitizeMessageOptions).trim().slice(0, 10000);
}

/** SQL: is wave `w` a copy kept to its people? See isKeptCopy(). */
const KEPT_COPY = "COALESCE(w.federation_state, '') = 'participant' AND COALESCE(w.federation_audience, '') != 'everyone'";

function detectAndEmbedMedia(content) {
  const urlRegex = /(?<!["'>])(https?:\/\/[^\s<]+)(?![^<]*>|[^<>]*<\/)/gi;
  const imageExtensions = /\.(jpg|jpeg|png|gif|webp|svg)(\?[^\s]*)?$/i;
  // Video URLs (e.g. Klipy clips) embed as playable <video>, not <img>
  const videoExtensions = /\.(mp4|webm)(\?[^\s]*)?$/i;
  const imageHosts = /(media[0-9]?\.giphy\.com|i\.giphy\.com|media[0-9]?\.tenor\.com|c\.tenor\.com|[a-z0-9-]+\.klipy\.com)/i;
  const imgStyle = 'max-width:200px;max-height:150px;border-radius:4px;cursor:pointer;object-fit:cover;display:block;border:1px solid #3a4a3a;';

  // Labeled links: render custom text for a link (v2.62.0). Two forms:
  //   "URL|Buy Tickets|"  → multi-word label (closing pipe; excludes :// so it
  //                          can't swallow a following URL)
  //   "URL|cortex"        → single-word label (no closing pipe)
  // Must run BEFORE the bare-URL pass so the greedy urlRegex doesn't swallow the
  // "|label" into the href. Labels exclude <>"'| so they can't break out of the
  // tag; sanitizeMessage runs after this.
  const mkLabeledLink = (url, label) =>
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${label.trim()}</a>`;
  content = content
    .replace(/(?<!["'>=/])(https?:\/\/[^\s<>"'|]+)\|((?:(?!https?:\/\/)[^<>"'|\n])+?)\|/gi,
      (m, url, label) => mkLabeledLink(url, label))
    .replace(/(?<!["'>=/])(https?:\/\/[^\s<>"'|]+)\|([^\s<>"'|]+)/gi,
      (m, url, label) => mkLabeledLink(url, label));

  content = content.replace(urlRegex, (match) => {
    if (videoExtensions.test(match)) {
      return `<video src="${match}" controls playsinline preload="metadata" class="message-media"></video>`;
    }
    if (imageExtensions.test(match) || imageHosts.test(match)) {
      return `<img src="${match}" alt="Embedded media" style="${imgStyle}" class="zoomable-image" />`;
    }
    return `<a href="${match}" target="_blank" rel="noopener noreferrer">${match}</a>`;
  });

  // Detect file attachment markers and convert to styled download links
  const fileMarkerRegex = /\[file:([^\]:]+):(\d+)\](\/uploads\/files\/[^\s<]+)/g;
  content = content.replace(fileMarkerRegex, (match, filename, sizeStr, url) => {
    const size = parseInt(sizeStr, 10);
    let formatted;
    if (size >= 1024 * 1024) formatted = (size / (1024 * 1024)).toFixed(1) + ' MB';
    else if (size >= 1024) formatted = (size / 1024).toFixed(1) + ' KB';
    else formatted = size + ' B';
    const safeName = filename.replace(/[<>"'&]/g, '');
    const safeUrl = url.replace(/[<>"'&]/g, '');
    return `<a href="${safeUrl}" class="file-attachment" data-filename="${safeName}" data-size="${formatted}" download="${safeName}">${safeName} (${formatted})</a>`;
  });

  const uploadPathRegex = /(?<!["'>])(\/uploads\/(?:messages|avatars)\/[^\s<]+)(?![^<]*>|[^<>]*<\/)/gi;
  content = content.replace(uploadPathRegex, (match) => {
    if (imageExtensions.test(match)) {
      return `<img src="${match}" alt="Uploaded image" style="${imgStyle}" class="zoomable-image" />`;
    }
    return match;
  });

  return content;
}

// Configuration
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'farhold.db');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

/**
 * SQLite-backed Database class
 * Provides the same interface as the original JSON-based Database class
 */
// Watch parties (v2.14.0; Plex too since v2.156.0). Shared by a fresh install
// and the rebuild that migrates older databases.
const WATCH_PARTIES_SQL = `
        CREATE TABLE IF NOT EXISTS watch_parties (
          id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          host_user_id TEXT NOT NULL REFERENCES users(id),
          provider TEXT NOT NULL DEFAULT 'jellyfin',
          connection_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          media_title TEXT,
          media_type TEXT,
          status TEXT DEFAULT 'active',
          playback_position REAL DEFAULT 0,
          is_playing INTEGER DEFAULT 0,
          last_sync_at TEXT,
          created_at TEXT NOT NULL,
          ended_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_watch_parties_wave
        ON watch_parties(wave_id);

        CREATE INDEX IF NOT EXISTS idx_watch_parties_status
        ON watch_parties(status);

        CREATE INDEX IF NOT EXISTS idx_watch_parties_host
        ON watch_parties(host_user_id);
`;

// A watch party row as the server uses it. Never the media server's address.
function watchPartyFromRow(row) {
  return {
    id: row.id,
    waveId: row.wave_id,
    hostUserId: row.host_user_id,
    hostHandle: row.host_handle,
    hostName: row.host_name,
    hostAvatar: row.host_avatar,
    provider: row.provider || 'jellyfin',
    connectionId: row.connection_id,
    itemId: row.item_id,
    mediaTitle: row.media_title,
    mediaType: row.media_type,
    status: row.status,
    playbackPosition: row.playback_position,
    isPlaying: row.is_playing === 1,
    lastSyncAt: row.last_sync_at,
    createdAt: row.created_at,
    endedAt: row.ended_at,
  };
}

export class DatabaseSQLite {
  constructor(options = {}) {
    this.dbPath = options.dbPath || DB_PATH;
    this.db = null;
    this.init();
  }

  init() {
    // Ensure data directory exists
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    // Check if this is a fresh database
    const isNewDb = !fs.existsSync(this.dbPath);

    // Open database
    this.db = new Database(this.dbPath);

    // Database encryption support (requires SQLCipher build of better-sqlite3)
    // To enable: npm install @journeyapps/sqlcipher (instead of better-sqlite3)
    // Then set DB_ENCRYPTION_KEY environment variable
    const encryptionKey = process.env.DB_ENCRYPTION_KEY;
    if (encryptionKey) {
      try {
        // Apply encryption key - this only works with SQLCipher
        // Ordinary SQLite silently accepts unknown pragmas. Check the cipher
        // implementation before claiming that the database is encrypted.
        if (!this.db.pragma('cipher_version', { simple: true })) {
          throw new Error('SQLCipher support is unavailable');
        }
        this.db.pragma(`key = '${encryptionKey.replace(/'/g, "''")}'`);
        console.log('🔐 Database encryption enabled');
      } catch (err) {
        this.db.close();
        throw new Error('DB_ENCRYPTION_KEY is set but database encryption could not be enabled', { cause: err });
      }
    } else if (process.env.REQUIRE_DB_ENCRYPTION === 'true') {
      console.error('FATAL: REQUIRE_DB_ENCRYPTION is true but DB_ENCRYPTION_KEY is not set');
      process.exit(1);
    }

    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');

    // Create schema if new database
    if (isNewDb) {
      console.log('📦 Creating new SQLite database...');
      const schema = fs.readFileSync(SCHEMA_PATH, 'utf-8');
      this.db.exec(schema);
      console.log('✅ SQLite database created');

      // schema.sql is NOT kept fully in sync with the live schema — many tables
      // and columns (e.g. custom_themes, portal_waves, wave_encryption_keys.user_key_id)
      // exist only in applySchemaUpdates(). Run the migrations on fresh DBs too so
      // a brand-new install matches a migrated one; the migrations are all guarded
      // (IF NOT EXISTS / column-existence checks), so they're safe to run here.
      this.applySchemaUpdates();

      // Seed demo data if configured
      // v2.185.9 [SECURITY]: never but on a development or test server. The
      // accounts, an admin's among them, have a password printed in the README.
      if (process.env.SEED_DEMO_DATA === 'true' && isDevelopmentEnvironment(process.env)) {
        this.seedDemoData();
      }
    } else {
      console.log('📂 Connected to SQLite database');
      // Apply any schema updates for existing databases
      this.applySchemaUpdates();
    }

    // Prepare commonly used statements
    this.prepareStatements();

    this.backfillFederationAudience();
    this.unpublishKeptCopies();
    this.backfillKeyVersions();

    if (this._channelAudienceMigrationDue) {
      this._channelAudienceMigrationDue = false;
      const r = this.migrateChannelWaveAudiences();
      console.log(`✅ Channel waves sorted (v2.134.0): ${r.narrowed} narrowed to their people, ${r.review} need their owner's review`);
    }
  }

  /**
   * Verse-Wide waves with no recorded audience (v2.136.1). A copy made by a
   * broadcast was given an id starting `wave-` and a local admin as its
   * owner; a copy made by an invitation, a bare id and the invitee. So the
   * first are broadcasts ('everyone') and everything else is kept to its
   * people, including waves sent from here: making one a broadcast again is
   * an admin's explicit choice. Every boot; silent when nothing is missing.
   */
  backfillFederationAudience() {
    try {
      const cols = this.db.prepare('PRAGMA table_info(waves)').all();
      if (!cols.some(c => c.name === 'federation_audience')) return;
      const everyone = this.db.prepare(`
        UPDATE waves SET federation_audience = 'everyone'
        WHERE federation_audience IS NULL AND privacy IN ('crossServer', 'cross-server')
          AND federation_state = 'participant' AND id LIKE 'wave-%'
      `).run().changes;
      const people = this.db.prepare(`
        UPDATE waves SET federation_audience = 'people'
        WHERE federation_audience IS NULL AND privacy IN ('crossServer', 'cross-server')
      `).run().changes;
      if (everyone || people) console.log(`✅ Verse-Wide waves sorted (v2.136.1): ${everyone} broadcasts, ${people} kept to their people`);
    } catch (err) {
      console.error('federation audience backfill failed:', err.message);
    }
  }

  setWaveFederationAudience(waveId, audience) {
    this.db.transaction(() => {
      this.db.prepare('UPDATE waves SET federation_audience = ? WHERE id = ?')
        .run(audience === 'everyone' ? 'everyone' : 'people', waveId);
      this.unpublishKeptCopies();
    })();
  }

  /**
   * A copy of another server's conversation, kept to its people there
   * (v2.185.9 [SECURITY], NEON-013). Its messages go to nobody else from here:
   * not to a bot, a webhook or the portal, whenever those were set up. A
   * broadcast is everyone's, so its copy may have them, until it ends.
   */
  isKeptCopy(waveId) {
    return !!this.db.prepare(`SELECT 1 FROM waves w WHERE w.id = ? AND ${KEPT_COPY}`).get(waveId);
  }

  /** Takes such copies off the public portal. Whenever an audience changes, and at every start. */
  unpublishKeptCopies() {
    return this.db.prepare(`DELETE FROM portal_waves WHERE wave_id IN (SELECT w.id FROM waves w WHERE ${KEPT_COPY})`).run().changes;
  }

  applySchemaUpdates() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS media_shares (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK(provider IN ('jellyfin', 'plex')),
        connection_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_shares_connection ON media_shares(provider, connection_id);
    `);
    // v2.0.0 (Farhold) - First check if database is already on v2.0.0 schema
    // If pings table exists, we're on v2.0.0 and should skip all legacy migrations
    const pingsExistsEarly = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='pings'
    `).get();
    const isV2Schema = !!pingsExistsEarly;

    // Check if we need to migrate messages to droplets (v1.10.0)
    // Skip this if already on v2.0.0 schema
    if (!isV2Schema) {
      const messagesExists = this.db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='messages'
      `).get();
      const dropletsExists = this.db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='droplets'
      `).get();

      if (messagesExists && !dropletsExists) {
      console.log('📝 Migrating messages table to droplets (v1.10.0)...');

      // Rename messages table to droplets
      this.db.exec('ALTER TABLE messages RENAME TO droplets');

      // Rename message_read_by to ping_read_by
      const readByExists = this.db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='message_read_by'
      `).get();
      if (readByExists) {
        this.db.exec('ALTER TABLE message_read_by RENAME TO ping_read_by');
        this.db.exec('ALTER TABLE ping_read_by RENAME COLUMN message_id TO droplet_id');
      }

      // Rename message_history to ping_history
      const historyExists = this.db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='message_history'
      `).get();
      if (historyExists) {
        this.db.exec('ALTER TABLE message_history RENAME TO ping_history');
        this.db.exec('ALTER TABLE ping_history RENAME COLUMN message_id TO droplet_id');
      }

      // Drop old FTS table and triggers
      this.db.exec('DROP TRIGGER IF EXISTS messages_fts_insert');
      this.db.exec('DROP TRIGGER IF EXISTS messages_fts_delete');
      this.db.exec('DROP TRIGGER IF EXISTS messages_fts_update');
      this.db.exec('DROP TABLE IF EXISTS messages_fts');

      // Create new pings_fts table
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS pings_fts USING fts5(
          id UNINDEXED,
          content,
          content='droplets',
          content_rowid='rowid'
        );

        CREATE TRIGGER IF NOT EXISTS pings_fts_insert AFTER INSERT ON droplets BEGIN
          INSERT INTO pings_fts(rowid, id, content) VALUES (NEW.rowid, NEW.id, NEW.content);
        END;

        CREATE TRIGGER IF NOT EXISTS pings_fts_delete AFTER DELETE ON droplets BEGIN
          INSERT INTO pings_fts(pings_fts, rowid, id, content) VALUES ('delete', OLD.rowid, OLD.id, OLD.content);
        END;

        CREATE TRIGGER IF NOT EXISTS pings_fts_update AFTER UPDATE ON droplets BEGIN
          INSERT INTO pings_fts(pings_fts, rowid, id, content) VALUES ('delete', OLD.rowid, OLD.id, OLD.content);
          INSERT INTO pings_fts(rowid, id, content) VALUES (NEW.rowid, NEW.id, NEW.content);
        END;
      `);

      // Populate FTS with existing droplets
      const dropletCount = this.db.prepare('SELECT COUNT(*) as count FROM droplets').get().count;
      if (dropletCount > 0) {
        console.log(`📚 Indexing ${dropletCount} existing droplets...`);
        this.db.exec(`
          INSERT INTO pings_fts(rowid, id, content)
          SELECT rowid, id, content FROM droplets;
        `);
      }

      console.log('✅ Migration to droplets complete');
      }
    } // end if (!isV2Schema) for messages→droplets migration

    // Check if FTS table exists (for fresh installs or post-migration)
    // Use correct table name based on schema version
    const tableName = isV2Schema ? 'pings' : 'droplets';
    const ftsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='pings_fts'
    `).get();

    if (!ftsExists) {
      console.log('📝 Creating FTS5 search index...');

      // Create FTS5 virtual table (uses correct table name for schema version)
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS pings_fts USING fts5(
          id UNINDEXED,
          content,
          content='${tableName}',
          content_rowid='rowid'
        );
      `);

      // Create triggers to keep FTS in sync (use correct table name)
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS pings_fts_insert AFTER INSERT ON ${tableName} BEGIN
          INSERT INTO pings_fts(rowid, id, content) VALUES (NEW.rowid, NEW.id, NEW.content);
        END;

        CREATE TRIGGER IF NOT EXISTS pings_fts_delete AFTER DELETE ON ${tableName} BEGIN
          INSERT INTO pings_fts(pings_fts, rowid, id, content) VALUES ('delete', OLD.rowid, OLD.id, OLD.content);
        END;

        CREATE TRIGGER IF NOT EXISTS pings_fts_update AFTER UPDATE ON ${tableName} BEGIN
          INSERT INTO pings_fts(pings_fts, rowid, id, content) VALUES ('delete', OLD.rowid, OLD.id, OLD.content);
          INSERT INTO pings_fts(rowid, id, content) VALUES (NEW.rowid, NEW.id, NEW.content);
        END;
      `);

      // Populate FTS with existing pings
      const pingCount = this.db.prepare('SELECT COUNT(*) as count FROM pings').get().count;
      if (pingCount > 0) {
        console.log(`📚 Indexing ${pingCount} existing pings...`);
        this.db.exec(`
          INSERT INTO pings_fts(rowid, id, content)
          SELECT rowid, id, content FROM pings;
        `);
      }

      console.log('✅ FTS5 search index created');
    }

    // Check if reports table exists (v1.9.0)
    const reportsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='reports'
    `).get();

    if (!reportsExists) {
      console.log('📝 Creating reports table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS reports (
          id TEXT PRIMARY KEY,
          reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          details TEXT DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          resolution TEXT,
          resolution_notes TEXT,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT REFERENCES users(id)
        );
        CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_id);
        CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);
        CREATE INDEX IF NOT EXISTS idx_reports_type ON reports(type);
      `);
      console.log('✅ Reports table created');
    }

    // Check if warnings table exists (v1.9.0)
    const warningsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='warnings'
    `).get();

    if (!warningsExists) {
      console.log('📝 Creating warnings table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS warnings (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          issued_by TEXT NOT NULL REFERENCES users(id),
          reason TEXT NOT NULL,
          report_id TEXT REFERENCES reports(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_warnings_user ON warnings(user_id);
        CREATE INDEX IF NOT EXISTS idx_warnings_issued_by ON warnings(issued_by);
        CREATE INDEX IF NOT EXISTS idx_warnings_report ON warnings(report_id);
      `);
      console.log('✅ Warnings table created');
    }

    // Check if gif_favorites table exists (v2.59.0)
    const gifFavoritesExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='gif_favorites'
    `).get();

    if (!gifFavoritesExists) {
      console.log('📝 Creating gif_favorites table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS gif_favorites (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          provider TEXT NOT NULL,
          gif_id TEXT NOT NULL,
          url TEXT NOT NULL,
          preview TEXT NOT NULL,
          width INTEGER,
          height INTEGER,
          title TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (user_id, provider, gif_id)
        );
        CREATE INDEX IF NOT EXISTS idx_gif_favorites_user ON gif_favorites(user_id, created_at DESC);
      `);
      console.log('✅ gif_favorites table created');
    }

    // Check if moderation_log table exists (v1.9.0)
    const modLogExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='moderation_log'
    `).get();

    if (!modLogExists) {
      console.log('📝 Creating moderation_log table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS moderation_log (
          id TEXT PRIMARY KEY,
          admin_id TEXT NOT NULL REFERENCES users(id),
          action_type TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          reason TEXT,
          details TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_moderation_log_admin ON moderation_log(admin_id);
        CREATE INDEX IF NOT EXISTS idx_moderation_log_target ON moderation_log(target_type, target_id);
        CREATE INDEX IF NOT EXISTS idx_moderation_log_created ON moderation_log(created_at DESC);
      `);
      console.log('✅ Moderation log table created');
    }

    // Check if breakout columns exist on pings table (v1.10.0 Phase 5)
    // Use correct table name based on schema version
    const pingColumns = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    const hasBrokenOutTo = pingColumns.some(c => c.name === 'broken_out_to');

    if (!hasBrokenOutTo) {
      console.log(`📝 Adding breakout columns to ${tableName} table (v1.10.0)...`);
      this.db.exec(`
        ALTER TABLE ${tableName} ADD COLUMN broken_out_to TEXT REFERENCES waves(id) ON DELETE SET NULL;
        ALTER TABLE ${tableName} ADD COLUMN original_wave_id TEXT REFERENCES waves(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_pings_broken_out ON ${tableName}(broken_out_to);
        CREATE INDEX IF NOT EXISTS idx_pings_original_wave ON ${tableName}(original_wave_id);
      `);
      console.log(`✅ Breakout columns added to ${tableName}`);
    }

    // v2.88.0 — who removed a ping. Deletion used to be author-only, so
    // deleted_at was answer enough: the author did it. Now that wave staff can
    // remove someone else's ping, a soft-deleted row with no actor is an
    // unanswerable question, and moderation nobody can audit turns into an
    // argument. NULL means the author removed their own, which is also every
    // pre-v2.88.0 row.
    if (!pingColumns.some(c => c.name === 'deleted_by')) {
      console.log(`📝 Adding deleted_by to ${tableName} table (v2.88.0)...`);
      this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN deleted_by TEXT REFERENCES users(id) ON DELETE SET NULL;`);
      console.log(`✅ deleted_by added to ${tableName}`);
    }

    // Check if breakout columns exist on waves table (v1.10.0 Phase 5)
    // Check for both old name (root_droplet_id) and new name (root_ping_id) for v2.0.0 compatibility
    const waveColumns = this.db.prepare(`PRAGMA table_info(waves)`).all();
    const hasRootDroplet = waveColumns.some(c => c.name === 'root_droplet_id' || c.name === 'root_ping_id');

    if (!hasRootDroplet) {
      // Use v2.0.0 column names if on v2 schema, otherwise use v1.x names
      const rootColName = isV2Schema ? 'root_ping_id' : 'root_droplet_id';
      const idxName = isV2Schema ? 'idx_waves_root_ping' : 'idx_waves_root_droplet';
      console.log(`📝 Adding breakout columns to waves table (v1.10.0)...`);
      this.db.exec(`
        ALTER TABLE waves ADD COLUMN ${rootColName} TEXT REFERENCES ${tableName}(id) ON DELETE SET NULL;
        ALTER TABLE waves ADD COLUMN broken_out_from TEXT REFERENCES waves(id) ON DELETE SET NULL;
        ALTER TABLE waves ADD COLUMN breakout_chain TEXT;
        CREATE INDEX IF NOT EXISTS ${idxName} ON waves(${rootColName});
        CREATE INDEX IF NOT EXISTS idx_waves_broken_out_from ON waves(broken_out_from);
      `);
      console.log('✅ Breakout columns added to waves');
    }

    // Check if notifications table exists (v1.11.0)
    const notificationsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='notifications'
    `).get();

    if (!notificationsExists) {
      console.log('📝 Creating notifications tables (v1.11.0)...');
      // Use v2.0.0 column name (ping_id) for new installs
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          wave_id TEXT REFERENCES waves(id) ON DELETE SET NULL,
          ping_id TEXT REFERENCES ${tableName}(id) ON DELETE SET NULL,
          actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          body TEXT,
          preview TEXT,
          read INTEGER DEFAULT 0,
          dismissed INTEGER DEFAULT 0,
          push_sent INTEGER DEFAULT 0,
          created_at TEXT NOT NULL,
          read_at TEXT,
          group_key TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
        CREATE INDEX IF NOT EXISTS idx_notifications_unread ON notifications(user_id, read) WHERE read = 0;
        CREATE INDEX IF NOT EXISTS idx_notifications_type ON notifications(type);
        CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_notifications_wave ON notifications(wave_id);
        CREATE INDEX IF NOT EXISTS idx_notifications_ping ON notifications(ping_id);
        CREATE INDEX IF NOT EXISTS idx_notifications_group_key ON notifications(group_key);

        CREATE TABLE IF NOT EXISTS wave_notification_settings (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          enabled INTEGER DEFAULT 1,
          level TEXT DEFAULT 'all',
          sound INTEGER DEFAULT 1,
          push INTEGER DEFAULT 1,
          PRIMARY KEY (user_id, wave_id)
        );
        CREATE INDEX IF NOT EXISTS idx_wave_notification_settings_user ON wave_notification_settings(user_id);
        CREATE INDEX IF NOT EXISTS idx_wave_notification_settings_wave ON wave_notification_settings(wave_id);
      `);
      console.log('✅ Notifications tables created');
    }

    // Repair notifications.group_key on DBs born from schema.sql (v2.64.1)
    // The v2.0.0 nomenclature overhaul renamed this column to crew_key in
    // schema.sql only — the code has always used group_key. Fresh installs got
    // the table from schema.sql, so the block above was skipped and group_key
    // never existed, making every createNotification() throw.
    const notifCols = this.db.prepare(`PRAGMA table_info(notifications)`).all();
    if (!notifCols.some(c => c.name === 'group_key')) {
      console.log('📝 Adding missing notifications.group_key column (v2.64.1)...');
      this.db.exec(`
        ALTER TABLE notifications ADD COLUMN group_key TEXT;
        CREATE INDEX IF NOT EXISTS idx_notifications_group_key ON notifications(group_key);
      `);
      console.log('✅ notifications.group_key added');
    }

    // Check if push_subscriptions table exists and has correct schema (v1.12.0 fix)
    const pushSubsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions'
    `).get();

    if (!pushSubsExists) {
      console.log('📝 Creating push_subscriptions table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL,
          keys TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (user_id, endpoint)
        );
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_endpoint ON push_subscriptions(endpoint);
      `);
      console.log('✅ Push subscriptions table created');
    } else {
      // Check if UNIQUE constraint exists - if table was created without it, recreate
      const tableInfo = this.db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='push_subscriptions'`).get();
      if (tableInfo && !tableInfo.sql.includes('UNIQUE')) {
        console.log('📝 Recreating push_subscriptions table with UNIQUE constraint (v1.12.0 fix)...');

        // Backup existing data
        const existingData = this.db.prepare('SELECT * FROM push_subscriptions').all();

        // Drop old table and indexes
        this.db.exec('DROP INDEX IF EXISTS idx_push_subscriptions_user');
        this.db.exec('DROP INDEX IF EXISTS idx_push_subscriptions_endpoint');
        this.db.exec('DROP TABLE push_subscriptions');

        // Create new table with constraint
        this.db.exec(`
          CREATE TABLE push_subscriptions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            endpoint TEXT NOT NULL,
            keys TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (user_id, endpoint)
          );
          CREATE INDEX idx_push_subscriptions_user ON push_subscriptions(user_id);
          CREATE INDEX idx_push_subscriptions_endpoint ON push_subscriptions(endpoint);
        `);

        // Restore data (skip duplicates)
        if (existingData.length > 0) {
          const seenPairs = new Set();
          const insertStmt = this.db.prepare(`
            INSERT INTO push_subscriptions (id, user_id, endpoint, keys, created_at)
            VALUES (?, ?, ?, ?, ?)
          `);

          for (const row of existingData) {
            const key = `${row.user_id}:${row.endpoint}`;
            if (!seenPairs.has(key)) {
              seenPairs.add(key);
              insertStmt.run(row.id, row.user_id, row.endpoint, row.keys, row.created_at);
            }
          }
          console.log(`✅ Restored ${seenPairs.size} unique push subscriptions`);
        }

        console.log('✅ Push subscriptions table recreated with UNIQUE constraint');
      }
    }

    // Check if federation tables exist (v1.13.0)
    const serverIdentityExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='server_identity'
    `).get();

    if (!serverIdentityExists) {
      console.log('📝 Creating federation tables (v1.13.0)...');
      this.db.exec(`
        -- Server's own identity and keypair (singleton table)
        CREATE TABLE IF NOT EXISTS server_identity (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            node_name TEXT NOT NULL,
            public_key TEXT NOT NULL,
            private_key TEXT NOT NULL,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        -- Trusted federation partners (allowlist)
        CREATE TABLE IF NOT EXISTS federation_nodes (
            id TEXT PRIMARY KEY,
            node_name TEXT NOT NULL UNIQUE,
            base_url TEXT NOT NULL,
            public_key TEXT,
            status TEXT DEFAULT 'pending',
            added_by TEXT REFERENCES users(id),
            last_contact_at TEXT,
            failure_count INTEGER DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        -- Incoming federation requests from other servers
        CREATE TABLE IF NOT EXISTS federation_requests (
            id TEXT PRIMARY KEY,
            from_node_name TEXT NOT NULL,
            from_base_url TEXT NOT NULL,
            from_public_key TEXT NOT NULL,
            to_node_name TEXT NOT NULL,
            message TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL,
            responded_at TEXT
        );

        -- Cached profiles from federated servers
        CREATE TABLE IF NOT EXISTS remote_users (
            id TEXT PRIMARY KEY,
            node_name TEXT NOT NULL,
            handle TEXT NOT NULL,
            display_name TEXT,
            avatar TEXT,
            avatar_url TEXT,
            bio TEXT,
            cached_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(node_name, handle)
        );

        -- Track which nodes are participating in our waves
        CREATE TABLE IF NOT EXISTS wave_federation (
            wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
            node_name TEXT NOT NULL,
            status TEXT DEFAULT 'active',
            added_at TEXT DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (wave_id, node_name)
        );

        -- Cached pings from federated servers
        CREATE TABLE IF NOT EXISTS remote_pings (
            id TEXT PRIMARY KEY,
            wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
            origin_wave_id TEXT NOT NULL,
            origin_node TEXT NOT NULL,
            author_id TEXT NOT NULL,
            author_node TEXT NOT NULL,
            parent_id TEXT,
            content TEXT NOT NULL,
            created_at TEXT NOT NULL,
            edited_at TEXT,
            deleted INTEGER DEFAULT 0,
            reactions TEXT DEFAULT '{}',
            cached_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        -- Outbound federation message queue
        CREATE TABLE IF NOT EXISTS federation_queue (
            id TEXT PRIMARY KEY,
            target_node TEXT NOT NULL,
            message_type TEXT NOT NULL,
            payload TEXT NOT NULL,
            status TEXT DEFAULT 'pending',
            attempts INTEGER DEFAULT 0,
            max_attempts INTEGER DEFAULT 5,
            next_retry_at TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            delivered_at TEXT,
            last_error TEXT
        );

        -- Inbound message log (for idempotency)
        CREATE TABLE IF NOT EXISTS federation_inbox_log (
            id TEXT PRIMARY KEY,
            source_node TEXT NOT NULL,
            message_type TEXT NOT NULL,
            received_at TEXT DEFAULT CURRENT_TIMESTAMP,
            processed_at TEXT,
            status TEXT DEFAULT 'received'
        );

        -- Federation indexes
        CREATE INDEX IF NOT EXISTS idx_federation_nodes_status ON federation_nodes(status);
        CREATE INDEX IF NOT EXISTS idx_federation_nodes_name ON federation_nodes(node_name);
        CREATE INDEX IF NOT EXISTS idx_federation_requests_status ON federation_requests(status);
        CREATE INDEX IF NOT EXISTS idx_federation_requests_from_node ON federation_requests(from_node_name);
        CREATE INDEX IF NOT EXISTS idx_remote_users_node ON remote_users(node_name);
        CREATE INDEX IF NOT EXISTS idx_remote_users_handle ON remote_users(node_name, handle);
        CREATE INDEX IF NOT EXISTS idx_wave_federation_wave ON wave_federation(wave_id);
        CREATE INDEX IF NOT EXISTS idx_wave_federation_node ON wave_federation(node_name);
        CREATE INDEX IF NOT EXISTS idx_remote_pings_wave ON remote_pings(wave_id);
        CREATE INDEX IF NOT EXISTS idx_remote_pings_origin ON remote_pings(origin_node, origin_wave_id);
        CREATE INDEX IF NOT EXISTS idx_remote_pings_author ON remote_pings(author_node, author_id);
        CREATE INDEX IF NOT EXISTS idx_federation_queue_status ON federation_queue(status, next_retry_at);
        CREATE INDEX IF NOT EXISTS idx_federation_queue_node ON federation_queue(target_node);
        CREATE INDEX IF NOT EXISTS idx_federation_inbox_source ON federation_inbox_log(source_node);
        CREATE INDEX IF NOT EXISTS idx_federation_inbox_status ON federation_inbox_log(status);
      `);
      console.log('✅ Federation tables created');
    }

    // Check if federation_requests table exists (added after initial federation release)
    const fedRequestsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='federation_requests'
    `).get();

    if (!fedRequestsExists) {
      console.log('📝 Creating federation_requests table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS federation_requests (
            id TEXT PRIMARY KEY,
            from_node_name TEXT NOT NULL,
            from_base_url TEXT NOT NULL,
            from_public_key TEXT NOT NULL,
            to_node_name TEXT NOT NULL,
            message TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL,
            responded_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_federation_requests_status ON federation_requests(status);
        CREATE INDEX IF NOT EXISTS idx_federation_requests_from_node ON federation_requests(from_node_name);
      `);
      console.log('✅ Federation requests table created');
    }

    // Check if wave federation columns exist (v1.13.0)
    const waveColumnsForFed = this.db.prepare(`PRAGMA table_info(waves)`).all();
    const hasFederationState = waveColumnsForFed.some(c => c.name === 'federation_state');

    if (!hasFederationState) {
      console.log('📝 Adding federation columns to waves table (v1.13.0)...');
      this.db.exec(`
        ALTER TABLE waves ADD COLUMN federation_state TEXT DEFAULT 'local';
        ALTER TABLE waves ADD COLUMN origin_node TEXT;
        ALTER TABLE waves ADD COLUMN origin_wave_id TEXT;
        CREATE INDEX IF NOT EXISTS idx_waves_federation_state ON waves(federation_state);
        CREATE INDEX IF NOT EXISTS idx_waves_origin_node ON waves(origin_node);
      `);
      console.log('✅ Wave federation columns added');
    }

    // Migrate contacts table to remove FK constraint on contact_id (v1.13.0)
    // This allows storing remote user IDs for federated follows
    const contactsInfo = this.db.prepare(`PRAGMA table_info(contacts)`).all();
    const contactsFKs = this.db.prepare(`PRAGMA foreign_key_list(contacts)`).all();
    const hasContactIdFK = contactsFKs.some(fk => fk.from === 'contact_id' && fk.table === 'users');

    if (hasContactIdFK) {
      console.log('📝 Migrating contacts table to support federated follows (v1.13.0)...');
      this.db.exec(`
        -- Temporarily disable foreign keys for migration
        PRAGMA foreign_keys = OFF;

        -- Create new contacts table without FK on contact_id
        CREATE TABLE contacts_new (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          contact_id TEXT NOT NULL,
          added_at TEXT NOT NULL,
          PRIMARY KEY (user_id, contact_id)
        );

        -- Copy existing data
        INSERT INTO contacts_new SELECT * FROM contacts;

        -- Drop old table and rename new one
        DROP TABLE contacts;
        ALTER TABLE contacts_new RENAME TO contacts;

        -- Re-enable foreign keys
        PRAGMA foreign_keys = ON;
      `);
      console.log('✅ Contacts table migrated for federation support');
    }

    // Check if v1.14.0 security tables exist
    const accountLockoutsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='account_lockouts'
    `).get();

    if (!accountLockoutsExists) {
      console.log('📝 Creating security tables (v1.14.0)...');
      this.db.exec(`
        -- Account lockout tracking (persistent rate limiting)
        CREATE TABLE IF NOT EXISTS account_lockouts (
          handle TEXT PRIMARY KEY,
          failed_attempts INTEGER DEFAULT 0,
          locked_until TEXT,
          last_attempt TEXT
        );

        -- Password reset tokens
        CREATE TABLE IF NOT EXISTS password_reset_tokens (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_reset_tokens_user ON password_reset_tokens(user_id);
        CREATE INDEX IF NOT EXISTS idx_reset_tokens_expires ON password_reset_tokens(expires_at);

        -- Multi-Factor Authentication settings
        CREATE TABLE IF NOT EXISTS user_mfa (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          totp_secret TEXT,
          totp_enabled INTEGER DEFAULT 0,
          email_mfa_enabled INTEGER DEFAULT 0,
          recovery_codes TEXT,
          recovery_codes_generated_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT
        );

        -- MFA challenge tracking for login flow
        CREATE TABLE IF NOT EXISTS mfa_challenges (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          challenge_type TEXT NOT NULL,
          code_hash TEXT,
          expires_at TEXT NOT NULL,
          verified_at TEXT,
          created_at TEXT NOT NULL,
          session_duration TEXT DEFAULT '24h',
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges(user_id);
        CREATE INDEX IF NOT EXISTS idx_mfa_challenges_expires ON mfa_challenges(expires_at);

        -- Activity log for security auditing
        CREATE TABLE IF NOT EXISTS activity_log (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          action_type TEXT NOT NULL,
          resource_type TEXT,
          resource_id TEXT,
          ip_address TEXT,
          user_agent TEXT,
          metadata TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_activity_user ON activity_log(user_id);
        CREATE INDEX IF NOT EXISTS idx_activity_action ON activity_log(action_type);
        CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at);
        CREATE INDEX IF NOT EXISTS idx_activity_resource ON activity_log(resource_type, resource_id);
      `);
      console.log('✅ Security tables created (v1.14.0)');
    }

    // Fix user_mfa column name if incorrect (backup_codes_generated_at -> recovery_codes_generated_at)
    const userMfaExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='user_mfa'
    `).get();

    if (userMfaExists) {
      const mfaColumns = this.db.prepare(`PRAGMA table_info(user_mfa)`).all();
      const hasBackupColumn = mfaColumns.some(c => c.name === 'backup_codes_generated_at');
      const hasRecoveryColumn = mfaColumns.some(c => c.name === 'recovery_codes_generated_at');

      if (hasBackupColumn && !hasRecoveryColumn) {
        console.log('📝 Renaming backup_codes_generated_at to recovery_codes_generated_at...');
        this.db.exec(`ALTER TABLE user_mfa RENAME COLUMN backup_codes_generated_at TO recovery_codes_generated_at`);
        console.log('✅ Column renamed');
      } else if (!hasBackupColumn && !hasRecoveryColumn) {
        console.log('📝 Adding recovery_codes_generated_at column to user_mfa...');
        this.db.exec(`ALTER TABLE user_mfa ADD COLUMN recovery_codes_generated_at TEXT`);
        console.log('✅ Column added');
      }
    }

    // Check if require_password_change column exists on users table (v1.14.0)
    const userColumnsForPw = this.db.prepare(`PRAGMA table_info(users)`).all();
    const hasRequirePasswordChange = userColumnsForPw.some(c => c.name === 'require_password_change');

    if (!hasRequirePasswordChange) {
      console.log('📝 Adding require_password_change column to users table (v1.14.0)...');
      this.db.exec(`
        ALTER TABLE users ADD COLUMN require_password_change INTEGER DEFAULT 0;
      `);
      console.log('✅ require_password_change column added');
    }

    // Check if session_duration column exists on mfa_challenges table (v2.0.5)
    const mfaChallengeColumnsForSession = this.db.prepare(`PRAGMA table_info(mfa_challenges)`).all();
    const hasSessionDuration = mfaChallengeColumnsForSession.some(c => c.name === 'session_duration');

    if (!hasSessionDuration) {
      console.log('📝 Adding session_duration column to mfa_challenges table (v2.0.5)...');
      this.db.exec(`
        ALTER TABLE mfa_challenges ADD COLUMN session_duration TEXT DEFAULT '24h';
      `);
      console.log('✅ session_duration column added to mfa_challenges');
    }
    // Wrong codes tried against a challenge (v2.185.4)
    if (!mfaChallengeColumnsForSession.some(c => c.name === 'attempts')) {
      console.log('📝 Adding attempts column to mfa_challenges table (v2.185.4)...');
      this.db.exec('ALTER TABLE mfa_challenges ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    }

    // Auto-create crawl bar tables if they don't exist (v1.15.0)
    const crawlConfigExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='crawl_config'
    `).get();

    if (!crawlConfigExists) {
      console.log('📝 Creating crawl bar tables (v1.15.0)...');
      this.db.exec(`
        -- Server-wide crawl bar configuration (singleton)
        CREATE TABLE IF NOT EXISTS crawl_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          stock_symbols TEXT DEFAULT '["AAPL","GOOGL","MSFT","AMZN","TSLA"]',
          news_sources TEXT DEFAULT '[]',
          default_location TEXT DEFAULT '{"lat":40.7128,"lon":-74.0060,"name":"New York, NY"}',
          stock_refresh_interval INTEGER DEFAULT 60,
          weather_refresh_interval INTEGER DEFAULT 300,
          news_refresh_interval INTEGER DEFAULT 180,
          stocks_enabled INTEGER DEFAULT 1,
          weather_enabled INTEGER DEFAULT 1,
          news_enabled INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        -- Cache for external API responses
        CREATE TABLE IF NOT EXISTS crawl_cache (
          id TEXT PRIMARY KEY,
          cache_type TEXT NOT NULL,
          cache_key TEXT NOT NULL,
          data TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (cache_type, cache_key)
        );
        CREATE INDEX IF NOT EXISTS idx_crawl_cache_type_key ON crawl_cache(cache_type, cache_key);
        CREATE INDEX IF NOT EXISTS idx_crawl_cache_expires ON crawl_cache(expires_at);
      `);
      console.log('✅ Crawl bar tables created (v1.15.0)');
    }

    // Auto-create alerts tables if they don't exist (v1.16.0)
    const alertsTableExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='alerts'
    `).get();

    if (!alertsTableExists) {
      console.log('📝 Creating alerts tables (v1.16.0)...');
      this.db.exec(`
        -- Admin-created alerts that display in crawl bar
        CREATE TABLE IF NOT EXISTS alerts (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'info',
          category TEXT NOT NULL DEFAULT 'system',
          scope TEXT NOT NULL DEFAULT 'local',
          start_time TEXT NOT NULL,
          end_time TEXT NOT NULL,
          created_by TEXT REFERENCES users(id),
          created_at TEXT NOT NULL,
          updated_at TEXT,
          origin_node TEXT,
          origin_alert_id TEXT,
          UNIQUE (origin_node, origin_alert_id)
        );

        -- Subscriptions: what alert categories we subscribe to from other servers
        CREATE TABLE IF NOT EXISTS alert_subscriptions (
          id TEXT PRIMARY KEY,
          source_node TEXT NOT NULL UNIQUE,
          categories TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active',
          created_by TEXT REFERENCES users(id),
          created_at TEXT NOT NULL,
          updated_at TEXT
        );

        -- Subscribers: who subscribes to our alerts (populated by federation inbox)
        CREATE TABLE IF NOT EXISTS alert_subscribers (
          id TEXT PRIMARY KEY,
          subscriber_node TEXT NOT NULL UNIQUE,
          categories TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT
        );

        -- Per-user alert dismissals
        CREATE TABLE IF NOT EXISTS alert_dismissals (
          alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          dismissed_at TEXT NOT NULL,
          PRIMARY KEY (alert_id, user_id)
        );

        -- Alert indexes
        CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(start_time, end_time);
        CREATE INDEX IF NOT EXISTS idx_alerts_priority ON alerts(priority);
        CREATE INDEX IF NOT EXISTS idx_alerts_category ON alerts(category);
        CREATE INDEX IF NOT EXISTS idx_alerts_scope ON alerts(scope);
        CREATE INDEX IF NOT EXISTS idx_alerts_origin ON alerts(origin_node);
        CREATE INDEX IF NOT EXISTS idx_alert_subscriptions_source ON alert_subscriptions(source_node);
        CREATE INDEX IF NOT EXISTS idx_alert_subscriptions_status ON alert_subscriptions(status);
        CREATE INDEX IF NOT EXISTS idx_alert_subscribers_node ON alert_subscribers(subscriber_node);
        CREATE INDEX IF NOT EXISTS idx_alert_dismissals_user ON alert_dismissals(user_id);
      `);
      console.log('✅ Alerts tables created (v1.16.0)');
    }

    // Auto-create session management tables if they don't exist (v1.18.0)
    const sessionsTableExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='user_sessions'
    `).get();

    if (!sessionsTableExists) {
      console.log('📝 Creating session management tables (v1.18.0)...');
      this.db.exec(`
        -- Server-side session tracking for token revocation
        CREATE TABLE IF NOT EXISTS user_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL,
          device_info TEXT,
          ip_address TEXT,
          created_at TEXT NOT NULL,
          last_active TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          revoked INTEGER DEFAULT 0,
          revoked_at TEXT,
          UNIQUE(token_hash)
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_token ON user_sessions(token_hash);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires ON user_sessions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_sessions_revoked ON user_sessions(revoked);
      `);
      console.log('✅ Session management tables created (v1.18.0)');
    }

    // Auto-create E2EE tables if they don't exist (v1.19.0)
    const userEncryptionKeysExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='user_encryption_keys'
    `).get();

    if (!userEncryptionKeysExists) {
      console.log('📝 Creating E2EE tables (v1.19.0)...');
      this.db.exec(`
        -- User encryption keypairs (ECDH P-384)
        CREATE TABLE IF NOT EXISTS user_encryption_keys (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          public_key TEXT NOT NULL,
          encrypted_private_key TEXT NOT NULL,
          key_derivation_salt TEXT NOT NULL,
          key_version INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT
        );

        -- Wave encryption keys (per-participant)
        CREATE TABLE IF NOT EXISTS wave_encryption_keys (
          id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          encrypted_wave_key TEXT NOT NULL,
          sender_public_key TEXT NOT NULL,
          key_version INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          UNIQUE(wave_id, user_id, key_version)
        );

        -- Wave key metadata
        CREATE TABLE IF NOT EXISTS wave_key_metadata (
          wave_id TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
          current_key_version INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          last_rotated_at TEXT
        );

        -- E2EE Recovery
        CREATE TABLE IF NOT EXISTS user_recovery_keys (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          encrypted_private_key TEXT NOT NULL,
          recovery_salt TEXT NOT NULL,
          hint TEXT,
          created_at TEXT NOT NULL
        );

        -- E2EE indexes
        CREATE INDEX IF NOT EXISTS idx_wave_encryption_keys_wave ON wave_encryption_keys(wave_id);
        CREATE INDEX IF NOT EXISTS idx_wave_encryption_keys_user ON wave_encryption_keys(user_id);
        CREATE INDEX IF NOT EXISTS idx_wave_encryption_keys_version ON wave_encryption_keys(wave_id, key_version);
      `);
      console.log('✅ E2EE tables created (v1.19.0)');
    }

    // Add E2EE columns to waves table if they don't exist (v1.19.0)
    const waveColumnsE2EE = this.db.prepare(`PRAGMA table_info(waves)`).all();
    const hasWaveEncrypted = waveColumnsE2EE.some(c => c.name === 'encrypted');

    if (!hasWaveEncrypted) {
      console.log('📝 Adding encrypted column to waves table (v1.19.0)...');
      this.db.exec(`
        ALTER TABLE waves ADD COLUMN encrypted INTEGER DEFAULT 0;
      `);
      console.log('✅ Waves encrypted column added');
    }

    // Add E2EE columns to pings table if they don't exist (v1.19.0)
    // Use correct table name based on schema version (tableName is pings or droplets)
    const pingColumnsE2EE = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    const hasPingEncrypted = pingColumnsE2EE.some(c => c.name === 'encrypted');

    if (!hasPingEncrypted) {
      console.log(`📝 Adding E2EE columns to ${tableName} table (v1.19.0)...`);
      this.db.exec(`
        ALTER TABLE ${tableName} ADD COLUMN encrypted INTEGER DEFAULT 0;
        ALTER TABLE ${tableName} ADD COLUMN nonce TEXT;
      `);
      console.log(`✅ ${tableName} E2EE columns added`);
    }

    // Add key_version column to pings table if it doesn't exist (v1.19.0)
    // Re-fetch column info in case previous migration just ran
    const pingColumnsForKeyVersion = this.db.prepare(`PRAGMA table_info(${tableName})`).all();
    const hasKeyVersion = pingColumnsForKeyVersion.some(c => c.name === 'key_version');
    if (!hasKeyVersion) {
      console.log(`📝 Adding key_version column to ${tableName} table (v1.19.0)...`);
      this.db.exec(`
        ALTER TABLE ${tableName} ADD COLUMN key_version INTEGER DEFAULT 1;
      `);
      console.log(`✅ ${tableName} key_version column added`);
    }

    // Add role column to users table if it doesn't exist (v1.20.0)
    const userColumnsForRole = this.db.prepare(`PRAGMA table_info(users)`).all();
    const hasRoleColumn = userColumnsForRole.some(c => c.name === 'role');
    if (!hasRoleColumn) {
      console.log('📝 Adding role column to users table (v1.20.0)...');
      this.db.exec(`
        ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'user';
        CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
      `);
      // Migrate existing admins to have 'admin' role
      const migratedCount = this.db.prepare(`
        UPDATE users SET role = CASE WHEN is_admin = 1 THEN 'admin' ELSE 'user' END
      `).run().changes;
      console.log(`✅ Role column added, migrated ${migratedCount} users`);
    }

    // v2.0.0 (Farhold) - Check if migration from droplets to pings is needed
    const dropletsExistsV2 = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='droplets'
    `).get();
    const pingsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='pings'
    `).get();

    if (dropletsExistsV2 && !pingsExists) {
      console.log('');
      console.log('⚠️  Database migration required for Farhold v2.0.0');
      console.log('   Run: node migrate-v1.20-to-v2.0.js');
      console.log('');
      throw new Error('Database migration required. Run: node migrate-v1.20-to-v2.0.js');
    }

    // v2.0.0 - Check if groups → crews migration is needed
    const groupsExistsV2 = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='groups'
    `).get();
    const crewsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='crews'
    `).get();

    if (groupsExistsV2 && !crewsExists) {
      console.log('');
      console.log('⚠️  Database migration required for Farhold v2.0.0');
      console.log('   Run: node migrate-v1.20-to-v2.0.js');
      console.log('');
      throw new Error('Database migration required. Run: node migrate-v1.20-to-v2.0.js');
    }

    // v2.1.0 - Bot/Webhook System
    const botsTableExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='bots'
    `).get();

    if (!botsTableExists) {
      console.log('📝 Creating bot/webhook system tables (v2.1.0)...');
      this.db.exec(`
        -- Bots: Automated systems that can post to waves via API
        CREATE TABLE IF NOT EXISTS bots (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          api_key_hash TEXT UNIQUE NOT NULL,
          status TEXT DEFAULT 'active',
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          public_key TEXT,
          encrypted_private_key TEXT,
          key_version INTEGER DEFAULT 1,
          total_pings INTEGER DEFAULT 0,
          total_api_calls INTEGER DEFAULT 0,
          can_create_waves INTEGER DEFAULT 0,
          webhook_secret TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_bots_owner ON bots(owner_user_id);
        CREATE INDEX IF NOT EXISTS idx_bots_status ON bots(status);
        CREATE INDEX IF NOT EXISTS idx_bots_api_key_hash ON bots(api_key_hash);

        -- Bot Permissions: Wave-level access control for bots
        CREATE TABLE IF NOT EXISTS bot_permissions (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          can_post INTEGER DEFAULT 1,
          can_read INTEGER DEFAULT 1,
          granted_at TEXT NOT NULL,
          granted_by TEXT NOT NULL REFERENCES users(id),
          UNIQUE(bot_id, wave_id)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_permissions_bot ON bot_permissions(bot_id);
        CREATE INDEX IF NOT EXISTS idx_bot_permissions_wave ON bot_permissions(wave_id);

        -- Bot Wave Keys: Encrypted wave keys for bots (E2EE support)
        CREATE TABLE IF NOT EXISTS bot_wave_keys (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          encrypted_wave_key TEXT NOT NULL,
          sender_public_key TEXT NOT NULL,
          key_version INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          UNIQUE(bot_id, wave_id, key_version)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_wave_keys_bot ON bot_wave_keys(bot_id);
        CREATE INDEX IF NOT EXISTS idx_bot_wave_keys_wave ON bot_wave_keys(wave_id);
      `);
      console.log('✅ Bot/webhook system tables created (v2.1.0)');
    }

    // v2.1.0 - Add bot_id column to pings table for bot authorship
    const pingsColumns = this.db.prepare(`PRAGMA table_info(pings)`).all();
    const hasBotId = pingsColumns.some(c => c.name === 'bot_id');

    if (!hasBotId) {
      console.log('📝 Adding bot_id column to pings table (v2.1.0)...');
      this.db.exec(`
        ALTER TABLE pings ADD COLUMN bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_pings_bot_id ON pings(bot_id);
      `);
      console.log('✅ Bot_id column added to pings table');
    }

    // v2.2.0 - Wave Categories and Organization
    const waveCategoriesExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='wave_categories'
    `).get();

    if (!waveCategoriesExists) {
      console.log('📝 Adding wave organization features (v2.2.0)...');

      // Check if pinned column already exists before adding it
      const waveParticipantColumns = this.db.prepare(`PRAGMA table_info(wave_participants)`).all();
      const hasPinnedColumn = waveParticipantColumns.some(c => c.name === 'pinned');

      if (!hasPinnedColumn) {
        console.log('  → Adding pinned column to wave_participants...');
        this.db.exec(`
          ALTER TABLE wave_participants ADD COLUMN pinned INTEGER DEFAULT 0;
        `);
        console.log('    ✓ Added pinned column');
      }

      // Create wave_categories table
      console.log('  → Creating wave_categories table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_categories (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          color TEXT DEFAULT 'var(--accent-green)',
          sort_order INTEGER DEFAULT 0,
          collapsed INTEGER DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(user_id, name)
        );
      `);
      console.log('    ✓ Created wave_categories table');

      // Create wave_category_assignments table
      console.log('  → Creating wave_category_assignments table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_category_assignments (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          category_id TEXT REFERENCES wave_categories(id) ON DELETE SET NULL,
          assigned_at TEXT NOT NULL,
          PRIMARY KEY (user_id, wave_id)
        );
      `);
      console.log('    ✓ Created wave_category_assignments table');

      // Create indexes
      console.log('  → Creating indexes...');
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_wave_participants_pinned
        ON wave_participants(user_id, pinned) WHERE pinned = 1;

        CREATE INDEX IF NOT EXISTS idx_wave_categories_user
        ON wave_categories(user_id);

        CREATE INDEX IF NOT EXISTS idx_wave_categories_sort
        ON wave_categories(user_id, sort_order);

        CREATE INDEX IF NOT EXISTS idx_wave_category_assignments_user
        ON wave_category_assignments(user_id);

        CREATE INDEX IF NOT EXISTS idx_wave_category_assignments_category
        ON wave_category_assignments(category_id);

        CREATE INDEX IF NOT EXISTS idx_wave_category_assignments_wave
        ON wave_category_assignments(wave_id);
      `);
      console.log('    ✓ Created indexes');

      // Create default "General" category for all existing users
      console.log('  → Creating default "General" category for existing users...');
      const users = this.db.prepare('SELECT id FROM users').all();
      const now = new Date().toISOString();

      const insertCategory = this.db.prepare(`
        INSERT INTO wave_categories (id, user_id, name, color, sort_order, collapsed, created_at, updated_at)
        VALUES (?, ?, 'General', 'var(--accent-green)', 0, 0, ?, ?)
      `);

      let categoryCount = 0;
      for (const user of users) {
        const categoryId = `cat-${uuidv4()}`;
        insertCategory.run(categoryId, user.id, now, now);
        categoryCount++;
      }

      console.log(`    ✓ Created ${categoryCount} default categories`);
      console.log('✅ Wave organization features added (v2.2.0)');
    }

    // v2.3.0 - Voice Calls: Add audio encryption toggle to waves
    const waveColumnsV230 = this.db.prepare(`PRAGMA table_info(waves)`).all();
    const hasAudioEncryptionColumn = waveColumnsV230.some(c => c.name === 'audio_encryption_enabled');

    if (!hasAudioEncryptionColumn) {
      console.log('📝 Adding audio_encryption_enabled column to waves table (v2.3.0)...');
      this.db.exec(`
        ALTER TABLE waves ADD COLUMN audio_encryption_enabled INTEGER DEFAULT 0;
      `);
      console.log('✅ Audio encryption toggle added to waves table');
    }

    // v2.7.0 - Media Pings: Add media fields to pings table
    const pingsColumnsV270 = this.db.prepare(`PRAGMA table_info(pings)`).all();
    const hasMediaTypeColumn = pingsColumnsV270.some(c => c.name === 'media_type');

    if (!hasMediaTypeColumn) {
      console.log('📝 Adding media fields to pings table (v2.7.0)...');
      this.db.exec(`
        ALTER TABLE pings ADD COLUMN media_type TEXT;
        ALTER TABLE pings ADD COLUMN media_url TEXT;
        ALTER TABLE pings ADD COLUMN media_duration INTEGER;
        ALTER TABLE pings ADD COLUMN media_encrypted INTEGER DEFAULT 0;
      `);
      console.log('✅ Media fields added to pings table');
    }

    // v2.8.0 - Video Feed: Add index for efficient video feed queries
    const existingIndexes = this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_pings_video_feed'`).get();
    if (!existingIndexes) {
      console.log('📝 Adding video feed index (v2.8.0)...');
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_pings_video_feed
        ON pings(media_type, created_at DESC)
        WHERE media_type = 'video' AND deleted = 0;
      `);
      console.log('✅ Video feed index created');
    }

    // v2.9.0 - Profile Waves: Add columns for profile wave identification
    const wavesColumnsV290 = this.db.prepare(`PRAGMA table_info(waves)`).all();
    const hasProfileWaveColumn = wavesColumnsV290.some(c => c.name === 'is_profile_wave');

    if (!hasProfileWaveColumn) {
      console.log('📝 Adding profile wave columns to waves table (v2.9.0)...');
      this.db.exec(`
        ALTER TABLE waves ADD COLUMN is_profile_wave INTEGER DEFAULT 0;
        ALTER TABLE waves ADD COLUMN profile_owner_id TEXT REFERENCES users(id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_waves_profile_owner
        ON waves(profile_owner_id) WHERE is_profile_wave = 1;
      `);
      console.log('✅ Profile wave columns added to waves table');
    }

    // v2.11.0 - Custom Themes: Add tables for user-created themes
    const customThemesExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='custom_themes'
    `).get();

    if (!customThemesExists) {
      console.log('📝 Adding custom themes tables (v2.11.0)...');

      // Create custom_themes table
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS custom_themes (
          id TEXT PRIMARY KEY,
          creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          description TEXT,
          variables TEXT NOT NULL,
          is_public INTEGER DEFAULT 0,
          install_count INTEGER DEFAULT 0,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS custom_theme_installs (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          theme_id TEXT NOT NULL REFERENCES custom_themes(id) ON DELETE CASCADE,
          installed_at TEXT DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (user_id, theme_id)
        );

        CREATE INDEX IF NOT EXISTS idx_custom_themes_creator
        ON custom_themes(creator_id);

        CREATE INDEX IF NOT EXISTS idx_custom_themes_public
        ON custom_themes(is_public) WHERE is_public = 1;

        CREATE INDEX IF NOT EXISTS idx_custom_theme_installs_user
        ON custom_theme_installs(user_id);

        CREATE INDEX IF NOT EXISTS idx_custom_theme_installs_theme
        ON custom_theme_installs(theme_id);
      `);

      console.log('✅ Custom themes tables created');
    }

    // v2.14.0 - Jellyfin Integration: Connection management, watch parties, and feed imports
    const jellyfinConnectionsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='jellyfin_connections'
    `).get();

    if (!jellyfinConnectionsExists) {
      console.log('📝 Adding Jellyfin integration tables (v2.14.0)...');

      this.db.exec(`
        -- Jellyfin user connections (encrypted tokens)
        CREATE TABLE IF NOT EXISTS jellyfin_connections (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          server_url TEXT NOT NULL,
          access_token TEXT,
          jellyfin_user_id TEXT,
          server_name TEXT,
          status TEXT DEFAULT 'active',
          last_connected TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(user_id, server_url)
        );

        CREATE INDEX IF NOT EXISTS idx_jellyfin_connections_user
        ON jellyfin_connections(user_id);

        CREATE INDEX IF NOT EXISTS idx_jellyfin_connections_status
        ON jellyfin_connections(status);

        -- Watch party sessions for synchronized playback
        ${WATCH_PARTIES_SQL}

        -- Video feed imports from Jellyfin
        CREATE TABLE IF NOT EXISTS jellyfin_feed_imports (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          connection_id TEXT NOT NULL REFERENCES jellyfin_connections(id) ON DELETE CASCADE,
          jellyfin_item_id TEXT NOT NULL,
          title TEXT NOT NULL,
          thumbnail_url TEXT,
          duration_ticks INTEGER,
          media_type TEXT DEFAULT 'Video',
          imported_at TEXT NOT NULL,
          UNIQUE(user_id, jellyfin_item_id)
        );

        CREATE INDEX IF NOT EXISTS idx_jellyfin_feed_imports_user
        ON jellyfin_feed_imports(user_id);

        CREATE INDEX IF NOT EXISTS idx_jellyfin_feed_imports_connection
        ON jellyfin_feed_imports(connection_id);
      `);

      console.log('✅ Jellyfin integration tables created');
    }

    // v2.15.0 - Plex Integration: Connection management with OAuth support
    const plexConnectionsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='plex_connections'
    `).get();

    if (!plexConnectionsExists) {
      console.log('📝 Adding Plex integration tables (v2.15.0)...');

      this.db.exec(`
        -- Plex user connections (encrypted tokens)
        CREATE TABLE IF NOT EXISTS plex_connections (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          server_url TEXT NOT NULL,
          access_token TEXT,
          plex_user_id TEXT,
          server_name TEXT,
          machine_identifier TEXT,
          status TEXT DEFAULT 'active',
          last_connected TEXT,
          created_at TEXT NOT NULL,
          UNIQUE(user_id, server_url)
        );

        CREATE INDEX IF NOT EXISTS idx_plex_connections_user
        ON plex_connections(user_id);

        CREATE INDEX IF NOT EXISTS idx_plex_connections_status
        ON plex_connections(status);
      `);

      console.log('✅ Plex integration tables created');
    }

    // v2.15.5 - Outgoing Webhooks: Auto-forward messages to Discord, Slack, etc.
    const webhooksTableExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='wave_webhooks'
    `).get();

    if (!webhooksTableExists) {
      console.log('📝 Adding outgoing webhooks table (v2.15.5)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_webhooks (
          id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          platform TEXT DEFAULT 'generic',
          enabled INTEGER DEFAULT 1,
          include_bot_messages INTEGER DEFAULT 1,
          include_encrypted INTEGER DEFAULT 0,
          cooldown_seconds INTEGER DEFAULT 0,
          last_triggered_at TEXT,
          total_sent INTEGER DEFAULT 0,
          total_errors INTEGER DEFAULT 0,
          last_error TEXT,
          last_error_at TEXT,
          created_by TEXT REFERENCES users(id),
          created_at TEXT NOT NULL,
          updated_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_wave_webhooks_wave ON wave_webhooks(wave_id);
        CREATE INDEX IF NOT EXISTS idx_wave_webhooks_enabled ON wave_webhooks(enabled);
      `);
      console.log('✅ Outgoing webhooks table created');
    }

    // v2.16.0 - Privacy Hardening: Email hash/encryption columns
    const emailHashColumn = this.db.prepare(`
      SELECT name FROM pragma_table_info('users') WHERE name = 'email_hash'
    `).get();

    if (!emailHashColumn) {
      console.log('📝 Adding email privacy columns (v2.16.0)...');
      this.db.exec(`
        ALTER TABLE users ADD COLUMN email_hash TEXT;
        ALTER TABLE users ADD COLUMN email_encrypted TEXT;
        ALTER TABLE users ADD COLUMN email_iv TEXT;
      `);

      // Create unique index on email_hash (allowing nulls for migration)
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_hash ON users(email_hash)
        WHERE email_hash IS NOT NULL;
      `);

      console.log('✅ Email privacy columns added');
      console.log('   Run email migration to populate email_hash/email_encrypted from existing emails');
    }

    // v2.30.0 - Drop legacy NOT NULL + UNIQUE constraints from email column
    // When email encryption is active, email column stores the hash (not plaintext).
    // Old schemas had: email TEXT UNIQUE NOT NULL — new schemas have: email TEXT
    const emailColInfo = this.db.prepare(`PRAGMA table_info(users)`).all();
    const emailCol = emailColInfo.find(c => c.name === 'email');
    if (emailCol && emailCol.notnull === 1) {
      console.log('📝 Migrating users table to remove email NOT NULL/UNIQUE constraints (v2.30.0)...');
      this.db.exec(`
        PRAGMA foreign_keys=OFF;
        BEGIN TRANSACTION;
        CREATE TABLE users_migrate (
          id TEXT PRIMARY KEY,
          handle TEXT UNIQUE NOT NULL COLLATE NOCASE,
          email TEXT COLLATE NOCASE,
          email_hash TEXT,
          email_encrypted TEXT,
          email_iv TEXT,
          password_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          avatar TEXT NOT NULL DEFAULT '?',
          avatar_url TEXT,
          bio TEXT,
          node_name TEXT DEFAULT 'Local',
          status TEXT DEFAULT 'offline',
          is_admin INTEGER DEFAULT 0,
          role TEXT DEFAULT 'user',
          created_at TEXT NOT NULL,
          last_seen TEXT,
          last_handle_change TEXT,
          require_password_change INTEGER DEFAULT 0,
          preferences TEXT DEFAULT '{}'
        );
        INSERT INTO users_migrate SELECT
          id, handle, email, email_hash, email_encrypted, email_iv,
          password_hash, COALESCE(display_name, handle), COALESCE(avatar, '?'),
          avatar_url, bio, COALESCE(node_name, 'Local'), COALESCE(status, 'offline'),
          COALESCE(is_admin, 0), COALESCE(role, 'user'), created_at, last_seen,
          last_handle_change, COALESCE(require_password_change, 0),
          COALESCE(preferences, '{}')
        FROM users;
        DROP TABLE users;
        ALTER TABLE users_migrate RENAME TO users;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_hash ON users(email_hash) WHERE email_hash IS NOT NULL;
        COMMIT;
        PRAGMA foreign_keys=ON;
      `);
      // Clear plaintext emails for users that have encryption — set to NULL now that constraint is gone
      this.db.prepare(`
        UPDATE users SET email = NULL WHERE email_encrypted IS NOT NULL
      `).run();
      console.log('✅ Email constraints migrated — plaintext emails cleared for encrypted users');
    }

    // v2.18.0 - Privacy Hardening Phase 2: Encrypted contacts table
    const encryptedContactsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='encrypted_contacts'
    `).get();

    if (!encryptedContactsExists) {
      console.log('📝 Creating encrypted_contacts table (v2.18.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS encrypted_contacts (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          encrypted_data TEXT NOT NULL,
          nonce TEXT NOT NULL,
          version INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      console.log('✅ Encrypted contacts table created');
    }

    // v2.21.0 - Privacy Hardening: Encrypted wave participation table
    const encryptedParticipantsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='wave_participants_encrypted'
    `).get();

    if (!encryptedParticipantsExists) {
      console.log('📝 Creating wave_participants_encrypted table (v2.21.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_participants_encrypted (
          wave_id TEXT PRIMARY KEY,
          participant_blob TEXT NOT NULL,
          iv TEXT NOT NULL,
          updated_at INTEGER DEFAULT (strftime('%s', 'now'))
        );
      `);
      console.log('✅ Encrypted wave participants table created');
      console.log('   Run migration endpoint to encrypt existing participation data');
    }

    // v2.88.0 - Per-wave roles. One encrypted blob per wave, {userId: role}.
    // Encrypted for the same reason participation is: a plaintext
    // (wave_id, user_id, role) table would hand a database dump the most
    // interesting slice of the social graph — who matters in each wave.
    // A separate table rather than a column on wave_participants, because
    // public and Verse-Wide waves have no participant rows to hang it on.
    const waveRolesExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='wave_roles_encrypted'
    `).get();

    if (!waveRolesExists) {
      console.log('📝 Creating wave_roles_encrypted table (v2.88.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_roles_encrypted (
          wave_id TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
          role_blob TEXT NOT NULL,
          iv TEXT NOT NULL DEFAULT '',
          updated_at INTEGER DEFAULT (strftime('%s', 'now'))
        );
      `);
      console.log('✅ Wave roles table created');
    }

    // v2.22.0 - Privacy Hardening: Encrypted push subscriptions table
    const encryptedPushSubsExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions_encrypted'
    `).get();

    if (!encryptedPushSubsExists) {
      console.log('📝 Creating push_subscriptions_encrypted table (v2.22.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS push_subscriptions_encrypted (
          user_hash TEXT PRIMARY KEY,
          subscriptions_blob TEXT NOT NULL,
          iv TEXT NOT NULL,
          updated_at INTEGER DEFAULT (strftime('%s', 'now'))
        );
      `);
      console.log('✅ Encrypted push subscriptions table created');
      console.log('   Run migration endpoint to encrypt existing push subscription data');
    }

    // Create crew_members_encrypted table if it doesn't exist (v2.24.0)
    const encryptedCrewMembersExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='crew_members_encrypted'
    `).get();

    if (!encryptedCrewMembersExists) {
      console.log('📝 Creating crew_members_encrypted table (v2.24.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS crew_members_encrypted (
          crew_id TEXT PRIMARY KEY,
          member_blob TEXT NOT NULL,
          iv TEXT NOT NULL,
          updated_at INTEGER DEFAULT (strftime('%s', 'now'))
        );
      `);
      console.log('✅ Encrypted crew members table created');
      console.log('   Run migration endpoint to encrypt existing crew membership data');
    }

    // Wave user metadata - encrypted per-user wave settings (v2.27.0)
    this.db.prepare(`
      CREATE TABLE IF NOT EXISTS wave_user_metadata (
        lookup_key TEXT PRIMARY KEY,
        encrypted_data TEXT NOT NULL,
        iv TEXT NOT NULL,
        updated_at INTEGER DEFAULT (strftime('%s', 'now'))
      )
    `).run();

    // v2.27.0: Add blinded user_key_id column to wave_encryption_keys
    try {
      const cols = this.db.prepare("PRAGMA table_info(wave_encryption_keys)").all();
      if (!cols.some(c => c.name === 'user_key_id')) {
        this.db.prepare('ALTER TABLE wave_encryption_keys ADD COLUMN user_key_id TEXT').run();
        console.log('✅ Added user_key_id column to wave_encryption_keys');
      }
    } catch (err) {
      // Column may already exist
    }

    // v2.28.0: Add protocol_version column to federation_nodes
    try {
      const fedCols = this.db.prepare("PRAGMA table_info(federation_nodes)").all();
      if (!fedCols.some(c => c.name === 'protocol_version')) {
        this.db.prepare('ALTER TABLE federation_nodes ADD COLUMN protocol_version INTEGER DEFAULT 1').run();
        console.log('✅ Added protocol_version column to federation_nodes');
      }
    } catch (err) {
      // Column may already exist
    }

    // v2.31.3: Add notification_preferences column to users table
    try {
      const userCols = this.db.prepare("PRAGMA table_info(users)").all();
      if (!userCols.some(c => c.name === 'notification_preferences')) {
        this.db.prepare('ALTER TABLE users ADD COLUMN notification_preferences TEXT DEFAULT NULL').run();
        console.log('✅ Added notification_preferences column to users');
      }
    } catch (err) {
      // Column may already exist
    }

    // v2.36.0: Add topic column to waves table
    try {
      const wavesCols = this.db.prepare("PRAGMA table_info(waves)").all();
      if (!wavesCols.some(c => c.name === 'topic')) {
        this.db.prepare('ALTER TABLE waves ADD COLUMN topic TEXT DEFAULT NULL').run();
        console.log('✅ Added topic column to waves');
      }
    } catch (err) {
      // Column may already exist
    }

    // v2.37.0: Account moderation columns on users table
    try {
      const userCols = this.db.prepare("PRAGMA table_info(users)").all();
      if (!userCols.some(c => c.name === 'account_status')) {
        this.db.exec(`
          ALTER TABLE users ADD COLUMN account_status TEXT DEFAULT 'active';
          ALTER TABLE users ADD COLUMN moderation_reason TEXT;
          ALTER TABLE users ADD COLUMN moderated_at TEXT;
          ALTER TABLE users ADD COLUMN moderated_by TEXT;
        `);
        console.log('✅ Added account moderation columns to users');
      }
    } catch (err) {
      // Columns may already exist
    }

    // v2.37.0: Moderation appeals table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS moderation_appeals (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        appeal_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        admin_response TEXT,
        reviewed_by TEXT REFERENCES users(id),
        reviewed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_moderation_appeals_user ON moderation_appeals(user_id);
      CREATE INDEX IF NOT EXISTS idx_moderation_appeals_status ON moderation_appeals(status);
    `);

    // v2.38.0: Threading columns on pings table
    try {
      const pingsCols = this.db.prepare("PRAGMA table_info(pings)").all();
      if (!pingsCols.some(c => c.name === 'threaded')) {
        this.db.exec(`
          ALTER TABLE pings ADD COLUMN threaded INTEGER DEFAULT 0;
          ALTER TABLE pings ADD COLUMN is_thread_reply INTEGER DEFAULT 0;
        `);
        console.log('✅ Added threading columns to pings table');
      }
    } catch (err) {
      // Columns may already exist
    }

    // v2.40.0: Birthday columns on users table + events table
    try {
      const userCols = this.db.prepare("PRAGMA table_info(users)").all();
      if (!userCols.some(c => c.name === 'birthday')) {
        this.db.exec(`
          ALTER TABLE users ADD COLUMN birthday TEXT;
          ALTER TABLE users ADD COLUMN birthday_visibility TEXT DEFAULT 'contacts';
        `);
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_users_birthday ON users(birthday) WHERE birthday IS NOT NULL');
        console.log('✅ Added birthday columns to users table');
      }
    } catch (err) {
      // Columns may already exist
    }

    try {
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").get();
      if (!tables) {
        this.db.exec(`
          CREATE TABLE events (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT,
            event_date TEXT NOT NULL,
            recurring INTEGER DEFAULT 0,
            category TEXT DEFAULT 'general',
            created_by TEXT REFERENCES users(id),
            created_at TEXT NOT NULL,
            updated_at TEXT
          );
          CREATE INDEX idx_events_date ON events(event_date);
          CREATE INDEX idx_events_recurring ON events(recurring);
        `);
        console.log('✅ Events table created');
      }
    } catch (err) {
      // Table may already exist
    }

    // v2.43.0: Wave posting tokens
    const waveTokensExists = this.db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='wave_tokens'
    `).get();
    if (!waveTokensExists) {
      console.log('📝 Creating wave_tokens table...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_tokens (
          id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          token_hash TEXT UNIQUE NOT NULL,
          bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_wave_tokens_wave ON wave_tokens(wave_id);
        CREATE INDEX IF NOT EXISTS idx_wave_tokens_created_by ON wave_tokens(created_by);
        CREATE INDEX IF NOT EXISTS idx_wave_tokens_hash ON wave_tokens(token_hash);
      `);
      console.log('✅ Wave tokens table created');
    }

    // v2.47.3: Wave key redistribution — pending requests from users who lost their wave key
    const hasKeyRequests = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='wave_key_requests'"
    ).get();
    if (!hasKeyRequests) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_key_requests (
          id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          requester_public_key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          granted_at TEXT,
          granted_by TEXT REFERENCES users(id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_wave_key_requests_wave_user
          ON wave_key_requests(wave_id, requester_id);
        CREATE INDEX IF NOT EXISTS idx_wave_key_requests_status
          ON wave_key_requests(status);
      `);
      console.log('✅ Wave key requests table created');
    }

    // v2.47.0: Full Calendar — extend events table and add calendar support tables
    const eventsColumns = this.db.prepare('PRAGMA table_info(events)').all().map(c => c.name);
    const calendarColumns = [
      ['event_time', 'ALTER TABLE events ADD COLUMN event_time TEXT'],
      ['event_end_time', 'ALTER TABLE events ADD COLUMN event_end_time TEXT'],
      ['timezone', 'ALTER TABLE events ADD COLUMN timezone TEXT'],
      ['location', 'ALTER TABLE events ADD COLUMN location TEXT'],
      ['scope', "ALTER TABLE events ADD COLUMN scope TEXT NOT NULL DEFAULT 'server'"],
      ['wave_id', 'ALTER TABLE events ADD COLUMN wave_id TEXT REFERENCES waves(id) ON DELETE CASCADE'],
      ['rsvp_enabled', 'ALTER TABLE events ADD COLUMN rsvp_enabled INTEGER DEFAULT 0'],
      ['recurrence', 'ALTER TABLE events ADD COLUMN recurrence TEXT'],
      ['recurrence_end_date', 'ALTER TABLE events ADD COLUMN recurrence_end_date TEXT'],
    ];
    let calendarMigrated = false;
    for (const [col, sql] of calendarColumns) {
      if (!eventsColumns.includes(col)) {
        this.db.exec(sql);
        calendarMigrated = true;
      }
    }
    if (calendarMigrated) {
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_events_scope ON events(scope);
        CREATE INDEX IF NOT EXISTS idx_events_wave_id ON events(wave_id);
        CREATE INDEX IF NOT EXISTS idx_events_created_by ON events(created_by);
      `);
      console.log('✅ Events table extended for calendar (v2.47.0)');
    }

    const eventRsvpExists = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='event_rsvp'`).get();
    if (!eventRsvpExists) {
      this.db.exec(`
        CREATE TABLE event_rsvp (
          id         TEXT PRIMARY KEY,
          event_id   TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          status     TEXT NOT NULL CHECK(status IN ('going','maybe','not_going')),
          created_at TEXT NOT NULL,
          updated_at TEXT,
          UNIQUE(event_id, user_id)
        );
        CREATE INDEX idx_event_rsvp_event ON event_rsvp(event_id);
        CREATE INDEX idx_event_rsvp_user  ON event_rsvp(user_id);
      `);
      console.log('✅ event_rsvp table created (v2.47.0)');
    }

    const reminderSentExists = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='event_reminder_sent'`).get();
    if (!reminderSentExists) {
      this.db.exec(`
        CREATE TABLE event_reminder_sent (
          id       TEXT PRIMARY KEY,
          event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          window   TEXT NOT NULL,
          sent_at  TEXT NOT NULL,
          UNIQUE(event_id, user_id, window)
        );
        CREATE INDEX idx_reminder_sent_event ON event_reminder_sent(event_id);
        CREATE INDEX idx_reminder_sent_user  ON event_reminder_sent(user_id);
      `);
      console.log('✅ event_reminder_sent table created (v2.47.0)');
    }

    const calFeedExists = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='calendar_feed_tokens'`).get();
    if (!calFeedExists) {
      this.db.exec(`
        CREATE TABLE calendar_feed_tokens (
          id         TEXT PRIMARY KEY,
          user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT UNIQUE NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX idx_cal_feed_user ON calendar_feed_tokens(user_id);
      `);
      console.log('✅ calendar_feed_tokens table created (v2.47.0)');
    }

    const supportTicketsExists = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='support_tickets'`).get();
    if (!supportTicketsExists) {
      this.db.exec(`
        CREATE TABLE support_tickets (
          id          TEXT PRIMARY KEY,
          email       TEXT,
          handle      TEXT,
          message     TEXT NOT NULL,
          user_agent  TEXT,
          status      TEXT NOT NULL DEFAULT 'open',
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          resolved_at TEXT,
          resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL
        );
        CREATE INDEX idx_support_tickets_status ON support_tickets(status, created_at DESC);
      `);
      console.log('✅ support_tickets table created (v2.47.11)');
    } else {
      // Migration: add handle column if missing
      const cols = this.db.prepare(`PRAGMA table_info(support_tickets)`).all();
      if (!cols.find(c => c.name === 'handle')) {
        this.db.exec(`ALTER TABLE support_tickets ADD COLUMN handle TEXT`);
        console.log('✅ support_tickets.handle column added');
      }
    }

    // v2.51.0 — Incoming Webhooks (Discord-compatible)
    const incomingWebhooksExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='incoming_webhooks'`
    ).get();
    if (!incomingWebhooksExists) {
      console.log('📝 Adding incoming_webhooks table (v2.51.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS incoming_webhooks (
          id          TEXT PRIMARY KEY,
          token       TEXT UNIQUE NOT NULL,
          wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          name        TEXT NOT NULL,
          bot_id      TEXT REFERENCES bots(id),
          created_by  TEXT REFERENCES users(id),
          created_at  TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_incoming_webhooks_wave ON incoming_webhooks(wave_id);
      `);
      console.log('✅ incoming_webhooks table created');
    }

    // v2.56.0 — Cross-Port Authentication
    const cpCols = this.db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
    if (!cpCols.includes('is_cross_port')) {
      console.log('📝 Adding cross-port columns to users (v2.56.0)...');
      this.db.exec(`
        ALTER TABLE users ADD COLUMN is_cross_port INTEGER DEFAULT 0;
        ALTER TABLE users ADD COLUMN home_node TEXT;
        ALTER TABLE users ADD COLUMN home_user_id TEXT;
      `);
      console.log('✅ Cross-port user columns added');
    }

    const crossPortRequestsExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='cross_port_requests'`
    ).get();
    if (!crossPortRequestsExists) {
      console.log('📝 Adding cross_port_requests and cross_port_codes tables (v2.56.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS cross_port_requests (
          id          TEXT PRIMARY KEY,
          guest_node  TEXT NOT NULL,
          guest_base_url TEXT NOT NULL,
          nonce       TEXT NOT NULL UNIQUE,
          status      TEXT NOT NULL DEFAULT 'pending',
          created_at  TEXT NOT NULL,
          expires_at  TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cross_port_codes (
          code        TEXT PRIMARY KEY,
          user_id     TEXT NOT NULL,
          guest_node  TEXT NOT NULL,
          request_id  TEXT NOT NULL,
          nonce       TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          expires_at  TEXT NOT NULL,
          used        INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_cp_requests_nonce ON cross_port_requests(nonce);
        CREATE INDEX IF NOT EXISTS idx_cp_codes_code ON cross_port_codes(code);
      `);
      console.log('✅ cross_port_requests + cross_port_codes tables created');
    }

    // v2.55.0 — Public Portal
    const portalWavesExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='portal_waves'`
    ).get();
    if (!portalWavesExists) {
      console.log('📝 Adding portal_waves table (v2.55.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS portal_waves (
          wave_id       TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
          label         TEXT,
          display_order INTEGER NOT NULL DEFAULT 0,
          added_at      TEXT NOT NULL,
          added_by      TEXT REFERENCES users(id)
        );
      `);
      console.log('✅ portal_waves table created');
    }

    // v2.68.0 — Public event pages: portal waves get a URL slug, and events can
    // be published per wave. Guest RSVPs live in their own table because
    // event_rsvp.user_id is a NOT NULL reference to users — a member of the
    // public has no account.
    const portalSlugExists = this.db.prepare(
      `SELECT name FROM pragma_table_info('portal_waves') WHERE name = 'slug'`
    ).get();
    if (!portalSlugExists) {
      console.log('📝 Adding portal_waves.slug + events_enabled (v2.68.0)...');
      this.db.exec(`ALTER TABLE portal_waves ADD COLUMN slug TEXT;`);
      this.db.exec(`ALTER TABLE portal_waves ADD COLUMN events_enabled INTEGER NOT NULL DEFAULT 0;`);
      // Partial unique index: many rows may have no slug, but a slug that exists
      // must be unique — it is the public URL.
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_waves_slug
        ON portal_waves(slug) WHERE slug IS NOT NULL;
      `);
      console.log('✅ portal_waves.slug added');
    }

    const guestRsvpExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='event_rsvp_guest'`
    ).get();
    if (!guestRsvpExists) {
      console.log('📝 Adding event_rsvp_guest table (v2.68.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS event_rsvp_guest (
          id              TEXT PRIMARY KEY,
          event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          name            TEXT NOT NULL,
          email_encrypted TEXT,
          email_iv        TEXT,
          email_hash      TEXT NOT NULL,
          guest_count     INTEGER NOT NULL DEFAULT 1,
          status          TEXT NOT NULL DEFAULT 'going' CHECK(status IN ('going','maybe','not_going')),
          cancel_token_hash TEXT UNIQUE,
          created_at      TEXT NOT NULL,
          updated_at      TEXT,
          UNIQUE(event_id, email_hash)
        );
      `);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_event_rsvp_guest_event ON event_rsvp_guest(event_id);`);
      console.log('✅ event_rsvp_guest table created');
    }

    // ===== v2.90.0 — attendance tracking ("Spond-like" events) =====
    //
    // Everything here hangs off one idea the events subsystem did not have:
    // a record of WHO WAS ASKED. Without it "who hasn't replied?" is
    // unanswerable, and that question is the entire point of the feature.
    //
    // Occurrence scoping is the other half. RSVP used to key on
    // (event_id, user_id), so answering "going" to a weekly rehearsal marked
    // you going for every rehearsal ever. Invites, answers and attendance are
    // all per OCCURRENCE now — a concrete date, equal to the event's own date
    // for anything non-recurring.
    const eventsCols = this.db.prepare(`PRAGMA table_info(events)`).all();
    if (!eventsCols.some(c => c.name === 'rsvp_deadline')) {
      console.log('📝 Adding rsvp_deadline/capacity to events (v2.90.0)...');
      this.db.exec(`
        ALTER TABLE events ADD COLUMN rsvp_deadline TEXT;
        ALTER TABLE events ADD COLUMN capacity INTEGER;
      `);
      console.log('✅ events: rsvp_deadline, capacity added');
    }

    const rsvpCols = this.db.prepare(`PRAGMA table_info(event_rsvp)`).all();
    if (rsvpCols.length && !rsvpCols.some(c => c.name === 'occurrence_date')) {
      // SQLite cannot alter a UNIQUE constraint, so this is a rebuild — same
      // shape as the v1.13.0 contacts migration. Existing answers are attached
      // to the event's own date, which is the only occurrence a non-recurring
      // event has, and the anchor occurrence for a recurring one. A weekly
      // series therefore keeps its answers for the first occurrence rather
      // than silently applying them to every future date.
      console.log('📝 Rebuilding event_rsvp for per-occurrence answers (v2.90.0)...');
      this.db.exec(`
        PRAGMA foreign_keys = OFF;

        CREATE TABLE event_rsvp_new (
          id              TEXT PRIMARY KEY,
          event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          occurrence_date TEXT NOT NULL DEFAULT '',
          status          TEXT NOT NULL CHECK(status IN ('going','maybe','not_going')),
          waitlisted      INTEGER NOT NULL DEFAULT 0,
          created_at      TEXT NOT NULL,
          updated_at      TEXT,
          UNIQUE(event_id, user_id, occurrence_date)
        );

        INSERT INTO event_rsvp_new (id, event_id, user_id, occurrence_date, status, waitlisted, created_at, updated_at)
          SELECT r.id, r.event_id, r.user_id,
                 COALESCE((SELECT e.event_date FROM events e WHERE e.id = r.event_id), ''),
                 r.status, 0, r.created_at, r.updated_at
          FROM event_rsvp r;

        DROP TABLE event_rsvp;
        ALTER TABLE event_rsvp_new RENAME TO event_rsvp;

        CREATE INDEX IF NOT EXISTS idx_event_rsvp_event ON event_rsvp(event_id);
        CREATE INDEX IF NOT EXISTS idx_event_rsvp_user  ON event_rsvp(user_id);
        CREATE INDEX IF NOT EXISTS idx_event_rsvp_occurrence ON event_rsvp(event_id, occurrence_date);

        PRAGMA foreign_keys = ON;
      `);
      console.log('✅ event_rsvp rebuilt with occurrence_date + waitlisted');
    }

    const invitesExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='event_invites'`
    ).get();
    if (!invitesExist) {
      console.log('📝 Creating event_invites table (v2.90.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS event_invites (
          id              TEXT PRIMARY KEY,
          event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          occurrence_date TEXT NOT NULL,
          user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          -- 'direct', or the crew id the invitation came through. Kept so the
          -- organiser can see WHY someone is on the list, and so re-inviting a
          -- crew does not duplicate people already invited by name.
          invited_via     TEXT NOT NULL DEFAULT 'direct',
          invited_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
          invited_at      TEXT NOT NULL,
          UNIQUE(event_id, occurrence_date, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_event_invites_event ON event_invites(event_id, occurrence_date);
        CREATE INDEX IF NOT EXISTS idx_event_invites_user ON event_invites(user_id);
      `);
      console.log('✅ event_invites table created');
    }

    // ===== v2.92.0 — followers: email-only subscribers with no account =====
    //
    // Someone who wants to hear about a company's events without becoming a
    // Cortex user. Deliberately NOT a half-built user: no handle, no password,
    // no session, no access to anything private. Just a confirmed address, what
    // it follows, and how often it wants to hear.
    //
    // Everything is DOUBLE OPT-IN. Guest RSVP (v2.68.0) records an address
    // immediately without proving ownership, which is defensible for a single
    // event with a cancel link in every mail. An open-ended subscription is
    // different: mailing an unverified address indefinitely is how a domain's
    // sending reputation dies, and how Cortex becomes a way to sign a stranger
    // up for post.
    const followersExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='followers'`
    ).get();
    if (!followersExist) {
      console.log('📝 Creating followers tables (v2.92.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS followers (
          id                     TEXT PRIMARY KEY,
          name                   TEXT,
          email_encrypted        TEXT,
          email_iv               TEXT,
          email_hash             TEXT NOT NULL UNIQUE,
          -- NULL until they click the link in the one email we are willing to
          -- send an unproven address.
          verified_at            TEXT,
          verify_token_hash      TEXT UNIQUE,
          -- Stored encrypted as well as hashed so a repeat sign-up can RESEND
          -- the same link. Rotating it instead would quietly kill the link in
          -- the email they already have, which is worse than the problem.
          verify_token_enc       TEXT,
          verify_token_iv        TEXT,
          -- One link, in every email, that stops all of it.
          --
          -- Hashed for lookup AND stored encrypted, because unlike a
          -- cancel-this-RSVP token it has to be REPRODUCIBLE: people
          -- unsubscribe from whichever email they still have, months later, and
          -- a dead unsubscribe link is how a sender earns spam complaints.
          -- Rotating it per send (what guest reminders do) would break exactly
          -- that case, so it is encrypted at rest instead of discarded.
          unsubscribe_token_hash TEXT NOT NULL UNIQUE,
          unsubscribe_token_enc  TEXT,
          unsubscribe_token_iv   TEXT,
          -- 'immediate' still batches: it means "next sweep", not "one email
          -- per item". Ten events posted in an evening is one email either way.
          frequency              TEXT NOT NULL DEFAULT 'daily'
                                   CHECK(frequency IN ('immediate','daily','weekly')),
          last_digest_at         TEXT,
          created_at             TEXT NOT NULL,
          updated_at             TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_followers_verified ON followers(verified_at);

        CREATE TABLE IF NOT EXISTS follower_subscriptions (
          follower_id TEXT NOT NULL REFERENCES followers(id) ON DELETE CASCADE,
          wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          created_at  TEXT NOT NULL,
          PRIMARY KEY (follower_id, wave_id)
        );
        CREATE INDEX IF NOT EXISTS idx_follower_subs_wave ON follower_subscriptions(wave_id);

        -- What is waiting to go out. One row per follower per item, so a
        -- digest is a query rather than a recomputation, and an item already
        -- sent can never be sent twice.
        CREATE TABLE IF NOT EXISTS follower_digest_queue (
          id          TEXT PRIMARY KEY,
          follower_id TEXT NOT NULL REFERENCES followers(id) ON DELETE CASCADE,
          wave_id     TEXT REFERENCES waves(id) ON DELETE CASCADE,
          kind        TEXT NOT NULL,
          ref_id      TEXT,
          title       TEXT,
          summary     TEXT,
          occurred_at TEXT NOT NULL,
          sent_at     TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_digest_pending ON follower_digest_queue(follower_id, sent_at);
      `);
      console.log('✅ followers, follower_subscriptions, follower_digest_queue created');
    }

    // The CREATE TABLE above only runs for a database that has never had the
    // table. Anything created by an earlier build of v2.92.0 has the old shape,
    // and adding columns to a guarded CREATE TABLE does nothing for it — so the
    // columns get their own migration, the same as any other added column.
    const followerCols = this.db.prepare(`PRAGMA table_info(followers)`).all();
    if (followerCols.length && !followerCols.some(c => c.name === 'verify_token_enc')) {
      console.log('📝 Adding resendable verify token to followers (v2.92.2)...');
      this.db.exec(`
        ALTER TABLE followers ADD COLUMN verify_token_enc TEXT;
        ALTER TABLE followers ADD COLUMN verify_token_iv  TEXT;
      `);
      console.log('✅ followers: verify_token_enc/iv added');
    }
    if (followerCols.length && !followerCols.some(c => c.name === 'unsubscribe_token_enc')) {
      console.log('📝 Adding recoverable unsubscribe token to followers (v2.92.0)...');
      this.db.exec(`
        ALTER TABLE followers ADD COLUMN unsubscribe_token_enc TEXT;
        ALTER TABLE followers ADD COLUMN unsubscribe_token_iv  TEXT;
      `);
      console.log('✅ followers: unsubscribe_token_enc/iv added');
    }

    // Tie a guest RSVP to a follower, so ten RSVPs are one person with one
    // unsubscribe rather than ten unrelated strangers.
    const guestCols = this.db.prepare(`PRAGMA table_info(event_rsvp_guest)`).all();
    if (guestCols.length && !guestCols.some(c => c.name === 'follower_id')) {
      console.log('📝 Linking event_rsvp_guest to followers (v2.92.0)...');
      this.db.exec(`ALTER TABLE event_rsvp_guest ADD COLUMN follower_id TEXT REFERENCES followers(id) ON DELETE SET NULL;`);
      console.log('✅ event_rsvp_guest.follower_id added');
    }

    const attendanceExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='event_attendance'`
    ).get();
    if (!attendanceExist) {
      console.log('📝 Creating event_attendance table (v2.90.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS event_attendance (
          event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          occurrence_date TEXT NOT NULL,
          user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          -- What happened, not what they said. Someone can answer "going" and
          -- not turn up, which is exactly the gap an attendance register exists
          -- to record.
          attended        INTEGER NOT NULL DEFAULT 0,
          marked_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
          marked_at       TEXT NOT NULL,
          PRIMARY KEY (event_id, occurrence_date, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_event_attendance_event ON event_attendance(event_id, occurrence_date);
        CREATE INDEX IF NOT EXISTS idx_event_attendance_user ON event_attendance(user_id);
      `);
      console.log('✅ event_attendance table created');
    }

    // v2.72.0 — Event cards in the wave timeline. The card references the event
    // rather than copying it, so editing or cancelling an event is reflected
    // wherever the card appears instead of leaving a message that lies.
    const pingEventCol = this.db.prepare(
      `SELECT name FROM pragma_table_info('pings') WHERE name = 'event_id'`
    ).get();
    if (!pingEventCol) {
      console.log('📝 Adding pings.event_id (v2.72.0)...');
      // ON DELETE SET NULL, not CASCADE: deleting an event should not delete the
      // conversation that happened underneath its card.
      this.db.exec(`ALTER TABLE pings ADD COLUMN event_id TEXT REFERENCES events(id) ON DELETE SET NULL;`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_pings_event_id ON pings(event_id) WHERE event_id IS NOT NULL;`);
      console.log('✅ pings.event_id added');
    }

    // v2.74.0 — Pinned pings. A pin is wave-wide, not personal: any participant
    // can pin, and every participant sees it. That is deliberate — the ask was
    // for a shared "save this for later" shelf, not a private bookmark. Note
    // wave_participants.pinned is a different, per-user feature (pinning a whole
    // wave in the list); these two do not interact.
    const pingPinnedCol = this.db.prepare(
      `SELECT name FROM pragma_table_info('pings') WHERE name = 'pinned_at'`
    ).get();
    if (!pingPinnedCol) {
      console.log('📝 Adding pings.pinned_at / pinned_by (v2.74.0)...');
      this.db.exec(`ALTER TABLE pings ADD COLUMN pinned_at TEXT;`);
      // SET NULL, not CASCADE: a deleted account should not silently unpin
      // things the rest of the wave is still relying on.
      this.db.exec(`ALTER TABLE pings ADD COLUMN pinned_by TEXT REFERENCES users(id) ON DELETE SET NULL;`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_pings_pinned ON pings(wave_id, pinned_at) WHERE pinned_at IS NOT NULL;`);
      console.log('✅ pings.pinned_at / pinned_by added');
    }

    // v2.82.0 — Announcement waves.
    //
    // Deliberately three orthogonal flags rather than a fourth `privacy`
    // value: announcement-ness is about WHO MAY WRITE, while privacy is about
    // WHO MAY SEE. Folding them into one enum makes "crew-only announcement"
    // inexpressible and forces a new branch into every privacy check. As
    // separate columns, any existing wave converts in place without touching
    // its visibility.
    //
    // Defaults reproduce today's behaviour exactly, so every existing wave is
    // unchanged by the migration.
    const wavePostPolicyCol = this.db.prepare(
      `SELECT name FROM pragma_table_info('waves') WHERE name = 'post_policy'`
    ).get();
    if (!wavePostPolicyCol) {
      console.log('📝 Adding waves.post_policy / allow_replies / allow_reactions (v2.82.0)...');
      // 'all'   — any participant may post (current behaviour, the default)
      // 'staff' — only the wave creator and instance admins/moderators
      this.db.exec(`ALTER TABLE waves ADD COLUMN post_policy TEXT NOT NULL DEFAULT 'all';`);
      this.db.exec(`ALTER TABLE waves ADD COLUMN allow_replies INTEGER NOT NULL DEFAULT 1;`);
      this.db.exec(`ALTER TABLE waves ADD COLUMN allow_reactions INTEGER NOT NULL DEFAULT 1;`);
      console.log('✅ waves.post_policy / allow_replies / allow_reactions added');
    }

    // v2.84.0 — per-wave mute.
    //
    // Its own table rather than a wave_participants column: a wave you can SEE
    // is not always a wave you are a participant OF. Public and Verse-Wide
    // waves are visible to everyone on the node with no participant row at all,
    // and those are precisely the ones people want to silence. Hanging mute off
    // participation would either fail for them or force a fake participant row.
    const waveMutes = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='wave_mutes'`
    ).get();
    if (!waveMutes) {
      console.log('📝 Creating wave_mutes table (v2.84.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_mutes (
          user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          wave_id  TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          muted_at TEXT NOT NULL,
          PRIMARY KEY (user_id, wave_id)
        );
        CREATE INDEX IF NOT EXISTS idx_wave_mutes_wave ON wave_mutes(wave_id);
      `);
      console.log('✅ wave_mutes table created');
    }

    // v2.75.0 — Long-lived sessions via refresh-token rotation.
    //
    // Before this, the JWT *was* the session: its exp carried the whole
    // lifetime (24h/7d/30d), so a stolen token stayed good for up to a month
    // and anyone who did not open the app inside the renewal window was logged
    // out. Splitting the two lets the access token be short-lived (minutes)
    // while the session itself survives for months.
    //
    // The security property that makes that safe is rotation + reuse detection:
    // each refresh token may be redeemed exactly once. Presenting one that has
    // already been redeemed means two parties hold it — the legitimate client
    // and a thief — so the whole family is revoked and both must log in again.
    const refreshExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='refresh_tokens'`
    ).get();
    if (!refreshExists) {
      console.log('📝 Adding refresh_tokens table (v2.75.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS refresh_tokens (
          id                  TEXT PRIMARY KEY,
          user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          -- One family per login. Rotation replaces a token within its family;
          -- reuse detection revokes the family, never just the one token.
          family_id           TEXT NOT NULL,
          token_hash          TEXT UNIQUE NOT NULL,
          parent_id           TEXT,
          device_info         TEXT,
          device_label        TEXT,
          ip_address          TEXT,
          created_at          TEXT NOT NULL,
          last_used_at        TEXT,
          -- Sliding: pushed forward on every rotation. This is the idle window.
          expires_at          TEXT NOT NULL,
          -- Hard ceiling for the family, NULL when the operator sets no cap.
          absolute_expires_at TEXT,
          -- Set when redeemed. A token with used_at that is presented again is
          -- the theft signal.
          used_at             TEXT,
          revoked_at          TEXT,
          revoked_reason      TEXT
        );
      `);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_refresh_hash ON refresh_tokens(token_hash);`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id);`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_refresh_expires ON refresh_tokens(expires_at);`);
      console.log('✅ refresh_tokens table created');
    }

    // v2.75.0 — Devices a user has signed in from, so a sign-in from a new one
    // can be flagged to the account owner. Separate from refresh_tokens because
    // it must outlive any individual session: a device is only "new" relative to
    // everything ever seen, not to what is currently active.
    const knownDeviceExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='known_devices'`
    ).get();
    if (!knownDeviceExists) {
      console.log('📝 Adding known_devices table (v2.75.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS known_devices (
          id           TEXT PRIMARY KEY,
          user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          device_hash  TEXT NOT NULL,
          device_label TEXT,
          first_seen   TEXT NOT NULL,
          last_seen    TEXT NOT NULL,
          UNIQUE(user_id, device_hash)
        );
      `);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_known_devices_user ON known_devices(user_id);`);
      console.log('✅ known_devices table created');
    }

    // v2.75.0 — instance-level security policy (session lifetimes, step-up window,
    // new-device alerts). Its own namespace: these are operator policy, not user
    // preference defaults, and must never resolve through the per-user layer.
    const instColsV275 = this.db.prepare(`PRAGMA table_info(instance_config)`).all();
    if (instColsV275.length > 0 && !instColsV275.some(c => c.name === 'security')) {
      console.log('📝 Adding instance_config.security (v2.75.0)...');
      this.db.exec(`ALTER TABLE instance_config ADD COLUMN security TEXT NOT NULL DEFAULT '{}';`);
      console.log('✅ instance_config.security added');
    }

    // v2.79.0 — instance locale. Holds the timezone that naive event times are
    // interpreted in; see the note on instanceTimezone(). Its own namespace
    // because it is a property of the instance, not a user preference default.
    const instColsV279 = this.db.prepare(`PRAGMA table_info(instance_config)`).all();
    if (instColsV279.length > 0 && !instColsV279.some(c => c.name === 'locale')) {
      console.log('📝 Adding instance_config.locale (v2.79.0)...');
      this.db.exec(`ALTER TABLE instance_config ADD COLUMN locale TEXT NOT NULL DEFAULT '{}';`);
      console.log('✅ instance_config.locale added');
    }

    // v2.80.0 — crawl provider API keys move out of .env and into the database
    // so an admin can configure the crawl bar without shell access. Encrypted
    // at rest: these are billable third-party credentials and a database backup
    // must not hand them over.
    const crawlCols = this.db.prepare(`PRAGMA table_info(crawl_config)`).all();
    if (crawlCols.length > 0 && !crawlCols.some(c => c.name === 'provider_keys_blob')) {
      console.log('📝 Adding crawl_config provider key storage (v2.80.0)...');
      this.db.exec(`ALTER TABLE crawl_config ADD COLUMN provider_keys_blob TEXT;`);
      this.db.exec(`ALTER TABLE crawl_config ADD COLUMN provider_keys_iv TEXT;`);
      console.log('✅ crawl_config provider key storage added');
    }

    // v2.70.0 — Reminder bookkeeping for guest RSVPs. Cannot reuse
    // event_reminder_sent: its user_id is a NOT NULL reference to users, and a
    // guest has no account.
    const guestReminderExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='event_reminder_sent_guest'`
    ).get();
    if (!guestReminderExists) {
      console.log('📝 Adding event_reminder_sent_guest table (v2.70.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS event_reminder_sent_guest (
          id            TEXT PRIMARY KEY,
          event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
          guest_rsvp_id TEXT NOT NULL REFERENCES event_rsvp_guest(id) ON DELETE CASCADE,
          window        TEXT NOT NULL,
          sent_at       TEXT NOT NULL,
          UNIQUE(event_id, guest_rsvp_id, window)
        );
      `);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_reminder_guest_event ON event_reminder_sent_guest(event_id);`);
      console.log('✅ event_reminder_sent_guest table created');
    }

    // v2.65.0 — Instance configuration (server-wide defaults, feature flags, branding)
    const instanceConfigExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='instance_config'`
    ).get();
    if (!instanceConfigExists) {
      console.log('📝 Adding instance_config table (v2.65.0)...');
      this.db.exec(`
        -- Server-wide instance configuration (singleton, mirrors crawl_config pattern)
        CREATE TABLE IF NOT EXISTS instance_config (
          id         INTEGER PRIMARY KEY CHECK (id = 1),
          defaults              TEXT NOT NULL DEFAULT '{}',
          notification_defaults TEXT NOT NULL DEFAULT '{}',
          features              TEXT NOT NULL DEFAULT '{}',
          branding              TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          updated_by TEXT REFERENCES users(id) ON DELETE SET NULL
        );
      `);
      console.log('✅ instance_config table created');
    }

    // v2.67.0 — account invitations (needed before closed registration is usable)
    const invitesExists = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='user_invitations'`
    ).get();
    if (!invitesExists) {
      console.log('📝 Adding user_invitations table (v2.67.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS user_invitations (
          id         TEXT PRIMARY KEY,
          token_hash TEXT UNIQUE NOT NULL,
          email      TEXT,
          role       TEXT NOT NULL DEFAULT 'user',
          note       TEXT,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          used_at    TEXT,
          used_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_user_invitations_token ON user_invitations(token_hash);
        CREATE INDEX IF NOT EXISTS idx_user_invitations_created_by ON user_invitations(created_by);
      `);
      console.log('✅ user_invitations table created');
    }

    // v2.66.0 — notification defaults namespace on instance_config
    const instCols = this.db.prepare(`PRAGMA table_info(instance_config)`).all();
    if (instCols.length > 0 && !instCols.some(c => c.name === 'notification_defaults')) {
      console.log('📝 Adding instance_config.notification_defaults (v2.66.0)...');
      this.db.exec(`ALTER TABLE instance_config ADD COLUMN notification_defaults TEXT NOT NULL DEFAULT '{}';`);
      console.log('✅ instance_config.notification_defaults added');

      // One-time: strip notification preference keys that still hold the built-in value.
      // Saving any notification setting used to stamp EVERY key, so a user who once
      // toggled one thing became a permanent override for all of them and could never
      // pick up an instance default. Only values identical to the built-in default are
      // removed; anything the user actually changed survives.
      const CODE_NOTIF = {
        enabled: true, directMentions: 'always', replies: 'always', reactions: 'always',
        waveActivity: 'app_closed', burstEvents: 'app_closed', soundEnabled: false,
        suppressWhileFocused: true, pushDebounceMinutes: 5,
      };
      const CODE_EMAIL_NOTIF = {
        enabled: false, mentions: true, replies: true, calendarReminders: true, offlineThresholdMinutes: 15,
      };
      const notifRows = this.db.prepare('SELECT id, notification_preferences FROM users WHERE notification_preferences IS NOT NULL').all();
      const notifUpdate = this.db.prepare('UPDATE users SET notification_preferences = ? WHERE id = ?');
      let notifCleaned = 0;
      for (const row of notifRows) {
        let prefs;
        try { prefs = JSON.parse(row.notification_preferences); } catch { continue; }
        if (!prefs || typeof prefs !== 'object') continue;
        let changed = false;
        for (const [key, codeValue] of Object.entries(CODE_NOTIF)) {
          if (prefs[key] === codeValue) { delete prefs[key]; changed = true; }
        }
        if (prefs.email && typeof prefs.email === 'object') {
          for (const [key, codeValue] of Object.entries(CODE_EMAIL_NOTIF)) {
            if (prefs.email[key] === codeValue) { delete prefs.email[key]; changed = true; }
          }
          if (Object.keys(prefs.email).length === 0) delete prefs.email;
        }
        if (changed) { notifUpdate.run(JSON.stringify(prefs), row.id); notifCleaned++; }
      }
      if (notifCleaned > 0) console.log(`✅ Cleared built-in notification values on ${notifCleaned} user(s) — they now follow instance notification defaults`);
    }

    // v2.65.0 — One-time: strip legacy hardcoded preference values so they read as "unset".
    // Instance defaults resolve at read time, which requires distinguishing "the user never
    // chose" from "the user chose the value that used to be hardcoded". Every row created
    // before v2.65.0 was stamped with {"theme":"firefly","fontSize":"medium"} at creation
    // regardless of intent, so those two keys (and only those, and only at those exact
    // values) are cleared. Anything the user actually changed is left untouched.
    if (!instanceConfigExists) {
      const LEGACY = { theme: 'firefly', fontSize: 'medium' };
      const rows = this.db.prepare('SELECT id, preferences FROM users WHERE preferences IS NOT NULL').all();
      const update = this.db.prepare('UPDATE users SET preferences = ? WHERE id = ?');
      let cleaned = 0;
      for (const row of rows) {
        let prefs;
        try { prefs = JSON.parse(row.preferences); } catch { continue; }
        if (!prefs || typeof prefs !== 'object') continue;
        let changed = false;
        for (const [key, legacyValue] of Object.entries(LEGACY)) {
          if (prefs[key] === legacyValue) { delete prefs[key]; changed = true; }
        }
        if (changed) { update.run(JSON.stringify(prefs), row.id); cleaned++; }
      }
      if (cleaned > 0) console.log(`✅ Cleared legacy default preferences on ${cleaned} user(s) — they now follow instance defaults`);
    }

    // ===== v2.94.0 — Communities, Phase 1: domain model only =====
    //
    // Tables and nothing else. No routes, no federation, no UI — per
    // docs/communities/02-implementation-plan.md the authorization evaluator is
    // Phase 2 and anything user-facing is Phase 3+. These tables are inert until
    // then, which is deliberate: the schema is the part that is expensive to
    // change once there is data in it.
    //
    // The structural decision that shapes all of this (§2b): a CHANNEL IS A
    // CONTAINER THAT HOLDS WAVES. It is not a wave. A wave keeps its own
    // participants, privacy and encryption keys and merely gains a channel_id,
    // which is why moving one in or out of a Community changes nobody's access.
    // The earlier design had the channel *be* the wave, and that made every
    // migration a mass disclosure.
    const communitiesExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='communities'`
    ).get();
    if (!communitiesExist) {
      console.log('📝 Creating Communities tables (v2.94.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS communities (
          id            TEXT PRIMARY KEY,
          slug          TEXT NOT NULL UNIQUE COLLATE NOCASE,
          name          TEXT NOT NULL,
          description   TEXT,
          -- public   = listed in search
          -- unlisted = reachable by link or invite, never listed
          -- private  = invite only
          --
          -- Three values although the UI may offer two. Unlisted costs nothing
          -- now and is unpleasant to retrofit once real Communities exist.
          visibility    TEXT NOT NULL DEFAULT 'private'
                          CHECK(visibility IN ('public','unlisted','private')),
          -- The authoritative node. Stored, never derived from the hostname at
          -- read time, so that importing a Community to another node is a data
          -- change rather than a change of identity.
          home_node     TEXT,
          status        TEXT NOT NULL DEFAULT 'active'
                          CHECK(status IN ('active','suspended','deleted')),
          -- Bumped on every state-changing write. Not consensus machinery —
          -- one node is authoritative — but federation needs a cheap "is what
          -- you have current" answer.
          state_version INTEGER NOT NULL DEFAULT 1,
          created_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_communities_visibility ON communities(visibility, status);

        -- Containers for waves. community_id NULL means NODE-LEVEL: the node
        -- behaves as an implicit Community everyone belongs to, in which only
        -- admins may create channels. There is deliberately no literal "node
        -- Community" row — one would invite questions with no good answers
        -- (can you leave it, who owns it, does it federate).
        CREATE TABLE IF NOT EXISTS channels (
          id           TEXT PRIMARY KEY,
          community_id TEXT REFERENCES communities(id) ON DELETE CASCADE,
          name         TEXT NOT NULL,
          slug         TEXT NOT NULL,
          description  TEXT,
          type         TEXT NOT NULL DEFAULT 'text'
                         CHECK(type IN ('text','announcement','voice')),
          -- Channel visibility gates DISCOVERY. Wave privacy still gates
          -- CONTENT — a private wave inside a visible channel stays private and
          -- is simply not listed for non-participants.
          visibility   TEXT NOT NULL DEFAULT 'members'
                         CHECK(visibility IN ('members','restricted')),
          sort_order   INTEGER NOT NULL DEFAULT 0,
          created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at   TEXT NOT NULL,
          updated_at   TEXT NOT NULL,
          -- v2.119.0: a voice channel run as a stage — hosts speak, everyone
          -- else listens until brought up. Meaningless for other types.
          stage        INTEGER NOT NULL DEFAULT 0
        );
        -- IFNULL rather than UNIQUE(community_id, slug), because in SQLite two
        -- NULLs are distinct in a unique constraint — which would let a node
        -- accumulate any number of channels all slugged 'general'.
        CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_slug
          ON channels(IFNULL(community_id, '~node~'), slug);
        CREATE INDEX IF NOT EXISTS idx_channels_community ON channels(community_id, sort_order);

        -- Membership references users(id) and nothing else. A remote member
        -- arrives through cross-port auth (v2.56.0) and IS a local users row,
        -- so there is no second identity table to keep in step.
        CREATE TABLE IF NOT EXISTS community_memberships (
          id           TEXT PRIMARY KEY,
          community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          -- Soft-delete: 'left' and 'removed' keep the row, because audit and
          -- federation both need to know a membership existed.
          state        TEXT NOT NULL DEFAULT 'active'
                         CHECK(state IN ('invited','active','left','removed')),
          invited_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
          joined_at    TEXT,
          updated_at   TEXT NOT NULL,
          version      INTEGER NOT NULL DEFAULT 1,
          UNIQUE(community_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_memberships_user ON community_memberships(user_id, state);

        CREATE TABLE IF NOT EXISTS community_roles (
          id           TEXT PRIMARY KEY,
          community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          name         TEXT NOT NULL,
          -- Higher outranks lower. Used for "may this member act on that one".
          priority     INTEGER NOT NULL DEFAULT 0,
          -- JSON array of capability strings. See lib/communities/capabilities.js.
          permissions  TEXT NOT NULL DEFAULT '[]',
          -- Built-in roles seeded with the Community. Cannot be deleted, and
          -- the owner role cannot have its capabilities edited away.
          managed      INTEGER NOT NULL DEFAULT 0,
          created_at   TEXT NOT NULL,
          UNIQUE(community_id, name)
        );

        CREATE TABLE IF NOT EXISTS community_membership_roles (
          membership_id TEXT NOT NULL REFERENCES community_memberships(id) ON DELETE CASCADE,
          role_id       TEXT NOT NULL REFERENCES community_roles(id) ON DELETE CASCADE,
          granted_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
          granted_at    TEXT NOT NULL,
          PRIMARY KEY (membership_id, role_id)
        );

        -- Schema present from Phase 1, evaluator support deferred to Phase 2.
        -- Present now because adding a permission surface later tends to mean
        -- rewriting every call site that assumed it did not exist.
        CREATE TABLE IF NOT EXISTS channel_permissions (
          channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          role_id    TEXT NOT NULL REFERENCES community_roles(id) ON DELETE CASCADE,
          allow      TEXT NOT NULL DEFAULT '[]',
          deny       TEXT NOT NULL DEFAULT '[]',
          PRIMARY KEY (channel_id, role_id)
        );

        -- HASH ONLY. The token itself is shown once to whoever minted it and
        -- never stored, so a database read cannot yield a working invite.
        CREATE TABLE IF NOT EXISTS community_invites (
          id           TEXT PRIMARY KEY,
          community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          token_hash   TEXT NOT NULL UNIQUE,
          created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
          max_uses     INTEGER,
          use_count    INTEGER NOT NULL DEFAULT 0,
          expires_at   TEXT,
          revoked_at   TEXT,
          created_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_invites_community ON community_invites(community_id, revoked_at);

        -- RESTRICT on user_id: a ban that disappears when the row it points at
        -- is deleted is not a ban. Deleting a banned user must fail loudly
        -- rather than quietly readmit them.
        CREATE TABLE IF NOT EXISTS community_bans (
          id           TEXT PRIMARY KEY,
          community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          reason       TEXT,
          banned_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
          expires_at   TEXT,
          created_at   TEXT NOT NULL,
          UNIQUE(community_id, user_id)
        );

        -- Append-only. Never updated, never deleted while the Community lives.
        CREATE TABLE IF NOT EXISTS community_events (
          id            TEXT PRIMARY KEY,
          community_id  TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          sequence      INTEGER NOT NULL,
          state_version INTEGER NOT NULL,
          type          TEXT NOT NULL,
          payload       TEXT NOT NULL,
          origin_node   TEXT,
          -- Replay safety, the same shape as federation_inbox_log.
          dedupe_key    TEXT NOT NULL,
          created_at    TEXT NOT NULL,
          UNIQUE(community_id, sequence),
          UNIQUE(community_id, dedupe_key)
        );

        CREATE TABLE IF NOT EXISTS community_federation_nodes (
          community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          node_name    TEXT NOT NULL,
          added_at     TEXT NOT NULL,
          PRIMARY KEY (community_id, node_name)
        );

        -- Metadata only. Never a token, never a key, never message content.
        CREATE TABLE IF NOT EXISTS community_audit_log (
          id           TEXT PRIMARY KEY,
          community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          actor_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
          action       TEXT NOT NULL,
          target_type  TEXT,
          target_id    TEXT,
          metadata     TEXT,
          created_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_community_audit ON community_audit_log(community_id, created_at DESC);
      `);
      console.log('✅ Communities tables created (inert until Phase 2)');
    }

    // Waves gain their container ids. Separate from the CREATE TABLE above
    // because `waves` long predates it — and because a guarded CREATE TABLE
    // never gains columns for a database that already had the table.
    //
    // BOTH ARE NULLABLE AND STAY THAT WAY. An uncontained wave is the normal
    // case, permanently, not a migration backlog: direct messages, crew waves
    // and profile waves have no business belonging to a Community, and forcing
    // a two-person conversation into one would hand that Community's staff a
    // structural claim over it.
    // v2.96.0 — an invite may carry a role. Phase 1 shipped the invites table
    // without one; `canInviteConferRole` exists to police WHICH role, so the
    // column is what was missing rather than the rule. Its own ALTER because a
    // guarded CREATE TABLE never gains columns for a database that already ran it.
    const inviteCols = this.db.prepare(`PRAGMA table_info(community_invites)`).all();
    if (inviteCols.length && !inviteCols.some(c => c.name === 'role_id')) {
      console.log('📝 Adding community_invites.role_id (v2.96.0)...');
      this.db.exec(`ALTER TABLE community_invites ADD COLUMN role_id TEXT REFERENCES community_roles(id) ON DELETE SET NULL;`);
      console.log('✅ community_invites.role_id added');
    }

    // v2.97.0 — Communities Phase 4: invite someone who has no local row yet.
    //
    // A remote person does not exist here until they cross-port in, so an
    // invitation addressed to them has to be held against their ADDRESS
    // (handle@node) and bound to a user id at the moment they first arrive.
    // That is the whole lifecycle problem of this phase: the invitation
    // outlives the absence of the account it is for.
    const remoteInvitesExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='community_remote_invitations'`
    ).get();
    if (!remoteInvitesExist) {
      console.log('📝 Creating community_remote_invitations (v2.97.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS community_remote_invitations (
          id            TEXT PRIMARY KEY,
          community_id  TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          -- The address, not a user id. Stored lowercase for comparison because
          -- handles are case-insensitive and an invitation that misses on case
          -- is an invitation that silently never arrives.
          handle        TEXT NOT NULL,
          node_name     TEXT NOT NULL,
          role_id       TEXT REFERENCES community_roles(id) ON DELETE SET NULL,
          invited_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
          state         TEXT NOT NULL DEFAULT 'pending'
                          CHECK(state IN ('pending','bound','revoked')),
          -- Filled in when they first cross-port in. Keeping the row after
          -- binding means an admin can still see who invited whom.
          bound_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          bound_at      TEXT,
          created_at    TEXT NOT NULL,
          UNIQUE(community_id, handle, node_name)
        );
        CREATE INDEX IF NOT EXISTS idx_remote_invites_address
          ON community_remote_invitations(node_name, handle, state);
      `);
      console.log('✅ community_remote_invitations created');
    }

    // v2.105.0 — CORTEX-COMM-012: remote invitations expire.
    //
    // They bind an ADDRESS rather than a person, and a handle on someone else's
    // node can be released and re-registered. An invitation with no lifetime
    // eventually points at whoever holds that name now, which is not who was
    // invited. Existing rows stay open — retroactively expiring invitations
    // people are waiting on would be its own outage — and get a lifetime only
    // when reissued.
    const remoteInviteCols = this.db.prepare(`PRAGMA table_info(community_remote_invitations)`).all();
    if (remoteInviteCols.length && !remoteInviteCols.some(c => c.name === 'expires_at')) {
      console.log('📝 Adding community_remote_invitations.expires_at (v2.105.0)...');
      this.db.exec(`ALTER TABLE community_remote_invitations ADD COLUMN expires_at TEXT;`);
      console.log('✅ community_remote_invitations.expires_at added');
    }

    // v2.118.0 — voice channels. `channels.type` gains 'voice'.
    //
    // SQLite cannot alter a CHECK constraint, so this is a rebuild, the same
    // shape as the v2.90.0 event_rsvp one. Foreign keys are off for the swap so
    // dropping the old table does not cascade into channel_permissions or set
    // every wave's channel_id to NULL; the references are by name and resolve
    // to the rebuilt table.
    //
    // The same one-time branch grants the voice capabilities to the built-in
    // roles of Communities that predate them. It must run exactly once: run on
    // every boot, it would put back a capability a Community had deliberately
    // taken away. The CHECK constraint is what marks it as done.
    const channelsSql = this.db.prepare(
      `SELECT sql FROM sqlite_master WHERE type='table' AND name='channels'`
    ).get()?.sql || '';
    if (channelsSql && !channelsSql.includes("'voice'")) {
      console.log('📝 Rebuilding channels for voice channels (v2.118.0)...');
      const rebuild = () => {
        // Violations already in the database (an orphan row elsewhere) must not
        // block the boot; only ones this rebuild would introduce do.
        const violationsBefore = this.db.pragma('foreign_key_check').length;
        this.db.exec(`
          CREATE TABLE channels_new (
            id           TEXT PRIMARY KEY,
            community_id TEXT REFERENCES communities(id) ON DELETE CASCADE,
            name         TEXT NOT NULL,
            slug         TEXT NOT NULL,
            description  TEXT,
            type         TEXT NOT NULL DEFAULT 'text'
                           CHECK(type IN ('text','announcement','voice')),
            visibility   TEXT NOT NULL DEFAULT 'members'
                           CHECK(visibility IN ('members','restricted')),
            sort_order   INTEGER NOT NULL DEFAULT 0,
            created_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL
          );
          INSERT INTO channels_new (id, community_id, name, slug, description, type, visibility, sort_order, created_by, created_at, updated_at)
            SELECT id, community_id, name, slug, description, type, visibility, sort_order, created_by, created_at, updated_at
            FROM channels;
          DROP TABLE channels;
          ALTER TABLE channels_new RENAME TO channels;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_slug
            ON channels(IFNULL(community_id, '~node~'), slug);
          CREATE INDEX IF NOT EXISTS idx_channels_community ON channels(community_id, sort_order);
        `);
        const violationsAfter = this.db.pragma('foreign_key_check').length;
        if (violationsAfter > violationsBefore) {
          throw new Error(`channels rebuild would break ${violationsAfter - violationsBefore} references`);
        }

        const defaults = new Map(BUILT_IN_ROLES.map(r => [r.name, r.permissions]));
        const roles = this.db.prepare(`SELECT id, name, permissions FROM community_roles WHERE managed = 1`).all();
        const update = this.db.prepare(`UPDATE community_roles SET permissions = ? WHERE id = ?`);
        let granted = 0;
        for (const role of roles) {
          const add = (defaults.get(role.name) || []).filter(c => VOICE_CAPABILITIES.includes(c));
          if (!add.length) continue;
          const held = [...unionCapabilities([role])];
          const next = [...new Set([...held, ...add])];
          if (next.length !== held.length) { update.run(JSON.stringify(next), role.id); granted++; }
        }
        return granted;
      };
      // foreign_keys cannot change inside a transaction, so it is switched
      // outside one and the rebuild itself is atomic: a failed check rolls it
      // back and the node boots on the old table.
      this.db.pragma('foreign_keys = OFF');
      try {
        const granted = this.db.transaction(rebuild)();
        console.log(`✅ channels accept 'voice'; voice capabilities granted to ${granted} built-in roles`);
      } finally {
        this.db.pragma('foreign_keys = ON');
      }
    }

    // v2.119.0 — stage voice channels, and the node's voice settings. After the
    // v2.118.0 rebuild above, which recreates channels without this column.
    const channelColsV2119 = this.db.prepare(`PRAGMA table_info(channels)`).all();
    if (channelColsV2119.length > 0 && !channelColsV2119.some(c => c.name === 'stage')) {
      console.log('📝 Adding channels.stage (v2.119.0)...');
      this.db.exec(`ALTER TABLE channels ADD COLUMN stage INTEGER NOT NULL DEFAULT 0;`);
      console.log('✅ channels.stage added');
    }
    const instColsV2119 = this.db.prepare(`PRAGMA table_info(instance_config)`).all();
    if (instColsV2119.length > 0 && !instColsV2119.some(c => c.name === 'voice')) {
      console.log('📝 Adding instance_config.voice (v2.119.0)...');
      this.db.exec(`ALTER TABLE instance_config ADD COLUMN voice TEXT NOT NULL DEFAULT '{}';`);
      console.log('✅ instance_config.voice added');
    }

    // v2.121.0 — list order. The order a channel's managers give its waves
    // (shared, so a column on the wave), and each person's own order for their
    // waves and Communities (private, so one encrypted row per person: a
    // plaintext (user, wave) list would be the participation graph that
    // wave_user_metadata exists to hide).
    const waveColsV2121 = this.db.prepare(`PRAGMA table_info(waves)`).all();
    if (waveColsV2121.length > 0 && !waveColsV2121.some(c => c.name === 'channel_position')) {
      console.log('📝 Adding waves.channel_position (v2.121.0)...');
      this.db.exec(`ALTER TABLE waves ADD COLUMN channel_position INTEGER;`);
      console.log('✅ waves.channel_position added');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_list_order (
        user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        -- AES-256-GCM under WAVE_PARTICIPATION_KEY (ciphertext + tag, base64),
        -- or plain JSON when no key is configured, like the other
        -- participation data.
        data       TEXT NOT NULL,
        iv         TEXT,
        updated_at TEXT NOT NULL
      );
    `);

    // v2.122.0 — expiring pings. `expires_at` is fixed when the ping is sent;
    // the sweep erases it once that time has passed. `ping_ttl` (seconds) is
    // the wave's timer: every new ping gets it, and a sender may choose a
    // shorter one but never a longer one or none.
    const pingColsV2122 = this.db.prepare(`PRAGMA table_info(pings)`).all();
    if (pingColsV2122.length > 0 && !pingColsV2122.some(c => c.name === 'expires_at')) {
      console.log('📝 Adding pings.expires_at (v2.122.0)...');
      this.db.exec(`ALTER TABLE pings ADD COLUMN expires_at TEXT;`);
      console.log('✅ pings.expires_at added');
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_pings_expires ON pings(expires_at) WHERE expires_at IS NOT NULL AND deleted = 0;`);
    const remotePingColsV2122 = this.db.prepare(`PRAGMA table_info(remote_pings)`).all();
    if (remotePingColsV2122.length > 0 && !remotePingColsV2122.some(c => c.name === 'expires_at')) {
      this.db.exec(`ALTER TABLE remote_pings ADD COLUMN expires_at TEXT;`);
      console.log('✅ remote_pings.expires_at added');
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_remote_pings_expires ON remote_pings(expires_at) WHERE expires_at IS NOT NULL AND deleted = 0;`);
    const waveColsV2122 = this.db.prepare(`PRAGMA table_info(waves)`).all();
    if (waveColsV2122.length > 0 && !waveColsV2122.some(c => c.name === 'ping_ttl')) {
      this.db.exec(`ALTER TABLE waves ADD COLUMN ping_ttl INTEGER;`);
      console.log('✅ waves.ping_ttl added');
    }
    // The files an expiring ping carries, recorded when it is sent so they can
    // be erased with it. Only files its author uploaded are listed. In an
    // encrypted wave the server cannot read the ping, so the client names them.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ping_expiry_files (
        ping_id TEXT NOT NULL REFERENCES pings(id) ON DELETE CASCADE,
        path    TEXT NOT NULL,
        PRIMARY KEY (ping_id, path)
      );
    `);

    // v2.123.0 — account invitations more than one person can use. A crew
    // invited on one link found it used up by whoever signed up first. Every
    // existing invitation stays single-use (max_uses defaults to 1), and one
    // already redeemed counts as its one use.
    const inviteColsV2123 = this.db.prepare(`PRAGMA table_info(user_invitations)`).all();
    if (inviteColsV2123.length > 0 && !inviteColsV2123.some(c => c.name === 'max_uses')) {
      console.log('📝 Adding user_invitations.max_uses/use_count (v2.123.0)...');
      this.db.exec(`
        ALTER TABLE user_invitations ADD COLUMN max_uses INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE user_invitations ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
        UPDATE user_invitations SET use_count = 1 WHERE used_at IS NOT NULL;
      `);
      console.log('✅ user_invitations.max_uses/use_count added');
    }
    // Who signed up with each invitation, so a shared link shows its takers.
    const inviteUsesExisted = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='user_invitation_uses'`
    ).get();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_invitation_uses (
        invitation_id TEXT NOT NULL REFERENCES user_invitations(id) ON DELETE CASCADE,
        user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        used_at       TEXT NOT NULL,
        PRIMARY KEY (invitation_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_invitation_uses_user ON user_invitation_uses(user_id);
    `);
    if (!inviteUsesExisted && inviteColsV2123.length > 0) {
      this.db.exec(`
        INSERT OR IGNORE INTO user_invitation_uses (invitation_id, user_id, used_at)
        SELECT i.id, i.used_by, i.used_at FROM user_invitations i
        JOIN users u ON u.id = i.used_by
        WHERE i.used_at IS NOT NULL;
      `);
    }

    // v2.125.0 — a Community's logo, shown on the desktop rail and beside its
    // name. A URL from storage.upload(), or NULL for initials.
    const communityColsV2125 = this.db.prepare(`PRAGMA table_info(communities)`).all();
    if (communityColsV2125.length > 0 && !communityColsV2125.some(c => c.name === 'logo_url')) {
      console.log('📝 Adding communities.logo_url (v2.125.0)...');
      this.db.exec(`ALTER TABLE communities ADD COLUMN logo_url TEXT;`);
      console.log('✅ communities.logo_url added');
    }

    // v2.130.0 — wave invitations. Being put into a conversation now needs the
    // person's consent outside Communities: adding someone creates one of these,
    // and only accepting it makes them a participant.
    //
    // Only PENDING invitations are stored. A row is deleted the moment it is
    // accepted, declined, withdrawn or expires, so who-invited-whom exists only
    // while the question is open; an accepted one becomes an ordinary
    // participant, which the participation layer already keeps encrypted.
    const waveInvitationsTable = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='wave_invitations'`
    ).get();
    if (!waveInvitationsTable) {
      console.log('📝 Creating wave_invitations table (v2.130.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wave_invitations (
          id              TEXT PRIMARY KEY,
          wave_id         TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          invited_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          -- SET NULL: an inviter deleting their account should not take the
          -- question away from the person it was put to.
          invited_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at      TEXT NOT NULL,
          expires_at      TEXT NOT NULL,
          UNIQUE (wave_id, invited_user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_wave_invitations_invitee ON wave_invitations(invited_user_id);
        CREATE INDEX IF NOT EXISTS idx_wave_invitations_wave ON wave_invitations(wave_id);
      `);
      console.log('✅ wave_invitations table created');
    }

    // v2.132.0 — groups that make themselves. A wave started with two or more
    // other people creates a group with it. Its name is not stored: it is worked
    // out from the members whenever it is shown (auto_named = 1, name ''), so
    // the server does not keep "who is with whom" in plain text beside the
    // encrypted membership. Renaming stores a name and clears the flag.
    const crewColsV2132 = this.db.prepare(`PRAGMA table_info(crews)`).all();
    if (crewColsV2132.length > 0 && !crewColsV2132.some(c => c.name === 'auto_named')) {
      console.log('📝 Adding crews.auto_named (v2.132.0)...');
      this.db.exec(`ALTER TABLE crews ADD COLUMN auto_named INTEGER NOT NULL DEFAULT 0;`);
      console.log('✅ crews.auto_named added');
    }

    // v2.100.0 — when a cross-port identity was last confirmed by its home node.
    //
    // A remote person's standing here is borrowed, and until now it was borrowed
    // once and never checked again: their session simply expired after 24 hours
    // and they re-ran the whole approve-at-home redirect. Renewing instead means
    // asking the lender, periodically, whether they still vouch. This column is
    // when they last said yes.
    const userColsForCrossPort = this.db.prepare(`PRAGMA table_info(users)`).all();
    if (userColsForCrossPort.length && !userColsForCrossPort.some(c => c.name === 'cross_port_verified_at')) {
      console.log('📝 Adding users.cross_port_verified_at (v2.100.0)...');
      this.db.exec(`ALTER TABLE users ADD COLUMN cross_port_verified_at TEXT;`);
      console.log('✅ users.cross_port_verified_at added');
    }

    // v2.109.0 — live broadcasts: one performer, many viewers, over LiveKit.
    //
    // A broadcast belongs to a wave (its members may watch) and may carry a
    // PUBLIC link for an audience without accounts. The link is a random token,
    // kept as-is because it is public by design — it is shown on the published
    // event page. Turning it off, or ending the broadcast, deletes it, so a link
    // that has been passed around stops working rather than lingering. Each broadcast has
    // its own LiveKit room — never the wave's call room — so a call and a
    // broadcast in the same wave cannot mix.
    const broadcastsExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='broadcasts'`
    ).get();
    if (!broadcastsExist) {
      console.log('📝 Creating broadcasts (v2.109.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS broadcasts (
          id             TEXT PRIMARY KEY,
          wave_id        TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
          event_id       TEXT REFERENCES events(id) ON DELETE SET NULL,
          title          TEXT NOT NULL,
          created_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
          state          TEXT NOT NULL DEFAULT 'live' CHECK(state IN ('live','ended')),
          room_name      TEXT NOT NULL UNIQUE,
          public_token   TEXT UNIQUE,
          viewer_cap     INTEGER NOT NULL DEFAULT 100,
          started_at     TEXT NOT NULL,
          ended_at       TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_broadcasts_wave ON broadcasts(wave_id, state);
        CREATE INDEX IF NOT EXISTS idx_broadcasts_event ON broadcasts(event_id, state);
      `);
      console.log('✅ broadcasts created');
    }

    // v2.110.0 — recording a broadcast. LiveKit Egress writes the file straight
    // to object storage; these columns follow it from "recording" through
    // "processing" (the broadcast ended, the file is still being finalised) to
    // "ready", "failed" or "deleted". `recording_key` is the object's key in
    // the bucket — never a URL, since the bucket is private and every viewing
    // goes through Cortex's own access check.
    const broadcastCols = this.db.prepare('PRAGMA table_info(broadcasts)').all().map(c => c.name);
    if (!broadcastCols.includes('recording_status')) {
      console.log('📝 Adding broadcast recording columns (v2.110.0)...');
      this.db.exec(`
        ALTER TABLE broadcasts ADD COLUMN record INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE broadcasts ADD COLUMN egress_id TEXT;
        ALTER TABLE broadcasts ADD COLUMN recording_status TEXT NOT NULL DEFAULT 'none'
          CHECK(recording_status IN ('none','recording','processing','ready','failed','deleted'));
        ALTER TABLE broadcasts ADD COLUMN recording_key TEXT;
        ALTER TABLE broadcasts ADD COLUMN recording_duration_ms INTEGER;
        ALTER TABLE broadcasts ADD COLUMN recording_size INTEGER;
        ALTER TABLE broadcasts ADD COLUMN recording_ping_id TEXT;
        CREATE INDEX IF NOT EXISTS idx_broadcasts_recording ON broadcasts(recording_status);
      `);
      console.log('✅ broadcast recording columns added');
    }

    // A broadcast row can vanish without the routes seeing it — deleting a
    // wave cascades to its broadcasts — but its recording stays in the bucket.
    // The trigger queues the key so the server can delete the file too.
    if (!this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='recording_deletions'`).get()) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS recording_deletions (
          recording_key TEXT PRIMARY KEY,
          queued_at     TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS trg_broadcasts_recording_cleanup
        AFTER DELETE ON broadcasts
        WHEN OLD.recording_key IS NOT NULL
        BEGIN
          INSERT OR IGNORE INTO recording_deletions (recording_key, queued_at) VALUES (OLD.recording_key, datetime('now'));
        END;
      `);
      console.log('✅ recording_deletions queue created');
    }

    // v2.108.0 — CORTEX-COMM-021: handing over a Community.
    //
    // An offer, then an acceptance — never a silent transfer: ownership carries
    // obligations, and pushing it onto somebody unasked is a way to dump a
    // liability on them. Both users CASCADE: an offer from or to an account
    // that no longer exists means nothing.
    const transfersExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='community_ownership_transfers'`
    ).get();
    if (!transfersExist) {
      console.log('📝 Creating community_ownership_transfers (v2.108.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS community_ownership_transfers (
          id            TEXT PRIMARY KEY,
          community_id  TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
          from_user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          to_user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          state         TEXT NOT NULL DEFAULT 'pending'
                          CHECK(state IN ('pending','accepted','declined','cancelled','expired')),
          created_at    TEXT NOT NULL,
          expires_at    TEXT NOT NULL,
          resolved_at   TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_ownership_transfers_community
          ON community_ownership_transfers(community_id, state);
        CREATE INDEX IF NOT EXISTS idx_ownership_transfers_to
          ON community_ownership_transfers(to_user_id, state);
      `);
      console.log('✅ community_ownership_transfers created');
    }

    // v2.108.0 — CORTEX-COMM-002: a pending cross-port sign-in is bound to the
    // browser that started it. Only a hash of the browser's secret is stored;
    // the secret itself lives in an HttpOnly cookie on that browser.
    const crossPortRequestCols = this.db.prepare(`PRAGMA table_info(cross_port_requests)`).all();
    if (crossPortRequestCols.length && !crossPortRequestCols.some(c => c.name === 'browser_binding')) {
      console.log('📝 Adding cross_port_requests.browser_binding (v2.108.0)...');
      this.db.exec(`ALTER TABLE cross_port_requests ADD COLUMN browser_binding TEXT;`);
      console.log('✅ cross_port_requests.browser_binding added');
    }

    // v2.108.0 — CORTEX-COMM-021: step-up re-authentication for cross-port
    // users, who have no password here. A request records what it is FOR and,
    // for a step-up, whose session asked; the home node records on the code
    // that it re-checked the password, which is what makes it a step-up.
    const crossPortReqCols2 = this.db.prepare(`PRAGMA table_info(cross_port_requests)`).all();
    if (crossPortReqCols2.length && !crossPortReqCols2.some(c => c.name === 'purpose')) {
      console.log('📝 Adding cross_port_requests.purpose/user_id (v2.108.0)...');
      this.db.exec(`
        ALTER TABLE cross_port_requests ADD COLUMN purpose TEXT NOT NULL DEFAULT 'login';
        ALTER TABLE cross_port_requests ADD COLUMN user_id TEXT;
      `);
    }
    const crossPortCodeCols = this.db.prepare(`PRAGMA table_info(cross_port_codes)`).all();
    if (crossPortCodeCols.length && !crossPortCodeCols.some(c => c.name === 'reauthenticated_at')) {
      console.log('📝 Adding cross_port_codes.reauthenticated_at (v2.108.0)...');
      this.db.exec(`ALTER TABLE cross_port_codes ADD COLUMN reauthenticated_at TEXT;`);
    }

    // v2.104.0 — CORTEX-COMM-009: which conversation an uploaded file belongs to.
    //
    // Uploads were authenticated when created and then served by a plain static
    // mount that asked nothing of anybody. Nothing recorded which wave a file
    // belonged to, so there was no question the server COULD have asked. A
    // removed participant, someone from another Community, or anybody handed
    // the URL could fetch an attachment from a private conversation.
    //
    // `wave_id` is nullable on purpose. A row with no wave is a public object —
    // avatars, profile media, and every file uploaded before this table
    // existed. Those stay reachable: breaking images in existing conversations
    // to close a gap on files already distributed is a poor trade, and that was
    // a deliberate decision rather than an oversight.
    const attachmentsExist = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='attachments'`
    ).get();
    if (!attachmentsExist) {
      console.log('📝 Creating attachments table (v2.104.0)...');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS attachments (
          id          TEXT PRIMARY KEY,
          -- Relative to the uploads directory, e.g. 'messages/user-x-123.png'.
          -- Unique so a path resolves to exactly one authority decision.
          path        TEXT NOT NULL UNIQUE,
          wave_id     TEXT REFERENCES waves(id) ON DELETE CASCADE,
          uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at  TEXT NOT NULL,
          bound_at    TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_attachments_wave ON attachments(wave_id);
      `);
      console.log('✅ attachments created');
    }

    // v2.113.3 — a deleted wave's attachments must not become public.
    //
    // Deleting a wave cascades to its `attachments` rows, but the files stay in
    // storage — and /uploads serves a path with NO row as public, because that
    // is what a pre-v2.104.0 upload looks like. So deleting a private wave made
    // every file in it readable by anyone holding a link. The trigger leaves a
    // tombstone for each bound file whose row disappears, whichever path
    // deleted it (wave delete, thread clean-up, account deletion): /uploads
    // refuses tombstoned paths outright, and a sweep removes the files.
    // Tombstones are kept after the sweep because storage.delete cannot report
    // failure — the refusal must not depend on the file actually being gone.
    if (!this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='attachment_tombstones'`).get()) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS attachment_tombstones (
          path       TEXT PRIMARY KEY,
          queued_at  TEXT NOT NULL,
          removed_at TEXT
        );
        CREATE TRIGGER IF NOT EXISTS trg_attachments_tombstone
        AFTER DELETE ON attachments
        WHEN OLD.wave_id IS NOT NULL
        BEGIN
          INSERT OR IGNORE INTO attachment_tombstones (path, queued_at) VALUES (OLD.path, datetime('now'));
        END;
      `);
      console.log('✅ attachment_tombstones created');
    }

    // v2.116.2 — bind recorded voice and video messages to their waves.
    //
    // The video upload never wrote an attachments row, and /api/media checked
    // only that someone was signed in, so a private wave's video messages were
    // served to every account on the node. The ping says which wave a
    // recording belongs to (media_url is stored in the clear, even in encrypted
    // waves), so the binding can be recovered rather than left public.
    //
    // Only a file named for the ping's own author is bound. A ping can carry
    // any media_url, and binding somebody else's profile video into a private
    // wave would hide it from everyone outside that wave. Only local paths are
    // considered: a federated ping's URL points at another node's file.
    //
    // Runs every boot and is silent when there is nothing to do, which is the
    // expected state now that the upload binds.
    const hasMediaUrl = this.db.prepare(`PRAGMA table_info(pings)`).all().some(c => c.name === 'media_url');
    if (hasMediaUrl && this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='attachments'`).get()) {
      const localMedia = /^(?:\/api\/media\/|\/uploads\/media\/)([A-Za-z0-9_-]+-\d+\.(?:webm|m4a|ogg|mp3|wav|mp4|ogv))(?:\?.*)?$/;
      const recordings = this.db.prepare(`
        SELECT wave_id, author_id, media_url FROM pings
        WHERE media_url IS NOT NULL AND wave_id IS NOT NULL AND author_id IS NOT NULL
          AND wave_id IN (SELECT id FROM waves)
        ORDER BY created_at
      `).all();
      const findRow = this.db.prepare('SELECT id, wave_id, uploaded_by FROM attachments WHERE path = ?');
      const insertRow = this.db.prepare(`
        INSERT INTO attachments (id, path, wave_id, uploaded_by, created_at, bound_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      `);
      const bindRow = this.db.prepare(`UPDATE attachments SET wave_id = ?, bound_at = datetime('now') WHERE id = ?`);
      let bound = 0;
      this.db.transaction(() => {
        for (const r of recordings) {
          const file = localMedia.exec(r.media_url)?.[1];
          if (!file || !file.startsWith(`${r.author_id}-`)) continue;
          const key = `media/${file}`;
          const row = findRow.get(key);
          if (!row) {
            insertRow.run(uuidv4(), key, r.wave_id, r.author_id);
            bound++;
          } else if (!row.wave_id && (!row.uploaded_by || row.uploaded_by === r.author_id)) {
            bindRow.run(r.wave_id, row.id);
            bound++;
          }
        }
      })();
      if (bound) console.log(`🔒 Bound ${bound} recorded message file(s) to their waves (v2.116.2)`);
    }

    const waveColsForCommunity = this.db.prepare(`PRAGMA table_info(waves)`).all();
    if (waveColsForCommunity.length && !waveColsForCommunity.some(c => c.name === 'community_id')) {
      console.log('📝 Adding wave container columns (v2.94.0)...');
      this.db.exec(`
        ALTER TABLE waves ADD COLUMN community_id TEXT REFERENCES communities(id) ON DELETE SET NULL;
        ALTER TABLE waves ADD COLUMN channel_id   TEXT REFERENCES channels(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_waves_community ON waves(community_id);
        CREATE INDEX IF NOT EXISTS idx_waves_channel   ON waves(channel_id);
      `);
      console.log('✅ waves.community_id / waves.channel_id added');
    }

    // v2.134.0 — who can see a wave in a Community channel (wave-access phase 4).
    //
    // A wave in a channel is either open to the channel (public, v2.128.0) or
    // NARROWED: only the people and Community roles named in wave_audience, the
    // crew of a crew wave, and the Community's owners and admins, all of whom
    // must also be able to see the channel (db.channelWaveVisible). Participant
    // rows do not count: opening a wave writes one.
    //
    // review_state 'needs_review' marks a wave that, when this shipped, included
    // people who cannot see its channel. It keeps exactly the access it had
    // until the Community's owner or an admin moves it out or makes it a role.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wave_audience (
        wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        kind    TEXT NOT NULL CHECK(kind IN ('user','role')),
        ref_id  TEXT NOT NULL,
        PRIMARY KEY (wave_id, kind, ref_id)
      );
      CREATE INDEX IF NOT EXISTS idx_wave_audience_ref ON wave_audience(kind, ref_id);
    `);
    const waveColsV2134 = this.db.prepare(`PRAGMA table_info(waves)`).all();
    if (waveColsV2134.length && !waveColsV2134.some(c => c.name === 'review_state')) {
      console.log('📝 Adding waves.review_state (v2.134.0)...');
      this.db.exec(`ALTER TABLE waves ADD COLUMN review_state TEXT;`);
      // Sorting the existing channel waves needs the Community evaluator,
      // which needs the prepared statements: done once the database is ready.
      this._channelAudienceMigrationDue = true;
      console.log('✅ waves.review_state and wave_audience added');
    }
    // v2.136.1 — [SECURITY] who may read a Verse-Wide wave. 'everyone': a
    // broadcast, readable by every account here (and on every allied server).
    // 'people': only its participants. Until now a receiving server let every
    // account read every federated copy, including a private conversation
    // someone on another server had invited ONE person here into.
    if (waveColsV2134.length && !waveColsV2134.some(c => c.name === 'federation_audience')) {
      this.db.exec(`ALTER TABLE waves ADD COLUMN federation_audience TEXT;`);
      console.log('✅ waves.federation_audience added (v2.136.1)');
    }

    // v2.137.0 — people on other servers are asked (wave-access phase 6).
    // remote_wave_invitations: on the wave's server, who on another server has
    // been asked and not answered. Answering needs one of these, so a paired
    // server cannot join its people to a wave by claiming they accepted.
    // federated_wave_invitations: on the invitee's server, the question itself.
    // No copy of the wave is made, and nothing of it is sent, until they accept.
    // remote_blocks: blocking someone on another server. `blocks` points at
    // users(id), so a block of a remote account failed its foreign key and
    // was never saved.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS remote_wave_invitations (
        id          TEXT PRIMARY KEY,
        wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        node_name   TEXT NOT NULL,
        handle      TEXT NOT NULL,
        invited_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at  TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        UNIQUE (wave_id, node_name, handle)
      );
      CREATE INDEX IF NOT EXISTS idx_remote_wave_invitations_wave ON remote_wave_invitations(wave_id);
      CREATE TABLE IF NOT EXISTS federated_wave_invitations (
        id              TEXT PRIMARY KEY,
        invited_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        origin_node     TEXT NOT NULL,
        origin_wave_id  TEXT NOT NULL,
        wave_title      TEXT NOT NULL,
        -- Who asked: { id, handle, displayName, avatar, avatarUrl } on origin_node.
        inviter         TEXT NOT NULL,
        member_count    INTEGER NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL,
        expires_at      TEXT NOT NULL,
        UNIQUE (invited_user_id, origin_node, origin_wave_id)
      );
      CREATE INDEX IF NOT EXISTS idx_federated_wave_invitations_user ON federated_wave_invitations(invited_user_id);
      CREATE TABLE IF NOT EXISTS remote_blocks (
        id             TEXT PRIMARY KEY,
        user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        remote_user_id TEXT,
        node_name      TEXT NOT NULL,
        handle         TEXT NOT NULL,
        blocked_at     TEXT NOT NULL,
        UNIQUE (user_id, node_name, handle)
      );
      CREATE INDEX IF NOT EXISTS idx_remote_blocks_user ON remote_blocks(user_id);
      CREATE INDEX IF NOT EXISTS idx_remote_blocks_remote ON remote_blocks(remote_user_id);
    `);
    // v2.138.0 — who is in a wave on other servers, kept by the wave's own
    // server: recorded when their server accepts an invitation (or, for
    // travellers who joined before v2.137.0, when they post), so the owner
    // can see and remove them, and their leaving is noticed.
    // remote_mutes: muting someone on another server, for the same reason as
    // remote_blocks (`mutes` points at users(id), so it was never saved).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wave_remote_members (
        wave_id        TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        node_name      TEXT NOT NULL,
        handle         TEXT NOT NULL,
        remote_user_id TEXT,
        display_name   TEXT,
        avatar         TEXT,
        joined_at      TEXT NOT NULL,
        PRIMARY KEY (wave_id, node_name, handle)
      );
      CREATE TABLE IF NOT EXISTS remote_mutes (
        id             TEXT PRIMARY KEY,
        user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        remote_user_id TEXT,
        node_name      TEXT NOT NULL,
        handle         TEXT NOT NULL,
        muted_at       TEXT NOT NULL,
        UNIQUE (user_id, node_name, handle)
      );
      CREATE INDEX IF NOT EXISTS idx_remote_mutes_user ON remote_mutes(user_id);
    `);
    {
      const stray = this.db.prepare(`
        SELECT m.id, m.user_id, m.muted_user_id, m.muted_at, ru.node_name, ru.handle
        FROM mutes m JOIN remote_users ru ON ru.id = m.muted_user_id
        WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = m.muted_user_id)
      `).all();
      for (const r of stray) {
        this.db.prepare(`INSERT OR IGNORE INTO remote_mutes (id, user_id, remote_user_id, node_name, handle, muted_at)
                         VALUES (?, ?, ?, ?, ?, ?)`).run(`rmut-${uuidv4()}`, r.user_id, r.muted_user_id, r.node_name, r.handle, r.muted_at);
        this.db.prepare('DELETE FROM mutes WHERE id = ?').run(r.id);
      }
      if (stray.length) console.log(`✅ Moved ${stray.length} mute(s) of remote accounts to remote_mutes (v2.138.0)`);
    }
    // Any block of a remote account that did reach `blocks` (before foreign
    // keys were enforced) moves across, before the orphan repair below drops it.
    {
      const stray = this.db.prepare(`
        SELECT b.id, b.user_id, b.blocked_user_id, b.blocked_at, ru.node_name, ru.handle
        FROM blocks b JOIN remote_users ru ON ru.id = b.blocked_user_id
        WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = b.blocked_user_id)
      `).all();
      if (stray.length) {
        const move = this.db.transaction(() => {
          for (const r of stray) {
            this.db.prepare(`INSERT OR IGNORE INTO remote_blocks (id, user_id, remote_user_id, node_name, handle, blocked_at)
                             VALUES (?, ?, ?, ?, ?, ?)`).run(`rblk-${uuidv4()}`, r.user_id, r.blocked_user_id, r.node_name, r.handle, r.blocked_at);
            this.db.prepare('DELETE FROM blocks WHERE id = ?').run(r.id);
          }
        });
        move();
        console.log(`✅ Moved ${stray.length} block(s) of remote accounts to remote_blocks (v2.137.0)`);
      }
    }

    // v2.143.0 — the public keys a person's devices have seen for other
    // people, so a changed key can be flagged. Encrypted on the device under
    // that person's own key: the server can neither read the record nor forge
    // an entry in it. `version` makes concurrent saves from two devices merge
    // instead of overwriting each other.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_key_records (
        user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        encrypted_data TEXT NOT NULL,
        nonce          TEXT NOT NULL,
        version        INTEGER NOT NULL DEFAULT 1,
        updated_at     TEXT NOT NULL
      );
    `);
    // v2.143.0 — set when someone who held a wave's current key can no longer
    // be seen to (their account was deleted, which cascades their key rows
    // away). Other departures are worked out from the key rows themselves.
    {
      const cols = this.db.prepare('PRAGMA table_info(wave_key_metadata)').all().map(c => c.name);
      if (cols.length && !cols.includes('rekey_needed_at')) {
        this.db.exec('ALTER TABLE wave_key_metadata ADD COLUMN rekey_needed_at TEXT');
      }
    }

    // v2.145.0 — direct calls: one person rings another (docs/direct-calls/).
    // The server is the only judge of a call's state, and so of who may join
    // its room. Kept as call history for the two people; pruned after 90 days.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS direct_calls (
        id          TEXT PRIMARY KEY,
        caller_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        callee_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind        TEXT NOT NULL CHECK (kind IN ('audio', 'video')),
        state       TEXT NOT NULL CHECK (state IN ('ringing', 'answered', 'declined', 'missed', 'cancelled', 'busy', 'ended')),
        created_at  TEXT NOT NULL,
        answered_at TEXT,
        ended_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_direct_calls_caller ON direct_calls(caller_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_direct_calls_callee ON direct_calls(callee_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_direct_calls_live ON direct_calls(state) WHERE state IN ('ringing', 'answered');
    `);

    // v2.146.0 — which builds of the app are in use, so an admin can see who is
    // still on an old APK. One row per install (a random id the app keeps), with
    // no account in it: the question is "which versions", never "who". Pruned
    // after 90 days without a report.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS client_versions (
        install_id  TEXT PRIMARY KEY,
        platform    TEXT NOT NULL,
        web_version TEXT,
        app_version TEXT,
        first_seen  TEXT NOT NULL,
        last_seen   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_client_versions_seen ON client_versions(last_seen);
    `);

    // v2.146.1 — nothing is retired until its replacement is known to have
    // arrived. A refresh token swapped for a new one stayed retired even when the
    // answer never reached the client, and the client's retry then read as theft
    // and signed the person out everywhere.
    //   refresh_tokens.confirmed_at    the holder has shown it has this token
    //   refresh_tokens.pending_secret  the token, sealed, kept only until then, so a
    //                                  lost answer can be sent again unchanged
    //   user_sessions.family_id        the login an access session belongs to, so a
    //                                  real reuse ends that login, not every device
    //   credential_handovers           a regenerated secret waiting to be confirmed;
    //                                  the current one stays valid until it is
    //   guest_cancel_tokens            every cancel link a guest was emailed
    const rtCols = this.db.prepare('PRAGMA table_info(refresh_tokens)').all().map(c => c.name);
    if (rtCols.length && !rtCols.includes('confirmed_at')) {
      console.log('📝 Adding refresh-token handshake columns (v2.146.1)...');
      this.db.exec(`
        ALTER TABLE refresh_tokens ADD COLUMN confirmed_at TEXT;
        ALTER TABLE refresh_tokens ADD COLUMN pending_secret TEXT;
      `);
      // A token already redeemed was plainly received.
      this.db.exec('UPDATE refresh_tokens SET confirmed_at = used_at WHERE used_at IS NOT NULL');
    }
    if (rtCols.length) {
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_refresh_parent ON refresh_tokens(parent_id)');
    }
    const sessCols = this.db.prepare('PRAGMA table_info(user_sessions)').all().map(c => c.name);
    if (sessCols.length && !sessCols.includes('family_id')) {
      this.db.exec('ALTER TABLE user_sessions ADD COLUMN family_id TEXT');
    }
    if (sessCols.length) {
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_family ON user_sessions(family_id)');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS credential_handovers (
        kind       TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        payload    TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (kind, subject_id)
      );
      CREATE TABLE IF NOT EXISTS guest_cancel_tokens (
        token_hash    TEXT PRIMARY KEY,
        guest_rsvp_id TEXT NOT NULL REFERENCES event_rsvp_guest(id) ON DELETE CASCADE,
        created_at    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_guest_cancel_tokens_guest ON guest_cancel_tokens(guest_rsvp_id);
    `);

    // v2.147.0 — a server's federation key is replaced by handshake. Replacing
    // it used to take effect at once, and every allied server refused us until
    // its admin paired again by hand.
    //   server_identity.next_*            our next key, held beside the current one
    //                                     until every active ally has confirmed it
    //   federation_key_handovers          per ally: told of the next key (announce)
    //                                     or of a cancelled one (withdraw), and
    //                                     whether it answered
    //   federation_nodes.next_public_key  an ally's announced key, accepted from the
    //                                     first request it signs
    //   federation_nodes.previous_*       an ally's old key, accepted for a short
    //                                     while after the switch, for requests in flight
    const idCols = this.db.prepare('PRAGMA table_info(server_identity)').all().map(c => c.name);
    if (idCols.length && !idCols.includes('next_public_key')) {
      console.log('📝 Adding federation key handshake columns (v2.147.0)...');
      this.db.exec(`
        ALTER TABLE server_identity ADD COLUMN next_public_key TEXT;
        ALTER TABLE server_identity ADD COLUMN next_private_key TEXT;
        ALTER TABLE server_identity ADD COLUMN rotation_started_at TEXT;
      `);
    }
    const fnCols = this.db.prepare('PRAGMA table_info(federation_nodes)').all().map(c => c.name);
    if (fnCols.length && !fnCols.includes('next_public_key')) {
      this.db.exec(`
        ALTER TABLE federation_nodes ADD COLUMN next_public_key TEXT;
        ALTER TABLE federation_nodes ADD COLUMN next_key_received_at TEXT;
        ALTER TABLE federation_nodes ADD COLUMN previous_public_key TEXT;
        ALTER TABLE federation_nodes ADD COLUMN previous_key_until TEXT;
      `);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS federation_key_handovers (
        node_id         TEXT PRIMARY KEY REFERENCES federation_nodes(id) ON DELETE CASCADE,
        key_id          TEXT NOT NULL,
        action          TEXT NOT NULL DEFAULT 'announce',
        created_at      TEXT NOT NULL,
        last_attempt_at TEXT,
        attempts        INTEGER NOT NULL DEFAULT 0,
        last_error      TEXT,
        confirmed_at    TEXT
      );
    `);

    // v2.149.0 — encryption format of a ping and of a wrapped wave key
    // (docs/federated-e2ee/, phase 1). 1 is everything written so far; 2 binds
    // a ping to its wave and author and a wrapped key to its wave, version and
    // recipient. Devices learn to read 2 a release before any device writes it.
    for (const table of ['pings', 'wave_encryption_keys']) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (cols.length && !cols.includes('format')) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN format INTEGER NOT NULL DEFAULT 1`);
      }
    }

    // v2.150.0 — identity keys (docs/federated-e2ee/02-identity-keys.md). A
    // person's identity key is their fingerprint. It is wrapped only by their
    // recovery key, never the login password, so a stolen password can't take
    // it. It signs a statement naming their encryption and signing keys, and
    // every statement is kept so pings signed under an earlier one still check.
    // A reset of encryption keys keeps both tables: the identity outlives keys.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_identity_keys (
        user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        identity_key     TEXT NOT NULL,
        wrapped_identity TEXT NOT NULL,
        identity_salt    TEXT NOT NULL,
        created_at       TEXT NOT NULL,
        updated_at       TEXT
      );
      CREATE TABLE IF NOT EXISTS user_key_statements (
        user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        seq            INTEGER NOT NULL,
        identity_key   TEXT NOT NULL,
        encryption_key TEXT NOT NULL,
        signing_key    TEXT NOT NULL,
        issued_at      TEXT NOT NULL,
        signature      TEXT NOT NULL,
        created_at     TEXT NOT NULL,
        PRIMARY KEY (user_id, seq)
      );
    `);
    {
      const cols = this.db.prepare('PRAGMA table_info(user_encryption_keys)').all().map(c => c.name);
      if (cols.length && !cols.includes('signing_key')) {
        this.db.exec('ALTER TABLE user_encryption_keys ADD COLUMN signing_key TEXT');
        this.db.exec('ALTER TABLE user_encryption_keys ADD COLUMN encrypted_signing_key TEXT');
      }
      // 2026-12 (recovery enrollment): keys registered at sign-up whose
      // recovery key and fingerprint are still owed. Kept here, not only on
      // the device, so a reload or an outage while reading the identity can't
      // let the app open without them. Set only by apps that make the
      // recovery key after the keys; accounts from before stay 0 and keep
      // their optional prompt. Cleared with the identity's first write.
      if (cols.length && !cols.includes('enrollment_pending')) {
        this.db.exec('ALTER TABLE user_encryption_keys ADD COLUMN enrollment_pending INTEGER NOT NULL DEFAULT 0');
      }
    }

    // 2026-12 (CORTEX-FED-001): what the inbox did with each message, keyed by
    // the server that signed it and its envelope id. Before, one row per id
    // alone was written on arrival and taken as "done" by any retry, so a
    // message whose handling failed was acknowledged as a duplicate and lost;
    // and one ally could suppress another's message by guessing its id.
    // 'received' = tried and not applied (last_error says why), 'processed' =
    // applied and committed, 'rejected' = refused for good (last_error).
    // federation_inbox_log is kept, read only, for messages from before.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS federation_inbox_receipts (
        source_node  TEXT NOT NULL,
        envelope_id  TEXT NOT NULL,
        message_type TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'received',
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_error   TEXT,
        received_at  TEXT NOT NULL,
        processed_at TEXT,
        PRIMARY KEY (source_node, envelope_id)
      );
      CREATE INDEX IF NOT EXISTS idx_federation_inbox_receipts_status ON federation_inbox_receipts(status, received_at);
    `);

    // 2026-12 (CORTEX-FED-002): the outgoing queue is the outbox. Every
    // message to an ally is written here before it is sent, and a sender
    // claims a row (status 'sending', claimed_until) before sending it, so two
    // runs never send it at once and one that died mid-send is picked up again
    // once its claim runs out. Outcomes: 'delivered'; 'rejected' (the ally
    // refused it for good: not retried); 'expired' (undelivered after the
    // retry window); 'cancelled' (the ally was blocked or removed, or is no
    // longer in the wave the message is about). 'failed' is the old terminal
    // state, kept for rows from before.
    {
      const qcols = this.db.prepare('PRAGMA table_info(federation_queue)').all().map(c => c.name);
      if (qcols.length && !qcols.includes('claimed_until')) {
        this.db.exec('ALTER TABLE federation_queue ADD COLUMN claimed_until TEXT');
      }
      if (qcols.length && !qcols.includes('finished_at')) {
        this.db.exec('ALTER TABLE federation_queue ADD COLUMN finished_at TEXT');
      }
    }

    // 2026-12 (Batch 3B): state consistency between servers.
    // - federated_ping_tombstones: a delete that arrived before its ping, by
    //   the server that sent it. The ping, whenever and however it comes, is
    //   stored deleted, but only if that server could have deleted it: the
    //   wave's own server (on a copy), or the author's (review 3B: keyed by
    //   wave and ping alone, one server's early delete suppressed another
    //   server's ping). Kept 30 days, longer than any sender retries (7 days).
    // - remote_pings.version: the version of the text held, so an older edit
    //   (or an older copy of the ping) arriving late doesn't replace a newer
    //   one. NULL for rows from before, and from servers that don't say.
    // - wave_remote_member_removals: on a wave's server, people elsewhere who
    //   were removed or left, by handle and, when known, by their id there
    //   (so a post under another handle is still theirs). A post in their
    //   name doesn't put them back; only accepting a new invitation does.
    // - wave_remote_members.membership_id and membership_number: which
    //   acceptance a membership came from. The copy's server makes both
    //   (federated_wave_invitations keeps them, so asking again sends the
    //   same ones). The id names the acceptance, so the same one sent again
    //   after a lost answer is answered as before. The number orders it
    //   (review 3B round 11): numbers for one person in one wave only go up,
    //   so a leave or a removal says "every membership up to this number"
    //   and nothing has to keep a list of ids. A leave from an earlier
    //   membership, arriving after they were invited again and accepted,
    //   changes nothing (review 3B), and wave_remote_membership_ended keeps
    //   the highest number a leave ended, per person, so an acceptance
    //   arriving after the leave it preceded doesn't list them again.
    // - federated_membership_state: on the invitee's server, one row per
    //   person and wave elsewhere (by the wave's server and its id for the
    //   wave, since the copy may not exist yet; review 3B round 11). The last
    //   number made (a number is at least the time in milliseconds, so it
    //   keeps going up after a restored database), the highest the wave's
    //   server accepted, and the highest the wave's server removed. A removal
    //   or an answer arriving late is told apart by comparing numbers. Never
    //   pruned: one row per person and wave. Round 13: floor_pending, a
    //   number the wave's server lists above their leave, until it is
    //   settled (left again above it, or a newer membership accepted).
    // - remote_invitation_order and remote_wave_invitations.seq: on a wave's
    //   server, each invitation's number, from one counter per wave that
    //   outlives the invitations (review round 6). Sent with the invitation
    //   and its withdrawal, so the invitee's server can tell an older one
    //   delivered late from the one that replaced it.
    // - federated_invitation_marks: on the invitee's server, the newest
    //   invitation number seen per person and wave elsewhere, and whether
    //   it was answered or withdrawn. A late older invitation, or one whose
    //   withdrawal came first, is not put to them (review round 6).
    // - wave_servers_order: the number of the last list of a wave's servers,
    //   sent (on its server) or applied (on a copy), so a late older list
    //   doesn't replace a newer one.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS federated_ping_tombstones (
        wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        ping_id     TEXT NOT NULL,
        sender_node TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (wave_id, ping_id, sender_node)
      );
      CREATE INDEX IF NOT EXISTS idx_federated_ping_tombstones_created ON federated_ping_tombstones(created_at);
      CREATE TABLE IF NOT EXISTS wave_remote_member_removals (
        wave_id    TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        node_name  TEXT NOT NULL,
        handle     TEXT NOT NULL,
        remote_user_id TEXT,
        removed_at TEXT NOT NULL,
        PRIMARY KEY (wave_id, node_name, handle)
      );
      DROP TABLE IF EXISTS federated_wave_memberships;
      -- Review 3B round 11: lists of ids, replaced by membership numbers
      -- (never in a release).
      DROP TABLE IF EXISTS federated_membership_ids;
      DROP TABLE IF EXISTS federated_membership_removals;
      DROP TABLE IF EXISTS federated_membership_left;
      DROP TABLE IF EXISTS wave_remote_membership_ends;
      CREATE TABLE IF NOT EXISTS federated_membership_state (
        origin_node      TEXT NOT NULL,
        origin_wave_id   TEXT NOT NULL,
        user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_number      INTEGER NOT NULL DEFAULT 0,
        accepted_number  INTEGER NOT NULL DEFAULT 0,
        removed_through  INTEGER NOT NULL DEFAULT 0,
        floor_pending    INTEGER NOT NULL DEFAULT 0,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (origin_node, origin_wave_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS wave_remote_membership_ended (
        wave_id       TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        node_name     TEXT NOT NULL,
        handle        TEXT NOT NULL,
        ended_through INTEGER NOT NULL,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (wave_id, node_name, handle)
      );
      CREATE TABLE IF NOT EXISTS remote_invitation_order (
        wave_id TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
        seq     INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS federated_invitation_marks (
        origin_node    TEXT NOT NULL,
        origin_wave_id TEXT NOT NULL,
        user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        seq            INTEGER NOT NULL,
        invitation_id  TEXT NOT NULL,
        closed         INTEGER NOT NULL DEFAULT 0,
        updated_at     TEXT NOT NULL,
        PRIMARY KEY (origin_node, origin_wave_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_federated_invitation_marks_at ON federated_invitation_marks(updated_at);
      CREATE TABLE IF NOT EXISTS wave_servers_order (
        wave_id TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
        seq     INTEGER NOT NULL
      );
    `);
    {
      const rcols = this.db.prepare('PRAGMA table_info(remote_pings)').all().map(c => c.name);
      if (rcols.length && !rcols.includes('version')) {
        this.db.exec('ALTER TABLE remote_pings ADD COLUMN version INTEGER');
      }
      const mcols = this.db.prepare('PRAGMA table_info(wave_remote_members)').all().map(c => c.name);
      if (mcols.length && !mcols.includes('membership_id')) {
        this.db.exec('ALTER TABLE wave_remote_members ADD COLUMN membership_id TEXT');
      }
      if (mcols.length && !mcols.includes('membership_number')) {
        this.db.exec('ALTER TABLE wave_remote_members ADD COLUMN membership_number INTEGER');
      }
      // Review 3B round 13 (candidates only; never released without it).
      const scols = this.db.prepare('PRAGMA table_info(federated_membership_state)').all().map(c => c.name);
      if (scols.length && !scols.includes('floor_pending')) {
        this.db.exec('ALTER TABLE federated_membership_state ADD COLUMN floor_pending INTEGER NOT NULL DEFAULT 0');
      }
      const icols = this.db.prepare('PRAGMA table_info(federated_wave_invitations)').all().map(c => c.name);
      if (icols.length && !icols.includes('membership_id')) {
        this.db.exec('ALTER TABLE federated_wave_invitations ADD COLUMN membership_id TEXT');
      }
      if (icols.length && !icols.includes('membership_number')) {
        this.db.exec('ALTER TABLE federated_wave_invitations ADD COLUMN membership_number INTEGER');
      }
      // Review 3B round 5: the wave's server's id for the invitation, so an
      // answer or a withdrawal is about that one invitation, not a later one.
      if (icols.length && !icols.includes('origin_invitation_id')) {
        this.db.exec('ALTER TABLE federated_wave_invitations ADD COLUMN origin_invitation_id TEXT');
      }
      // Review 3B round 6: each invitation's number, in order per wave.
      const rcols2 = this.db.prepare('PRAGMA table_info(remote_wave_invitations)').all().map(c => c.name);
      if (rcols2.length && !rcols2.includes('seq')) {
        this.db.exec('ALTER TABLE remote_wave_invitations ADD COLUMN seq INTEGER');
      }
      // Review 3B: tables from an earlier 3B build (never released) take the
      // same shape as a fresh install.
      const xcols = this.db.prepare('PRAGMA table_info(wave_remote_member_removals)').all().map(c => c.name);
      if (xcols.length && !xcols.includes('remote_user_id')) {
        this.db.exec('ALTER TABLE wave_remote_member_removals ADD COLUMN remote_user_id TEXT');
      }
      const tpk = this.db.prepare('PRAGMA table_info(federated_ping_tombstones)').all().filter(c => c.pk > 0).map(c => c.name);
      if (tpk.length && !tpk.includes('sender_node')) {
        this.db.transaction(() => {
          this.db.exec(`
            CREATE TABLE federated_ping_tombstones_new (
              wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
              ping_id     TEXT NOT NULL,
              sender_node TEXT NOT NULL,
              created_at  TEXT NOT NULL,
              PRIMARY KEY (wave_id, ping_id, sender_node)
            );
            INSERT INTO federated_ping_tombstones_new (wave_id, ping_id, sender_node, created_at)
              SELECT wave_id, ping_id, sender_node, created_at FROM federated_ping_tombstones;
            DROP TABLE federated_ping_tombstones;
            ALTER TABLE federated_ping_tombstones_new RENAME TO federated_ping_tombstones;
            CREATE INDEX IF NOT EXISTS idx_federated_ping_tombstones_created ON federated_ping_tombstones(created_at);
          `);
        })();
      }
    }

    // v2.151.0 — the server name in this server's people's addresses in
    // signed (format-2) pings, fixed when the first one is sent, so a later
    // rename can't make them unreadable.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS e2ee_seal_name (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        node_name TEXT NOT NULL,
        pinned_at TEXT NOT NULL
      );
    `);

    // v2.152.0 — encryption across servers, phase 2 (docs/federated-e2ee/):
    // pings from other servers keep their encryption fields, and the keys of
    // people on allied servers are cached, keyed by their home id there.
    {
      const cols = this.db.prepare('PRAGMA table_info(remote_pings)').all().map(c => c.name);
      if (cols.length && !cols.includes('encrypted')) {
        this.db.exec(`
          ALTER TABLE remote_pings ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE remote_pings ADD COLUMN nonce TEXT;
          ALTER TABLE remote_pings ADD COLUMN key_version INTEGER;
          ALTER TABLE remote_pings ADD COLUMN format INTEGER NOT NULL DEFAULT 1;
        `);
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS remote_user_keys (
        node_name      TEXT NOT NULL,
        user_id        TEXT NOT NULL,
        handle         TEXT,
        public_key     TEXT,
        identity_key   TEXT,
        statements     TEXT NOT NULL DEFAULT '[]',
        seal_node_name TEXT,
        fetched_at     TEXT NOT NULL,
        changed_at     TEXT,
        PRIMARY KEY (node_name, user_id)
      );
    `);

    // v2.153.0 — encryption across servers, phase 3. Who wrapped each wave
    // key, so a device can check the wrapper's key against their fingerprint
    // (null on rows from before: a local sender, unknown); and key requests
    // from people on other servers, kept on the wave's own server.
    {
      const cols = this.db.prepare('PRAGMA table_info(wave_encryption_keys)').all().map(c => c.name);
      if (cols.length && !cols.includes('sender_user_id')) {
        this.db.exec(`
          ALTER TABLE wave_encryption_keys ADD COLUMN sender_user_id TEXT;
          ALTER TABLE wave_encryption_keys ADD COLUMN sender_node TEXT;
        `);
      }
    }

    // v2.185.12 (docs/federated-e2ee/03-unreadable-keys.md): a copy of a wave
    // key that its holder's device can't open. `reported_at`: the device said
    // so. New copies wait beside it in wave_key_offers until that device has
    // opened one: 'offered'; looked at, and set aside to try again because it
    // opened nothing in the wave ('tried') or its sender couldn't be checked
    // ('unchecked'); or 'refused'. The copy it replaced is 'kept'.
    // remote_wave_key_requests.given: who has given already, in vain.
    {
      const cols = this.db.prepare('PRAGMA table_info(wave_encryption_keys)').all().map(c => c.name);
      if (cols.length && !cols.includes('reported_at')) {
        this.db.exec('ALTER TABLE wave_encryption_keys ADD COLUMN reported_at TEXT');
      }
      const asked = this.db.prepare('PRAGMA table_info(remote_wave_key_requests)').all().map(c => c.name);
      if (asked.length && !asked.includes('given')) {
        this.db.exec('ALTER TABLE remote_wave_key_requests ADD COLUMN given TEXT');
      }
    }

    // v2.185.13 [SECURITY]. remote_users.told_by: the server that said this of
    // them (NEON-029, cacheRemoteUser); NULL in rows from before, when nobody
    // kept it. cross_port_requests.home_node: the server a sign-in was started
    // for, the only one that may finish it (NEON-031).
    {
      const known = this.db.prepare('PRAGMA table_info(remote_users)').all().map(c => c.name);
      if (known.length && !known.includes('told_by')) this.db.exec('ALTER TABLE remote_users ADD COLUMN told_by TEXT');
      // Review round 1, F-01: an id is its server's own. It was the whole key,
      // so whoever used an id first kept another server's person out, or a
      // server could push out someone else's. Nothing refers to this table.
      if (this.db.prepare('PRAGMA table_info(remote_users)').all().filter(c => c.pk).length === 1) {
        this.db.transaction(() => this.db.exec(`
          CREATE TABLE remote_users_new (
            id TEXT NOT NULL,
            node_name TEXT NOT NULL,
            handle TEXT NOT NULL,
            display_name TEXT,
            avatar TEXT,
            avatar_url TEXT,
            bio TEXT,
            cached_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            told_by TEXT,
            PRIMARY KEY (node_name, id),
            UNIQUE (node_name, handle)
          );
          INSERT INTO remote_users_new (id, node_name, handle, display_name, avatar, avatar_url, bio, cached_at, updated_at, told_by)
            SELECT id, node_name, handle, display_name, avatar, avatar_url, bio, cached_at, updated_at, told_by
            FROM remote_users WHERE id IS NOT NULL ORDER BY rowid;
          DROP TABLE remote_users;
          ALTER TABLE remote_users_new RENAME TO remote_users;
          CREATE INDEX idx_remote_users_node ON remote_users(node_name);
          CREATE INDEX idx_remote_users_handle ON remote_users(node_name, handle);
          CREATE INDEX idx_remote_users_id ON remote_users(id);
        `))();
      }
      const asked = this.db.prepare('PRAGMA table_info(cross_port_requests)').all().map(c => c.name);
      if (asked.length && !asked.includes('home_node')) this.db.exec('ALTER TABLE cross_port_requests ADD COLUMN home_node TEXT');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wave_key_offers (
        id                 TEXT PRIMARY KEY,
        wave_id            TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key_version        INTEGER NOT NULL,
        encrypted_wave_key TEXT NOT NULL,
        sender_public_key  TEXT NOT NULL,
        format             INTEGER NOT NULL DEFAULT 2,
        sender_user_id     TEXT,
        sender_node        TEXT,
        state              TEXT NOT NULL DEFAULT 'offered',
        created_at         TEXT NOT NULL,
        changed_at         TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wave_key_offers_holder ON wave_key_offers(user_id, wave_id, key_version);
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS remote_wave_key_requests (
        id         TEXT PRIMARY KEY,
        wave_id    TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        node_name  TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        handle     TEXT,
        versions   TEXT NOT NULL DEFAULT '[]',
        status     TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        granted_at TEXT,
        granted_by TEXT,
        UNIQUE (wave_id, node_name, user_id)
      );
    `);
    // v2.154.0: a request passed on by the wave's own server (on a copy), so
    // members here can answer it; and which servers a copy's wave is on.
    {
      const cols = this.db.prepare('PRAGMA table_info(remote_wave_key_requests)').all().map(c => c.name);
      if (cols.length && !cols.includes('origin_request_id')) {
        this.db.exec('ALTER TABLE remote_wave_key_requests ADD COLUMN origin_request_id TEXT');
      }
    }
    // 2026-12 (Batch 3C): the encryption lifecycle.
    // - remote_wave_key_requests.origin_round: on a copy, which opening of a
    //   relayed request it holds (the wave's server re-opens one request per
    //   person, under the same id). A late relay or "settled" of an earlier
    //   opening then changes nothing. NULL for rows from before, and from
    //   servers that don't say.
    // - wave_key_versions: when each key version was made here, so a ping
    //   from another server sealed with an older version can be told apart:
    //   made before the renewal (taken) or after it (refused). Versions from
    //   before have no row; their key rows' times stand in.
    {
      const cols = this.db.prepare('PRAGMA table_info(remote_wave_key_requests)').all().map(c => c.name);
      if (cols.length && !cols.includes('origin_round')) {
        this.db.exec('ALTER TABLE remote_wave_key_requests ADD COLUMN origin_round INTEGER');
      }
      // - round: on the wave's server, which opening of a request this is,
      //   counted up on every (re)opening, so two openings in one millisecond
      //   are still told apart (review 3C).
      if (cols.length && !cols.includes('round')) {
        this.db.exec('ALTER TABLE remote_wave_key_requests ADD COLUMN round INTEGER NOT NULL DEFAULT 1');
      }
      const localCols = this.db.prepare('PRAGMA table_info(wave_key_requests)').all().map(c => c.name);
      if (localCols.length && !localCols.includes('round')) {
        this.db.exec('ALTER TABLE wave_key_requests ADD COLUMN round INTEGER NOT NULL DEFAULT 1');
      }
    }
    // - relayed_key_request_settlements: on a copy, the latest opening of a
    //   relayed request that the wave's server said was settled, kept even
    //   when no relay of it has arrived yet, so a relay arriving after its
    //   settlement opens nothing (review 3C).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS relayed_key_request_settlements (
        wave_id           TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        origin_request_id TEXT NOT NULL,
        settled_round     INTEGER NOT NULL,
        PRIMARY KEY (wave_id, origin_request_id)
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wave_key_versions (
        wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        key_version INTEGER NOT NULL,
        made_at     TEXT NOT NULL,
        PRIMARY KEY (wave_id, key_version)
      );
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS federated_wave_servers (
        wave_id   TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        node_name TEXT NOT NULL,
        PRIMARY KEY (wave_id, node_name)
      );
    `);
    // v2.156.0: watch parties for Plex too. The table named a Jellyfin
    // connection (NOT NULL, with a foreign key), so it is rebuilt with the
    // provider and a connection and item of either kind. Same SQL as a fresh
    // install, so both end up identical.
    {
      const cols = this.db.prepare('PRAGMA table_info(watch_parties)').all().map(c => c.name);
      if (cols.includes('jellyfin_connection_id')) {
        console.log('📝 Rebuilding watch_parties for Plex parties (v2.156.0)...');
        this.db.transaction(() => {
          this.db.exec('ALTER TABLE watch_parties RENAME TO watch_parties_v1');
          for (const idx of ['idx_watch_parties_wave', 'idx_watch_parties_status', 'idx_watch_parties_host']) this.db.exec(`DROP INDEX IF EXISTS ${idx}`);
          this.db.exec(WATCH_PARTIES_SQL);
          this.db.exec(`
            INSERT INTO watch_parties (id, wave_id, host_user_id, provider, connection_id, item_id, media_title, media_type,
                                       status, playback_position, is_playing, last_sync_at, created_at, ended_at)
            SELECT id, wave_id, host_user_id, 'jellyfin', jellyfin_connection_id, jellyfin_item_id, media_title, media_type,
                   status, playback_position, is_playing, last_sync_at, created_at, ended_at
            FROM watch_parties_v1
          `);
          this.db.exec('DROP TABLE watch_parties_v1');
        })();
        console.log('✅ watch_parties rebuilt');
      }
    }

    // v2.155.2: copies whose whole history (people on other servers included,
    // v2.155.0) has been pulled. Copies made earlier are pulled once more.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS federated_history_pulls (
        wave_id   TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
        pulled_at TEXT NOT NULL
      );
    `);

    // v2.158.0: tabletop role-playing (docs/ttrpg/README.md). A table is a wave
    // with the game switched on; its GMs are chosen per table. A roll is made by
    // the server and kept: nobody can edit or delete one, and it goes on one ping.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wave_tables (
        wave_id            TEXT PRIMARY KEY REFERENCES waves(id) ON DELETE CASCADE,
        system             TEXT NOT NULL,
        default_visibility TEXT NOT NULL,
        updated_by         TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wave_table_gms (
        wave_id TEXT NOT NULL REFERENCES wave_tables(wave_id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (wave_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS dice_rolls (
        id          TEXT PRIMARY KEY,
        wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        roller_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expression  TEXT NOT NULL,
        result      TEXT NOT NULL,
        total       INTEGER NOT NULL,
        visibility  TEXT NOT NULL,
        ping_id     TEXT UNIQUE,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dice_rolls_wave ON dice_rolls(wave_id, created_at);
    `);
    if (!this.db.prepare(`SELECT name FROM pragma_table_info('pings') WHERE name = 'roll_id'`).get()) {
      console.log('📝 Adding pings.roll_id (v2.158.0)...');
      this.db.exec(`ALTER TABLE pings ADD COLUMN roll_id TEXT REFERENCES dice_rolls(id) ON DELETE SET NULL;`);
      console.log('✅ pings.roll_id added');
    }

    // v2.159.0: character sheets. The sheet itself is one blob: JSON in a plain
    // wave, ciphertext under the wave key in an encrypted one, so the server
    // can't read it there. `version` goes up on every write; a write names the
    // version it was based on, so two people changing HP at once don't
    // overwrite each other.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS character_sheets (
        id          TEXT PRIMARY KEY,
        wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        system      TEXT NOT NULL,
        visibility  TEXT NOT NULL,
        version     INTEGER NOT NULL,
        data        TEXT NOT NULL,
        encrypted   INTEGER NOT NULL DEFAULT 0,
        nonce       TEXT,
        key_version INTEGER,
        updated_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_character_sheets_wave ON character_sheets(wave_id, owner_id);
    `);

    // v2.160.0: the GM's tools. One store for encounters, the GMs' half of an
    // encounter, monster stat blocks and notes: a blob each, sealed under the
    // wave key in an encrypted wave like sheets. `audience` is who may read
    // it: the table, or only its GMs. Only GMs write.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS table_docs (
        id          TEXT PRIMARY KEY,
        wave_id     TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        kind        TEXT NOT NULL,
        audience    TEXT NOT NULL,
        version     INTEGER NOT NULL,
        data        TEXT NOT NULL,
        encrypted   INTEGER NOT NULL DEFAULT 0,
        nonce       TEXT,
        key_version INTEGER,
        created_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_table_docs_wave ON table_docs(wave_id, kind);
    `);
    // A roll can say what it was for (an encounter's initiative), so the GM's
    // device can find it. Rolls are visible to the server anyway.
    // v2.162.0: the GM key. GM-only documents are sealed with a key only the
    // table's GMs hold, wrapped for each GM like a wave key (ECDH, bound to
    // the wave, the version and the GM), so neither the server nor a player
    // who ran it can read them. A version is never changed once written.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS table_gm_keys (
        wave_id            TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,
        user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key_version        INTEGER NOT NULL,
        encrypted_key      TEXT NOT NULL,
        nonce              TEXT NOT NULL,
        wrapped_by         TEXT NOT NULL,
        wrapper_public_key TEXT NOT NULL,
        created_at         TEXT NOT NULL,
        PRIMARY KEY (wave_id, user_id, key_version)
      );
    `);
    // v2.166.0: maps and tokens. A token has an owner, who may move it as well as the GMs.
    if (!this.db.prepare(`SELECT name FROM pragma_table_info('table_docs') WHERE name = 'owner_id'`).get()) {
      this.db.exec(`ALTER TABLE table_docs ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE CASCADE;`);
    }
    if (!this.db.prepare(`SELECT name FROM pragma_table_info('table_docs') WHERE name = 'key_scope'`).get()) {
      this.db.exec(`ALTER TABLE table_docs ADD COLUMN key_scope TEXT NOT NULL DEFAULT 'wave';`);
    }
    if (!this.db.prepare(`SELECT name FROM pragma_table_info('dice_rolls') WHERE name = 'ref'`).get()) {
      this.db.exec(`ALTER TABLE dice_rolls ADD COLUMN ref TEXT;`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_dice_rolls_ref ON dice_rolls(wave_id, ref);`);
    }

    // v2.185.1: replies to pings from other servers. pings.parent_id referenced
    // pings(id), but a reply's parent may be a ping held in remote_pings. The
    // insert switched foreign keys off around such a reply, which SQLite
    // ignores inside a transaction; since v2.183.0 every send commits in one
    // (commitWithOutbox), so every such reply failed. The table is rebuilt
    // without that reference. The route checks the parent instead
    // (pingIsReplyParent), and a trigger keeps ON DELETE SET NULL.
    if (this.db.prepare(`SELECT 1 FROM pragma_foreign_key_list('pings') WHERE "from" = 'parent_id'`).get()) {
      this.rebuildPingsWithoutParentReference();
    }
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS pings_parent_set_null AFTER DELETE ON pings BEGIN
        UPDATE pings SET parent_id = NULL WHERE parent_id = OLD.id;
      END;
    `);

    // v2.185.3 [SECURITY]: plaintext addresses left beside an encrypted copy.
    try {
      const emails = this.clearPlaintextEmails();
      if (emails.cleared) console.log(`🔒 Cleared ${emails.cleared} plaintext email address(es) held beside an encrypted copy (v2.185.3)`);
      if (emails.kept) console.warn(`⚠️  ${emails.kept} plaintext email address(es) kept: the encrypted copy doesn't open with this key, or differs`);
    } catch (err) {
      console.error('❌ plaintext email addresses not cleared (v2.185.3):', err.message);
    }

    // v2.105.1 — clear residue from deletions that ran without foreign-key
    // enforcement. Runs every boot and is silent when there is nothing to do,
    // because "nothing to do" is the expected state from here on: the deletion
    // path no longer produces this. It is a repair, not a scheduled job.
    try {
      const repaired = this.repairOrphanedUserReferences();
      if (repaired.total) {
        console.log(`📝 Clearing ${repaired.total} row(s) left by account deletions that predate foreign-key enforcement (v2.105.1)...`);
        for (const [where, n] of Object.entries(repaired.deleted)) console.log(`   deleted ${n} from ${where}`);
        for (const [where, n] of Object.entries(repaired.nulled)) console.log(`   cleared ${n} in ${where}`);
        for (const [where, n] of Object.entries(repaired.reassigned)) console.log(`   reattributed ${n} in ${where}`);
        for (const [where, n] of Object.entries(repaired.needsDecision)) {
          console.warn(`   ⚠️  ${n} row(s) in ${where} reference a deleted user and cannot be cleared automatically — that foreign key would have refused the delete, so this needs a decision`);
        }
        console.log('✅ orphaned user references cleared');
      }
    } catch (err) {
      // A repair that cannot run is not a reason to refuse to start.
      console.error('Could not clear orphaned user references:', err.message);
    }

  }

  /**
   * v2.185.1: pings without the foreign key on parent_id, by SQLite's
   * procedure for removing a constraint: foreign keys off, outside any
   * transaction (inside one the pragma does nothing, and dropping the old
   * table would then delete every read receipt, edit and notification row
   * that references it); in one transaction, a new table from the old one's
   * own definition minus that reference, every row copied with its rowid
   * (the search index finds pings by rowid), the old table dropped, the new
   * one renamed, its indexes and triggers made again, and the copy checked
   * before it commits. Anything unexpected leaves the table as it was.
   */
  rebuildPingsWithoutParentReference() {
    const refuse = (why) => { console.error(`❌ pings not rebuilt (v2.185.1): ${why}. Replies to pings from other servers will keep failing.`); return false; };
    if (this.db.inTransaction) return refuse('called inside a transaction');
    const table = this.db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pings'`).get()?.sql || '';
    // A table that was ever renamed (droplets became pings) has its references
    // written by SQLite with the name quoted: REFERENCES "pings"(id). Farhold's
    // and QA's are; v2.185.1 matched only the bare name and refused them (v2.185.2).
    const reference = /(\bparent_id\s+TEXT)\s+REFERENCES\s+(?:pings|"pings")\s*\(\s*id\s*\)\s+ON\s+DELETE\s+SET\s+NULL/gi;
    if ((table.match(reference) || []).length !== 1) return refuse('its definition is not the expected one');
    const head = /^CREATE TABLE\s+"?pings"?\s*\(/i;
    if (!head.test(table)) return refuse('its definition is not the expected one');
    const created = table.replace(reference, '$1').replace(head, 'CREATE TABLE pings_rebuilt (');
    const others = this.db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name = 'pings' AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all().map(r => r.sql);
    const columns = this.db.prepare('PRAGMA table_info(pings)').all().map(c => `"${c.name.replace(/"/g, '""')}"`).join(', ');
    const hasSearch = !!this.db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'pings_fts'`).get();
    const shape = () => this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(rowid), 0) AS s, COALESCE(MAX(rowid), 0) AS m FROM pings').get();
    // SQLite's procedure ends with foreign_key_check. An older database may
    // already hold violations (rows written while enforcement was off), so
    // the rebuild must add none: every one after was there before. Keyed by
    // table, row and referenced table, since the rebuild renumbers pings'
    // foreign keys (Codex r1).
    const violations = () => new Set(this.db.prepare('PRAGMA foreign_key_check').all().map(v => `${v.table}|${v.rowid}|${v.parent}`));
    // The search index compared with the rebuilt rows themselves (rank 1),
    // not only its own structure (Codex r1). An index already out of step
    // with its rows is not this migration's to fix, so then only the
    // structure is checked, and it is said.
    const searchMatches = () => {
      try { this.db.exec(`INSERT INTO pings_fts(pings_fts, rank) VALUES ('integrity-check', 1)`); return true; } catch { return false; }
    };

    this.db.pragma('foreign_keys = OFF');
    try {
      if (this.db.pragma('foreign_keys', { simple: true }) !== 0) return refuse('foreign keys could not be switched off');
      console.log('📝 Rebuilding pings without the foreign key on parent_id (v2.185.1)...');
      this.db.transaction(() => {
        const before = shape();
        const violationsBefore = violations();
        const searchMatchedBefore = hasSearch && searchMatches();
        if (hasSearch && !searchMatchedBefore) console.warn('   ⚠️  the search index did not match pings before the rebuild; only its structure is checked');
        this.db.exec('DROP TABLE IF EXISTS pings_rebuilt');
        this.db.exec(created);
        this.db.exec(`INSERT INTO pings_rebuilt (rowid, ${columns}) SELECT rowid, ${columns} FROM pings`);
        this.db.exec('DROP TABLE pings');
        this.db.exec('ALTER TABLE pings_rebuilt RENAME TO pings');
        for (const sql of others) this.db.exec(sql);
        const after = shape();
        if (after.n !== before.n || after.s !== before.s || after.m !== before.m) throw new Error('the copy does not have the same rows');
        if (this.db.prepare(`SELECT 1 FROM pragma_foreign_key_list('pings') WHERE "from" = 'parent_id'`).get()) throw new Error('the reference is still there');
        const added = [...violations()].filter(v => !violationsBefore.has(v));
        if (added.length) throw new Error(`the copy broke ${added.length} reference(s), first ${added[0]}`);
        if (searchMatchedBefore) {
          if (!searchMatches()) throw new Error('the search index no longer matches pings');
        } else if (hasSearch) {
          this.db.exec(`INSERT INTO pings_fts(pings_fts) VALUES ('integrity-check')`);
        }
      })();
      console.log('✅ pings rebuilt');
      return true;
    } catch (err) {
      return refuse(err.message);
    } finally {
      this.db.pragma('foreign_keys = ON');
    }
  }

  // v2.185.1: what a new reply may answer: the wave's root ping (a burst wave
  // starts from a ping in the wave it came from), or a ping in this wave,
  // here or from another server. The foreign key used to refuse a missing
  // parent, but not one in another wave.
  pingIsReplyParent(waveId, parentId) {
    const wave = this.db.prepare('SELECT root_ping_id FROM waves WHERE id = ?').get(waveId);
    if (!wave) return false;
    if (wave.root_ping_id && wave.root_ping_id === parentId) return true;
    return !!this.db.prepare(`
      SELECT 1 FROM pings WHERE id = ? AND wave_id = ?
      UNION ALL SELECT 1 FROM remote_pings WHERE id = ? AND wave_id = ?
      LIMIT 1
    `).get(parentId, waveId, parentId, waveId);
  }

  prepareStatements() {
    // User statements
    this.stmts = {
      // Handle lookup - supports both handle and email (via hash or legacy plaintext)
      findUserByHandle: this.db.prepare(`
        SELECT * FROM users WHERE handle = ? COLLATE NOCASE OR email = ? COLLATE NOCASE OR email_hash = ?
      `),
      findUserById: this.db.prepare('SELECT * FROM users WHERE id = ?'),
      // New users get email_hash, email_encrypted, email_iv instead of plaintext email
      insertUser: this.db.prepare(`
        INSERT INTO users (id, handle, email, email_hash, email_encrypted, email_iv, password_hash, display_name, avatar, avatar_url, bio, node_name, status, is_admin, role, created_at, last_seen, last_handle_change, preferences)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateUser: this.db.prepare(`
        UPDATE users SET handle = ?, email = ?, display_name = ?, avatar = ?, avatar_url = ?, bio = ?, node_name = ?, status = ?, is_admin = ?, role = ?, last_seen = ?, last_handle_change = ?, preferences = ?, birthday = ?, birthday_visibility = ?
        WHERE id = ?
      `),
      updateUserStatus: this.db.prepare('UPDATE users SET status = ?, last_seen = ? WHERE id = ?'),
      updateUserPassword: this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?'),
      countUsers: this.db.prepare('SELECT COUNT(*) as count FROM users'),
      searchUsers: this.db.prepare(`
        SELECT id, handle, display_name, avatar, status, node_name
        FROM users
        WHERE id != ? AND (handle LIKE ? OR display_name LIKE ?)
        LIMIT 10
      `),
      // Find user by email hash (for login/lookup)
      findUserByEmailHash: this.db.prepare('SELECT * FROM users WHERE email_hash = ?'),
    };
  }

  seedDemoData() {
    console.log('🌱 Seeding demo data...');
    const passwordHash = bcrypt.hashSync('Demo123!', 12);
    const now = new Date().toISOString();

    const demoUsers = [
      { id: 'user-mal', handle: 'mal', email: 'mal@serenity.ship', displayName: 'Malcolm Reynolds', avatar: 'M', isAdmin: true },
      { id: 'user-zoe', handle: 'zoe', email: 'zoe@serenity.ship', displayName: 'Zoe Washburne', avatar: 'Z', isAdmin: false },
      { id: 'user-wash', handle: 'wash', email: 'wash@serenity.ship', displayName: 'Hoban Washburne', avatar: 'W', isAdmin: false },
      { id: 'user-kaylee', handle: 'kaylee', email: 'kaylee@serenity.ship', displayName: 'Kaylee Frye', avatar: 'K', isAdmin: false },
      { id: 'user-jayne', handle: 'jayne', email: 'jayne@serenity.ship', displayName: 'Jayne Cobb', avatar: 'J', isAdmin: false },
    ];

    const insertUser = this.db.prepare(`
      INSERT INTO users (id, handle, email, password_hash, display_name, avatar, node_name, status, is_admin, role, created_at, last_seen, preferences)
      VALUES (?, ?, ?, ?, ?, ?, 'Serenity', 'offline', ?, ?, ?, ?, '{}')
    `);

    for (const u of demoUsers) {
      // `role` as well as the legacy `is_admin` flag.
      //
      // `getUserRole` reads `role` FIRST and only falls back to `is_admin` when
      // role is empty — and the column defaults to 'user', which is not empty.
      // So seeding `is_admin = 1` alone produced a demo "admin" that every admin
      // route refused: a freshly seeded node had nobody who could configure
      // federation, set instance config, or reach the admin UI at all. The
      // one-off migration that backfills role from is_admin runs before this, so
      // it never covered the seeded rows.
      insertUser.run(u.id, u.handle, u.email, passwordHash, u.displayName, u.avatar,
                     u.isAdmin ? 1 : 0, u.isAdmin ? 'admin' : 'user', now, now);
    }

    // Create demo crew
    this.db.prepare(`
      INSERT INTO crews (id, name, description, created_by, created_at)
      VALUES ('crew-serenity', 'Serenity Crew', 'The crew of Serenity', 'user-mal', ?)
    `).run(now);

    const insertMember = this.db.prepare(`
      INSERT INTO crew_members (crew_id, user_id, role, joined_at) VALUES ('crew-serenity', ?, ?, ?)
    `);
    for (const u of demoUsers) {
      insertMember.run(u.id, u.id === 'user-mal' ? 'admin' : 'member', now);
    }

    // Demo waves
    const waves = [
      { id: 'wave-1', title: 'Welcome to Cortex', privacy: 'public', createdBy: 'user-mal' },
      { id: 'wave-2', title: 'Private Chat Test', privacy: 'private', createdBy: 'user-mal' },
      // 'crew-serenity' is the crew created above. This said 'group-crew', a
      // name left behind by the v2.0.0 group->crew rename that has never
      // existed as a row — so the foreign key refused it, seedDemoData threw on
      // this line, and everything after it (two more waves, every participant,
      // every demo ping) was silently skipped. A freshly seeded node came up
      // with 5 users, 2 waves and no conversation at all.
      { id: 'wave-3', title: 'Crew Discussion', privacy: 'crew', groupId: 'crew-serenity', createdBy: 'user-mal' },
      { id: 'wave-4', title: 'Zoe Private Wave', privacy: 'private', createdBy: 'user-zoe' },
      { id: 'wave-5', title: 'Wash Public Wave', privacy: 'public', createdBy: 'user-wash' },
    ];

    const insertWave = this.db.prepare(`
      INSERT INTO waves (id, title, privacy, crew_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const w of waves) {
      insertWave.run(w.id, w.title, w.privacy, w.groupId || null, w.createdBy, now, now);
    }

    // Wave participants
    const participants = [
      { waveId: 'wave-1', userId: 'user-mal' },
      { waveId: 'wave-2', userId: 'user-mal' },
      { waveId: 'wave-2', userId: 'user-zoe' },
      { waveId: 'wave-3', userId: 'user-mal' },
      { waveId: 'wave-3', userId: 'user-zoe' },
      { waveId: 'wave-3', userId: 'user-wash' },
      { waveId: 'wave-4', userId: 'user-zoe' },
      { waveId: 'wave-4', userId: 'user-mal' },
      { waveId: 'wave-5', userId: 'user-wash' },
    ];

    const insertParticipant = this.db.prepare(`
      INSERT INTO wave_participants (wave_id, user_id, joined_at, archived) VALUES (?, ?, ?, 0)
    `);
    for (const p of participants) {
      insertParticipant.run(p.waveId, p.userId, now);
    }

    // Demo pings
    const pings = [
      { id: 'ping-1', waveId: 'wave-1', authorId: 'user-mal', content: 'Welcome to Farhold! This is a public wave visible to everyone.', privacy: 'public' },
      { id: 'ping-2', waveId: 'wave-2', authorId: 'user-mal', content: 'This is a private wave for testing.', privacy: 'private' },
      { id: 'ping-3', waveId: 'wave-3', authorId: 'user-mal', content: 'This is a crew wave for the Serenity crew.', privacy: 'crew' },
      { id: 'ping-4', waveId: 'wave-4', authorId: 'user-zoe', content: "Zoe's private wave.", privacy: 'private' },
      { id: 'ping-5', waveId: 'wave-5', authorId: 'user-wash', content: "Wash's public wave.", privacy: 'public' },
    ];

    const insertPing = this.db.prepare(`
      INSERT INTO pings (id, wave_id, author_id, content, privacy, version, created_at, reactions)
      VALUES (?, ?, ?, ?, ?, 1, ?, '{}')
    `);
    const insertReadBy = this.db.prepare(`
      INSERT INTO ping_read_by (ping_id, user_id, read_at) VALUES (?, ?, ?)
    `);

    for (const p of pings) {
      insertPing.run(p.id, p.waveId, p.authorId, p.content, p.privacy, now);
      insertReadBy.run(p.id, p.authorId, now);
    }

    console.log('✅ Demo data seeded (password: Demo123!)');
  }

  // Helper to convert SQLite row to user object
  rowToUser(row) {
    if (!row) return null;
    // Determine role: use role column if present, otherwise derive from is_admin for backward compat
    const role = row.role || (row.is_admin === 1 ? 'admin' : 'user');

    // For email, prefer decrypted email if encrypted, else legacy plaintext, else masked hash
    let email = row.email; // Legacy plaintext
    if (!email && row.email_encrypted && row.email_iv) {
      email = decryptEmail(row.email_encrypted, row.email_iv);
    }
    // If still no email (decryption failed or no encryption key), use a masked placeholder
    if (!email && row.email_hash) {
      email = `[protected:${row.email_hash.substring(0, 8)}...]`;
    }

    return {
      id: row.id,
      handle: row.handle,
      email: email,
      emailHash: row.email_hash,  // For lookup purposes (not exposed to client)
      passwordHash: row.password_hash,
      displayName: row.display_name,
      avatar: row.avatar,
      avatarUrl: row.avatar_url,
      bio: row.bio,
      nodeName: row.node_name,
      status: row.status,
      isAdmin: role === 'admin',  // Backward compat: computed from role
      role: role,  // New: explicit role field
      createdAt: row.created_at,
      lastSeen: row.last_seen,
      lastHandleChange: row.last_handle_change,
      preferences: row.preferences ? JSON.parse(row.preferences) : {},  // raw overrides only; instance defaults merge in server.js
      notificationPreferences: row.notification_preferences ? JSON.parse(row.notification_preferences) : null,
      accountStatus: row.account_status || 'active',
      moderationReason: row.moderation_reason || null,
      moderatedAt: row.moderated_at || null,
      moderatedBy: row.moderated_by || null,
      handleHistory: this.getHandleHistory(row.id),
      birthday: row.birthday || null,
      birthdayVisibility: row.birthday_visibility || 'contacts',
      // Cross-port identity (exposed from v2.100.0).
      //
      // These columns existed since v2.56.0 and this mapper never carried them,
      // so anything reading a user the normal way could not tell a remote
      // identity from a local one. The session-renewal gate read
      // `user.is_cross_port` as undefined and silently never fired — the third
      // time in this codebase that a mapper omission has made working code look
      // like working code. Both spellings are provided because existing call
      // sites use the snake_case column name directly.
      is_cross_port: row.is_cross_port === 1,
      isCrossPort: row.is_cross_port === 1,
      home_node: row.home_node || null,
      homeNode: row.home_node || null,
      home_user_id: row.home_user_id || null,
      homeUserId: row.home_user_id || null,
      crossPortVerifiedAt: row.cross_port_verified_at || null,
    };
  }

  getHandleHistory(userId) {
    const rows = this.db.prepare('SELECT old_handle, changed_at FROM handle_history WHERE user_id = ? ORDER BY changed_at DESC').all(userId);
    return rows.map(r => ({ handle: r.old_handle, changedAt: r.changed_at }));
  }

  // === User Methods ===
  findUserByHandle(handle) {
    if (!handle) return null;
    const sanitized = handle.toLowerCase().trim();

    // Check if input looks like an email (contains @)
    // If so, also compute email hash for lookup
    const emailHash = sanitized.includes('@') ? hashEmail(sanitized) : null;

    const row = this.stmts.findUserByHandle.get(sanitized, sanitized, emailHash);
    return this.rowToUser(row);
  }

  // Find user by handle OR display name (for @mention resolution)
  findUserByMention(text) {
    if (!text) return null;
    const sanitized = text.toLowerCase().trim();
    // Try exact handle match first
    const byHandle = this.stmts.findUserByHandle.get(sanitized, sanitized, null);
    if (byHandle) return this.rowToUser(byHandle);
    // Fall back to display name match (case-insensitive)
    const byName = this.db.prepare(
      'SELECT * FROM users WHERE LOWER(display_name) = ? LIMIT 1'
    ).get(sanitized);
    return byName ? this.rowToUser(byName) : null;
  }

  findUserById(id) {
    if (!id) return null;
    const row = this.stmts.findUserById.get(id);
    return this.rowToUser(row);
  }

  // Batch equivalent of findUserById: fetch many users in one query and return
  // a Map<id, user>. Avoids N+1 lookups when iterating a set of user ids.
  findUsersByIds(ids) {
    const map = new Map();
    if (!ids || ids.length === 0) return map;
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM users WHERE id IN (${placeholders})`).all(...unique);
    for (const row of rows) {
      const user = this.rowToUser(row);
      if (user) map.set(user.id, user);
    }
    return map;
  }

  getAllUsers() {
    const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all();
    return rows.map(r => this.rowToUser(r));
  }

  getPublicStats() {
    const userCount = this.db.prepare('SELECT COUNT(*) as count FROM users').get().count;
    const waveCount = this.db.prepare('SELECT COUNT(*) as count FROM waves').get().count;
    return { userCount, waveCount };
  }

  getAdminUsers() {
    const rows = this.db.prepare('SELECT * FROM users WHERE is_admin = 1').all();
    return rows.map(r => this.rowToUser(r));
  }

  createUser(userData) {
    const now = new Date().toISOString();
    const isFirstUser = this.stmts.countUsers.get().count === 0;
    const role = isFirstUser ? 'admin' : 'user';

    // Privacy hardening (v2.16.0): Hash and encrypt email
    const emailHash = hashEmail(userData.email);
    const emailEncryption = encryptEmail(userData.email);

    const user = {
      id: userData.id,
      handle: userData.handle,
      email: emailEncryption ? null : userData.email, // No plaintext email when encryption is active
      emailHash: emailHash,
      emailEncrypted: emailEncryption?.encrypted || null,
      emailIv: emailEncryption?.iv || null,
      passwordHash: userData.passwordHash,
      displayName: userData.displayName,
      avatar: userData.avatar || '?',
      avatarUrl: userData.avatarUrl || null,
      bio: userData.bio || null,
      nodeName: userData.nodeName || 'Local',
      status: userData.status || 'online',
      isAdmin: role === 'admin',  // Backward compat
      role: role,
      createdAt: now,
      lastSeen: now,
      lastHandleChange: null,
      preferences: userData.preferences || {},  // empty = follow instance defaults (v2.65.0)
      handleHistory: [],
    };

    this.stmts.insertUser.run(
      user.id, user.handle, user.email, user.emailHash, user.emailEncrypted, user.emailIv,
      user.passwordHash, user.displayName,
      user.avatar, user.avatarUrl, user.bio, user.nodeName, user.status,
      user.isAdmin ? 1 : 0, user.role, user.createdAt, user.lastSeen, user.lastHandleChange,
      JSON.stringify(user.preferences)
    );

    return user;
  }

  updateUser(userId, updates) {
    const user = this.findUserById(userId);
    if (!user) return null;

    const updated = { ...user, ...updates };
    // Ensure role is synced with isAdmin for backward compat
    if (updates.isAdmin !== undefined && updates.role === undefined) {
      updated.role = updates.isAdmin ? 'admin' : 'user';
    }

    // v2.185.3 [SECURITY]: `user.email` is the address decrypted, and this used
    // to write it back to the plaintext column on every profile change. The
    // column keeps what it holds, and holds nothing beside its encrypted copy.
    const held = this.db.prepare('SELECT email, email_encrypted, email_iv FROM users WHERE id = ?').get(userId);
    updated.email = plaintextIsCopy(held) ? null : held.email;

    if (updates.email === null || updates.email === '') {
      // Removed: every copy goes. The encrypted one used to stay and come back.
      updated.email = null;
      this.db.prepare('UPDATE users SET email_hash = NULL, email_encrypted = NULL, email_iv = NULL WHERE id = ?').run(userId);
    }

    // If email changed, update encryption fields too
    if (updates.email && updates.email !== user.email) {
      const newHash = hashEmail(updates.email);
      const newEncryption = encryptEmail(updates.email);
      updated.email = newEncryption ? null : updates.email; // null when encryption active (matches createUser)
      updated.emailHash = newHash;
      updated.emailEncrypted = newEncryption?.encrypted || null;
      updated.emailIv = newEncryption?.iv || null;
      // Update encrypted email fields
      this.db.prepare(`
        UPDATE users SET email_hash = ?, email_encrypted = ?, email_iv = ?
        WHERE id = ?
      `).run(updated.emailHash, updated.emailEncrypted, updated.emailIv, userId);
    }

    this.db.prepare(`
      UPDATE users SET
        handle = ?, email = ?, display_name = ?, avatar = ?, avatar_url = ?,
        bio = ?, node_name = ?, status = ?, is_admin = ?, role = ?, last_seen = ?,
        last_handle_change = ?, preferences = ?, birthday = ?, birthday_visibility = ?
      WHERE id = ?
    `).run(
      updated.handle, updated.email, updated.displayName, updated.avatar, updated.avatarUrl,
      updated.bio, updated.nodeName, updated.status, updated.isAdmin ? 1 : 0, updated.role || 'user', updated.lastSeen,
      updated.lastHandleChange, JSON.stringify(updated.preferences), updated.birthday || null, updated.birthdayVisibility || 'contacts', userId
    );

    return this.findUserById(userId);
  }

  updateUserStatus(userId, status) {
    const now = new Date().toISOString();
    this.stmts.updateUserStatus.run(status, now, userId);
  }

  /**
   * Update user's role (admin only operation)
   * @param {string} userId - User ID to update
   * @param {string} role - New role ('admin', 'moderator', 'user')
   * @returns {{ success: boolean, user?: object, error?: string }}
   */
  updateUserRole(userId, role) {
    const validRoles = ['admin', 'moderator', 'user'];
    if (!validRoles.includes(role)) {
      return { success: false, error: 'Invalid role' };
    }

    const user = this.findUserById(userId);
    if (!user) {
      return { success: false, error: 'User not found' };
    }

    // Prevent demoting the last admin
    if (user.role === 'admin' && role !== 'admin') {
      const adminCount = this.db.prepare('SELECT COUNT(*) as count FROM users WHERE role = ?').get('admin').count;
      if (adminCount <= 1) {
        return { success: false, error: 'Cannot demote the last admin' };
      }
    }

    const isAdmin = role === 'admin' ? 1 : 0;
    this.db.prepare('UPDATE users SET role = ?, is_admin = ? WHERE id = ?').run(role, isAdmin, userId);

    return { success: true, user: this.findUserById(userId) };
  }

  // `clearKeys` removes preferences entirely (v2.65.0) so the user falls back to the
  // instance default — storing a value would make it a permanent override instead.
  getAllUserPreferences() {
    return this.db.prepare('SELECT id, preferences FROM users').all().map(r => {
      let preferences = {};
      try { preferences = JSON.parse(r.preferences || '{}') || {}; } catch { /* not readable, so nothing of it */ }
      return { id: r.id, preferences };
    });
  }

  updateUserPreferences(userId, preferences, clearKeys = []) {
    const user = this.findUserById(userId);
    if (!user) return null;

    const updatedPrefs = { ...user.preferences, ...preferences };
    for (const key of clearKeys) delete updatedPrefs[key];
    this.db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(
      JSON.stringify(updatedPrefs),
      userId
    );
    return updatedPrefs;
  }

  // v2.66.0: stores ONLY what the user explicitly changed. This used to merge updates
  // into a full copy of the defaults, which stamped every key on first save and made the
  // user a permanent override for settings they never touched — instance notification
  // defaults could then never reach them. (That local copy had also drifted: it was
  // missing `reactions`.) Resolution now happens on read in server.js.
  updateNotificationPreferences(userId, updates) {
    const user = this.findUserById(userId);
    if (!user) return null;

    const currentPrefs = user.notificationPreferences || {};
    const updatedPrefs = { ...currentPrefs, ...updates };
    // `email` is nested — merge it rather than replacing the whole object
    if (updates.email && typeof updates.email === 'object') {
      updatedPrefs.email = { ...(currentPrefs.email || {}), ...updates.email };
    }
    this.db.prepare('UPDATE users SET notification_preferences = ? WHERE id = ?').run(
      JSON.stringify(updatedPrefs),
      userId
    );
    return updatedPrefs;
  }

  async changePassword(userId, currentPassword, newPassword) {
    const user = this.findUserById(userId);
    if (!user) return { success: false, error: 'User not found' };

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) return { success: false, error: 'Current password is incorrect' };

    // Simple password validation (detailed validation done in route)
    if (!newPassword || newPassword.length < 8) {
      return { success: false, error: 'Password must be at least 8 characters' };
    }

    const newHash = await bcrypt.hash(newPassword, 12);
    this.stmts.updateUserPassword.run(newHash, userId);
    return { success: true };
  }

  // ============ Account Lockout Methods ============

  /**
   * Record a failed login attempt for rate limiting
   * @param {string} handle - User handle or email
   * @returns {{locked: boolean, attemptsRemaining: number, lockedUntil?: string}}
   */
  recordFailedLogin(handle) {
    const now = new Date();
    const normalizedHandle = handle.toLowerCase();

    // Get current lockout status
    let lockout = this.db.prepare('SELECT * FROM account_lockouts WHERE handle = ?').get(normalizedHandle);

    // Check if currently locked
    if (lockout?.locked_until && new Date(lockout.locked_until) > now) {
      return {
        locked: true,
        attemptsRemaining: 0,
        lockedUntil: lockout.locked_until
      };
    }

    // If lock expired, reset
    if (lockout?.locked_until && new Date(lockout.locked_until) <= now) {
      this.db.prepare('DELETE FROM account_lockouts WHERE handle = ?').run(normalizedHandle);
      lockout = null;
    }

    const failedAttempts = (lockout?.failed_attempts || 0) + 1;
    const maxAttempts = 5;
    const lockoutMinutes = 15;

    if (failedAttempts >= maxAttempts) {
      // Lock the account
      const lockedUntil = new Date(now.getTime() + lockoutMinutes * 60 * 1000).toISOString();
      this.db.prepare(`
        INSERT OR REPLACE INTO account_lockouts (handle, failed_attempts, locked_until, last_attempt)
        VALUES (?, ?, ?, ?)
      `).run(normalizedHandle, failedAttempts, lockedUntil, now.toISOString());

      return {
        locked: true,
        attemptsRemaining: 0,
        lockedUntil
      };
    }

    // Update failed attempts
    this.db.prepare(`
      INSERT OR REPLACE INTO account_lockouts (handle, failed_attempts, locked_until, last_attempt)
      VALUES (?, ?, NULL, ?)
    `).run(normalizedHandle, failedAttempts, now.toISOString());

    return {
      locked: false,
      attemptsRemaining: maxAttempts - failedAttempts
    };
  }

  /**
   * Clear failed login attempts (on successful login)
   * @param {string} handle - User handle or email
   */
  clearFailedLogins(handle) {
    const normalizedHandle = handle.toLowerCase();
    this.db.prepare('DELETE FROM account_lockouts WHERE handle = ?').run(normalizedHandle);
  }

  /**
   * Check if an account is currently locked
   * @param {string} handle - User handle or email
   * @returns {{locked: boolean, lockedUntil?: string, attemptsRemaining: number}}
   */
  isAccountLocked(handle) {
    const normalizedHandle = handle.toLowerCase();
    const lockout = this.db.prepare('SELECT * FROM account_lockouts WHERE handle = ?').get(normalizedHandle);

    if (!lockout) {
      return { locked: false, attemptsRemaining: 5 };
    }

    const now = new Date();
    if (lockout.locked_until && new Date(lockout.locked_until) > now) {
      return {
        locked: true,
        lockedUntil: lockout.locked_until,
        attemptsRemaining: 0
      };
    }

    // Lock expired
    if (lockout.locked_until && new Date(lockout.locked_until) <= now) {
      this.db.prepare('DELETE FROM account_lockouts WHERE handle = ?').run(normalizedHandle);
      return { locked: false, attemptsRemaining: 5 };
    }

    return {
      locked: false,
      attemptsRemaining: 5 - (lockout.failed_attempts || 0)
    };
  }

  // ============ Password Reset Methods ============

  /**
   * Find user by email address (supports both hashed and legacy plaintext)
   * @param {string} email - Email address
   * @returns {Object|null} User object or null
   */
  findUserByEmail(email) {
    if (!email) return null;

    // First try email hash lookup (v2.16.0+)
    const emailHash = hashEmail(email);
    let row = this.db.prepare('SELECT * FROM users WHERE email_hash = ?').get(emailHash);

    // Fall back to legacy plaintext lookup (for unmigrated users)
    if (!row) {
      row = this.db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
    }

    if (!row) return null;
    return this.rowToUser(row);
  }

  /**
   * Get decrypted email for a user (for password reset emails)
   * @param {string} userId - User ID
   * @returns {string|null} Decrypted email or null if not available
   */
  getDecryptedEmail(userId) {
    const row = this.db.prepare(`
      SELECT email, email_encrypted, email_iv FROM users WHERE id = ?
    `).get(userId);

    if (!row) return null;

    // Try decrypting from encrypted storage first
    if (row.email_encrypted && row.email_iv) {
      const decrypted = decryptEmail(row.email_encrypted, row.email_iv);
      if (decrypted) return decrypted;
    }

    // Fall back to legacy plaintext email
    return row.email || null;
  }

  /**
   * Migrate existing user's plaintext email to hashed/encrypted format
   * @param {string} userId - User ID to migrate
   * @returns {boolean} Success
   */
  migrateUserEmail(userId) {
    const row = this.db.prepare('SELECT id, email FROM users WHERE id = ? AND email IS NOT NULL AND email_hash IS NULL').get(userId);
    if (!row || !row.email) return false;

    const emailHash = hashEmail(row.email);
    const emailEncryption = encryptEmail(row.email);

    if (emailEncryption) {
      // Full migration: hash + encrypt
      // Note: We keep plaintext email for backwards compatibility with existing NOT NULL constraints
      // A future schema migration can clear it after ALTER TABLE removes the constraint
      this.db.prepare(`
        UPDATE users SET email_hash = ?, email_encrypted = ?, email_iv = ?
        WHERE id = ?
      `).run(emailHash, emailEncryption.encrypted, emailEncryption.iv, userId);
    } else {
      // Partial migration: hash only (no encryption key configured)
      this.db.prepare(`
        UPDATE users SET email_hash = ? WHERE id = ?
      `).run(emailHash, userId);
    }

    return true;
  }

  /**
   * Clear plaintext addresses left beside an encrypted copy (v2.185.3).
   * Until then updateUser() wrote the decrypted address back on every profile
   * change. Runs at each start; after the first there is nothing to do. A row
   * is cleared only if its encrypted copy opens with this server's key and is
   * the same address, so a missing or wrong key can't lose one. The freed bytes
   * are overwritten (secure_delete) and the WAL that held them emptied.
   * @returns {{cleared: number, kept: number}}
   */
  clearPlaintextEmails() {
    const rows = this.db.prepare(`
      SELECT id, email, email_encrypted, email_iv FROM users
      WHERE email IS NOT NULL AND email_encrypted IS NOT NULL
    `).all();
    if (!rows.length) return { cleared: 0, kept: 0 };
    const same = rows.filter(plaintextIsCopy);
    if (same.length) {
      const before = this.db.pragma('secure_delete', { simple: true });
      this.db.pragma('secure_delete = ON');
      try {
        const clear = this.db.prepare('UPDATE users SET email = NULL WHERE id = ?');
        this.db.transaction(() => { for (const r of same) clear.run(r.id); })();
      } finally {
        this.db.pragma(`secure_delete = ${Number(before) || 0}`);
      }
      try { this.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* the next checkpoint does it */ }
    }
    return { cleared: same.length, kept: rows.length - same.length };
  }

  /**
   * Migrate all users' emails to hashed/encrypted format (batch operation)
   * @returns {{migrated: number, errors: number}}
   */
  migrateAllUserEmails() {
    const users = this.db.prepare(`
      SELECT id, email FROM users WHERE email IS NOT NULL AND email_hash IS NULL
    `).all();

    let migrated = 0;
    let errors = 0;

    for (const user of users) {
      try {
        if (this.migrateUserEmail(user.id)) {
          migrated++;
        }
      } catch (err) {
        console.error(`Failed to migrate email for user ${user.id}:`, err.message);
        errors++;
      }
    }

    return { migrated, errors };
  }

  /**
   * Create a password reset token
   * @param {string} userId - User ID
   * @param {string} tokenHash - Hashed token (store hash, not plaintext)
   * @param {number} expiresInMinutes - Token validity in minutes (default: 60)
   * @returns {{id: string, expiresAt: string}}
   */
  createPasswordResetToken(userId, tokenHash, expiresInMinutes = 60) {
    const id = uuidv4();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiresInMinutes * 60 * 1000).toISOString();

    // Invalidate any existing tokens for this user
    this.db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);

    // Create new token
    this.db.prepare(`
      INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, userId, tokenHash, expiresAt, now.toISOString());

    return { id, expiresAt };
  }

  /**
   * Verify a password reset token
   * @param {string} tokenHash - Hashed token to verify
   * @returns {{valid: boolean, userId?: string, error?: string}}
   */
  verifyPasswordResetToken(tokenHash) {
    const token = this.db.prepare(`
      SELECT * FROM password_reset_tokens
      WHERE token_hash = ? AND used_at IS NULL
    `).get(tokenHash);

    if (!token) {
      return { valid: false, error: 'Invalid or expired reset token' };
    }

    if (new Date(token.expires_at) < new Date()) {
      return { valid: false, error: 'Reset token has expired' };
    }

    return { valid: true, userId: token.user_id };
  }

  /**
   * Mark a password reset token as used
   * @param {string} tokenHash - Hashed token
   */
  markPasswordResetTokenUsed(tokenHash) {
    this.db.prepare(`
      UPDATE password_reset_tokens
      SET used_at = ?
      WHERE token_hash = ?
    `).run(new Date().toISOString(), tokenHash);
  }

  /**
   * Set password directly (used for password reset, admin reset)
   * @param {string} userId - User ID
   * @param {string} newPassword - New password (will be hashed)
   * @param {boolean} requireChange - Force password change on next login
   * @returns {{success: boolean, error?: string}}
   */
  async setPassword(userId, newPassword, requireChange = false) {
    const user = this.findUserById(userId);
    if (!user) return { success: false, error: 'User not found' };

    const newHash = await bcrypt.hash(newPassword, 12);
    this.db.prepare(`
      UPDATE users SET password_hash = ?, require_password_change = ?
      WHERE id = ?
    `).run(newHash, requireChange ? 1 : 0, userId);

    // Invalidate all reset tokens for this user
    this.db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);

    return { success: true };
  }

  /**
   * A password set by staff (SEC-013). One transaction: the new password, the
   * end of every login made with the old one, and of every half-finished
   * sign-in and reset link that could still use it. All or nothing.
   * @returns {{ sessions: number, refreshTokens: number }} what was ended
   */
  staffResetPassword(userId, passwordHash) {
    return this.db.transaction(() => {
      const done = this.db.prepare('UPDATE users SET password_hash = ?, require_password_change = 1 WHERE id = ?').run(passwordHash, userId);
      if (done.changes !== 1) throw new Error('no such account');
      this.db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(userId);
      return this.revokeAllLogins(userId, 'staff-password-reset');
    })();
  }

  /**
   * A person's own password change (CORTEX-SEC-015). One immediate
   * transaction, so a revocation committed by anything else lands wholly
   * before the checks (and is seen) or wholly after the writes (and covers
   * them). Before writing, everything the slow hash may have outlived is read
   * again: the password proved is still the account's, the account is active,
   * and the login that asked still holds its session and its refresh family.
   * Then the new hash, and the end of every other login, reset link and
   * half-finished MFA sign-in, and the "must change" mark. All or nothing:
   * a failure throws and nothing changed.
   * @returns {{ refused: string } | { sessions: number, refreshTokens: number }}
   */
  changeOwnPassword(userId, { provenHash, newHash, sessionId = null, familyId = null }) {
    return this.atomically(() => {
      const row = this.db.prepare('SELECT password_hash, account_status FROM users WHERE id = ?').get(userId);
      if (!row || row.password_hash !== provenHash) return { refused: 'PASSWORD_CHANGED' };
      if ((row.account_status || 'active') !== 'active') return { refused: 'ACCOUNT_INACTIVE' };
      if (sessionId) {
        const s = this.db.prepare('SELECT revoked, expires_at FROM user_sessions WHERE id = ? AND user_id = ?').get(sessionId, userId);
        if (!s || s.revoked || new Date(s.expires_at) < new Date()) return { refused: 'SESSION_ENDED' };
      }
      if (familyId && !this.loginHasLiveCredentials(userId, familyId)) return { refused: 'SESSION_ENDED' };
      const done = this.db.prepare('UPDATE users SET password_hash = ?, require_password_change = 0 WHERE id = ? AND password_hash = ?')
        .run(newHash, userId, provenHash);
      if (done.changes !== 1) throw new Error('password row did not change');
      this.db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);
      this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(userId);
      return {
        sessions: this.revokeAllUserSessions(userId, sessionId),
        refreshTokens: this.revokeAllRefreshTokensForUser(userId, 'password-changed', familyId),
      };
    });
  }

  /**
   * A password reset by emailed link (CORTEX-SEC-015). One immediate
   * transaction: the link is used up only if it is still unused and unexpired
   * at this moment, so two uses of one link can't both succeed; then the new
   * hash, every login, reset link and half-finished MFA sign-in ended, and the
   * "must change" mark cleared. A failure throws and the link still works.
   * @returns {{ refused: string } | { userId: string, sessions: number, refreshTokens: number }}
   */
  resetPasswordWithLink(tokenHash, newHash) {
    return this.atomically(() => {
      const now = new Date().toISOString();
      const link = this.db.prepare('SELECT user_id, expires_at FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL').get(tokenHash);
      if (!link || new Date(link.expires_at) < new Date()) return { refused: 'LINK_INVALID' };
      const used = this.db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(now, tokenHash);
      if (used.changes !== 1) return { refused: 'LINK_INVALID' };
      const done = this.db.prepare('UPDATE users SET password_hash = ?, require_password_change = 0 WHERE id = ?').run(newHash, link.user_id);
      if (done.changes !== 1) throw new Error('no such account');
      this.db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(link.user_id);
      this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(link.user_id);
      return { userId: link.user_id, ...this.revokeAllLogins(link.user_id, 'password-reset') };
    });
  }

  /**
   * Check if user needs to change password
   * @param {string} userId - User ID
   * @returns {boolean}
   */
  requiresPasswordChange(userId) {
    const row = this.db.prepare('SELECT require_password_change FROM users WHERE id = ?').get(userId);
    return row?.require_password_change === 1;
  }

  /**
   * Clear the password change requirement flag
   * @param {string} userId - User ID
   */
  clearPasswordChangeRequirement(userId) {
    this.db.prepare('UPDATE users SET require_password_change = 0 WHERE id = ?').run(userId);
  }

  /**
   * Clean up expired password reset tokens
   * @returns {number} Number of tokens deleted
   */
  cleanupExpiredResetTokens() {
    const result = this.db.prepare(`
      DELETE FROM password_reset_tokens
      WHERE expires_at < datetime('now')
    `).run();
    return result.changes;
  }

  // ============ Multi-Factor Authentication Methods ============

  /**
   * Get MFA settings for a user
   * @param {string} userId - User ID
   * @returns {Object|null} MFA settings or null
   */
  getMfaSettings(userId) {
    const row = this.db.prepare('SELECT * FROM user_mfa WHERE user_id = ?').get(userId);
    if (!row) return null;
    return {
      userId: row.user_id,
      totpEnabled: row.totp_enabled === 1,
      emailMfaEnabled: row.email_mfa_enabled === 1,
      hasRecoveryCodes: this.getRecoveryCodes(userId).length > 0, // none left, or cleared, is none (v2.185.4)
      recoveryCodesGeneratedAt: row.recovery_codes_generated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  /**
   * Check if user has any MFA method enabled
   * @param {string} userId - User ID
   * @returns {boolean}
   */
  hasMfaEnabled(userId) {
    const settings = this.getMfaSettings(userId);
    if (!settings) return false;
    return settings.totpEnabled || settings.emailMfaEnabled;
  }

  /**
   * Get enabled MFA methods for a user
   * @param {string} userId - User ID
   * @returns {string[]} Array of enabled methods
   */
  getEnabledMfaMethods(userId) {
    const settings = this.getMfaSettings(userId);
    if (!settings) return [];
    const methods = [];
    if (settings.totpEnabled) methods.push('totp');
    if (settings.emailMfaEnabled) methods.push('email');
    if (settings.hasRecoveryCodes) methods.push('recovery');
    return methods;
  }

  /**
   * Store pending TOTP secret (before verification)
   * @param {string} userId - User ID
   * @param {string} encryptedSecret - Encrypted TOTP secret
   */
  storePendingTotpSecret(userId, encryptedSecret) {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT user_id FROM user_mfa WHERE user_id = ?').get(userId);

    if (existing) {
      this.db.prepare(`
        UPDATE user_mfa SET totp_secret = ?, updated_at = ?
        WHERE user_id = ? AND totp_enabled = 0
      `).run(encryptedSecret, now, userId); // never the secret in use (v2.185.3)
    } else {
      this.db.prepare(`
        INSERT INTO user_mfa (user_id, totp_secret, created_at, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(userId, encryptedSecret, now, now);
    }
  }

  /**
   * Get stored TOTP secret for verification
   * @param {string} userId - User ID
   * @returns {string|null} Encrypted TOTP secret
   */
  getTotpSecret(userId) {
    const row = this.db.prepare('SELECT totp_secret FROM user_mfa WHERE user_id = ?').get(userId);
    return row?.totp_secret || null;
  }

  /**
   * Enable TOTP after successful verification
   * @param {string} userId - User ID
   */
  enableTotp(userId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE user_mfa SET totp_enabled = 1, updated_at = ?
      WHERE user_id = ?
    `).run(now, userId);
  }

  /**
   * Disable TOTP
   * @param {string} userId - User ID
   */
  disableTotp(userId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE user_mfa SET totp_enabled = 0, totp_secret = NULL, updated_at = ?
      WHERE user_id = ?
    `).run(now, userId);
  }

  /**
   * Enable email MFA
   * @param {string} userId - User ID
   */
  enableEmailMfa(userId) {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT user_id FROM user_mfa WHERE user_id = ?').get(userId);

    if (existing) {
      this.db.prepare(`
        UPDATE user_mfa SET email_mfa_enabled = 1, updated_at = ?
        WHERE user_id = ?
      `).run(now, userId);
    } else {
      this.db.prepare(`
        INSERT INTO user_mfa (user_id, email_mfa_enabled, created_at, updated_at)
        VALUES (?, 1, ?, ?)
      `).run(userId, now, now);
    }
  }

  /**
   * Disable email MFA
   * @param {string} userId - User ID
   */
  disableEmailMfa(userId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE user_mfa SET email_mfa_enabled = 0, updated_at = ?
      WHERE user_id = ?
    `).run(now, userId);
  }

  /**
   * Store recovery codes (hashed)
   * @param {string} userId - User ID
   * @param {string[]} hashedCodes - Array of hashed recovery codes
   */
  storeRecoveryCodes(userId, hashedCodes) {
    const now = new Date().toISOString();
    const codesJson = JSON.stringify(hashedCodes);
    // Whatever set is stored now is the set: one still waiting for confirmation
    // (v2.146.1) is dropped, so an admin's reset or a fresh set cannot leave
    // codes the person thinks are gone.
    this.db.prepare(`DELETE FROM credential_handovers WHERE kind = 'mfa-recovery-codes' AND subject_id = ?`).run(userId);
    const existing = this.db.prepare('SELECT user_id FROM user_mfa WHERE user_id = ?').get(userId);

    if (existing) {
      this.db.prepare(`
        UPDATE user_mfa SET recovery_codes = ?, recovery_codes_generated_at = ?, updated_at = ?
        WHERE user_id = ?
      `).run(codesJson, now, now, userId);
    } else {
      this.db.prepare(`
        INSERT INTO user_mfa (user_id, recovery_codes, recovery_codes_generated_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(userId, codesJson, now, now, now);
    }
  }

  /**
   * Get recovery codes (hashed)
   * @param {string} userId - User ID
   * @returns {string[]} Array of hashed recovery codes
   */
  getRecoveryCodes(userId) {
    const row = this.db.prepare('SELECT recovery_codes FROM user_mfa WHERE user_id = ?').get(userId);
    if (!row?.recovery_codes) return [];
    try {
      return JSON.parse(row.recovery_codes);
    } catch {
      return [];
    }
  }

  /**
   * Remove a used recovery code
   * @param {string} userId - User ID
   * @param {number} codeIndex - Index of the used code
   */
  markRecoveryCodeUsed(userId, codeIndex) {
    const codes = this.getRecoveryCodes(userId);
    if (codeIndex >= 0 && codeIndex < codes.length) {
      codes.splice(codeIndex, 1);
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE user_mfa SET recovery_codes = ?, updated_at = ?
        WHERE user_id = ?
      `).run(JSON.stringify(codes), now, userId);
    }
  }

  /**
   * Create an MFA challenge for login
   * @param {string} userId - User ID
   * @param {string} challengeType - Type of challenge (totp, email, recovery)
   * @param {string} codeHash - Hashed code for email challenges
   * @param {number} expiresInMinutes - Expiry time in minutes
   * @param {string} sessionDuration - Session duration for post-MFA token (24h, 7d, 30d)
   * @param {number} attempts - Wrong codes already tried, when this replaces a challenge
   * @returns {{id: string, expiresAt: string}}
   */
  createMfaChallenge(userId, challengeType, codeHash = null, expiresInMinutes = 10, sessionDuration = '24h', attempts = 0) {
    const id = uuidv4();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + expiresInMinutes * 60 * 1000).toISOString();

    // Clean up any existing challenges for this user
    this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(userId);

    this.db.prepare(`
      INSERT INTO mfa_challenges (id, user_id, challenge_type, code_hash, expires_at, created_at, session_duration, attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, challengeType, codeHash, expiresAt, now.toISOString(), sessionDuration, attempts);

    return { id, expiresAt };
  }

  /**
   * Get MFA challenge by ID
   * @param {string} challengeId - Challenge ID
   * @returns {Object|null} Challenge details or null
   */
  getMfaChallenge(challengeId) {
    // Defensive check for valid challengeId
    if (!challengeId || typeof challengeId !== 'string') {
      console.error('getMfaChallenge called with invalid challengeId:', challengeId);
      return null;
    }

    const row = this.db.prepare(`
      SELECT * FROM mfa_challenges
      WHERE id = ? AND verified_at IS NULL
    `).get(challengeId);

    if (!row) return null;
    if (new Date(row.expires_at) < new Date()) {
      // Expired, clean up
      this.db.prepare('DELETE FROM mfa_challenges WHERE id = ?').run(challengeId);
      return null;
    }

    return {
      id: row.id,
      userId: row.user_id,
      challengeType: row.challenge_type,
      codeHash: row.code_hash,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      sessionDuration: row.session_duration || '24h',
      attempts: row.attempts || 0
    };
  }

  /**
   * Count a wrong code against a challenge, and remove it at the limit (v2.185.4)
   * @returns {number} Tries left
   */
  countWrongMfaCode(challengeId, limit) {
    this.db.prepare('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE id = ?').run(challengeId);
    const tried = this.db.prepare('SELECT attempts FROM mfa_challenges WHERE id = ?').get(challengeId)?.attempts ?? limit;
    if (tried >= limit) this.deleteMfaChallenge(challengeId);
    return Math.max(0, limit - tried);
  }

  /**
   * Mark MFA challenge as verified
   * @param {string} challengeId - Challenge ID
   */
  markMfaChallengeVerified(challengeId) {
    this.db.prepare(`
      UPDATE mfa_challenges SET verified_at = ?
      WHERE id = ?
    `).run(new Date().toISOString(), challengeId);
  }

  /**
   * Delete MFA challenge
   * @param {string} challengeId - Challenge ID
   */
  deleteMfaChallenge(challengeId) {
    this.db.prepare('DELETE FROM mfa_challenges WHERE id = ?').run(challengeId);
  }

  /**
   * Clean up expired MFA challenges
   * @returns {number} Number of challenges deleted
   */
  cleanupExpiredMfaChallenges() {
    const result = this.db.prepare(`
      DELETE FROM mfa_challenges
      WHERE expires_at < datetime('now')
    `).run();
    return result.changes;
  }

  // ============ Activity Log Methods (updated v2.16.0 for privacy) ============

  /**
   * Log an activity event
   * IP and userAgent in metadata should be pre-anonymized by caller (v2.16.0)
   * Timestamps are rounded to 15-minute intervals for privacy
   * @param {string|null} userId - User ID (null for anonymous actions)
   * @param {string} actionType - Type of action (login, logout, password_change, etc.)
   * @param {string|null} resourceType - Type of resource (user, wave, ping, etc.)
   * @param {string|null} resourceId - ID of the affected resource
   * @param {Object} metadata - Additional context (ip, userAgent, etc.) - should be anonymized
   * @returns {string} Activity log entry ID
   */
  logActivity(userId, actionType, resourceType = null, resourceId = null, metadata = {}) {
    const id = `act-${uuidv4()}`;
    // Round timestamp to 15-minute intervals for privacy
    const timestamp = roundTimestamp(new Date(), 15);

    this.db.prepare(`
      INSERT INTO activity_log (id, user_id, action_type, resource_type, resource_id, ip_address, user_agent, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      userId,
      actionType,
      resourceType,
      resourceId,
      metadata.ip || null,
      metadata.userAgent || null,
      JSON.stringify(metadata),
      timestamp
    );

    return id;
  }

  /**
   * Get activity log entries with filters
   * @param {Object} filters - Filter options
   * @param {string} filters.userId - Filter by user ID
   * @param {string} filters.actionType - Filter by action type
   * @param {string} filters.resourceType - Filter by resource type
   * @param {string} filters.resourceId - Filter by resource ID
   * @param {string} filters.startDate - Filter by start date (ISO string)
   * @param {string} filters.endDate - Filter by end date (ISO string)
   * @param {number} filters.limit - Max entries to return (default 100)
   * @param {number} filters.offset - Offset for pagination (default 0)
   * @returns {Object} { entries, total }
   */
  getActivityLog(filters = {}) {
    const conditions = [];
    const params = [];

    if (filters.userId) {
      conditions.push('user_id = ?');
      params.push(filters.userId);
    }
    if (filters.actionType) {
      conditions.push('action_type = ?');
      params.push(filters.actionType);
    }
    if (filters.resourceType) {
      conditions.push('resource_type = ?');
      params.push(filters.resourceType);
    }
    if (filters.resourceId) {
      conditions.push('resource_id = ?');
      params.push(filters.resourceId);
    }
    if (filters.startDate) {
      conditions.push('created_at >= ?');
      params.push(filters.startDate);
    }
    if (filters.endDate) {
      conditions.push('created_at <= ?');
      params.push(filters.endDate);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = filters.limit || 100;
    const offset = filters.offset || 0;

    // Get total count
    const countRow = this.db.prepare(`
      SELECT COUNT(*) as count FROM activity_log ${whereClause}
    `).get(...params);

    // Get entries with user info
    const entries = this.db.prepare(`
      SELECT
        a.*,
        u.handle as user_handle,
        u.display_name as user_display_name
      FROM activity_log a
      LEFT JOIN users u ON a.user_id = u.id
      ${whereClause}
      ORDER BY a.created_at DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    // Parse metadata JSON
    return {
      activities: entries.map(e => ({
        ...e,
        metadata: e.metadata ? JSON.parse(e.metadata) : {}
      })),
      total: countRow.count
    };
  }

  /**
   * Get activity log for a specific user
   * @param {string} userId - User ID
   * @param {number} limit - Max entries (default 50)
   * @returns {Array} Activity entries
   */
  getUserActivityLog(userId, limit = 50) {
    const entries = this.db.prepare(`
      SELECT * FROM activity_log
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `).all(userId, limit);

    return entries.map(e => ({
      ...e,
      metadata: e.metadata ? JSON.parse(e.metadata) : {}
    }));
  }

  /**
   * Clean up old activity log entries
   * @param {number} daysOld - Delete entries older than this many days (default 90)
   * @returns {number} Number of entries deleted
   */
  cleanupOldActivityLogs(daysOld = 90) {
    const result = this.db.prepare(`
      DELETE FROM activity_log
      WHERE created_at < datetime('now', '-' || ? || ' days')
    `).run(daysOld);
    return result.changes;
  }

  /**
   * Get activity summary/statistics
   * @param {number} days - Number of days to summarize (default 7)
   * @returns {Object} Activity statistics
   */
  getActivityStats(days = 7) {
    const stats = this.db.prepare(`
      SELECT
        action_type,
        COUNT(*) as count
      FROM activity_log
      WHERE created_at >= datetime('now', '-' || ? || ' days')
      GROUP BY action_type
      ORDER BY count DESC
    `).all(days);

    const totalLogins = this.db.prepare(`
      SELECT COUNT(*) as count FROM activity_log
      WHERE action_type = 'login' AND created_at >= datetime('now', '-' || ? || ' days')
    `).get(days);

    const failedLogins = this.db.prepare(`
      SELECT COUNT(*) as count FROM activity_log
      WHERE action_type = 'login_failed' AND created_at >= datetime('now', '-' || ? || ' days')
    `).get(days);

    const uniqueUsers = this.db.prepare(`
      SELECT COUNT(DISTINCT user_id) as count FROM activity_log
      WHERE user_id IS NOT NULL AND created_at >= datetime('now', '-' || ? || ' days')
    `).get(days);

    return {
      byActionType: stats,
      totalLogins: totalLogins.count,
      failedLogins: failedLogins.count,
      uniqueActiveUsers: uniqueUsers.count,
      periodDays: days
    };
  }

  requestHandleChange(userId, newHandle) {
    const user = this.findUserById(userId);
    if (!user) return { success: false, error: 'User not found' };

    // Check if handle is taken
    const existing = this.db.prepare('SELECT id FROM users WHERE handle = ? COLLATE NOCASE AND id != ?').get(newHandle, userId);
    if (existing) return { success: false, error: 'Handle is already taken' };

    // Check cooldown (30 days)
    if (user.lastHandleChange) {
      const daysSince = (Date.now() - new Date(user.lastHandleChange).getTime()) / (1000 * 60 * 60 * 24);
      if (daysSince < 30) {
        return { success: false, error: `You can change your handle again in ${Math.ceil(30 - daysSince)} days` };
      }
    }

    // Check if handle was recently used by someone else (90 day reservation)
    const recentlyUsed = this.db.prepare(`
      SELECT 1 FROM handle_history
      WHERE old_handle = ? COLLATE NOCASE
      AND changed_at > datetime('now', '-90 days')
    `).get(newHandle);
    if (recentlyUsed) return { success: false, error: 'This handle was recently used and is reserved for 90 days' };

    // Create request
    const request = {
      id: `req-${uuidv4()}`,
      userId,
      currentHandle: user.handle,
      newHandle: newHandle,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };

    this.db.prepare(`
      INSERT INTO handle_requests (id, user_id, current_handle, new_handle, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(request.id, request.userId, request.currentHandle, request.newHandle, request.status, request.createdAt);

    return { success: true, request };
  }

  approveHandleChange(requestId, adminId) {
    const admin = this.findUserById(adminId);
    if (!admin?.isAdmin) return { success: false, error: 'Not authorized' };

    const request = this.db.prepare('SELECT * FROM handle_requests WHERE id = ?').get(requestId);
    if (!request || request.status !== 'pending') {
      return { success: false, error: 'Request not found or already processed' };
    }
    // A request made before reserved handles existed must not slip through on
    // approval — there is no administrator override (security audit R-04).
    if (isReservedHandle(request.new_handle)) {
      return { success: false, error: 'That handle is reserved' };
    }

    const user = this.findUserById(request.user_id);
    if (!user) return { success: false, error: 'User not found' };

    const now = new Date().toISOString();

    // Store old handle in history
    this.db.prepare('INSERT INTO handle_history (user_id, old_handle, changed_at) VALUES (?, ?, ?)').run(user.id, user.handle, now);

    // Update handle
    this.db.prepare('UPDATE users SET handle = ?, last_handle_change = ? WHERE id = ?').run(request.new_handle, now, user.id);

    // Update request
    this.db.prepare(`
      UPDATE handle_requests SET status = 'approved', processed_at = ?, processed_by = ? WHERE id = ?
    `).run(now, adminId, requestId);

    return { success: true };
  }

  rejectHandleChange(requestId, adminId, reason) {
    const admin = this.findUserById(adminId);
    if (!admin?.isAdmin) return { success: false, error: 'Not authorized' };

    const request = this.db.prepare('SELECT * FROM handle_requests WHERE id = ?').get(requestId);
    if (!request || request.status !== 'pending') {
      return { success: false, error: 'Request not found or already processed' };
    }

    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE handle_requests SET status = 'rejected', reason = ?, processed_at = ?, processed_by = ? WHERE id = ?
    `).run(reason, now, adminId, requestId);

    return { success: true };
  }

  getPendingHandleRequests() {
    return this.db.prepare(`
      SELECT * FROM handle_requests WHERE status = 'pending' ORDER BY created_at DESC
    `).all().map(r => ({
      id: r.id,
      userId: r.user_id,
      currentHandle: r.current_handle,
      newHandle: r.new_handle,
      status: r.status,
      reason: r.reason,
      createdAt: r.created_at,
      processedAt: r.processed_at,
      processedBy: r.processed_by,
    }));
  }

  searchUsers(query, excludeUserId) {
    if (!query || query.length < 2) return [];
    const pattern = `%${query}%`;
    const rows = this.stmts.searchUsers.all(excludeUserId, pattern, pattern);
    return rows.map(r => ({
      id: r.id,
      handle: r.handle,
      displayName: r.display_name,
      avatar: r.avatar,
      status: r.status,
      nodeName: r.node_name,
    }));
  }

  // Admin user search - returns more details including email and MFA status
  adminSearchUsers(query) {
    if (!query || query.length < 1) return [];
    const pattern = `%${query}%`;
    const rows = this.db.prepare(`
      SELECT u.id, u.handle, u.display_name, u.email, u.avatar, u.avatar_url, u.is_admin, u.role, u.created_at,
             u.account_status, u.moderation_reason, u.moderated_at,
             CASE WHEN m.totp_enabled = 1 OR m.email_mfa_enabled = 1 THEN 1 ELSE 0 END as mfa_enabled,
             m.totp_enabled, m.email_mfa_enabled
      FROM users u
      LEFT JOIN user_mfa m ON u.id = m.user_id
      WHERE u.handle LIKE ? OR u.email LIKE ? OR u.display_name LIKE ? OR u.email_hash = ?
      ORDER BY u.handle
      LIMIT 20
    `).all(pattern, pattern, pattern, query.includes('@') ? hashEmail(query) : null);

    return rows.map(r => {
      // Determine role: use role column if present, otherwise derive from is_admin for backward compat
      const role = r.role || (r.is_admin === 1 ? 'admin' : 'user');
      return {
        id: r.id,
        handle: r.handle,
        displayName: r.display_name,
        email: r.email,
        avatar: r.avatar,
        avatarUrl: r.avatar_url,
        isAdmin: role === 'admin',
        role: role,
        createdAt: r.created_at,
        accountStatus: r.account_status || 'active',
        moderationReason: r.moderation_reason || null,
        moderatedAt: r.moderated_at || null,
        mfaEnabled: r.mfa_enabled === 1,
        totpEnabled: r.totp_enabled === 1,
        emailMfaEnabled: r.email_mfa_enabled === 1,
      };
    });
  }

  // === Contact Methods ===
  getContactsForUser(userId) {
    // Get local user contacts
    // `mutual`: they have you as a contact too, which is what lets either of
    // you ring the other (v2.145.0).
    const localRows = this.db.prepare(`
      SELECT u.id, u.handle, u.display_name, u.avatar, u.avatar_url, u.status, NULL as node_name,
             EXISTS (SELECT 1 FROM contacts back WHERE back.user_id = c.contact_id AND back.contact_id = c.user_id) AS mutual
      FROM contacts c
      JOIN users u ON c.contact_id = u.id
      WHERE c.user_id = ?
    `).all(userId);

    // Get remote user contacts (federated follows). An id that someone here has
    // means them, never another server's person who uses it too (v2.185.14).
    const remoteRows = this.db.prepare(`
      SELECT ru.id, ru.handle, ru.display_name, ru.avatar, ru.avatar_url, 'online' as status, ru.node_name
      FROM contacts c
      JOIN remote_users ru ON ru.rowid = (SELECT r.rowid FROM remote_users r WHERE r.id = c.contact_id ORDER BY r.cached_at, r.rowid LIMIT 1)
      WHERE c.user_id = ? AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = c.contact_id)
    `).all(userId);

    const allRows = [...localRows, ...remoteRows];

    return allRows.map(r => ({
      id: r.id,
      handle: r.handle,
      name: r.display_name,
      avatar: r.avatar,
      avatarUrl: r.avatar_url,
      status: r.status,
      nodeName: r.node_name || null,
      isRemote: !!r.node_name,
      mutual: r.mutual === 1,
    }));
  }

  // === GIF Favorites (v2.59.0) ===
  getGifFavorites(userId, limit = 100, offset = 0) {
    const rows = this.db.prepare(`
      SELECT provider, gif_id, url, preview, width, height, title
      FROM gif_favorites
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `).all(userId, limit, offset);
    return rows.map(r => ({
      id: r.gif_id,
      provider: r.provider,
      url: r.url,
      preview: r.preview,
      width: r.width || 100,
      height: r.height || 100,
      title: r.title || '',
      favorited: true,
    }));
  }

  addGifFavorite(userId, gif) {
    this.db.prepare(`
      INSERT OR IGNORE INTO gif_favorites
        (user_id, provider, gif_id, url, preview, width, height, title, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      gif.provider,
      String(gif.id),
      gif.url,
      gif.preview,
      gif.width || null,
      gif.height || null,
      gif.title || '',
      new Date().toISOString()
    );
    return true;
  }

  removeGifFavorite(userId, provider, gifId) {
    const result = this.db.prepare(
      'DELETE FROM gif_favorites WHERE user_id = ? AND provider = ? AND gif_id = ?'
    ).run(userId, provider, String(gifId));
    return result.changes > 0;
  }

  countGifFavorites(userId) {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM gif_favorites WHERE user_id = ?').get(userId);
    return row.c;
  }

  addContact(userId, contactId) {
    try {
      this.db.prepare('INSERT INTO contacts (user_id, contact_id, added_at) VALUES (?, ?, ?)').run(userId, contactId, new Date().toISOString());
      return true;
    } catch (err) {
      // Unique constraint violation means already exists
      return false;
    }
  }

  removeContact(userId, contactId) {
    const result = this.db.prepare('DELETE FROM contacts WHERE user_id = ? AND contact_id = ?').run(userId, contactId);
    return result.changes > 0;
  }

  isContact(userId, contactId) {
    const row = this.db.prepare('SELECT 1 FROM contacts WHERE user_id = ? AND contact_id = ?').get(userId, contactId);
    return !!row;
  }

  // === Contact Request Methods ===
  createContactRequest(fromUserId, toUserId, message = null) {
    const fromUser = this.findUserById(fromUserId);
    const toUser = this.findUserById(toUserId);
    if (!fromUser || !toUser) return { error: 'User not found' };
    if (fromUserId === toUserId) return { error: 'Cannot add yourself as a contact' };
    if (this.isContact(fromUserId, toUserId)) return { error: 'Already a contact' };
    if (this.isBlocked(toUserId, fromUserId)) return { error: 'Cannot send request to this user' };

    // Check for existing pending request
    const existing = this.db.prepare(`
      SELECT id, from_user_id FROM contact_requests
      WHERE status = 'pending' AND (
        (from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?)
      )
    `).get(fromUserId, toUserId, toUserId, fromUserId);

    if (existing) {
      return { error: existing.from_user_id === fromUserId ? 'Request already pending' : 'This user has already sent you a request' };
    }

    const request = {
      id: uuidv4(),
      from_user_id: fromUserId,
      to_user_id: toUserId,
      message: message,
      status: 'pending',
      created_at: new Date().toISOString(),
    };

    this.db.prepare(`
      INSERT INTO contact_requests (id, from_user_id, to_user_id, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(request.id, request.from_user_id, request.to_user_id, request.message, request.status, request.created_at);

    return {
      ...request,
      from_user: { id: fromUser.id, handle: fromUser.handle, displayName: fromUser.displayName, avatar: fromUser.avatar },
      to_user: { id: toUser.id, handle: toUser.handle, displayName: toUser.displayName, avatar: toUser.avatar },
    };
  }

  getContactRequestsForUser(userId) {
    const rows = this.db.prepare(`
      SELECT cr.*, u.id as fu_id, u.handle as fu_handle, u.display_name as fu_display_name, u.avatar as fu_avatar
      FROM contact_requests cr
      JOIN users u ON cr.from_user_id = u.id
      WHERE cr.to_user_id = ? AND cr.status = 'pending'
    `).all(userId);

    return rows.map(r => ({
      id: r.id,
      from_user_id: r.from_user_id,
      to_user_id: r.to_user_id,
      message: r.message,
      status: r.status,
      created_at: r.created_at,
      responded_at: r.responded_at,
      from_user: { id: r.fu_id, handle: r.fu_handle, displayName: r.fu_display_name, avatar: r.fu_avatar },
    }));
  }

  getSentContactRequests(userId) {
    const rows = this.db.prepare(`
      SELECT cr.*, u.id as tu_id, u.handle as tu_handle, u.display_name as tu_display_name, u.avatar as tu_avatar
      FROM contact_requests cr
      JOIN users u ON cr.to_user_id = u.id
      WHERE cr.from_user_id = ? AND cr.status = 'pending'
    `).all(userId);

    return rows.map(r => ({
      id: r.id,
      from_user_id: r.from_user_id,
      to_user_id: r.to_user_id,
      message: r.message,
      status: r.status,
      created_at: r.created_at,
      responded_at: r.responded_at,
      to_user: { id: r.tu_id, handle: r.tu_handle, displayName: r.tu_display_name, avatar: r.tu_avatar },
    }));
  }

  getContactRequest(requestId) {
    return this.db.prepare('SELECT * FROM contact_requests WHERE id = ?').get(requestId);
  }

  acceptContactRequest(requestId, userId) {
    const request = this.getContactRequest(requestId);
    if (!request) return { error: 'Request not found' };
    if (request.to_user_id !== userId) return { error: 'Not authorized' };
    if (request.status !== 'pending') return { error: 'Request already processed' };

    const now = new Date().toISOString();

    // Update request
    this.db.prepare('UPDATE contact_requests SET status = ?, responded_at = ? WHERE id = ?').run('accepted', now, requestId);

    // Create mutual contacts
    this.addContact(request.from_user_id, request.to_user_id);
    this.addContact(request.to_user_id, request.from_user_id);

    return { success: true, request: { ...request, status: 'accepted', responded_at: now } };
  }

  declineContactRequest(requestId, userId) {
    const request = this.getContactRequest(requestId);
    if (!request) return { error: 'Request not found' };
    if (request.to_user_id !== userId) return { error: 'Not authorized' };
    if (request.status !== 'pending') return { error: 'Request already processed' };

    const now = new Date().toISOString();
    this.db.prepare('UPDATE contact_requests SET status = ?, responded_at = ? WHERE id = ?').run('declined', now, requestId);

    return { success: true, request: { ...request, status: 'declined', responded_at: now } };
  }

  cancelContactRequest(requestId, userId) {
    const request = this.getContactRequest(requestId);
    if (!request) return { error: 'Request not found' };
    if (request.from_user_id !== userId) return { error: 'Not authorized' };
    if (request.status !== 'pending') return { error: 'Request already processed' };

    this.db.prepare('DELETE FROM contact_requests WHERE id = ?').run(requestId);
    return { success: true };
  }

  getPendingRequestBetween(userId1, userId2) {
    return this.db.prepare(`
      SELECT * FROM contact_requests
      WHERE status = 'pending' AND (
        (from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?)
      )
    `).get(userId1, userId2, userId2, userId1);
  }

  // === Group Methods ===
  getGroupsForUser(userId) {
    const rows = this.db.prepare(`
      SELECT g.*, gm.role,
        (SELECT COUNT(*) FROM crew_members WHERE crew_id = g.id) as member_count
      FROM crews g
      JOIN crew_members gm ON g.id = gm.crew_id
      WHERE gm.user_id = ?
    `).all(userId);

    return rows.map(r => ({
      id: r.id,
      name: r.auto_named ? this.groupLabel(r.id) : r.name,
      autoNamed: !!r.auto_named,
      description: r.description,
      createdBy: r.created_by,
      createdAt: r.created_at,
      memberCount: r.member_count,
      role: r.role,
      waveCount: this.groupWaveIds(r.id).length,
    }));
  }

  /**
   * The name of a group that has not been named (v2.132.0): its people, in the
   * order they joined, then anyone invited and not yet answered. "Mal & Zoe",
   * "Mal, Zoe & Wash", past four "Mal, Zoe, Wash +3". Never stored.
   */
  groupLabel(groupId) {
    const names = this.db.prepare(`
      SELECT COALESCE(NULLIF(u.display_name, ''), u.handle) AS n FROM crew_members gm
      JOIN users u ON u.id = gm.user_id WHERE gm.crew_id = ?
      ORDER BY gm.joined_at, CASE gm.role WHEN 'admin' THEN 0 ELSE 1 END, u.handle
    `).all(groupId).map(r => r.n);
    const seen = new Set(names);
    for (const r of this.db.prepare(`
      SELECT COALESCE(NULLIF(u.display_name, ''), u.handle) AS n FROM wave_invitations wi
      JOIN waves w ON w.id = wi.wave_id JOIN users u ON u.id = wi.invited_user_id
      WHERE w.crew_id = ? AND w.privacy IN ('group', 'crew') AND wi.expires_at > ?
      ORDER BY wi.created_at
    `).all(groupId, new Date().toISOString())) {
      if (!seen.has(r.n)) { seen.add(r.n); names.push(r.n); }
    }
    if (names.length === 0) return 'Group';
    if (names.length === 1) return names[0];
    if (names.length <= 4) return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
    return `${names.slice(0, 3).join(', ')} +${names.length - 3}`;
  }

  /** The waves that belong to a group (its crew waves). */
  groupWaveIds(groupId) {
    return this.db.prepare("SELECT id FROM waves WHERE crew_id = ? AND privacy IN ('group', 'crew') ORDER BY created_at")
      .all(groupId).map(r => r.id);
  }

  /** A group named after its people (v2.132.0). Membership is the caller's to add. */
  createAutoGroup(createdBy) {
    const now = new Date().toISOString();
    const id = `group-${uuidv4()}`;
    this.db.prepare("INSERT INTO crews (id, name, description, created_by, created_at, auto_named) VALUES (?, '', '', ?, ?, 1)")
      .run(id, createdBy, now);
    return id;
  }

  /** Make a wave a group wave of `groupId`. Who can read it is then the group. */
  setWaveGroup(waveId, groupId) {
    this.db.prepare("UPDATE waves SET privacy = 'group', crew_id = ?, updated_at = ? WHERE id = ?")
      .run(groupId, new Date().toISOString(), waveId);
    return this.getWave(waveId);
  }

  getGroup(groupId) {
    const row = this.db.prepare('SELECT * FROM crews WHERE id = ?').get(groupId);
    if (!row) return null;
    return {
      id: row.id,
      name: row.auto_named ? this.groupLabel(row.id) : row.name,
      autoNamed: !!row.auto_named,
      description: row.description,
      createdBy: row.created_by,
      createdAt: row.created_at,
    };
  }

  getGroupMembers(groupId) {
    const rows = this.db.prepare(`
      SELECT u.id, u.handle, u.display_name, u.avatar, u.status, gm.role, gm.joined_at
      FROM crew_members gm
      JOIN users u ON gm.user_id = u.id
      WHERE gm.crew_id = ?
    `).all(groupId);

    return rows.map(r => ({
      id: r.id,
      handle: r.handle,
      name: r.display_name,
      avatar: r.avatar,
      status: r.status,
      role: r.role,
      joinedAt: r.joined_at,
    }));
  }

  isGroupMember(groupId, userId) {
    const row = this.db.prepare('SELECT 1 FROM crew_members WHERE crew_id = ? AND user_id = ?').get(groupId, userId);
    return !!row;
  }

  isGroupAdmin(groupId, userId) {
    const row = this.db.prepare("SELECT 1 FROM crew_members WHERE crew_id = ? AND user_id = ? AND role = 'admin'").get(groupId, userId);
    return !!row;
  }

  // v2.88.0 — a crew's own role for one member: 'admin' | 'moderator' | 'member'
  // (null when they are not a member at all). Crew staff inherit the matching
  // standing in waves owned by that crew.
  getGroupRole(groupId, userId) {
    if (!groupId || !userId) return null;
    const row = this.db.prepare('SELECT role FROM crew_members WHERE crew_id = ? AND user_id = ?').get(groupId, userId);
    return row ? row.role : null;
  }

  // ===== Per-wave roles (v2.88.0) — raw blob access; see lib/wave-roles.js =====
  getWaveRolesRow(waveId) {
    const row = this.db.prepare('SELECT role_blob, iv FROM wave_roles_encrypted WHERE wave_id = ?').get(waveId);
    return row ? { blob: row.role_blob, iv: row.iv } : null;
  }

  setWaveRolesRow(waveId, blob, iv) {
    this.db.prepare(`
      INSERT INTO wave_roles_encrypted (wave_id, role_blob, iv, updated_at)
      VALUES (?, ?, ?, strftime('%s','now'))
      ON CONFLICT(wave_id) DO UPDATE SET role_blob = excluded.role_blob, iv = excluded.iv, updated_at = excluded.updated_at
    `).run(waveId, blob, iv);
  }

  deleteWaveRolesRow(waveId) {
    this.db.prepare('DELETE FROM wave_roles_encrypted WHERE wave_id = ?').run(waveId);
  }

  createGroup(data) {
    const now = new Date().toISOString();
    const group = {
      id: `group-${uuidv4()}`,
      name: data.name.slice(0, 100),
      description: (data.description || '').slice(0, 500),
      createdBy: data.createdBy,
      createdAt: now,
    };

    this.db.prepare('INSERT INTO crews (id, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(group.id, group.name, group.description, group.createdBy, group.createdAt);

    // Add creator as admin
    this.db.prepare("INSERT INTO crew_members (crew_id, user_id, role, joined_at) VALUES (?, ?, 'admin', ?)").run(group.id, data.createdBy, now);

    return group;
  }

  updateGroup(groupId, data) {
    const group = this.getGroup(groupId);
    if (!group) return null;

    const name = data.name ? data.name.slice(0, 100) : group.name;
    const description = data.description !== undefined ? data.description.slice(0, 500) : group.description;

    this.db.prepare('UPDATE crews SET name = ?, description = ? WHERE id = ?').run(name, description, groupId);
    // v2.132.0: naming a group stops it following its people; an empty name
    // (`autoNamed: true`) hands the name back to them.
    if (data.name) this.db.prepare('UPDATE crews SET auto_named = 0 WHERE id = ?').run(groupId);
    else if (data.autoNamed === true) this.db.prepare("UPDATE crews SET auto_named = 1, name = '' WHERE id = ?").run(groupId);

    return this.getGroup(groupId);
  }

  deleteGroup(groupId) {
    const result = this.db.prepare('DELETE FROM crews WHERE id = ?').run(groupId);
    return result.changes > 0;
  }

  addGroupMember(groupId, userId, role = 'member') {
    if (this.isGroupMember(groupId, userId)) {
      console.log(`👥 User ${userId} is already a member of group ${groupId}`);
      return false;
    }
    try {
      this.db.prepare('INSERT INTO crew_members (crew_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(groupId, userId, role, new Date().toISOString());
      console.log(`👥 Added user ${userId} to group ${groupId} as ${role}`);
      return true;
    } catch (err) {
      console.error(`❌ Failed to add user ${userId} to group ${groupId}:`, err.message);
      return false;
    }
  }

  removeGroupMember(groupId, userId) {
    const result = this.db.prepare('DELETE FROM crew_members WHERE crew_id = ? AND user_id = ?').run(groupId, userId);
    if (result.changes === 0) return false;

    // Remove from group wave participants
    this.db.prepare(`
      DELETE FROM wave_participants
      WHERE user_id = ? AND wave_id IN (
        SELECT id FROM waves WHERE (privacy = 'crew' OR privacy = 'group') AND crew_id = ?
      )
    `).run(userId, groupId);

    return true;
  }

  updateGroupMemberRole(groupId, userId, role) {
    const result = this.db.prepare('UPDATE crew_members SET role = ? WHERE crew_id = ? AND user_id = ?').run(role, groupId, userId);
    return result.changes > 0;
  }

  // === Group Invitation Methods ===
  createGroupInvitation(groupId, invitedBy, invitedUserId, message = null) {
    const group = this.getGroup(groupId);
    if (!group) return { error: 'Group not found' };

    const inviter = this.findUserById(invitedBy);
    const invitee = this.findUserById(invitedUserId);
    if (!inviter || !invitee) return { error: 'User not found' };
    if (invitedBy === invitedUserId) return { error: 'Cannot invite yourself' };
    if (!this.isGroupMember(groupId, invitedBy)) return { error: 'Only group members can invite others' };
    if (this.isGroupMember(groupId, invitedUserId)) return { error: 'User is already a group member' };
    if (this.isBlocked(invitedUserId, invitedBy)) return { error: 'Cannot invite this user' };

    // Check for existing pending invitation
    const existing = this.db.prepare(`
      SELECT 1 FROM crew_invitations WHERE crew_id = ? AND invited_user_id = ? AND status = 'pending'
    `).get(groupId, invitedUserId);
    if (existing) return { error: 'Invitation already pending for this user' };

    const invitation = {
      id: uuidv4(),
      group_id: groupId,
      invited_by: invitedBy,
      invited_user_id: invitedUserId,
      message,
      status: 'pending',
      created_at: new Date().toISOString(),
    };

    this.db.prepare(`
      INSERT INTO crew_invitations (id, crew_id, invited_by, invited_user_id, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(invitation.id, invitation.group_id, invitation.invited_by, invitation.invited_user_id, invitation.message, invitation.status, invitation.created_at);

    return {
      ...invitation,
      group: { id: group.id, name: group.name },
      invited_by_user: { id: inviter.id, handle: inviter.handle, displayName: inviter.displayName, avatar: inviter.avatar },
      invited_user: { id: invitee.id, handle: invitee.handle, displayName: invitee.displayName, avatar: invitee.avatar },
    };
  }

  getGroupInvitationsForUser(userId) {
    const rows = this.db.prepare(`
      SELECT gi.*,
        g.id as g_id, g.name as g_name, g.auto_named as g_auto, g.description as g_desc,
        u.id as u_id, u.handle as u_handle, u.display_name as u_display_name, u.avatar as u_avatar
      FROM crew_invitations gi
      JOIN crews g ON gi.crew_id = g.id
      JOIN users u ON gi.invited_by = u.id
      WHERE gi.invited_user_id = ? AND gi.status = 'pending'
    `).all(userId);

    return rows.map(r => ({
      id: r.id,
      group_id: r.crew_id, // Map from crew_id column
      invited_by: r.invited_by,
      invited_user_id: r.invited_user_id,
      message: r.message,
      status: r.status,
      created_at: r.created_at,
      responded_at: r.responded_at,
      group: { id: r.g_id, name: r.g_auto ? this.groupLabel(r.g_id) : r.g_name, description: r.g_desc },
      invited_by_user: { id: r.u_id, handle: r.u_handle, displayName: r.u_display_name, avatar: r.u_avatar },
    }));
  }

  getGroupInvitationsSent(groupId, userId) {
    const rows = this.db.prepare(`
      SELECT gi.*, u.id as u_id, u.handle as u_handle, u.display_name as u_display_name, u.avatar as u_avatar
      FROM crew_invitations gi
      JOIN users u ON gi.invited_user_id = u.id
      WHERE gi.crew_id = ? AND gi.invited_by = ? AND gi.status = 'pending'
    `).all(groupId, userId);

    return rows.map(r => ({
      id: r.id,
      group_id: r.crew_id, // Map from crew_id column
      invited_by: r.invited_by,
      invited_user_id: r.invited_user_id,
      message: r.message,
      status: r.status,
      created_at: r.created_at,
      invited_user: { id: r.u_id, handle: r.u_handle, displayName: r.u_display_name, avatar: r.u_avatar },
    }));
  }

  getAllSentGroupInvitations(userId) {
    const rows = this.db.prepare(`
      SELECT gi.*, g.name as group_name, g.auto_named as group_auto,
             u.handle as invited_handle, u.display_name as invited_display_name,
             u.avatar as invited_avatar
      FROM crew_invitations gi
      JOIN crews g ON gi.crew_id = g.id
      JOIN users u ON gi.invited_user_id = u.id
      WHERE gi.invited_by = ? AND gi.status = 'pending'
      ORDER BY gi.created_at DESC
    `).all(userId);

    return rows.map(r => ({
      id: r.id,
      group_id: r.crew_id,
      group_name: r.group_auto ? this.groupLabel(r.crew_id) : r.group_name,
      invited_user_id: r.invited_user_id,
      invited_handle: r.invited_handle,
      invited_display_name: r.invited_display_name,
      invited_avatar: r.invited_avatar,
      status: r.status,
      created_at: r.created_at,
    }));
  }

  getGroupInvitation(invitationId) {
    const row = this.db.prepare('SELECT * FROM crew_invitations WHERE id = ?').get(invitationId);
    if (!row) return null;
    // Map crew_id to group_id for consistency with JavaScript code
    return {
      ...row,
      group_id: row.crew_id
    };
  }

  acceptGroupInvitation(invitationId, userId) {
    console.log(`👥 Accepting group invitation ${invitationId} for user ${userId}`);
    const invitation = this.getGroupInvitation(invitationId);
    if (!invitation) {
      console.log(`❌ Invitation ${invitationId} not found`);
      return { error: 'Invitation not found' };
    }
    if (invitation.invited_user_id !== userId) {
      console.log(`❌ User ${userId} not authorized for invitation ${invitationId}`);
      return { error: 'Not authorized' };
    }
    if (invitation.status !== 'pending') {
      console.log(`❌ Invitation ${invitationId} already processed: ${invitation.status}`);
      return { error: 'Invitation already processed' };
    }

    if (this.isGroupMember(invitation.group_id, userId)) {
      this.db.prepare('UPDATE crew_invitations SET status = ?, responded_at = ? WHERE id = ?').run('accepted', new Date().toISOString(), invitationId);
      console.log(`⚠️ User ${userId} already a member of group ${invitation.group_id}`);
      return { error: 'Already a group member' };
    }

    const now = new Date().toISOString();
    this.db.prepare('UPDATE crew_invitations SET status = ?, responded_at = ? WHERE id = ?').run('accepted', now, invitationId);
    const added = this.addGroupMember(invitation.group_id, userId, 'member');

    if (!added) {
      console.error(`❌ Failed to add user ${userId} to group ${invitation.group_id} after accepting invitation`);
    }

    const group = this.getGroup(invitation.group_id);
    console.log(`✅ Group invitation ${invitationId} accepted successfully`);
    return { success: true, invitation: { ...invitation, status: 'accepted', responded_at: now }, group: group ? { id: group.id, name: group.name } : null };
  }

  declineGroupInvitation(invitationId, userId) {
    const invitation = this.getGroupInvitation(invitationId);
    if (!invitation) return { error: 'Invitation not found' };
    if (invitation.invited_user_id !== userId) return { error: 'Not authorized' };
    if (invitation.status !== 'pending') return { error: 'Invitation already processed' };

    const now = new Date().toISOString();
    this.db.prepare('UPDATE crew_invitations SET status = ?, responded_at = ? WHERE id = ?').run('declined', now, invitationId);

    return { success: true, invitation: { ...invitation, status: 'declined', responded_at: now } };
  }

  cancelGroupInvitation(invitationId, userId) {
    const invitation = this.getGroupInvitation(invitationId);
    if (!invitation) return { error: 'Invitation not found' };
    if (invitation.invited_by !== userId) return { error: 'Not authorized' };
    if (invitation.status !== 'pending') return { error: 'Invitation already processed' };

    this.db.prepare('DELETE FROM crew_invitations WHERE id = ?').run(invitationId);
    return { success: true };
  }

  // === Moderation Methods ===
  // `nodeName`, here and below: the server they are on, where it isn't this one.
  // Ids are each server's own, so an id alone means the person here who has it
  // (v2.185.14 [SECURITY]: blocking an ally's person who used the id of someone
  // here blocked the one here).
  blockUser(userId, blockedUserId, nodeName = null) {
    const user = this.findUserById(userId);
    if (!user) return false;

    if (!nodeName && this.findUserById(blockedUserId)) {
      try {
        this.db.prepare('INSERT INTO blocks (id, user_id, blocked_user_id, blocked_at) VALUES (?, ?, ?, ?)').run(uuidv4(), userId, blockedUserId, new Date().toISOString());
        return true;
      } catch {
        return false;
      }
    }
    // v2.137.0: someone on another server. `blocks` points at users(id), so
    // this used to fail its foreign key and save nothing.
    const remote = this.getRemoteUser(blockedUserId, nodeName);
    if (!remote) return false;
    return this.blockRemoteUser(userId, { id: remote.id, nodeName: remote.nodeName, handle: remote.handle });
  }

  /** Block someone on another server, by their address (v2.137.0). */
  blockRemoteUser(userId, { id = null, nodeName, handle }) {
    if (!nodeName || !handle) return false;
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO remote_blocks (id, user_id, remote_user_id, node_name, handle, blocked_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`rblk-${uuidv4()}`, userId, id, nodeName, String(handle).toLowerCase(), new Date().toISOString());
    if (!result.changes && id) {
      // Blocked by address before the account was known here: record its id now.
      this.db.prepare('UPDATE remote_blocks SET remote_user_id = ? WHERE user_id = ? AND node_name = ? AND handle = ? AND remote_user_id IS NULL')
        .run(id, userId, nodeName, String(handle).toLowerCase());
    }
    return result.changes > 0;
  }

  /** Has this person blocked handle@nodeName, or whoever has this id there? (v2.137.0) */
  hasBlockedRemote(userId, nodeName, handle, id = null) {
    if (!nodeName || (!handle && !id)) return false;
    return !!this.db.prepare('SELECT 1 FROM remote_blocks WHERE user_id = ? AND node_name = ? AND (handle = ? OR remote_user_id = ?)')
      .get(userId, nodeName, handle ? String(handle).toLowerCase() : null, id ? String(id) : null);
  }

  /**
   * Everyone this person has blocked, here and on other servers, by id. Read
   * for what people here wrote, so an id that someone here has is in it only if
   * they are the one blocked (v2.185.14).
   */
  blockedIdsFor(userId) {
    return this.db.prepare(`
      SELECT blocked_user_id AS id FROM blocks WHERE user_id = ?
      UNION SELECT remote_user_id AS id FROM remote_blocks WHERE user_id = ? AND remote_user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = remote_blocks.remote_user_id)
    `).all(userId, userId).map(r => r.id);
  }

  unblockUser(userId, blockedUserId, nodeName = null) {
    if (!nodeName && this.db.prepare('DELETE FROM blocks WHERE user_id = ? AND blocked_user_id = ?').run(userId, blockedUserId).changes) return true;
    return this.db.prepare('DELETE FROM remote_blocks WHERE user_id = ? AND (remote_user_id = ? OR id = ?) AND node_name = COALESCE(?, node_name)')
      .run(userId, blockedUserId, blockedUserId, nodeName).changes > 0;
  }

  getBlockedUsers(userId) {
    const localRows = this.db.prepare(`
      SELECT b.*, u.handle, u.display_name, NULL as node_name FROM blocks b
      JOIN users u ON b.blocked_user_id = u.id
      WHERE b.user_id = ?
    `).all(userId);

    // v2.137.0: people on other servers. A block made by address before the
    // account was seen here has no id; it is unblocked by its own id.
    const remoteRows = this.db.prepare(`
      SELECT rb.id, rb.user_id, COALESCE(rb.remote_user_id, rb.id) AS blocked_user_id, rb.blocked_at,
             rb.handle, ru.display_name, rb.node_name
      FROM remote_blocks rb LEFT JOIN remote_users ru ON ru.id = rb.remote_user_id AND ru.node_name = rb.node_name
      WHERE rb.user_id = ?
    `).all(userId);

    const allRows = [...localRows, ...remoteRows];

    return allRows.map(r => ({
      id: r.id,
      userId: r.user_id,
      blockedUserId: r.blocked_user_id,
      blockedAt: r.blocked_at,
      handle: r.handle,
      displayName: r.display_name,
      nodeName: r.node_name || null,
      isRemote: !!r.node_name,
    }));
  }

  /** Has either of two people here blocked the other? For someone elsewhere: hasBlockedRemote(). */
  isBlocked(userId, otherUserId) {
    const row = this.db.prepare(`
      SELECT 1 FROM blocks WHERE
        (user_id = ? AND blocked_user_id = ?) OR (user_id = ? AND blocked_user_id = ?)
      LIMIT 1
    `).get(userId, otherUserId, otherUserId, userId);
    return !!row;
  }

  // ============ Direct calls (v2.145.0) ============

  /** Each has the other as a contact: the only people who may ring each other. */
  isMutualContact(a, b) {
    const n = this.db.prepare(`
      SELECT COUNT(*) AS n FROM contacts
      WHERE (user_id = ? AND contact_id = ?) OR (user_id = ? AND contact_id = ?)
    `).get(a, b, b, a).n;
    return n === 2;
  }

  createDirectCall({ id, callerId, calleeId, kind, state = 'ringing', endedAt = null }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO direct_calls (id, caller_id, callee_id, kind, state, created_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, callerId, calleeId, kind, state, now, endedAt ? now : null);
    return this.getDirectCall(id);
  }

  getDirectCall(id) {
    return this.db.prepare('SELECT * FROM direct_calls WHERE id = ?').get(id) || null;
  }

  /**
   * Move a call from one of `from` to `to`, or do nothing. The WHERE is the
   * lock: of two answers arriving together, exactly one changes the row.
   * Returns the call as it now is when this call moved it, else null.
   */
  moveDirectCall(id, from, to) {
    const now = new Date().toISOString();
    const placeholders = from.map(() => '?').join(', ');
    const result = this.db.prepare(`
      UPDATE direct_calls SET state = ?,
        answered_at = CASE WHEN ? = 'answered' THEN ? ELSE answered_at END,
        ended_at = CASE WHEN ? = 'answered' THEN ended_at ELSE ? END
      WHERE id = ? AND state IN (${placeholders})
    `).run(to, to, now, to, now, id, ...from);
    return result.changes ? this.getDirectCall(id) : null;
  }

  /** The call someone is ringing or talking in, if any. */
  liveDirectCallFor(userId) {
    return this.db.prepare(`
      SELECT * FROM direct_calls
      WHERE state IN ('ringing', 'answered') AND (caller_id = ? OR callee_id = ?)
      ORDER BY created_at DESC LIMIT 1
    `).get(userId, userId) || null;
  }

  /** Every live call: for the sweep. */
  liveDirectCalls() {
    return this.db.prepare(`SELECT * FROM direct_calls WHERE state IN ('ringing', 'answered')`).all();
  }

  /** Someone's calls, newest first. */
  listDirectCalls(userId, limit = 50) {
    return this.db.prepare(`
      SELECT * FROM direct_calls WHERE caller_id = ? OR callee_id = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(userId, userId, limit);
  }

  pruneDirectCalls(beforeIso) {
    return this.db.prepare(`
      DELETE FROM direct_calls WHERE created_at < ? AND state NOT IN ('ringing', 'answered')
    `).run(beforeIso).changes;
  }

  /** An install reports the builds it runs (v2.146.0). */
  recordClientVersion({ installId, platform, webVersion, appVersion }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO client_versions (install_id, platform, web_version, app_version, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (install_id) DO UPDATE SET
        platform = excluded.platform, web_version = excluded.web_version,
        app_version = excluded.app_version, last_seen = excluded.last_seen
    `).run(installId, platform, webVersion, appVersion, now, now);
  }

  /** Installs seen since `sinceIso`, counted by platform and versions. */
  clientVersionCounts(sinceIso) {
    return this.db.prepare(`
      SELECT platform, web_version AS webVersion, app_version AS appVersion,
             COUNT(*) AS installs, MAX(last_seen) AS lastSeen
      FROM client_versions WHERE last_seen >= ?
      GROUP BY platform, web_version, app_version
      ORDER BY platform, installs DESC
    `).all(sinceIso);
  }

  pruneClientVersions(beforeIso) {
    return this.db.prepare('DELETE FROM client_versions WHERE last_seen < ?').run(beforeIso).changes;
  }

  muteUser(userId, mutedUserId, nodeName = null) {
    const user = this.findUserById(userId);
    if (!user) return false;

    if (!nodeName && this.findUserById(mutedUserId)) {
      try {
        this.db.prepare('INSERT INTO mutes (id, user_id, muted_user_id, muted_at) VALUES (?, ?, ?, ?)').run(uuidv4(), userId, mutedUserId, new Date().toISOString());
        return true;
      } catch {
        return false;
      }
    }
    // v2.138.0: someone on another server (see remote_blocks).
    const remote = this.getRemoteUser(mutedUserId, nodeName);
    if (!remote) return false;
    return this.db.prepare(`
      INSERT OR IGNORE INTO remote_mutes (id, user_id, remote_user_id, node_name, handle, muted_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(`rmut-${uuidv4()}`, userId, remote.id, remote.nodeName, String(remote.handle).toLowerCase(), new Date().toISOString()).changes > 0;
  }

  /** Everyone this person has muted, here and on other servers, by id: as blockedIdsFor(). */
  mutedIdsFor(userId) {
    return this.db.prepare(`
      SELECT muted_user_id AS id FROM mutes WHERE user_id = ?
      UNION SELECT remote_user_id AS id FROM remote_mutes WHERE user_id = ? AND remote_user_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = remote_mutes.remote_user_id)
    `).all(userId, userId).map(r => r.id);
  }

  unmuteUser(userId, mutedUserId, nodeName = null) {
    if (!nodeName && this.db.prepare('DELETE FROM mutes WHERE user_id = ? AND muted_user_id = ?').run(userId, mutedUserId).changes) return true;
    return this.db.prepare('DELETE FROM remote_mutes WHERE user_id = ? AND (remote_user_id = ? OR id = ?) AND node_name = COALESCE(?, node_name)')
      .run(userId, mutedUserId, mutedUserId, nodeName).changes > 0;
  }

  getMutedUsers(userId) {
    // Get locally muted users
    const localRows = this.db.prepare(`
      SELECT m.*, u.handle, u.display_name, NULL as node_name FROM mutes m
      JOIN users u ON m.muted_user_id = u.id
      WHERE m.user_id = ?
    `).all(userId);

    // v2.138.0: people on other servers.
    const remoteRows = this.db.prepare(`
      SELECT rm.id, rm.user_id, COALESCE(rm.remote_user_id, rm.id) AS muted_user_id, rm.muted_at,
             rm.handle, ru.display_name, rm.node_name
      FROM remote_mutes rm LEFT JOIN remote_users ru ON ru.id = rm.remote_user_id AND ru.node_name = rm.node_name
      WHERE rm.user_id = ?
    `).all(userId);

    const allRows = [...localRows, ...remoteRows];

    return allRows.map(r => ({
      id: r.id,
      userId: r.user_id,
      mutedUserId: r.muted_user_id,
      mutedAt: r.muted_at,
      handle: r.handle,
      displayName: r.display_name,
      nodeName: r.node_name || null,
      isRemote: !!r.node_name,
    }));
  }

  isMuted(userId, otherUserId) {
    const row = this.db.prepare('SELECT 1 FROM mutes WHERE user_id = ? AND muted_user_id = ?').get(userId, otherUserId);
    return !!row;
  }

  // === Report Methods ===
  createReport(reporterId, type, targetId, reason, details = '') {
    const report = {
      id: uuidv4(),
      reporterId: reporterId,
      type: type,
      targetId: targetId,
      reason: reason,
      details: details || '',
      status: 'pending',
      createdAt: new Date().toISOString(),
    };

    this.db.prepare(`
      INSERT INTO reports (id, reporter_id, type, target_id, reason, details, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(report.id, report.reporterId, report.type, report.targetId, report.reason, report.details, report.status, report.createdAt);

    return report;
  }

  getReportsByUser(userId) {
    const rows = this.db.prepare(`
      SELECT * FROM reports WHERE reporter_id = ? ORDER BY created_at DESC
    `).all(userId);

    return rows.map(r => this._enrichReport(r));
  }

  getPendingReports(limit = 50, offset = 0) {
    const rows = this.db.prepare(`
      SELECT * FROM reports WHERE status = 'pending' ORDER BY created_at DESC LIMIT ? OFFSET ?
    `).all(limit, offset);

    return rows.map(r => this._enrichReport(r));
  }

  getReportsByStatus(status, limit = 50, offset = 0) {
    const rows = this.db.prepare(`
      SELECT * FROM reports WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?
    `).all(status, limit, offset);

    return rows.map(r => this._enrichReport(r));
  }

  getReportById(reportId) {
    const row = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
    if (!row) return null;
    return this._enrichReport(row);
  }

  getReports(filters = {}) {
    let sql = 'SELECT * FROM reports WHERE 1=1';
    const params = [];

    if (filters.status) {
      sql += ' AND status = ?';
      params.push(filters.status);
    }
    if (filters.type) {
      sql += ' AND type = ?';
      params.push(filters.type);
    }

    sql += ' ORDER BY created_at DESC';

    if (filters.limit) {
      sql += ' LIMIT ?';
      params.push(filters.limit);
      if (filters.offset) {
        sql += ' OFFSET ?';
        params.push(filters.offset);
      }
    }

    const rows = this.db.prepare(sql).all(...params);
    return rows.map(r => this._enrichReport(r));
  }

  resolveReport(reportId, resolution, resolvedBy, notes = null) {
    const report = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
    if (!report) return null;
    if (report.status !== 'pending') return null;

    const now = new Date().toISOString();
    const resolutionText = notes ? `${resolution}: ${notes}` : resolution;

    this.db.prepare(`
      UPDATE reports SET status = 'resolved', resolution = ?, resolved_at = ?, resolved_by = ? WHERE id = ?
    `).run(resolutionText, now, resolvedBy, reportId);

    return this.getReportById(reportId);
  }

  dismissReport(reportId, resolvedBy, reason = null) {
    const report = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
    if (!report) return null;
    if (report.status !== 'pending') return null;

    const now = new Date().toISOString();
    const resolutionText = reason ? `Dismissed: ${reason}` : 'Dismissed';

    this.db.prepare(`
      UPDATE reports SET status = 'dismissed', resolution = ?, resolved_at = ?, resolved_by = ? WHERE id = ?
    `).run(resolutionText, now, resolvedBy, reportId);

    return this.getReportById(reportId);
  }

  // Helper method to enrich report data with context
  _enrichReport(r) {
    const reporter = this.findUserById(r.reporter_id);
    let context = {};

    if (r.type === 'ping' || r.type === 'droplet' || r.type === 'message') {
      const reportedPing = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(r.target_id);
      if (reportedPing) {
        const author = this.findUserById(reportedPing.author_id);
        const wave = this.getWave(reportedPing.wave_id);
        context = {
          content: reportedPing.content,
          authorHandle: author?.handle,
          authorName: author?.displayName,
          createdAt: reportedPing.created_at,
          waveId: reportedPing.wave_id,
          waveName: wave?.title
        };
      } else {
        // One from another server, in a wave shared with it (v2.185.11).
        const remote = this.getRemotePing(r.target_id);
        const due = remote?.expiresAt && Date.parse(remote.expiresAt) <= Date.now();
        const author = remote && this.db.prepare('SELECT handle, display_name FROM remote_users WHERE id = ? AND node_name = ?').get(remote.authorId, remote.authorNode);
        if (remote) {
          context = {
            content: remote.deleted || due ? '' : remote.content,
            authorHandle: `${author?.handle || remote.authorId}@${remote.authorNode}`,
            authorName: author?.display_name || author?.handle,
            createdAt: remote.createdAt,
            waveId: remote.waveId,
            waveName: this.getWave(remote.waveId)?.title
          };
        }
      }
    } else if (r.type === 'wave') {
      const wave = this.getWave(r.target_id);
      if (wave) {
        const creator = this.findUserById(wave.createdBy);
        context = {
          title: wave.title,
          privacy: wave.privacy,
          creatorHandle: creator?.handle,
          creatorName: creator?.displayName
        };
      }
    } else if (r.type === 'user') {
      const user = this.findUserById(r.target_id);
      if (user) context = { handle: user.handle, displayName: user.displayName };
    }

    return {
      id: r.id,
      reporterId: r.reporter_id,
      type: r.type,
      targetId: r.target_id,
      reason: r.reason,
      details: r.details,
      status: r.status,
      resolution: r.resolution,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
      resolvedBy: r.resolved_by,
      reporterHandle: reporter?.handle,
      reporterName: reporter?.displayName,
      context,
    };
  }

  // === Warning Methods ===
  createWarning(userId, issuedBy, reason, reportId = null) {
    const id = `warn-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO warnings (id, user_id, issued_by, reason, report_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, userId, issuedBy, reason, reportId, now);

    // Log the moderation action
    this.logModerationAction(issuedBy, 'warning_issued', 'user', userId, reason);

    return { id, userId, issuedBy, reason, reportId, createdAt: now };
  }

  getWarningsByUser(userId) {
    const warnings = this.db.prepare(`
      SELECT w.*, u.handle as issued_by_handle, u.display_name as issued_by_name
      FROM warnings w
      LEFT JOIN users u ON w.issued_by = u.id
      WHERE w.user_id = ?
      ORDER BY w.created_at DESC
    `).all(userId);

    return warnings.map(w => ({
      id: w.id,
      userId: w.user_id,
      issuedBy: w.issued_by,
      issuedByHandle: w.issued_by_handle,
      issuedByName: w.issued_by_name,
      reason: w.reason,
      reportId: w.report_id,
      createdAt: w.created_at,
    }));
  }

  getUserWarningCount(userId) {
    const result = this.db.prepare('SELECT COUNT(*) as count FROM warnings WHERE user_id = ?').get(userId);
    return result?.count || 0;
  }

  // === Moderation Log Methods ===
  logModerationAction(adminId, actionType, targetType, targetId, reason = null, details = null) {
    const id = `modlog-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO moderation_log (id, admin_id, action_type, target_type, target_id, reason, details, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, adminId, actionType, targetType, targetId, reason, details, now);

    return { id, adminId, actionType, targetType, targetId, reason, details, createdAt: now };
  }

  // === Account Moderation Methods (v2.37.0) ===

  /**
   * Change an account's moderation status (batch 2C, CORTEX-SEC-010).
   *
   * A ban or disable ends every login the account has (access sessions and
   * refresh tokens) in the same transaction as the status change, so there is
   * no state in which the account is banned but a refresh token survives to be
   * redeemed once the ban is lifted. Reinstating ends them too: nothing issued
   * before the reinstatement is usable after it, which also covers logins left
   * from a ban recorded before this rule. The person signs in again.
   *
   * All or nothing: if the logins can't be ended the status is not changed and
   * the caller gets the error. `revoked` reports what was ended, or null when
   * the status did not change.
   */
  updateAccountStatus(userId, status, reason, moderatedBy) {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const before = this.getUserAccountStatus(userId);
      this.db.prepare(`
        UPDATE users SET account_status = ?, moderation_reason = ?, moderated_at = ?, moderated_by = ?
        WHERE id = ?
      `).run(status, reason, now, moderatedBy, userId);
      let revoked = null;
      if (before && (before.accountStatus !== 'active' || status !== 'active')) {
        revoked = this.revokeAllLogins(userId, status === 'active' ? 'account-reinstated' : `account-${status}`);
      }
      return { userId, status, reason, moderatedAt: now, moderatedBy, revoked };
    })();
  }

  getUserAccountStatus(userId) {
    const row = this.db.prepare('SELECT account_status, moderation_reason, moderated_at FROM users WHERE id = ?').get(userId);
    if (!row) return null;
    return {
      accountStatus: row.account_status || 'active',
      moderationReason: row.moderation_reason,
      moderatedAt: row.moderated_at,
    };
  }

  createAppeal(userId, appealText) {
    const id = `appeal-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO moderation_appeals (id, user_id, appeal_text, status, created_at)
      VALUES (?, ?, ?, 'pending', ?)
    `).run(id, userId, appealText, now);
    return { id, userId, appealText, status: 'pending', createdAt: now };
  }

  getPendingAppeals() {
    const rows = this.db.prepare(`
      SELECT a.*, u.handle as user_handle, u.display_name as user_display_name,
             u.account_status, u.moderation_reason, u.moderated_at
      FROM moderation_appeals a
      JOIN users u ON a.user_id = u.id
      WHERE a.status = 'pending'
      ORDER BY a.created_at ASC
    `).all();
    return rows.map(r => ({
      id: r.id,
      userId: r.user_id,
      userHandle: r.user_handle,
      userDisplayName: r.user_display_name,
      accountStatus: r.account_status,
      moderationReason: r.moderation_reason,
      moderatedAt: r.moderated_at,
      appealText: r.appeal_text,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  getAppealsByUser(userId) {
    const rows = this.db.prepare(`
      SELECT a.*, reviewer.handle as reviewed_by_handle
      FROM moderation_appeals a
      LEFT JOIN users reviewer ON a.reviewed_by = reviewer.id
      WHERE a.user_id = ?
      ORDER BY a.created_at DESC
    `).all(userId);
    return rows.map(r => ({
      id: r.id,
      appealText: r.appeal_text,
      status: r.status,
      adminResponse: r.admin_response,
      reviewedByHandle: r.reviewed_by_handle,
      reviewedAt: r.reviewed_at,
      createdAt: r.created_at,
    }));
  }

  resolveAppeal(appealId, status, adminResponse, reviewedBy) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE moderation_appeals SET status = ?, admin_response = ?, reviewed_by = ?, reviewed_at = ?
      WHERE id = ?
    `).run(status, adminResponse, reviewedBy, now, appealId);
    const appeal = this.db.prepare('SELECT * FROM moderation_appeals WHERE id = ?').get(appealId);
    return appeal ? {
      id: appeal.id,
      userId: appeal.user_id,
      status: appeal.status,
      adminResponse: appeal.admin_response,
      reviewedAt: now,
    } : null;
  }

  getPendingAppealCount() {
    const row = this.db.prepare('SELECT COUNT(*) as count FROM moderation_appeals WHERE status = ?').get('pending');
    return row?.count || 0;
  }

  hasRecentPendingAppeal(userId) {
    const row = this.db.prepare(`
      SELECT id FROM moderation_appeals
      WHERE user_id = ? AND status = 'pending'
      LIMIT 1
    `).get(userId);
    return !!row;
  }

  getModerationLog(limit = 50, offset = 0) {
    const logs = this.db.prepare(`
      SELECT ml.*, u.handle as admin_handle, u.display_name as admin_name
      FROM moderation_log ml
      LEFT JOIN users u ON ml.admin_id = u.id
      ORDER BY ml.created_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset);

    return logs.map(l => ({
      id: l.id,
      adminId: l.admin_id,
      adminHandle: l.admin_handle,
      adminName: l.admin_name,
      actionType: l.action_type,
      targetType: l.target_type,
      targetId: l.target_id,
      reason: l.reason,
      details: l.details,
      createdAt: l.created_at,
    }));
  }

  getModerationLogForTarget(targetType, targetId) {
    const logs = this.db.prepare(`
      SELECT ml.*, u.handle as admin_handle, u.display_name as admin_name
      FROM moderation_log ml
      LEFT JOIN users u ON ml.admin_id = u.id
      WHERE ml.target_type = ? AND ml.target_id = ?
      ORDER BY ml.created_at DESC
    `).all(targetType, targetId);

    return logs.map(l => ({
      id: l.id,
      adminId: l.admin_id,
      adminHandle: l.admin_handle,
      adminName: l.admin_name,
      actionType: l.action_type,
      targetType: l.target_type,
      targetId: l.target_id,
      reason: l.reason,
      details: l.details,
      createdAt: l.created_at,
    }));
  }

  // === Wave Methods ===
  getWavesForUser(userId, showArchived = false, showHidden = false, participation = null) {
    // v2.84.0 — one lookup for the whole list rather than a query per row.
    const mutedWaveIds = new Set(this.getMutedWaveIds(userId));
    const visibleCommunities = this.visibleCommunityIds(userId);
    const channelMemo = new Map();
    // Get user's crew IDs
    const userCrewIds = this.db.prepare('SELECT crew_id FROM crew_members WHERE user_id = ?').all(userId).map(r => r.crew_id);

    // Get blocked/muted user IDs for unread count calculation
    const blockedIds = this.blockedIdsFor(userId);
    const mutedIds = this.mutedIdsFor(userId);

    // v2.27.0: Build wave ID list from cache if participation module available
    let waveIds;
    if (participation) {
      const userWaveIds = participation.getUserWaves(userId);
      // Also include public waves and crew waves
      const publicWaves = this.db.prepare("SELECT id FROM waves WHERE privacy = 'public' AND (is_profile_wave IS NULL OR is_profile_wave = 0)").all().map(r => r.id);
      const crewWaves = userCrewIds.length > 0
        ? this.db.prepare(`SELECT id FROM waves WHERE (privacy = 'crew' OR privacy = 'group') AND crew_id IN (${userCrewIds.map(() => '?').join(',')}) AND (is_profile_wave IS NULL OR is_profile_wave = 0)`).all(...userCrewIds).map(r => r.id)
        : [];
      // Federated participant waves
      // v2.136.1: broadcasts only; a Verse-Wide wave kept to its people is listed by its rows.
      const fedWaves = this.db.prepare("SELECT id FROM waves WHERE (privacy = 'crossServer' OR privacy = 'cross-server') AND federation_audience = 'everyone' AND (is_profile_wave IS NULL OR is_profile_wave = 0)").all().map(r => r.id);
      // v2.134.0: narrowed Community waves someone is named in, holds a named
      // role for, or manages: no participant row needed.
      waveIds = [...new Set([...userWaveIds, ...publicWaves, ...crewWaves, ...fedWaves, ...this.audienceWaveIdsForUser(userId)])];
    } else {
      // Fallback: get from DB
      waveIds = this.db.prepare(`
        SELECT DISTINCT w.id FROM waves w
        LEFT JOIN wave_participants wp ON w.id = wp.wave_id AND wp.user_id = ?
        WHERE (
          w.privacy = 'public'
          OR (w.privacy = 'private' AND wp.user_id IS NOT NULL)
          OR (w.privacy = 'crossServer' AND wp.user_id IS NOT NULL)
          OR (w.privacy = 'cross-server' AND wp.user_id IS NOT NULL)
          OR (w.privacy = 'crossServer' AND w.federation_audience = 'everyone')
          OR (w.privacy = 'cross-server' AND w.federation_audience = 'everyone')
          OR ((w.privacy = 'crew' OR w.privacy = 'group') AND w.crew_id IN (${userCrewIds.map(() => '?').join(',') || 'NULL'}))
        )
        AND (w.is_profile_wave IS NULL OR w.is_profile_wave = 0)
      `).all(userId, ...userCrewIds).map(r => r.id);
      waveIds = [...new Set([...waveIds, ...this.audienceWaveIdsForUser(userId)])];
    }

    if (waveIds.length === 0) return [];

    // Fetch wave details for all IDs
    const placeholders = waveIds.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT w.*,
        u.display_name as creator_name, u.avatar as creator_avatar, u.handle as creator_handle,
        cr.name as crew_name, cr.auto_named as crew_auto,
        (SELECT COUNT(*) FROM pings WHERE wave_id = w.id AND deleted = 0) as ping_count
      FROM waves w
      LEFT JOIN users u ON w.created_by = u.id
      LEFT JOIN crews cr ON w.crew_id = cr.id
      WHERE w.id IN (${placeholders})
        AND (w.is_profile_wave IS NULL OR w.is_profile_wave = 0)
      ORDER BY w.updated_at DESC
    `).all(...waveIds);

    // Pass 1: resolve per-wave metadata and apply the visibility filter.
    // Metadata comes from the participation cache when present; otherwise
    // batch-load the plaintext fallback tables (one query each, not per-wave).
    const wpMap = new Map();
    const wcaMap = new Map();
    if (!participation && rows.length > 0) {
      const ids = rows.map(r => r.id);
      const ph = ids.map(() => '?').join(',');
      for (const wp of this.db.prepare(
        `SELECT wave_id, archived, last_read, pinned FROM wave_participants WHERE user_id = ? AND wave_id IN (${ph})`
      ).all(userId, ...ids)) {
        wpMap.set(wp.wave_id, wp);
      }
      for (const wca of this.db.prepare(
        `SELECT wave_id, category_id FROM wave_category_assignments WHERE user_id = ? AND wave_id IN (${ph})`
      ).all(userId, ...ids)) {
        wcaMap.set(wca.wave_id, wca.category_id);
      }
    }

    const visible = [];
    for (const r of rows) {
      let archived = 0, pinned = 0, hidden = 0, categoryId = null;
      if (participation) {
        const meta = participation.getMetadata(r.id, userId);
        archived = meta.archived || 0;
        pinned = meta.pinned || 0;
        hidden = meta.hidden || 0;
        categoryId = meta.categoryId || null;
      } else {
        const wp = wpMap.get(r.id);
        if (wp) {
          archived = wp.archived || 0;
          pinned = wp.pinned || 0;
        }
        const cid = wcaMap.get(r.id);
        if (cid) categoryId = cid;
      }

      // v2.128.0: a public wave in a Community channel only for those who
      // may see the channel, participant row or not.
      if (this.channelPublicWaveVisible(r, userId, channelMemo) === false) continue;

      // Filter based on mode
      if (showHidden) {
        if (hidden !== 1) continue; // Only show hidden waves in ghost mode
      } else if (showArchived) {
        if (archived !== 1 || hidden === 1) continue; // Only show archived, and not what is hidden (v2.185.10)
      } else {
        if (archived === 1 || hidden === 1) continue; // Exclude both
      }

      visible.push({ r, archived, pinned, hidden, categoryId });
    }

    // Pass 2: batch-load participants, unread counts, and category names for
    // the surviving waves (each is a single set-based query, not per-wave).
    const partMap = new Map();
    const unreadMap = new Map();
    const catNameMap = new Map();
    if (visible.length > 0) {
      const visibleIds = visible.map(v => v.r.id);
      const ph = visibleIds.map(() => '?').join(',');

      // Participants, grouped by wave
      for (const p of this.db.prepare(`
        SELECT wp.wave_id, u.id, u.display_name, u.avatar, u.status, u.handle
        FROM wave_participants wp
        JOIN users u ON wp.user_id = u.id
        WHERE wp.wave_id IN (${ph})
      `).all(...visibleIds)) {
        let list = partMap.get(p.wave_id);
        if (!list) { list = []; partMap.set(p.wave_id, list); }
        list.push({ id: p.id, name: p.display_name, avatar: p.avatar, status: p.status, handle: p.handle });
      }

      // Unread counts in a single aggregate query
      const blockedClause = blockedIds.length > 0
        ? `AND p.author_id NOT IN (${blockedIds.map(() => '?').join(',')})`
        : '';
      const mutedClause = mutedIds.length > 0
        ? `AND p.author_id NOT IN (${mutedIds.map(() => '?').join(',')})`
        : '';
      for (const uc of this.db.prepare(`
        SELECT p.wave_id, COUNT(*) as count FROM pings p
        WHERE p.wave_id IN (${ph})
          AND p.deleted = 0
          AND p.author_id != ?
          ${blockedClause}
          ${mutedClause}
          AND NOT EXISTS (SELECT 1 FROM ping_read_by prb WHERE prb.ping_id = p.id AND prb.user_id = ?)
        GROUP BY p.wave_id
      `).all(...visibleIds, userId, ...blockedIds, ...mutedIds, userId)) {
        unreadMap.set(uc.wave_id, uc.count);
      }

      // Category names for the distinct category ids in play
      const catIds = [...new Set(visible.map(v => v.categoryId).filter(Boolean))];
      if (catIds.length > 0) {
        const cph = catIds.map(() => '?').join(',');
        for (const c of this.db.prepare(`SELECT id, name FROM wave_categories WHERE id IN (${cph})`).all(...catIds)) {
          catNameMap.set(c.id, c.name);
        }
      }
    }

    return visible.map(({ r, archived, pinned, hidden, categoryId }) => ({
      id: r.id,
      title: r.title,
      privacy: r.privacy,
      crewId: r.crew_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      creator_name: r.creator_name || 'Unknown',
      creator_avatar: r.creator_avatar || '?',
      creator_handle: r.creator_handle || 'unknown',
      participants: partMap.get(r.id) || [],
      ping_count: r.ping_count,
      unread_count: unreadMap.get(r.id) || 0,
      is_participant: participation ? participation.isParticipant(r.id, userId) : true,
      is_archived: archived === 1,
      is_hidden: hidden === 1,
      crew_name: r.crew_auto ? this.groupLabel(r.crew_id) : r.crew_name,
      federationState: r.federation_state || 'local',
      originNode: r.origin_node || null,
      originWaveId: r.origin_wave_id || null,
      category_id: categoryId,
      category_name: categoryId ? (catNameMap.get(categoryId) || null) : null,
      pinned: pinned === 1,
      // Announcement waves (v2.82.0) — the list needs these to badge a wave
      // and suppress its composer without a second round trip.
      postPolicy: r.post_policy || 'all',
      allowReplies: r.allow_replies == null ? true : r.allow_replies === 1,
      allowReactions: r.allow_reactions == null ? true : r.allow_reactions === 1,
      // Container (v2.94.0) — see rowToWave. A list needs these to group a wave
      // under its channel without a second round trip.
      //
      // Withheld when the reader may not know the Community exists
      // (CORTEX-COMM-014): being in a wave is not being in the Community whose
      // channel holds it.
      communityId: visibleCommunities.has(r.community_id) ? (r.community_id || null) : null,
      channelId: visibleCommunities.has(r.community_id) ? (r.channel_id || null) : null,
      channelPosition: visibleCommunities.has(r.community_id) && r.channel_id && r.channel_position != null ? r.channel_position : null,
      // v2.134.0: 'needs_review' while the Community's owner decides it.
      reviewState: visibleCommunities.has(r.community_id) ? (r.review_state || null) : null,
      federationAudience: r.federation_audience || null,
      // Disappearing pings (v2.122.0): seconds, or null for none.
      pingTtl: r.ping_ttl || null,
      muted: mutedWaveIds.has(r.id),
    }));
  }

  // Low-Bandwidth Mode: Minimal wave list (v2.10.0)
  // Skips participants array and returns only essential fields
  // Saves 60-80% bandwidth for wave list requests
  getWavesForUserMinimal(userId, showArchived = false, showHidden = false, participation = null) {
    // v2.84.0 — one lookup for the whole list rather than a query per row.
    const mutedWaveIds = new Set(this.getMutedWaveIds(userId));
    const visibleCommunities = this.visibleCommunityIds(userId);
    const channelMemo = new Map();
    // Get user's crew IDs
    const userCrewIds = this.db.prepare('SELECT crew_id FROM crew_members WHERE user_id = ?').all(userId).map(r => r.crew_id);

    // Get blocked/muted user IDs for unread count calculation
    const blockedIds = this.blockedIdsFor(userId);
    const mutedIds = this.mutedIdsFor(userId);

    // v2.27.0: Build wave ID list from cache if available
    let waveIds;
    if (participation) {
      const userWaveIds = participation.getUserWaves(userId);
      const publicWaves = this.db.prepare("SELECT id FROM waves WHERE privacy = 'public' AND (is_profile_wave IS NULL OR is_profile_wave = 0)").all().map(r => r.id);
      const crewWaves = userCrewIds.length > 0
        ? this.db.prepare(`SELECT id FROM waves WHERE (privacy = 'crew' OR privacy = 'group') AND crew_id IN (${userCrewIds.map(() => '?').join(',')}) AND (is_profile_wave IS NULL OR is_profile_wave = 0)`).all(...userCrewIds).map(r => r.id)
        : [];
      // v2.136.1: broadcasts only; a Verse-Wide wave kept to its people is listed by its rows.
      const fedWaves = this.db.prepare("SELECT id FROM waves WHERE (privacy = 'crossServer' OR privacy = 'cross-server') AND federation_audience = 'everyone' AND (is_profile_wave IS NULL OR is_profile_wave = 0)").all().map(r => r.id);
      // v2.134.0: narrowed Community waves someone is named in, holds a named
      // role for, or manages: no participant row needed.
      waveIds = [...new Set([...userWaveIds, ...publicWaves, ...crewWaves, ...fedWaves, ...this.audienceWaveIdsForUser(userId)])];
    } else {
      waveIds = this.db.prepare(`
        SELECT DISTINCT w.id FROM waves w
        LEFT JOIN wave_participants wp ON w.id = wp.wave_id AND wp.user_id = ?
        WHERE (
          w.privacy = 'public'
          OR (w.privacy = 'private' AND wp.user_id IS NOT NULL)
          OR (w.privacy = 'crossServer' AND wp.user_id IS NOT NULL)
          OR (w.privacy = 'cross-server' AND wp.user_id IS NOT NULL)
          OR (w.privacy = 'crossServer' AND w.federation_audience = 'everyone')
          OR (w.privacy = 'cross-server' AND w.federation_audience = 'everyone')
          OR ((w.privacy = 'crew' OR w.privacy = 'group') AND w.crew_id IN (${userCrewIds.map(() => '?').join(',') || 'NULL'}))
        )
        AND (w.is_profile_wave IS NULL OR w.is_profile_wave = 0)
      `).all(userId, ...userCrewIds).map(r => r.id);
      waveIds = [...new Set([...waveIds, ...this.audienceWaveIdsForUser(userId)])];
    }

    if (waveIds.length === 0) return [];

    const placeholders = waveIds.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT w.id, w.title, w.topic, w.privacy, w.updated_at, w.created_by, w.encrypted,
        w.post_policy, w.allow_replies, w.allow_reactions,
        -- v2.100.0: the container ids. The shared mapper has carried these
        -- since v2.94.0, but this query never SELECTed them, so low-bandwidth
        -- mode returned a null channelId for every wave: the key present and
        -- the value gone. Anyone on a slow connection saw all their community
        -- channels as empty, and no test noticed because tests are never slow.
        w.community_id, w.channel_id,
        -- v2.121.0: the list's order needs both, and the same trap applies.
        w.created_at, w.channel_position,
        -- v2.122.0: the wave's ping timer.
        w.ping_ttl,
        -- v2.134.0: channelWaveVisible needs the crew and the review state, or
        -- a crew's narrowed wave and every wave in review vanish from the list.
        w.crew_id, w.review_state,
        -- v2.136.1: who may read a Verse-Wide wave.
        w.federation_state, w.federation_audience,
        (SELECT COUNT(*) FROM pings WHERE wave_id = w.id AND deleted = 0) as ping_count,
        (SELECT COUNT(*) FROM wave_participants WHERE wave_id = w.id) as participant_count
      FROM waves w
      WHERE w.id IN (${placeholders})
        AND (w.is_profile_wave IS NULL OR w.is_profile_wave = 0)
      ORDER BY w.updated_at DESC
    `).all(...waveIds);

    // Pass 1: resolve per-wave metadata and apply the visibility filter.
    // Fallback metadata (no participation cache) is batch-loaded, not per-wave.
    const wpMap = new Map();
    const wcaMap = new Map();
    if (!participation) {
      const ph = waveIds.map(() => '?').join(',');
      for (const wp of this.db.prepare(
        `SELECT wave_id, archived, pinned FROM wave_participants WHERE user_id = ? AND wave_id IN (${ph})`
      ).all(userId, ...waveIds)) {
        wpMap.set(wp.wave_id, wp);
      }
      for (const wca of this.db.prepare(
        `SELECT wave_id, category_id FROM wave_category_assignments WHERE user_id = ? AND wave_id IN (${ph})`
      ).all(userId, ...waveIds)) {
        wcaMap.set(wca.wave_id, wca.category_id);
      }
    }

    const visible = [];
    for (const r of rows) {
      let archived = 0, pinned = 0, hidden = 0, categoryId = null;
      if (participation) {
        const meta = participation.getMetadata(r.id, userId);
        archived = meta.archived || 0;
        pinned = meta.pinned || 0;
        hidden = meta.hidden || 0;
        categoryId = meta.categoryId || null;
      } else {
        const wp = wpMap.get(r.id);
        if (wp) { archived = wp.archived || 0; pinned = wp.pinned || 0; }
        const cid = wcaMap.get(r.id);
        if (cid) categoryId = cid;
      }

      // v2.128.0: a public wave in a Community channel only for those who
      // may see the channel, participant row or not.
      if (this.channelPublicWaveVisible(r, userId, channelMemo) === false) continue;

      // Filter based on mode
      if (showHidden) {
        if (hidden !== 1) continue;
      } else if (showArchived) {
        if (archived !== 1 || hidden === 1) continue;
      } else {
        if (archived === 1 || hidden === 1) continue;
      }

      visible.push({ r, archived, pinned, hidden, categoryId });
    }

    // Pass 2: batch unread counts for surviving waves in one aggregate query.
    const unreadMap = new Map();
    if (visible.length > 0) {
      const visibleIds = visible.map(v => v.r.id);
      const ph = visibleIds.map(() => '?').join(',');
      const blockedClause = blockedIds.length > 0
        ? `AND p.author_id NOT IN (${blockedIds.map(() => '?').join(',')})`
        : '';
      const mutedClause = mutedIds.length > 0
        ? `AND p.author_id NOT IN (${mutedIds.map(() => '?').join(',')})`
        : '';
      for (const uc of this.db.prepare(`
        SELECT p.wave_id, COUNT(*) as count FROM pings p
        WHERE p.wave_id IN (${ph})
          AND p.deleted = 0
          AND p.author_id != ?
          ${blockedClause}
          ${mutedClause}
          AND NOT EXISTS (SELECT 1 FROM ping_read_by prb WHERE prb.ping_id = p.id AND prb.user_id = ?)
        GROUP BY p.wave_id
      `).all(...visibleIds, userId, ...blockedIds, ...mutedIds, userId)) {
        unreadMap.set(uc.wave_id, uc.count);
      }
    }

    return visible.map(({ r, archived, pinned, hidden, categoryId }) => ({
      id: r.id,
      title: r.title,
      privacy: r.privacy,
      postPolicy: r.post_policy || 'all',
      allowReplies: r.allow_replies == null ? true : r.allow_replies === 1,
      allowReactions: r.allow_reactions == null ? true : r.allow_reactions === 1,
      // Container (v2.94.0) — see rowToWave. A list needs these to group a wave
      // under its channel without a second round trip.
      //
      // Withheld when the reader may not know the Community exists
      // (CORTEX-COMM-014): being in a wave is not being in the Community whose
      // channel holds it.
      communityId: visibleCommunities.has(r.community_id) ? (r.community_id || null) : null,
      channelId: visibleCommunities.has(r.community_id) ? (r.channel_id || null) : null,
      channelPosition: visibleCommunities.has(r.community_id) && r.channel_id && r.channel_position != null ? r.channel_position : null,
      // v2.134.0: 'needs_review' while the Community's owner decides it.
      reviewState: visibleCommunities.has(r.community_id) ? (r.review_state || null) : null,
      federationAudience: r.federation_audience || null,
      // Disappearing pings (v2.122.0): seconds, or null for none.
      pingTtl: r.ping_ttl || null,
      muted: mutedWaveIds.has(r.id),
      updatedAt: r.updated_at,
      // The list keeps its own order since v2.121.0, and an unplaced wave is
      // placed by when it was made, so the low-bandwidth list needs this too.
      createdAt: r.created_at,
      // 2 = encrypted, older pings still being migrated: still encrypted (v2.143.0).
      encrypted: r.encrypted === 1 || r.encrypted === 2,
      ping_count: r.ping_count,
      unread_count: unreadMap.get(r.id) || 0,
      pinned: pinned === 1,
      is_archived: archived === 1,
      is_hidden: hidden === 1,
      category_id: categoryId,
      participant_count: r.participant_count,
    }));
  }

  // Helper to convert wave row to object
  rowToWave(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      privacy: row.privacy,
      crewId: row.crew_id,
      groupId: row.crew_id, // Alias for backward compatibility
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      // Burst (breakout) fields
      rootPingId: row.root_ping_id,
      brokenOutFrom: row.broken_out_from,
      breakoutChain: row.breakout_chain ? JSON.parse(row.breakout_chain) : null,
      // Federation fields
      federationState: row.federation_state || 'local',
      originNode: row.origin_node || null,
      originWaveId: row.origin_wave_id || null,
      // E2EE fields. 2 = encrypted with older pings still being migrated;
      // reading it as unencrypted had clients send plain text (v2.143.0).
      encrypted: row.encrypted === 1 || row.encrypted === 2,
      // Profile wave fields (v2.9.0)
      isProfileWave: row.is_profile_wave === 1,
      profileOwnerId: row.profile_owner_id || null,
      // Topic (v2.36.0)
      topic: row.topic || null,
      // Announcement waves (v2.82.0). Orthogonal to privacy: these govern who
      // may WRITE; privacy governs who may SEE.
      postPolicy: row.post_policy || 'all',
      allowReplies: row.allow_replies == null ? true : row.allow_replies === 1,
      allowReactions: row.allow_reactions == null ? true : row.allow_reactions === 1,
      // Container (v2.94.0). Null is the normal case, not a missing value: a
      // wave belongs to a channel only if someone put it in one, and direct
      // messages and crew waves never will.
      //
      // Carried by ALL THREE wave mappers on purpose. A column no mapper
      // exposes is a column no reader can see, and this file having three of
      // them is a documented trap (CLAUDE.md) that has cost time before.
      communityId: row.community_id || null,
      channelId: row.channel_id || null,
      reviewState: row.review_state || null,
      federationAudience: row.federation_audience || null,
      // Where the channel's managers placed it (v2.121.0); null = not placed,
      // listed after the placed ones.
      channelPosition: row.channel_id && row.channel_position != null ? row.channel_position : null,
      // Disappearing pings (v2.122.0): the wave's timer in seconds, or null.
      pingTtl: row.ping_ttl || null,
    };
  }

  getWave(waveId) {
    const row = this.db.prepare('SELECT * FROM waves WHERE id = ?').get(waveId);
    return this.rowToWave(row);
  }

  // Batch equivalent of getWave: fetch many waves in one query and return a
  // Map<id, wave>. Avoids N+1 lookups when enriching a list of wave ids.
  getWavesByIds(ids) {
    const map = new Map();
    if (!ids || ids.length === 0) return map;
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM waves WHERE id IN (${placeholders})`).all(...unique);
    for (const row of rows) {
      const wave = this.rowToWave(row);
      if (wave) map.set(wave.id, wave);
    }
    return map;
  }

  getWaveParticipants(waveId) {
    const rows = this.db.prepare(`
      SELECT u.id, u.display_name, u.avatar, u.status, u.handle
      FROM wave_participants wp
      JOIN users u ON wp.user_id = u.id
      WHERE wp.wave_id = ?
    `).all(waveId);

    // v2.128.0: a public wave in a Community channel lists only those who may
    // still see the channel. Reading or posting in a public wave adds the
    // reader as a participant, so the leak left rows for people outside it;
    // every fan-out (notifications, mentions, @everyone) reads this list.
    const audience = this.channelPublicWaveAudience(waveId);
    return (audience ? rows.filter(r => audience(r.id)) : rows).map(r => ({
      id: r.id,
      name: r.display_name,
      avatar: r.avatar,
      status: r.status,
      handle: r.handle,
    }));
  }

  isWaveParticipant(waveId, userId) {
    const row = this.db.prepare(`
      SELECT 1 FROM wave_participants WHERE wave_id = ? AND user_id = ?
    `).get(waveId, userId);
    return !!row;
  }

  isWaveArchivedForUser(waveId, userId) {
    const row = this.db.prepare(`
      SELECT archived FROM wave_participants WHERE wave_id = ? AND user_id = ?
    `).get(waveId, userId);
    return row?.archived === 1;
  }

  canAccessWave(waveId, userId) {
    const wave = this.getWave(waveId);
    if (!wave) return false;

    // v2.128.0: a public wave in a Community channel follows the channel.
    const inChannel = this.channelPublicWaveVisible(wave, userId);
    if (inChannel !== null) return inChannel;
    if (wave.privacy === 'public') return true;

    // A Verse-Wide broadcast is everyone's; any other Verse-Wide wave is its
    // people's (v2.136.1 — every federated copy used to be everyone's here).
    if ((wave.privacy === 'crossServer' || wave.privacy === 'cross-server') && wave.federationAudience === 'everyone') {
      return true;
    }

    // Support both 'group' (legacy) and 'crew' (v2.0.0) privacy values
    if ((wave.privacy === 'group' || wave.privacy === 'crew') && wave.groupId) {
      return this.isGroupMember(wave.groupId, userId);
    }

    // Check if participant
    const participant = this.db.prepare('SELECT 1 FROM wave_participants WHERE wave_id = ? AND user_id = ?').get(waveId, userId);
    return !!participant;
  }

  createWave(data) {
    const now = new Date().toISOString();
    const wave = {
      // v2.153.1: an id reserved beforehand (checked by the route), or a new one.
      id: data.id || `wave-${uuidv4()}`,
      title: data.title.slice(0, 200),
      privacy: data.privacy || 'private',
      groupId: data.groupId || null,
      createdBy: data.createdBy,
      createdAt: now,
      updatedAt: now,
      encrypted: data.encrypted || false,
    };

    this.db.prepare('INSERT INTO waves (id, title, privacy, crew_id, created_by, created_at, updated_at, encrypted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(wave.id, wave.title, wave.privacy, wave.groupId, wave.createdBy, wave.createdAt, wave.updatedAt, wave.encrypted ? 1 : 0);

    // Add creator as participant
    this.db.prepare('INSERT INTO wave_participants (wave_id, user_id, joined_at, archived) VALUES (?, ?, ?, 0)').run(wave.id, data.createdBy, now);

    // Add other participants
    if (data.participants) {
      for (const userId of data.participants) {
        if (userId !== data.createdBy) {
          this.db.prepare('INSERT OR IGNORE INTO wave_participants (wave_id, user_id, joined_at, archived) VALUES (?, ?, ?, 0)').run(wave.id, userId, now);
        }
      }
    }

    return wave;
  }

  updateWavePrivacy(waveId, privacy, groupId = null) {
    const wave = this.getWave(waveId);
    if (!wave) return null;

    const now = new Date().toISOString();
    this.db.prepare('UPDATE waves SET privacy = ?, crew_id = ?, updated_at = ? WHERE id = ?').run(privacy, privacy === 'group' ? groupId : null, now, waveId);

    return this.getWave(waveId);
  }

  updateWaveTitle(waveId, title) {
    const wave = this.getWave(waveId);
    if (!wave) return null;

    const now = new Date().toISOString();
    this.db.prepare('UPDATE waves SET title = ?, updated_at = ? WHERE id = ?').run(title, now, waveId);

    return this.getWave(waveId);
  }

  updateWaveTopic(waveId, topic) {
    const wave = this.getWave(waveId);
    if (!wave) return null;

    const now = new Date().toISOString();
    this.db.prepare('UPDATE waves SET topic = ?, updated_at = ? WHERE id = ?').run(topic || null, now, waveId);

    return this.getWave(waveId);
  }

  // v2.82.0 — announcement settings. Every field is optional; only what is
  // passed gets written, so a caller toggling replies cannot clobber the
  // posting policy it never sent.
  updateWaveAnnouncementSettings(waveId, { postPolicy, allowReplies, allowReactions } = {}) {
    const sets = [], vals = [];
    if (postPolicy !== undefined) {
      if (!['all', 'staff'].includes(postPolicy)) throw new Error('Invalid post policy');
      sets.push('post_policy = ?'); vals.push(postPolicy);
    }
    if (allowReplies !== undefined) { sets.push('allow_replies = ?'); vals.push(allowReplies ? 1 : 0); }
    if (allowReactions !== undefined) { sets.push('allow_reactions = ?'); vals.push(allowReactions ? 1 : 0); }
    if (!sets.length) return this.getWave(waveId);
    sets.push('updated_at = ?'); vals.push(new Date().toISOString());
    this.db.prepare(`UPDATE waves SET ${sets.join(', ')} WHERE id = ?`).run(...vals, waveId);
    return this.getWave(waveId);
  }

  // ===== Per-wave mute (v2.84.0) =====
  // Silences notifications only. The wave still appears in the list and still
  // accrues unread counts — muting is "stop interrupting me", not "hide this".

  muteWave(userId, waveId) {
    this.db.prepare(
      'INSERT OR IGNORE INTO wave_mutes (user_id, wave_id, muted_at) VALUES (?, ?, ?)'
    ).run(userId, waveId, new Date().toISOString());
    return true;
  }

  unmuteWave(userId, waveId) {
    this.db.prepare('DELETE FROM wave_mutes WHERE user_id = ? AND wave_id = ?').run(userId, waveId);
    return true;
  }

  isWaveMuted(userId, waveId) {
    if (!userId || !waveId) return false;
    return !!this.db.prepare(
      'SELECT 1 FROM wave_mutes WHERE user_id = ? AND wave_id = ?'
    ).get(userId, waveId);
  }

// ----- List order (v2.121.0) -----

  /**
   * Someone's own order for their wave list and their Communities:
   * `{ waves: [waveId…], communities: [communityId…] }`, each in display order.
   * Anything not listed goes after, oldest first — so a new wave lands at the
   * bottom rather than jumping above what they arranged.
   *
   * Encrypted under WAVE_PARTICIPATION_KEY when one is configured. The wave
   * ids a person has arranged are a list of the waves they are in, which is
   * exactly what the participation encryption hides. A row that will not
   * decrypt (a changed key) reads as no order: the cost is the arrangement,
   * never the waves.
   */
  getUserListOrder(userId) {
    const empty = { waves: [], communities: [] };
    const row = this.db.prepare('SELECT data, iv FROM user_list_order WHERE user_id = ?').get(userId);
    if (!row) return empty;
    try {
      let json = row.data;
      if (row.iv) {
        const key = listOrderKey();
        if (!key) return empty;
        const raw = Buffer.from(row.data, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.iv, 'base64'));
        decipher.setAuthTag(raw.subarray(raw.length - 16));
        json = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8');
      }
      const parsed = JSON.parse(json);
      return {
        waves: Array.isArray(parsed.waves) ? parsed.waves : [],
        communities: Array.isArray(parsed.communities) ? parsed.communities : [],
      };
    } catch {
      return empty;
    }
  }

  /** Replace either or both lists; a list left undefined is kept. */
  setUserListOrder(userId, { waves, communities } = {}) {
    const current = this.getUserListOrder(userId);
    const next = {
      waves: waves !== undefined ? waves : current.waves,
      communities: communities !== undefined ? communities : current.communities,
    };
    const json = JSON.stringify(next);
    const key = listOrderKey();
    let data = json, iv = null;
    if (key) {
      const ivBuf = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, ivBuf);
      data = Buffer.concat([cipher.update(json, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
      iv = ivBuf.toString('base64');
    }
    this.db.prepare(`
      INSERT INTO user_list_order (user_id, data, iv, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, iv = excluded.iv, updated_at = excluded.updated_at
    `).run(userId, data, iv, new Date().toISOString());
    return next;
  }

  /**
   * The order a channel's managers give its waves. `waveIds` are placed
   * 0..n-1; the channel's other waves (ones the manager cannot see, or did not
   * send) lose their place and list after them. Ids not in this channel are
   * ignored, silently, so the call cannot be used to ask where a wave is.
   */
  setChannelWaveOrder(channelId, waveIds) {
    const inChannel = new Set(this.db.prepare('SELECT id FROM waves WHERE channel_id = ?').all(channelId).map(r => r.id));
    const placed = waveIds.filter(id => inChannel.has(id));
    this.db.transaction(() => {
      this.db.prepare('UPDATE waves SET channel_position = NULL WHERE channel_id = ?').run(channelId);
      const set = this.db.prepare('UPDATE waves SET channel_position = ? WHERE id = ? AND channel_id = ?');
      placed.forEach((id, i) => set.run(i, id, channelId));
    })();
    return placed;
  }

  /**
   * Channel order within a Community. Listed channels first, in the order
   * given; the rest keep their relative order after them. Ids from another
   * Community are ignored.
   */
  setChannelOrder(communityId, channelIds) {
    const current = this.listChannels(communityId).map(c => c.id);
    const known = new Set(current);
    const listed = [...new Set(channelIds)].filter(id => known.has(id));
    const order = [...listed, ...current.filter(id => !listed.includes(id))];
    this.db.transaction(() => {
      const set = this.db.prepare('UPDATE channels SET sort_order = ? WHERE id = ? AND community_id = ?');
      order.forEach((id, i) => set.run(i, id, communityId));
    })();
    return order;
  }

  /** Where a new channel goes: after every existing one. */
  nextChannelSortOrder(communityId) {
    const row = this.db.prepare('SELECT MAX(sort_order) AS max FROM channels WHERE community_id = ?').get(communityId);
    return row && row.max != null ? row.max + 1 : 0;
  }

    getMutedWaveIds(userId) {
    return this.db.prepare('SELECT wave_id FROM wave_mutes WHERE user_id = ?')
      .all(userId).map(r => r.wave_id);
  }

  updateWaveTimestamp(waveId) {
    this.db.prepare('UPDATE waves SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), waveId);
  }

  addWaveParticipant(waveId, userId) {
    try {
      this.db.prepare('INSERT INTO wave_participants (wave_id, user_id, joined_at, archived) VALUES (?, ?, ?, 0)').run(waveId, userId, new Date().toISOString());
      return true;
    } catch {
      return false;
    }
  }

  removeWaveParticipant(waveId, userId) {
    const result = this.db.prepare('DELETE FROM wave_participants WHERE wave_id = ? AND user_id = ?').run(waveId, userId);
    return result.changes > 0;
  }

  archiveWaveForUser(waveId, userId, archived = true) {
    const result = this.db.prepare('UPDATE wave_participants SET archived = ? WHERE wave_id = ? AND user_id = ?').run(archived ? 1 : 0, waveId, userId);
    return result.changes > 0;
  }

  markWaveAsRead(waveId, userId) {
    // Check if participant
    let participant = this.db.prepare('SELECT 1 FROM wave_participants WHERE wave_id = ? AND user_id = ?').get(waveId, userId);

    if (!participant && this.canAccessWave(waveId, userId)) {
      this.addWaveParticipant(waveId, userId);
      participant = true;
    }

    if (!participant) return false;

    const now = new Date().toISOString();

    // Update last_read timestamp
    this.db.prepare('UPDATE wave_participants SET last_read = ? WHERE wave_id = ? AND user_id = ?').run(now, waveId, userId);

    // Also mark all unread pings in this wave as read in ping_read_by table
    // This ensures unread_count calculation (which uses ping_read_by) is accurate
    const unreadPings = this.db.prepare(`
      SELECT p.id FROM pings p
      WHERE p.wave_id = ?
        AND p.deleted = 0
        AND p.author_id != ?
        AND NOT EXISTS (SELECT 1 FROM ping_read_by prb WHERE prb.ping_id = p.id AND prb.user_id = ?)
    `).all(waveId, userId, userId);

    if (unreadPings.length > 0) {
      const insertStmt = this.db.prepare('INSERT OR IGNORE INTO ping_read_by (ping_id, user_id, read_at) VALUES (?, ?, ?)');
      for (const ping of unreadPings) {
        insertStmt.run(ping.id, userId, now);
      }
      console.log(`📖 Marked ${unreadPings.length} pings as read for user ${userId} in wave ${waveId}`);
    }

    return true;
  }

  // Mark all waves as read for a user (bulk operation for "mark all read")
  markAllWavesAsRead(userId) {
    const now = new Date().toISOString();

    // Get all wave IDs the user participates in
    const waveIds = this.db.prepare(
      'SELECT wave_id FROM wave_participants WHERE user_id = ?'
    ).all(userId).map(r => r.wave_id);

    if (waveIds.length === 0) return 0;

    // Update last_read on all participations
    this.db.prepare(
      'UPDATE wave_participants SET last_read = ? WHERE user_id = ?'
    ).run(now, userId);

    // Mark all unread pings across all waves as read
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO ping_read_by (ping_id, user_id, read_at)
      SELECT p.id, ?, ?
      FROM pings p
      INNER JOIN wave_participants wp ON wp.wave_id = p.wave_id AND wp.user_id = ?
      WHERE p.deleted = 0
        AND p.author_id != ?
        AND NOT EXISTS (SELECT 1 FROM ping_read_by prb WHERE prb.ping_id = p.id AND prb.user_id = ?)
    `).run(userId, now, userId, userId, userId);

    console.log(`📖 Marked all waves as read for user ${userId}: ${waveIds.length} waves, ${result.changes} messages`);
    return result.changes;
  }

  deleteWave(waveId, userId) {
    const wave = this.getWave(waveId);
    if (!wave) return { success: false, error: 'Wave not found' };
    if (wave.createdBy !== userId) return { success: false, error: 'Only wave creator can delete' };

    const participants = this.getWaveParticipants(waveId);

    // Delete wave (cascade will handle participants, messages, etc.)
    this.db.prepare('DELETE FROM waves WHERE id = ?').run(waveId);

    return { success: true, wave, participants };
  }

  // ============ Profile Wave Methods (v2.9.0) ============

  /**
   * Get or create a user's profile wave
   * Each user has exactly one profile wave for standalone video posts
   * @param {string} userId - The user ID
   * @returns {Object} The profile wave
   */
  getOrCreateProfileWave(userId) {
    // Check if user already has a profile wave
    const existingWave = this.db.prepare(`
      SELECT * FROM waves WHERE is_profile_wave = 1 AND profile_owner_id = ?
    `).get(userId);

    if (existingWave) {
      return this.rowToWave(existingWave);
    }

    // Get user info for wave title
    const user = this.findUserById(userId);
    if (!user) {
      return null;
    }

    // Create the profile wave
    const now = new Date().toISOString();
    const waveId = `wave-profile-${uuidv4()}`;
    const title = `@${user.handle}'s Videos`;

    this.db.prepare(`
      INSERT INTO waves (id, title, privacy, created_by, created_at, updated_at, is_profile_wave, profile_owner_id, encrypted)
      VALUES (?, ?, 'public', ?, ?, ?, 1, ?, 0)
    `).run(waveId, title, userId, now, now, userId);

    // Add creator as participant
    this.db.prepare(`
      INSERT INTO wave_participants (wave_id, user_id, joined_at, archived)
      VALUES (?, ?, ?, 0)
    `).run(waveId, userId, now);

    console.log(`📹 Created profile wave ${waveId} for user @${user.handle}`);

    return this.getWave(waveId);
  }

  /**
   * Get the profile wave for a user by handle
   * @param {string} handle - The user handle
   * @returns {Object|null} The profile wave or null
   */
  getProfileWaveByHandle(handle) {
    const user = this.findUserByHandle(handle);
    if (!user) return null;

    const wave = this.db.prepare(`
      SELECT * FROM waves WHERE is_profile_wave = 1 AND profile_owner_id = ?
    `).get(user.id);

    return wave ? this.rowToWave(wave) : null;
  }

  /**
   * Get videos from a user's profile wave
   * @param {string} profileOwnerId - The profile owner's user ID
   * @param {number} limit - Max videos to return
   * @param {string} cursor - Cursor for pagination (ping ID)
   * @returns {Object} { videos: [], hasMore: boolean, nextCursor: string }
   */
  getUserProfileVideos(profileOwnerId, limit = 20, cursor = null) {
    limit = Math.min(Math.max(1, limit), 50);

    // Get the profile wave
    const profileWave = this.db.prepare(`
      SELECT id FROM waves WHERE is_profile_wave = 1 AND profile_owner_id = ?
    `).get(profileOwnerId);

    if (!profileWave) {
      return { videos: [], hasMore: false, nextCursor: null };
    }

    // Build query for video pings in profile wave
    let query = `
      SELECT
        p.id,
        p.wave_id,
        p.author_id,
        p.content,
        p.media_url,
        p.media_duration,
        p.media_type,
        p.created_at,
        p.reactions,
        p.broken_out_to,
        u.display_name as author_name,
        u.handle as author_handle,
        u.avatar as author_avatar,
        u.avatar_url as author_avatar_url,
        w.title as wave_title,
        bw.id as conversation_wave_id,
        (SELECT COUNT(*) FROM pings WHERE wave_id = bw.id AND deleted = 0) as conversation_count
      FROM pings p
      JOIN users u ON p.author_id = u.id
      JOIN waves w ON p.wave_id = w.id
      LEFT JOIN waves bw ON p.broken_out_to = bw.id
      WHERE p.wave_id = ?
        AND p.media_type = 'video'
        AND p.deleted = 0
        AND (p.expires_at IS NULL OR p.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    `;

    const params = [profileWave.id];

    // Cursor pagination
    if (cursor) {
      const cursorPing = this.db.prepare('SELECT created_at FROM pings WHERE id = ?').get(cursor);
      if (cursorPing) {
        query += ` AND (p.created_at < ? OR (p.created_at = ? AND p.id < ?))`;
        params.push(cursorPing.created_at, cursorPing.created_at, cursor);
      }
    }

    query += ` ORDER BY p.created_at DESC LIMIT ?`;
    params.push(limit + 1);

    const rows = this.db.prepare(query).all(...params);

    const hasMore = rows.length > limit;
    const videos = rows.slice(0, limit).map(row => ({
      id: row.id,
      wave_id: row.wave_id,
      wave_title: row.wave_title,
      author_id: row.author_id,
      author_name: row.author_name,
      author_handle: row.author_handle,
      author_avatar: row.author_avatar,
      author_avatar_url: row.author_avatar_url,
      media_url: row.media_url,
      media_duration: row.media_duration,
      content: row.content,
      created_at: row.created_at,
      reactions: row.reactions ? JSON.parse(row.reactions) : {},
      conversation_wave_id: row.conversation_wave_id || null,
      conversation_count: row.conversation_count || 0,
    }));

    return {
      videos,
      hasMore,
      nextCursor: hasMore && videos.length > 0 ? videos[videos.length - 1].id : null,
    };
  }

  /**
   * Create a burst wave from a profile video reply
   * Auto-creates a conversation wave when someone replies to a profile video
   * @param {string} originalPingId - The video ping being replied to
   * @param {string} replyUserId - The user creating the reply
   * @param {string} replyContent - The reply content
   * @returns {Object} Result with new wave and ping info
   */
  createProfileVideoBurst(originalPingId, replyUserId, replyContent) {
    const now = new Date().toISOString();

    // Get the original video ping and wave
    const originalPing = this.db.prepare(`
      SELECT p.*, w.is_profile_wave, w.profile_owner_id,
             u.handle as author_handle, u.display_name as author_name
      FROM pings p
      JOIN waves w ON p.wave_id = w.id
      JOIN users u ON p.author_id = u.id
      WHERE p.id = ?
    `).get(originalPingId);

    if (!originalPing) {
      return { success: false, error: 'Original ping not found' };
    }

    if (!originalPing.is_profile_wave) {
      return { success: false, error: 'Not a profile wave video' };
    }

    // Check if there's already a burst wave for this video
    if (originalPing.broken_out_to) {
      // Return existing wave - user should reply there
      const existingWave = this.getWave(originalPing.broken_out_to);
      return {
        success: true,
        existingWave: true,
        wave: existingWave,
        originalPingId,
      };
    }

    // Create the burst conversation wave
    const newWaveId = `wave-${uuidv4()}`;
    const caption = originalPing.content
      ? originalPing.content.replace(/<[^>]*>/g, '').slice(0, 50)
      : `@${originalPing.author_handle}'s video`;
    const title = `Re: ${caption}`;

    this.db.prepare(`
      INSERT INTO waves (id, title, privacy, created_by, created_at, updated_at, root_ping_id, broken_out_from, encrypted)
      VALUES (?, ?, 'public', ?, ?, ?, ?, ?, 0)
    `).run(newWaveId, title, replyUserId, now, now, originalPingId, originalPing.wave_id);

    // Add video author and replier as participants
    const participants = new Set([originalPing.author_id, replyUserId]);
    for (const participantId of participants) {
      this.db.prepare(`
        INSERT OR IGNORE INTO wave_participants (wave_id, user_id, joined_at, archived)
        VALUES (?, ?, ?, 0)
      `).run(newWaveId, participantId, now);
    }

    // Mark original ping as broken out
    this.db.prepare(`
      UPDATE pings SET broken_out_to = ? WHERE id = ?
    `).run(newWaveId, originalPingId);

    // Create the reply ping in the new wave (parent_id links to root ping for tree traversal)
    const replyPingId = `ping-${uuidv4()}`;
    this.db.prepare(`
      INSERT INTO pings (id, wave_id, author_id, content, parent_id, created_at, deleted)
      VALUES (?, ?, ?, ?, ?, ?, 0)
    `).run(replyPingId, newWaveId, replyUserId, replyContent, originalPingId, now);

    // Update wave timestamp
    this.updateWaveTimestamp(newWaveId);

    console.log(`📹 Created profile video burst wave ${newWaveId} from ping ${originalPingId}`);

    return {
      success: true,
      existingWave: false,
      wave: this.getWave(newWaveId),
      ping: {
        id: replyPingId,
        wave_id: newWaveId,
        author_id: replyUserId,
        content: replyContent,
        created_at: now,
      },
      originalPingId,
      videoAuthorId: originalPing.author_id,
    };
  }

  // breakoutPing/ripplePing/getPingsForBreakoutWave removed in v2.38.0 — replaced by threads

  /**
   * Migrate burst waves back to threads (v2.38.0)
   * Pings already live in parent wave. This just:
   * 1. Clears broken_out_to on root pings
   * 2. Deletes burst wave participants + encryption keys
   * 3. Deletes burst wave shells
   */
  migrateBurstWaves() {
    const burstWaves = this.db.prepare(
      'SELECT id, broken_out_from, root_ping_id FROM waves WHERE broken_out_from IS NOT NULL'
    ).all();

    if (burstWaves.length === 0) return { migrated: 0 };

    const migrate = this.db.transaction(() => {
      for (const burst of burstWaves) {
        // Clear broken_out_to on the root ping that pointed to this burst wave
        if (burst.root_ping_id) {
          this.db.prepare('UPDATE pings SET broken_out_to = NULL WHERE id = ? AND broken_out_to = ?')
            .run(burst.root_ping_id, burst.id);
        }
        // Also clear any pings that have broken_out_to pointing to this wave
        this.db.prepare('UPDATE pings SET broken_out_to = NULL WHERE broken_out_to = ?')
          .run(burst.id);

        // Delete burst wave participants
        this.db.prepare('DELETE FROM wave_participants WHERE wave_id = ?').run(burst.id);

        // Delete burst wave encryption keys
        this.db.prepare('DELETE FROM wave_encryption_keys WHERE wave_id = ?').run(burst.id);

        // Delete burst wave category assignments
        this.db.prepare('DELETE FROM wave_category_assignments WHERE wave_id = ?').run(burst.id);

        // Delete the burst wave itself
        this.db.prepare('DELETE FROM waves WHERE id = ?').run(burst.id);
      }
    });

    migrate();
    return { migrated: burstWaves.length };
  }

  // ============ Wave Category Methods (v2.2.0) ============

  // Get all categories for a user with wave counts and unread counts
  getCategoriesForUser(userId) {
    const categories = this.db.prepare(`
      SELECT wc.*,
        (SELECT COUNT(*) FROM wave_category_assignments wca WHERE wca.category_id = wc.id) as wave_count,
        (SELECT COUNT(DISTINCT wca.wave_id)
         FROM wave_category_assignments wca
         JOIN waves w ON wca.wave_id = w.id
         JOIN wave_participants wp ON w.id = wp.wave_id AND wp.user_id = ?
         WHERE wca.category_id = wc.id
           AND EXISTS (
             SELECT 1 FROM pings p
             WHERE p.wave_id = w.id
               AND p.deleted = 0
               AND p.author_id != ?
               AND NOT EXISTS (SELECT 1 FROM ping_read_by prb WHERE prb.ping_id = p.id AND prb.user_id = ?)
           )
        ) as unread_count
      FROM wave_categories wc
      WHERE wc.user_id = ?
      ORDER BY wc.sort_order ASC, wc.created_at ASC
    `).all(userId, userId, userId, userId);

    return categories.map(c => ({
      id: c.id,
      name: c.name,
      color: c.color,
      sortOrder: c.sort_order,
      collapsed: c.collapsed === 1,
      waveCount: c.wave_count,
      unreadCount: c.unread_count,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    }));
  }

  // Create a new category
  createCategory(userId, data) {
    const now = new Date().toISOString();
    const id = `cat-${uuidv4()}`;

    // Check for duplicate name
    const existing = this.db.prepare(`
      SELECT id FROM wave_categories WHERE user_id = ? AND name = ?
    `).get(userId, data.name);

    if (existing) {
      return { success: false, error: 'Category with this name already exists' };
    }

    // Get max sort_order
    const maxSort = this.db.prepare(`
      SELECT MAX(sort_order) as max FROM wave_categories WHERE user_id = ?
    `).get(userId);

    const sortOrder = (maxSort?.max ?? -1) + 1;

    this.db.prepare(`
      INSERT INTO wave_categories (id, user_id, name, color, sort_order, collapsed, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
    `).run(id, userId, data.name, data.color || 'var(--accent-green)', sortOrder, now, now);

    return {
      success: true,
      category: {
        id,
        name: data.name,
        color: data.color || 'var(--accent-green)',
        sortOrder,
        collapsed: false,
        createdAt: now,
        updatedAt: now,
      },
    };
  }

  // Update a category
  updateCategory(categoryId, userId, data) {
    const now = new Date().toISOString();

    // Verify ownership
    const category = this.db.prepare(`
      SELECT * FROM wave_categories WHERE id = ? AND user_id = ?
    `).get(categoryId, userId);

    if (!category) {
      return { success: false, error: 'Category not found or access denied' };
    }

    // Check for duplicate name if name is being changed
    if (data.name && data.name !== category.name) {
      const existing = this.db.prepare(`
        SELECT id FROM wave_categories WHERE user_id = ? AND name = ? AND id != ?
      `).get(userId, data.name, categoryId);

      if (existing) {
        return { success: false, error: 'Category with this name already exists' };
      }
    }

    // Build update query dynamically
    const updates = [];
    const params = [];

    if (data.name !== undefined) {
      updates.push('name = ?');
      params.push(data.name);
    }
    if (data.color !== undefined) {
      updates.push('color = ?');
      params.push(data.color);
    }
    if (data.collapsed !== undefined) {
      updates.push('collapsed = ?');
      params.push(data.collapsed ? 1 : 0);
    }

    updates.push('updated_at = ?');
    params.push(now);

    params.push(categoryId, userId);

    this.db.prepare(`
      UPDATE wave_categories
      SET ${updates.join(', ')}
      WHERE id = ? AND user_id = ?
    `).run(...params);

    return { success: true };
  }

  // Delete a category
  deleteCategory(categoryId, userId) {
    // Verify ownership
    const category = this.db.prepare(`
      SELECT * FROM wave_categories WHERE id = ? AND user_id = ?
    `).get(categoryId, userId);

    if (!category) {
      return { success: false, error: 'Category not found or access denied' };
    }

    // Check if it's the only category
    const categoryCount = this.db.prepare(`
      SELECT COUNT(*) as count FROM wave_categories WHERE user_id = ?
    `).get(userId).count;

    if (categoryCount <= 1) {
      return { success: false, error: 'Cannot delete the last category' };
    }

    // Delete category (CASCADE will set category_id to NULL in assignments)
    this.db.prepare('DELETE FROM wave_categories WHERE id = ?').run(categoryId);

    return { success: true };
  }

  // Reorder categories
  reorderCategories(userId, categoryOrders) {
    const now = new Date().toISOString();

    // Verify all categories belong to the user
    for (const { id } of categoryOrders) {
      const category = this.db.prepare(`
        SELECT id FROM wave_categories WHERE id = ? AND user_id = ?
      `).get(id, userId);

      if (!category) {
        return { success: false, error: 'Category not found or access denied' };
      }
    }

    // Update sort_order for all categories
    const stmt = this.db.prepare(`
      UPDATE wave_categories
      SET sort_order = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `);

    for (const { id, sortOrder } of categoryOrders) {
      stmt.run(sortOrder, now, id, userId);
    }

    return { success: true };
  }

  // Assign wave to category
  assignWaveToCategory(waveId, userId, categoryId) {
    const now = new Date().toISOString();

    // Verify category ownership if category_id is not null
    if (categoryId !== null) {
      const category = this.db.prepare(`
        SELECT id FROM wave_categories WHERE id = ? AND user_id = ?
      `).get(categoryId, userId);

      if (!category) {
        return { success: false, error: 'Category not found or access denied' };
      }
    }

    // Insert or update assignment
    this.db.prepare(`
      INSERT INTO wave_category_assignments (user_id, wave_id, category_id, assigned_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, wave_id) DO UPDATE SET
        category_id = excluded.category_id,
        assigned_at = excluded.assigned_at
    `).run(userId, waveId, categoryId, now);

    return { success: true };
  }

  // Get category assignment for a wave
  getWaveCategoryAssignment(waveId, userId) {
    const assignment = this.db.prepare(`
      SELECT wca.*, wc.name as category_name
      FROM wave_category_assignments wca
      LEFT JOIN wave_categories wc ON wca.category_id = wc.id
      WHERE wca.wave_id = ? AND wca.user_id = ?
    `).get(waveId, userId);

    if (!assignment) return null;

    return {
      waveId: assignment.wave_id,
      categoryId: assignment.category_id,
      categoryName: assignment.category_name,
      assignedAt: assignment.assigned_at,
    };
  }

  // Pin/unpin wave for user
  pinWaveForUser(waveId, userId, pinned) {
    this.db.prepare(`
      UPDATE wave_participants
      SET pinned = ?
      WHERE wave_id = ? AND user_id = ?
    `).run(pinned ? 1 : 0, waveId, userId);

    return { success: true };
  }

  // ============ Custom Theme Methods (v2.11.0) ============

  // Allowed CSS variable names for custom themes (security allowlist)
  static ALLOWED_THEME_VARIABLES = [
    '--bg-base', '--bg-elevated', '--bg-surface', '--bg-hover', '--bg-active', '--bg-recessed',
    '--text-primary', '--text-secondary', '--text-dim', '--text-muted', '--text-inverted',
    '--border-primary', '--border-secondary', '--border-subtle', '--border-strong',
    '--accent-amber', '--accent-teal', '--accent-green', '--accent-orange', '--accent-purple',
    '--status-success', '--status-warning', '--status-error', '--status-info',
    '--glow-amber', '--glow-teal', '--glow-green', '--glow-orange', '--glow-purple',
    '--overlay-amber', '--overlay-teal', '--overlay-green', '--overlay-orange', '--overlay-purple',
  ];

  // Validate color value (hex, rgb, rgba, hsl, hsla, CSS variable)
  static isValidColorValue(value) {
    if (!value || typeof value !== 'string') return false;
    // Allow hex colors (#fff, #ffffff, #ffffffff for alpha)
    if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value)) return true;
    // Allow rgb/rgba
    if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*[\d.]+)?\s*\)$/.test(value)) return true;
    // Allow hsl/hsla
    if (/^hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*(,\s*[\d.]+)?\s*\)$/.test(value)) return true;
    // Allow CSS variables (for referencing other theme variables)
    if (/^var\(--[a-zA-Z0-9-]+\)$/.test(value)) return true;
    return false;
  }

  // Validate theme variables object
  validateThemeVariables(variables) {
    if (!variables || typeof variables !== 'object') {
      return { valid: false, error: 'Variables must be an object' };
    }

    for (const [key, value] of Object.entries(variables)) {
      if (!DatabaseSQLite.ALLOWED_THEME_VARIABLES.includes(key)) {
        return { valid: false, error: `Invalid CSS variable: ${key}` };
      }
      if (!DatabaseSQLite.isValidColorValue(value)) {
        return { valid: false, error: `Invalid color value for ${key}: ${value}` };
      }
    }

    return { valid: true };
  }

  // Get all themes for a user (their own + installed)
  getThemesForUser(userId) {
    // Get user's own themes
    const ownThemes = this.db.prepare(`
      SELECT ct.*, u.handle as creator_handle, u.display_name as creator_display_name
      FROM custom_themes ct
      JOIN users u ON ct.creator_id = u.id
      WHERE ct.creator_id = ?
      ORDER BY ct.updated_at DESC
    `).all(userId);

    // Get installed themes
    const installedThemes = this.db.prepare(`
      SELECT ct.*, u.handle as creator_handle, u.display_name as creator_display_name,
             cti.installed_at
      FROM custom_theme_installs cti
      JOIN custom_themes ct ON cti.theme_id = ct.id
      JOIN users u ON ct.creator_id = u.id
      WHERE cti.user_id = ? AND ct.creator_id != ?
      ORDER BY cti.installed_at DESC
    `).all(userId, userId);

    const formatTheme = (t, isOwn = false, isInstalled = false) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      variables: JSON.parse(t.variables),
      isPublic: t.is_public === 1,
      installCount: t.install_count,
      creatorId: t.creator_id,
      creatorHandle: t.creator_handle,
      creatorDisplayName: t.creator_display_name,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
      isOwn,
      isInstalled,
      installedAt: t.installed_at || null,
    });

    return {
      ownThemes: ownThemes.map(t => formatTheme(t, true, false)),
      installedThemes: installedThemes.map(t => formatTheme(t, false, true)),
    };
  }

  // Get a single theme by ID
  getThemeById(themeId, userId = null) {
    const theme = this.db.prepare(`
      SELECT ct.*, u.handle as creator_handle, u.display_name as creator_display_name
      FROM custom_themes ct
      JOIN users u ON ct.creator_id = u.id
      WHERE ct.id = ?
    `).get(themeId);

    if (!theme) return null;

    // Check if user has installed this theme
    let isInstalled = false;
    if (userId) {
      const install = this.db.prepare(`
        SELECT 1 FROM custom_theme_installs WHERE user_id = ? AND theme_id = ?
      `).get(userId, themeId);
      isInstalled = !!install;
    }

    return {
      id: theme.id,
      name: theme.name,
      description: theme.description,
      variables: JSON.parse(theme.variables),
      isPublic: theme.is_public === 1,
      installCount: theme.install_count,
      creatorId: theme.creator_id,
      creatorHandle: theme.creator_handle,
      creatorDisplayName: theme.creator_display_name,
      createdAt: theme.created_at,
      updatedAt: theme.updated_at,
      isOwn: userId && theme.creator_id === userId,
      isInstalled,
    };
  }

  // Create a new custom theme
  createCustomTheme(userId, data) {
    const now = new Date().toISOString();
    const id = `theme-${uuidv4()}`;

    // Validate variables
    const validation = this.validateThemeVariables(data.variables);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    // Check user's theme count (max 20)
    const themeCount = this.db.prepare(`
      SELECT COUNT(*) as count FROM custom_themes WHERE creator_id = ?
    `).get(userId).count;

    if (themeCount >= 20) {
      return { success: false, error: 'Maximum of 20 custom themes reached' };
    }

    // Check for duplicate name for this user
    const existing = this.db.prepare(`
      SELECT id FROM custom_themes WHERE creator_id = ? AND name = ?
    `).get(userId, data.name);

    if (existing) {
      return { success: false, error: 'A theme with this name already exists' };
    }

    this.db.prepare(`
      INSERT INTO custom_themes (id, creator_id, name, description, variables, is_public, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, data.name, data.description || '', JSON.stringify(data.variables), data.isPublic ? 1 : 0, now, now);

    return {
      success: true,
      theme: {
        id,
        name: data.name,
        description: data.description || '',
        variables: data.variables,
        isPublic: data.isPublic || false,
        installCount: 0,
        creatorId: userId,
        createdAt: now,
        updatedAt: now,
        isOwn: true,
        isInstalled: false,
      },
    };
  }

  // Update a custom theme
  updateCustomTheme(themeId, userId, data) {
    const now = new Date().toISOString();

    // Verify ownership
    const theme = this.db.prepare(`
      SELECT * FROM custom_themes WHERE id = ? AND creator_id = ?
    `).get(themeId, userId);

    if (!theme) {
      return { success: false, error: 'Theme not found or access denied' };
    }

    // Validate variables if provided
    if (data.variables) {
      const validation = this.validateThemeVariables(data.variables);
      if (!validation.valid) {
        return { success: false, error: validation.error };
      }
    }

    // Check for duplicate name if name is being changed
    if (data.name && data.name !== theme.name) {
      const existing = this.db.prepare(`
        SELECT id FROM custom_themes WHERE creator_id = ? AND name = ? AND id != ?
      `).get(userId, data.name, themeId);

      if (existing) {
        return { success: false, error: 'A theme with this name already exists' };
      }
    }

    // Build update query dynamically
    const updates = [];
    const params = [];

    if (data.name !== undefined) {
      updates.push('name = ?');
      params.push(data.name);
    }
    if (data.description !== undefined) {
      updates.push('description = ?');
      params.push(data.description);
    }
    if (data.variables !== undefined) {
      updates.push('variables = ?');
      params.push(JSON.stringify(data.variables));
    }
    if (data.isPublic !== undefined) {
      updates.push('is_public = ?');
      params.push(data.isPublic ? 1 : 0);
    }

    updates.push('updated_at = ?');
    params.push(now);
    params.push(themeId, userId);

    this.db.prepare(`
      UPDATE custom_themes
      SET ${updates.join(', ')}
      WHERE id = ? AND creator_id = ?
    `).run(...params);

    return { success: true };
  }

  // Delete a custom theme
  deleteCustomTheme(themeId, userId) {
    // Verify ownership
    const theme = this.db.prepare(`
      SELECT * FROM custom_themes WHERE id = ? AND creator_id = ?
    `).get(themeId, userId);

    if (!theme) {
      return { success: false, error: 'Theme not found or access denied' };
    }

    // Delete theme (CASCADE will delete installs)
    this.db.prepare('DELETE FROM custom_themes WHERE id = ?').run(themeId);

    return { success: true };
  }

  // Install a public theme
  installTheme(themeId, userId) {
    const now = new Date().toISOString();

    // Verify theme exists and is public (or user is creator)
    const theme = this.db.prepare(`
      SELECT * FROM custom_themes WHERE id = ?
    `).get(themeId);

    if (!theme) {
      return { success: false, error: 'Theme not found' };
    }

    if (!theme.is_public && theme.creator_id !== userId) {
      return { success: false, error: 'Theme is not public' };
    }

    // Check if already installed
    const existing = this.db.prepare(`
      SELECT 1 FROM custom_theme_installs WHERE user_id = ? AND theme_id = ?
    `).get(userId, themeId);

    if (existing) {
      return { success: false, error: 'Theme already installed' };
    }

    // Install theme
    this.db.prepare(`
      INSERT INTO custom_theme_installs (user_id, theme_id, installed_at)
      VALUES (?, ?, ?)
    `).run(userId, themeId, now);

    // Increment install count (don't count creator's own install)
    if (theme.creator_id !== userId) {
      this.db.prepare(`
        UPDATE custom_themes SET install_count = install_count + 1 WHERE id = ?
      `).run(themeId);
    }

    return { success: true };
  }

  // Uninstall a theme
  uninstallTheme(themeId, userId) {
    // Verify theme exists
    const theme = this.db.prepare(`
      SELECT * FROM custom_themes WHERE id = ?
    `).get(themeId);

    if (!theme) {
      return { success: false, error: 'Theme not found' };
    }

    // Can't uninstall your own theme
    if (theme.creator_id === userId) {
      return { success: false, error: 'Cannot uninstall your own theme' };
    }

    // Check if installed
    const existing = this.db.prepare(`
      SELECT 1 FROM custom_theme_installs WHERE user_id = ? AND theme_id = ?
    `).get(userId, themeId);

    if (!existing) {
      return { success: false, error: 'Theme not installed' };
    }

    // Uninstall theme
    this.db.prepare(`
      DELETE FROM custom_theme_installs WHERE user_id = ? AND theme_id = ?
    `).run(userId, themeId);

    // Decrement install count
    this.db.prepare(`
      UPDATE custom_themes SET install_count = install_count - 1 WHERE id = ? AND install_count > 0
    `).run(themeId);

    return { success: true };
  }

  // Get public themes for gallery (paginated)
  getPublicThemes(options = {}) {
    const { limit = 20, offset = 0, sortBy = 'newest', search = null } = options;

    let orderBy;
    switch (sortBy) {
      case 'popular':
        orderBy = 'ct.install_count DESC, ct.created_at DESC';
        break;
      case 'newest':
      default:
        orderBy = 'ct.created_at DESC';
        break;
    }

    let whereClause = 'WHERE ct.is_public = 1';
    const params = [];

    if (search) {
      whereClause += ' AND (ct.name LIKE ? OR ct.description LIKE ? OR u.handle LIKE ? OR u.display_name LIKE ?)';
      const searchPattern = `%${search}%`;
      params.push(searchPattern, searchPattern, searchPattern, searchPattern);
    }

    const themes = this.db.prepare(`
      SELECT ct.*, u.handle as creator_handle, u.display_name as creator_display_name
      FROM custom_themes ct
      JOIN users u ON ct.creator_id = u.id
      ${whereClause}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params, limit + 1, offset);

    const hasMore = themes.length > limit;
    const results = themes.slice(0, limit);

    return {
      themes: results.map(t => ({
        id: t.id,
        name: t.name,
        description: t.description,
        variables: JSON.parse(t.variables),
        isPublic: true,
        installCount: t.install_count,
        creatorId: t.creator_id,
        creatorHandle: t.creator_handle,
        creatorDisplayName: t.creator_display_name,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
      })),
      hasMore,
      total: this.db.prepare(`SELECT COUNT(*) as count FROM custom_themes ct JOIN users u ON ct.creator_id = u.id ${whereClause}`).get(...params).count,
    };
  }

  // === Ping Methods ===
  getPingsForWave(waveId, userId = null) {
    const readAt = new Date().toISOString();
    // Get blocked/muted users
    let blockedIds = [];
    let mutedIds = [];
    if (userId) {
      blockedIds = this.blockedIdsFor(userId);
      mutedIds = this.mutedIdsFor(userId);
    }

    let sql = `
      SELECT d.*,
             u.display_name as user_display_name, u.avatar as user_avatar, u.avatar_url as user_avatar_url, u.handle as user_handle,
             b.name as bot_name, b.id as bot_id,
             (SELECT COUNT(*) FROM pings WHERE parent_id = d.id) as reply_count
      FROM pings d
      JOIN users u ON d.author_id = u.id
      LEFT JOIN bots b ON d.bot_id = b.id
      WHERE d.wave_id = ?
    `;
    const params = [waveId];

    if (blockedIds.length > 0) {
      sql += ` AND d.author_id NOT IN (${blockedIds.map(() => '?').join(',')})`;
      params.push(...blockedIds);
    }
    if (mutedIds.length > 0) {
      sql += ` AND d.author_id NOT IN (${mutedIds.map(() => '?').join(',')})`;
      params.push(...mutedIds);
    }

    sql += ' ORDER BY d.created_at ASC';

    const rows = this.db.prepare(sql).all(...params);

    // Batch-load read receipts for all pings in one query (avoids N+1: was 2
    // queries per ping). Group into a Map<pingId, Set<userId>> for O(1) lookup.
    const readByMap = new Map();
    if (rows.length > 0) {
      const pingIds = rows.map(d => d.id);
      const placeholders = pingIds.map(() => '?').join(',');
      const receipts = this.db.prepare(
        `SELECT ping_id, user_id FROM ping_read_by WHERE ping_id IN (${placeholders})`
      ).all(...pingIds);
      for (const rb of receipts) {
        let set = readByMap.get(rb.ping_id);
        if (!set) { set = new Set(); readByMap.set(rb.ping_id, set); }
        set.add(rb.user_id);
      }
    }

    const localPings = rows.map(d => {
      // Read state derived from the batched map (no per-ping query)
      const readSet = readByMap.get(d.id);
      const hasRead = userId ? !!(readSet && readSet.has(userId)) : false;
      const isUnread = d.deleted ? false : (userId ? !hasRead && d.author_id !== userId : false);

      // Get read by users
      const readBy = readSet ? [...readSet] : [];

      // Use bot information if this is a bot ping
      const isBot = !!d.bot_id;
      const senderName = isBot ? `[Bot] ${d.bot_name}` : d.user_display_name;
      const senderAvatar = isBot ? '🤖' : d.user_avatar;
      const senderAvatarUrl = isBot ? null : d.user_avatar_url;
      const senderHandle = isBot ? d.bot_name.toLowerCase().replace(/\s+/g, '-') : d.user_handle;

      return {
        id: d.id,
        waveId: d.wave_id,
        parentId: d.parent_id,
        authorId: d.author_id,
        content: d.content,
        privacy: d.privacy,
        version: d.version,
        createdAt: d.created_at,
        editedAt: d.edited_at,
        deleted: d.deleted === 1,
        deletedAt: d.deleted_at,
        reactions: d.reactions ? JSON.parse(d.reactions) : {},
        readBy,
        sender_name: senderName,
        sender_avatar: senderAvatar,
        sender_avatar_url: senderAvatarUrl,
        sender_handle: senderHandle,
        author_id: d.author_id,
        parent_id: d.parent_id,
        wave_id: d.wave_id,
        created_at: d.created_at,
        edited_at: d.edited_at,
        deleted_at: d.deleted_at,
        is_unread: isUnread,
        brokenOutTo: d.broken_out_to,
        isRemote: false,
        encrypted: d.encrypted === 1,
        nonce: d.nonce,
        keyVersion: d.key_version,
        format: d.format || 1,
        isBot: isBot,
        botId: d.bot_id || undefined,
        // Media fields (v2.7.0)
        // Event card (v2.72.0) — the client renders the card from this id.
        event_id: d.event_id || null,
        // Dice roll (v2.158.0) — the card asks for the roll, which says what this reader may see.
        roll_id: d.roll_id || null,
        // Pinned pings (v2.74.0) — wave-wide, so this ships to every participant.
        pinned_at: d.pinned_at || null,
        pinned_by: d.pinned_by || null,
        media_type: d.media_type,
        media_url: d.media_url,
        media_duration: d.media_duration,
        media_encrypted: d.media_encrypted === 1,
        // Threading fields (v2.38.0)
        threaded: d.threaded === 1,
        is_thread_reply: d.is_thread_reply === 1,
        reply_count: d.reply_count || 0,
        // Expiring pings (v2.122.0). A deleted ping that still has an expiry
        // is one the sweep erased; deleting by hand clears it.
        expiresAt: d.expires_at || null,
        expired: d.deleted === 1 && !!d.expires_at,
      };
    }).map(p => hideIfExpired(p, readAt));

    // Also get remote pings for federated waves
    const remotePings = this.getRemotePingsForWave(waveId, userId).map(rd => ({
      id: rd.id,
      waveId: rd.waveId,
      parentId: rd.parentId,
      authorId: rd.authorId,
      content: rd.content,
      privacy: null,
      version: rd.version ?? 1,
      // Batch 3B: the version as held (null if never said), for the history
      // this server hands on; `version` above is for display.
      remoteVersion: rd.version,
      createdAt: rd.createdAt,
      editedAt: rd.editedAt,
      deleted: rd.deleted,
      deletedAt: null,
      reactions: rd.reactions || {},
      readBy: [],
      sender_name: rd.authorDisplayName || 'Unknown',
      sender_avatar: rd.authorAvatar || '?',
      sender_avatar_url: rd.authorAvatarUrl,
      sender_handle: `${rd.authorId}@${rd.authorNode}`,
      author_id: rd.authorId,
      parent_id: rd.parentId,
      wave_id: rd.waveId,
      created_at: rd.createdAt,
      edited_at: rd.editedAt,
      deleted_at: null,
      is_unread: false, // Remote pings don't track read status locally
      brokenOutTo: null,
      isRemote: true,
      originNode: rd.originNode,
      authorNode: rd.authorNode,
      // v2.152.0: what a device needs to open it.
      encrypted: rd.encrypted,
      nonce: rd.nonce,
      keyVersion: rd.keyVersion,
      format: rd.format,
    }));

    // Merge and deduplicate by ID (prefer local over remote)
    const seenIds = new Set(localPings.map(d => d.id));
    const uniqueRemotePings = remotePings.filter(rd => !seenIds.has(rd.id));

    const allPings = [...localPings, ...uniqueRemotePings];
    allPings.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    return allPings;
  }

  // Backward compatibility aliases
  getMessagesForWave(waveId, userId = null) {
    return this.getPingsForWave(waveId, userId);
  }
  getDropletsForWave(waveId, userId = null) {
    return this.getPingsForWave(waveId, userId);
  }

  // Low-Bandwidth Mode: Minimal ping fetching (v2.10.0)
  // Omits reactions, readBy, and is_unread to reduce payload by 30-50%
  getPingsForWaveMinimal(waveId, userId = null) {
    const readAt = new Date().toISOString();
    // Get blocked/muted users
    let blockedIds = [];
    let mutedIds = [];
    if (userId) {
      blockedIds = this.blockedIdsFor(userId);
      mutedIds = this.mutedIdsFor(userId);
    }

    let sql = `
      SELECT d.id, d.wave_id, d.parent_id, d.author_id, d.content,
             d.created_at, d.edited_at, d.deleted, d.deleted_at, d.encrypted, d.nonce, d.key_version, d.format,
             d.broken_out_to, d.media_type, d.media_url, d.media_duration, d.media_encrypted,
             d.threaded, d.is_thread_reply, d.event_id, d.roll_id, d.pinned_at, d.pinned_by,
             d.expires_at,
             (SELECT COUNT(*) FROM pings WHERE parent_id = d.id) as reply_count,
             u.display_name as user_display_name, u.avatar as user_avatar, u.avatar_url as user_avatar_url, u.handle as user_handle,
             b.name as bot_name, b.id as bot_id
      FROM pings d
      JOIN users u ON d.author_id = u.id
      LEFT JOIN bots b ON d.bot_id = b.id
      WHERE d.wave_id = ?
    `;
    const params = [waveId];

    if (blockedIds.length > 0) {
      sql += ` AND d.author_id NOT IN (${blockedIds.map(() => '?').join(',')})`;
      params.push(...blockedIds);
    }
    if (mutedIds.length > 0) {
      sql += ` AND d.author_id NOT IN (${mutedIds.map(() => '?').join(',')})`;
      params.push(...mutedIds);
    }

    sql += ' ORDER BY d.created_at ASC';

    const rows = this.db.prepare(sql).all(...params);

    const localPings = rows.map(d => {
      // Use bot information if this is a bot ping
      const isBot = !!d.bot_id;
      const senderName = isBot ? `[Bot] ${d.bot_name}` : d.user_display_name;
      const senderAvatar = isBot ? '🤖' : d.user_avatar;
      const senderAvatarUrl = isBot ? null : d.user_avatar_url;
      const senderHandle = isBot ? d.bot_name.toLowerCase().replace(/\s+/g, '-') : d.user_handle;

      return {
        id: d.id,
        waveId: d.wave_id,
        parentId: d.parent_id,
        authorId: d.author_id,
        content: d.content,
        createdAt: d.created_at,
        editedAt: d.edited_at,
        deleted: d.deleted === 1,
        sender_name: senderName,
        sender_avatar: senderAvatar,
        sender_avatar_url: senderAvatarUrl,
        sender_handle: senderHandle,
        author_id: d.author_id,
        parent_id: d.parent_id,
        wave_id: d.wave_id,
        created_at: d.created_at,
        edited_at: d.edited_at,
        brokenOutTo: d.broken_out_to,
        isRemote: false,
        encrypted: d.encrypted === 1,
        nonce: d.nonce,
        keyVersion: d.key_version,
        format: d.format || 1,
        isBot: isBot,
        botId: d.bot_id || undefined,
        // Media fields (v2.7.0)
        // Event card (v2.72.0) — the client renders the card from this id.
        event_id: d.event_id || null,
        // Dice roll (v2.158.0) — the card asks for the roll, which says what this reader may see.
        roll_id: d.roll_id || null,
        // Pinned pings (v2.74.0) — wave-wide, so this ships to every participant.
        pinned_at: d.pinned_at || null,
        pinned_by: d.pinned_by || null,
        media_type: d.media_type,
        media_url: d.media_url,
        media_duration: d.media_duration,
        media_encrypted: d.media_encrypted === 1,
        // Threading fields (v2.38.0)
        threaded: d.threaded === 1,
        is_thread_reply: d.is_thread_reply === 1,
        reply_count: d.reply_count || 0,
        expiresAt: d.expires_at || null,
        expired: d.deleted === 1 && !!d.expires_at,
        // Omitted for minimal mode: reactions, readBy, is_unread
        minimal: true,
      };
    }).map(p => hideIfExpired(p, readAt));

    // Also get remote pings for federated waves (minimal)
    const remotePings = this.getRemotePingsForWave(waveId, userId).map(rd => ({
      id: rd.id,
      waveId: rd.waveId,
      parentId: rd.parentId,
      authorId: rd.authorId,
      content: rd.content,
      createdAt: rd.createdAt,
      editedAt: rd.editedAt,
      deleted: rd.deleted,
      sender_name: rd.authorDisplayName || 'Unknown',
      sender_avatar: rd.authorAvatar || '?',
      sender_avatar_url: rd.authorAvatarUrl,
      sender_handle: `${rd.authorId}@${rd.authorNode}`,
      author_id: rd.authorId,
      parent_id: rd.parentId,
      wave_id: rd.waveId,
      created_at: rd.createdAt,
      edited_at: rd.editedAt,
      brokenOutTo: null,
      isRemote: true,
      originNode: rd.originNode,
      authorNode: rd.authorNode,
      // v2.152.0: what a device needs to open it.
      encrypted: rd.encrypted,
      nonce: rd.nonce,
      keyVersion: rd.keyVersion,
      format: rd.format,
      expiresAt: rd.expiresAt || null,
      minimal: true,
    }));

    // Merge and deduplicate by ID (prefer local over remote)
    const seenIds = new Set(localPings.map(d => d.id));
    const uniqueRemotePings = remotePings.filter(rd => !seenIds.has(rd.id));

    const allPings = [...localPings, ...uniqueRemotePings];
    allPings.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    return allPings;
  }

  getDropletsForWaveMinimal(waveId, userId = null) {
    return this.getPingsForWaveMinimal(waveId, userId);
  }

  createPing(data) {
    const now = new Date().toISOString();

    // For encrypted content, skip sanitization (it's base64 ciphertext)
    // For unencrypted content, sanitize and auto-embed media URLs
    let content;
    if (data.encrypted) {
      content = data.content;  // Raw ciphertext, no processing
    } else {
      content = sanitizeMessage(data.content);
      content = detectAndEmbedMedia(content);
    }

    const ping = {
      id: `ping-${uuidv4()}`,
      waveId: data.waveId,
      parentId: data.parentId || null,
      authorId: data.authorId,
      content: content,
      privacy: data.privacy || 'private',
      version: 1,
      createdAt: now,
      editedAt: null,
      reactions: {},
      encrypted: data.encrypted ? 1 : 0,
      nonce: data.nonce || null,
      keyVersion: data.keyVersion || null,
      // v2.149.0: 1, or 2 for a ping bound to its wave and author.
      format: data.encrypted && data.format === 2 ? 2 : 1,
      // Media fields (v2.7.0)
      mediaType: data.mediaType || null,       // 'audio', 'video', or null
      mediaUrl: data.mediaUrl || null,
      mediaDuration: data.mediaDuration || null,
      mediaEncrypted: data.mediaEncrypted ? 1 : 0,
      // Threading fields (v2.38.0)
      is_thread_reply: data.isThreadReply ? 1 : 0,
      // Event card (v2.72.0) — the card renders from this id, never from a copy.
      eventId: data.eventId || null,
      // Expiring pings (v2.122.0). A route that let the sender choose passes
      // the time; anything else — bots, webhooks, event cards — gets the
      // wave's timer here, so no caller can forget it.
      expiresAt: data.expiresAt !== undefined ? (data.expiresAt || null) : this.waveExpiryFrom(data.waveId, now),
    };

    // A reply's parent may be a ping from another server, held in remote_pings
    // (v2.185.1: pings.parent_id has no foreign key).
    this.db.prepare(`
      INSERT INTO pings (id, wave_id, parent_id, author_id, content, privacy, version, created_at, reactions, encrypted, nonce, key_version, format, bot_id, media_type, media_url, media_duration, media_encrypted, is_thread_reply, event_id, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ping.id, ping.waveId, ping.parentId, ping.authorId, ping.content, ping.privacy, ping.version, ping.createdAt, ping.encrypted, ping.nonce, ping.keyVersion, ping.format, data.botId || null, ping.mediaType, ping.mediaUrl, ping.mediaDuration, ping.mediaEncrypted, ping.is_thread_reply, ping.eventId, ping.expiresAt);

    // Author has read their own ping (skip for bot pings)
    if (!data.botId) {
      this.db.prepare('INSERT INTO ping_read_by (ping_id, user_id, read_at) VALUES (?, ?, ?)').run(ping.id, data.authorId, now);
    }

    // Update wave timestamp
    this.updateWaveTimestamp(data.waveId);

    // If it's a bot ping, return bot information
    if (data.botId) {
      const bot = this.getBot(data.botId);
      return {
        ...ping,
        bot_id: data.botId,
        sender_name: bot ? `[Bot] ${bot.name}` : '[Bot] Unknown',
        sender_avatar: '🤖',
        sender_avatar_url: null,
        sender_handle: bot ? bot.name.toLowerCase().replace(/\s+/g, '-') : 'unknown-bot',
        author_id: ping.authorId,
        parent_id: ping.parentId,
        wave_id: ping.waveId,
        created_at: ping.createdAt,
        edited_at: ping.editedAt,
        isBot: true,
        botId: data.botId,
        // Media fields (v2.7.0)
        media_type: ping.mediaType,
        media_url: ping.mediaUrl,
        media_duration: ping.mediaDuration,
        media_encrypted: ping.mediaEncrypted,
      };
    }

    const author = this.findUserById(data.authorId);
    return {
      ...ping,
      sender_name: author?.displayName || 'Unknown',
      sender_avatar: author?.avatar || '?',
      sender_avatar_url: author?.avatarUrl || null,
      sender_handle: author?.handle || 'unknown',
      author_id: ping.authorId,
      parent_id: ping.parentId,
      wave_id: ping.waveId,
      created_at: ping.createdAt,
      edited_at: ping.editedAt,
      // Media fields (v2.7.0)
      media_type: ping.mediaType,
      media_url: ping.mediaUrl,
      media_duration: ping.mediaDuration,
      media_encrypted: ping.mediaEncrypted,
    };
  }

  // Backward compatibility aliases
  createMessage(data) { return this.createPing(data); }

  // === Tabletop role-playing (v2.158.0, docs/ttrpg/README.md) ===

  getWaveTable(waveId) {
    const row = this.db.prepare('SELECT * FROM wave_tables WHERE wave_id = ?').get(waveId);
    if (!row) return null;
    const gms = this.db.prepare('SELECT user_id FROM wave_table_gms WHERE wave_id = ? ORDER BY user_id').all(waveId).map(r => r.user_id);
    return { waveId, system: row.system, defaultVisibility: row.default_visibility, gms, updatedBy: row.updated_by, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  setWaveTable(waveId, { system, defaultVisibility, gms }, userId) {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO wave_tables (wave_id, system, default_visibility, updated_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(wave_id) DO UPDATE SET system = excluded.system, default_visibility = excluded.default_visibility,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at
      `).run(waveId, system, defaultVisibility, userId, now, now);
      this.db.prepare('DELETE FROM wave_table_gms WHERE wave_id = ?').run(waveId);
      const add = this.db.prepare('INSERT OR IGNORE INTO wave_table_gms (wave_id, user_id) VALUES (?, ?)');
      for (const gm of gms) add.run(waveId, gm);
    })();
    return this.getWaveTable(waveId);
  }

  // The rolls stay: they're the record of the game, and a table switched on again sees them.
  removeWaveTable(waveId) {
    return this.db.prepare('DELETE FROM wave_tables WHERE wave_id = ?').run(waveId).changes > 0;
  }

  createDiceRoll({ waveId, rollerId, roll, visibility, ref = null }) {
    const row = {
      id: `roll-${crypto.randomUUID()}`, wave_id: waveId, roller_id: rollerId, expression: roll.expression,
      result: JSON.stringify({ terms: roll.terms, crit: roll.crit }), total: roll.total, visibility,
      ping_id: null, created_at: new Date().toISOString(), ref,
    };
    this.db.prepare(`
      INSERT INTO dice_rolls (id, wave_id, roller_id, expression, result, total, visibility, ping_id, created_at, ref)
      VALUES (@id, @wave_id, @roller_id, @expression, @result, @total, @visibility, @ping_id, @created_at, @ref)
    `).run(row);
    return this.diceRollFromRow(row);
  }

  diceRollFromRow(r) {
    const result = JSON.parse(r.result);
    return { id: r.id, waveId: r.wave_id, rollerId: r.roller_id, expression: r.expression, terms: result.terms,
      crit: result.crit || null, total: r.total, visibility: r.visibility, pingId: r.ping_id || null, createdAt: r.created_at, ref: r.ref || null };
  }

  getDiceRollsByIds(waveId, ids) {
    if (!ids.length) return [];
    return this.db.prepare(`SELECT * FROM dice_rolls WHERE wave_id = ? AND id IN (${ids.map(() => '?').join(',')})`)
      .all(waveId, ...ids).map(r => this.diceRollFromRow(r));
  }

  listDiceRolls(waveId, { rollerId = null, before = null, limit = 50, refPrefix = null } = {}) {
    const where = ['wave_id = ?']; const params = [waveId];
    if (rollerId) { where.push('roller_id = ?'); params.push(rollerId); }
    // A ref is [A-Za-z0-9:_-] only (checked by the route), so it needs no LIKE escaping.
    if (refPrefix) { where.push('ref LIKE ?'); params.push(`${refPrefix}%`); }
    if (before) { where.push('created_at < ?'); params.push(before); }
    return this.db.prepare(`SELECT * FROM dice_rolls WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, Math.min(Math.max(1, limit), 200)).map(r => this.diceRollFromRow(r));
  }

  // A roll goes on one ping, its roller's, in its own wave: claimed atomically,
  // so two pings can't both take it.
  claimDiceRoll(rollId, { pingId, rollerId, waveId }) {
    return this.db.prepare('UPDATE dice_rolls SET ping_id = ? WHERE id = ? AND roller_id = ? AND wave_id = ? AND ping_id IS NULL')
      .run(pingId, rollId, rollerId, waveId).changes === 1;
  }

  setPingRoll(pingId, rollId) {
    this.db.prepare('UPDATE pings SET roll_id = ? WHERE id = ?').run(rollId, pingId);
  }

  // === Character sheets (v2.159.0) ===

  sheetFromRow(r) {
    return {
      id: r.id, waveId: r.wave_id, ownerId: r.owner_id, system: r.system, visibility: r.visibility, version: r.version,
      data: r.data, encrypted: !!r.encrypted, nonce: r.nonce || null, keyVersion: r.key_version || null,
      updatedBy: r.updated_by || null, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  getCharacterSheet(waveId, sheetId) {
    const r = this.db.prepare('SELECT * FROM character_sheets WHERE id = ? AND wave_id = ?').get(sheetId, waveId);
    return r ? this.sheetFromRow(r) : null;
  }

  listCharacterSheets(waveId) {
    return this.db.prepare('SELECT * FROM character_sheets WHERE wave_id = ? ORDER BY created_at').all(waveId).map(r => this.sheetFromRow(r));
  }

  countCharacterSheets(waveId, ownerId) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM character_sheets WHERE wave_id = ? AND owner_id = ?').get(waveId, ownerId).n;
  }

  createCharacterSheet({ id, waveId, ownerId, system, visibility, body }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO character_sheets (id, wave_id, owner_id, system, visibility, version, data, encrypted, nonce, key_version, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, waveId, ownerId, system, visibility, body.data, body.encrypted ? 1 : 0, body.nonce, body.keyVersion, ownerId, now, now);
    return this.getCharacterSheet(waveId, id);
  }

  // Written only if nobody wrote it since `baseVersion`; returns the sheet, or null on a conflict.
  updateCharacterSheet(waveId, sheetId, baseVersion, { visibility, body }, userId) {
    const changes = this.db.prepare(`
      UPDATE character_sheets SET version = version + 1, data = ?, encrypted = ?, nonce = ?, key_version = ?,
        visibility = ?, updated_by = ?, updated_at = ?
      WHERE id = ? AND wave_id = ? AND version = ?
    `).run(body.data, body.encrypted ? 1 : 0, body.nonce, body.keyVersion, visibility, userId, new Date().toISOString(),
      sheetId, waveId, baseVersion).changes;
    return changes === 1 ? this.getCharacterSheet(waveId, sheetId) : null;
  }

  // A GM gives a sheet to someone (v2.169.0), and the tokens that stand for
  // it with it, in one transaction. The version moves so a write begun
  // before the change is checked again.
  assignCharacterSheet(waveId, sheetId, ownerId, tokenIds, userId) {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const changes = this.db.prepare(`
        UPDATE character_sheets SET owner_id = ?, version = version + 1, updated_by = ?, updated_at = ?
        WHERE id = ? AND wave_id = ?
      `).run(ownerId, userId, now, sheetId, waveId).changes;
      if (changes !== 1) return null;
      const token = this.db.prepare(`
        UPDATE table_docs SET owner_id = ?, version = version + 1, updated_by = ?, updated_at = ?
        WHERE id = ? AND wave_id = ? AND kind = 'token'
      `);
      for (const id of tokenIds) token.run(ownerId, userId, now, id, waveId);
      return this.getCharacterSheet(waveId, sheetId);
    })();
  }

  // === The GM's tools (v2.160.0) ===

  tableDocFromRow(r) {
    return {
      id: r.id, waveId: r.wave_id, kind: r.kind, audience: r.audience, version: r.version, data: r.data,
      encrypted: !!r.encrypted, nonce: r.nonce || null, keyVersion: r.key_version || null, keyScope: r.key_scope || 'wave', ownerId: r.owner_id || null,
      createdBy: r.created_by || null, updatedBy: r.updated_by || null, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  getTableDoc(waveId, docId) {
    const r = this.db.prepare('SELECT * FROM table_docs WHERE id = ? AND wave_id = ?').get(docId, waveId);
    return r ? this.tableDocFromRow(r) : null;
  }

  listTableDocs(waveId, kind = null) {
    const rows = kind
      ? this.db.prepare('SELECT * FROM table_docs WHERE wave_id = ? AND kind = ? ORDER BY created_at').all(waveId, kind)
      : this.db.prepare('SELECT * FROM table_docs WHERE wave_id = ? ORDER BY created_at').all(waveId);
    return rows.map(r => this.tableDocFromRow(r));
  }

  countTableDocs(waveId) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM table_docs WHERE wave_id = ?').get(waveId).n;
  }

  createTableDoc({ id, waveId, kind, audience, body, userId, ownerId = null }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO table_docs (id, wave_id, kind, audience, version, data, encrypted, nonce, key_version, key_scope, owner_id, created_by, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, waveId, kind, audience, body.data, body.encrypted ? 1 : 0, body.nonce, body.keyVersion, body.keyScope || 'wave', ownerId, userId, userId, now, now);
    return this.getTableDoc(waveId, id);
  }

  updateTableDoc(waveId, docId, baseVersion, { audience, body }, userId) {
    const changes = this.db.prepare(`
      UPDATE table_docs SET version = version + 1, data = ?, encrypted = ?, nonce = ?, key_version = ?, key_scope = ?,
        audience = ?, updated_by = ?, updated_at = ?
      WHERE id = ? AND wave_id = ? AND version = ?
    `).run(body.data, body.encrypted ? 1 : 0, body.nonce, body.keyVersion, body.keyScope || 'wave', audience, userId, new Date().toISOString(),
      docId, waveId, baseVersion).changes;
    return changes === 1 ? this.getTableDoc(waveId, docId) : null;
  }

  // === The GM key (v2.162.0) ===

  // The documents count too (v2.185.10): when the last copy of a key is gone,
  // the next one must not take its number, or what is still sealed with the
  // lost key would claim to be sealed with the new.
  gmKeyVersion(waveId) {
    return this.db.prepare(`SELECT MAX(v) AS v FROM (
      SELECT MAX(key_version) AS v FROM table_gm_keys WHERE wave_id = ?
      UNION ALL SELECT MAX(key_version) FROM table_docs WHERE wave_id = ? AND key_scope = 'gm')`).get(waveId, waveId).v || 0;
  }

  /** Every GM key someone holds, for rewrapping when they replace their keys. */
  getAllGmKeyRowsForUser(userId) {
    return this.db.prepare(`
      SELECT k.*, w.federation_state, w.origin_wave_id FROM table_gm_keys k LEFT JOIN waves w ON w.id = k.wave_id
      WHERE k.user_id = ? ORDER BY k.wave_id, k.key_version
    `).all(userId).map(r => ({
      waveId: r.wave_id, version: r.key_version, encryptedKey: r.encrypted_key, nonce: r.nonce,
      wrappedBy: r.wrapped_by, wrapperPublicKey: r.wrapper_public_key,
      originWaveId: r.federation_state === 'participant' && r.origin_wave_id ? r.origin_wave_id : r.wave_id,
    }));
  }

  /** The keypair that opens them is gone. Returns the tables they were for. */
  deleteGmKeysFor(userId) {
    const waveIds = this.db.prepare('SELECT DISTINCT wave_id FROM table_gm_keys WHERE user_id = ?').all(userId).map(r => r.wave_id);
    this.db.prepare('DELETE FROM table_gm_keys WHERE user_id = ?').run(userId);
    return waveIds;
  }

  gmKeyHolders(waveId, version) {
    return this.db.prepare('SELECT user_id FROM table_gm_keys WHERE wave_id = ? AND key_version = ?').all(waveId, version).map(r => r.user_id);
  }

  gmKeysFor(waveId, userId) {
    return this.db.prepare('SELECT * FROM table_gm_keys WHERE wave_id = ? AND user_id = ? ORDER BY key_version').all(waveId, userId).map(r => ({
      version: r.key_version, encryptedKey: r.encrypted_key, nonce: r.nonce, wrappedBy: r.wrapped_by, wrapperPublicKey: r.wrapper_public_key,
    }));
  }

  /** A new version for everyone listed, only if it is the next one. False if someone made it first. */
  addGmKeyVersion(waveId, version, keys, wrappedBy, wrapperPublicKey) {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      if (this.gmKeyVersion(waveId) !== version - 1) return false;
      const add = this.db.prepare('INSERT INTO table_gm_keys (wave_id, user_id, key_version, encrypted_key, nonce, wrapped_by, wrapper_public_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const k of keys) add.run(waveId, k.userId, version, k.encryptedKey, k.nonce, wrappedBy, wrapperPublicKey, now);
      return true;
    })();
  }

  /** Give someone versions they lack; never over one they hold. Returns how many were added. */
  grantGmKeys(waveId, userId, keys, wrappedBy, wrapperPublicKey) {
    const now = new Date().toISOString();
    const add = this.db.prepare('INSERT OR IGNORE INTO table_gm_keys (wave_id, user_id, key_version, encrypted_key, nonce, wrapped_by, wrapper_public_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    return this.db.transaction(() => keys.reduce((n, k) => n + add.run(waveId, userId, k.version, k.encryptedKey, k.nonce, wrappedBy, wrapperPublicKey, now).changes, 0))();
  }

  deleteTableDoc(waveId, docId) {
    return this.db.prepare('DELETE FROM table_docs WHERE id = ? AND wave_id = ?').run(docId, waveId).changes > 0;
  }

  deleteCharacterSheet(waveId, sheetId) {
    return this.db.prepare('DELETE FROM character_sheets WHERE id = ? AND wave_id = ?').run(sheetId, waveId).changes > 0;
  }
  createDroplet(data) { return this.createPing(data); }

  getPing(pingId) {
    const d = this.db.prepare(`
      SELECT d.*, u.display_name as sender_name, u.avatar as sender_avatar, u.avatar_url as sender_avatar_url, u.handle as sender_handle
      FROM pings d
      JOIN users u ON d.author_id = u.id
      WHERE d.id = ?
    `).get(pingId);

    if (!d) return null;

    return hideIfExpired({
      id: d.id,
      waveId: d.wave_id,
      parentId: d.parent_id,
      authorId: d.author_id,
      content: d.content,
      privacy: d.privacy,
      version: d.version,
      createdAt: d.created_at,
      editedAt: d.edited_at,
      deleted: d.deleted === 1,
      deletedAt: d.deleted_at,
      reactions: d.reactions ? JSON.parse(d.reactions) : {},
      sender_name: d.sender_name,
      sender_avatar: d.sender_avatar,
      sender_avatar_url: d.sender_avatar_url,
      sender_handle: d.sender_handle,
      author_id: d.author_id,
      parent_id: d.parent_id,
      wave_id: d.wave_id,
      created_at: d.created_at,
      edited_at: d.edited_at,
      deleted_at: d.deleted_at,
      brokenOutTo: d.broken_out_to,
      encrypted: d.encrypted === 1,
      nonce: d.nonce,
      keyVersion: d.key_version,
      format: d.format || 1,
      // Media fields (v2.7.0)
      // Event card (v2.72.0) — the client renders the card from this id.
      event_id: d.event_id || null,
      roll_id: d.roll_id || null,
      media_type: d.media_type,
      media_url: d.media_url,
      media_duration: d.media_duration,
      media_encrypted: d.media_encrypted === 1,
      // Threading fields (v2.38.0)
      threaded: d.threaded === 1,
      is_thread_reply: d.is_thread_reply === 1,
      expiresAt: d.expires_at || null,
      expired: d.deleted === 1 && !!d.expires_at,
    }, new Date().toISOString());
  }

  // Backward compatibility aliases
  getMessage(id) { return this.getPing(id); }
  getDroplet(id) { return this.getPing(id); }

  // v2.38.0: Toggle threaded flag on a ping
  threadPing(pingId, threaded = true) {
    const result = this.db.prepare('UPDATE pings SET threaded = ? WHERE id = ? AND deleted = 0').run(threaded ? 1 : 0, pingId);
    return result.changes > 0;
  }

  // v2.39.0: Reparent a message (move to new parent or root)
  reparentPing(pingId, newParentId) {
    const ping = this.db.prepare('SELECT * FROM pings WHERE id = ? AND deleted = 0').get(pingId);
    if (!ping) return { success: false, error: 'Message not found' };

    if (newParentId) {
      const newParent = this.db.prepare('SELECT * FROM pings WHERE id = ? AND deleted = 0').get(newParentId);
      if (!newParent) return { success: false, error: 'Target message not found' };
      if (newParent.wave_id !== ping.wave_id) return { success: false, error: 'Cannot move to a different wave' };

      // Cycle detection: walk ancestor chain from newParentId
      let ancestorId = newParentId;
      while (ancestorId) {
        if (ancestorId === pingId) return { success: false, error: 'Cannot move a message under its own descendant' };
        const ancestor = this.db.prepare('SELECT parent_id FROM pings WHERE id = ?').get(ancestorId);
        ancestorId = ancestor ? ancestor.parent_id : null;
      }
    }

    this.db.prepare('UPDATE pings SET parent_id = ? WHERE id = ?').run(newParentId || null, pingId);
    const updated = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(pingId);
    return { success: true, ping: updated };
  }

  updatePing(pingId, content, { encrypted = false, nonce = null, keyVersion = null, format = 1 } = {}) {
    const existing = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(pingId);
    if (!existing || existing.deleted) return null;

    // Save history
    this.db.prepare(`
      INSERT INTO ping_history (id, ping_id, content, version, edited_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(`hist-${uuidv4()}`, pingId, existing.content, existing.version, new Date().toISOString());

    // Encrypted content must not be sanitized or media-embedded — it is ciphertext
    let processedContent;
    if (encrypted) {
      processedContent = content;
    } else {
      processedContent = sanitizeMessage(content);
      processedContent = detectAndEmbedMedia(processedContent);
    }

    // Update ping — also write back E2EE fields so key version and nonce stay in sync
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE pings
      SET content = ?, version = ?, edited_at = ?,
          encrypted = ?, nonce = ?, key_version = ?, format = ?
      WHERE id = ?
    `).run(processedContent, existing.version + 1, now,
           encrypted ? 1 : 0, nonce ?? existing.nonce, keyVersion ?? existing.key_version,
           encrypted && format === 2 ? 2 : 1,
           pingId);

    // Return updated ping
    const updated = this.db.prepare(`
      SELECT d.*, u.display_name as sender_name, u.avatar as sender_avatar, u.avatar_url as sender_avatar_url, u.handle as sender_handle
      FROM pings d
      JOIN users u ON d.author_id = u.id
      WHERE d.id = ?
    `).get(pingId);

    return {
      id: updated.id,
      waveId: updated.wave_id,
      parentId: updated.parent_id,
      authorId: updated.author_id,
      content: updated.content,
      privacy: updated.privacy,
      version: updated.version,
      createdAt: updated.created_at,
      editedAt: updated.edited_at,
      sender_name: updated.sender_name,
      sender_avatar: updated.sender_avatar,
      sender_avatar_url: updated.sender_avatar_url,
      sender_handle: updated.sender_handle,
      author_id: updated.author_id,
      parent_id: updated.parent_id,
      wave_id: updated.wave_id,
      created_at: updated.created_at,
      edited_at: updated.edited_at,
      encrypted: updated.encrypted,
      nonce: updated.nonce,
      keyVersion: updated.key_version,
      format: updated.format || 1,
    };
  }

  // Backward compatibility aliases
  updateMessage(id, content, opts) { return this.updatePing(id, content, opts); }
  updateDroplet(id, content, opts) { return this.updatePing(id, content, opts); }

  // v2.88.0 — `asStaff` lets wave staff (and instance moderators) remove someone
  // else's ping. It is an explicit opt-in rather than a relaxed check, so a
  // caller that forgets to authorize still gets the author-only behaviour.
  // The route decides who counts as staff; this layer only obeys.
  deletePing(pingId, userId, { asStaff = false } = {}) {
    const existing = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(pingId);
    if (!existing) return { success: false, error: 'Message not found' };
    if (existing.deleted) return { success: false, error: 'Message already deleted' };
    if (existing.author_id !== userId && !asStaff) {
      return { success: false, error: 'Only the author can delete' };
    }

    const now = new Date().toISOString();

    // Soft delete. deleted_by is recorded only when someone other than the
    // author removed it, so NULL keeps its plain meaning — "the author deleted
    // their own" — for every row written before v2.88.0 as well as after.
    const removedByOther = existing.author_id !== userId;
    this.db.prepare(`
      UPDATE pings SET content = '[deleted]', deleted = 1, deleted_at = ?, deleted_by = ?, reactions = '{}',
        -- v2.122.0: a deleted ping with an expiry reads as expired, so a ping
        -- deleted by hand drops it.
        expires_at = NULL
      WHERE id = ?
    `).run(now, removedByOther ? userId : null, pingId);

    // Clear read status
    this.db.prepare('DELETE FROM ping_read_by WHERE ping_id = ?').run(pingId);

    // Clear history
    this.db.prepare('DELETE FROM ping_history WHERE ping_id = ?').run(pingId);
    this.db.prepare('DELETE FROM ping_expiry_files WHERE ping_id = ?').run(pingId);

    return { success: true, pingId, waveId: existing.wave_id, deleted: true, deletedBy: removedByOther ? userId : null };
  }

  // Backward compatibility aliases
  deleteMessage(id, userId, options) { return this.deletePing(id, userId, options); }
  deleteDroplet(id, userId, options) { return this.deletePing(id, userId, options); }

  // ============ Expiring pings (v2.122.0) ============

  /**
   * Note the files an expiring ping carries, so they go with it. Only files
   * its author uploaded count: naming someone else's attachment must not be a
   * way to get it erased. A path with no attachment row is a legacy upload
   * nobody can vouch for, and it is left alone.
   */
  recordPingExpiryFiles(pingId, authorId, paths) {
    const owned = this.db.prepare('SELECT 1 FROM attachments WHERE path = ? AND uploaded_by = ?');
    const insert = this.db.prepare('INSERT OR IGNORE INTO ping_expiry_files (ping_id, path) VALUES (?, ?)');
    let recorded = 0;
    for (const path of new Set(paths)) {
      if (owned.get(path, authorId)) recorded += insert.run(pingId, path).changes;
    }
    return recorded;
  }

  getPingExpiryFiles(pingId) {
    return this.db.prepare('SELECT path FROM ping_expiry_files WHERE ping_id = ? ORDER BY path').all(pingId).map(r => r.path);
  }

  /**
   * Erase every ping whose time has come, and return which they were.
   *
   * The row stays as a placeholder so replies keep their parent; everything
   * that said anything goes: the content (or ciphertext), reactions, read
   * receipts, edit history, the pin, any notification that quoted it, and its
   * files, which are tombstoned so /uploads refuses them at once and the
   * attachment sweep deletes them from storage.
   */
  expireDuePings(now = new Date().toISOString(), limit = 500) {
    const due = this.db.prepare(`
      SELECT id, wave_id, author_id FROM pings
      WHERE expires_at IS NOT NULL AND expires_at <= ? AND deleted = 0
      ORDER BY expires_at LIMIT ?
    `).all(now, limit);
    const dueRemote = this.db.prepare(`
      SELECT id, wave_id FROM remote_pings
      WHERE expires_at IS NOT NULL AND expires_at <= ? AND deleted = 0
      ORDER BY expires_at LIMIT ?
    `).all(now, limit);
    if (!due.length && !dueRemote.length) return { pings: [], files: 0 };

    const filesOf = this.db.prepare('SELECT path FROM ping_expiry_files WHERE ping_id = ?');
    const tombstone = this.db.prepare(`INSERT OR IGNORE INTO attachment_tombstones (path, queued_at) VALUES (?, datetime('now'))`);
    const dropAttachment = this.db.prepare('DELETE FROM attachments WHERE path = ? AND uploaded_by = ?');
    const erase = this.db.prepare(`
      UPDATE pings SET content = '', deleted = 1, deleted_at = ?, reactions = '{}',
        nonce = NULL, media_type = NULL, media_url = NULL, media_duration = NULL,
        event_id = NULL, pinned_at = NULL, pinned_by = NULL
      WHERE id = ? AND deleted = 0
    `);
    const eraseRemote = this.db.prepare(`
      UPDATE remote_pings SET content = '', deleted = 1, reactions = '{}', updated_at = ?
      WHERE id = ? AND deleted = 0
    `);
    let files = 0;
    const expired = [];
    this.db.transaction(() => {
      for (const p of due) {
        for (const { path } of filesOf.all(p.id)) {
          tombstone.run(path);
          dropAttachment.run(path, p.author_id);
          files++;
        }
        if (!erase.run(now, p.id).changes) continue;
        this.db.prepare('DELETE FROM ping_read_by WHERE ping_id = ?').run(p.id);
        this.db.prepare('DELETE FROM ping_history WHERE ping_id = ?').run(p.id);
        this.db.prepare('DELETE FROM ping_expiry_files WHERE ping_id = ?').run(p.id);
        this.db.prepare('DELETE FROM notifications WHERE ping_id = ?').run(p.id);
        expired.push({ id: p.id, waveId: p.wave_id, remote: false });
      }
      for (const p of dueRemote) {
        if (eraseRemote.run(now, p.id).changes) expired.push({ id: p.id, waveId: p.wave_id, remote: true });
      }
    })();
    return { pings: expired, files };
  }

  /** When a ping sent at `from` would expire under its wave's timer, or null. */
  waveExpiryFrom(waveId, from = new Date().toISOString()) {
    const ttl = this.db.prepare('SELECT ping_ttl FROM waves WHERE id = ?').get(waveId)?.ping_ttl;
    return ttl ? new Date(Date.parse(from) + ttl * 1000).toISOString() : null;
  }

  /** A wave's ping timer in seconds; null turns it off. */
  setWavePingTtl(waveId, ttl) {
    this.db.prepare('UPDATE waves SET ping_ttl = ? WHERE id = ?').run(ttl || null, waveId);
    return this.getWave(waveId);
  }

  togglePingReaction(pingId, userId, emoji) {
    const existing = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(pingId);
    if (!existing) return { success: false, error: 'Message not found' };
    if (existing.deleted) return { success: false, error: 'Cannot react to deleted message' };

    let reactions = existing.reactions ? JSON.parse(existing.reactions) : {};
    if (!reactions[emoji]) reactions[emoji] = [];

    const userIndex = reactions[emoji].indexOf(userId);
    let added = false;
    if (userIndex > -1) {
      reactions[emoji].splice(userIndex, 1);
      if (reactions[emoji].length === 0) delete reactions[emoji];
    } else {
      reactions[emoji].push(userId);
      added = true;
    }

    this.db.prepare('UPDATE pings SET reactions = ? WHERE id = ?').run(JSON.stringify(reactions), pingId);

    return { success: true, pingId, reactions, waveId: existing.wave_id, authorId: existing.author_id, added };
  }

  // Backward compatibility aliases
  toggleMessageReaction(id, userId, emoji) { return this.togglePingReaction(id, userId, emoji); }
  toggleDropletReaction(id, userId, emoji) { return this.togglePingReaction(id, userId, emoji); }

  // ===== Pinned pings (v2.74.0) =====
  // A pin belongs to the wave, not the pinner: anyone in the wave sees it and
  // anyone in the wave can take it down. Participation is checked by the caller
  // (server.js), which has the decrypted participation cache.

  setPingPinned(pingId, userId, pinned) {
    const existing = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(pingId);
    if (!existing) return { success: false, error: 'Ping not found' };
    if (existing.deleted) return { success: false, error: 'Cannot pin a deleted ping' };

    // Already in the requested state — return success rather than an error so a
    // double-click, or two people pinning at once, is not a failure.
    const alreadyPinned = !!existing.pinned_at;
    if (alreadyPinned === !!pinned) {
      return {
        success: true, pingId, waveId: existing.wave_id, pinned: alreadyPinned,
        pinnedAt: existing.pinned_at, pinnedBy: existing.pinned_by, unchanged: true,
      };
    }

    if (pinned) {
      const cap = this.db.prepare(
        'SELECT COUNT(*) AS n FROM pings WHERE wave_id = ? AND pinned_at IS NOT NULL AND deleted = 0'
      ).get(existing.wave_id);
      // A shared shelf anyone can add to needs a ceiling, or one participant can
      // bury the wave under a banner nobody else can reasonably scan.
      if (cap.n >= 50) {
        return { success: false, error: 'This wave already has 50 pinned pings — unpin one first' };
      }
      const now = new Date().toISOString();
      this.db.prepare('UPDATE pings SET pinned_at = ?, pinned_by = ? WHERE id = ?').run(now, userId, pingId);
      return { success: true, pingId, waveId: existing.wave_id, pinned: true, pinnedAt: now, pinnedBy: userId };
    }

    this.db.prepare('UPDATE pings SET pinned_at = NULL, pinned_by = NULL WHERE id = ?').run(pingId);
    return { success: true, pingId, waveId: existing.wave_id, pinned: false, pinnedAt: null, pinnedBy: null };
  }

  getPinnedPings(waveId, limit = 50) {
    const rows = this.db.prepare(`
      SELECT p.id, p.wave_id, p.author_id, p.content, p.created_at,
             p.encrypted, p.nonce, p.key_version, p.format, p.media_type, p.event_id,
             p.pinned_at, p.pinned_by,
             u.display_name AS author_name, u.handle AS author_handle,
             b.name AS bot_name,
             pu.display_name AS pinner_name, pu.handle AS pinner_handle
      FROM pings p
      JOIN users u ON p.author_id = u.id
      LEFT JOIN bots b ON p.bot_id = b.id
      LEFT JOIN users pu ON p.pinned_by = pu.id
      WHERE p.wave_id = ? AND p.pinned_at IS NOT NULL AND p.deleted = 0
        AND (p.expires_at IS NULL OR p.expires_at > ?)
      ORDER BY p.pinned_at DESC
      LIMIT ?
    `).all(waveId, new Date().toISOString(), limit);

    return rows.map(r => ({
      id: r.id,
      waveId: r.wave_id,
      authorId: r.author_id,
      // Ciphertext in an encrypted wave — the client decrypts it, the server
      // cannot and must not try.
      content: r.content,
      encrypted: r.encrypted === 1,
      nonce: r.nonce,
      keyVersion: r.key_version,
      format: r.format || 1,
      mediaType: r.media_type,
      eventId: r.event_id || null,
      createdAt: r.created_at,
      authorName: r.bot_name ? `[Bot] ${r.bot_name}` : r.author_name,
      authorHandle: r.author_handle,
      pinnedAt: r.pinned_at,
      pinnedBy: r.pinned_by,
      // Null when the pinner has since deleted their account (pinned_by is
      // ON DELETE SET NULL) — the pin itself survives.
      pinnedByName: r.pinner_name || null,
      pinnedByHandle: r.pinner_handle || null,
    }));
  }

  markPingAsRead(pingId, userId) {
    const existing = this.db.prepare('SELECT * FROM pings WHERE id = ?').get(pingId);
    if (!existing) return false;
    if (existing.deleted) return true;

    try {
      this.db.prepare('INSERT INTO ping_read_by (ping_id, user_id, read_at) VALUES (?, ?, ?)').run(pingId, userId, new Date().toISOString());
      return true;
    } catch {
      // Already read
      return true;
    }
  }

  // Backward compatibility aliases
  markMessageAsRead(id, userId) { return this.markPingAsRead(id, userId); }
  markDropletAsRead(id, userId) { return this.markPingAsRead(id, userId); }

  searchPings(query, filters = {}) {
    const { waveId, authorId, fromDate, toDate } = filters;
    const searchTerm = query.trim();
    if (!searchTerm) return [];

    // Escape FTS5 special characters and prepare search terms
    // FTS5 uses AND by default for multiple terms
    const ftsQuery = searchTerm
      .replace(/["\-*()]/g, ' ')  // Remove FTS special chars
      .split(/\s+/)
      .filter(term => term.length > 0)
      .map(term => `"${term}"*`)  // Prefix match for each term
      .join(' ');

    if (!ftsQuery) return [];

    // Use FTS5 for full-text search with snippet highlighting
    // snippet() returns text with highlighted matches using <mark> tags
    let sql = `
      SELECT
        d.id,
        d.content,
        snippet(pings_fts, 1, '<mark>', '</mark>', '...', 64) as snippet,
        d.wave_id,
        d.author_id,
        d.created_at,
        d.parent_id,
        w.title as wave_name,
        u.display_name as author_name,
        u.handle as author_handle,
        bm25(pings_fts) as rank
      FROM pings_fts
      JOIN pings d ON pings_fts.id = d.id
      JOIN waves w ON d.wave_id = w.id
      JOIN users u ON d.author_id = u.id
      WHERE pings_fts MATCH ? AND d.deleted = 0
        AND (d.expires_at IS NULL OR d.expires_at > ?)
    `;
    const params = [ftsQuery, new Date().toISOString()];

    if (waveId) {
      sql += ' AND d.wave_id = ?';
      params.push(waveId);
    }
    if (authorId) {
      sql += ' AND d.author_id = ?';
      params.push(authorId);
    }
    if (fromDate) {
      sql += ' AND d.created_at >= ?';
      params.push(fromDate);
    }
    if (toDate) {
      sql += ' AND d.created_at <= ?';
      params.push(toDate);
    }

    // Order by relevance (bm25), then by date
    sql += ' ORDER BY rank, d.created_at DESC LIMIT 100';

    try {
      const rows = this.db.prepare(sql).all(...params);

      return rows.map(r => ({
        id: r.id,
        content: r.content,
        snippet: r.snippet,  // Highlighted snippet with <mark> tags
        waveId: r.wave_id,
        waveName: r.wave_name,
        authorId: r.author_id,
        authorName: r.author_name,
        authorHandle: r.author_handle,
        createdAt: r.created_at,
        parentId: r.parent_id,
      }));
    } catch (err) {
      // Fallback to LIKE search if FTS fails (e.g., invalid query)
      console.warn('FTS search failed, falling back to LIKE:', err.message);
      return this.searchPingsLike(query, filters);
    }
  }

  // Backward compatibility aliases
  searchMessages(query, filters = {}) { return this.searchPings(query, filters); }
  searchDroplets(query, filters = {}) { return this.searchPings(query, filters); }

  // Fallback LIKE-based search for when FTS fails
  searchPingsLike(query, filters = {}) {
    const { waveId, authorId, fromDate, toDate } = filters;
    const searchTerm = query.toLowerCase().trim();
    if (!searchTerm) return [];

    let sql = `
      SELECT d.id, d.content, d.wave_id, d.author_id, d.created_at, d.parent_id,
        w.title as wave_name, u.display_name as author_name, u.handle as author_handle
      FROM pings d
      JOIN waves w ON d.wave_id = w.id
      JOIN users u ON d.author_id = u.id
      WHERE d.content LIKE ? AND d.deleted = 0
        AND (d.expires_at IS NULL OR d.expires_at > ?)
    `;
    const params = [`%${searchTerm}%`, new Date().toISOString()];

    if (waveId) {
      sql += ' AND d.wave_id = ?';
      params.push(waveId);
    }
    if (authorId) {
      sql += ' AND d.author_id = ?';
      params.push(authorId);
    }
    if (fromDate) {
      sql += ' AND d.created_at >= ?';
      params.push(fromDate);
    }
    if (toDate) {
      sql += ' AND d.created_at <= ?';
      params.push(toDate);
    }

    sql += ' ORDER BY d.created_at DESC LIMIT 100';

    const rows = this.db.prepare(sql).all(...params);

    return rows.map(r => ({
      id: r.id,
      content: r.content,
      snippet: null,  // No highlighting for LIKE search
      waveId: r.wave_id,
      waveName: r.wave_name,
      authorId: r.author_id,
      authorName: r.author_name,
      authorHandle: r.author_handle,
      createdAt: r.created_at,
      parentId: r.parent_id,
    }));
  }

  // Backward compatibility aliases
  searchMessagesLike(query, filters = {}) { return this.searchPingsLike(query, filters); }
  searchDropletsLike(query, filters = {}) { return this.searchPingsLike(query, filters); }

  // ============ Push Subscription Methods ============

  getPushSubscriptions(userId) {
    const rows = this.db.prepare(`
      SELECT * FROM push_subscriptions WHERE user_id = ?
    `).all(userId);

    return rows.map(r => ({
      id: r.id,
      userId: r.user_id,
      endpoint: r.endpoint,
      keys: JSON.parse(r.keys),
      createdAt: r.created_at
    }));
  }

  addPushSubscription(userId, subscription) {
    const id = uuidv4();
    const now = new Date().toISOString();

    // Use ON CONFLICT to properly handle duplicate user_id + endpoint combinations
    this.db.prepare(`
      INSERT INTO push_subscriptions (id, user_id, endpoint, keys, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, endpoint) DO UPDATE SET
        keys = excluded.keys,
        created_at = excluded.created_at
    `).run(id, userId, subscription.endpoint, JSON.stringify(subscription.keys), now);

    return true;
  }

  removePushSubscription(userId, endpoint) {
    const result = this.db.prepare(`
      DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?
    `).run(userId, endpoint);

    return result.changes > 0;
  }

  removeAllPushSubscriptions(userId) {
    const result = this.db.prepare(`
      DELETE FROM push_subscriptions WHERE user_id = ?
    `).run(userId);

    return result.changes > 0;
  }

  removeExpiredPushSubscription(endpoint) {
    // Called when a push notification fails (subscription expired/invalid)
    this.db.prepare(`
      DELETE FROM push_subscriptions WHERE endpoint = ?
    `).run(endpoint);
  }

  // ============ Notification Methods ============

  createNotification({ userId, type, waveId, pingId, actorId, title, body, preview, groupKey }) {
    const id = uuidv4();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO notifications (id, user_id, type, wave_id, ping_id, actor_id, title, body, preview, read, dismissed, push_sent, created_at, group_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
    `).run(id, userId, type, waveId || null, pingId || null, actorId || null, title, body || null, preview || null, now, groupKey || null);

    return {
      id,
      userId,
      type,
      waveId,
      pingId,
      actorId,
      title,
      body,
      preview,
      read: false,
      dismissed: false,
      pushSent: false,
      createdAt: now,
      groupKey
    };
  }

  getNotifications(userId, { unread = false, type = null, limit = 50, offset = 0 } = {}) {
    let query = `
      SELECT n.*,
             u.handle as actor_handle,
             u.display_name as actor_display_name,
             u.avatar as actor_avatar,
             u.avatar_url as actor_avatar_url,
             w.title as wave_title
      FROM notifications n
      LEFT JOIN users u ON n.actor_id = u.id
      LEFT JOIN waves w ON n.wave_id = w.id
      WHERE n.user_id = ? AND n.dismissed = 0
    `;
    const params = [userId];

    if (unread) {
      query += ' AND n.read = 0';
    }
    if (type) {
      query += ' AND n.type = ?';
      params.push(type);
    }

    query += ' ORDER BY n.created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const rows = this.db.prepare(query).all(...params);

    return rows.map(r => ({
      id: r.id,
      userId: r.user_id,
      type: r.type,
      waveId: r.wave_id,
      pingId: r.ping_id,
      actorId: r.actor_id,
      title: r.title,
      body: r.body,
      preview: r.preview,
      read: !!r.read,
      dismissed: !!r.dismissed,
      pushSent: !!r.push_sent,
      createdAt: r.created_at,
      readAt: r.read_at,
      groupKey: r.group_key,
      // Actor info
      actorHandle: r.actor_handle,
      actorDisplayName: r.actor_display_name,
      actorAvatar: r.actor_avatar,
      actorAvatarUrl: r.actor_avatar_url,
      waveTitle: r.wave_title
    }));
  }

  getNotificationCounts(userId) {
    const rows = this.db.prepare(`
      SELECT type, COUNT(*) as count
      FROM notifications
      WHERE user_id = ? AND read = 0 AND dismissed = 0
      GROUP BY type
    `).all(userId);

    const byType = {};
    let total = 0;
    for (const r of rows) {
      byType[r.type] = r.count;
      total += r.count;
    }

    return { total, byType };
  }

  // Get unread notification counts grouped by wave with priority types
  getUnreadCountsByWave(userId) {
    const rows = this.db.prepare(`
      SELECT wave_id, type, COUNT(*) as count
      FROM notifications
      WHERE user_id = ? AND read = 0 AND dismissed = 0 AND wave_id IS NOT NULL
      GROUP BY wave_id, type
    `).all(userId);

    const byWave = {};
    // Priority: direct_mention > reply > burst > wave_activity
    const typePriority = { direct_mention: 4, reply: 3, burst: 2, wave_activity: 1 };

    for (const r of rows) {
      if (!byWave[r.wave_id]) {
        byWave[r.wave_id] = { count: 0, highestType: null, highestPriority: 0 };
      }
      byWave[r.wave_id].count += r.count;
      const priority = typePriority[r.type] || 0;
      if (priority > byWave[r.wave_id].highestPriority) {
        byWave[r.wave_id].highestPriority = priority;
        byWave[r.wave_id].highestType = r.type;
      }
    }

    return byWave;
  }

  markNotificationRead(notificationId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE notifications SET read = 1, read_at = ? WHERE id = ?
    `).run(now, notificationId);
    return result.changes > 0;
  }

  // Mark all notifications for a specific ping as read for a user
  markNotificationsReadByPing(pingId, userId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE notifications SET read = 1, read_at = ?
      WHERE ping_id = ? AND user_id = ? AND read = 0
    `).run(now, pingId, userId);
    return result.changes;
  }

  // Mark all notifications for a specific wave as read for a user
  markNotificationsReadByWave(waveId, userId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE notifications SET read = 1, read_at = ?
      WHERE wave_id = ? AND user_id = ? AND read = 0
    `).run(now, waveId, userId);
    return result.changes;
  }

  markAllNotificationsRead(userId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE notifications SET read = 1, read_at = ? WHERE user_id = ? AND read = 0
    `).run(now, userId);
    return result.changes;
  }

  dismissNotification(notificationId) {
    const result = this.db.prepare(`
      UPDATE notifications SET dismissed = 1 WHERE id = ?
    `).run(notificationId);
    return result.changes > 0;
  }

  dismissAllNotifications(userId) {
    const result = this.db.prepare(`
      UPDATE notifications SET dismissed = 1 WHERE user_id = ? AND dismissed = 0
    `).run(userId);
    return result.changes;
  }

  markNotificationPushSent(notificationId) {
    this.db.prepare(`
      UPDATE notifications SET push_sent = 1 WHERE id = ?
    `).run(notificationId);
  }

  getPendingNotifications(userId) {
    // Clean up: mark notifications as read if user already read the underlying message
    const stale = this.db.prepare(`
      SELECT n.id FROM notifications n
      INNER JOIN ping_read_by prb ON prb.ping_id = n.ping_id AND prb.user_id = n.user_id
      WHERE n.user_id = ? AND n.push_sent = 0 AND n.read = 0 AND n.dismissed = 0
        AND n.ping_id IS NOT NULL
    `).all(userId);
    if (stale.length > 0) {
      const now = new Date().toISOString();
      const stmt = this.db.prepare('UPDATE notifications SET push_sent = 1, read = 1, read_at = ? WHERE id = ?');
      const tx = this.db.transaction(() => { for (const r of stale) stmt.run(now, r.id); });
      tx();
    }

    // Fetch genuinely pending notifications
    const rows = this.db.prepare(`
      SELECT n.*, u.handle as actor_handle, u.display_name as actor_display_name,
             u.avatar_url as actor_avatar_url, w.title as wave_title
      FROM notifications n
      LEFT JOIN users u ON n.actor_id = u.id
      LEFT JOIN waves w ON n.wave_id = w.id
      WHERE n.user_id = ? AND n.push_sent = 0 AND n.read = 0 AND n.dismissed = 0
      ORDER BY n.created_at ASC LIMIT 50
    `).all(userId);

    return rows.map(r => ({
      id: r.id, type: r.type, waveId: r.wave_id, pingId: r.ping_id,
      actorId: r.actor_id, title: r.title, body: r.body, preview: r.preview,
      createdAt: r.created_at, groupKey: r.group_key,
      actorHandle: r.actor_handle, actorDisplayName: r.actor_display_name,
      actorAvatarUrl: r.actor_avatar_url, waveTitle: r.wave_title,
    }));
  }

  markNotificationsPushSent(notificationIds) {
    if (!notificationIds?.length) return 0;
    const stmt = this.db.prepare('UPDATE notifications SET push_sent = 1 WHERE id = ?');
    const tx = this.db.transaction((ids) => {
      let c = 0; for (const id of ids) c += stmt.run(id).changes; return c;
    });
    return tx(notificationIds);
  }

  deleteOldNotifications(daysOld = 30) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - daysOld);
    const cutoffStr = cutoff.toISOString();

    const result = this.db.prepare(`
      DELETE FROM notifications WHERE created_at < ? AND (read = 1 OR dismissed = 1)
    `).run(cutoffStr);
    return result.changes;
  }

  // Wave notification settings
  getWaveNotificationSettings(userId, waveId) {
    const row = this.db.prepare(`
      SELECT * FROM wave_notification_settings WHERE user_id = ? AND wave_id = ?
    `).get(userId, waveId);

    if (!row) {
      return { enabled: true, level: 'all', sound: true, push: true };
    }

    return {
      enabled: !!row.enabled,
      level: row.level,
      sound: !!row.sound,
      push: !!row.push
    };
  }

  setWaveNotificationSettings(userId, waveId, settings) {
    this.db.prepare(`
      INSERT OR REPLACE INTO wave_notification_settings (user_id, wave_id, enabled, level, sound, push)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      waveId,
      settings.enabled !== false ? 1 : 0,
      settings.level || 'all',
      settings.sound !== false ? 1 : 0,
      settings.push !== false ? 1 : 0
    );
  }

  // Check if user should receive notification for a wave
  shouldNotifyForWave(userId, waveId, notificationType) {
    const settings = this.getWaveNotificationSettings(userId, waveId);

    if (!settings.enabled) return false;

    switch (settings.level) {
      case 'none':
        return false;
      case 'mentions':
        return notificationType === 'direct_mention';
      case 'all':
      default:
        return true;
    }
  }

  // ============ Federation - Server Identity Methods ============

  getServerIdentity() {
    const row = this.db.prepare('SELECT * FROM server_identity WHERE id = 1').get();
    if (!row) return null;
    return {
      nodeName: row.node_name,
      publicKey: row.public_key,
      privateKey: row.private_key,
      // v2.147.0: the next key while a replacement is being handed over.
      nextPublicKey: row.next_public_key || null,
      nextPrivateKey: row.next_private_key || null,
      rotationStartedAt: row.rotation_started_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  setServerIdentity({ nodeName, publicKey, privateKey }) {
    const now = new Date().toISOString();
    const existing = this.getServerIdentity();

    if (existing) {
      this.db.prepare(`
        UPDATE server_identity
        SET node_name = ?, public_key = ?, private_key = ?, updated_at = ?
        WHERE id = 1
      `).run(nodeName, publicKey, privateKey, now);
    } else {
      this.db.prepare(`
        INSERT INTO server_identity (id, node_name, public_key, private_key, created_at, updated_at)
        VALUES (1, ?, ?, ?, ?, ?)
      `).run(nodeName, publicKey, privateKey, now, now);
    }

    return this.getServerIdentity();
  }

  // ============ Federation - Key Handover (v2.147.0) ============
  //
  // Our side: the next key is kept beside the current one, and each active ally
  // has a row saying whether it confirmed receiving it. The current private key
  // is replaced only when every active ally has.

  startKeyRotation({ publicKey, privateKey }) {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`UPDATE server_identity SET next_public_key = ?, next_private_key = ?, rotation_started_at = ?, updated_at = ? WHERE id = 1`)
        .run(publicKey, privateKey, now, now);
      // Rows left from a cancelled change are withdrawals still owed; keep them.
      this.db.prepare(`DELETE FROM federation_key_handovers WHERE action = 'announce'`).run();
    })();
    return this.getServerIdentity();
  }

  /** Every active ally confirmed: the next key becomes the key. */
  completeKeyRotation() {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`UPDATE server_identity SET public_key = next_public_key, private_key = next_private_key,
                         next_public_key = NULL, next_private_key = NULL, rotation_started_at = NULL, updated_at = ?
                       WHERE id = 1 AND next_private_key IS NOT NULL`).run(now);
      this.db.prepare(`DELETE FROM federation_key_handovers WHERE action = 'announce'`).run();
    })();
    return this.getServerIdentity();
  }

  /** Cancelled: the next private key is gone at once; allies are told to drop it. */
  cancelKeyRotation(keyId) {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`UPDATE server_identity SET next_public_key = NULL, next_private_key = NULL, rotation_started_at = NULL, updated_at = ? WHERE id = 1`).run(now);
      this.db.prepare(`UPDATE federation_key_handovers SET action = 'withdraw', key_id = ?, attempts = 0, last_attempt_at = NULL,
                         last_error = NULL, confirmed_at = NULL, created_at = ? WHERE action = 'announce'`).run(keyId, now);
    })();
  }

  /** The key was exposed: replaced at once, nothing announced (v2.147.0). */
  replaceServerKeyNow({ publicKey, privateKey }) {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db.prepare(`UPDATE server_identity SET public_key = ?, private_key = ?, next_public_key = NULL, next_private_key = NULL,
                         rotation_started_at = NULL, updated_at = ? WHERE id = 1`).run(publicKey, privateKey, now);
      this.db.prepare('DELETE FROM federation_key_handovers').run();
    })();
    return this.getServerIdentity();
  }

  listKeyHandovers() {
    return this.db.prepare(`
      SELECT h.*, n.node_name, n.status AS node_status FROM federation_key_handovers h
      LEFT JOIN federation_nodes n ON n.id = h.node_id ORDER BY n.node_name
    `).all().map(r => ({
      nodeId: r.node_id, nodeName: r.node_name || null, nodeStatus: r.node_status || null,
      keyId: r.key_id, action: r.action, createdAt: r.created_at, lastAttemptAt: r.last_attempt_at,
      attempts: r.attempts, lastError: r.last_error, confirmedAt: r.confirmed_at,
    }));
  }

  getKeyHandover(nodeId) {
    const r = this.db.prepare('SELECT * FROM federation_key_handovers WHERE node_id = ?').get(nodeId);
    return r ? { nodeId: r.node_id, keyId: r.key_id, action: r.action, attempts: r.attempts, confirmedAt: r.confirmed_at,
                 lastAttemptAt: r.last_attempt_at, lastError: r.last_error } : null;
  }

  ensureKeyHandover(nodeId, keyId) {
    this.db.prepare(`INSERT INTO federation_key_handovers (node_id, key_id, action, created_at)
                     VALUES (?, ?, 'announce', ?) ON CONFLICT(node_id) DO NOTHING`).run(nodeId, keyId, new Date().toISOString());
    return this.getKeyHandover(nodeId);
  }

  recordKeyHandoverAttempt(nodeId, error = null) {
    this.db.prepare(`UPDATE federation_key_handovers SET attempts = attempts + 1, last_attempt_at = ?, last_error = ? WHERE node_id = ?`)
      .run(new Date().toISOString(), error ? String(error).slice(0, 300) : null, nodeId);
  }

  confirmKeyHandover(nodeId, keyId) {
    const now = new Date().toISOString();
    return this.db.prepare(`UPDATE federation_key_handovers SET confirmed_at = COALESCE(confirmed_at, ?), last_attempt_at = ?, last_error = NULL
                            WHERE node_id = ? AND key_id = ? AND action = 'announce'`).run(now, now, nodeId, keyId).changes > 0;
  }

  deleteKeyHandover(nodeId) {
    this.db.prepare('DELETE FROM federation_key_handovers WHERE node_id = ?').run(nodeId);
  }

  // An ally's side of the same change.

  setNodeNextKey(nodeId, publicKey) {
    this.db.prepare(`UPDATE federation_nodes SET next_public_key = ?, next_key_received_at = ?, updated_at = ? WHERE id = ?`)
      .run(publicKey, new Date().toISOString(), new Date().toISOString(), nodeId);
  }

  /** The ally signed with its next key: that is its key now. The old one is kept for in-flight requests until `until`. */
  promoteNodeKey(nodeId, expectedNextKey, until) {
    return this.db.prepare(`UPDATE federation_nodes SET previous_public_key = public_key, previous_key_until = ?,
                              public_key = next_public_key, next_public_key = NULL, next_key_received_at = NULL, updated_at = ?
                            WHERE id = ? AND next_public_key = ?`).run(until, new Date().toISOString(), nodeId, expectedNextKey).changes > 0;
  }

  clearNodeNextKey(nodeId) {
    this.db.prepare(`UPDATE federation_nodes SET next_public_key = NULL, next_key_received_at = NULL, updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), nodeId);
  }

  /** A change the ally cancelled after we had switched: back to the key it kept. */
  revertNodeKey(nodeId, expectedCurrentKey) {
    return this.db.prepare(`UPDATE federation_nodes SET public_key = previous_public_key, previous_public_key = NULL, previous_key_until = NULL,
                              next_public_key = NULL, next_key_received_at = NULL, updated_at = ?
                            WHERE id = ? AND public_key = ? AND previous_public_key IS NOT NULL`)
      .run(new Date().toISOString(), nodeId, expectedCurrentKey).changes > 0;
  }

  hasServerIdentity() {
    const row = this.db.prepare('SELECT COUNT(*) as count FROM server_identity').get();
    return row.count > 0;
  }

  // ============ Federation - Trusted Nodes Methods ============

  getFederationNodes({ status = null } = {}) {
    let query = 'SELECT * FROM federation_nodes';
    const params = [];

    if (status) {
      query += ' WHERE status = ?';
      params.push(status);
    }

    query += ' ORDER BY created_at DESC';

    const rows = this.db.prepare(query).all(...params);
    return rows.map(r => this.rowToFederationNode(r));
  }

  rowToFederationNode(row) {
    return {
      id: row.id,
      nodeName: row.node_name,
      baseUrl: row.base_url,
      publicKey: row.public_key,
      // v2.147.0: an ally's announced key, and its old one for requests in flight.
      nextPublicKey: row.next_public_key || null,
      nextKeyReceivedAt: row.next_key_received_at || null,
      previousPublicKey: row.previous_public_key || null,
      previousKeyUntil: row.previous_key_until || null,
      status: row.status,
      addedBy: row.added_by,
      lastContactAt: row.last_contact_at,
      failureCount: row.failure_count,
      protocolVersion: row.protocol_version || 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  getFederationNode(nodeId) {
    const row = this.db.prepare('SELECT * FROM federation_nodes WHERE id = ?').get(nodeId);
    if (!row) return null;
    return this.rowToFederationNode(row);
  }

  /** Local rows of the people whose home is `nodeName` (CORTEX-SEC-004). */
  getCrossPortUserIdsByHomeNode(nodeName) {
    return this.db.prepare('SELECT id FROM users WHERE is_cross_port = 1 AND home_node = ?')
      .all(nodeName).map(r => r.id);
  }

  /**
   * End every login of everyone whose home is `nodeName` (batch 2B,
   * CORTEX-SEC-004): access sessions, refresh tokens, and the cached "their
   * home vouched for them" time, so nothing they held before survives and the
   * next sign-in asks their home afresh. Called inside the transaction that
   * changes the node's standing, never on its own.
   */
  revokeCrossPortLoginsForNode(nodeName, reason = 'cross-port-withdrawn') {
    if (!nodeName) return { sessions: 0, refreshTokens: 0 };
    const now = new Date().toISOString();
    const people = "SELECT id FROM users WHERE is_cross_port = 1 AND home_node = ?";
    const sessions = this.db.prepare(
      `UPDATE user_sessions SET revoked = 1, revoked_at = ? WHERE revoked = 0 AND user_id IN (${people})`
    ).run(now, nodeName).changes;
    const refreshTokens = this.db.prepare(
      `UPDATE refresh_tokens SET revoked_at = ?, revoked_reason = ? WHERE revoked_at IS NULL AND user_id IN (${people})`
    ).run(now, reason, nodeName).changes;
    this.db.prepare('UPDATE users SET cross_port_verified_at = NULL WHERE is_cross_port = 1 AND home_node = ?')
      .run(nodeName);
    return { sessions, refreshTokens };
  }

  getFederationNodeByName(nodeName) {
    const row = this.db.prepare('SELECT * FROM federation_nodes WHERE node_name = ?').get(nodeName);
    if (!row) return null;
    return this.rowToFederationNode(row);
  }

  addFederationNode({ nodeName, baseUrl, publicKey = null, status = 'pending', addedBy }) {
    const id = uuidv4();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, added_by, failure_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(id, nodeName, baseUrl, publicKey, status, addedBy, now, now);

    return this.getFederationNode(id);
  }

  /**
   * Batch 2B (CORTEX-SEC-004): a change of standing and the end of the logins
   * it affects are one transaction. When a node stops being active (suspended,
   * blocked, declined) or becomes active again, everyone whose home it is
   * loses every login they had. If any of that fails, the node keeps its old
   * status and the caller gets the error: there is no state in which the node
   * is suspended but its people's logins survive, so restoring it can never
   * bring them back. Restoration ends them too, which also covers logins left
   * from a withdrawal recorded before this rule (or outside these methods).
   */
  updateFederationNode(nodeId, updates) {
    return this.db.transaction(() => {
      const before = this.getFederationNode(nodeId);
      const after = this.updateFederationNodeRow(nodeId, updates);
      if (before && after && before.status !== after.status
          && (before.status === 'active' || after.status === 'active')) {
        this.revokeCrossPortLoginsForNode(before.nodeName,
          after.status === 'active' ? 'cross-port-node-restored' : 'cross-port-withdrawn');
      }
      // A blocked ally gets nothing that was waiting for it, even if it is
      // unblocked later. A suspended one keeps its messages waiting
      // (owner decision 2026-12-09: sent on restore if under 7 days old).
      if (before && after && after.status === 'blocked' && before.status !== 'blocked') {
        this.cancelFederationMessagesFor(before.nodeName, 'the ally was blocked');
      }
      return after;
    })();
  }

  updateFederationNodeRow(nodeId, updates) {
    const now = new Date().toISOString();
    const node = this.getFederationNode(nodeId);
    if (!node) return null;

    const allowedFields = ['nodeName', 'baseUrl', 'publicKey', 'status', 'lastContactAt', 'failureCount', 'protocolVersion'];
    const dbFields = {
      nodeName: 'node_name',
      baseUrl: 'base_url',
      publicKey: 'public_key',
      status: 'status',
      lastContactAt: 'last_contact_at',
      failureCount: 'failure_count',
      protocolVersion: 'protocol_version'
    };

    const setClauses = [];
    const params = [];

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key) && dbFields[key]) {
        setClauses.push(`${dbFields[key]} = ?`);
        params.push(value);
      }
    }

    if (setClauses.length === 0) return node;

    setClauses.push('updated_at = ?');
    params.push(now);
    params.push(nodeId);

    this.db.prepare(`
      UPDATE federation_nodes SET ${setClauses.join(', ')} WHERE id = ?
    `).run(...params);

    return this.getFederationNode(nodeId);
  }

  deleteFederationNode(nodeId) {
    // Unpairing and the end of its people's logins are one transaction
    // (batch 2B): if the logins can't be ended, the node stays.
    return this.db.transaction(() => {
      const node = this.getFederationNode(nodeId);
      if (node) this.revokeCrossPortLoginsForNode(node.nodeName, 'cross-port-withdrawn');
      // Nothing waiting for it is sent if it is ever paired again (CORTEX-FED-002).
      if (node) this.cancelFederationMessagesFor(node.nodeName, 'the ally was removed');
      // Foreign keys are not enforced on every connection; an unpaired ally must
      // stop holding a key replacement open either way.
      this.db.prepare('DELETE FROM federation_key_handovers WHERE node_id = ?').run(nodeId);
      const result = this.db.prepare('DELETE FROM federation_nodes WHERE id = ?').run(nodeId);
      return result.changes > 0;
    })();
  }

  recordFederationContact(nodeId, success = true) {
    const now = new Date().toISOString();

    if (success) {
      this.db.prepare(`
        UPDATE federation_nodes
        SET last_contact_at = ?, failure_count = 0, updated_at = ?
        WHERE id = ?
      `).run(now, now, nodeId);
    } else {
      this.db.prepare(`
        UPDATE federation_nodes
        SET failure_count = failure_count + 1, updated_at = ?
        WHERE id = ?
      `).run(now, nodeId);
    }
  }

  // ============ Federation - Request Methods ============

  createFederationRequest(fromNodeName, fromBaseUrl, fromPublicKey, toNodeName, message = null) {
    const id = `fedreq-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO federation_requests (id, from_node_name, from_base_url, from_public_key, to_node_name, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, fromNodeName, fromBaseUrl, fromPublicKey, toNodeName, message, now);

    return this.getFederationRequest(id);
  }

  getFederationRequest(requestId) {
    const row = this.db.prepare('SELECT * FROM federation_requests WHERE id = ?').get(requestId);
    if (!row) return null;
    return {
      id: row.id,
      fromNodeName: row.from_node_name,
      fromBaseUrl: row.from_base_url,
      fromPublicKey: row.from_public_key,
      toNodeName: row.to_node_name,
      message: row.message,
      status: row.status,
      createdAt: row.created_at,
      respondedAt: row.responded_at
    };
  }

  getPendingFederationRequests() {
    const rows = this.db.prepare(`
      SELECT * FROM federation_requests WHERE status = 'pending' ORDER BY created_at DESC
    `).all();

    return rows.map(row => ({
      id: row.id,
      fromNodeName: row.from_node_name,
      fromBaseUrl: row.from_base_url,
      fromPublicKey: row.from_public_key,
      toNodeName: row.to_node_name,
      message: row.message,
      status: row.status,
      createdAt: row.created_at,
      respondedAt: row.responded_at
    }));
  }

  /** Every open request in a server's name: there can be more than one (v2.185.3). */
  getPendingRequestsFromNode(fromNodeName) {
    return this.getPendingFederationRequests().filter(r => r.fromNodeName === fromNodeName);
  }

  /**
   * Accept a pairing request: the server it names becomes active, at the address
   * the caller checked (`baseUrl`). For one we hold a key for, only with that
   * key: a request never replaces it (v2.185.3 [SECURITY]).
   * @returns the request, or null if it isn't open or its key isn't the one held
   */
  acceptFederationRequest(requestId, { baseUrl, protocolVersion = 1 } = {}) {
    return this.db.transaction(() => {
      const request = this.getFederationRequest(requestId);
      if (!request || request.status !== 'pending' || !baseUrl) return null;
      const existingNode = this.getFederationNodeByName(request.fromNodeName);
      if (existingNode?.publicKey && existingNode.publicKey !== request.fromPublicKey) return null;

      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE federation_requests SET status = 'accepted', responded_at = ? WHERE id = ?
      `).run(now, requestId);

      let nodeId = existingNode?.id;
      if (!existingNode) {
        nodeId = `node-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        this.db.prepare(`
          INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'active', ?, ?)
        `).run(nodeId, request.fromNodeName, baseUrl, request.fromPublicKey, now, now);
      }
      this.updateFederationNode(nodeId, { publicKey: request.fromPublicKey, status: 'active', baseUrl, protocolVersion });
      return this.getFederationRequest(requestId);
    })();
  }

  declineFederationRequest(requestId) {
    const request = this.getFederationRequest(requestId);
    if (!request) return null;
    if (request.status !== 'pending') return null;

    const now = new Date().toISOString();

    this.db.prepare(`
      UPDATE federation_requests SET status = 'declined', responded_at = ? WHERE id = ?
    `).run(now, requestId);

    return this.getFederationRequest(requestId);
  }

  // ============ Federation - Remote Users Methods ============

  /**
   * Someone on another server. Ids are each server's own, so two servers may
   * use the same one: say whose it is wherever that is known. Without it, the
   * one known here longest is meant, so that a server can't put its own person
   * in the place of someone already known by using their id.
   */
  getRemoteUser(id, nodeName = null) {
    const row = nodeName
      ? this.db.prepare('SELECT * FROM remote_users WHERE id = ? AND node_name = ?').get(id, nodeName)
      : this.db.prepare('SELECT * FROM remote_users WHERE id = ? ORDER BY cached_at, rowid LIMIT 1').get(id);
    if (!row) return null;
    return {
      id: row.id,
      nodeName: row.node_name,
      handle: row.handle,
      displayName: row.display_name,
      avatar: row.avatar,
      avatarUrl: row.avatar_url,
      bio: row.bio,
      cachedAt: row.cached_at,
      updatedAt: row.updated_at,
      isRemote: true
    };
  }

  getRemoteUserByHandle(nodeName, handle) {
    const row = this.db.prepare('SELECT * FROM remote_users WHERE node_name = ? AND handle = ?').get(nodeName, handle);
    if (!row) return null;
    return {
      id: row.id,
      nodeName: row.node_name,
      handle: row.handle,
      displayName: row.display_name,
      avatar: row.avatar,
      avatarUrl: row.avatar_url,
      bio: row.bio,
      cachedAt: row.cached_at,
      updatedAt: row.updated_at,
      isRemote: true
    };
  }

  /**
   * Keep what is known of someone on another server.
   *
   * `toldBy` is the server that said it. v2.185.13 [SECURITY] (NEON-029): a
   * server speaks for its own people, and for them alone. A wave's server also
   * hands on what others wrote, with who they are, so anyone relaying a message
   * could rewrite what was held of a third server's people. Told by another
   * server, someone not known yet is recorded, and only that same server may
   * bring how they are shown up to date, until their own server speaks. Rows
   * from before then don't say who told us, so only their own server may.
   *
   * Nobody is told by another server about this server's own people. Answers
   * null for that, and for someone without an id, a handle or a server.
   */
  cacheRemoteUser({ id, nodeName, handle, displayName, avatar, avatarUrl, bio, toldBy = null }) {
    if (![id, nodeName, handle].every(v => typeof v === 'string' && v)) return null;
    const ourName = this.getServerIdentity()?.nodeName;
    if (ourName && nodeName.trim().toLowerCase() === ourName.toLowerCase()) return null;
    const now = new Date().toISOString();
    const shown = [displayName || null, avatar || null, avatarUrl || null, bio || null];

    if (toldBy !== nodeName) {
      const added = this.db.prepare(`
        INSERT INTO remote_users (id, node_name, handle, display_name, avatar, avatar_url, bio, cached_at, updated_at, told_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING
      `).run(id, nodeName, handle, ...shown, now, now, toldBy);
      if (added.changes === 0) {
        this.db.prepare(`
          UPDATE remote_users SET display_name = ?, avatar = ?, avatar_url = ?, bio = COALESCE(?, bio), updated_at = ?
          WHERE id = ? AND node_name = ? AND handle = ? AND told_by = ?
        `).run(...shown, now, id, nodeName, handle, toldBy);
      }
      return this.getRemoteUser(id, nodeName);
    }

    // Their own server, about its own people only: another server's are kept
    // under that server's name, whatever ids they have (review round 1, F-01).
    this.db.transaction(() => {
      // The handle may be held for someone who had it before.
      this.db.prepare('DELETE FROM remote_users WHERE node_name = ? AND handle = ? AND id != ?').run(nodeName, handle, id);
      this.db.prepare(`
        INSERT INTO remote_users (id, node_name, handle, display_name, avatar, avatar_url, bio, cached_at, updated_at, told_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (node_name, id) DO UPDATE SET
          handle = excluded.handle,
          display_name = excluded.display_name,
          avatar = excluded.avatar,
          avatar_url = excluded.avatar_url,
          bio = excluded.bio,
          updated_at = excluded.updated_at,
          told_by = excluded.told_by
      `).run(id, nodeName, handle, ...shown, now, now, toldBy);
    })();

    return this.getRemoteUser(id, nodeName);
  }

  // ============ Federation - Wave Federation Methods ============

  getWaveFederationNodes(waveId) {
    const rows = this.db.prepare(`
      SELECT wf.*, fn.base_url, fn.public_key, fn.status as node_status
      FROM wave_federation wf
      JOIN federation_nodes fn ON wf.node_name = fn.node_name
      WHERE wf.wave_id = ?
    `).all(waveId);

    return rows.map(r => ({
      waveId: r.wave_id,
      nodeName: r.node_name,
      status: r.status,
      addedAt: r.added_at,
      baseUrl: r.base_url,
      publicKey: r.public_key,
      nodeStatus: r.node_status
    }));
  }

  addWaveFederationNode(waveId, nodeName) {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT OR IGNORE INTO wave_federation (wave_id, node_name, status, added_at)
      VALUES (?, ?, 'active', ?)
    `).run(waveId, nodeName, now);

    return true;
  }

  removeWaveFederationNode(waveId, nodeName) {
    const result = this.db.prepare(`
      DELETE FROM wave_federation WHERE wave_id = ? AND node_name = ?
    `).run(waveId, nodeName);
    return result.changes > 0;
  }

  // Update wave to be a federated origin wave
  setWaveAsOrigin(waveId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE waves SET federation_state = 'origin', updated_at = ? WHERE id = ?
    `).run(now, waveId);
    return this.getWave(waveId);
  }

  // Create a participant wave (copy of origin wave from another server)
  // v2.83.1 — announcement settings travel with the wave. Without them a
  // participant copy was created at the permissive defaults, so a wave that is
  // announcements-only on its origin arrived elsewhere accepting replies and
  // reactions from anyone.
  createParticipantWave({ id, title, privacy, createdBy, originNode, originWaveId,
                          postPolicy, allowReplies, allowReactions, federationAudience = 'people' }) {
    const now = new Date().toISOString();

    // v2.136.1: kept to its people unless the origin broadcast it.
    this.db.prepare(`
      INSERT INTO waves (id, title, privacy, created_by, created_at, updated_at, federation_state, origin_node, origin_wave_id,
                         post_policy, allow_replies, allow_reactions, federation_audience)
      VALUES (?, ?, ?, ?, ?, ?, 'participant', ?, ?, ?, ?, ?, ?)
    `).run(id, title, privacy, createdBy, now, now, originNode, originWaveId,
           ['all', 'staff'].includes(postPolicy) ? postPolicy : 'all',
           allowReplies === false ? 0 : 1,
           allowReactions === false ? 0 : 1,
           federationAudience === 'everyone' ? 'everyone' : 'people');

    return this.getWave(id);
  }

  // Get federated waves where this server is origin
  getOriginWaves() {
    const rows = this.db.prepare(`
      SELECT * FROM waves WHERE federation_state = 'origin'
      ORDER BY updated_at DESC
    `).all();

    return rows.map(r => this.rowToWave(r));
  }

  // Get federated waves where this server is participant
  getParticipantWaves() {
    const rows = this.db.prepare(`
      SELECT * FROM waves WHERE federation_state = 'participant'
      ORDER BY updated_at DESC
    `).all();

    return rows.map(r => this.rowToWave(r));
  }

  // Get wave by origin identifiers (for incoming federated messages)
  getWaveByOrigin(originNode, originWaveId) {
    const row = this.db.prepare(`
      SELECT * FROM waves WHERE origin_node = ? AND origin_wave_id = ?
    `).get(originNode, originWaveId);

    return row ? this.rowToWave(row) : null;
  }

  // ============ Federation - Remote Pings Methods ============

  getRemotePing(id) {
    const row = this.db.prepare('SELECT * FROM remote_pings WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: row.id,
      waveId: row.wave_id,
      originWaveId: row.origin_wave_id,
      originNode: row.origin_node,
      authorId: row.author_id,
      authorNode: row.author_node,
      parentId: row.parent_id,
      content: row.content,
      createdAt: row.created_at,
      editedAt: row.edited_at,
      deleted: !!row.deleted,
      reactions: JSON.parse(row.reactions || '{}'),
      expiresAt: row.expires_at || null,
      cachedAt: row.cached_at,
      updatedAt: row.updated_at,
      // v2.152.0
      encrypted: row.encrypted === 1,
      nonce: row.nonce || null,
      keyVersion: row.key_version || null,
      format: row.format || 1,
      version: row.version ?? null,
      isRemote: true
    };
  }

  getRemotePingsForWave(waveId, userId = null) {
    // v2.185.15 [SECURITY] (v2.185.14 review F-04): hide pings by people this
    // user has blocked or muted on another server, scoped strictly to that
    // server by id or handle (never affecting people here or on a third server).
    const now = new Date().toISOString();
    const sql = userId ? `
      SELECT rd.*, ru.display_name as author_display_name, ru.avatar as author_avatar, ru.avatar_url as author_avatar_url
      FROM remote_pings rd
      LEFT JOIN remote_users ru ON rd.author_id = ru.id AND ru.node_name = rd.author_node
      WHERE rd.wave_id = ? AND rd.deleted = 0
        AND (rd.expires_at IS NULL OR rd.expires_at > ?)
        AND NOT EXISTS (
          SELECT 1 FROM remote_blocks rb
          WHERE rb.user_id = ? AND rb.node_name = rd.author_node
            AND (rb.remote_user_id = rd.author_id OR (ru.handle IS NOT NULL AND LOWER(rb.handle) = LOWER(ru.handle)))
        )
        AND NOT EXISTS (
          SELECT 1 FROM remote_mutes rm
          WHERE rm.user_id = ? AND rm.node_name = rd.author_node
            AND (rm.remote_user_id = rd.author_id OR (ru.handle IS NOT NULL AND LOWER(rm.handle) = LOWER(ru.handle)))
        )
      ORDER BY rd.created_at ASC
    ` : `
      SELECT rd.*, ru.display_name as author_display_name, ru.avatar as author_avatar, ru.avatar_url as author_avatar_url
      FROM remote_pings rd
      LEFT JOIN remote_users ru ON rd.author_id = ru.id AND ru.node_name = rd.author_node
      WHERE rd.wave_id = ? AND rd.deleted = 0
        AND (rd.expires_at IS NULL OR rd.expires_at > ?)
      ORDER BY rd.created_at ASC
    `;
    const rows = userId
      ? this.db.prepare(sql).all(waveId, now, userId, userId)
      : this.db.prepare(sql).all(waveId, now);

    return rows.map(r => ({
      id: r.id,
      waveId: r.wave_id,
      originWaveId: r.origin_wave_id,
      originNode: r.origin_node,
      authorId: r.author_id,
      authorNode: r.author_node,
      authorDisplayName: r.author_display_name,
      authorAvatar: r.author_avatar,
      authorAvatarUrl: r.author_avatar_url,
      parentId: r.parent_id,
      content: r.content,
      createdAt: r.created_at,
      editedAt: r.edited_at,
      deleted: !!r.deleted,
      version: Number.isInteger(r.version) ? r.version : null,
      reactions: JSON.parse(r.reactions || '{}'),
      cachedAt: r.cached_at,
      updatedAt: r.updated_at,
      expiresAt: r.expires_at || null,
      encrypted: r.encrypted === 1,
      nonce: r.nonce || null,
      keyVersion: r.key_version || null,
      format: r.format || 1,
      isRemote: true
    }));
  }

  // Paginated ping history for federation backfill (origin side). Newest-first;
  // pass `before` (a created_at ISO string) to page backwards. Author is
  // pre-formatted (bot-aware) to match the wave-broadcast payload shape.
  getWavePingsForFederation(waveId, { before = null, limit = 100, travellers = false, exceptNode = null } = {}) {
    const now = new Date().toISOString();
    const params = [waveId, now];
    let sql = `
      SELECT d.id, d.parent_id, d.author_id, d.content, d.created_at, d.edited_at, d.reactions, d.bot_id, d.expires_at,
             d.encrypted, d.nonce, d.key_version, d.format, d.version,
             u.display_name AS user_display_name, u.avatar AS user_avatar, u.avatar_url AS user_avatar_url, u.handle AS user_handle,
             b.name AS bot_name, NULL AS author_node
      FROM pings d
      JOIN users u ON d.author_id = u.id
      LEFT JOIN bots b ON d.bot_id = b.id
      WHERE d.wave_id = ? AND d.deleted = 0
        AND (d.expires_at IS NULL OR d.expires_at > ?)`;
    if (before) { sql += ' AND d.created_at < ?'; params.push(before); }
    // v2.155.0: the pings of the wave's people on other servers, which this
    // server holds as remote_pings. Never the asker's own people's: it has
    // those already.
    if (travellers) {
      sql += `
      UNION ALL
      SELECT r.id, r.parent_id, r.author_id, r.content, r.created_at, r.edited_at, r.reactions, NULL, r.expires_at,
             r.encrypted, r.nonce, r.key_version, r.format, r.version,
             ru.display_name, ru.avatar, ru.avatar_url, ru.handle,
             NULL, r.author_node
      FROM remote_pings r
      LEFT JOIN remote_users ru ON ru.id = r.author_id AND ru.node_name = r.author_node
      WHERE r.wave_id = ? AND r.deleted = 0 AND r.author_node != ?
        AND (r.expires_at IS NULL OR r.expires_at > ?)`;
      params.push(waveId, exceptNode || '', now);
      if (before) { sql += ' AND r.created_at < ?'; params.push(before); }
    }
    sql += ' ORDER BY 5 DESC LIMIT ?'; // created_at, by position: it is the same column in both halves
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params);
    return rows.map(d => {
      const isBot = !!d.bot_id;
      let reactions = {};
      if (d.reactions) { try { reactions = JSON.parse(d.reactions); } catch { reactions = {}; } }
      return {
        id: d.id,
        parentId: d.parent_id,
        content: d.content,
        createdAt: d.created_at,
        editedAt: d.edited_at,
        reactions,
        expiresAt: d.expires_at || null,
        // v2.152.0
        encrypted: d.encrypted === 1,
        nonce: d.nonce || null,
        keyVersion: d.key_version || null,
        format: d.format || 1,
        // Batch 3B. NULL for a traveller's ping held from before.
        ...(Number.isInteger(d.version) ? { version: d.version } : {}),
        author: {
          id: d.author_id,
          handle: isBot ? String(d.bot_name || 'bot').toLowerCase().replace(/\s+/g, '-') : d.user_handle,
          displayName: isBot ? `[Bot] ${d.bot_name}` : d.user_display_name,
          avatar: isBot ? '🤖' : d.user_avatar,
          avatarUrl: isBot ? null : d.user_avatar_url,
          // Set only for someone on another server.
          ...(d.author_node ? { nodeName: d.author_node } : {}),
        },
      };
    });
  }

  /**
   * Cache a ping received over federation (CORTEX-COMM-007).
   *
   * Remote pings are keyed by the id their origin gave them, which means a
   * second node can name an id that is already cached here. Before v2.104.1
   * the upsert simply overwrote the content, so a peer could rewrite a message
   * in a wave it had nothing to do with by guessing — or more likely, by having
   * legitimately seen — its id. Ids travel in messages and logs; they were
   * never a secret and were never meant to carry authority.
   *
   * The conflict clause now refuses to change a row whose provenance differs.
   * A caller that needs to know whether its write landed gets `applied` back.
   */
  /**
   * Review 3C: would this delivery of a ping change the text held for it?
   * Not when nothing is held (that is a new ping), when the ping is held as
   * deleted, or when it is no newer than what is held.
   */
  remotePingWouldChange(id, { version = null, editedAt = null } = {}) {
    const held = this.getRemotePing(id);
    if (!held || held.deleted) return false;
    const ver = Number.isInteger(version) && version > 0 && version < 1e9 ? version : null;
    return remotePingIsNewer(held, { version: ver, editedAt });
  }

  cacheRemotePing({ id, waveId, originWaveId, originNode, authorId, authorNode, parentId, content, createdAt, editedAt, reactions, expiresAt,
    encrypted = false, nonce = null, keyVersion = null, format = 1, version = null }) {
    const now = new Date().toISOString();
    const ver = Number.isInteger(version) && version > 0 && version < 1e9 ? version : null;
    // Batch 3B: versions decide. Held text is replaced only by newer text:
    // an edit retried after a later one, or the ping itself offered again (a
    // retry, a history pull, a broadcast's history), changes nothing. Until
    // 3B whatever arrived last won.
    const held = this.getRemotePing(id);
    // A ping held as deleted stays deleted.
    if (held && held.waveId === waveId && held.originNode === originNode
        && (held.deleted || !remotePingIsNewer(held, { version: ver, editedAt }))) {
      return Object.assign(held, { applied: true, stale: true });
    }
    // v2.122.0 — the expiry travels with the ping. One already past is stored
    // as gone, so a late delivery or a backfill cannot bring it back.
    // Batch 3B: so is one whose delete arrived first (a tombstone), whatever
    // path brings it, from a server that may delete it.
    const expiry = normaliseExpiry(expiresAt);
    const gone = (expiry && expiry <= now) || (!held && this.pingTombstoneApplies(waveId, id, authorNode));

    const result = this.db.prepare(`
      INSERT INTO remote_pings (id, wave_id, origin_wave_id, origin_node, author_id, author_node, parent_id, content, created_at, edited_at, reactions, cached_at, updated_at, expires_at, deleted,
        encrypted, nonce, key_version, format, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        content = excluded.content,
        edited_at = excluded.edited_at,
        reactions = excluded.reactions,
        updated_at = excluded.updated_at,
        encrypted = excluded.encrypted,
        nonce = excluded.nonce,
        key_version = excluded.key_version,
        format = excluded.format,
        version = COALESCE(excluded.version, remote_pings.version)
      WHERE remote_pings.wave_id = excluded.wave_id
        AND remote_pings.origin_node = excluded.origin_node
        AND remote_pings.deleted = 0
    `).run(id, waveId, originWaveId, originNode, authorId, authorNode, parentId || null, gone ? '' : content, createdAt, editedAt || null, gone ? '{}' : JSON.stringify(reactions || {}), now, now, expiry, gone ? 1 : 0,
      encrypted ? 1 : 0, encrypted ? nonce : null, encrypted ? keyVersion : null, encrypted && format === 2 ? 2 : 1, ver);

    const cached = this.getRemotePing(id);
    const applied = result.changes > 0;
    // A ping already gone (deleted or expired) is meant to refuse updates.
    if (!applied && cached && !cached.deleted) {
      console.warn(`[federation] refused to overwrite ping ${id}: cached as ${cached.waveId}/${cached.originNode}, offered as ${waveId}/${originNode}`);
    }
    return Object.assign(cached || {}, { applied });
  }

  // Backward compatibility aliases
  getRemoteDroplet(id) { return this.getRemotePing(id); }
  getRemoteDropletsForWave(waveId, userId = null) { return this.getRemotePingsForWave(waveId, userId); }
  cacheRemoteDroplet(data) { return this.cacheRemotePing(data); }

  /**
   * Tombstone a federated ping (CORTEX-COMM-007).
   *
   * `waveId` is required by every caller that has one: deleting by id alone let
   * a peer tombstone any cached message anywhere on this node, which is the
   * cheapest destructive act federation offered. The wave is the scope the
   * sender was actually authorized against, so the delete has to name it.
   */
  markRemotePingDeleted(id, waveId = null) {
    const now = new Date().toISOString();
    const result = waveId
      ? this.db.prepare('UPDATE remote_pings SET deleted = 1, updated_at = ? WHERE id = ? AND wave_id = ?').run(now, id, waveId)
      : this.db.prepare('UPDATE remote_pings SET deleted = 1, updated_at = ? WHERE id = ?').run(now, id);
    return result.changes > 0;
  }
  markRemoteDropletDeleted(id, waveId = null) { return this.markRemotePingDeleted(id, waveId); }

  // ---- Batch 3B: a delete that arrived before its ping ----

  /** Record that `pingId` in `waveId` was deleted before it arrived here. The caller has authorized `senderNode`. */
  addPingTombstone(waveId, pingId, senderNode) {
    this.db.prepare('INSERT OR IGNORE INTO federated_ping_tombstones (wave_id, ping_id, sender_node, created_at) VALUES (?, ?, ?, ?)')
      .run(waveId, String(pingId).slice(0, 300), senderNode, new Date().toISOString());
  }

  /** Did `senderNode` itself delete `pingId` in `waveId` before it arrived? */
  hasPingTombstone(waveId, pingId, senderNode) {
    return !!this.db.prepare('SELECT 1 FROM federated_ping_tombstones WHERE wave_id = ? AND ping_id = ? AND sender_node = ?')
      .get(waveId, pingId, senderNode);
  }

  /**
   * Is the ping arriving deleted? Only by a tombstone from a server that may
   * delete it: on a copy, the wave's own server (it speaks for the whole
   * wave); anywhere, the author's own server. Another server's early delete
   * counts for nothing (review 3B).
   */
  pingTombstoneApplies(waveId, pingId, authorNode) {
    return !!this.db.prepare(`
      SELECT 1 FROM federated_ping_tombstones t JOIN waves w ON w.id = t.wave_id
       WHERE t.wave_id = ? AND t.ping_id = ?
         AND ((w.origin_node IS NOT NULL AND t.sender_node = w.origin_node) OR t.sender_node = ?)
    `).get(waveId, pingId, authorNode || '');
  }

  /** Longer than any sender retries (7 days), as the inbox receipts. */
  cleanupPingTombstones(daysOld = 30) {
    const cutoff = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000).toISOString();
    return this.db.prepare('DELETE FROM federated_ping_tombstones WHERE created_at < ?').run(cutoff).changes;
  }

  // ============ Federation - Message Queue Methods ============

  queueFederationMessage({ targetNode, messageType, payload }) {
    const id = uuidv4();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO federation_queue (id, target_node, message_type, payload, status, attempts, created_at, next_retry_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
    `).run(id, targetNode, messageType, JSON.stringify(payload), now, now);

    return id;
  }

  getPendingFederationMessages(limit = 10) {
    const now = new Date().toISOString();

    const rows = this.db.prepare(`
      SELECT * FROM federation_queue
      WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY created_at ASC
      LIMIT ?
    `).all(now, limit);

    return rows.map(r => ({
      id: r.id,
      targetNode: r.target_node,
      messageType: r.message_type,
      payload: JSON.parse(r.payload),
      status: r.status,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      nextRetryAt: r.next_retry_at,
      createdAt: r.created_at,
      deliveredAt: r.delivered_at,
      lastError: r.last_error
    }));
  }

  markFederationMessageDelivered(messageId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE federation_queue SET status = 'delivered', delivered_at = ? WHERE id = ?
    `).run(now, messageId);
  }

  // v2.147.0 — try again later without using up an attempt. A signature the
  // ally refuses means the two servers disagree about a key, which pairing
  // again or a key handover repairs; dropping the message after five refusals
  // lost it for good.
  deferFederationMessage(messageId, error, delayMs) {
    this.db.prepare(`UPDATE federation_queue SET next_retry_at = ?, last_error = ? WHERE id = ?`)
      .run(new Date(Date.now() + delayMs).toISOString(), error, messageId);
  }

  markFederationMessageFailed(messageId, error) {
    const now = new Date().toISOString();

    // Get current attempt count
    const msg = this.db.prepare('SELECT attempts, max_attempts FROM federation_queue WHERE id = ?').get(messageId);
    if (!msg) return;

    const newAttempts = msg.attempts + 1;

    if (newAttempts >= msg.max_attempts) {
      // Max retries exceeded, mark as permanently failed
      this.db.prepare(`
        UPDATE federation_queue SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?
      `).run(newAttempts, error, messageId);
    } else {
      // Calculate exponential backoff: 1min, 5min, 25min, 2hr, 10hr
      const backoffMinutes = Math.pow(5, newAttempts);
      const nextRetry = new Date(Date.now() + backoffMinutes * 60 * 1000).toISOString();

      this.db.prepare(`
        UPDATE federation_queue SET attempts = ?, next_retry_at = ?, last_error = ? WHERE id = ?
      `).run(newAttempts, nextRetry, error, messageId);
    }
  }

  // ---- The outbox (CORTEX-FED-002) ----

  /** Take a row to send it: only one sender at a time, and a dead sender's claim runs out. */
  claimFederationMessage(messageId, claimMs) {
    const now = new Date();
    const r = this.db.prepare(`
      UPDATE federation_queue SET status = 'sending', claimed_until = ?
      WHERE id = ? AND (status = 'pending' OR (status = 'sending' AND claimed_until < ?))
    `).run(new Date(now.getTime() + claimMs).toISOString(), messageId, now.toISOString());
    if (r.changes !== 1) return null;
    const row = this.db.prepare('SELECT * FROM federation_queue WHERE id = ?').get(messageId);
    return row ? {
      id: row.id, targetNode: row.target_node, messageType: row.message_type, payload: JSON.parse(row.payload),
      attempts: row.attempts, createdAt: row.created_at, lastError: row.last_error,
    } : null;
  }

  /** Put a claimed row back to wait, without using an attempt. */
  releaseFederationMessage(messageId, notBefore = null, error = undefined) {
    this.db.prepare(`
      UPDATE federation_queue SET status = 'pending', claimed_until = NULL,
        next_retry_at = COALESCE(?, next_retry_at), last_error = COALESCE(?, last_error)
      WHERE id = ? AND status = 'sending'
    `).run(notBefore, error === undefined ? null : error, messageId);
  }

  /** A temporary failure: count it and try again after the delay. */
  retryFederationMessage(messageId, delayMs, error, { countAttempt = true } = {}) {
    this.db.prepare(`
      UPDATE federation_queue SET status = 'pending', claimed_until = NULL, next_retry_at = ?,
        last_error = ?, attempts = attempts + ?
      WHERE id = ? AND status = 'sending'
    `).run(new Date(Date.now() + delayMs).toISOString(), error, countAttempt ? 1 : 0, messageId);
  }

  /**
   * delivered, rejected, expired or cancelled: the row is done. A refused
   * message is never sent again, so its contents are not kept.
   */
  finishFederationMessage(messageId, status, error = null) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE federation_queue SET status = ?, claimed_until = NULL, finished_at = ?,
        payload = CASE WHEN ? = 'rejected' THEN '{}' ELSE payload END,
        delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END,
        last_error = COALESCE(?, last_error)
      WHERE id = ? AND status IN ('pending', 'sending')
    `).run(status, now, status, status, now, error, messageId);
  }

  /**
   * Rows ready to send now: due, to an active ally, and not claimed by a
   * live sender. Rows for a suspended ally wait without being picked, so
   * they neither use attempts nor hold up others.
   */
  getDueFederationMessages(limit = 50) {
    const now = new Date().toISOString();
    return this.db.prepare(`
      SELECT q.id FROM federation_queue q
      JOIN federation_nodes n ON n.node_name = q.target_node AND n.status = 'active'
      WHERE (q.status = 'pending' AND (q.next_retry_at IS NULL OR q.next_retry_at <= ?))
         OR (q.status = 'sending' AND q.claimed_until < ?)
      ORDER BY q.created_at ASC
      LIMIT ?
    `).all(now, now, limit).map(r => r.id);
  }

  /**
   * Close rows that can no longer be sent: their ally was removed or blocked,
   * or they waited longer than the retry window. Returns how many of each.
   */
  sweepFederationQueue(windowMs) {
    const now = new Date();
    const cutoff = new Date(now.getTime() - windowMs).toISOString();
    const at = now.toISOString();
    const open = "status IN ('pending', 'sending')";
    const removed = this.db.prepare(`
      UPDATE federation_queue SET status = 'cancelled', claimed_until = NULL, finished_at = ?, last_error = 'the ally was removed'
      WHERE ${open} AND target_node NOT IN (SELECT node_name FROM federation_nodes)
    `).run(at).changes;
    const blocked = this.db.prepare(`
      UPDATE federation_queue SET status = 'cancelled', claimed_until = NULL, finished_at = ?, last_error = 'the ally was blocked'
      WHERE ${open} AND target_node IN (SELECT node_name FROM federation_nodes WHERE status = 'blocked')
    `).run(at).changes;
    const expired = this.db.prepare(`
      UPDATE federation_queue SET status = 'expired', claimed_until = NULL, finished_at = ?,
        last_error = COALESCE(last_error, 'not delivered') || ' (gave up after the retry window)'
      WHERE ${open} AND created_at < ? AND NOT (status = 'sending' AND claimed_until >= ?)
    `).run(at, cutoff, at).changes;
    return { removed, blocked, expired };
  }

  /** Close an ally's open rows now (unpaired or blocked), in the caller's transaction. */
  cancelFederationMessagesFor(nodeName, reason) {
    return this.db.prepare(`
      UPDATE federation_queue SET status = 'cancelled', claimed_until = NULL, finished_at = ?, last_error = ?
      WHERE target_node = ? AND status IN ('pending', 'sending')
    `).run(new Date().toISOString(), reason, nodeName).changes;
  }

  /** For administrators: counts by state and ally, and the latest that did not arrive. */
  federationQueueReport({ limit = 50 } = {}) {
    const counts = this.db.prepare(`
      SELECT target_node AS node, status, COUNT(*) AS n FROM federation_queue GROUP BY target_node, status
    `).all();
    const problems = this.db.prepare(`
      SELECT id, target_node, message_type, status, attempts, last_error, created_at, finished_at
      FROM federation_queue WHERE status IN ('rejected', 'expired', 'cancelled', 'failed')
      ORDER BY COALESCE(finished_at, created_at) DESC LIMIT ?
    `).all(limit).map(r => ({
      id: r.id, targetNode: r.target_node, messageType: r.message_type, status: r.status,
      attempts: r.attempts, lastError: r.last_error, createdAt: r.created_at, finishedAt: r.finished_at,
    }));
    const inbox = this.db.prepare(`
      SELECT source_node AS node, status, COUNT(*) AS n FROM federation_inbox_receipts GROUP BY source_node, status
    `).all();
    const inboxProblems = this.db.prepare(`
      SELECT source_node, envelope_id, message_type, status, attempts, last_error, received_at
      FROM federation_inbox_receipts WHERE status IN ('received', 'rejected')
      ORDER BY received_at DESC LIMIT ?
    `).all(limit).map(r => ({
      sourceNode: r.source_node, envelopeId: r.envelope_id, messageType: r.message_type, status: r.status,
      attempts: r.attempts, lastError: r.last_error, receivedAt: r.received_at,
    }));
    return { outgoing: counts, outgoingProblems: problems, incoming: inbox, incomingProblems: inboxProblems };
  }

  /**
   * An administrator sends an expired, failed or cancelled row again (not a
   * refused one). Returns the ally's name, or null if it can't be.
   */
  requeueFederationMessage(messageId) {
    const now = new Date().toISOString();
    const target = this.db.prepare('SELECT target_node FROM federation_queue WHERE id = ?').get(messageId)?.target_node || null;
    return this.db.prepare(`
      UPDATE federation_queue SET status = 'pending', next_retry_at = ?, created_at = ?, claimed_until = NULL,
        finished_at = NULL, attempts = 0
      WHERE id = ? AND status IN ('expired', 'failed', 'cancelled')
        AND target_node IN (SELECT node_name FROM federation_nodes WHERE status = 'active')
    `).run(now, now, messageId).changes === 1 ? target : null;
  }

  cleanupOldFederationMessages(daysOld = 7) {
    const cutoff = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000).toISOString();

    const result = this.db.prepare(`
      DELETE FROM federation_queue WHERE status = 'delivered' AND created_at < ?
    `).run(cutoff);
    // What did not arrive stays visible to administrators for 30 days
    // (CORTEX-FED-002); it used to go after 7, unseen.
    const keep = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    result.changes += this.db.prepare(`
      DELETE FROM federation_queue WHERE status IN ('failed', 'rejected', 'expired', 'cancelled')
        AND COALESCE(finished_at, created_at) < ?
    `).run(keep).changes;

    return result.changes;
  }

  // ============ Federation - Inbox Log Methods (for idempotency) ============

  hasReceivedFederationMessage(messageId) {
    const row = this.db.prepare('SELECT id FROM federation_inbox_log WHERE id = ?').get(messageId);
    return !!row;
  }

  logFederationInbox({ id, sourceNode, messageType }) {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT OR IGNORE INTO federation_inbox_log (id, source_node, message_type, received_at, status)
      VALUES (?, ?, ?, ?, 'received')
    `).run(id, sourceNode, messageType, now);
  }

  markFederationInboxProcessed(messageId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE federation_inbox_log SET processed_at = ?, status = 'processed' WHERE id = ?
    `).run(now, messageId);
  }

  // ---- CORTEX-FED-001: receipts keyed by (sender, envelope id) ----

  /**
   * What this server did with a message from `sourceNode` with envelope `id`:
   * 'processed', 'rejected', 'received' (tried, not applied) or null (never
   * seen). A row from before the receipts table counts only if that same
   * server sent it, and only once it was processed: a pre-upgrade row left at
   * 'received' was a failure, and a retry of it is applied now.
   */
  federationInboxStatus(sourceNode, id) {
    const row = this.db.prepare('SELECT status FROM federation_inbox_receipts WHERE source_node = ? AND envelope_id = ?').get(sourceNode, id);
    if (row) return row.status;
    const legacy = this.db.prepare('SELECT status FROM federation_inbox_log WHERE id = ? AND source_node = ?').get(id, sourceNode);
    return legacy?.status === 'processed' || legacy?.status === 'rejected' ? legacy.status : null;
  }

  /** A try at applying a message is starting: the row exists, its count goes up. Committed on its own. */
  recordFederationInboxAttempt({ sourceNode, id, messageType }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO federation_inbox_receipts (source_node, envelope_id, message_type, status, attempts, received_at)
      VALUES (?, ?, ?, 'received', 1, ?)
      ON CONFLICT(source_node, envelope_id) DO UPDATE SET attempts = attempts + 1
    `).run(sourceNode, id, String(messageType).slice(0, 100), now);
  }

  /** Applied ('processed') or refused for good ('rejected', with why). Runs inside the message's transaction. */
  finishFederationInbox(sourceNode, id, status, reason = null) {
    if (status !== 'processed' && status !== 'rejected') throw new Error('finishFederationInbox: bad status');
    const r = this.db.prepare(`
      UPDATE federation_inbox_receipts SET status = ?, processed_at = ?, last_error = ?
      WHERE source_node = ? AND envelope_id = ? AND status = 'received'
    `).run(status, new Date().toISOString(), reason ? String(reason).slice(0, 300) : null, sourceNode, id);
    if (r.changes !== 1) throw new Error('finishFederationInbox: the receipt is not waiting');
  }

  /** The try failed and was rolled back: say why, so it can be seen. The row stays 'received'. */
  failFederationInbox(sourceNode, id, reason) {
    this.db.prepare(`
      UPDATE federation_inbox_receipts SET last_error = ? WHERE source_node = ? AND envelope_id = ? AND status = 'received'
    `).run(String(reason || 'failed').slice(0, 300), sourceNode, id);
  }

  /** Messages that arrived before the receipts table and were never applied: past losses, reported once at boot. */
  countLegacyUnprocessedInbox() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM federation_inbox_log WHERE status = 'received'").get().n;
  }

  cleanupOldInboxLog(daysOld = 30) {
    const cutoff = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000).toISOString();

    const result = this.db.prepare(`
      DELETE FROM federation_inbox_log WHERE received_at < ?
    `).run(cutoff);
    // Receipts are kept as long, well past any sender's retries (about 13
    // hours, or 7 days after a refused signature).
    const receipts = this.db.prepare('DELETE FROM federation_inbox_receipts WHERE received_at < ?').run(cutoff);

    return result.changes + receipts.changes;
  }

  // ============ Account Invitations (v2.67.0) ============
  //
  // Only the SHA-256 hash of an invite token is stored — the raw token is shown to the
  // admin once, at creation, and is unrecoverable afterwards. A leaked database therefore
  // yields no usable invites.

  createInvitation({ id, tokenHash, email, role, note, createdBy, expiresAt, maxUses = 1 }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO user_invitations (id, token_hash, email, role, note, created_by, created_at, expires_at, max_uses)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tokenHash, email || null, role || 'user', note || null, createdBy || null, now, expiresAt, maxUses);
    return this.getInvitationById(id);
  }

  getInvitationById(id) {
    return this.rowToInvitation(this.db.prepare('SELECT * FROM user_invitations WHERE id = ?').get(id));
  }

  getInvitationByTokenHash(tokenHash) {
    // Joins the creator so the signup page can say who invited you
    return this.rowToInvitation(this.db.prepare(`
      SELECT i.*, c.handle AS created_by_handle
      FROM user_invitations i
      LEFT JOIN users c ON c.id = i.created_by
      WHERE i.token_hash = ?
    `).get(tokenHash));
  }

  listInvitations({ includeUsed = true } = {}) {
    const rows = this.db.prepare(`
      SELECT i.*, c.handle AS created_by_handle
      FROM user_invitations i
      LEFT JOIN users c ON c.id = i.created_by
      ORDER BY i.created_at DESC
    `).all();
    const takers = new Map();
    for (const r of this.db.prepare(`
      SELECT iu.invitation_id, u.handle
      FROM user_invitation_uses iu JOIN users u ON u.id = iu.user_id
      ORDER BY iu.used_at
    `).all()) {
      if (!takers.has(r.invitation_id)) takers.set(r.invitation_id, []);
      takers.get(r.invitation_id).push(r.handle);
    }
    const mapped = rows.map(r => ({ ...this.rowToInvitation(r), usedByHandles: takers.get(r.id) || [] }));
    return includeUsed ? mapped : mapped.filter(i => i.status === 'pending');
  }

  // Stops an invitation's remaining uses. One already used up has nothing left to stop.
  revokeInvitation(id) {
    const res = this.db.prepare(
      `UPDATE user_invitations SET revoked_at = ? WHERE id = ? AND use_count < max_uses AND revoked_at IS NULL`
    ).run(new Date().toISOString(), id);
    return res.changes > 0;
  }

  /**
   * Creates an account on an invitation (v2.123.0). Taking a use and creating
   * the account are one transaction: the guarded UPDATE is the check that a
   * use is left, so when two people race for the last one the loser gets no
   * account at all. (Before, the loser's account already existed when the
   * claim failed, which let someone in through a closed registration.)
   * Returns the user, or null when the invitation had no use left.
   */
  createUserWithInvitation(invitationId, userData) {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const claimed = this.db.prepare(`
        UPDATE user_invitations SET use_count = use_count + 1
        WHERE id = ? AND revoked_at IS NULL AND use_count < max_uses AND expires_at > ?
      `).run(invitationId, now).changes > 0;
      if (!claimed) return null;
      const user = this.createUser(userData);
      this.db.prepare(
        'INSERT INTO user_invitation_uses (invitation_id, user_id, used_at) VALUES (?, ?, ?)'
      ).run(invitationId, user.id, now);
      // used_at / used_by: the first taker, and when it was first used.
      this.db.prepare(`
        UPDATE user_invitations SET used_at = COALESCE(used_at, ?), used_by = COALESCE(used_by, ?) WHERE id = ?
      `).run(now, user.id, invitationId);
      return user;
    })();
  }

  deleteExpiredInvitations(beforeIso) {
    return this.db.prepare(
      `DELETE FROM user_invitations WHERE use_count = 0 AND expires_at < ?`
    ).run(beforeIso).changes;
  }

  rowToInvitation(row) {
    if (!row) return null;
    const expired = new Date(row.expires_at).getTime() < Date.now();
    const maxUses = row.max_uses ?? 1;
    const useCount = row.use_count ?? (row.used_at ? 1 : 0);
    const usedUp = useCount >= maxUses;
    const status = usedUp ? 'used' : row.revoked_at ? 'revoked' : expired ? 'expired' : 'pending';
    return {
      id: row.id,
      email: row.email || null,
      role: row.role || 'user',
      note: row.note || null,
      createdBy: row.created_by || null,
      createdByHandle: row.created_by_handle || null,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      maxUses,
      useCount,
      usedAt: row.used_at || null,
      usedBy: row.used_by || null,
      revokedAt: row.revoked_at || null,
      status,
    };
  }

  // ============ Instance Config Methods (v2.65.0) ============

  // Server-wide configuration: preference defaults, feature flags and branding.
  // Singleton row (id = 1), created lazily on first read — same pattern as crawl_config.
  getInstanceConfig() {
    let config = this.db.prepare('SELECT * FROM instance_config WHERE id = 1').get();

    if (!config) {
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO instance_config (id, defaults, features, branding, created_at, updated_at)
        VALUES (1, '{}', '{}', '{}', ?, ?)
      `).run(now, now);
      config = this.db.prepare('SELECT * FROM instance_config WHERE id = 1').get();
    }

    const parse = (raw) => {
      try {
        const value = JSON.parse(raw || '{}');
        return (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
      } catch {
        return {};
      }
    };

    const localeNs = parse(config.locale);
    if (localeNs.timezone) setInstanceTimezone(localeNs.timezone);

    return {
      defaults: parse(config.defaults),
      notificationDefaults: parse(config.notification_defaults),
      features: parse(config.features),
      branding: parse(config.branding),
      // Operator security policy (v2.75.0) — session lifetimes, step-up window.
      // Deliberately its own namespace: never resolved through the per-user
      // preference layer the way `defaults` is.
      security: parse(config.security),
      // Instance locale (v2.79.0) — currently just `timezone`.
      locale: localeNs,
      // Voice channel settings (v2.119.0): idle limits.
      voice: parse(config.voice),
      createdAt: config.created_at,
      updatedAt: config.updated_at,
      updatedBy: config.updated_by || null,
    };
  }

  // Merge-update one or more namespaces. Only the namespaces present in `patch` are
  // touched; within a namespace, keys are merged (set a key to null to clear it).
  updateInstanceConfig(patch = {}, updatedBy = null) {
    const current = this.getInstanceConfig();
    const merged = {};

    for (const ns of ['defaults', 'notificationDefaults', 'features', 'branding', 'security', 'locale', 'voice']) {
      if (patch[ns] === undefined) {
        merged[ns] = current[ns];
        continue;
      }
      const next = { ...current[ns], ...patch[ns] };
      // null clears a key, so an admin can fall back to the code default
      for (const [key, value] of Object.entries(next)) {
        if (value === null) delete next[key];
      }
      merged[ns] = next;
    }

    this.db.prepare(`
      UPDATE instance_config
      SET defaults = ?, notification_defaults = ?, features = ?, branding = ?, security = ?, locale = ?, voice = ?, updated_at = ?, updated_by = ?
      WHERE id = 1
    `).run(
      JSON.stringify(merged.defaults),
      JSON.stringify(merged.notificationDefaults),
      JSON.stringify(merged.features),
      JSON.stringify(merged.branding),
      JSON.stringify(merged.security),
      JSON.stringify(merged.locale),
      JSON.stringify(merged.voice),
      new Date().toISOString(),
      updatedBy
    );

    // Keep the cached timezone in step, or reminders would keep using the old
    // zone until the process restarted.
    setInstanceTimezone(merged.locale?.timezone);
    return this.getInstanceConfig();
  }

  // ============ Refresh Tokens (v2.75.0) ============
  // The server never stores a refresh token, only its sha256 — the same posture
  // as user_sessions. Callers pass hashes; the plaintext exists only in transit
  // and in the client's storage.

  createRefreshToken({ id, userId, familyId, tokenHash, parentId = null, deviceInfo = null,
                       deviceLabel = null, ipAddress = null, expiresAt, absoluteExpiresAt = null,
                       pendingSecret = null }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO refresh_tokens
        (id, user_id, family_id, token_hash, parent_id, device_info, device_label,
         ip_address, created_at, expires_at, absolute_expires_at, pending_secret)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, familyId, tokenHash, parentId, deviceInfo, deviceLabel,
           ipAddress, now, expiresAt, absoluteExpiresAt, pendingSecret);
    return { id, userId, familyId, expiresAt, absoluteExpiresAt, createdAt: now };
  }

  getRefreshTokenByHash(tokenHash) {
    return this.refreshTokenRow(this.db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(tokenHash));
  }

  getRefreshTokenById(id) {
    return this.refreshTokenRow(this.db.prepare('SELECT * FROM refresh_tokens WHERE id = ?').get(id));
  }

  // The swap made from this token, while it still stands (v2.146.1).
  getLiveChildRefreshToken(parentId) {
    return this.refreshTokenRow(this.db.prepare(
      'SELECT * FROM refresh_tokens WHERE parent_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1'
    ).get(parentId));
  }

  refreshTokenRow(r) {
    if (!r) return null;
    return {
      id: r.id, userId: r.user_id, familyId: r.family_id, parentId: r.parent_id,
      deviceInfo: r.device_info, deviceLabel: r.device_label, ipAddress: r.ip_address,
      createdAt: r.created_at, lastUsedAt: r.last_used_at,
      expiresAt: r.expires_at, absoluteExpiresAt: r.absolute_expires_at,
      usedAt: r.used_at, revokedAt: r.revoked_at, revokedReason: r.revoked_reason,
      confirmedAt: r.confirmed_at || null, pendingSecret: r.pending_secret || null,
    };
  }

  // Presenting a token is itself proof the holder has it, so redeeming confirms.
  markRefreshTokenUsed(id) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE refresh_tokens SET used_at = ?, last_used_at = ?,
        confirmed_at = COALESCE(confirmed_at, ?), pending_secret = NULL
      WHERE id = ?
    `).run(now, now, now, id);
  }

  // The holder has shown it received this token (v2.146.1). Its parent is
  // retired from here on, and the sealed copy kept for resending is dropped.
  // True only the first time, and never for a withdrawn token.
  confirmRefreshToken(id) {
    return this.db.prepare(`
      UPDATE refresh_tokens SET confirmed_at = ?, pending_secret = NULL
      WHERE id = ? AND confirmed_at IS NULL AND revoked_at IS NULL
    `).run(new Date().toISOString(), id).changes > 0;
  }

  // Revoking the family, not the token, is the point: on a detected reuse we
  // cannot tell the thief's copy from the victim's, so both lose access.
  revokeRefreshFamily(familyId, reason = 'revoked') {
    const info = this.db.prepare(
      'UPDATE refresh_tokens SET revoked_at = ?, revoked_reason = ? WHERE family_id = ? AND revoked_at IS NULL'
    ).run(new Date().toISOString(), reason, familyId);
    return info.changes;
  }

  revokeAllRefreshTokensForUser(userId, reason = 'revoked', exceptFamilyId = null) {
    const now = new Date().toISOString();
    if (exceptFamilyId) {
      return this.db.prepare(
        'UPDATE refresh_tokens SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND family_id != ? AND revoked_at IS NULL'
      ).run(now, reason, userId, exceptFamilyId).changes;
    }
    return this.db.prepare(
      'UPDATE refresh_tokens SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL'
    ).run(now, reason, userId).changes;
  }

  // One row per family — a "device" from the user's point of view. The newest
  // token in the family carries the current expiry and last-used time.
  listRefreshFamilies(userId) {
    const rows = this.db.prepare(`
      SELECT family_id,
             MIN(created_at)                        AS started_at,
             MAX(COALESCE(last_used_at, created_at)) AS last_used_at,
             MAX(expires_at)                        AS expires_at,
             MAX(COALESCE(revoked_at, ''))          AS revoked_at,
             COUNT(*)                               AS rotations
      FROM refresh_tokens
      WHERE user_id = ?
      GROUP BY family_id
      ORDER BY last_used_at DESC
    `).all(userId);
    return rows.map(r => {
      const newest = this.db.prepare(
        'SELECT device_info, device_label, ip_address FROM refresh_tokens WHERE family_id = ? ORDER BY created_at DESC LIMIT 1'
      ).get(r.family_id);
      return {
        familyId: r.family_id,
        startedAt: r.started_at,
        lastUsedAt: r.last_used_at,
        expiresAt: r.expires_at,
        revoked: !!r.revoked_at,
        rotations: r.rotations,
        deviceInfo: newest?.device_info || null,
        deviceLabel: newest?.device_label || null,
        ipAddress: newest?.ip_address || null,
      };
    });
  }

  // Expired rows are useless for reuse detection once past the idle window, but
  // keep them briefly so a replay just after expiry still reports as theft
  // rather than as an ordinary expiry.
  pruneRefreshTokens(graceDays = 30) {
    const cutoff = new Date(Date.now() - graceDays * 86400000).toISOString();
    return this.db.prepare('DELETE FROM refresh_tokens WHERE expires_at < ?').run(cutoff).changes;
  }

  // ============ Credential handovers (v2.146.1) ============
  // A regenerated secret waits here until its holder shows it arrived; the one
  // it replaces stays valid until then. Only hashes and client-encrypted blobs
  // are stored, never a usable secret. One pending replacement per kind and
  // subject: regenerating again replaces the unconfirmed one, which nobody has.

  //
  // Every waiting replacement has a `revision`: random, made when it is stored
  // and never changed (recovery-key receipt, 2026-12). A confirmation names
  // the revision it saw, and only that one is put in place. Confirming "the
  // one waiting" put a later replacement in place of the working credential
  // when two renewals overlapped.

  /** Store a replacement, in place of any still waiting. @returns {string} its revision */
  setHandover(kind, subjectId, payload) {
    const revision = crypto.randomBytes(16).toString('hex');
    this.db.prepare(`
      INSERT INTO credential_handovers (kind, subject_id, payload, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, subject_id) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at
    `).run(kind, subjectId, JSON.stringify({ ...payload, revision }), new Date().toISOString());
    return revision;
  }

  /**
   * The replacement waiting, with its revision. One stored before revisions
   * existed is given one now, only if it still has none (so two readers get
   * the same), and the revision is read back with the payload it belongs to.
   */
  getHandover(kind, subjectId) {
    const read = () => this.db.prepare('SELECT payload, created_at FROM credential_handovers WHERE kind = ? AND subject_id = ?').get(kind, subjectId);
    let r = read();
    if (!r) return null;
    let payload;
    try { payload = JSON.parse(r.payload); } catch { return null; }
    if (!payload?.revision) {
      const revision = crypto.randomBytes(16).toString('hex');
      this.db.prepare('UPDATE credential_handovers SET payload = ? WHERE kind = ? AND subject_id = ? AND payload = ?')
        .run(JSON.stringify({ ...payload, revision }), kind, subjectId, r.payload);
      r = read();
      if (!r) return null;
      try { payload = JSON.parse(r.payload); } catch { return null; }
      if (!payload?.revision) return null;
    }
    return { payload, createdAt: r.created_at, revision: payload.revision };
  }

  /**
   * Put a named replacement in place: take it only if `revision` is still the
   * one waiting, and run `apply(payload)` in the same transaction. A throw in
   * `apply` rolls everything back, so the waiting one and the current one both
   * stay. @returns {{ payload, result } | null} null when stale or missing
   */
  promoteHandover(kind, subjectId, revision, apply) {
    if (typeof revision !== 'string' || !revision) return null;
    return this.atomically(() => {
      const r = this.db.prepare(`
        DELETE FROM credential_handovers WHERE kind = ? AND subject_id = ? AND json_extract(payload, '$.revision') = ? RETURNING payload
      `).get(kind, subjectId, revision);
      if (!r) return null;
      const payload = JSON.parse(r.payload);
      return { payload, result: apply(payload) };
    });
  }

  // Take the pending replacement, whichever it is. Only for clean-up and for
  // receipts that identify it themselves; a confirmation uses promoteHandover.
  takeHandover(kind, subjectId) {
    const r = this.db.prepare('DELETE FROM credential_handovers WHERE kind = ? AND subject_id = ? RETURNING payload')
      .get(kind, subjectId);
    if (!r) return null;
    try { return JSON.parse(r.payload); } catch { return null; }
  }

  /**
   * Put in place the one replacement whose payload `field` equals `value`,
   * for a receipt that is the credential itself (a bot's key used for the
   * first time): that exact row is taken and `apply(payload, subjectId)` runs
   * in the same transaction. Rows stored before revisions existed match too,
   * because the credential, not a revision, identifies them (Codex C1).
   * @returns {{ subjectId, payload, result } | null}
   */
  promoteHandoverMatching(kind, field, value, apply) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(field) || typeof value !== 'string' || !value) return null;
    return this.atomically(() => {
      const r = this.db.prepare(`
        DELETE FROM credential_handovers
        WHERE rowid = (SELECT rowid FROM credential_handovers WHERE kind = ? AND json_valid(payload) AND json_extract(payload, ?) = ? LIMIT 1)
        RETURNING subject_id, payload
      `).get(kind, `$.${field}`, value);
      if (!r) return null;
      const payload = JSON.parse(r.payload);
      return { subjectId: r.subject_id, payload, result: apply(payload, r.subject_id) };
    });
  }

  findHandoverByField(kind, field, value) {
    const rows = this.db.prepare('SELECT subject_id, payload FROM credential_handovers WHERE kind = ?').all(kind);
    for (const r of rows) {
      try {
        const payload = JSON.parse(r.payload);
        if (payload?.[field] === value) return { subjectId: r.subject_id, payload };
      } catch { /* skip */ }
    }
    return null;
  }

  // ============ Known Devices (v2.75.0) ============

  // Returns true when this device has been seen for this user before. Records
  // it either way, so the first sign-in from a device is "new" exactly once.
  seenDeviceBefore(userId, deviceHash, deviceLabel = null) {
    const now = new Date().toISOString();
    const existing = this.db.prepare(
      'SELECT id FROM known_devices WHERE user_id = ? AND device_hash = ?'
    ).get(userId, deviceHash);
    if (existing) {
      this.db.prepare('UPDATE known_devices SET last_seen = ?, device_label = COALESCE(?, device_label) WHERE id = ?')
        .run(now, deviceLabel, existing.id);
      return true;
    }
    this.db.prepare(
      'INSERT INTO known_devices (id, user_id, device_hash, device_label, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(`dev-${crypto.randomUUID()}`, userId, deviceHash, deviceLabel, now, now);
    return false;
  }

  // ============ Crawl Bar Config Methods ============

  getCrawlConfig() {
    // Ensure config exists (singleton pattern)
    let config = this.db.prepare('SELECT * FROM crawl_config WHERE id = 1').get();

    if (!config) {
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO crawl_config (id, created_at, updated_at)
        VALUES (1, ?, ?)
      `).run(now, now);
      config = this.db.prepare('SELECT * FROM crawl_config WHERE id = 1').get();
    }

    return {
      stockSymbols: JSON.parse(config.stock_symbols || '[]'),
      // Decrypted only in memory; never returned to a browser (see the admin
      // route, which masks them).
      providerKeys: crawlSecrets.decryptSecrets(config.provider_keys_blob, config.provider_keys_iv) || {},
      newsSources: JSON.parse(config.news_sources || '[]'),
      defaultLocation: JSON.parse(config.default_location || '{}'),
      stockRefreshInterval: config.stock_refresh_interval,
      weatherRefreshInterval: config.weather_refresh_interval,
      newsRefreshInterval: config.news_refresh_interval,
      stocksEnabled: !!config.stocks_enabled,
      weatherEnabled: !!config.weather_enabled,
      newsEnabled: !!config.news_enabled,
      createdAt: config.created_at,
      updatedAt: config.updated_at,
    };
  }

  // One-time migration of crawl settings out of .env (v2.80.0). Runs when the
  // database has no provider keys yet, so an upgrade keeps working with the
  // operator's existing configuration and .env quietly becomes inert. Never
  // overwrites anything already set in the database.
  seedCrawlConfigFromEnv() {
    const row = this.db.prepare('SELECT provider_keys_blob, news_sources FROM crawl_config WHERE id = 1').get();
    if (!row) return null;
    if (row.provider_keys_blob) return null;   // already migrated

    const envKeys = {
      finnhub: process.env.FINNHUB_API_KEY,
      openweathermap: process.env.OPENWEATHERMAP_API_KEY,
      weatherapi: process.env.WEATHERAPI_KEY,
      tomorrowio: process.env.TOMORROWIO_API_KEY,
      newsapi: process.env.NEWSAPI_KEY,
      gnews: process.env.GNEWS_API_KEY,
      mediastack: process.env.MEDIASTACK_API_KEY,
      ipinfo: process.env.IPINFO_TOKEN,
    };
    const present = Object.fromEntries(Object.entries(envKeys).filter(([, v]) => v));

    // RSS feeds were env-only and the stored news_sources was never read, so a
    // fresh instance can have feeds configured that do nothing. Carry them over.
    let feeds = [];
    try { feeds = JSON.parse(row.news_sources || '[]'); } catch { feeds = []; }
    const envFeeds = (process.env.NEWS_RSS_FEEDS || '')
      .split(',').map(x => x.trim()).filter(Boolean)
      .map(url => ({ type: 'rss', url, name: (() => { try { return new URL(url).hostname; } catch { return url; } })() }));
    const haveUrls = new Set(feeds.map(f => f && f.url));
    const addedFeeds = envFeeds.filter(f => !haveUrls.has(f.url));

    // Without CRAWL_SECRET_KEY nothing can be stored, so do not pretend to have
    // migrated the keys — the first cut logged "migrated 2 API keys" while
    // writing none of them, and repeated it on every restart because the guard
    // above never became true.
    const canStoreKeys = crawlSecrets.isEnabled();
    const keysToStore = canStoreKeys ? present : {};
    const pendingInEnv = canStoreKeys ? [] : Object.keys(present);

    if (Object.keys(keysToStore).length === 0 && addedFeeds.length === 0) {
      return pendingInEnv.length ? { keys: [], feeds: 0, pendingInEnv } : null;
    }

    const updates = {};
    if (addedFeeds.length) updates.newsSources = [...feeds, ...addedFeeds];
    if (Object.keys(keysToStore).length) updates.providerKeys = keysToStore;
    this.updateCrawlConfig(updates);

    return { keys: Object.keys(keysToStore), feeds: addedFeeds.length, pendingInEnv };
  }

  updateCrawlConfig(updates) {
    const now = new Date().toISOString();
    const config = this.getCrawlConfig();

    const newConfig = {
      stockSymbols: updates.stockSymbols !== undefined ? updates.stockSymbols : config.stockSymbols,
      newsSources: updates.newsSources !== undefined ? updates.newsSources : config.newsSources,
      defaultLocation: updates.defaultLocation !== undefined ? updates.defaultLocation : config.defaultLocation,
      stockRefreshInterval: updates.stockRefreshInterval !== undefined ? updates.stockRefreshInterval : config.stockRefreshInterval,
      weatherRefreshInterval: updates.weatherRefreshInterval !== undefined ? updates.weatherRefreshInterval : config.weatherRefreshInterval,
      newsRefreshInterval: updates.newsRefreshInterval !== undefined ? updates.newsRefreshInterval : config.newsRefreshInterval,
      stocksEnabled: updates.stocksEnabled !== undefined ? updates.stocksEnabled : config.stocksEnabled,
      weatherEnabled: updates.weatherEnabled !== undefined ? updates.weatherEnabled : config.weatherEnabled,
      newsEnabled: updates.newsEnabled !== undefined ? updates.newsEnabled : config.newsEnabled,
    };

    // Provider keys are merged, not replaced: the admin form only ever sends
    // the fields that were edited, because it never receives the real values
    // back to send again. An empty string clears one.
    let keyCols = null;
    if (updates.providerKeys !== undefined) {
      const merged = { ...config.providerKeys };
      for (const [name, value] of Object.entries(updates.providerKeys || {})) {
        if (value === null || value === '') delete merged[name];
        else merged[name] = String(value).trim();
      }
      const enc = crawlSecrets.encryptSecrets(merged);
      // Without CRAWL_SECRET_KEY we refuse rather than writing plaintext.
      if (enc) keyCols = enc;
    }

    if (keyCols) {
      this.db.prepare('UPDATE crawl_config SET provider_keys_blob = ?, provider_keys_iv = ? WHERE id = 1')
        .run(keyCols.blob, keyCols.iv);
    }

    this.db.prepare(`
      UPDATE crawl_config SET
        stock_symbols = ?,
        news_sources = ?,
        default_location = ?,
        stock_refresh_interval = ?,
        weather_refresh_interval = ?,
        news_refresh_interval = ?,
        stocks_enabled = ?,
        weather_enabled = ?,
        news_enabled = ?,
        updated_at = ?
      WHERE id = 1
    `).run(
      JSON.stringify(newConfig.stockSymbols),
      JSON.stringify(newConfig.newsSources),
      JSON.stringify(newConfig.defaultLocation),
      newConfig.stockRefreshInterval,
      newConfig.weatherRefreshInterval,
      newConfig.newsRefreshInterval,
      newConfig.stocksEnabled ? 1 : 0,
      newConfig.weatherEnabled ? 1 : 0,
      newConfig.newsEnabled ? 1 : 0,
      now
    );

    return this.getCrawlConfig();
  }

  // ============ Alert Methods (v1.16.0) ============

  createAlert({ title, content, priority = 'info', category = 'system', scope = 'local', startTime, endTime, createdBy, originNode = null, originAlertId = null }) {
    const id = `alert-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO alerts (id, title, content, priority, category, scope, start_time, end_time, created_by, created_at, origin_node, origin_alert_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, content, priority, category, scope, startTime, endTime, createdBy, now, originNode, originAlertId);

    return this.getAlert(id);
  }

  getAlert(alertId) {
    const alert = this.db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId);
    if (!alert) return null;

    return {
      id: alert.id,
      title: alert.title,
      content: alert.content,
      priority: alert.priority,
      category: alert.category,
      scope: alert.scope,
      startTime: alert.start_time,
      endTime: alert.end_time,
      createdBy: alert.created_by,
      createdAt: alert.created_at,
      updatedAt: alert.updated_at,
      originNode: alert.origin_node,
      originAlertId: alert.origin_alert_id,
    };
  }

  getAlertByOrigin(originNode, originAlertId) {
    if (!originNode || !originAlertId) return null;
    const alert = this.db.prepare('SELECT * FROM alerts WHERE origin_node = ? AND origin_alert_id = ?').get(originNode, originAlertId);
    return alert ? this.getAlert(alert.id) : null;
  }

  /**
   * May this server have one more alert up here? It may have 20 that haven't
   * ended. Of its ended ones the newest 50 are kept, in case one is extended:
   * nothing else clears them, and short ones could pile up without end
   * (v2.185.13, review F-02).
   */
  roomForAlertFrom(originNode) {
    const now = new Date().toISOString();
    this.db.prepare(`
      DELETE FROM alerts WHERE origin_node = ? AND end_time < ? AND id NOT IN (
        SELECT id FROM alerts WHERE origin_node = ? AND end_time < ? ORDER BY end_time DESC LIMIT 50)
    `).run(originNode, now, originNode, now);
    return this.db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE origin_node = ? AND end_time >= ?').get(originNode, now).n < 20;
  }

  updateAlert(alertId, updates) {
    const now = new Date().toISOString();
    const alert = this.getAlert(alertId);
    if (!alert) return null;

    const newValues = {
      title: updates.title !== undefined ? updates.title : alert.title,
      content: updates.content !== undefined ? updates.content : alert.content,
      priority: updates.priority !== undefined ? updates.priority : alert.priority,
      category: updates.category !== undefined ? updates.category : alert.category,
      scope: updates.scope !== undefined ? updates.scope : alert.scope,
      startTime: updates.startTime !== undefined ? updates.startTime : alert.startTime,
      endTime: updates.endTime !== undefined ? updates.endTime : alert.endTime,
    };

    this.db.prepare(`
      UPDATE alerts SET title = ?, content = ?, priority = ?, category = ?, scope = ?, start_time = ?, end_time = ?, updated_at = ?
      WHERE id = ?
    `).run(newValues.title, newValues.content, newValues.priority, newValues.category, newValues.scope, newValues.startTime, newValues.endTime, now, alertId);

    return this.getAlert(alertId);
  }

  deleteAlert(alertId) {
    const alert = this.getAlert(alertId);
    if (!alert) return false;

    this.db.prepare('DELETE FROM alerts WHERE id = ?').run(alertId);
    return true;
  }

  getActiveAlerts(userId) {
    const now = new Date().toISOString();

    // Get alerts that are currently active (now between start_time and end_time)
    // and not dismissed by this user. One from another server shows only while
    // that server is an active ally and we subscribe to that kind of alert from
    // it: pausing, narrowing or suspending hides it (v2.185.13, review F-02).
    const alerts = this.db.prepare(`
      SELECT a.* FROM alerts a
      WHERE a.start_time <= ? AND a.end_time >= ?
        AND NOT EXISTS (
          SELECT 1 FROM alert_dismissals ad
          WHERE ad.alert_id = a.id AND ad.user_id = ?
        )
        AND (a.origin_node IS NULL OR EXISTS (
          SELECT 1 FROM alert_subscriptions s
          JOIN federation_nodes n ON n.node_name = s.source_node AND n.status = 'active'
          JOIN json_each(s.categories) c ON c.value = a.category
          WHERE s.source_node = a.origin_node AND s.status = 'active'
        ))
      ORDER BY
        CASE a.priority WHEN 'critical' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END,
        a.start_time DESC
    `).all(now, now, userId);

    return alerts.map(a => ({
      id: a.id,
      title: a.title,
      content: a.content,
      priority: a.priority,
      category: a.category,
      scope: a.scope,
      startTime: a.start_time,
      endTime: a.end_time,
      createdBy: a.created_by,
      createdAt: a.created_at,
      originNode: a.origin_node,
      originAlertId: a.origin_alert_id,
    }));
  }

  getAllAlerts({ limit = 50, offset = 0, status = 'all' } = {}) {
    const now = new Date().toISOString();

    let query = 'SELECT * FROM alerts';
    const params = [];

    if (status === 'active') {
      query += ' WHERE start_time <= ? AND end_time >= ?';
      params.push(now, now);
    } else if (status === 'scheduled') {
      query += ' WHERE start_time > ?';
      params.push(now);
    } else if (status === 'expired') {
      query += ' WHERE end_time < ?';
      params.push(now);
    }

    query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const alerts = this.db.prepare(query).all(...params);

    return alerts.map(a => ({
      id: a.id,
      title: a.title,
      content: a.content,
      priority: a.priority,
      category: a.category,
      scope: a.scope,
      startTime: a.start_time,
      endTime: a.end_time,
      createdBy: a.created_by,
      createdAt: a.created_at,
      updatedAt: a.updated_at,
      originNode: a.origin_node,
      originAlertId: a.origin_alert_id,
    }));
  }

  dismissAlert(alertId, userId) {
    const now = new Date().toISOString();

    // Check if already dismissed
    const existing = this.db.prepare('SELECT 1 FROM alert_dismissals WHERE alert_id = ? AND user_id = ?').get(alertId, userId);
    if (existing) return true;

    this.db.prepare(`
      INSERT INTO alert_dismissals (alert_id, user_id, dismissed_at) VALUES (?, ?, ?)
    `).run(alertId, userId, now);

    return true;
  }

  hasUserDismissedAlert(alertId, userId) {
    const row = this.db.prepare('SELECT 1 FROM alert_dismissals WHERE alert_id = ? AND user_id = ?').get(alertId, userId);
    return !!row;
  }

  cleanupExpiredAlerts(daysOld = 30) {
    const cutoff = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000).toISOString();

    const result = this.db.prepare(`
      DELETE FROM alerts WHERE end_time < ?
    `).run(cutoff);

    return result.changes;
  }

  // ============ Alert Subscription Methods (v1.16.0) ============

  createAlertSubscription({ sourceNode, categories, createdBy }) {
    const id = `alert-sub-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO alert_subscriptions (id, source_node, categories, created_by, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, sourceNode, JSON.stringify(categories), createdBy, now);

    return this.getAlertSubscription(id);
  }

  getAlertSubscription(subscriptionId) {
    const sub = this.db.prepare('SELECT * FROM alert_subscriptions WHERE id = ?').get(subscriptionId);
    if (!sub) return null;

    return {
      id: sub.id,
      sourceNode: sub.source_node,
      categories: JSON.parse(sub.categories || '[]'),
      status: sub.status,
      createdBy: sub.created_by,
      createdAt: sub.created_at,
      updatedAt: sub.updated_at,
    };
  }

  getAlertSubscriptionByNode(sourceNode) {
    const sub = this.db.prepare('SELECT * FROM alert_subscriptions WHERE source_node = ?').get(sourceNode);
    return sub ? this.getAlertSubscription(sub.id) : null;
  }

  updateAlertSubscription(subscriptionId, updates) {
    const now = new Date().toISOString();
    const sub = this.getAlertSubscription(subscriptionId);
    if (!sub) return null;

    const newValues = {
      categories: updates.categories !== undefined ? updates.categories : sub.categories,
      status: updates.status !== undefined ? updates.status : sub.status,
    };

    this.db.prepare(`
      UPDATE alert_subscriptions SET categories = ?, status = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(newValues.categories), newValues.status, now, subscriptionId);

    return this.getAlertSubscription(subscriptionId);
  }

  deleteAlertSubscription(subscriptionId) {
    const sub = this.getAlertSubscription(subscriptionId);
    if (!sub) return false;

    // What came through it goes too: that server no longer tells us when one
    // is changed or withdrawn (v2.185.13, review F-02).
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM alerts WHERE origin_node = ?').run(sub.sourceNode);
      this.db.prepare('DELETE FROM alert_subscriptions WHERE id = ?').run(subscriptionId);
    })();
    return true;
  }

  getAllAlertSubscriptions() {
    const subs = this.db.prepare('SELECT * FROM alert_subscriptions ORDER BY created_at DESC').all();

    return subs.map(sub => ({
      id: sub.id,
      sourceNode: sub.source_node,
      categories: JSON.parse(sub.categories || '[]'),
      status: sub.status,
      createdBy: sub.created_by,
      createdAt: sub.created_at,
      updatedAt: sub.updated_at,
    }));
  }

  // ============ Alert Subscriber Methods (inbound federation) ============

  addAlertSubscriber(subscriberNode, categories) {
    const id = `alert-subscriber-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();

    // Use INSERT OR REPLACE to handle duplicates
    this.db.prepare(`
      INSERT OR REPLACE INTO alert_subscribers (id, subscriber_node, categories, created_at, updated_at)
      VALUES (
        COALESCE((SELECT id FROM alert_subscribers WHERE subscriber_node = ?), ?),
        ?,
        ?,
        COALESCE((SELECT created_at FROM alert_subscribers WHERE subscriber_node = ?), ?),
        ?
      )
    `).run(subscriberNode, id, subscriberNode, JSON.stringify(categories), subscriberNode, now, now);

    return this.getAlertSubscriberByNode(subscriberNode);
  }

  getAlertSubscriberByNode(subscriberNode) {
    const sub = this.db.prepare('SELECT * FROM alert_subscribers WHERE subscriber_node = ?').get(subscriberNode);
    if (!sub) return null;

    return {
      id: sub.id,
      subscriberNode: sub.subscriber_node,
      categories: JSON.parse(sub.categories || '[]'),
      createdAt: sub.created_at,
      updatedAt: sub.updated_at,
    };
  }

  removeAlertSubscriber(subscriberNode) {
    const result = this.db.prepare('DELETE FROM alert_subscribers WHERE subscriber_node = ?').run(subscriberNode);
    return result.changes > 0;
  }

  getAlertSubscribers() {
    const subs = this.db.prepare('SELECT * FROM alert_subscribers ORDER BY created_at DESC').all();

    return subs.map(sub => ({
      id: sub.id,
      subscriberNode: sub.subscriber_node,
      categories: JSON.parse(sub.categories || '[]'),
      createdAt: sub.created_at,
      updatedAt: sub.updated_at,
    }));
  }

  getSubscribersForCategory(category) {
    // Get all subscribers whose categories array includes this category
    const allSubscribers = this.getAlertSubscribers();
    return allSubscribers.filter(sub => sub.categories.includes(category));
  }

  // ============ Session Management (v1.18.0, updated v2.16.0 for privacy) ============

  // Create a new session
  // deviceInfo and ipAddress should be pre-anonymized by caller (v2.16.0)
  createSession({ userId, tokenHash, deviceInfo, ipAddress, expiresAt, createdAt, familyId = null }) {
    const id = `sess-${uuidv4()}`;
    const timestamp = createdAt || new Date().toISOString();

    this.db.prepare(`
      INSERT INTO user_sessions (id, user_id, token_hash, device_info, ip_address, created_at, last_active, expires_at, family_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, userId, tokenHash, deviceInfo || 'Unknown', ipAddress || 'Unknown', timestamp, timestamp, expiresAt, familyId);

    return { id, userId, tokenHash, deviceInfo, ipAddress, createdAt: timestamp, lastActive: timestamp, expiresAt, revoked: false };
  }

  // Get session by token hash
  getSessionByTokenHash(tokenHash) {
    const row = this.db.prepare(`
      SELECT * FROM user_sessions WHERE token_hash = ?
    `).get(tokenHash);

    if (!row) return null;

    return {
      id: row.id,
      userId: row.user_id,
      tokenHash: row.token_hash,
      deviceInfo: row.device_info,
      ipAddress: row.ip_address,
      createdAt: row.created_at,
      lastActive: row.last_active,
      expiresAt: row.expires_at,
      revoked: row.revoked === 1,
      revokedAt: row.revoked_at,
      familyId: row.family_id || null
    };
  }

  // Get all sessions for a user
  getSessionsByUser(userId) {
    const rows = this.db.prepare(`
      SELECT * FROM user_sessions
      WHERE user_id = ? AND revoked = 0 AND expires_at > datetime('now')
      ORDER BY last_active DESC
    `).all(userId);

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      tokenHash: row.token_hash,
      deviceInfo: row.device_info,
      ipAddress: row.ip_address,
      createdAt: row.created_at,
      lastActive: row.last_active,
      expiresAt: row.expires_at,
      revoked: row.revoked === 1,
      revokedAt: row.revoked_at,
      familyId: row.family_id || null
    }));
  }

  // Update last_active timestamp
  updateSessionActivity(tokenHash) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE user_sessions SET last_active = ? WHERE token_hash = ?
    `).run(now, tokenHash);
  }

  // Revoke a specific session
  revokeSession(sessionId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE user_sessions SET revoked = 1, revoked_at = ? WHERE id = ?
    `).run(now, sessionId);
    return result.changes > 0;
  }

  // Revoke session by token hash
  revokeSessionByTokenHash(tokenHash) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE user_sessions SET revoked = 1, revoked_at = ? WHERE token_hash = ?
    `).run(now, tokenHash);
    return result.changes > 0;
  }

  // Revoke all sessions for a user except one
  // The access sessions of one login (v2.146.1).
  revokeFamilySessions(userId, familyId) {
    return this.db.prepare(`
      UPDATE user_sessions SET revoked = 1, revoked_at = ?
      WHERE user_id = ? AND family_id = ? AND revoked = 0
    `).run(new Date().toISOString(), userId, familyId).changes;
  }

  revokeAllUserSessions(userId, exceptSessionId = null) {
    const now = new Date().toISOString();
    if (exceptSessionId) {
      const result = this.db.prepare(`
        UPDATE user_sessions SET revoked = 1, revoked_at = ?
        WHERE user_id = ? AND id != ? AND revoked = 0
      `).run(now, userId, exceptSessionId);
      return result.changes;
    } else {
      const result = this.db.prepare(`
        UPDATE user_sessions SET revoked = 1, revoked_at = ?
        WHERE user_id = ? AND revoked = 0
      `).run(now, userId);
      return result.changes;
    }
  }

  /**
   * End one login at sign-out, all or nothing (CORTEX-SEC-003): the access
   * session presented, the other access sessions of its refresh family, and
   * the family's refresh tokens, in one transaction. A failure in any part
   * rolls back every part, so a retry finds the login whole and finishes it;
   * the route then answers 503 instead of a success it couldn't deliver.
   * Already-revoked rows count as revoked (sign-out is idempotent).
   * `tokenHash` is null when access sessions aren't tracked; `familyId` is
   * null for legacy and "this session only" tokens.
   */
  revokeLogin({ userId, tokenHash = null, familyId = null, reason = 'logout' }) {
    return this.db.transaction(() => ({
      session: tokenHash ? this.revokeSessionByTokenHash(tokenHash) : false,
      familySessions: familyId ? this.revokeFamilySessions(userId, familyId) : 0,
      refreshTokens: familyId ? this.revokeRefreshFamily(familyId, reason) : 0,
    }))();
  }

  /**
   * "Sign out my other devices": every access session but the current one,
   * and every refresh token outside the current login, in one transaction.
   * Revoking only access sessions left the other devices' refresh tokens
   * working, and their next refresh signed them straight back in (batch 2).
   */
  revokeOtherLogins(userId, { exceptSessionId = null, exceptFamilyId = null, reason = 'signed-out-elsewhere' } = {}) {
    return this.db.transaction(() => ({
      sessions: this.revokeAllUserSessions(userId, exceptSessionId),
      refreshTokens: this.revokeAllRefreshTokensForUser(userId, reason, exceptFamilyId),
    }))();
  }

  /**
   * Sign one other device out: its access session and, when that device's
   * login has a refresh family that isn't the caller's own, the whole family.
   */
  revokeLoginBySession(userId, sessionId, { familyId = null, reason = 'signed-out-elsewhere' } = {}) {
    return this.db.transaction(() => ({
      session: this.revokeSession(sessionId),
      familySessions: familyId ? this.revokeFamilySessions(userId, familyId) : 0,
      refreshTokens: familyId ? this.revokeRefreshFamily(familyId, reason) : 0,
    }))();
  }

  /**
   * Every login an account has: all access sessions and all refresh tokens,
   * in one transaction (batch 2B). Used by an administrator's Force Logout and
   * when a cross-port person's standing is withdrawn. All or nothing, so a
   * failure leaves nothing half-done for the caller to report as done.
   */
  revokeAllLogins(userId, reason = 'revoked') {
    return this.db.transaction(() => ({
      sessions: this.revokeAllUserSessions(userId),
      refreshTokens: this.revokeAllRefreshTokensForUser(userId, reason),
    }))();
  }

  /**
   * Run `fn` as one transaction that takes the write lock first (batch 2B).
   * Credential issuance runs its final authorisation check and its writes in
   * here, so a revocation committed by any connection lands either wholly
   * before the check (and is seen) or wholly after the writes (and covers
   * them). Nested calls become savepoints of the outer transaction.
   */
  atomically(fn) {
    if (this.db.inTransaction) return this.db.transaction(fn)();
    return this.db.transaction(fn).immediate();
  }

  /**
   * Whether a login still holds anything usable (batch 2B): an unrevoked,
   * unexpired refresh token in the family, or an unrevoked, unexpired access
   * session carrying it. Used to tell a sign-out that already happened from
   * one that didn't.
   */
  loginHasLiveCredentials(userId, familyId) {
    const now = new Date().toISOString();
    const refresh = this.db.prepare(`
      SELECT 1 FROM refresh_tokens
      WHERE user_id = ? AND family_id = ? AND revoked_at IS NULL AND expires_at > ?
        AND (absolute_expires_at IS NULL OR absolute_expires_at > ?)
      LIMIT 1
    `).get(userId, familyId, now, now);
    if (refresh) return true;
    const session = this.db.prepare(`
      SELECT 1 FROM user_sessions
      WHERE user_id = ? AND family_id = ? AND revoked = 0 AND expires_at > ?
      LIMIT 1
    `).get(userId, familyId, now);
    return !!session;
  }

  /**
   * Give a family-less access session a lineage (batch 2B). A legacy token
   * renewed through /api/auth/renew shares the lineage with its replacement,
   * so signing out or revoking either one reaches both.
   */
  setSessionFamily(tokenHash, familyId) {
    return this.db.prepare(
      'UPDATE user_sessions SET family_id = ? WHERE token_hash = ? AND family_id IS NULL'
    ).run(familyId, tokenHash).changes;
  }

  /**
   * The lineage an access session belongs to, as stored (batch 2D). Gives the
   * session `proposed` only if it has none yet, then returns whatever the row
   * now holds: the value a concurrent renewal already wrote, if one did. Call
   * inside the issuing transaction and mint only against the returned value,
   * so two renewals of one login can never start two lineages. Null when the
   * session row does not exist.
   */
  adoptSessionLineage(tokenHash, proposed) {
    this.db.prepare(
      'UPDATE user_sessions SET family_id = ? WHERE token_hash = ? AND family_id IS NULL'
    ).run(proposed, tokenHash);
    const row = this.db.prepare('SELECT family_id FROM user_sessions WHERE token_hash = ?').get(tokenHash);
    return row?.family_id || null;
  }

  // Cleanup expired and old revoked sessions
  cleanupExpiredSessions() {
    // Delete sessions that are either:
    // 1. Expired, more than 2 hours ago: /api/auth/reauth takes one that
    //    expired within the hour, and needs its row (v2.185.3)
    // 2. Revoked more than 7 days ago
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db.prepare(`
      DELETE FROM user_sessions
      WHERE expires_at < ?
         OR (revoked = 1 AND revoked_at < ?)
    `).run(new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), sevenDaysAgo);
    return result.changes;
  }

  /**
   * Cleanup sessions older than maxAgeDays (v2.16.0 privacy hardening)
   * Enforces maximum session age regardless of expiry time
   * @param {number} maxAgeDays - Maximum age in days (default: 30)
   * @returns {number} Number of sessions deleted
   */
  cleanupOldSessions(maxAgeDays = 30) {
    const cutoffDate = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db.prepare(`
      DELETE FROM user_sessions
      WHERE created_at < ?
    `).run(cutoffDate);
    return result.changes;
  }

  // Check if session table exists (for graceful degradation)
  hasSessionTable() {
    try {
      const row = this.db.prepare(`
        SELECT name FROM sqlite_master WHERE type='table' AND name='user_sessions'
      `).get();
      return !!row;
    } catch {
      return false;
    }
  }

  /**
   * Cleanup activity log entries older than retentionDays (v2.16.0 privacy hardening)
   * @param {number} retentionDays - Maximum age in days (default: 30)
   * @returns {number} Number of entries deleted
   */
  cleanupOldActivityLogs(retentionDays = 30) {
    const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db.prepare(`
      DELETE FROM activity_log
      WHERE created_at < ?
    `).run(cutoffDate);
    return result.changes;
  }

  /**
   * Cleanup expired pending contact requests (v2.38.0)
   * @param {number} expiryDays - Max age in days before expiry
   * @returns {{ count: number, expired: Array<{ id: string, from_user_id: string, to_user_handle: string }> }}
   */
  cleanupExpiredContactRequests(expiryDays = 7) {
    const cutoffDate = new Date(Date.now() - expiryDays * 24 * 60 * 60 * 1000).toISOString();
    const expired = this.db.prepare(`
      SELECT cr.id, cr.from_user_id, u.handle as to_user_handle
      FROM contact_requests cr
      JOIN users u ON cr.to_user_id = u.id
      WHERE cr.status = 'pending' AND cr.created_at < ?
    `).all(cutoffDate);

    if (expired.length > 0) {
      const ids = expired.map(r => r.id);
      this.db.prepare(`
        DELETE FROM contact_requests
        WHERE id IN (${ids.map(() => '?').join(',')})
      `).run(...ids);
    }

    return { count: expired.length, expired };
  }

  /**
   * Cleanup expired pending crew invitations (v2.38.0)
   * @param {number} expiryDays - Max age in days before expiry
   * @returns {{ count: number, expired: Array<{ id: string, invited_by: string, crew_name: string }> }}
   */
  cleanupExpiredCrewInvitations(expiryDays = 7) {
    const cutoffDate = new Date(Date.now() - expiryDays * 24 * 60 * 60 * 1000).toISOString();
    const expired = this.db.prepare(`
      SELECT ci.id, ci.invited_by, ci.crew_id, c.name as crew_name, c.auto_named
      FROM crew_invitations ci
      JOIN crews c ON ci.crew_id = c.id
      WHERE ci.status = 'pending' AND ci.created_at < ?
    `).all(cutoffDate).map(r => ({ id: r.id, invited_by: r.invited_by, crew_name: r.auto_named ? this.groupLabel(r.crew_id) : r.crew_name }));

    if (expired.length > 0) {
      const ids = expired.map(r => r.id);
      this.db.prepare(`
        DELETE FROM crew_invitations
        WHERE id IN (${ids.map(() => '?').join(',')})
      `).run(...ids);
    }

    return { count: expired.length, expired };
  }

  // ============ User Data Export (v1.18.0 GDPR Compliance) ============

  exportUserData(userId) {
    const user = this.findUserById(userId);
    if (!user) return null;

    // Compile all user data
    const exportData = {
      exportedAt: new Date().toISOString(),
      profile: {
        id: user.id,
        handle: user.handle,
        email: user.email,
        displayName: user.displayName,
        avatar: user.avatar,
        avatarUrl: user.avatarUrl,
        bio: user.bio,
        status: user.status,
        isAdmin: user.isAdmin,
        preferences: { ...user.preferences, ghostPinHash: undefined }, // the PIN is a secret, not data about them
        createdAt: user.createdAt,
        lastHandleChange: user.lastHandleChange,
        handleHistory: user.handleHistory || [],
      },
      contacts: this.db.prepare(`
        SELECT c.*, u.handle, u.display_name
        FROM contacts c
        LEFT JOIN users u ON c.contact_id = u.id
        WHERE c.user_id = ?
      `).all(userId),
      pings: this.db.prepare(`
        SELECT d.*, w.title as wave_name
        FROM pings d
        LEFT JOIN waves w ON d.wave_id = w.id
        WHERE d.author_id = ?
        ORDER BY d.created_at DESC
      `).all(userId),
      waveParticipation: this.db.prepare(`
        SELECT w.id, w.title, w.privacy, w.created_at, wp.archived
        FROM wave_participants wp
        JOIN waves w ON wp.wave_id = w.id
        WHERE wp.user_id = ?
        ORDER BY w.created_at DESC
      `).all(userId),
      groupMemberships: this.db.prepare(`
        SELECT g.id, g.name, g.auto_named, g.description, gm.role, gm.joined_at
        FROM crew_members gm
        JOIN crews g ON gm.crew_id = g.id
        WHERE gm.user_id = ?
      `).all(userId).map(({ auto_named, ...g }) => ({ ...g, name: auto_named ? this.groupLabel(g.id) : g.name })),
      sentContactRequests: this.db.prepare(`
        SELECT cr.*, u.handle as to_handle
        FROM contact_requests cr
        LEFT JOIN users u ON cr.to_user_id = u.id
        WHERE cr.from_user_id = ?
      `).all(userId),
      receivedContactRequests: this.db.prepare(`
        SELECT cr.*, u.handle as from_handle
        FROM contact_requests cr
        LEFT JOIN users u ON cr.from_user_id = u.id
        WHERE cr.to_user_id = ?
      `).all(userId),
      handleRequests: this.db.prepare(`
        SELECT * FROM handle_requests WHERE user_id = ?
        ORDER BY created_at DESC
      `).all(userId),
      blockedUsers: this.db.prepare(`
        SELECT b.*, u.handle
        FROM blocks b
        LEFT JOIN users u ON b.blocked_user_id = u.id
        WHERE b.user_id = ?
      `).all(userId),
      remoteBlockedUsers: this.db.prepare(`
        SELECT node_name, handle, blocked_at FROM remote_blocks WHERE user_id = ?
      `).all(userId),
      mutedUsers: this.db.prepare(`
        SELECT m.*, u.handle
        FROM mutes m
        LEFT JOIN users u ON m.muted_user_id = u.id
        WHERE m.user_id = ?
      `).all(userId),
      remoteMutedUsers: this.db.prepare(`
        SELECT node_name, handle, muted_at FROM remote_mutes WHERE user_id = ?
      `).all(userId),
    };

    // Try to get sessions if table exists
    try {
      if (this.hasSessionTable()) {
        exportData.sessions = this.db.prepare(`
          SELECT id, device_info, ip_address, created_at, last_active, expires_at, revoked, revoked_at
          FROM user_sessions WHERE user_id = ?
          ORDER BY created_at DESC
        `).all(userId);
      }
    } catch { /* Session table may not exist */ }

    // Try to get notifications if table exists
    try {
      exportData.notifications = this.db.prepare(`
        SELECT * FROM notifications WHERE user_id = ?
        ORDER BY created_at DESC LIMIT 100
      `).all(userId);
    } catch { /* Table may not exist */ }

    // Try to get push subscriptions if table exists
    try {
      exportData.pushSubscriptions = this.db.prepare(`
        SELECT id, endpoint, created_at FROM push_subscriptions WHERE user_id = ?
      `).all(userId);
    } catch { /* Table may not exist */ }

    // Try to get activity log if table exists
    try {
      exportData.activityLog = this.db.prepare(`
        SELECT action, target_type, target_id, metadata, created_at
        FROM activity_log WHERE user_id = ?
        ORDER BY created_at DESC LIMIT 500
      `).all(userId);
    } catch { /* Table may not exist */ }

    // v2.159.0: their dice rolls and character sheets (an encrypted sheet as
    // the ciphertext stored; the device that holds the wave key can export it readable).
    exportData.diceRolls = this.db.prepare('SELECT * FROM dice_rolls WHERE roller_id = ? ORDER BY created_at DESC LIMIT 1000')
      .all(userId).map(r => this.diceRollFromRow(r));
    exportData.characterSheets = this.db.prepare('SELECT * FROM character_sheets WHERE owner_id = ? ORDER BY created_at')
      .all(userId).map(r => this.sheetFromRow(r));

    return exportData;
  }

  // ============ Account Deletion (v1.18.0 GDPR Compliance) ============

  // Get or create system user for orphaned content
  getOrCreateDeletedUser() {
    const DELETED_USER_ID = 'system-deleted-user';

    // Check if already exists
    const existing = this.db.prepare('SELECT id FROM users WHERE id = ?').get(DELETED_USER_ID);
    if (existing) return DELETED_USER_ID;

    // Create the system user (cannot login - invalid password hash)
    try {
      this.db.prepare(`
        INSERT INTO users (id, handle, email, password_hash, display_name, status, is_admin, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        DELETED_USER_ID,
        'deleted',
        'deleted@system.local',
        'INVALID_CANNOT_LOGIN',
        '[Deleted User]',
        'offline',
        0,
        new Date().toISOString()
      );
      return DELETED_USER_ID;
    } catch (err) {
      // Handle might already exist, try with unique handle
      this.db.prepare(`
        INSERT INTO users (id, handle, email, password_hash, display_name, status, is_admin, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        DELETED_USER_ID,
        'deleted_user',
        'deleted@system.local',
        'INVALID_CANNOT_LOGIN',
        '[Deleted User]',
        'offline',
        0,
        new Date().toISOString()
      );
      return DELETED_USER_ID;
    }
  }

  deleteUserAccount(userId) {
    const user = this.findUserById(userId);
    if (!user) return { success: false, error: 'User not found' };

    // Get or create deleted user for orphaned content
    const deletedUserId = this.getOrCreateDeletedUser();

    // Use transaction for atomic deletion
    const deleteTransaction = this.db.transaction(() => {
      // 1. Revoke all sessions
      try {
        if (this.hasSessionTable()) {
          this.db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(userId);
        }
      } catch { /* Session table may not exist */ }

      // 2. Delete push subscriptions
      try {
        this.db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(userId);
      } catch { /* Table may not exist */ }

      // 3. Delete MFA settings
      try {
        this.db.prepare('DELETE FROM mfa_totp WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM mfa_email WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM mfa_challenges WHERE user_id = ?').run(userId);
      } catch { /* MFA tables may not exist */ }

      // 4. Delete password reset tokens
      try {
        this.db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);
      } catch { /* Table may not exist */ }

      // Unconfirmed replacements (v2.146.1). Keyed by subject with no foreign
      // key, because a subject can be a bot, so nothing cascades them.
      try {
        this.db.prepare('DELETE FROM credential_handovers WHERE subject_id = ?').run(userId);
      } catch { /* Table may not exist */ }

      // 5. Delete notifications
      try {
        this.db.prepare('DELETE FROM notifications WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM notification_preferences WHERE user_id = ?').run(userId);
      } catch { /* Tables may not exist */ }

      // 6. Delete alert subscriptions/dismissals
      try {
        this.db.prepare('DELETE FROM alert_subscriptions WHERE user_id = ?').run(userId);
        this.db.prepare('DELETE FROM alert_dismissals WHERE user_id = ?').run(userId);
      } catch { /* Tables may not exist */ }

      // 6b. Profile picture and profile videos (v2.141.0). They are unbound
      //     uploads, readable by anyone with the link, so the cascades below
      //     never reached them and they stayed at their old addresses. The
      //     profile wave goes whoever else is in it: it is this person's
      //     profile, not a conversation. Each file is tombstoned, which makes
      //     /uploads and /api/media refuse it at once and queues it for the
      //     attachment sweep, the same as a deleted wave's files.
      this.forgetProfileFiles(user);

      // 6c. Encrypted waves whose key they held (v2.143.0). Their key rows go
      //     with the account, but their devices still hold the keys, so each
      //     wave needs a new one. Marked here, before the cascade hides it.
      for (const { wave_id } of this.db.prepare(`
        SELECT DISTINCT wek.wave_id FROM wave_encryption_keys wek JOIN waves w ON w.id = wek.wave_id
         WHERE wek.user_id = ? AND w.encrypted != 0
      `).all(userId)) this.markWaveRekeyNeeded(wave_id);

      // 7. Handle waves - delete empty ones, transfer ownership for others
      const wavesCreated = this.db.prepare(`
        SELECT w.id FROM waves w WHERE w.created_by = ?
      `).all(userId);

      for (const wave of wavesCreated) {
        // Get other participants (excluding the user being deleted)
        const otherParticipant = this.db.prepare(`
          SELECT user_id FROM wave_participants
          WHERE wave_id = ? AND user_id != ?
          LIMIT 1
        `).get(wave.id, userId);

        if (!otherParticipant) {
          // Delete wave and all its pings (sole participant)
          this.db.prepare('DELETE FROM pings WHERE wave_id = ?').run(wave.id);
          this.db.prepare('DELETE FROM wave_participants WHERE wave_id = ?').run(wave.id);
          this.db.prepare('DELETE FROM waves WHERE id = ?').run(wave.id);
        } else {
          // Transfer ownership to another participant
          this.db.prepare('UPDATE waves SET created_by = ? WHERE id = ?').run(otherParticipant.user_id, wave.id);
        }
      }

      // 8. Remove user from wave participants
      this.db.prepare('DELETE FROM wave_participants WHERE user_id = ?').run(userId);

      // 9. Orphan pings (transfer to deleted user, keep content)
      this.db.prepare('UPDATE pings SET author_id = ? WHERE author_id = ?').run(deletedUserId, userId);

      // 10. Handle groups - delete empty ones, orphan others
      const groupsCreated = this.db.prepare(`
        SELECT g.id FROM crews g WHERE g.created_by = ?
      `).all(userId);

      for (const group of groupsCreated) {
        const memberCount = this.db.prepare(`
          SELECT COUNT(*) as count FROM crew_members WHERE crew_id = ?
        `).get(group.id)?.count || 0;

        if (memberCount <= 1) {
          // Delete group (sole member)
          this.db.prepare('DELETE FROM crew_members WHERE crew_id = ?').run(group.id);
          this.db.prepare('DELETE FROM crew_invitations WHERE crew_id = ?').run(group.id);
          this.db.prepare('DELETE FROM crews WHERE id = ?').run(group.id);
        } else {
          // Transfer to next admin or first member
          const nextAdmin = this.db.prepare(`
            SELECT user_id FROM crew_members
            WHERE crew_id = ? AND user_id != ? AND role = 'admin'
            LIMIT 1
          `).get(group.id, userId);

          // v2.88.0 — with a moderator tier in play, succession runs
          // admin → moderator → anyone, rather than admin → whoever is first.
          const newOwner = nextAdmin?.user_id || this.db.prepare(`
            SELECT user_id FROM crew_members
            WHERE crew_id = ? AND user_id != ?
            ORDER BY CASE role WHEN 'moderator' THEN 0 ELSE 1 END, joined_at
            LIMIT 1
          `).get(group.id, userId)?.user_id;

          if (newOwner) {
            this.db.prepare('UPDATE crews SET created_by = ? WHERE id = ?').run(newOwner, group.id);
            // Make sure new owner is admin
            this.db.prepare(`
              UPDATE crew_members SET role = 'admin'
              WHERE crew_id = ? AND user_id = ?
            `).run(group.id, newOwner);
          }
        }
      }

      // 11. Remove user from group members
      this.db.prepare('DELETE FROM crew_members WHERE user_id = ?').run(userId);

      // 12. Delete contacts
      this.db.prepare('DELETE FROM contacts WHERE user_id = ? OR contact_id = ?').run(userId, userId);

      // 13. Delete contact requests
      this.db.prepare('DELETE FROM contact_requests WHERE from_user_id = ? OR to_user_id = ?').run(userId, userId);

      // 14. Delete group invitations
      this.db.prepare('DELETE FROM crew_invitations WHERE invited_by = ? OR invited_user_id = ?').run(userId, userId);

      // 15. Delete blocks and mutes
      this.db.prepare('DELETE FROM blocks WHERE user_id = ? OR blocked_user_id = ?').run(userId, userId);
      this.db.prepare('DELETE FROM mutes WHERE user_id = ? OR muted_user_id = ?').run(userId, userId);

      // 16. Delete handle requests
      this.db.prepare('DELETE FROM handle_requests WHERE user_id = ?').run(userId);

      // 17. Update activity log (set user_id to null, keep records)
      try {
        this.db.prepare('UPDATE activity_log SET user_id = NULL WHERE user_id = ?').run(userId);
      } catch { /* Table may not exist */ }

      // 18. Delete reports by user (but keep reports about user for admin review)
      try {
        this.db.prepare('UPDATE reports SET reporter_id = NULL WHERE reporter_id = ?').run(userId);
      } catch { /* Table may not exist */ }

      // 19. The avatar and profile video files: step 6b.

      // 20. Clear every remaining reference the database will not clear itself.
      //
      //     With enforcement ON (v2.105.1) this list only needs to cover the
      //     `ON DELETE NO ACTION` foreign keys — SQLite performs the CASCADEs
      //     and SET NULLs on its own, and gets them right, which a hand-written
      //     list demonstrably did not. Anything missed here now FAILS the
      //     deletion loudly instead of leaving a row pointing at nobody.
      //
      //     Each in its own try/catch so one missing table doesn't skip the rest.
      const fkCleanups = [
        ['UPDATE waves SET profile_owner_id = NULL WHERE profile_owner_id = ?', [userId]],
        ['UPDATE warnings SET issued_by = ? WHERE issued_by = ?', [deletedUserId, userId]],
        ['UPDATE reports SET resolved_by = NULL WHERE resolved_by = ?', [userId]],
        ['UPDATE handle_requests SET processed_by = NULL WHERE processed_by = ?', [userId]],
        ['UPDATE moderation_log SET admin_id = ? WHERE admin_id = ?', [deletedUserId, userId]],
        ['UPDATE moderation_appeals SET reviewed_by = NULL WHERE reviewed_by = ?', [userId]],
        ['UPDATE federation_nodes SET added_by = NULL WHERE added_by = ?', [userId]],
        ['UPDATE alerts SET created_by = NULL WHERE created_by = ?', [userId]],
        ['UPDATE alert_subscriptions SET created_by = NULL WHERE created_by = ?', [userId]],
        ['UPDATE bot_permissions SET granted_by = ? WHERE granted_by = ?', [deletedUserId, userId]],
        ['UPDATE wave_webhooks SET created_by = NULL WHERE created_by = ?', [userId]],
        ['UPDATE watch_parties SET host_user_id = ? WHERE host_user_id = ?', [deletedUserId, userId]],
        ['UPDATE call_sessions SET started_by = ? WHERE started_by = ?', [deletedUserId, userId]],
        // These four were never on the list, and with enforcement off nothing
        // said so — they are NO ACTION, so they would have blocked the delete
        // had anything been checking (v2.105.1).
        ['UPDATE wave_key_requests SET granted_by = NULL WHERE granted_by = ?', [userId]],
        ['UPDATE events SET created_by = ? WHERE created_by = ?', [deletedUserId, userId]],
        ['UPDATE incoming_webhooks SET created_by = NULL WHERE created_by = ?', [userId]],
        ['UPDATE portal_waves SET added_by = NULL WHERE added_by = ?', [userId]],
        // Safety nets for steps 7/10 (transfer ownership) in case they missed any
        ['UPDATE waves SET created_by = ? WHERE created_by = ?', [deletedUserId, userId]],
        ['UPDATE crews SET created_by = ? WHERE created_by = ?', [deletedUserId, userId]],
      ];
      for (const [sql, params] of fkCleanups) {
        try { this.db.prepare(sql).run(...params); } catch { /* Table may not exist */ }
      }

      // 20b. Communities. The cascades here are now performed by SQLite, but
      //      the last-owner decision is not something a foreign key can make,
      //      and `community_bans.user_id` is RESTRICT — it would block the
      //      delete outright. Both are settled here, before the user row goes.
      try {
        this.detachUserFromCommunities(userId);
      } catch (err) {
        console.error('[account deletion] Community detach failed:', err.message);
        throw err;
      }

      // 21. Finally, delete the user
      this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);

      return { success: true, deletedUserId: userId, handle: user.handle };
    });

    // Foreign keys stay ENFORCED (v2.105.1).
    //
    // They used to be switched off around this transaction, so that the manual
    // cleanup below could run in whatever order it liked. The price was that
    // every `ON DELETE CASCADE` in the schema became advisory: the cleanup list
    // had to name each table by hand, it was written once and never revisited,
    // and by the time anyone looked it was missing forty of them. What survived
    // a deletion included the account's **encrypted E2EE private key**, its
    // recovery blob, its known devices and its stored Plex credentials — and
    // two such rows were found in production, belonging to a user who had
    // deleted their account.
    //
    // With enforcement on, the database performs its own cascades and refuses
    // the delete if anything is still pointing at the row. A missed reference
    // is now a failed deletion the user can report, rather than silent residue
    // nobody sees. That is the right way round: this is the code path that
    // implements "delete my account", and it should be incapable of quietly
    // keeping things.
    //
    // PRAGMA foreign_keys is a no-op inside a transaction, so the setting has
    // to be established before BEGIN. better-sqlite3 is synchronous, so there
    // is no interleaving to worry about.
    this.db.pragma('foreign_keys = ON');
    try {
      return deleteTransaction();
    } catch (err) {
      console.error('Account deletion error:', err);
      return { success: false, error: err.message };
    }
  }

  /**
   * The storage key behind a Cortex file URL, or null (v2.141.0). Uploads are
   * handed out as /uploads/<key> or /api/media/<file> (storage.getLocalUrl),
   * possibly absolute; anything else, or a key that could climb out of the
   * uploads directory, is not ours to delete.
   */
  storageKeyForUrl(url) {
    const m = /(?:^|\/)(uploads|api\/media)\/([^?#]+)$/.exec(String(url || ''));
    if (!m) return null;
    const key = m[1] === 'uploads' ? m[2] : `media/${m[2]}`;
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(key) || key.split('/').includes('..')) return null;
    return key;
  }

  /**
   * Delete a person's profile wave and tombstone their profile picture and
   * profile videos (v2.141.0). Runs inside deleteUserAccount's transaction.
   *
   * Only files that are theirs: the avatar URL on their own row, and the media
   * of pings they wrote in their own profile wave. An attachment row naming
   * someone else as uploader is left alone. The row of each file is removed,
   * because a tombstone is consulted only when a path has no row (an unbound
   * row would otherwise keep serving it as public).
   */
  forgetProfileFiles(user) {
    const keys = new Set();
    const avatar = this.storageKeyForUrl(user.avatarUrl);
    if (avatar) keys.add(avatar);

    const profileWaves = this.db.prepare(
      'SELECT id FROM waves WHERE is_profile_wave = 1 AND profile_owner_id = ?'
    ).all(user.id);
    const mediaOf = this.db.prepare(
      'SELECT media_url FROM pings WHERE wave_id = ? AND author_id = ? AND media_url IS NOT NULL'
    );
    for (const { id } of profileWaves) {
      for (const { media_url } of mediaOf.all(id, user.id)) {
        const key = this.storageKeyForUrl(media_url);
        if (key) keys.add(key);
      }
    }

    const ownerOf = this.db.prepare('SELECT uploaded_by FROM attachments WHERE path = ?');
    const dropRow = this.db.prepare('DELETE FROM attachments WHERE path = ?');
    const tombstone = this.db.prepare(`INSERT OR IGNORE INTO attachment_tombstones (path, queued_at) VALUES (?, datetime('now'))`);
    let files = 0;
    for (const key of keys) {
      const row = ownerOf.get(key);
      if (row && row.uploaded_by && row.uploaded_by !== user.id) continue;
      if (row) dropRow.run(key);
      tombstone.run(key);
      files++;
    }

    for (const { id } of profileWaves) {
      this.db.prepare('DELETE FROM pings WHERE wave_id = ?').run(id);
      this.db.prepare('DELETE FROM waves WHERE id = ?').run(id);
    }
    return { files, waves: profileWaves.length };
  }

  /**
   * Clear rows left behind by deletions that ran without foreign-key
   * enforcement (v2.105.1).
   *
   * Every account deleted before this release left residue: the cleanup list
   * had to name each table by hand and was missing most of them. On the
   * production node that included two rows of E2EE key material — an encrypted
   * private key and a recovery blob — belonging to someone who had asked to be
   * deleted.
   *
   * The repair involves no judgement, which is the point. For each foreign key
   * into `users(id)`:
   *
   *   ON DELETE CASCADE   the row should not exist  -> delete it
   *   ON DELETE SET NULL  the column should be null -> null it
   *   ON DELETE NO ACTION the deletion routine clears these by hand, and does
   *                       it one of two ways depending on whether the column
   *                       can be empty -> point it at the deleted-user
   *                       sentinel, or null it
   *   ON DELETE RESTRICT  the row is meant to outlive the account (a ban) and
   *                       what to do with it is a policy question -> report it
   *
   * That is exactly what the database and the deletion routine between them
   * would have done, applied late. A
   * row can only be in this state because of the bug, so there is no legitimate
   * case to preserve. Idempotent: the second run finds nothing.
   */
  repairOrphanedUserReferences({ dryRun = false } = {}) {
    const report = { deleted: {}, nulled: {}, reassigned: {}, needsDecision: {}, total: 0 };
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    // Created lazily, and only if something actually needs it.
    let sentinel = null;
    const deletedUser = () => (sentinel ||= this.getOrCreateDeletedUser());

    for (const table of tables) {
      if (table === 'users') continue;
      let fks;
      try { fks = this.db.pragma(`foreign_key_list("${table}")`); } catch { continue; }

      for (const fk of fks.filter(f => f.table === 'users')) {
        const orphanClause = `"${fk.from}" IS NOT NULL AND "${fk.from}" NOT IN (SELECT id FROM users)`;
        let count;
        try {
          count = this.db.prepare(`SELECT COUNT(*) AS c FROM "${table}" WHERE ${orphanClause}`).get().c;
        } catch { continue; }
        if (!count) continue;

        const key = `${table}.${fk.from}`;
        report.total += count;

        if (fk.on_delete === 'CASCADE') {
          report.deleted[key] = count;
          if (!dryRun) this.db.prepare(`DELETE FROM "${table}" WHERE ${orphanClause}`).run();
        } else if (fk.on_delete === 'SET NULL') {
          report.nulled[key] = count;
          if (!dryRun) this.db.prepare(`UPDATE "${table}" SET "${fk.from}" = NULL WHERE ${orphanClause}`).run();
        } else if (fk.on_delete === 'RESTRICT') {
          // A ban is meant to outlive the account it names. What to do with one
          // whose subject is gone is a policy question, not a repair.
          report.needsDecision[key] = count;
        } else {
          // NO ACTION. The deletion routine handles these explicitly, and the
          // rule it follows is: keep the record, move the attribution. A
          // conversation or a message must not disappear because its author
          // left, so a NOT NULL column gets the sentinel rather than a hole.
          const col = this.db.pragma(`table_info("${table}")`).find(c => c.name === fk.from);
          report.reassigned[key] = count;
          if (!dryRun) {
            if (col && col.notnull) {
              this.db.prepare(`UPDATE "${table}" SET "${fk.from}" = ? WHERE ${orphanClause}`).run(deletedUser());
            } else {
              this.db.prepare(`UPDATE "${table}" SET "${fk.from}" = NULL WHERE ${orphanClause}`).run();
            }
          }
        }
      }
    }
    return report;
  }

  /**
   * Remove a person from every Community when their account is deleted
   * (CORTEX-COMM-015).
   *
   * `deleteUserAccount` runs with `PRAGMA foreign_keys = OFF`, because the
   * manual cleanup it performs would otherwise trip constraints in the order it
   * happens to do things. The cost is that every `ON DELETE CASCADE` and
   * `ON DELETE SET NULL` the schema declares becomes a promise nobody keeps —
   * and the Community tables were never added to the manual list at all. A
   * deleted owner left behind an active membership, an owner grant and a
   * Community still pointing at them; `PRAGMA foreign_key_check` reported
   * violations in five tables.
   *
   * So this does explicitly what the disabled foreign keys would have done,
   * plus the one thing a foreign key cannot express: what happens to a
   * Community whose last owner has just deleted their account.
   *
   * That case **suspends** the Community rather than promoting someone.
   * Suspension is reversible, freezes everything for everyone, and leaves
   * memberships, roles and channels intact for a node admin to reassign.
   * Auto-promoting the next member would hand real authority to somebody who
   * never asked for it because a stranger closed their account — and in a
   * system where every other grant is deliberate, that is the wrong default.
   */
  detachUserFromCommunities(userId) {
    const result = { suspended: [], memberships: 0, bansDropped: 0 };

    // Read ownership BEFORE anything is deleted — afterwards there is no
    // membership row left to tell us what they owned.
    const ownerships = this.db.prepare(`
      SELECT m.community_id
      FROM community_memberships m
      JOIN community_membership_roles mr ON mr.membership_id = m.id
      JOIN community_roles r ON r.id = mr.role_id
      WHERE m.user_id = ? AND m.state = 'active' AND r.name = 'owner'
    `).all(userId).map(r => r.community_id);

    for (const communityId of ownerships) {
      const otherOwners = this.db.prepare(`
        SELECT COUNT(*) AS c
        FROM community_memberships m
        JOIN community_membership_roles mr ON mr.membership_id = m.id
        JOIN community_roles r ON r.id = mr.role_id
        WHERE m.community_id = ? AND m.state = 'active' AND r.name = 'owner' AND m.user_id != ?
      `).get(communityId, userId).c;
      if (otherOwners > 0) continue;

      this.db.prepare("UPDATE communities SET status = 'suspended', state_version = state_version + 1, updated_at = ? WHERE id = ? AND status = 'active'")
        .run(new Date().toISOString(), communityId);
      try {
        this.logCommunityAudit(communityId, {
          actorId: null,
          action: 'community.suspended_last_owner_deleted',
          metadata: { note: 'The only owner deleted their account. A node admin must appoint a new owner before this reopens.' },
        });
      } catch { /* audit table may predate this */ }
      result.suspended.push(communityId);
    }

    // What the cascades would have removed.
    const memberships = this.db.prepare('SELECT id FROM community_memberships WHERE user_id = ?').all(userId);
    for (const m of memberships) {
      this.db.prepare('DELETE FROM community_membership_roles WHERE membership_id = ?').run(m.id);
    }
    result.memberships = this.db.prepare('DELETE FROM community_memberships WHERE user_id = ?').run(userId).changes;

    // A ban names a user id. Once that id belongs to nobody it cannot match
    // anybody either — the same person returning gets a new account and a new
    // id, so keeping the row buys a broken foreign key and no protection. It is
    // dropped, and the Community's audit log records that it was.
    const bans = this.db.prepare('SELECT community_id FROM community_bans WHERE user_id = ?').all(userId);
    for (const ban of bans) {
      try {
        this.logCommunityAudit(ban.community_id, {
          actorId: null,
          action: 'community.ban_dropped_account_deleted',
          metadata: { note: 'The banned account was deleted. A ban keyed to a deleted identity cannot match a returning person.' },
        });
      } catch { /* audit table may predate this */ }
    }
    result.bansDropped = this.db.prepare('DELETE FROM community_bans WHERE user_id = ?').run(userId).changes;

    // What the SET NULLs would have cleared. Attribution to a deleted account
    // becomes null here, which is what each foreign key already declares.
    for (const sql of [
      'UPDATE communities SET created_by = NULL WHERE created_by = ?',
      'UPDATE channels SET created_by = NULL WHERE created_by = ?',
      'UPDATE community_memberships SET invited_by = NULL WHERE invited_by = ?',
      'UPDATE community_membership_roles SET granted_by = NULL WHERE granted_by = ?',
      'UPDATE community_invites SET created_by = NULL WHERE created_by = ?',
      'UPDATE community_bans SET banned_by = NULL WHERE banned_by = ?',
      'UPDATE community_audit_log SET actor_id = NULL WHERE actor_id = ?',
      'UPDATE community_remote_invitations SET invited_by = NULL WHERE invited_by = ?',
      'UPDATE community_remote_invitations SET bound_user_id = NULL WHERE bound_user_id = ?',
    ]) {
      try { this.db.prepare(sql).run(userId); } catch { /* table may not exist on an older node */ }
    }

    return result;
  }

  // ============ E2EE Methods (v1.19.0) ============

  // Create or update user encryption keys
  /**
   * First-time registration only (CORTEX-SEC-012): an account that has keys
   * keeps them, whoever asks. One statement, so two registrations can't both win.
   * @returns {{ userId, keyVersion }|null} null when the account already has keys
   */
  registerUserEncryptionKeys(userId, publicKey, encryptedPrivateKey, salt, { enrollmentPending = false } = {}) {
    const done = this.db.prepare(`
      INSERT INTO user_encryption_keys (user_id, public_key, encrypted_private_key, key_derivation_salt, key_version, created_at, enrollment_pending)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(user_id) DO NOTHING
    `).run(userId, publicKey, encryptedPrivateKey, salt, new Date().toISOString(), enrollmentPending ? 1 : 0);
    return done.changes === 1 ? { userId, keyVersion: 1 } : null;
  }

  // Replaces existing keys. Only for a replacement the person asked for and
  // confirmed (/e2ee/keys/rotate/confirm); first-time registration is above.
  createUserEncryptionKeys(userId, publicKey, encryptedPrivateKey, salt) {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT user_id FROM user_encryption_keys WHERE user_id = ?').get(userId);

    if (existing) {
      // Update existing keys (key rotation)
      const currentVersion = this.db.prepare('SELECT key_version FROM user_encryption_keys WHERE user_id = ?').get(userId);
      this.db.prepare(`
        UPDATE user_encryption_keys
        SET public_key = ?, encrypted_private_key = ?, key_derivation_salt = ?,
            key_version = key_version + 1, updated_at = ?
        WHERE user_id = ?
      `).run(publicKey, encryptedPrivateKey, salt, now, userId);
      return { userId, keyVersion: (currentVersion?.key_version || 0) + 1 };
    } else {
      this.db.prepare(`
        INSERT INTO user_encryption_keys (user_id, public_key, encrypted_private_key, key_derivation_salt, key_version, created_at)
        VALUES (?, ?, ?, ?, 1, ?)
      `).run(userId, publicKey, encryptedPrivateKey, salt, now);
      return { userId, keyVersion: 1 };
    }
  }

  // Get user's encryption keys (for themselves to decrypt)
  getUserEncryptionKeys(userId) {
    const row = this.db.prepare(`
      SELECT user_id, public_key, encrypted_private_key, key_derivation_salt, key_version, created_at, updated_at,
        signing_key, encrypted_signing_key, enrollment_pending
      FROM user_encryption_keys WHERE user_id = ?
    `).get(userId);

    if (!row) return null;

    return {
      userId: row.user_id,
      publicKey: row.public_key,
      encryptedPrivateKey: row.encrypted_private_key,
      keyDerivationSalt: row.key_derivation_salt,
      keyVersion: row.key_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      signingKey: row.signing_key || null,
      encryptedSigningKey: row.encrypted_signing_key || null,
      enrollmentPending: row.enrollment_pending === 1,
    };
  }

  // Get just the public key (for encrypting wave keys for other users)
  getUserPublicKey(userId) {
    const row = this.db.prepare('SELECT public_key FROM user_encryption_keys WHERE user_id = ?').get(userId);
    return row?.public_key || null;
  }

  // Check if user has E2EE set up
  hasUserEncryptionKeys(userId) {
    const row = this.db.prepare('SELECT 1 FROM user_encryption_keys WHERE user_id = ?').get(userId);
    return !!row;
  }

  // Update encrypted private key (for password changes)
  // Keeps the same public key but updates the encrypted private key and salt
  // `publicKey`: the pair the caller holds. With it the lock is stored only if
  // that is still the account's pair, in the one statement.
  // `expectedSalt` (2026-12): the salt of the lock the caller opened. With it
  // the new lock replaces only that one, in the same statement, so two
  // devices locking the same pair at once can't both think theirs stands.
  // @returns {{ success: true } | { refused: 'KEYS_CHANGED' | 'LOCK_CHANGED' }}
  updateEncryptedPrivateKey(userId, encryptedPrivateKey, salt, publicKey = null, expectedSalt = null) {
    const now = new Date().toISOString();

    const result = this.db.prepare(`
      UPDATE user_encryption_keys
      SET encrypted_private_key = ?, key_derivation_salt = ?, updated_at = ?
      WHERE user_id = ? AND (? IS NULL OR public_key = ?) AND (? IS NULL OR key_derivation_salt = ?)
    `).run(encryptedPrivateKey, salt, now, userId, publicKey, publicKey, expectedSalt, expectedSalt);

    if (result.changes === 0 && (publicKey !== null || expectedSalt !== null)) {
      const row = this.db.prepare('SELECT public_key FROM user_encryption_keys WHERE user_id = ?').get(userId);
      if (!row) throw new Error('No encryption keys found for user');
      // No longer the account's pair, or the same pair under a newer lock.
      return { refused: publicKey !== null && row.public_key !== publicKey ? 'KEYS_CHANGED' : 'LOCK_CHANGED' };
    }
    if (result.changes === 0) {
      throw new Error('No encryption keys found for user');
    }

    return { success: true };
  }

  // Create wave encryption key for a participant
  // format (v2.149.0): 1, or 2 for a key bound to its wave, version and recipient.
  // sender (v2.153.0): { userId, node } of whoever wrapped it; node null = here.
  createWaveEncryptionKey(waveId, userId, encryptedWaveKey, senderPublicKey, keyVersion = 1, userKeyId = null, format = 1, sender = null) {
    format = format === 2 ? 2 : 1;
    const senderUserId = sender?.userId || null;
    const senderNode = sender?.node || null;
    const id = uuidv4();
    const now = new Date().toISOString();

    // Check if key already exists for this version
    const existing = this.db.prepare(`
      SELECT id FROM wave_encryption_keys
      WHERE wave_id = ? AND user_id = ? AND key_version = ?
    `).get(waveId, userId, keyVersion);

    // Batch 3C (H1): never over a key someone has. Every caller checks
    // first; this keeps a new caller that forgets from replacing someone's
    // key (and so locking them out, or handing them one someone made up).
    // Their own re-wrap (replaceKeys) has its own, checked, path.
    if (existing) return existing.id;

    this.db.prepare(`
      INSERT INTO wave_encryption_keys (id, wave_id, user_id, encrypted_wave_key, sender_public_key, key_version, created_at, user_key_id, format, sender_user_id, sender_node)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, waveId, userId, encryptedWaveKey, senderPublicKey, keyVersion, now, userKeyId, format, senderUserId, senderNode);

    return id;
  }

  // Get wave key for a specific user
  getWaveKeyForUser(waveId, userId, keyVersion = null) {
    let query = `
      SELECT wek.*, wkm.current_key_version
      FROM wave_encryption_keys wek
      LEFT JOIN wave_key_metadata wkm ON wek.wave_id = wkm.wave_id
      WHERE wek.wave_id = ? AND wek.user_id = ?
    `;

    if (keyVersion !== null) {
      query += ' AND wek.key_version = ?';
      const row = this.db.prepare(query).get(waveId, userId, keyVersion);
      if (!row) return null;
      return {
        encryptedWaveKey: row.encrypted_wave_key,
        senderPublicKey: row.sender_public_key,
        keyVersion: row.key_version,
        format: row.format || 1,
        senderUserId: this.waveKeyWrapper(row),
        senderNode: row.sender_node || null,
        reported: !!row.reported_at,
        currentKeyVersion: row.current_key_version || 1
      };
    }

    // Get the current version
    query += ' ORDER BY wek.key_version DESC LIMIT 1';
    const row = this.db.prepare(query).get(waveId, userId);
    if (!row) return null;

    return {
      encryptedWaveKey: row.encrypted_wave_key,
      senderPublicKey: row.sender_public_key,
      keyVersion: row.key_version,
      format: row.format || 1,
      senderUserId: this.waveKeyWrapper(row),
      senderNode: row.sender_node || null,
      reported: !!row.reported_at,
      currentKeyVersion: row.current_key_version || 1
    };
  }

  // Get all wave keys for a user (for key rotation/history)
  getAllWaveKeysForUser(waveId, userId) {
    const rows = this.db.prepare(`
      SELECT encrypted_wave_key, sender_public_key, key_version, format, created_at, sender_user_id, sender_node, reported_at
      FROM wave_encryption_keys
      WHERE wave_id = ? AND user_id = ?
      ORDER BY key_version ASC
    `).all(waveId, userId);

    return rows.map(row => ({
      encryptedWaveKey: row.encrypted_wave_key,
      senderPublicKey: row.sender_public_key,
      keyVersion: row.key_version,
      format: row.format || 1,
      senderUserId: this.waveKeyWrapper(row),
      senderNode: row.sender_node || null,
      reported: !!row.reported_at, // v2.185.12: they can't open it
      createdAt: row.created_at
    }));
  }

  // Initialize wave key metadata
  createWaveKeyMetadata(waveId) {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT wave_id FROM wave_key_metadata WHERE wave_id = ?').get(waveId);

    if (!existing) {
      this.db.prepare(`
        INSERT INTO wave_key_metadata (wave_id, current_key_version, created_at)
        VALUES (?, 1, ?)
      `).run(waveId, now);
      this.recordKeyVersion(waveId, 1, now);
    }
    return { waveId, currentKeyVersion: 1 };
  }

  // Get current wave key version
  getWaveKeyVersion(waveId) {
    const row = this.db.prepare('SELECT current_key_version FROM wave_key_metadata WHERE wave_id = ?').get(waveId);
    return row?.current_key_version || 1;
  }

  // Rotate wave key (when participant is removed)
  rotateWaveKey(waveId, newKeyDistribution) {
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      // Increment the key version
      const existing = this.db.prepare('SELECT current_key_version FROM wave_key_metadata WHERE wave_id = ?').get(waveId);
      const newVersion = (existing?.current_key_version || 1) + 1;

      if (existing) {
        this.db.prepare(`
          UPDATE wave_key_metadata
          SET current_key_version = ?, last_rotated_at = ?, rekey_needed_at = NULL
          WHERE wave_id = ?
        `).run(newVersion, now, waveId);
      } else {
        this.db.prepare(`
          INSERT INTO wave_key_metadata (wave_id, current_key_version, created_at, last_rotated_at)
          VALUES (?, ?, ?, ?)
        `).run(waveId, newVersion, now, now);
      }

      this.recordKeyVersion(waveId, newVersion, now);

      // Insert new encrypted keys for each remaining participant
      for (const { userId, encryptedWaveKey, senderPublicKey, format, sender } of newKeyDistribution) {
        this.createWaveEncryptionKey(waveId, userId, encryptedWaveKey, senderPublicKey, newVersion, null, format, sender || null);
      }

      return { waveId, newKeyVersion: newVersion };
    })();
  }

  /**
   * A copy of a wave on another server follows its key version (v2.153.0):
   * set at acceptance and on each rotation there. Never backwards.
   */
  setWaveKeyVersion(waveId, version) {
    // Review 3C round 2: the version comes from another server; one out of
    // range changes nothing (MAX_KEY_VERSION).
    if (!validKeyVersion(version)) return false;
    const now = new Date().toISOString();
    this.db.transaction(() => {
      const before = this.db.prepare('SELECT current_key_version AS v FROM wave_key_metadata WHERE wave_id = ?').get(waveId)?.v || 0;
      this.db.prepare('INSERT OR IGNORE INTO wave_key_metadata (wave_id, current_key_version, created_at) VALUES (?, ?, ?)').run(waveId, version, now);
      this.db.prepare('UPDATE wave_key_metadata SET current_key_version = ?, last_rotated_at = ? WHERE wave_id = ? AND current_key_version < ?')
        .run(version, now, waveId, version);
      // Batch 3C: the version this copy moves to is made, here, now. Review 3C
      // round 2: only that one row, however far it moves; a version skipped
      // on the way takes the time of the next one recorded (keyVersionMadeAt),
      // which is when this copy learned of it. One row per skipped version
      // let a server name a version far ahead and make this one write rows
      // without end.
      if (version > before) this.recordKeyVersion(waveId, version, now);
    })();
    return true;
  }

  /** Batch 3C: when a key version was made here (first record wins). */
  recordKeyVersion(waveId, version, at = new Date().toISOString()) {
    this.db.prepare('INSERT OR IGNORE INTO wave_key_versions (wave_id, key_version, made_at) VALUES (?, ?, ?)').run(waveId, version, at);
  }

  /**
   * Batch 3C: when version `version` of a wave's key was made here, as ms, or
   * null if nothing says. Versions from before 3C: the earliest key row for it.
   */
  keyVersionMadeAt(waveId, version) {
    const row = this.db.prepare('SELECT made_at FROM wave_key_versions WHERE wave_id = ? AND key_version = ?').get(waveId, version);
    // Review 3C round 2, in order: its own row; the earliest key row for it
    // (a version from before 3C); else the next version recorded after it,
    // since this server had it no later than that (a version skipped on the
    // way, or one from before 3C nobody here was given). The version current
    // at the upgrade is recorded at boot from wave_key_metadata
    // (backfillKeyVersions), so that last step never reaches past it to a
    // later renewal's time. Null only when nothing at all says.
    const at = row?.made_at
      || this.db.prepare('SELECT MIN(created_at) AS t FROM wave_encryption_keys WHERE wave_id = ? AND key_version = ?').get(waveId, version)?.t
      || this.db.prepare('SELECT made_at FROM wave_key_versions WHERE wave_id = ? AND key_version > ? ORDER BY key_version LIMIT 1').get(waveId, version)?.made_at;
    const ms = at ? Date.parse(at) : NaN;
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * Review 3C round 2: each wave's current key version, as it stood before
   * 3C recorded versions, gets a row from wave_key_metadata (when it was
   * last renewed, or made). Without it a copy whose current version came
   * before the upgrade, and which holds no key row for it, had no time for
   * it at all, and the old-key check let everything through. A version
   * recorded already keeps its time (first record wins). Run at every boot;
   * it adds a row only where one is missing.
   */
  backfillKeyVersions() {
    return this.db.prepare(`
      INSERT OR IGNORE INTO wave_key_versions (wave_id, key_version, made_at)
      SELECT wave_id, current_key_version, COALESCE(last_rotated_at, created_at)
        FROM wave_key_metadata
       WHERE current_key_version IS NOT NULL AND COALESCE(last_rotated_at, created_at) IS NOT NULL
    `).run().changes;
  }

  /**
   * Review 3C round 2: someone here holds an open invitation into this wave
   * from its server, so its copy may be about to be made (accepting answers
   * the wave's server first, which can then send to the copy before it
   * exists here).
   */
  // Review 3C round 4: the key versions the encrypted pings held in a wave
  // are sealed with (ours and other servers' people's), newest first, at
  // most `limit`. Review 3C round 5: only versions 1..`current` that
  // `userId` holds no key for, left out before the limit, so held versions
  // can't fill it.
  missingKeyVersionsSealingWave(waveId, userId, current, limit) {
    return this.db.prepare(`
      SELECT v FROM (
        SELECT key_version AS v FROM pings WHERE wave_id = ? AND encrypted = 1 AND key_version IS NOT NULL
        UNION
        SELECT key_version AS v FROM remote_pings WHERE wave_id = ? AND encrypted = 1 AND key_version IS NOT NULL
      )
      WHERE typeof(v) = 'integer' AND v BETWEEN 1 AND ?
        AND v NOT IN (SELECT key_version FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version IS NOT NULL AND reported_at IS NULL)
      ORDER BY v DESC LIMIT ?
    `).all(waveId, waveId, current, waveId, userId, limit).map(r => r.v);
  }

  hasOpenFederatedInvitation(originNode, originWaveId) {
    return !!this.db.prepare('SELECT 1 FROM federated_wave_invitations WHERE origin_node = ? AND origin_wave_id = ? AND expires_at > ? LIMIT 1')
      .get(originNode, originWaveId, new Date().toISOString());
  }

  // ============ Key requests from other servers (v2.153.0) ============

  // `originRequestId` (v2.154.0): on a copy, the request as the wave's own
  // server knows it, passed on so members here can answer.
  // `originRound` (Batch 3C): on a copy, which opening of that request this
  // is (the wave's server's time for it). One no newer than the opening held
  // changes nothing and returns null: a late or repeated relay.
  upsertRemoteWaveKeyRequest(waveId, nodeName, userId, handle, versions, originRequestId = null, originRound = null, given = []) {
    const now = new Date().toISOString();
    if (!Number.isInteger(originRound)) originRound = null;
    // Review 3C: an opening already settled (the settlement may have come
    // first) is not opened again.
    if (originRequestId && originRound !== null) {
      const settled = this.db.prepare('SELECT settled_round AS r FROM relayed_key_request_settlements WHERE wave_id = ? AND origin_request_id = ?').get(waveId, originRequestId)?.r;
      if (Number.isInteger(settled) && originRound <= settled) return null;
    }
    const existing = this.db.prepare('SELECT id, origin_request_id, origin_round FROM remote_wave_key_requests WHERE wave_id = ? AND node_name = ? AND user_id = ?').get(waveId, nodeName, userId);
    if (existing) {
      if (originRound !== null && Number.isInteger(existing.origin_round) && existing.origin_request_id === originRequestId && originRound <= existing.origin_round) return null;
      this.db.prepare("UPDATE remote_wave_key_requests SET handle = ?, versions = ?, origin_request_id = ?, origin_round = ?, given = ?, status = 'pending', created_at = ?, granted_at = NULL, granted_by = NULL, round = round + 1 WHERE id = ?")
        .run(handle, JSON.stringify(versions), originRequestId, originRound, JSON.stringify(given), now, existing.id);
      return existing.id;
    }
    const id = `rkr-${uuidv4()}`;
    this.db.prepare('INSERT INTO remote_wave_key_requests (id, wave_id, node_name, user_id, handle, versions, created_at, origin_request_id, origin_round, given) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, waveId, nodeName, userId, handle, JSON.stringify(versions), now, originRequestId, originRound, JSON.stringify(given));
    return id;
  }

  /**
   * Batch 3C: which opening of a request (local or from another server) this
   * is, on the wave's server: a count, one more on every (re)opening.
   */
  waveKeyRequestRound(requestId) {
    const r = this.db.prepare('SELECT round FROM remote_wave_key_requests WHERE id = ?').get(requestId)?.round
      ?? this.db.prepare('SELECT round FROM wave_key_requests WHERE id = ?').get(requestId)?.round;
    return Number.isInteger(r) ? r : null;
  }

  // Batch 3C: only an opening no newer than the one settled (`originRound`).
  // Review 3C: the settled opening is kept, so its relay, arriving later,
  // opens nothing.
  settleRelayedWaveKeyRequests(waveId, originRequestId, originRound = null) {
    if (!Number.isInteger(originRound)) originRound = null;
    return this.db.transaction(() => {
      if (originRound !== null) {
        this.db.prepare(`INSERT INTO relayed_key_request_settlements (wave_id, origin_request_id, settled_round) VALUES (?, ?, ?)
           ON CONFLICT (wave_id, origin_request_id) DO UPDATE SET settled_round = MAX(settled_round, excluded.settled_round)`)
          .run(waveId, originRequestId, originRound);
      }
      return this.db.prepare(`UPDATE remote_wave_key_requests SET status = 'granted', granted_at = ?
         WHERE wave_id = ? AND origin_request_id = ? AND status = 'pending'
           AND (? IS NULL OR origin_round IS NULL OR origin_round <= ?)`)
        .run(new Date().toISOString(), waveId, originRequestId, originRound, originRound).changes;
    })();
  }

  setFederatedWaveServers(waveId, nodeNames) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM federated_wave_servers WHERE wave_id = ?').run(waveId);
      const add = this.db.prepare('INSERT OR IGNORE INTO federated_wave_servers (wave_id, node_name) VALUES (?, ?)');
      for (const n of nodeNames) add.run(waveId, n);
    })();
  }

  // ---- Batch 3B: lists of a wave's servers, in order ----

  /** On a wave's server: the number of the next list of its servers. */
  nextWaveServersSeq(waveId) {
    return this.db.prepare(`
      INSERT INTO wave_servers_order (wave_id, seq) VALUES (?, 1)
      ON CONFLICT (wave_id) DO UPDATE SET seq = seq + 1
      RETURNING seq
    `).get(waveId).seq;
  }

  /**
   * On a copy: may a list numbered `seq` replace the one held, and if so,
   * remember it. A list without a number (a server before 3B) applies only
   * while no numbered list has been.
   */
  /**
   * On a copy: replace the list of a wave's servers if `seq` is newer, and
   * remember `seq` with it, as one operation (review 3B: the number was kept
   * even if the list then failed to store).
   */
  replaceFederatedWaveServersIfNewer(waveId, seq, names) {
    return this.db.transaction(() => {
      if (!this.takeWaveServersSeq(waveId, seq)) return false;
      this.setFederatedWaveServers(waveId, names);
      return true;
    })();
  }

  takeWaveServersSeq(waveId, seq) {
    const held = this.db.prepare('SELECT seq FROM wave_servers_order WHERE wave_id = ?').get(waveId);
    if (!Number.isInteger(seq) || seq < 1) return !held;
    if (held && seq <= held.seq) return false;
    this.db.prepare('INSERT INTO wave_servers_order (wave_id, seq) VALUES (?, ?) ON CONFLICT (wave_id) DO UPDATE SET seq = excluded.seq').run(waveId, seq);
    return true;
  }

  markFederatedHistoryPulled(waveId) {
    this.db.prepare('INSERT OR REPLACE INTO federated_history_pulls (wave_id, pulled_at) VALUES (?, ?)').run(waveId, new Date().toISOString());
  }

  // Copies of other servers' waves never pulled in full since v2.155.0.
  copiesNeedingHistoryPull() {
    return this.db.prepare(`
      SELECT id FROM waves
      WHERE federation_state = 'participant' AND origin_node IS NOT NULL AND origin_wave_id IS NOT NULL
        AND id NOT IN (SELECT wave_id FROM federated_history_pulls)
      ORDER BY id
    `).all().map(r => r.id);
  }

  getFederatedWaveServers(waveId) {
    return this.db.prepare('SELECT node_name FROM federated_wave_servers WHERE wave_id = ?').all(waveId).map(r => r.node_name);
  }

  getRemoteWaveKeyRequest(id) {
    const r = this.db.prepare('SELECT * FROM remote_wave_key_requests WHERE id = ?').get(id);
    if (!r) return null;
    let versions = [];
    try { versions = JSON.parse(r.versions || '[]'); } catch { versions = []; }
    let given = [];
    try { given = JSON.parse(r.given || '[]'); } catch { given = []; }
    return { id: r.id, waveId: r.wave_id, nodeName: r.node_name, userId: r.user_id, handle: r.handle, versions, given, status: r.status, originRequestId: r.origin_request_id || null };
  }

  pendingRemoteWaveKeyRequests() {
    return this.db.prepare("SELECT id FROM remote_wave_key_requests WHERE status = 'pending' ORDER BY created_at").all()
      .map(r => this.getRemoteWaveKeyRequest(r.id));
  }

  settleRemoteWaveKeyRequest(id, grantedBy) {
    this.db.prepare("UPDATE remote_wave_key_requests SET status = 'granted', granted_at = ?, granted_by = ? WHERE id = ?")
      .run(new Date().toISOString(), grantedBy, id);
  }

  // Store recovery key
  createRecoveryKey(userId, encryptedPrivateKey, recoverySalt, hint = null) {
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT user_id FROM user_recovery_keys WHERE user_id = ?').get(userId);

    if (existing) {
      this.db.prepare(`
        UPDATE user_recovery_keys
        SET encrypted_private_key = ?, recovery_salt = ?, hint = ?, created_at = ?
        WHERE user_id = ?
      `).run(encryptedPrivateKey, recoverySalt, hint, now, userId);
    } else {
      this.db.prepare(`
        INSERT INTO user_recovery_keys (user_id, encrypted_private_key, recovery_salt, hint, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(userId, encryptedPrivateKey, recoverySalt, hint, now);
    }

    return { userId, hasHint: !!hint };
  }

  // Get recovery key info
  getRecoveryKeyInfo(userId) {
    const row = this.db.prepare(`
      SELECT encrypted_private_key, recovery_salt, hint, created_at
      FROM user_recovery_keys WHERE user_id = ?
    `).get(userId);

    if (!row) return null;

    return {
      encryptedPrivateKey: row.encrypted_private_key,
      recoverySalt: row.recovery_salt,
      hint: row.hint,
      createdAt: row.created_at
    };
  }

  // Get recovery hint only (for display without revealing key)
  getRecoveryHint(userId) {
    const row = this.db.prepare('SELECT hint FROM user_recovery_keys WHERE user_id = ?').get(userId);
    return row?.hint || null;
  }

  // Update/regenerate recovery key (requires existing record)
  updateRecoveryKey(userId, encryptedPrivateKey, recoverySalt) {
    const existing = this.db.prepare('SELECT user_id FROM user_recovery_keys WHERE user_id = ?').get(userId);

    if (!existing) {
      return null; // No existing recovery key to update
    }

    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE user_recovery_keys
      SET encrypted_private_key = ?, recovery_salt = ?, created_at = ?
      WHERE user_id = ?
    `).run(encryptedPrivateKey, recoverySalt, now, userId);

    return { userId, regeneratedAt: now };
  }

  // Get all participants' public keys for a wave (for key distribution)
  getWaveParticipantPublicKeys(waveId) {
    const rows = this.db.prepare(`
      SELECT wp.user_id, uek.public_key
      FROM wave_participants wp
      LEFT JOIN user_encryption_keys uek ON wp.user_id = uek.user_id
      WHERE wp.wave_id = ?
    `).all(waveId);

    return rows.map(row => ({
      userId: row.user_id,
      publicKey: row.public_key  // May be null if user hasn't set up E2EE
    }));
  }

  // ============ Key rotation and key records (v2.143.0) ============

  /** 0 = not encrypted, 1 = encrypted, 2 = encrypted, older pings still being migrated. */
  waveEncryptionState(waveId) {
    return this.db.prepare('SELECT encrypted FROM waves WHERE id = ?').get(waveId)?.encrypted || 0;
  }

  /**
   * Who wrapped this wave key. Rows from before v2.153.0 name only the public
   * key, so it's looked up among the keys people here have or had (v2.185.8):
   * a hint for the device, which checks it for itself. Null: nobody known.
   */
  waveKeyWrapper(row) {
    if (row.sender_user_id) return row.sender_user_id;
    if ((row.format || 1) !== 1 || !row.sender_public_key) return null;
    return this.db.prepare(`
      SELECT user_id FROM user_key_statements WHERE encryption_key = ?
      UNION ALL SELECT user_id FROM user_encryption_keys WHERE public_key = ? LIMIT 1
    `).get(row.sender_public_key, row.sender_public_key)?.user_id || null;
  }

  /** Is anyone's copy of the wave's current key wrapped by a key that is nobody's? (v2.185.8) */
  currentWaveKeyUntraced(waveId) {
    return !!this.db.prepare(`
      SELECT 1 FROM wave_encryption_keys wek
      WHERE wek.wave_id = ? AND wek.key_version = ? AND wek.sender_user_id IS NULL AND COALESCE(wek.format, 1) = 1
        AND NOT EXISTS (SELECT 1 FROM user_key_statements s WHERE s.encryption_key = wek.sender_public_key)
        AND NOT EXISTS (SELECT 1 FROM user_encryption_keys k WHERE k.public_key = wek.sender_public_key)
      LIMIT 1
    `).get(waveId, this.getWaveKeyVersion(waveId));
  }

  /** Everyone given the wave's current key. */
  currentWaveKeyHolders(waveId) {
    const version = this.getWaveKeyVersion(waveId);
    return this.db.prepare('SELECT DISTINCT user_id FROM wave_encryption_keys WHERE wave_id = ? AND key_version = ?')
      .all(waveId, version).map(r => r.user_id);
  }

  waveRekeyNeededAt(waveId) {
    return this.db.prepare('SELECT rekey_needed_at FROM wave_key_metadata WHERE wave_id = ?').get(waveId)?.rekey_needed_at || null;
  }

  markWaveRekeyNeeded(waveId) {
    const now = new Date().toISOString();
    this.db.prepare('INSERT OR IGNORE INTO wave_key_metadata (wave_id, current_key_version, created_at) VALUES (?, 1, ?)').run(waveId, now);
    this.db.prepare('UPDATE wave_key_metadata SET rekey_needed_at = COALESCE(rekey_needed_at, ?) WHERE wave_id = ?').run(now, waveId);
  }

  /** Encrypted waves this person holds a key for, or started: where they might rotate. */
  /**
   * Key requests still open in waves where this person holds a key
   * (v2.145.5), so their device can answer the ones made while it was away.
   */
  pendingWaveKeyRequestsFor(userId, limit = 100) {
    return this.db.prepare(`
      SELECT r.id, r.wave_id, r.requester_id FROM wave_key_requests r
       WHERE r.status = 'pending' AND r.requester_id != ?
         AND EXISTS (SELECT 1 FROM wave_encryption_keys k WHERE k.wave_id = r.wave_id AND k.user_id = ? AND k.reported_at IS NULL)
       ORDER BY r.created_at DESC LIMIT ?
    `).all(userId, userId, limit);
  }

  encryptedWavesFor(userId) {
    return this.db.prepare(`
      SELECT DISTINCT wek.wave_id AS id FROM wave_encryption_keys wek
        JOIN waves w ON w.id = wek.wave_id
       WHERE wek.user_id = ? AND w.encrypted != 0
      UNION
      SELECT id FROM waves WHERE created_by = ? AND encrypted != 0
    `).all(userId, userId).map(r => r.id);
  }

  /**
   * The versions of a wave's key that someone in it holds and this person
   * doesn't (v2.145.4): a newcomer is given the current key, and the pings
   * from before they joined were encrypted under older ones.
   */
  // v2.185.12: and the versions they hold a copy of that won't open. Someone
  // whose own copy won't open isn't one who could give it.
  missingWaveKeyVersions(waveId, userId) {
    return this.db.prepare(`
      SELECT DISTINCT key_version FROM wave_encryption_keys
      WHERE wave_id = ? AND (user_id = ?) = (reported_at IS NOT NULL) AND key_version NOT IN (
        SELECT key_version FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND reported_at IS NULL
      )
      ORDER BY key_version
    `).all(waveId, userId, waveId, userId).map(r => r.key_version);
  }

  hasWaveKeyRow(waveId, userId, keyVersion) {
    return !!this.db.prepare('SELECT 1 FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = ?')
      .get(waveId, userId, keyVersion);
  }

  // ============ Copies of a wave key that won't open (v2.185.12) ============
  // docs/federated-e2ee/03-unreadable-keys.md. The server can't tell a good
  // copy from a bad one, so only the holder's own device reports one, tries
  // what others offer, and says which opened. A copy is never written over:
  // the one replaced moves to wave_key_offers.
  //
  // Who HOLDS a key, for renewing it when someone leaves (waveNeedsRekey), is
  // still every row: a report is only that person's word.

  /** Holds this version, and hasn't said that it won't open: they can give it to others. */
  canGiveWaveKey(waveId, userId, keyVersion) {
    return !!this.db.prepare('SELECT 1 FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = ? AND reported_at IS NULL')
      .get(waveId, userId, keyVersion);
  }

  /**
   * A key someone gave this person. Stored if they have none of that version;
   * put beside the one they have if they reported it; otherwise nothing.
   * One offer per giver, and another only a day after theirs was looked at in
   * vain. Only those not looked at yet count towards the limit, so offers that
   * are no use can't keep a good one out.
   * @returns {'stored' | 'offered' | null}
   */
  giveWaveKey(waveId, userId, encryptedWaveKey, senderPublicKey, keyVersion, format, sender) {
    const row = this.db.prepare('SELECT reported_at FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = ?').get(waveId, userId, keyVersion);
    if (!row) {
      this.createWaveEncryptionKey(waveId, userId, encryptedWaveKey, senderPublicKey, keyVersion, null, format, sender);
      return 'stored';
    }
    // Only one bound to its wave, version and recipient, by someone named.
    if (!row.reported_at || format !== 2 || !sender?.userId) return null;
    const now = new Date().toISOString();
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const node = sender.node || null;
    return this.db.transaction(() => {
      const theirs = this.db.prepare("SELECT id, state, changed_at FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND sender_user_id = ? AND sender_node IS ? AND state != 'kept'")
        .get(waveId, userId, keyVersion, sender.userId, node);
      if (theirs && (theirs.state === 'offered' || theirs.changed_at > dayAgo)) return null;
      const open = this.db.prepare("SELECT COUNT(*) AS n FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND state = 'offered'").get(waveId, userId, keyVersion).n;
      if (open >= MAX_KEY_OFFERS) return null;
      if (theirs) this.db.prepare('DELETE FROM wave_key_offers WHERE id = ?').run(theirs.id); // it was no use
      this.db.prepare("DELETE FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND state = 'refused' AND changed_at <= ?").run(waveId, userId, keyVersion, dayAgo);
      this.db.prepare(`INSERT INTO wave_key_offers (id, wave_id, user_id, key_version, encrypted_wave_key, sender_public_key, format, sender_user_id, sender_node, state, created_at, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, 2, ?, ?, 'offered', ?, ?)`)
        .run(`wko-${uuidv4()}`, waveId, userId, keyVersion, encryptedWaveKey, senderPublicKey, sender.userId, node, now, now);
      return 'offered';
    })();
  }

  /** Who gave this person which version within a day, in vain so far: they aren't asked again. */
  givenWaveKeys(waveId, userId) {
    return this.db.prepare(`SELECT sender_user_id AS userId, sender_node AS nodeName, key_version AS keyVersion FROM wave_key_offers
       WHERE wave_id = ? AND user_id = ? AND state != 'kept' AND (state = 'offered' OR changed_at > ?) ORDER BY changed_at DESC LIMIT 100`)
      .all(waveId, userId, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  }

  /** Has this person already offered (or been refused) that version for them? */
  hasOfferedWaveKey(waveId, userId, keyVersion, giverId) {
    return !!this.db.prepare("SELECT 1 FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND sender_user_id = ? AND sender_node IS NULL AND state != 'kept' AND (state = 'offered' OR changed_at > ?)")
      .get(waveId, userId, keyVersion, giverId, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
  }

  /** Their device can't open this copy, named by itself: one that changed since isn't the one meant. */
  reportWaveKey(waveId, userId, keyVersion, encryptedWaveKey) {
    return this.db.prepare('UPDATE wave_encryption_keys SET reported_at = COALESCE(reported_at, ?) WHERE wave_id = ? AND user_id = ? AND key_version = ? AND encrypted_wave_key = ?')
      .run(new Date().toISOString(), waveId, userId, keyVersion, encryptedWaveKey).changes > 0;
  }

  /** It opens after all. */
  withdrawWaveKeyReport(waveId, userId, keyVersion, encryptedWaveKey) {
    return this.db.transaction(() => {
      const done = this.db.prepare('UPDATE wave_encryption_keys SET reported_at = NULL WHERE wave_id = ? AND user_id = ? AND key_version = ? AND encrypted_wave_key = ? AND reported_at IS NOT NULL')
        .run(waveId, userId, keyVersion, encryptedWaveKey).changes > 0;
      if (done) this.db.prepare("DELETE FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND state != 'kept'").run(waveId, userId, keyVersion);
      return done;
    })();
  }

  /** Those not looked at yet come first: the others were no use last time, and may wait on a server that is down. */
  waveKeyOffers(waveId, userId) {
    return this.db.prepare("SELECT * FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND state IN ('offered', 'tried', 'unchecked') ORDER BY key_version, state != 'offered', created_at, id")
      .all(waveId, userId).map(r => ({
        id: r.id, keyVersion: r.key_version, encryptedWaveKey: r.encrypted_wave_key, senderPublicKey: r.sender_public_key,
        format: r.format, senderUserId: r.sender_user_id, senderNode: r.sender_node || null, state: r.state,
      }));
  }

  /**
   * Their device opened this offer: it changes places with the copy that
   * wouldn't open, which is kept. The row stays, with when that version came,
   * so who holds it never changes.
   * @returns {'accepted' | 'already' | null}
   */
  acceptWaveKeyOffer(waveId, userId, offerId) {
    return this.db.transaction(() => {
      const offer = this.db.prepare('SELECT * FROM wave_key_offers WHERE id = ? AND wave_id = ? AND user_id = ?').get(offerId, waveId, userId);
      if (!offer) return null;
      const row = this.db.prepare('SELECT * FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = ?').get(waveId, userId, offer.key_version);
      if (offer.state === 'kept') return row && !row.reported_at ? 'already' : null; // the answer to the first try was lost
      if (offer.state === 'refused' || !row?.reported_at) return null;
      const now = new Date().toISOString();
      this.db.prepare('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_public_key = ?, format = ?, sender_user_id = ?, sender_node = ?, reported_at = NULL WHERE id = ?')
        .run(offer.encrypted_wave_key, offer.sender_public_key, offer.format, offer.sender_user_id, offer.sender_node, row.id);
      this.db.prepare("UPDATE wave_key_offers SET encrypted_wave_key = ?, sender_public_key = ?, format = ?, sender_user_id = ?, sender_node = ?, state = 'kept', changed_at = ? WHERE id = ?")
        .run(row.encrypted_wave_key, row.sender_public_key, row.format || 1, row.sender_user_id, row.sender_node, now, offer.id);
      this.db.prepare("DELETE FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND state != 'kept'").run(waveId, userId, offer.key_version);
      return 'accepted';
    })();
  }

  /**
   * Their device looked at it, and it is no use: it doesn't open ('refused'),
   * or not yet of use ('tried', 'unchecked') and set aside to try again.
   * One that failed on the wave's pings stays 'tried' when its sender can't be
   * checked later: that is all that tells it from a good one once those pings
   * are gone (review round 2). `changed_at` is when it was first looked at.
   * @returns whether this was the first look, and so others may be asked
   */
  answerWaveKeyOffer(waveId, userId, offerId, state) {
    return this.db.transaction(() => {
      const offer = this.db.prepare("SELECT key_version, state, changed_at FROM wave_key_offers WHERE id = ? AND wave_id = ? AND user_id = ? AND state NOT IN ('kept', 'refused')").get(offerId, waveId, userId);
      if (!offer || offer.state === state) return false;
      if (offer.state === 'tried' && state === 'unchecked') return false;
      const looked = offer.state === 'offered' ? new Date().toISOString() : offer.changed_at;
      this.db.prepare('UPDATE wave_key_offers SET state = ?, changed_at = ? WHERE id = ?').run(state, looked, offerId);
      // The oldest make room; their givers still wait out the day.
      this.db.prepare(`UPDATE wave_key_offers SET state = 'refused' WHERE id IN (
          SELECT id FROM wave_key_offers WHERE wave_id = ? AND user_id = ? AND key_version = ? AND state IN ('tried', 'unchecked')
           ORDER BY changed_at DESC, id LIMIT -1 OFFSET ?)`).run(waveId, userId, offer.key_version, MAX_SET_ASIDE_OFFERS);
      return offer.state === 'offered';
    })();
  }

  /** Copies wrapped for a keypair that is gone: nothing opens them any more. */
  deleteWaveKeyOffersFor(userId) {
    this.db.prepare('DELETE FROM wave_key_offers WHERE user_id = ?').run(userId);
  }

  /**
   * Sealed pings to try an offered key on: the newest of each author's sealed
   * with that version, at most ten authors. None that expired or was deleted.
   */
  sealedSamples(waveId, keyVersion, limit = 10) {
    const now = new Date().toISOString();
    return this.db.prepare(`
      SELECT author_id AS authorId, author_node AS authorNode, content, nonce, format, MAX(created_at) AS at FROM (
        SELECT author_id, NULL AS author_node, content, nonce, COALESCE(format, 1) AS format, created_at FROM pings
         WHERE wave_id = ? AND key_version = ? AND encrypted = 1 AND COALESCE(deleted, 0) = 0 AND nonce IS NOT NULL AND content != '' AND (expires_at IS NULL OR expires_at > ?)
        UNION ALL
        SELECT author_id, author_node, content, nonce, COALESCE(format, 1) AS format, created_at FROM remote_pings
         WHERE wave_id = ? AND key_version = ? AND encrypted = 1 AND COALESCE(deleted, 0) = 0 AND nonce IS NOT NULL AND content != '' AND (expires_at IS NULL OR expires_at > ?)
      ) GROUP BY author_id, author_node ORDER BY at DESC LIMIT ?
    `).all(waveId, keyVersion, now, waveId, keyVersion, now, limit)
      .map(({ at, ...p }) => p);
  }

  getUserKeyRecords(userId) {
    const row = this.db.prepare('SELECT encrypted_data, nonce, version, updated_at FROM user_key_records WHERE user_id = ?').get(userId);
    return row ? { encryptedData: row.encrypted_data, nonce: row.nonce, version: row.version, updatedAt: row.updated_at } : null;
  }

  /** Saves only over the version the device read; returns the new version, or null if it changed meanwhile. */
  saveUserKeyRecords(userId, encryptedData, nonce, expectedVersion) {
    const now = new Date().toISOString();
    return this.db.transaction(() => {
      const current = this.db.prepare('SELECT version FROM user_key_records WHERE user_id = ?').get(userId)?.version || 0;
      if (current !== expectedVersion) return null;
      if (current === 0) {
        this.db.prepare('INSERT INTO user_key_records (user_id, encrypted_data, nonce, version, updated_at) VALUES (?, ?, ?, 1, ?)')
          .run(userId, encryptedData, nonce, now);
        return 1;
      }
      this.db.prepare('UPDATE user_key_records SET encrypted_data = ?, nonce = ?, version = version + 1, updated_at = ? WHERE user_id = ?')
        .run(encryptedData, nonce, now, userId);
      return current + 1;
    })();
  }

  // ============ Keys of people on other servers (v2.152.0) ============

  getRemoteUserKeys(nodeName, userId) {
    const r = this.db.prepare('SELECT * FROM remote_user_keys WHERE node_name = ? AND user_id = ?').get(nodeName, userId);
    if (!r) return null;
    let statements = [];
    try { statements = JSON.parse(r.statements || '[]'); } catch { statements = []; }
    return {
      nodeName: r.node_name, userId: r.user_id, handle: r.handle, publicKey: r.public_key, identityKey: r.identity_key,
      statements, sealNodeName: r.seal_node_name, fetchedAt: r.fetched_at, changedAt: r.changed_at,
    };
  }

  /** Store what an ally said about one of its people; notes when their keys changed. */
  putRemoteUserKeys(nodeName, { userId, handle = null, publicKey = null, identityKey = null, statements = [], sealNodeName = null }) {
    const now = new Date().toISOString();
    const prev = this.getRemoteUserKeys(nodeName, userId);
    const changed = prev && (prev.publicKey !== publicKey || prev.identityKey !== identityKey);
    this.db.prepare(`
      INSERT INTO remote_user_keys (node_name, user_id, handle, public_key, identity_key, statements, seal_node_name, fetched_at, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (node_name, user_id) DO UPDATE SET handle = excluded.handle, public_key = excluded.public_key,
        identity_key = excluded.identity_key, statements = excluded.statements, seal_node_name = excluded.seal_node_name,
        fetched_at = excluded.fetched_at, changed_at = COALESCE(excluded.changed_at, remote_user_keys.changed_at)
    `).run(nodeName, userId, handle, publicKey, identityKey, JSON.stringify(statements || []), sealNodeName, now, changed ? now : null);
    return { changed: !!changed };
  }

  /** An ally said someone's keys changed: the next lookup asks again. */
  expireRemoteUserKeys(nodeName, userId) {
    return this.db.prepare("UPDATE remote_user_keys SET fetched_at = '' WHERE node_name = ? AND user_id = ?").run(nodeName, userId).changes > 0;
  }

  // ============ Seal name (v2.151.0) ============

  getPinnedSealNodeName() {
    const row = this.db.prepare('SELECT node_name FROM e2ee_seal_name WHERE id = 1').get();
    return row ? row.node_name : null;
  }

  /** Fix the name on first use; later calls change nothing. */
  pinSealNodeName(nodeName) {
    this.db.prepare('INSERT OR IGNORE INTO e2ee_seal_name (id, node_name, pinned_at) VALUES (1, ?, ?)')
      .run(nodeName || '', new Date().toISOString());
  }

  // ============ Identity keys (v2.150.0) ============

  getIdentity(userId) {
    const row = this.db.prepare('SELECT identity_key, wrapped_identity, identity_salt, created_at, updated_at FROM user_identity_keys WHERE user_id = ?').get(userId);
    return row ? { identityKey: row.identity_key, wrappedIdentity: row.wrapped_identity, identitySalt: row.identity_salt, createdAt: row.created_at, updatedAt: row.updated_at } : null;
  }

  getKeyStatements(userId) {
    return this.db.prepare(`
      SELECT seq, identity_key, encryption_key, signing_key, issued_at, signature FROM user_key_statements
      WHERE user_id = ? ORDER BY seq ASC
    `).all(userId).map(r => ({
      seq: r.seq, identityKey: r.identity_key, encryptionKey: r.encryption_key,
      signingKey: r.signing_key, issuedAt: r.issued_at, signature: r.signature,
    }));
  }

  getLatestKeyStatement(userId) {
    const r = this.db.prepare(`
      SELECT seq, identity_key, encryption_key, signing_key, issued_at, signature FROM user_key_statements
      WHERE user_id = ? ORDER BY seq DESC LIMIT 1
    `).get(userId);
    return r ? { seq: r.seq, identityKey: r.identity_key, encryptionKey: r.encryption_key, signingKey: r.signing_key, issuedAt: r.issued_at, signature: r.signature } : null;
  }

  nextStatementSeq(userId) {
    return (this.db.prepare('SELECT MAX(seq) AS m FROM user_key_statements WHERE user_id = ?').get(userId)?.m || 0) + 1;
  }

  /** Every wrapped wave key this person holds, in every wave. */
  getAllWaveKeyRowsForUser(userId) {
    return this.db.prepare(`
      SELECT wek.wave_id, wek.key_version, wek.encrypted_wave_key, wek.sender_public_key, wek.format, wek.sender_user_id, wek.sender_node,
             w.federation_state, w.origin_wave_id
      FROM wave_encryption_keys wek JOIN waves w ON w.id = wek.wave_id WHERE wek.user_id = ? ORDER BY wek.wave_id, wek.key_version
    `).all(userId).map(r => ({
      waveId: r.wave_id, keyVersion: r.key_version, encryptedWaveKey: r.encrypted_wave_key,
      senderPublicKey: r.sender_public_key, format: r.format || 1,
      senderUserId: this.waveKeyWrapper(r), senderNode: r.sender_node || null,
      originWaveId: r.federation_state === 'participant' && r.origin_wave_id ? r.origin_wave_id : r.wave_id,
    }));
  }

  /**
   * Put a statement in place, with what goes with it, in one transaction. The
   * route has checked the signature; this checks that nothing moved meanwhile.
   *   identity: { identityKey, wrappedIdentity, identitySalt } — set or replace it
   *   keys: { publicKey, encryptedPrivateKey, salt } — a new encryption keypair
   *   recovery: { encryptedPrivateKey, recoverySalt } — the recovery key's wrap
   *   waveKeys: [{ waveId, keyVersion, encryptedWaveKey, senderPublicKey, format }]
   *     — every wave key the person holds, rewrapped for the new keypair
   *   gmKeys: [{ waveId, version, encryptedKey, nonce }], every GM key likewise
   *   keyRecords / contacts: { encryptedData, nonce, expectedVersion } re-encrypted
   * @returns {{ ok: true, seq } | { ok: false, code }}
   */
  applyKeyStatement(userId, { statement, signing, identity = null, keys = null, recovery = null, waveKeys = null, gmKeys = null, keyRecords = null, contacts = null }) {
    const now = new Date().toISOString();
    const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
    try {
      return this.db.transaction(() => {
        if (statement.seq !== this.nextStatementSeq(userId)) fail('STATEMENT_STALE');
        const current = this.db.prepare('SELECT public_key FROM user_encryption_keys WHERE user_id = ?').get(userId);
        if (!current) fail('NO_KEYS');
        if (keys) {
          if (waveKeys) {
            // v2.185.12: one left out is the one the device read. A new copy
            // may have taken its place since; that one isn't thrown away.
            const now = this.db.prepare('SELECT encrypted_wave_key AS k FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = ?');
            if (waveKeys.some(k => k.drop && k.was !== undefined && now.get(k.waveId, userId, k.keyVersion)?.k !== k.was)) fail('WAVE_KEYS_CHANGED');
            const held = this.db.prepare('SELECT wave_id, key_version FROM wave_encryption_keys WHERE user_id = ?').all(userId)
              .map(r => `${r.wave_id}:${r.key_version}`).sort();
            const sent = waveKeys.map(k => `${k.waveId}:${k.keyVersion}`).sort();
            if (held.length !== sent.length || held.some((h, i) => h !== sent[i])) fail('WAVE_KEYS_CHANGED');
            const upd = this.db.prepare('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_public_key = ?, format = ?, sender_user_id = ?, sender_node = NULL, reported_at = NULL WHERE wave_id = ? AND user_id = ? AND key_version = ?');
            const drop = this.db.prepare('DELETE FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? AND key_version = ?');
            for (const k of waveKeys) {
              if (k.drop) drop.run(k.waveId, userId, k.keyVersion);
              else upd.run(k.encryptedWaveKey, k.senderPublicKey, k.format || 1, k.senderPublicKey === keys.publicKey ? userId : null, k.waveId, userId, k.keyVersion);
            }
          }
          // Offered and kept copies were wrapped for the keypair that goes now.
          this.deleteWaveKeyOffersFor(userId);
          // v2.185.10: all of them or nothing. They were left out, and a GM who
          // replaced their keys could never open their GM documents again.
          const gmHeld = this.getAllGmKeyRowsForUser(userId).map(r => `${r.waveId}:${r.version}`).sort();
          const gmSent = (gmKeys || []).map(k => `${k.waveId}:${k.version}`).sort();
          if (gmHeld.length !== gmSent.length || gmHeld.some((h, i) => h !== gmSent[i])) fail('GM_KEYS_CHANGED');
          const updGm = this.db.prepare('UPDATE table_gm_keys SET encrypted_key = ?, nonce = ?, wrapped_by = ?, wrapper_public_key = ? WHERE wave_id = ? AND user_id = ? AND key_version = ?');
          const dropGm = this.db.prepare('DELETE FROM table_gm_keys WHERE wave_id = ? AND user_id = ? AND key_version = ?');
          for (const k of gmKeys || []) {
            if (k.drop) dropGm.run(k.waveId, userId, k.version);
            else updGm.run(k.encryptedKey, k.nonce, userId, keys.publicKey, k.waveId, userId, k.version);
          }
          this.db.prepare(`
            UPDATE user_encryption_keys SET public_key = ?, encrypted_private_key = ?, key_derivation_salt = ?,
              key_version = key_version + 1, updated_at = ? WHERE user_id = ?
          `).run(keys.publicKey, keys.encryptedPrivateKey, keys.salt, now, userId);
          // A waiting recovery key or keypair wraps the keys being replaced.
          this.db.prepare("DELETE FROM credential_handovers WHERE subject_id = ? AND kind IN ('e2ee-recovery-key', 'e2ee-keypair')").run(userId);
        } else if (current.public_key !== statement.encryptionKey) {
          fail('NOT_CURRENT_KEY');
        }
        this.db.prepare('UPDATE user_encryption_keys SET signing_key = ?, encrypted_signing_key = ?, updated_at = ? WHERE user_id = ?')
          .run(signing.signingKey, signing.encryptedSigningKey, now, userId);
        if (identity) {
          this.db.prepare(`
            INSERT INTO user_identity_keys (user_id, identity_key, wrapped_identity, identity_salt, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET identity_key = excluded.identity_key, wrapped_identity = excluded.wrapped_identity,
              identity_salt = excluded.identity_salt, created_at = excluded.created_at, updated_at = NULL
          `).run(userId, identity.identityKey, identity.wrappedIdentity, identity.identitySalt, now);
          // The recovery key and fingerprint owed since sign-up are here now.
          this.db.prepare('UPDATE user_encryption_keys SET enrollment_pending = 0 WHERE user_id = ?').run(userId);
        }
        if (recovery) {
          this.db.prepare(`
            INSERT INTO user_recovery_keys (user_id, encrypted_private_key, recovery_salt, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET encrypted_private_key = excluded.encrypted_private_key,
              recovery_salt = excluded.recovery_salt, created_at = excluded.created_at
          `).run(userId, recovery.encryptedPrivateKey, recovery.recoverySalt, now);
          this.db.prepare("DELETE FROM credential_handovers WHERE subject_id = ? AND kind = 'e2ee-recovery-key'").run(userId);
        }
        if (keyRecords && this.saveUserKeyRecords(userId, keyRecords.encryptedData, keyRecords.nonce, keyRecords.expectedVersion) === null) {
          fail('KEY_RECORDS_STALE');
        }
        if (contacts && !this.saveEncryptedContacts(userId, contacts.encryptedData, contacts.nonce, contacts.expectedVersion).success) {
          fail('CONTACTS_STALE');
        }
        this.db.prepare(`
          INSERT INTO user_key_statements (user_id, seq, identity_key, encryption_key, signing_key, issued_at, signature, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(userId, statement.seq, statement.identityKey, statement.encryptionKey, statement.signingKey, statement.issuedAt, statement.signature, now);
        return { ok: true, seq: statement.seq };
      })();
    } catch (err) {
      if (err.code && /^[A-Z_]+$/.test(err.code)) return { ok: false, code: err.code };
      throw err;
    }
  }

  setIdentityWrap(userId, wrappedIdentity, identitySalt) {
    this.db.prepare('UPDATE user_identity_keys SET wrapped_identity = ?, identity_salt = ?, updated_at = ? WHERE user_id = ?')
      .run(wrappedIdentity, identitySalt, new Date().toISOString(), userId);
  }

  // ============ Wave Key Redistribution (v2.47.3) ============

  upsertWaveKeyRequest(waveId, requesterId, requesterPublicKey) {
    const id = uuidv4();
    const now = new Date().toISOString();
    // Upsert: one pending request per wave per user; update public key if it changed
    this.db.prepare(`
      INSERT INTO wave_key_requests (id, wave_id, requester_id, requester_public_key, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(wave_id, requester_id) DO UPDATE SET
        requester_public_key = excluded.requester_public_key,
        status = 'pending',
        created_at = excluded.created_at,
        granted_at = NULL,
        granted_by = NULL,
        round = wave_key_requests.round + 1
    `).run(id, waveId, requesterId, requesterPublicKey, now);

    return this.db.prepare(
      'SELECT id FROM wave_key_requests WHERE wave_id = ? AND requester_id = ?'
    ).get(waveId, requesterId).id;
  }

  getWaveKeyRequest(requestId) {
    return this.db.prepare('SELECT * FROM wave_key_requests WHERE id = ?').get(requestId);
  }

  grantWaveKeyRequest(requestId, grantedByUserId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE wave_key_requests
      SET status = 'granted', granted_at = ?, granted_by = ?
      WHERE id = ? AND status = 'pending'
    `).run(now, grantedByUserId, requestId);
  }

  // Check if a wave is encrypted
  isWaveEncrypted(waveId) {
    const row = this.db.prepare('SELECT encrypted FROM waves WHERE id = ?').get(waveId);
    return row?.encrypted === 1 || row?.encrypted === 2;
  }

  // Set wave as encrypted
  setWaveEncrypted(waveId, encrypted = true) {
    this.db.prepare('UPDATE waves SET encrypted = ? WHERE id = ?').run(encrypted ? 1 : 0, waveId);
  }

  // Set wave encryption state (0=legacy, 1=encrypted, 2=partial)
  setWaveEncryptionState(waveId, state) {
    this.db.prepare('UPDATE waves SET encrypted = ? WHERE id = ?').run(state, waveId);
  }

  // Get wave encryption status with progress info
  getWaveEncryptionStatus(waveId) {
    const wave = this.db.prepare('SELECT encrypted FROM waves WHERE id = ?').get(waveId);
    if (!wave) return null;

    // `remaining` counts exactly what getUnencryptedPings hands out. It used
    // to be total minus encrypted, which also counted pings the migration is
    // never given (expired ones), so a wave could never finish (v2.143.1).
    const stats = this.db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN encrypted = 1 THEN 1 ELSE 0 END) as encrypted_count,
        SUM(CASE WHEN COALESCE(encrypted, 0) = 0 AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) as remaining
      FROM (
        SELECT encrypted, expires_at FROM pings WHERE wave_id = ?
        -- v2.155.0: and the pings of its people on other servers, which an
        -- encrypted wave's server re-encrypts and sends on too.
        UNION ALL
        SELECT encrypted, expires_at FROM remote_pings WHERE wave_id = ? AND deleted = 0
      )
    `).get(new Date().toISOString(), waveId, waveId);
    const total = stats.total || 0;
    const remaining = stats.remaining || 0;

    return {
      state: wave.encrypted || 0, // 0=legacy, 1=encrypted, 2=partial
      totalPings: total,
      encryptedPings: stats.encrypted_count || 0,
      remaining,
      progress: total > 0 ? Math.floor(((total - remaining) / total) * 100) : 100
    };
  }

  // Get E2EE status for all participants of a wave
  getParticipantsE2EEStatus(waveId) {
    const participants = this.db.prepare(`
      SELECT
        wp.user_id,
        u.handle,
        u.display_name,
        CASE WHEN uek.user_id IS NOT NULL THEN 1 ELSE 0 END as has_e2ee
      FROM wave_participants wp
      JOIN users u ON wp.user_id = u.id
      LEFT JOIN user_encryption_keys uek ON wp.user_id = uek.user_id
      WHERE wp.wave_id = ?
    `).all(waveId);

    return participants.map(p => ({
      userId: p.user_id,
      handle: p.handle,
      displayName: p.display_name,
      hasE2EE: p.has_e2ee === 1
    }));
  }

  // Get unencrypted pings for a wave (for batch encryption)
  getUnencryptedPings(waveId, limit = 50) {
    const now = new Date().toISOString();
    // v2.155.0: travellers' pings held here (remote_pings) are included. A
    // wave's own server can only be the wave's, so a copy's remote_pings are
    // never handed out: /encrypt refuses a copy.
    return this.db.prepare(`
      SELECT id, content, author_id, created_at FROM pings
      WHERE wave_id = ? AND COALESCE(encrypted, 0) = 0
        AND (expires_at IS NULL OR expires_at > ?)
      UNION ALL
      SELECT id, content, author_id, created_at FROM remote_pings
      WHERE wave_id = ? AND COALESCE(encrypted, 0) = 0 AND deleted = 0
        AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY 4 ASC
      LIMIT ?
    `).all(waveId, now, waveId, now, limit).map(d => ({
      id: d.id,
      content: d.content,
      authorId: d.author_id,
      createdAt: d.created_at
    }));
  }
  getUnencryptedDroplets(waveId, limit = 50) { return this.getUnencryptedPings(waveId, limit); }

  // Update a ping with encrypted content
  // v2.143.0 [SECURITY]: only a plain ping of this wave. The update matched on
  // the ping id alone, so a wave's creator could overwrite any ping anywhere,
  // encrypted or not, by naming its id to /encrypt-pings.
  encryptPingContent(pingId, encryptedContent, nonce, keyVersion, waveId) {
    const local = this.db.prepare(`
      UPDATE pings
      SET content = ?, nonce = ?, key_version = ?, encrypted = 1
      WHERE id = ? AND wave_id = ? AND COALESCE(encrypted, 0) = 0
    `).run(encryptedContent, nonce, keyVersion, pingId, waveId).changes;
    return local || this.encryptRemotePingContent(pingId, encryptedContent, nonce, keyVersion, waveId);
  }

  // v2.155.0: the same for a ping of someone on another server held here,
  // only a plain one of this wave (format 1: whoever re-encrypts it is not
  // its author, so it can't be signed).
  /**
   * Take a wave's encryption off (v2.185.9). `opened` is [{ id, content }]: the
   * text of its sealed pings, which only this wave's are taken from. All or
   * nothing: once the keys are gone, whatever is still sealed is lost.
   * Answers { missing } (sealed pings not in `opened`) and { sheets } (table
   * documents sealed with the wave's key); with either, nothing changed.
   */
  decryptWave(waveId, opened) {
    return this.db.transaction(() => {
      const sheets = this.db.prepare(`
        SELECT (SELECT COUNT(*) FROM character_sheets WHERE wave_id = ? AND encrypted = 1)
             + (SELECT COUNT(*) FROM table_docs WHERE wave_id = ? AND encrypted = 1 AND key_scope = 'wave') AS n
      `).get(waveId, waveId).n;
      const text = new Map(opened.filter(p => typeof p?.id === 'string' && typeof p.content === 'string').map(p => [p.id, p.content]));
      const now = new Date().toISOString();
      // One already due to expire is about to be erased, and nobody is given it.
      const sealed = ['pings', 'remote_pings'].flatMap(table => this.db.prepare(`
        SELECT id FROM ${table} WHERE wave_id = ? AND encrypted = 1 AND deleted = 0 AND (expires_at IS NULL OR expires_at > ?)
      `).all(waveId, now).map(r => ({ table, id: r.id })));
      const missing = sealed.filter(p => !text.has(p.id)).length;
      if (missing || sheets) return { missing, sheets };

      for (const { table, id } of sealed) {
        // As any ping sent as plain text (createPing). Format 1 again, or
        // encrypting the wave later would leave it marked as signed.
        this.db.prepare(`UPDATE ${table} SET content = ?, encrypted = 0, nonce = NULL, format = 1 WHERE id = ? AND wave_id = ?`)
          .run(detectAndEmbedMedia(sanitizeMessage(text.get(id))), id, waveId);
      }
      // The version count goes with the keys: encrypting it again starts at 1.
      for (const table of ['wave_encryption_keys', 'wave_key_offers', 'bot_wave_keys', 'wave_key_requests', 'wave_key_versions', 'wave_key_metadata']) {
        this.db.prepare(`DELETE FROM ${table} WHERE wave_id = ?`).run(waveId);
      }
      this.setWaveEncryptionState(waveId, 0);
      return { missing: 0, sheets: 0 };
    })();
  }

  encryptRemotePingContent(pingId, encryptedContent, nonce, keyVersion, waveId) {
    return this.db.prepare(`
      UPDATE remote_pings
      SET content = ?, nonce = ?, key_version = ?, encrypted = 1, format = 1, updated_at = ?
      WHERE id = ? AND wave_id = ? AND COALESCE(encrypted, 0) = 0 AND deleted = 0
    `).run(encryptedContent, nonce, keyVersion, new Date().toISOString(), pingId, waveId).changes;
  }
  encryptDropletContent(id, enc, nonce, kv, waveId) { return this.encryptPingContent(id, enc, nonce, kv, waveId); }

  // ============ Bot Management (v2.1.0) ============

  /**
   * Create a new bot
   * @returns {object} Bot object with id, name, apiKeyHash, etc.
   */
  createBot({ name, description, ownerUserId, apiKeyHash, publicKey, encryptedPrivateKey, webhookSecret }) {
    const id = `bot-${uuidv4()}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO bots (
        id, name, description, owner_user_id, api_key_hash,
        public_key, encrypted_private_key, webhook_secret,
        status, created_at, total_pings, total_api_calls
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, 0)
    `).run(id, name, description, ownerUserId, apiKeyHash, publicKey, encryptedPrivateKey, webhookSecret, now);

    return this.getBot(id);
  }

  /**
   * Get bot by ID
   */
  getBot(botId) {
    return this.db.prepare(`
      SELECT b.*, u.display_name as owner_name, u.handle as owner_handle
      FROM bots b
      LEFT JOIN users u ON b.owner_user_id = u.id
      WHERE b.id = ?
    `).get(botId);
  }

  /**
   * Find bot by API key hash (for authentication)
   */
  findBotByApiKeyHash(apiKeyHash) {
    return this.db.prepare(`
      SELECT * FROM bots WHERE api_key_hash = ? AND status = 'active'
    `).get(apiKeyHash);
  }

  /**
   * Get all bots (admin view)
   */
  getAllBots({ status = null, ownerId = null, limit = 50, offset = 0 } = {}) {
    let query = `
      SELECT b.*, u.display_name as owner_name, u.handle as owner_handle,
             COUNT(DISTINCT bp.wave_id) as wave_count,
             GROUP_CONCAT(w.title, ', ') as wave_titles
      FROM bots b
      LEFT JOIN users u ON b.owner_user_id = u.id
      LEFT JOIN bot_permissions bp ON b.id = bp.bot_id
      LEFT JOIN waves w ON bp.wave_id = w.id
    `;
    const conditions = [];
    const params = [];

    if (status) {
      conditions.push('b.status = ?');
      params.push(status);
    }
    if (ownerId) {
      conditions.push('b.owner_user_id = ?');
      params.push(ownerId);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }

    query += ' GROUP BY b.id ORDER BY b.created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    return this.db.prepare(query).all(...params);
  }

  /**
   * Update bot
   */
  updateBot(botId, updates) {
    const allowedFields = ['name', 'description', 'status', 'webhook_secret'];
    const sets = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        sets.push(`${key} = ?`);
        values.push(value);
      }
    }

    if (sets.length === 0) return false;

    values.push(botId);
    this.db.prepare(`UPDATE bots SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return true;
  }

  /**
   * Update bot API key hash (for key regeneration)
   */
  regenerateBotApiKey(botId, newApiKeyHash) {
    this.db.prepare('UPDATE bots SET api_key_hash = ? WHERE id = ?').run(newApiKeyHash, botId);
    return true;
  }

  /**
   * Delete bot (cascades to permissions and keys)
   */
  deleteBot(botId) {
    this.db.prepare(`DELETE FROM credential_handovers WHERE kind = 'bot-key' AND subject_id = ?`).run(botId);
    const result = this.db.prepare('DELETE FROM bots WHERE id = ?').run(botId);
    return result.changes > 0;
  }

  /**
   * Update bot usage stats
   */
  updateBotStats(botId, type = 'api_call') {
    const now = new Date().toISOString();
    if (type === 'ping') {
      this.db.prepare('UPDATE bots SET total_pings = total_pings + 1, total_api_calls = total_api_calls + 1, last_used_at = ? WHERE id = ?').run(now, botId);
    } else {
      this.db.prepare('UPDATE bots SET total_api_calls = total_api_calls + 1, last_used_at = ? WHERE id = ?').run(now, botId);
    }
  }

  // ---- Bot Permissions ----

  /**
   * Grant bot access to a wave
   */
  grantBotPermission(botId, waveId, grantedBy, { canPost = true, canRead = true } = {}) {
    const id = `perm-${uuidv4()}`;
    const now = new Date().toISOString();

    // Check if permission already exists
    const existing = this.db.prepare('SELECT id FROM bot_permissions WHERE bot_id = ? AND wave_id = ?').get(botId, waveId);
    if (existing) {
      // Update existing
      this.db.prepare(`
        UPDATE bot_permissions SET can_post = ?, can_read = ?
        WHERE bot_id = ? AND wave_id = ?
      `).run(canPost ? 1 : 0, canRead ? 1 : 0, botId, waveId);
      return existing.id;
    }

    this.db.prepare(`
      INSERT INTO bot_permissions (id, bot_id, wave_id, can_post, can_read, granted_at, granted_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, botId, waveId, canPost ? 1 : 0, canRead ? 1 : 0, now, grantedBy);

    return id;
  }

  /**
   * Revoke bot access to a wave
   */
  revokeBotPermission(botId, waveId) {
    const result = this.db.prepare('DELETE FROM bot_permissions WHERE bot_id = ? AND wave_id = ?').run(botId, waveId);
    return result.changes > 0;
  }

  /**
   * Check if bot has permission to access wave
   */
  botCanAccessWave(botId, waveId, requirePost = false) {
    const perm = this.db.prepare(`
      SELECT can_post, can_read FROM bot_permissions WHERE bot_id = ? AND wave_id = ?
    `).get(botId, waveId);

    if (!perm || this.isKeptCopy(waveId)) return false;
    if (requirePost) return perm.can_post === 1;
    return perm.can_read === 1;
  }

  /**
   * Get bot's wave permissions
   */
  getBotPermissions(botId) {
    return this.db.prepare(`
      SELECT bp.*, w.title as wave_title, w.privacy as wave_privacy
      FROM bot_permissions bp
      LEFT JOIN waves w ON bp.wave_id = w.id
      WHERE bp.bot_id = ?
      ORDER BY bp.granted_at DESC
    `).all(botId);
  }

  /**
   * Get waves accessible to bot
   */
  getBotWaves(botId) {
    return this.db.prepare(`
      SELECT w.*, bp.can_post, bp.can_read,
             COUNT(DISTINCT p.id) as message_count
      FROM waves w
      INNER JOIN bot_permissions bp ON w.id = bp.wave_id
      LEFT JOIN pings p ON w.id = p.wave_id AND p.deleted = 0
      WHERE bp.bot_id = ? AND bp.can_read = 1 AND NOT (${KEPT_COPY})
      GROUP BY w.id
      ORDER BY w.updated_at DESC
    `).all(botId);
  }

  // ---- Bot E2EE Keys ----

  /**
   * Store encrypted wave key for bot
   */
  createBotWaveKey(botId, waveId, encryptedWaveKey, senderPublicKey, keyVersion = 1) {
    const id = uuidv4();
    const now = new Date().toISOString();

    const existing = this.db.prepare(`
      SELECT id FROM bot_wave_keys WHERE bot_id = ? AND wave_id = ? AND key_version = ?
    `).get(botId, waveId, keyVersion);

    if (existing) {
      this.db.prepare(`
        UPDATE bot_wave_keys SET encrypted_wave_key = ?, sender_public_key = ?
        WHERE bot_id = ? AND wave_id = ? AND key_version = ?
      `).run(encryptedWaveKey, senderPublicKey, botId, waveId, keyVersion);
      return existing.id;
    }

    this.db.prepare(`
      INSERT INTO bot_wave_keys (id, bot_id, wave_id, encrypted_wave_key, sender_public_key, key_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, botId, waveId, encryptedWaveKey, senderPublicKey, keyVersion, now);

    return id;
  }

  /**
   * Get bot's encrypted wave key
   */
  getBotWaveKey(botId, waveId, keyVersion = null) {
    if (keyVersion) {
      return this.db.prepare(`
        SELECT * FROM bot_wave_keys WHERE bot_id = ? AND wave_id = ? AND key_version = ?
      `).get(botId, waveId, keyVersion);
    }
    // Get latest version
    return this.db.prepare(`
      SELECT * FROM bot_wave_keys WHERE bot_id = ? AND wave_id = ?
      ORDER BY key_version DESC LIMIT 1
    `).get(botId, waveId);
  }

  // ============ Outgoing Webhooks (v2.15.5) ============

  /**
   * Create a new outgoing webhook for a wave
   */
  createWaveWebhook({ waveId, name, url, platform = 'generic', includeBotMessages = true, includeEncrypted = false, cooldownSeconds = 0, createdBy }) {
    const id = `webhook-${uuidv4()}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO wave_webhooks (id, wave_id, name, url, platform, enabled, include_bot_messages, include_encrypted, cooldown_seconds, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
    `).run(id, waveId, name, url, platform, includeBotMessages ? 1 : 0, includeEncrypted ? 1 : 0, cooldownSeconds, createdBy, now);

    return this.getWaveWebhook(id);
  }

  /**
   * Get a webhook by ID
   */
  getWaveWebhook(webhookId) {
    const row = this.db.prepare(`SELECT * FROM wave_webhooks WHERE id = ?`).get(webhookId);
    if (!row) return null;
    return this._formatWebhook(row);
  }

  /**
   * Get all webhooks for a wave
   */
  getWaveWebhooks(waveId) {
    const rows = this.db.prepare(`
      SELECT * FROM wave_webhooks WHERE wave_id = ? ORDER BY created_at ASC
    `).all(waveId);
    return rows.map(row => this._formatWebhook(row));
  }

  /**
   * Get all enabled webhooks for a wave
   */
  getEnabledWaveWebhooks(waveId) {
    const rows = this.db.prepare(`
      SELECT * FROM wave_webhooks WHERE wave_id = ? AND enabled = 1 ORDER BY created_at ASC
    `).all(waveId);
    return rows.map(row => this._formatWebhook(row));
  }

  /**
   * Update a webhook
   */
  updateWaveWebhook(webhookId, updates) {
    const allowedFields = ['name', 'url', 'platform', 'enabled', 'include_bot_messages', 'include_encrypted', 'cooldown_seconds'];
    const sets = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
      const dbKey = key.replace(/([A-Z])/g, '_$1').toLowerCase(); // camelCase to snake_case
      if (allowedFields.includes(dbKey)) {
        sets.push(`${dbKey} = ?`);
        values.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
      }
    }

    if (sets.length === 0) return this.getWaveWebhook(webhookId);

    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    values.push(webhookId);

    this.db.prepare(`UPDATE wave_webhooks SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getWaveWebhook(webhookId);
  }

  /**
   * Delete a webhook
   */
  deleteWaveWebhook(webhookId) {
    this.db.prepare(`DELETE FROM wave_webhooks WHERE id = ?`).run(webhookId);
  }

  /**
   * Record successful webhook trigger
   */
  recordWebhookSuccess(webhookId) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE wave_webhooks SET total_sent = total_sent + 1, last_triggered_at = ? WHERE id = ?
    `).run(now, webhookId);
  }

  /**
   * Record webhook error
   */
  recordWebhookError(webhookId, errorMessage) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE wave_webhooks SET total_errors = total_errors + 1, last_error = ?, last_error_at = ? WHERE id = ?
    `).run(errorMessage, now, webhookId);
  }

  /**
   * Format webhook row to object
   */
  _formatWebhook(row) {
    return {
      id: row.id,
      waveId: row.wave_id,
      name: row.name,
      url: row.url,
      platform: row.platform,
      enabled: !!row.enabled,
      includeBotMessages: !!row.include_bot_messages,
      includeEncrypted: !!row.include_encrypted,
      cooldownSeconds: row.cooldown_seconds,
      lastTriggeredAt: row.last_triggered_at,
      totalSent: row.total_sent,
      totalErrors: row.total_errors,
      lastError: row.last_error,
      lastErrorAt: row.last_error_at,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ============ Wave Posting Tokens (v2.43.0) ============

  createWaveToken(waveId, createdBy, name, tokenHash) {
    const id = `token-${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    // Create a backing bot entry so pings show the token name as sender_name
    const botId = `bot-token-${crypto.randomUUID()}`;
    const dummyKeyHash = crypto.createHash('sha256').update(`${botId}-${now}`).digest('hex');
    this.db.prepare(`
      INSERT INTO bots (id, name, owner_user_id, api_key_hash, status, created_at)
      VALUES (?, ?, ?, ?, 'active', ?)
    `).run(botId, name, createdBy, dummyKeyHash, now);

    this.db.prepare(`
      INSERT INTO wave_tokens (id, wave_id, created_by, name, token_hash, bot_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, waveId, createdBy, name, tokenHash, botId, now);
    return this.db.prepare(`SELECT * FROM wave_tokens WHERE id = ?`).get(id);
  }

  getWaveTokens(waveId) {
    return this.db.prepare(`
      SELECT id, wave_id, created_by, name, created_at, last_used_at
      FROM wave_tokens WHERE wave_id = ? ORDER BY created_at ASC
    `).all(waveId);
  }

  getAllWaveTokens() {
    return this.db.prepare(`
      SELECT wt.id, wt.wave_id, wt.name, wt.created_at, wt.last_used_at,
             w.title as wave_title, w.privacy as wave_privacy,
             u.handle as creator_handle, u.display_name as creator_name
      FROM wave_tokens wt
      LEFT JOIN waves w ON wt.wave_id = w.id
      LEFT JOIN users u ON wt.created_by = u.id
      ORDER BY wt.created_at DESC
    `).all();
  }

  revokeWaveToken(tokenId) {
    const token = this.db.prepare(`SELECT bot_id FROM wave_tokens WHERE id = ?`).get(tokenId);
    this.db.prepare(`DELETE FROM wave_tokens WHERE id = ?`).run(tokenId);
    if (token?.bot_id) {
      this.db.prepare(`DELETE FROM bots WHERE id = ? AND id LIKE 'bot-token-%'`).run(token.bot_id);
    }
  }

  getWaveTokenByHash(tokenHash) {
    return this.db.prepare(`
      SELECT * FROM wave_tokens WHERE token_hash = ?
    `).get(tokenHash);
  }

  deleteWaveToken(tokenId, waveId) {
    const token = this.db.prepare(`SELECT bot_id FROM wave_tokens WHERE id = ? AND wave_id = ?`).get(tokenId, waveId);
    this.db.prepare(`DELETE FROM wave_tokens WHERE id = ? AND wave_id = ?`).run(tokenId, waveId);
    // Clean up the backing bot entry (bot_id prefix distinguishes token bots from real bots)
    if (token?.bot_id) {
      this.db.prepare(`DELETE FROM bots WHERE id = ? AND id LIKE 'bot-token-%'`).run(token.bot_id);
    }
  }

  touchWaveToken(tokenId) {
    this.db.prepare(`UPDATE wave_tokens SET last_used_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), tokenId);
  }

  // ============ Incoming Webhooks (v2.51.0) ============

  createIncomingWebhook(waveId, createdBy, name) {
    const id = `iwh-${crypto.randomUUID()}`;
    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();

    // Backing bot entry so pings show the webhook name as sender_name
    const botId = `bot-iwh-${crypto.randomUUID()}`;
    const dummyKeyHash = crypto.createHash('sha256').update(`${botId}-${now}`).digest('hex');
    this.db.prepare(`
      INSERT INTO bots (id, name, owner_user_id, api_key_hash, status, created_at)
      VALUES (?, ?, ?, ?, 'active', ?)
    `).run(botId, name, createdBy, dummyKeyHash, now);

    this.db.prepare(`
      INSERT INTO incoming_webhooks (id, token, wave_id, name, bot_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, token, waveId, name, botId, createdBy, now);

    return { id, token, waveId, name, botId, createdBy, createdAt: now };
  }

  getIncomingWebhook(id, token) {
    return this.db.prepare(`
      SELECT * FROM incoming_webhooks WHERE id = ? AND token = ?
    `).get(id, token);
  }

  listIncomingWebhooksForWave(waveId) {
    return this.db.prepare(`
      SELECT id, wave_id, name, created_by, created_at, last_used_at
      FROM incoming_webhooks WHERE wave_id = ? ORDER BY created_at ASC
    `).all(waveId);
  }

  deleteIncomingWebhook(id, userId) {
    const row = this.db.prepare(`SELECT bot_id, created_by FROM incoming_webhooks WHERE id = ?`).get(id);
    if (!row) return false;
    this.db.prepare(`DELETE FROM incoming_webhooks WHERE id = ?`).run(id);
    if (row.bot_id) {
      this.db.prepare(`DELETE FROM bots WHERE id = ? AND id LIKE 'bot-iwh-%'`).run(row.bot_id);
    }
    return true;
  }

  touchIncomingWebhook(id) {
    this.db.prepare(`UPDATE incoming_webhooks SET last_used_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  // ============ Cross-Port Authentication Methods (v2.56.0) ============

  createCrossPortRequest({ id, guestNode, guestBaseUrl, nonce, browserBinding = null, purpose = 'login', userId = null, homeNode = null }) {
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    this.db.prepare(`
      INSERT INTO cross_port_requests (id, guest_node, guest_base_url, nonce, status, created_at, expires_at, browser_binding, purpose, user_id, home_node)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)
    `).run(id, guestNode, guestBaseUrl, nonce, now, expires, browserBinding, purpose, userId, homeNode);
  }

  getCrossPortRequest(id) {
    return this.db.prepare(`SELECT * FROM cross_port_requests WHERE id = ?`).get(id);
  }

  getCrossPortRequestByNonce(nonce) {
    return this.db.prepare(`SELECT * FROM cross_port_requests WHERE nonce = ?`).get(nonce);
  }

  updateCrossPortRequestStatus(id, status) {
    this.db.prepare(`UPDATE cross_port_requests SET status = ? WHERE id = ?`).run(status, id);
  }

  createCrossPortCode({ code, userId, guestNode, requestId, nonce, reauthenticatedAt = null }) {
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 60 * 1000).toISOString();
    this.db.prepare(`
      INSERT INTO cross_port_codes (code, user_id, guest_node, request_id, nonce, created_at, expires_at, used, reauthenticated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(code, userId, guestNode, requestId, nonce, now, expires, reauthenticatedAt);
  }

  getCrossPortCode(code) {
    return this.db.prepare(`SELECT * FROM cross_port_codes WHERE code = ?`).get(code);
  }

  markCrossPortCodeUsed(code) {
    this.db.prepare(`UPDATE cross_port_codes SET used = 1 WHERE code = ?`).run(code);
  }

  upsertCrossPortUser({ homeUserId, homeNode, handle, displayName, avatar, avatarUrl }) {
    const existing = this.db.prepare(
      `SELECT id FROM users WHERE home_node = ? AND home_user_id = ? AND is_cross_port = 1`
    ).get(homeNode, homeUserId);

    if (existing) {
      // `avatar` is NOT NULL with a DEFAULT, and a column DEFAULT applies only
      // when the column is OMITTED — passing an explicit NULL still violates the
      // constraint. createUser has always defended with `|| '?'`; this path did
      // not, so a remote user whose profile carried no avatar could not complete
      // a cross-port login at all (500, "Failed to create local user").
      this.db.prepare(`
        UPDATE users SET display_name = ?, avatar = ?, avatar_url = ?, last_seen = ?
        WHERE id = ?
      `).run(displayName || null, avatar || '?', avatarUrl || null, new Date().toISOString(), existing.id);
      return this.findUserById(existing.id);
    }

    // Handle collision: append short home node to handle if taken
    let localHandle = handle;
    const collision = this.db.prepare(`SELECT id FROM users WHERE handle = ? COLLATE NOCASE`).get(localHandle);
    if (collision) {
      const shortNode = homeNode.split('.')[0];
      localHandle = `${handle}_${shortNode}`;
    }

    const id = `user-cp-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO users (id, handle, display_name, avatar, avatar_url, password_hash, role,
                         is_cross_port, home_node, home_user_id, created_at, last_seen, preferences)
      VALUES (?, ?, ?, ?, ?, '', 'user', 1, ?, ?, ?, ?, '{}')
    `).run(id, localHandle, displayName || handle, avatar || '?', avatarUrl || null,
           homeNode, homeUserId, now, now);

    return this.findUserById(id);
  }

  // ============ Public Portal Methods (v2.55.0) ============

  getPortalWaves() {
    return this.db.prepare(`
      SELECT pw.wave_id, pw.label, pw.display_order, pw.added_at,
             pw.slug, pw.events_enabled,
             w.title, w.topic, w.privacy, w.encrypted
      FROM portal_waves pw
      JOIN waves w ON w.id = pw.wave_id
      ORDER BY pw.display_order ASC, pw.added_at ASC
    `).all();
  }

  getPortalWave(waveId) {
    return this.db.prepare(`SELECT * FROM portal_waves WHERE wave_id = ?`).get(waveId);
  }

  addWaveToPortal(waveId, label, addedBy) {
    const maxOrder = this.db.prepare(`SELECT COALESCE(MAX(display_order), -1) as m FROM portal_waves`).get().m;
    this.db.prepare(`
      INSERT INTO portal_waves (wave_id, label, display_order, added_at, added_by)
      VALUES (?, ?, ?, ?, ?)
    `).run(waveId, label || null, maxOrder + 1, new Date().toISOString(), addedBy);
  }

  removeWaveFromPortal(waveId) {
    return this.db.prepare(`DELETE FROM portal_waves WHERE wave_id = ?`).run(waveId).changes > 0;
  }

  updatePortalWave(waveId, { label, displayOrder, slug, eventsEnabled }) {
    const updates = [];
    const params = [];
    if (label !== undefined) { updates.push('label = ?'); params.push(label || null); }
    if (displayOrder !== undefined) { updates.push('display_order = ?'); params.push(displayOrder); }
    if (slug !== undefined) { updates.push('slug = ?'); params.push(slug || null); }
    if (eventsEnabled !== undefined) { updates.push('events_enabled = ?'); params.push(eventsEnabled ? 1 : 0); }
    if (!updates.length) return;
    params.push(waveId);
    this.db.prepare(`UPDATE portal_waves SET ${updates.join(', ')} WHERE wave_id = ?`).run(...params);
  }

  // ============ PUBLIC EVENT PAGES (v2.68.0) ============

  // The slug is the public URL, so this is the entry point for every public
  // event request. Only ever returns waves an admin put in the portal.
  // v2.92.0 — the reverse lookup, for deciding whether a wave is published at
  // all before queueing anything for its followers.
  getPortalWaveByWaveId(waveId) {
    return this.db.prepare(`
      SELECT pw.*, w.title FROM portal_waves pw
      JOIN waves w ON w.id = pw.wave_id
      WHERE pw.wave_id = ?
    `).get(waveId);
  }

  getPortalWaveBySlug(slug) {
    return this.db.prepare(`
      SELECT pw.*, w.title, w.topic, w.privacy, w.encrypted
      FROM portal_waves pw
      JOIN waves w ON w.id = pw.wave_id
      WHERE pw.slug = ?
    `).get(slug);
  }

  // Upcoming (and optionally past) events for a wave, for public display.
  // Public event lists, with recurring events expanded into occurrences.
  // `horizonDays` bounds how far ahead a repeating event is projected.
  getPublicWaveEvents(waveId, { includePast = false, limit = 100, horizonDays = 365 } = {}) {
    // Local date, not UTC. event_date is a plain YYYY-MM-DD in the organiser's
    // own day, so comparing against the UTC date drops tonight's events the
    // moment UTC rolls over — west of Greenwich that is early evening, exactly
    // when someone is looking for what's on tonight.
    const today = localDateString();
    const rows = this.db.prepare(`
      SELECT *
      FROM events
      WHERE wave_id = ?
        -- Scope, not just wave_id: an event moved out of a wave keeps its old
        -- wave_id in some historical rows, and matching on wave_id alone would
        -- leave it on that wave's public page after it had been moved away.
        AND scope = 'wave'
        -- Legacy rows store a bare MM-DD for annual events. The calendar's own
        -- expander already skips them (the date won't parse); a public page has
        -- nowhere sensible to put one either, so don't publish them.
        AND LENGTH(event_date) = 10
        -- A recurring event's stored date is only its anchor: the series can
        -- still have upcoming occurrences long after it. Filtering on the
        -- anchor would hide those, so let recurring rows through and let the
        -- expansion decide.
        ${includePast ? '' : "AND (event_date >= ? OR (recurrence IS NOT NULL AND recurrence != ''))"}
      ORDER BY event_date ASC, COALESCE(event_time, '00:00') ASC
      LIMIT ?
    `).all(...(includePast ? [waveId, limit] : [waveId, today, limit]));

    return this.expandForPublic(rows, { includePast, horizonDays, limit });
  }

  // Shared tail for the public list queries: expand recurrences over the
  // display window, then trim back to the requested size.
  expandForPublic(rows, { includePast = false, horizonDays = 365, limit = 100 } = {}) {
    const from = includePast ? new Date(2000, 0, 1) : new Date(new Date().setHours(0, 0, 0, 0));
    const to = new Date();
    to.setDate(to.getDate() + horizonDays);
    const expanded = expandRecurrences(rows.map(r => this.rowToEvent(r)), from, to);
    expanded.sort((a, b) =>
      a.eventDate.localeCompare(b.eventDate) ||
      String(a.eventTime || '00:00').localeCompare(String(b.eventTime || '00:00')));
    return expanded.slice(0, limit);
  }

  // Everything publicly visible across the instance, in date order: events from
  // any portal wave that has publishing switched on, plus server-scope events
  // when the operator has opted in. Each row carries the slug it belongs to so
  // the index can link straight to the right detail page.
  getPublicEventsIndex({ includeServer = false, includePast = false, limit = 200, horizonDays = 365 } = {}) {
    const today = localDateString();
    // Let recurring rows through regardless of their anchor date; the expansion
    // below decides which occurrences actually fall in the window.
    const dateClause = includePast
      ? ''
      : "AND (e.event_date >= ? OR (e.recurrence IS NOT NULL AND e.recurrence != ''))";
    const params = [];

    let sql = `
      SELECT e.id, e.title, e.description, e.event_date, e.event_time, e.event_end_time,
             e.timezone, e.location, e.category, e.rsvp_enabled, e.scope,
             e.recurrence, e.recurrence_end_date,
             COALESCE(e.event_time, '00:00') AS sort_time,
             pw.slug AS slug, COALESCE(pw.label, w.title) AS source_title
      FROM events e
      JOIN portal_waves pw ON pw.wave_id = e.wave_id
      JOIN waves w ON w.id = e.wave_id
      WHERE e.scope = 'wave' AND pw.events_enabled = 1 AND pw.slug IS NOT NULL
        AND LENGTH(e.event_date) = 10
        ${dateClause}
    `;
    if (!includePast) params.push(today);

    if (includeServer) {
      sql += `
        UNION ALL
        SELECT e.id, e.title, e.description, e.event_date, e.event_time, e.event_end_time,
               e.timezone, e.location, e.category, e.rsvp_enabled, e.scope,
               e.recurrence, e.recurrence_end_date,
               COALESCE(e.event_time, '00:00') AS sort_time,
               NULL AS slug, NULL AS source_title
        FROM events e
        WHERE e.scope = 'server' AND LENGTH(e.event_date) = 10 ${dateClause}
      `;
      if (!includePast) params.push(today);
    }

    sql += ` ORDER BY event_date ASC, sort_time ASC LIMIT ?`;
    // Fetch generously before expanding: a recurring row is one database row but
    // many occurrences, and trimming happens after expansion.
    params.push(limit * 4);
    const rows = this.db.prepare(sql).all(...params);

    // Carry slug/source through the expansion — expandRecurrences spreads the
    // whole object, so the extra fields survive onto each occurrence.
    const expanded = expandForPublicRows(rows.map(r => ({
      ...this.rowToEvent(r), slug: r.slug, source_title: r.source_title, scope: r.scope,
    })), { includePast, horizonDays, limit });
    return expanded;
  }

  // A server-scope event, for its own public page. Deliberately separate from
  // getPublicEvent so a wave slug can never be used to reach one, or vice versa.
  getPublicServerEvent(eventId) {
    const row = this.db.prepare(
      `SELECT * FROM events WHERE id = ? AND scope = 'server'`
    ).get(eventId);
    return row ? this.rowToEvent(row) : null;
  }

  // Only the wave's own (v2.185.7 [SECURITY]): a personal event could once be
  // saved with a wave's id, and such a row must not open by the wave's address.
  getPublicEvent(waveId, eventId) {
    const row = this.db.prepare(
      `SELECT * FROM events WHERE id = ? AND wave_id = ? AND scope = 'wave'`
    ).get(eventId, waveId);
    return row ? this.rowToEvent(row) : null;
  }

  // Guest RSVPs. Email is stored encrypted at rest with a hash alongside it for
  // lookup — the same shape the users table uses.
  createOrUpdateGuestRsvp({ id, eventId, name, email, guestCount, status, cancelTokenHash }) {
    const enc = encryptEmail(email);
    const hash = hashEmail(email);
    const now = new Date().toISOString();
    // One RSVP per email per event: a repeat submission updates rather than
    // stacking duplicates (and keeps the original cancel token working).
    const existing = this.db.prepare(
      `SELECT id FROM event_rsvp_guest WHERE event_id = ? AND email_hash = ?`
    ).get(eventId, hash);
    if (existing) {
      this.db.prepare(`
        UPDATE event_rsvp_guest
        SET name = ?, guest_count = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(name, guestCount, status, now, existing.id);
      return { id: existing.id, updated: true };
    }
    this.db.prepare(`
      INSERT INTO event_rsvp_guest
        (id, event_id, name, email_encrypted, email_iv, email_hash, guest_count, status, cancel_token_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, eventId, name, enc?.encrypted || null, enc?.iv || null, hash,
           guestCount, status, cancelTokenHash, now);
    return { id, updated: false };
  }

  // Occurrences of one event within a window. Used to check that a ?date= on a
  // public URL is a date the recurrence rule actually generates.
  expandEventOccurrences(event, from, to) {
    return expandRecurrences([event], from, to);
  }

  // Members and guests RSVP into two different tables. Count them together, and
  // do not count the same person twice: someone who RSVP'd as a guest and later
  // signed in and RSVP'd as themselves is matched on their account email.
  getRsvpCountsCombined(eventId) {
    const out = { going: 0, maybe: 0, not_going: 0, guests: 0 };

    const memberRows = this.db.prepare(`
      SELECT r.status, COUNT(*) AS n
      FROM event_rsvp r WHERE r.event_id = ? GROUP BY r.status
    `).all(eventId);
    for (const r of memberRows) out[r.status] = (out[r.status] || 0) + r.n;

    // Guest rows whose email matches a member who already RSVP'd to this event
    // are the same human — skip them rather than counting the person twice.
    const guestRows = this.db.prepare(`
      SELECT g.status, COUNT(*) AS people, COALESCE(SUM(g.guest_count), 0) AS guests
      FROM event_rsvp_guest g
      WHERE g.event_id = ?
        AND g.email_hash NOT IN (
          SELECT u.email_hash FROM event_rsvp r
          JOIN users u ON u.id = r.user_id
          WHERE r.event_id = ? AND u.email_hash IS NOT NULL
        )
      GROUP BY g.status
    `).all(eventId, eventId);
    for (const r of guestRows) {
      out[r.status] = (out[r.status] || 0) + r.people;
      if (r.status === 'going') out.guests += r.guests;
    }

    // Members count as one head each unless they brought guests.
    out.guests += out.going - (guestRows.find(r => r.status === 'going')?.people || 0);
    return out;
  }

  // Public-safe counts only — never the attendee list.
  getGuestRsvpCounts(eventId) {
    const rows = this.db.prepare(`
      SELECT status, COUNT(*) AS people, COALESCE(SUM(guest_count), 0) AS guests
      FROM event_rsvp_guest WHERE event_id = ? GROUP BY status
    `).all(eventId);
    const out = { going: 0, maybe: 0, not_going: 0, guests: 0 };
    for (const r of rows) {
      out[r.status] = r.people;
      if (r.status === 'going') out.guests = r.guests;
    }
    return out;
  }

  // Moderator-only: the actual attendee list, emails decrypted for display.
  // ===== Followers (v2.92.0) — email-only subscribers, no account =====

  /**
   * Find or create by email. A repeat sign-up returns the existing record
   * rather than stacking duplicates, so someone who signs up twice does not end
   * up with two unsubscribe links, only one of which works.
   *
   * Returns { follower, created, verifyToken }. verifyToken is the RAW token and
   * is returned exactly once, at creation — only its hash is stored.
   */
  createOrGetFollower({ name, email, frequency = 'daily' }) {
    const hash = hashEmail(email);
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT * FROM followers WHERE email_hash = ?').get(hash);
    if (existing) {
      if (name && !existing.name) {
        this.db.prepare('UPDATE followers SET name = ?, updated_at = ? WHERE id = ?').run(name, now, existing.id);
      }
      // Still unconfirmed? Hand the SAME pending token back so the caller can
      // resend it. Someone signing up a second time has usually lost the first
      // email, and telling them to check their inbox while sending nothing is
      // how they conclude the thing is broken.
      const pending = (!existing.verified_at && existing.verify_token_enc)
        ? decryptEmail(existing.verify_token_enc, existing.verify_token_iv)
        : null;
      return {
        follower: this.rowToFollower(existing),
        created: false,
        verifyToken: (pending && !String(pending).startsWith('[protected:')) ? pending : null,
      };
    }

    const enc = encryptEmail(email);
    const verifyToken = crypto.randomBytes(24).toString('hex');
    const unsubToken = crypto.randomBytes(24).toString('hex');
    const id = `flw-${crypto.randomUUID()}`;
    // encryptEmail returns null when EMAIL_ENCRYPTION_KEY is unset. Degrade the
    // same way guest RSVP does rather than throwing: the hash still dedupes, and
    // an instance with no key cannot send mail anyway.
    const verifyEnc = encryptEmail(verifyToken);
    const unsubEnc = encryptEmail(unsubToken);
    this.db.prepare(`
      INSERT INTO followers (id, name, email_encrypted, email_iv, email_hash,
        verify_token_hash, verify_token_enc, verify_token_iv,
        unsubscribe_token_hash, unsubscribe_token_enc, unsubscribe_token_iv,
        frequency, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, name || null, enc?.encrypted || null, enc?.iv || null, hash,
      crypto.createHash('sha256').update(verifyToken).digest('hex'),
      verifyEnc?.encrypted || null, verifyEnc?.iv || null,
      crypto.createHash('sha256').update(unsubToken).digest('hex'),
      unsubEnc?.encrypted || null, unsubEnc?.iv || null,
      ['immediate', 'daily', 'weekly'].includes(frequency) ? frequency : 'daily', now);

    const row = this.db.prepare('SELECT * FROM followers WHERE id = ?').get(id);
    return { follower: this.rowToFollower(row), created: true, verifyToken, unsubscribeToken: unsubToken };
  }

  rowToFollower(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name || null,
      verified: !!row.verified_at,
      verifiedAt: row.verified_at || null,
      frequency: row.frequency,
      lastDigestAt: row.last_digest_at || null,
      createdAt: row.created_at,
    };
  }

  /** The stable unsubscribe token, for putting a working link in every email. */
  isFollowerVerified(followerId) {
    const row = this.db.prepare('SELECT verified_at FROM followers WHERE id = ?').get(followerId);
    return !!(row && row.verified_at);
  }

  getFollowerUnsubscribeToken(followerId) {
    const row = this.db.prepare(
      'SELECT unsubscribe_token_enc, unsubscribe_token_iv FROM followers WHERE id = ?'
    ).get(followerId);
    if (!row || !row.unsubscribe_token_enc) return null;
    const token = decryptEmail(row.unsubscribe_token_enc, row.unsubscribe_token_iv);
    return token && !String(token).startsWith('[protected:') ? token : null;
  }

  getFollowerEmail(followerId) {
    const row = this.db.prepare('SELECT email_encrypted, email_iv FROM followers WHERE id = ?').get(followerId);
    return row ? decryptEmail(row.email_encrypted, row.email_iv) : null;
  }

  /** Consumes the verification token; returns the follower or null. */
  verifyFollowerByToken(rawToken) {
    const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const row = this.db.prepare('SELECT * FROM followers WHERE verify_token_hash = ?').get(hash);
    if (!row) return null;
    const now = new Date().toISOString();
    // Token is single-use: cleared on confirm, so a forwarded email cannot be
    // replayed and a spent link looks exactly like a forged one.
    this.db.prepare('UPDATE followers SET verified_at = COALESCE(verified_at, ?), verify_token_hash = NULL, updated_at = ? WHERE id = ?')
      .run(now, now, row.id);
    return this.rowToFollower(this.db.prepare('SELECT * FROM followers WHERE id = ?').get(row.id));
  }

  getFollowerByUnsubscribeToken(rawToken) {
    const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const row = this.db.prepare('SELECT * FROM followers WHERE unsubscribe_token_hash = ?').get(hash);
    return row ? this.rowToFollower(row) : null;
  }

  /** One link stops everything. The record goes rather than being flagged —
   *  an address that asked to be forgotten should not sit in the table. */
  deleteFollowerByUnsubscribeToken(rawToken) {
    const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
    return this.db.prepare('DELETE FROM followers WHERE unsubscribe_token_hash = ?').run(hash).changes > 0;
  }

  setFollowerFrequencyByToken(rawToken, frequency) {
    if (!['immediate', 'daily', 'weekly'].includes(frequency)) return false;
    const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
    return this.db.prepare('UPDATE followers SET frequency = ?, updated_at = ? WHERE unsubscribe_token_hash = ?')
      .run(frequency, new Date().toISOString(), hash).changes > 0;
  }

  subscribeFollowerToWave(followerId, waveId) {
    this.db.prepare(`
      INSERT OR IGNORE INTO follower_subscriptions (follower_id, wave_id, created_at) VALUES (?, ?, ?)
    `).run(followerId, waveId, new Date().toISOString());
  }

  // Only waves still on the portal: a follower has no account, and a wave taken
  // off it may have been given another title since (v2.185.5).
  getFollowerSubscriptions(followerId) {
    return this.db.prepare(`
      SELECT s.wave_id, w.title FROM follower_subscriptions s
      JOIN waves w ON w.id = s.wave_id
      JOIN portal_waves pw ON pw.wave_id = s.wave_id WHERE s.follower_id = ?
    `).all(followerId);
  }

  /**
   * Fan one new item out to everyone following that wave. Only VERIFIED
   * followers are queued — an unconfirmed address must never accumulate a
   * backlog waiting to be sent the moment it confirms.
   */
  enqueueForWaveFollowers({ waveId, kind, refId, title, summary }) {
    const followers = this.db.prepare(`
      SELECT f.id FROM followers f
      JOIN follower_subscriptions s ON s.follower_id = f.id
      WHERE s.wave_id = ? AND f.verified_at IS NOT NULL
    `).all(waveId);
    if (!followers.length) return 0;

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO follower_digest_queue (id, follower_id, wave_id, kind, ref_id, title, summary, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const run = this.db.transaction(() => {
      for (const f of followers) {
        stmt.run(`dq-${crypto.randomUUID()}`, f.id, waveId, kind, refId || null, title || null, summary || null, now);
      }
    });
    run();
    return followers.length;
  }

  /** Verified followers with something waiting. The caller decides who is due. */
  getFollowersWithPendingDigest() {
    return this.db.prepare(`
      SELECT f.*, COUNT(q.id) AS pending
      FROM followers f
      JOIN follower_digest_queue q ON q.follower_id = f.id AND q.sent_at IS NULL
      WHERE f.verified_at IS NOT NULL
      GROUP BY f.id
    `).all();
  }

  getPendingDigestItems(followerId) {
    return this.db.prepare(`
      SELECT id, wave_id, kind, ref_id, title, summary, occurred_at
      FROM follower_digest_queue
      WHERE follower_id = ? AND sent_at IS NULL
      ORDER BY occurred_at ASC
    `).all(followerId);
  }

  dropDigestItems(ids) {
    const stmt = this.db.prepare('DELETE FROM follower_digest_queue WHERE id = ?');
    this.db.transaction(() => { for (const id of ids) stmt.run(id); })();
  }

  markDigestItemsSent(ids) {
    if (!ids || !ids.length) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare('UPDATE follower_digest_queue SET sent_at = ? WHERE id = ?');
    const run = this.db.transaction(() => { for (const id of ids) stmt.run(now, id); });
    run();
    this.db.prepare('UPDATE followers SET last_digest_at = ? WHERE id = (SELECT follower_id FROM follower_digest_queue WHERE id = ?)')
      .run(now, ids[0]);
  }

  /** Housekeeping: unconfirmed sign-ups are not kept indefinitely. */
  purgeUnverifiedFollowers(olderThanDays = 7) {
    const cutoff = new Date(Date.now() - olderThanDays * 86400000).toISOString();
    return this.db.prepare('DELETE FROM followers WHERE verified_at IS NULL AND created_at < ?').run(cutoff).changes;
  }

  linkGuestRsvpToFollower(guestRsvpId, followerId) {
    this.db.prepare('UPDATE event_rsvp_guest SET follower_id = ? WHERE id = ?').run(followerId, guestRsvpId);
  }

  getGuestRsvpsForEvent(eventId) {
    return this.db.prepare(`
      SELECT id, name, email_encrypted, email_iv, guest_count, status, created_at, updated_at
      FROM event_rsvp_guest WHERE event_id = ? ORDER BY created_at ASC
    `).all(eventId).map(r => ({
      id: r.id,
      name: r.name,
      email: decryptEmail(r.email_encrypted, r.email_iv),
      guestCount: r.guest_count,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  // Everyone who has RSVP'd to an event — members and guests in one list, in
  // the order they responded. The counts have always combined the two tables;
  // this makes the attendee list agree with them instead of showing half.
  getAllRsvpsForEvent(eventId) {
    const members = this.db.prepare(`
      SELECT r.user_id, r.status, r.created_at, r.updated_at,
             u.handle, u.display_name, u.email_hash
      FROM event_rsvp r JOIN users u ON u.id = r.user_id
      WHERE r.event_id = ? ORDER BY r.created_at ASC
    `).all(eventId).map(r => ({
      id: r.user_id,
      via: 'member',
      name: r.display_name || r.handle,
      handle: r.handle,
      email: null,          // members are identified by handle, not address
      emailHash: r.email_hash,
      guestCount: 1,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));

    // Drop guest rows belonging to a member who also RSVP'd — same human,
    // matching how getRsvpCountsCombined() counts them.
    const memberHashes = new Set(members.map(m => m.emailHash).filter(Boolean));
    const guests = this.getGuestRsvpsForEvent(eventId)
      .map(g => ({ ...g, via: 'guest', handle: null }))
      .filter(g => !(g.email && memberHashes.has(hashEmail(g.email))));

    return [...members, ...guests]
      .map(({ emailHash, ...rest }) => rest)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  // Guests who RSVP'd to an event, with their addresses, for reminder emails.
  // Separate from getGuestRsvpsForEvent because this one is only ever used by
  // the reminder job and carries the row id needed for bookkeeping.
  getGuestRsvpsForReminder(eventId) {
    return this.db.prepare(`
      SELECT id, name, email_encrypted, email_iv, status, guest_count, follower_id
      FROM event_rsvp_guest WHERE event_id = ?
    `).all(eventId).map(r => ({
      id: r.id,
      name: r.name,
      email: decryptEmail(r.email_encrypted, r.email_iv),
      status: r.status,
      guestCount: r.guest_count,
      // v2.92.0 — the caller skips reminders to an unconfirmed address. Without
      // selecting this the check reads undefined and silently never fires.
      follower_id: r.follower_id || null,
    })).filter(g => !!g.email);
  }

  wasGuestReminderSent(eventId, guestRsvpId, window) {
    return !!this.db.prepare(
      `SELECT 1 FROM event_reminder_sent_guest WHERE event_id=? AND guest_rsvp_id=? AND window=?`
    ).get(eventId, guestRsvpId, window);
  }

  markGuestReminderSent(eventId, guestRsvpId, window) {
    this.db.prepare(`
      INSERT OR IGNORE INTO event_reminder_sent_guest (id, event_id, guest_rsvp_id, window, sent_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(`grem-${crypto.randomUUID()}`, eventId, guestRsvpId, window, new Date().toISOString());
  }

  // Issue a fresh cancellation token for a reminder email and store only its
  // hash. Until v2.146.1 each new one replaced the last, so a reminder that
  // never arrived left the guest's earlier links dead. Every link a guest was
  // sent now keeps working until the RSVP itself goes.
  rotateGuestCancelToken(guestRsvpId) {
    const token = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    this.db.prepare(`INSERT INTO guest_cancel_tokens (token_hash, guest_rsvp_id, created_at) VALUES (?, ?, ?)`)
      .run(hash, guestRsvpId, new Date().toISOString());
    return token;
  }

  cancelGuestRsvpByToken(cancelTokenHash) {
    const viaEmail = this.db.prepare(`SELECT guest_rsvp_id FROM guest_cancel_tokens WHERE token_hash = ?`).get(cancelTokenHash);
    if (viaEmail) {
      return this.db.prepare(`DELETE FROM event_rsvp_guest WHERE id = ?`).run(viaEmail.guest_rsvp_id).changes > 0;
    }
    return this.db.prepare(
      `DELETE FROM event_rsvp_guest WHERE cancel_token_hash = ?`
    ).run(cancelTokenHash).changes > 0;
  }

  getPortalMessages(waveId, { limit = 50, before = null } = {}) {
    const params = [waveId];
    let cursor = '';
    if (before) {
      const ref = this.db.prepare(`SELECT created_at FROM pings WHERE id = ?`).get(before);
      if (ref) { cursor = `AND p.created_at < ?`; params.push(ref.created_at); }
    }
    params.push(limit);
    return this.db.prepare(`
      SELECT p.id, p.content, p.created_at, p.encrypted, p.nonce,
             p.author_id, u.display_name, u.handle, u.avatar, u.avatar_url
      FROM pings p
      JOIN users u ON u.id = p.author_id
      WHERE p.wave_id = ? AND p.deleted = 0 AND p.parent_id IS NULL
        ${cursor}
      ORDER BY p.created_at DESC
      LIMIT ?
    `).all(...params);
  }

  // ============ Jellyfin Integration Methods (v2.14.0) ============

  /**
   * Add a Jellyfin server connection for a user
   */
  createJellyfinConnection({ userId, serverUrl, accessToken, jellyfinUserId, serverName }) {
    const id = `jfconn-${uuidv4()}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO jellyfin_connections (id, user_id, server_url, access_token, jellyfin_user_id, server_name, status, last_connected, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(id, userId, serverUrl, accessToken, jellyfinUserId, serverName, now, now);

    return this.getJellyfinConnection(id);
  }

  /**
   * Get a Jellyfin connection by ID
   */
  getJellyfinConnection(connectionId) {
    const row = this.db.prepare(`
      SELECT * FROM jellyfin_connections WHERE id = ?
    `).get(connectionId);

    if (!row) return null;

    return {
      id: row.id,
      userId: row.user_id,
      serverUrl: row.server_url,
      accessToken: row.access_token,
      jellyfinUserId: row.jellyfin_user_id,
      serverName: row.server_name,
      status: row.status,
      lastConnected: row.last_connected,
      createdAt: row.created_at,
    };
  }

  /**
   * Get all Jellyfin connections for a user
   */
  getJellyfinConnectionsByUser(userId) {
    const rows = this.db.prepare(`
      SELECT * FROM jellyfin_connections
      WHERE user_id = ? AND status = 'active'
      ORDER BY created_at DESC
    `).all(userId);

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      serverUrl: row.server_url,
      accessToken: row.access_token,
      jellyfinUserId: row.jellyfin_user_id,
      serverName: row.server_name,
      status: row.status,
      lastConnected: row.last_connected,
      createdAt: row.created_at,
    }));
  }

  /**
   * Update Jellyfin connection
   */
  // Stored Jellyfin or Plex access tokens, for converting their encryption
  // (v2.156.1). Only the token column is ever read or written here.
  mediaTokenRows(provider) {
    const table = provider === 'plex' ? 'plex_connections' : 'jellyfin_connections';
    return this.db.prepare(`SELECT id, access_token AS token FROM ${table}`).all();
  }

  saveMediaTokens(provider, convert) {
    const table = provider === 'plex' ? 'plex_connections' : 'jellyfin_connections';
    const save = this.db.prepare(`UPDATE ${table} SET access_token = ? WHERE id = ?`);
    return this.db.transaction(() => convert(this.mediaTokenRows(provider), (id, value) => save.run(value, id)))();
  }

  updateJellyfinConnection(connectionId, updates) {
    const allowedFields = ['access_token', 'jellyfin_user_id', 'server_name', 'status', 'last_connected'];
    const sets = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
      const dbKey = key.replace(/([A-Z])/g, '_$1').toLowerCase(); // camelCase to snake_case
      if (allowedFields.includes(dbKey)) {
        sets.push(`${dbKey} = ?`);
        values.push(value);
      }
    }

    if (sets.length === 0) return false;

    values.push(connectionId);
    this.db.prepare(`UPDATE jellyfin_connections SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return true;
  }

  /**
   * Update connection last_connected timestamp
   */
  touchJellyfinConnection(connectionId) {
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE jellyfin_connections SET last_connected = ? WHERE id = ?`).run(now, connectionId);
  }

  /**
   * Delete a Jellyfin connection
   */
  deleteJellyfinConnection(connectionId) {
    const result = this.db.prepare(`DELETE FROM jellyfin_connections WHERE id = ?`).run(connectionId);
    return result.changes > 0;
  }

  /**
   * Verify user owns a Jellyfin connection (for auth checks)
   */
  userOwnsJellyfinConnection(userId, connectionId) {
    const row = this.db.prepare(`
      SELECT id FROM jellyfin_connections WHERE id = ? AND user_id = ?
    `).get(connectionId, userId);
    return !!row;
  }

  createMediaShare({ provider, connectionId, itemId, waveId, ownerId }) {
    const id = `share-${uuidv4()}`;
    this.db.prepare(`INSERT INTO media_shares (id, provider, connection_id, item_id, wave_id, owner_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, provider, connectionId, itemId, waveId, ownerId, new Date().toISOString());
    return this.getMediaShare(id);
  }

  getMediaShare(id) {
    return this.db.prepare(`SELECT id, provider, connection_id AS connectionId, item_id AS itemId,
      wave_id AS waveId, owner_id AS ownerId, created_at AS createdAt FROM media_shares WHERE id = ?`).get(id) || null;
  }

  deleteMediaShare(id, ownerId) {
    return this.db.prepare('DELETE FROM media_shares WHERE id = ? AND owner_id = ?').run(id, ownerId).changes > 0;
  }

  // ---- Watch Party Methods ----

  /**
   * Create a watch party
   */
  createWatchParty({ waveId, hostUserId, provider = 'jellyfin', connectionId, itemId, mediaTitle, mediaType }) {
    const id = `wp-${uuidv4()}`;
    const now = new Date().toISOString();

    // End any existing active party in this wave
    this.db.prepare(`
      UPDATE watch_parties SET status = 'ended', ended_at = ?
      WHERE wave_id = ? AND status = 'active'
    `).run(now, waveId);

    this.db.prepare(`
      INSERT INTO watch_parties (id, wave_id, host_user_id, provider, connection_id, item_id, media_title, media_type, status, playback_position, is_playing, last_sync_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 0, ?, ?)
    `).run(id, waveId, hostUserId, provider, connectionId, itemId, mediaTitle, mediaType, now, now);

    return this.getWatchParty(id);
  }

  /**
   * Get a watch party by ID
   */
  getWatchParty(partyId) {
    const row = this.db.prepare(`
      SELECT wp.*, u.handle as host_handle, u.display_name as host_name, u.avatar as host_avatar
      FROM watch_parties wp
      LEFT JOIN users u ON wp.host_user_id = u.id
      WHERE wp.id = ?
    `).get(partyId);

    if (!row) return null;

    return watchPartyFromRow(row);
  }

  /**
   * Get active watch party for a wave
   */
  getActiveWatchPartyWaveIds() {
    return this.db.prepare("SELECT DISTINCT wave_id FROM watch_parties WHERE status = 'active'").all().map(r => r.wave_id);
  }

  getActiveWatchPartyForWave(waveId) {
    const row = this.db.prepare(`
      SELECT wp.*, u.handle as host_handle, u.display_name as host_name, u.avatar as host_avatar
      FROM watch_parties wp
      LEFT JOIN users u ON wp.host_user_id = u.id
      WHERE wp.wave_id = ? AND wp.status = 'active'
    `).get(waveId);

    if (!row) return null;

    return watchPartyFromRow(row);
  }

  /**
   * Update watch party playback state
   */
  updateWatchPartyPlayback(partyId, { playbackPosition, isPlaying }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE watch_parties SET playback_position = ?, is_playing = ?, last_sync_at = ?
      WHERE id = ? AND status = 'active'
    `).run(playbackPosition, isPlaying ? 1 : 0, now, partyId);
  }

  /**
   * End a watch party
   */
  endWatchParty(partyId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE watch_parties SET status = 'ended', ended_at = ?
      WHERE id = ? AND status = 'active'
    `).run(now, partyId);
    return result.changes > 0;
  }

  /**
   * Check if user is host of a watch party
   */
  isWatchPartyHost(partyId, userId) {
    const row = this.db.prepare(`
      SELECT id FROM watch_parties WHERE id = ? AND host_user_id = ?
    `).get(partyId, userId);
    return !!row;
  }

  // ---- Jellyfin Feed Import Methods ----

  /**
   * Import a Jellyfin video to the feed
   */
  createJellyfinFeedImport({ userId, connectionId, jellyfinItemId, title, thumbnailUrl, durationTicks, mediaType }) {
    const id = `jfimport-${uuidv4()}`;
    const now = new Date().toISOString();

    // Use INSERT OR REPLACE to update existing imports
    this.db.prepare(`
      INSERT OR REPLACE INTO jellyfin_feed_imports (id, user_id, connection_id, jellyfin_item_id, title, thumbnail_url, duration_ticks, media_type, imported_at)
      VALUES (
        COALESCE((SELECT id FROM jellyfin_feed_imports WHERE user_id = ? AND jellyfin_item_id = ?), ?),
        ?, ?, ?, ?, ?, ?, ?, ?
      )
    `).run(userId, jellyfinItemId, id, userId, connectionId, jellyfinItemId, title, thumbnailUrl, durationTicks, mediaType || 'Video', now);

    return this.getJellyfinFeedImport(userId, jellyfinItemId);
  }

  /**
   * Get a specific Jellyfin feed import
   */
  getJellyfinFeedImport(userId, jellyfinItemId) {
    const row = this.db.prepare(`
      SELECT fi.*, jc.server_url
      FROM jellyfin_feed_imports fi
      LEFT JOIN jellyfin_connections jc ON fi.connection_id = jc.id
      WHERE fi.user_id = ? AND fi.jellyfin_item_id = ?
    `).get(userId, jellyfinItemId);

    if (!row) return null;

    return {
      id: row.id,
      userId: row.user_id,
      connectionId: row.connection_id,
      jellyfinItemId: row.jellyfin_item_id,
      title: row.title,
      thumbnailUrl: row.thumbnail_url,
      durationTicks: row.duration_ticks,
      mediaType: row.media_type,
      serverUrl: row.server_url,
      importedAt: row.imported_at,
    };
  }

  /**
   * Get all Jellyfin feed imports for a user
   */
  getJellyfinFeedImportsByUser(userId) {
    const rows = this.db.prepare(`
      SELECT fi.*, jc.server_url, jc.server_name
      FROM jellyfin_feed_imports fi
      LEFT JOIN jellyfin_connections jc ON fi.connection_id = jc.id
      WHERE fi.user_id = ?
      ORDER BY fi.imported_at DESC
    `).all(userId);

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      connectionId: row.connection_id,
      jellyfinItemId: row.jellyfin_item_id,
      title: row.title,
      thumbnailUrl: row.thumbnail_url,
      durationTicks: row.duration_ticks,
      mediaType: row.media_type,
      serverUrl: row.server_url,
      serverName: row.server_name,
      importedAt: row.imported_at,
    }));
  }

  /**
   * Delete a Jellyfin feed import
   */
  deleteJellyfinFeedImport(importId, userId) {
    const result = this.db.prepare(`
      DELETE FROM jellyfin_feed_imports WHERE id = ? AND user_id = ?
    `).run(importId, userId);
    return result.changes > 0;
  }

  /**
   * Delete all feed imports for a connection (when connection is deleted)
   */
  deleteJellyfinFeedImportsByConnection(connectionId) {
    const result = this.db.prepare(`
      DELETE FROM jellyfin_feed_imports WHERE connection_id = ?
    `).run(connectionId);
    return result.changes;
  }

  // ============ Plex Integration Methods (v2.15.0) ============

  /**
   * Add a Plex server connection for a user
   */
  createPlexConnection({ userId, serverUrl, accessToken, plexUserId, serverName, machineIdentifier }) {
    const id = `plex-${uuidv4()}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO plex_connections (id, user_id, server_url, access_token, plex_user_id, server_name, machine_identifier, status, last_connected, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(id, userId, serverUrl, accessToken, plexUserId, serverName, machineIdentifier, now, now);

    return this.getPlexConnection(id);
  }

  /**
   * Get a Plex connection by ID
   */
  getPlexConnection(connectionId) {
    const row = this.db.prepare(`
      SELECT * FROM plex_connections WHERE id = ?
    `).get(connectionId);

    if (!row) return null;

    return {
      id: row.id,
      userId: row.user_id,
      serverUrl: row.server_url,
      accessToken: row.access_token,
      plexUserId: row.plex_user_id,
      serverName: row.server_name,
      machineIdentifier: row.machine_identifier,
      status: row.status,
      lastConnected: row.last_connected,
      createdAt: row.created_at,
    };
  }

  /**
   * Get all Plex connections for a user
   */
  getPlexConnectionsByUser(userId) {
    const rows = this.db.prepare(`
      SELECT * FROM plex_connections
      WHERE user_id = ? AND status = 'active'
      ORDER BY created_at DESC
    `).all(userId);

    return rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      serverUrl: row.server_url,
      accessToken: row.access_token,
      plexUserId: row.plex_user_id,
      serverName: row.server_name,
      machineIdentifier: row.machine_identifier,
      status: row.status,
      lastConnected: row.last_connected,
      createdAt: row.created_at,
    }));
  }

  /**
   * Update Plex connection
   */
  updatePlexConnection(connectionId, updates) {
    const allowedFields = ['access_token', 'plex_user_id', 'server_name', 'machine_identifier', 'status', 'last_connected'];
    const sets = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
      const dbKey = key.replace(/([A-Z])/g, '_$1').toLowerCase(); // camelCase to snake_case
      if (allowedFields.includes(dbKey)) {
        sets.push(`${dbKey} = ?`);
        values.push(value);
      }
    }

    if (sets.length === 0) return false;

    values.push(connectionId);
    this.db.prepare(`UPDATE plex_connections SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return true;
  }

  /**
   * Update connection last_connected timestamp
   */
  touchPlexConnection(connectionId) {
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE plex_connections SET last_connected = ? WHERE id = ?`).run(now, connectionId);
  }

  /**
   * Delete a Plex connection
   */
  deletePlexConnection(connectionId) {
    const result = this.db.prepare(`DELETE FROM plex_connections WHERE id = ?`).run(connectionId);
    return result.changes > 0;
  }

  /**
   * Verify user owns a Plex connection (for auth checks)
   */
  userOwnsPlexConnection(userId, connectionId) {
    const row = this.db.prepare(`
      SELECT id FROM plex_connections WHERE id = ? AND user_id = ?
    `).get(connectionId, userId);
    return !!row;
  }

  // ============ Video Feed Methods (v2.8.0) ============

  /**
   * Get video feed for a user
   * Returns videos from public waves and waves the user participates in
   * Excludes encrypted videos and videos from blocked users
   * @param {string} userId - The user ID
   * @param {number} limit - Max videos to return (default 10, max 50)
   * @param {string} cursor - Cursor for pagination (ping ID)
   * @param {number} seed - Random seed for consistent shuffle within session
   * @returns {Object} { videos: [], hasMore: boolean, nextCursor: string }
   */
  // Video Feed Recommendation Algorithm (v2.10.0)
  // Scores videos based on user preferences and engagement
  // Scoring: -100 own video, +50 liked creator, +30 contact, +100 unseen, -80 watched, +random(0-30)
  getVideoFeedForUser(userId, limit = 10, cursor = null, seed = null, { skipWave = () => false } = {}) {
    limit = Math.min(Math.max(1, limit), 50);

    // Get blocked users for this user
    const blockedUsers = this.blockedIdsFor(userId);

    // Get users who have opted out of video feed (showInFeed: false)
    const optedOutUsers = this.db.prepare(`
      SELECT id FROM users WHERE json_extract(preferences, '$.videoFeed.showInFeed') = false
    `).all().map(r => r.id);

    const excludedUsers = [...new Set([...blockedUsers, ...optedOutUsers])];

    // Get user's contacts for scoring boost
    const contacts = this.db.prepare(`
      SELECT contact_id FROM contacts WHERE user_id = ?
    `).all(userId).map(r => r.contact_id);
    const contactSet = new Set(contacts);

    // Get creators the user has reacted to (liked)
    const likedCreators = this.db.prepare(`
      SELECT DISTINCT p.author_id
      FROM pings p
      WHERE p.reactions LIKE ?
        AND p.author_id != ?
    `).all(`%"${userId}"%`, userId).map(r => r.author_id);
    const likedCreatorSet = new Set(likedCreators);

    // Get videos the user has already viewed
    const viewedVideos = this.db.prepare(`
      SELECT prb.ping_id
      FROM ping_read_by prb
      JOIN pings p ON prb.ping_id = p.id
      WHERE prb.user_id = ?
        AND p.media_type = 'video'
    `).all(userId).map(r => r.ping_id);
    const viewedSet = new Set(viewedVideos);

    // Build query for video pings - fetch more to have candidates after scoring
    const fetchLimit = Math.min(limit * 5, 200); // Fetch 5x requested to have enough after filtering

    let query = `
      SELECT
        p.id,
        p.wave_id,
        w.channel_id AS wave_channel_id,
        w.crew_id AS wave_crew_id,
        w.review_state AS wave_review_state,
        p.author_id,
        p.content,
        p.media_url,
        p.media_duration,
        p.media_type,
        p.created_at,
        p.reactions,
        p.encrypted,
        p.broken_out_to,
        w.title as wave_title,
        w.privacy as wave_privacy,
        w.is_profile_wave,
        u.display_name as author_name,
        u.handle as author_handle,
        u.avatar as author_avatar,
        u.avatar_url as author_avatar_url,
        (SELECT COUNT(*) FROM pings WHERE wave_id = p.broken_out_to AND deleted = 0) as conversation_count,
        (SELECT COUNT(*) FROM pings p2
         WHERE p2.reactions LIKE '%"' || ? || '"%'
         AND json_extract(p2.reactions, '$') != '{}') as total_reactions
      FROM pings p
      JOIN waves w ON p.wave_id = w.id
      JOIN users u ON p.author_id = u.id
      WHERE p.media_type = 'video'
        AND p.deleted = 0
        AND (p.expires_at IS NULL OR p.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        AND p.encrypted = 0
        AND (
          w.privacy = 'public'
          OR EXISTS (
            SELECT 1 FROM wave_participants wp
            WHERE wp.wave_id = w.id AND wp.user_id = ?
          )
        )
    `;

    const params = [userId, userId];

    // Exclude blocked and opted-out users
    if (excludedUsers.length > 0) {
      query += ` AND p.author_id NOT IN (${excludedUsers.map(() => '?').join(',')})`;
      params.push(...excludedUsers);
    }

    // For cursor-based pagination, we need to track which videos were already shown
    // Use a combination of score-based selection and cursor to avoid duplicates
    let shownVideoIds = new Set();
    if (cursor) {
      // The cursor contains the last video ID, we'll exclude videos already shown
      // For simplicity, we'll use created_at as a secondary filter
      const cursorPing = this.db.prepare('SELECT created_at FROM pings WHERE id = ?').get(cursor);
      if (cursorPing) {
        // Include videos from before the cursor time, but we'll filter by score
        query += ` AND p.created_at <= ?`;
        params.push(cursorPing.created_at);
      }
    }

    query += ` ORDER BY p.created_at DESC LIMIT ?`;
    params.push(fetchLimit);

    // v2.128.0: a public wave in a Community channel only for those who may see
    // the channel. Filtered here rather than in SQL because the decision is the
    // Community evaluator's; participant rows do not count (see
    // channelPublicWaveVisible).
    const channelMemo = new Map();
    const rows = this.db.prepare(query).all(...params).filter(row => !skipWave(row.wave_id) &&
      this.channelWaveVisible({
        id: row.wave_id, privacy: row.wave_privacy, channelId: row.wave_channel_id,
        crew_id: row.wave_crew_id, review_state: row.wave_review_state,
      }, userId, channelMemo) !== false);

    // Seeded random generator for consistent discovery randomness per session
    const seededRandom = (s) => {
      const x = Math.sin(s) * 10000;
      return x - Math.floor(x);
    };
    let seedValue = seed || Date.now();

    // Score each video
    const scoredVideos = rows.map(row => {
      let score = 0;

      // -100 if own video (practically excludes from top results)
      if (row.author_id === userId) {
        score -= 100;
      }

      // +50 if from a creator the user has reacted to before
      if (likedCreatorSet.has(row.author_id)) {
        score += 50;
      }

      // +30 if from a contact
      if (contactSet.has(row.author_id)) {
        score += 30;
      }

      // +100 if unseen, -80 if already watched
      if (viewedSet.has(row.id)) {
        score -= 80;
      } else {
        score += 100;
      }

      // +20 if video has high engagement (conversations)
      if (row.conversation_count > 0) {
        score += Math.min(row.conversation_count * 5, 20);
      }

      // +random(0-30) for discovery and variety
      seedValue = (seedValue * 9301 + 49297) % 233280;
      score += Math.floor(seededRandom(seedValue) * 31);

      return {
        ...row,
        _score: score,
      };
    });

    // Sort by score descending
    scoredVideos.sort((a, b) => b._score - a._score);

    // For cursor pagination, skip videos we've already shown
    let startIndex = 0;
    if (cursor) {
      const cursorIndex = scoredVideos.findIndex(v => v.id === cursor);
      if (cursorIndex !== -1) {
        startIndex = cursorIndex + 1;
      }
    }

    // Take the requested number of videos
    const selectedVideos = scoredVideos.slice(startIndex, startIndex + limit + 1);
    const hasMore = selectedVideos.length > limit;
    const videos = selectedVideos.slice(0, limit).map(row => ({
      id: row.id,
      wave_id: row.wave_id,
      wave_title: row.wave_title,
      wave_privacy: row.wave_privacy,
      is_profile_wave: row.is_profile_wave === 1,
      author_id: row.author_id,
      author_name: row.author_name,
      author_handle: row.author_handle,
      author_avatar: row.author_avatar,
      author_avatar_url: row.author_avatar_url,
      media_url: row.media_url,
      media_duration: row.media_duration,
      content: row.content,
      created_at: row.created_at,
      reactions: row.reactions ? JSON.parse(row.reactions) : {},
      is_encrypted: row.encrypted === 1,
      conversation_wave_id: row.broken_out_to || null,
      conversation_count: row.conversation_count || 0,
    }));

    return {
      videos,
      hasMore,
      nextCursor: hasMore && videos.length > 0 ? videos[videos.length - 1].id : null,
    };
  }

  // === Encrypted Contacts Methods (v2.18.0 - Phase 2 Privacy Hardening) ===

  /**
   * Get encrypted contacts blob for a user
   * @param {string} userId
   * @returns {{ encryptedData: string, nonce: string, version: number } | null}
   */
  getEncryptedContacts(userId) {
    const row = this.db.prepare(`
      SELECT encrypted_data, nonce, version, updated_at
      FROM encrypted_contacts
      WHERE user_id = ?
    `).get(userId);

    if (!row) return null;

    return {
      encryptedData: row.encrypted_data,
      nonce: row.nonce,
      version: row.version,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Save encrypted contacts blob for a user
   * @param {string} userId
   * @param {string} encryptedData - Base64 encrypted contact list
   * @param {string} nonce - Base64 AES-GCM nonce
   * @param {number} expectedVersion - For optimistic locking (optional)
   * @returns {{ success: boolean, version: number, error?: string }}
   */
  saveEncryptedContacts(userId, encryptedData, nonce, expectedVersion = null) {
    const now = new Date().toISOString();

    // Check if record exists
    const existing = this.db.prepare('SELECT version FROM encrypted_contacts WHERE user_id = ?').get(userId);

    if (existing) {
      // Optimistic locking check
      if (expectedVersion !== null && existing.version !== expectedVersion) {
        return { success: false, version: existing.version, error: 'Version conflict - contacts were modified elsewhere' };
      }

      const newVersion = existing.version + 1;
      this.db.prepare(`
        UPDATE encrypted_contacts
        SET encrypted_data = ?, nonce = ?, version = ?, updated_at = ?
        WHERE user_id = ?
      `).run(encryptedData, nonce, newVersion, now, userId);

      return { success: true, version: newVersion };
    } else {
      // Insert new record
      this.db.prepare(`
        INSERT INTO encrypted_contacts (user_id, encrypted_data, nonce, version, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?)
      `).run(userId, encryptedData, nonce, now, now);

      return { success: true, version: 1 };
    }
  }

  /**
   * Delete encrypted contacts for a user (for account deletion)
   * @param {string} userId
   */
  deleteEncryptedContacts(userId) {
    this.db.prepare('DELETE FROM encrypted_contacts WHERE user_id = ?').run(userId);
  }

  /**
   * Check if user has migrated to encrypted contacts
   * @param {string} userId
   * @returns {boolean}
   */
  hasEncryptedContacts(userId) {
    const row = this.db.prepare('SELECT 1 FROM encrypted_contacts WHERE user_id = ?').get(userId);
    return !!row;
  }

  // ============ Birthday Methods (v2.40.0) ============

  // For the crawl bar, which everyone on the server sees: only people who show
  // their birthday to everyone, on accounts in use (v2.185.5 [SECURITY]). It
  // took in 'contacts' too, which is what an account starts with.
  getTodaysBirthdays(todayMMDD) {
    return this.db.prepare(`
      SELECT id, handle, display_name, birthday, birthday_visibility FROM users
      WHERE birthday = ? AND birthday_visibility = 'everyone' AND COALESCE(account_status, 'active') = 'active'
    `).all(todayMMDD);
  }

  getUserBirthday(userId, requestingUserId) {
    const row = this.db.prepare('SELECT birthday, birthday_visibility FROM users WHERE id = ?').get(userId);
    if (!row || !row.birthday) return null;

    // Self always visible
    if (userId === requestingUserId) return row.birthday;

    if (row.birthday_visibility === 'hidden') return null;
    if (row.birthday_visibility === 'everyone') return row.birthday;

    // 'contacts' — check if requesting user is a contact
    if (row.birthday_visibility === 'contacts') {
      return this.isContact(requestingUserId, userId) ? row.birthday : null;
    }

    return null;
  }

  // ============ Events CRUD (v2.40.0) ============

  createEvent({ title, description, eventDate, recurrence, recurrenceEndDate, category, createdBy, eventTime, eventEndTime, timezone, location, scope, waveId, rsvpEnabled, rsvpDeadline, capacity }) {
    const id = `event-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO events (id, title, description, event_date, recurrence, recurrence_end_date, category, created_by, created_at,
        event_time, event_end_time, timezone, location, scope, wave_id, rsvp_enabled, rsvp_deadline, capacity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, title, description || null, eventDate, recurrence || null, recurrenceEndDate || null,
      category || 'general', createdBy, now,
      eventTime || null, eventEndTime || null, timezone || null, location || null,
      scope || 'server', waveId || null, rsvpEnabled ? 1 : 0,
      rsvpDeadline || null, Number.isInteger(capacity) && capacity > 0 ? capacity : null);
    return this.getEvent(id);
  }

  rowToEvent(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      eventDate: row.event_date,
      eventTime: row.event_time || null,
      eventEndTime: row.event_end_time || null,
      timezone: row.timezone || null,
      location: row.location || null,
      recurrence: row.recurrence || null,
      recurrenceEndDate: row.recurrence_end_date || null,
      category: row.category || 'general',
      scope: row.scope || 'server',
      waveId: row.wave_id || null,
      rsvpEnabled: !!row.rsvp_enabled,
      // v2.90.0 — camelCase here, like everything else off rowToEvent. Reading
      // event.rsvp_deadline off a mapped event silently yields undefined; that
      // exact mistake shipped a 403 on every guest RSVP in v2.69.0.
      rsvpDeadline: row.rsvp_deadline || null,
      capacity: row.capacity != null ? row.capacity : null,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at || null,
    };
  }

  getEvent(eventId) {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    return this.rowToEvent(row);
  }

  // Filtered before it is cut into pages: a page with gaps would say how many
  // events were left out.
  getAllEvents({ limit = 50, offset = 0, visible } = {}) {
    const events = this.db.prepare('SELECT * FROM events ORDER BY event_date ASC').all().map(row => this.rowToEvent(row));
    return events.filter(visible).slice(offset, offset + limit);
  }

  updateEvent(eventId, updates) {
    const existing = this.getEvent(eventId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const fields = {
      title:                updates.title                !== undefined ? updates.title                : existing.title,
      description:          updates.description          !== undefined ? updates.description          : existing.description,
      event_date:           updates.eventDate            !== undefined ? updates.eventDate            : existing.eventDate,
      recurrence:           updates.recurrence           !== undefined ? updates.recurrence           : existing.recurrence,
      recurrence_end_date:  updates.recurrenceEndDate    !== undefined ? updates.recurrenceEndDate    : existing.recurrenceEndDate,
      category:             updates.category             !== undefined ? updates.category             : existing.category,
      event_time:           updates.eventTime            !== undefined ? updates.eventTime            : existing.eventTime,
      event_end_time:       updates.eventEndTime         !== undefined ? updates.eventEndTime         : existing.eventEndTime,
      timezone:             updates.timezone             !== undefined ? updates.timezone             : existing.timezone,
      location:             updates.location             !== undefined ? updates.location             : existing.location,
      scope:                updates.scope                !== undefined ? updates.scope                : existing.scope,
      wave_id:              updates.waveId               !== undefined ? updates.waveId               : existing.waveId,
      rsvp_enabled:         updates.rsvpEnabled          !== undefined ? (updates.rsvpEnabled ? 1 : 0) : (existing.rsvpEnabled ? 1 : 0),
      // v2.90.0. This map is the third place an event field has to be listed,
      // after createEvent and rowToEvent — miss it and the value can be set once
      // and then never edited, which is precisely what happened here until a
      // test tried to move a deadline.
      rsvp_deadline:        updates.rsvpDeadline         !== undefined ? (updates.rsvpDeadline || null) : existing.rsvpDeadline,
      capacity:             updates.capacity             !== undefined
                              ? (Number.isInteger(updates.capacity) && updates.capacity > 0 ? updates.capacity : null)
                              : existing.capacity,
    };
    this.db.prepare(
      `UPDATE events SET title=?, description=?, event_date=?, recurrence=?, recurrence_end_date=?, category=?,
        event_time=?, event_end_time=?, timezone=?, location=?, scope=?, wave_id=?, rsvp_enabled=?,
        rsvp_deadline=?, capacity=?, updated_at=?
       WHERE id=?`
    ).run(fields.title, fields.description, fields.event_date, fields.recurrence, fields.recurrence_end_date,
      fields.category, fields.event_time, fields.event_end_time, fields.timezone, fields.location,
      fields.scope, fields.wave_id, fields.rsvp_enabled,
      fields.rsvp_deadline, fields.capacity, now, eventId);
    return this.getEvent(eventId);
  }

  deleteEvent(eventId) {
    this.db.prepare('DELETE FROM events WHERE id = ?').run(eventId);
  }

  // ============ Events Calendar v2 (v2.47.0) ============

  getEventsForRange(userId, { from, to, scopes = ['server', 'personal'], category = null, waveIds = [] }) {
    // Build scope filter
    const scopeList = scopes.map(() => '?').join(',');
    const params = [...scopes];
    let scopeSql = `e.scope IN (${scopeList})`;

    // Personal events: only creator's own
    // Wave events: only for waves the user participates in
    // Server events: visible to all
    let whereExtra = `AND (
      (e.scope = 'server')
      OR (e.scope = 'personal' AND e.created_by = ?)
      OR (e.scope = 'wave' AND e.wave_id IN (
           SELECT wave_id FROM wave_participants WHERE user_id = ?
         ))
    )`;
    params.push(userId, userId);

    if (category) {
      whereExtra += ' AND e.category = ?';
      params.push(category);
    }

    // Fetch all events in or near range (including recurring ones we need to expand)
    const rows = this.db.prepare(`
      SELECT e.* FROM events e
      WHERE (${scopeSql}) ${whereExtra}
      ORDER BY e.event_date ASC
    `).all(...params);

    // v2.185.5 [SECURITY]: a participant row says someone was in the wave, not
    // that they can read it now (a ban from its Community, or a narrowing,
    // leaves the row). Each wave is asked once.
    const reads = new Map();
    const canRead = (waveId) => {
      if (!reads.has(waveId)) reads.set(waveId, this.canAccessWave(waveId, userId));
      return reads.get(waveId);
    };
    const visible = rows.filter(row => row.scope !== 'wave' || canRead(row.wave_id));

    const fromDate = new Date(from);
    const toDate   = new Date(to);
    const result = expandRecurrences(visible.map(row => this.rowToEvent(row)), fromDate, toDate);

    result.sort((a, b) => {
      const dateCompare = a.eventDate.localeCompare(b.eventDate);
      if (dateCompare !== 0) return dateCompare;
      if (a.eventTime && b.eventTime) return a.eventTime.localeCompare(b.eventTime);
      if (a.eventTime) return -1;
      if (b.eventTime) return 1;
      return 0;
    });

    return result;
  }

  // Upcoming events for a wave, recurrences expanded, for the in-app banner.
  // getWaveEvents() returns the raw rows including past ones and unexpanded
  // series, which is right for an admin listing and wrong for "what's coming".
  getUpcomingWaveEvents(waveId, { limit = 5, horizonDays = 365 } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM events
      WHERE wave_id = ? AND scope = 'wave' AND LENGTH(event_date) = 10
        AND (event_date >= ? OR (recurrence IS NOT NULL AND recurrence != ''))
    `).all(waveId, localDateString());
    return this.expandForPublic(rows, { includePast: false, horizonDays, limit });
  }

  getWaveEvents(waveId) {
    const rows = this.db.prepare(`SELECT * FROM events WHERE wave_id = ? AND scope = 'wave' ORDER BY event_date ASC`).all(waveId);
    return rows.map(row => this.rowToEvent(row));
  }

  getEventWithRsvpCounts(eventId) {
    const event = this.getEvent(eventId);
    if (!event) return null;
    const counts = this.db.prepare(`
      SELECT status, COUNT(*) as count FROM event_rsvp WHERE event_id = ? GROUP BY status
    `).all(eventId);
    const rsvpCounts = { going: 0, maybe: 0, not_going: 0 };
    for (const r of counts) rsvpCounts[r.status] = r.count;
    return { ...event, rsvpCounts };
  }

  // ===== RSVP, per occurrence (v2.90.0) =====
  //
  // Every method here takes an occurrenceDate. A recurring event is one row and
  // many occurrences, so answers keyed only on (event, user) meant one "going"
  // covered every future rehearsal. Callers resolve the date; for a
  // non-recurring event it is simply the event's own date.

  /** Seats already taken for one occurrence: members going and not waitlisted, plus guest party sizes. */
  countConfirmed(eventId, occurrenceDate, excludeUserId = null) {
    const members = this.db.prepare(`
      SELECT COUNT(*) AS n FROM event_rsvp
      WHERE event_id = ? AND occurrence_date = ? AND status = 'going' AND waitlisted = 0
        AND (? IS NULL OR user_id != ?)
    `).get(eventId, occurrenceDate, excludeUserId, excludeUserId).n;
    // Guests answer per event rather than per occurrence — the public pages have
    // no occurrence concept — so they count against every occurrence's capacity.
    const guests = this.db.prepare(`
      SELECT COALESCE(SUM(guest_count), 0) AS n FROM event_rsvp_guest
      WHERE event_id = ? AND status = 'going'
    `).get(eventId).n;
    return members + guests;
  }

  /**
   * Returns { status, waitlisted }. When the event has a capacity and it is
   * already full, a new "going" is recorded as going-but-waitlisted rather than
   * refused: the person said yes, they are simply queued, which is what a
   * waiting list means.
   */
  upsertRsvp({ eventId, userId, occurrenceDate, status, capacity = null }) {
    const id = `rsvp-${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    let waitlisted = 0;
    if (status === 'going' && capacity != null && capacity > 0) {
      const existing = this.getUserRsvp(eventId, userId, occurrenceDate);
      const alreadyHasSeat = existing && existing.status === 'going' && !existing.waitlisted;
      if (!alreadyHasSeat && this.countConfirmed(eventId, occurrenceDate, userId) >= capacity) {
        waitlisted = 1;
      }
    }

    this.db.prepare(`
      INSERT INTO event_rsvp (id, event_id, user_id, occurrence_date, status, waitlisted, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id, user_id, occurrence_date)
        DO UPDATE SET status=excluded.status, waitlisted=excluded.waitlisted, updated_at=excluded.updated_at
    `).run(id, eventId, userId, occurrenceDate, status, waitlisted, now, now);

    return { status, waitlisted: !!waitlisted };
  }

  /**
   * Fill freed seats from the waiting list, oldest answer first. Returns the
   * promoted user ids so the caller can tell them — a silent promotion is worse
   * than no waiting list, because they never learn they are now expected.
   */
  promoteFromWaitlist(eventId, occurrenceDate, capacity) {
    if (capacity == null || capacity <= 0) return [];
    const promoted = [];
    let free = capacity - this.countConfirmed(eventId, occurrenceDate);
    if (free <= 0) return [];
    const queued = this.db.prepare(`
      SELECT user_id FROM event_rsvp
      WHERE event_id = ? AND occurrence_date = ? AND status = 'going' AND waitlisted = 1
      ORDER BY created_at ASC
    `).all(eventId, occurrenceDate);
    for (const row of queued) {
      if (free <= 0) break;
      this.db.prepare(`
        UPDATE event_rsvp SET waitlisted = 0, updated_at = ?
        WHERE event_id = ? AND occurrence_date = ? AND user_id = ?
      `).run(new Date().toISOString(), eventId, occurrenceDate, row.user_id);
      promoted.push(row.user_id);
      free -= 1;
    }
    return promoted;
  }

  getRsvps(eventId, occurrenceDate = null) {
    const sql = `
      SELECT r.status, r.waitlisted, r.user_id, r.occurrence_date, u.handle, u.display_name, u.avatar
      FROM event_rsvp r JOIN users u ON r.user_id = u.id
      WHERE r.event_id = ?` + (occurrenceDate ? ` AND r.occurrence_date = ?` : ``) + `
      ORDER BY r.created_at ASC`;
    return occurrenceDate
      ? this.db.prepare(sql).all(eventId, occurrenceDate)
      : this.db.prepare(sql).all(eventId);
  }

  getUserRsvp(eventId, userId, occurrenceDate = null) {
    if (occurrenceDate) {
      return this.db.prepare(
        `SELECT status, waitlisted FROM event_rsvp WHERE event_id = ? AND user_id = ? AND occurrence_date = ?`
      ).get(eventId, userId, occurrenceDate);
    }
    return this.db.prepare(
      `SELECT status, waitlisted FROM event_rsvp WHERE event_id = ? AND user_id = ? ORDER BY occurrence_date LIMIT 1`
    ).get(eventId, userId);
  }

  deleteRsvp(eventId, userId, occurrenceDate = null) {
    if (occurrenceDate) {
      this.db.prepare(`DELETE FROM event_rsvp WHERE event_id = ? AND user_id = ? AND occurrence_date = ?`)
        .run(eventId, userId, occurrenceDate);
    } else {
      this.db.prepare(`DELETE FROM event_rsvp WHERE event_id = ? AND user_id = ?`).run(eventId, userId);
    }
  }

  // ===== Invitations (v2.90.0) =====

  /** Bulk invite. Existing rows are left alone, so re-inviting a crew is harmless. */
  addEventInvites({ eventId, occurrenceDate, userIds, invitedVia = 'direct', invitedBy = null }) {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO event_invites (id, event_id, occurrence_date, user_id, invited_via, invited_by, invited_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const added = [];
    const run = this.db.transaction((ids) => {
      for (const userId of ids) {
        const res = stmt.run(`inv-${crypto.randomUUID()}`, eventId, occurrenceDate, userId, invitedVia, invitedBy, now);
        if (res.changes > 0) added.push(userId);
      }
    });
    run(userIds);
    return added;
  }

  removeEventInvite(eventId, occurrenceDate, userId) {
    return this.db.prepare(
      `DELETE FROM event_invites WHERE event_id = ? AND occurrence_date = ? AND user_id = ?`
    ).run(eventId, occurrenceDate, userId).changes > 0;
  }

  /**
   * The organiser's view: everyone asked, what they said, and whether they came.
   * LEFT JOINs because the whole point is the people with no answer — an INNER
   * JOIN here would hide exactly the rows worth chasing.
   */
  getEventRoster(eventId, occurrenceDate) {
    return this.db.prepare(`
      SELECT i.user_id, i.invited_via, i.invited_at,
             u.handle, u.display_name, u.avatar,
             r.status, r.waitlisted,
             a.attended, a.marked_at
      FROM event_invites i
      JOIN users u ON u.id = i.user_id
      LEFT JOIN event_rsvp r
        ON r.event_id = i.event_id AND r.occurrence_date = i.occurrence_date AND r.user_id = i.user_id
      LEFT JOIN event_attendance a
        ON a.event_id = i.event_id AND a.occurrence_date = i.occurrence_date AND a.user_id = i.user_id
      WHERE i.event_id = ? AND i.occurrence_date = ?
      ORDER BY u.display_name COLLATE NOCASE, u.handle
    `).all(eventId, occurrenceDate);
  }

  /** Invited people who have not answered — the list the reminder goes to. */
  getEventNonResponders(eventId, occurrenceDate) {
    return this.db.prepare(`
      SELECT i.user_id, u.handle, u.display_name
      FROM event_invites i
      JOIN users u ON u.id = i.user_id
      LEFT JOIN event_rsvp r
        ON r.event_id = i.event_id AND r.occurrence_date = i.occurrence_date AND r.user_id = i.user_id
      WHERE i.event_id = ? AND i.occurrence_date = ? AND r.status IS NULL
    `).all(eventId, occurrenceDate);
  }

  isInvited(eventId, occurrenceDate, userId) {
    return !!this.db.prepare(
      `SELECT 1 FROM event_invites WHERE event_id = ? AND occurrence_date = ? AND user_id = ?`
    ).get(eventId, occurrenceDate, userId);
  }

  // ===== Attendance (v2.90.0) =====

  markAttendance({ eventId, occurrenceDate, userId, attended, markedBy = null }) {
    this.db.prepare(`
      INSERT INTO event_attendance (event_id, occurrence_date, user_id, attended, marked_by, marked_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id, occurrence_date, user_id)
        DO UPDATE SET attended=excluded.attended, marked_by=excluded.marked_by, marked_at=excluded.marked_at
    `).run(eventId, occurrenceDate, userId, attended ? 1 : 0, markedBy, new Date().toISOString());
  }

  /**
   * Everyone with a stake in this event: invited, or answered, across every
   * occurrence (v2.91.0). Used when an event changes — the people who need to
   * know a rehearsal moved are the ones who were asked to it or said they were
   * coming, not everyone who can see the wave.
   */
  getEventStakeholders(eventId) {
    return this.db.prepare(`
      SELECT DISTINCT user_id FROM (
        SELECT user_id FROM event_invites WHERE event_id = ?
        UNION
        SELECT user_id FROM event_rsvp   WHERE event_id = ?
      )
    `).all(eventId, eventId).map(r => r.user_id);
  }

  /** One person's record across occurrences — "has missed three rehearsals". */
  getUserAttendanceHistory(userId, limit = 50) {
    return this.db.prepare(`
      SELECT a.event_id, a.occurrence_date, a.attended, e.title, e.category
      FROM event_attendance a
      JOIN events e ON e.id = a.event_id
      WHERE a.user_id = ?
      ORDER BY a.occurrence_date DESC
      LIMIT ?
    `).all(userId, limit);
  }

  markReminderSent(eventId, userId, window) {
    try {
      this.db.prepare(`
        INSERT OR IGNORE INTO event_reminder_sent (id, event_id, user_id, window, sent_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(`rem-${crypto.randomUUID()}`, eventId, userId, window, new Date().toISOString());
    } catch (_) {}
  }

  wasReminderSent(eventId, userId, window) {
    return !!this.db.prepare(`
      SELECT 1 FROM event_reminder_sent WHERE event_id=? AND user_id=? AND window=?
    `).get(eventId, userId, window);
  }

  getUpcomingTimedEvents(withinMs) {
    // Return all non-recurring timed events that start within [now, now+withinMs]
    // Using date range on SQL to avoid scanning old events, then precise ms check in JS
    const now = Date.now();
    const ceilDate = new Date(now + withinMs + 86400000).toISOString().slice(0, 10); // +1 day buffer
    // Use local date (not UTC) so the lower bound stays on the correct day after 8 PM in negative-offset timezones
    const _d = new Date(now);
    const todayDate = `${_d.getFullYear()}-${String(_d.getMonth() + 1).padStart(2, '0')}-${String(_d.getDate()).padStart(2, '0')}`;
    const rows = this.db.prepare(`
      SELECT * FROM events
      WHERE recurrence IS NULL AND event_time IS NOT NULL
        AND event_date >= ? AND event_date <= ?
    `).all(todayDate, ceilDate);
    const result = [];
    for (const row of rows) {
      const ev = this.rowToEvent(row);
      const ms = this.eventToMs(ev);
      if (ms !== null && ms > now && ms <= now + withinMs) result.push(ev);
    }
    return result;
  }

  // The timezone naive event times are currently interpreted in.
  getInstanceTimezone() { return instanceTimezone(); }

  eventToMs(ev) {
    if (!ev.eventDate || !ev.eventTime) return null;
    // Interpreted in the INSTANCE's timezone, not the server's — see the note
    // on instanceTimezone(). `new Date('...T18:00:00')` uses the server's zone,
    // which is what fired every reminder four hours early on the UTC droplets.
    const ms = zonedToMs(ev.eventDate, ev.eventTime, instanceTimezone());
    return (ms === null || isNaN(ms)) ? null : ms;
  }

  // Who is reminded of an event. v2.185.5 [SECURITY]: accounts in use, and for
  // a wave's event those of its people who can still read it. `status` is
  // whether someone is online; a disabled or banned account is `account_status`.
  getEventParticipants(event) {
    const inUse = `COALESCE(u.account_status, 'active') = 'active'`;
    if (event.scope === 'personal') {
      // Only the creator
      const user = this.db.prepare(`SELECT u.id, u.handle FROM users u WHERE u.id = ? AND ${inUse}`).get(event.createdBy);
      return user ? [user] : [];
    }
    if (event.scope === 'wave' && event.waveId) {
      return this.db.prepare(`
        SELECT u.id, u.handle FROM wave_participants wp JOIN users u ON wp.user_id = u.id WHERE wp.wave_id = ? AND ${inUse}
      `).all(event.waveId).filter(u => this.canAccessWave(event.waveId, u.id));
    }
    return this.db.prepare(`SELECT u.id, u.handle FROM users u WHERE ${inUse}`).all();
  }

  // Calendar feed tokens
  getOrCreateCalendarFeedToken(userId) {
    const existing = this.db.prepare(`SELECT * FROM calendar_feed_tokens WHERE user_id = ?`).get(userId);
    if (existing) return existing;
    const plaintext = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(plaintext).digest('hex');
    const id = `cft-${crypto.randomUUID()}`;
    this.db.prepare(`
      INSERT INTO calendar_feed_tokens (id, user_id, token_hash, created_at) VALUES (?, ?, ?, ?)
    `).run(id, userId, tokenHash, new Date().toISOString());
    return { plaintext };
  }

  // v2.146.1: the new link waits as a handover and the old one keeps working
  // until the new one is first used, or the person retires the old one.
  regenerateCalendarFeedToken(userId) {
    if (!this.db.prepare(`SELECT 1 FROM calendar_feed_tokens WHERE user_id = ?`).get(userId)) {
      return this.getOrCreateCalendarFeedToken(userId);
    }
    const plaintext = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(plaintext).digest('hex');
    this.setHandover('calendar-feed', userId, { tokenHash });
    return { plaintext, pending: true };
  }

  // Put a pending calendar link in place of the current one. False if there
  // was nothing pending.
  promoteCalendarFeedToken(userId) {
    const pending = this.takeHandover('calendar-feed', userId);
    if (!pending?.tokenHash) return false;
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM calendar_feed_tokens WHERE user_id = ?`).run(userId);
      this.db.prepare(`INSERT INTO calendar_feed_tokens (id, user_id, token_hash, created_at) VALUES (?, ?, ?, ?)`)
        .run(`cft-${crypto.randomUUID()}`, userId, pending.tokenHash, new Date().toISOString());
    })();
    return true;
  }

  getUserByCalendarFeedToken(plaintext) {
    const tokenHash = crypto.createHash('sha256').update(plaintext).digest('hex');
    const pending = this.findHandoverByField('calendar-feed', 'tokenHash', tokenHash);
    if (pending) this.promoteCalendarFeedToken(pending.subjectId);   // first use is the receipt
    const row = this.db.prepare(`
      SELECT cft.*, u.id as uid FROM calendar_feed_tokens cft JOIN users u ON cft.user_id = u.id WHERE cft.token_hash = ?
    `).get(tokenHash);
    if (!row) return null;
    this.db.prepare(`UPDATE calendar_feed_tokens SET last_used_at = ? WHERE user_id = ?`).run(new Date().toISOString(), row.user_id);
    return this.findUserById(row.uid);
  }

  getTodaysEvents(todayISO, todayMMDD) {
    return this.db.prepare(
      'SELECT * FROM events WHERE (recurring = 0 AND event_date = ?) OR (recurring = 1 AND event_date = ?)'
    ).all(todayISO, todayMMDD).map(row => ({
      id: row.id,
      title: row.title,
      description: row.description,
      eventDate: row.event_date,
      recurring: !!row.recurring,
      category: row.category,
      scope: row.scope || 'server',
      waveId: row.wave_id || null,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  // Placeholder for JSON compatibility - not needed with SQLite
  saveUsers() {}
  saveWaves() {}
  savePings() {}
  saveDroplets() {} // Legacy alias
  saveMessages() {} // Legacy alias
  saveGroups() {}
  saveHandleRequests() {}
  saveReports() {}
  saveContactRequests() {}
  saveGroupInvitations() {}
  saveModeration() {}
  savePushSubscriptions() {}

  // ============ Communities (v2.94.0, Phase 1) ============
  //
  // The domain model only. There are no routes on any of this yet, and no
  // authorization: every method here does what it is told. The single evaluator
  // that decides whether a caller MAY is `lib/communities/authorize.js`, Phase 2.
  //
  // The property to preserve while extending this: attaching or detaching a wave
  // changes the wave's container and NOTHING about who can read it. Wave
  // participants, privacy and encryption keys are untouched by every method
  // below. That is the whole reason a channel is a container rather than a wave.

  createCommunity({ name, slug, description = null, visibility = 'private', homeNode = null, createdBy = null }) {
    const now = new Date().toISOString();
    const id = uuidv4();
    const cleanSlug = String(slug || '').trim().toLowerCase();
    if (!cleanSlug) throw new Error('Community slug is required');

    // One transaction: a Community that exists without its built-in roles is a
    // Community nobody can administer, including the person who just made it.
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO communities (id, slug, name, description, visibility, home_node, status, state_version, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)
      `).run(id, cleanSlug, name, description, visibility, homeNode, createdBy, now, now);

      const insertRole = this.db.prepare(`
        INSERT INTO community_roles (id, community_id, name, priority, permissions, managed, created_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `);
      for (const role of BUILT_IN_ROLES) {
        insertRole.run(uuidv4(), id, role.name, role.priority, JSON.stringify(role.permissions), now);
      }

      // The creator is the owner, and is a member like anyone else — ownership
      // is a role, not a column, so there is one place to read it from.
      if (createdBy) {
        const membershipId = this.addCommunityMember(id, createdBy, { state: 'active', at: now });
        this.grantCommunityRole(membershipId, this.getCommunityRole(id, 'owner').id, { grantedBy: createdBy, at: now });
      }
    });
    tx();
    return this.getCommunityById(id);
  }

  getCommunityById(id) {
    return this.db.prepare('SELECT * FROM communities WHERE id = ?').get(id) || null;
  }

  getCommunityBySlug(slug) {
    return this.db.prepare('SELECT * FROM communities WHERE slug = ? COLLATE NOCASE')
      .get(String(slug || '').trim().toLowerCase()) || null;
  }

  /**
   * Communities a stranger may find. `unlisted` is deliberately excluded —
   * that is the entire difference between it and `public`.
   */
  listPublicCommunities({ limit = 50 } = {}) {
    return this.db.prepare(`
      SELECT * FROM communities
      WHERE visibility = 'public' AND status = 'active'
      ORDER BY name COLLATE NOCASE ASC LIMIT ?
    `).all(limit);
  }

  updateCommunity(id, fields = {}) {
    const allowed = ['name', 'description', 'visibility', 'status', 'home_node', 'logo_url'];
    const sets = [], values = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!allowed.includes(key)) continue;
      sets.push(`${key} = ?`);
      values.push(value);
    }
    if (!sets.length) return this.getCommunityById(id);
    // state_version bumps on every state change, so a peer can ask "is what I
    // hold current" without diffing the whole Community.
    sets.push('state_version = state_version + 1', 'updated_at = ?');
    values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE communities SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getCommunityById(id);
  }

  // ----- Membership -----

  addCommunityMember(communityId, userId, { state = 'active', invitedBy = null, at = null } = {}) {
    const now = at || new Date().toISOString();
    const existing = this.db.prepare(
      'SELECT * FROM community_memberships WHERE community_id = ? AND user_id = ?'
    ).get(communityId, userId);

    // Rejoining reuses the row. A new one would orphan the role grants and lose
    // the fact that this person was here before, which moderation cares about.
    if (existing) {
      this.db.prepare(`
        UPDATE community_memberships
        SET state = ?, joined_at = COALESCE(joined_at, ?), updated_at = ?, version = version + 1
        WHERE id = ?
      `).run(state, state === 'active' ? now : null, now, existing.id);
      return existing.id;
    }

    const id = uuidv4();
    this.db.prepare(`
      INSERT INTO community_memberships (id, community_id, user_id, state, invited_by, joined_at, updated_at, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `).run(id, communityId, userId, state, invitedBy, state === 'active' ? now : null, now);
    return id;
  }

  getCommunityMembership(communityId, userId) {
    return this.db.prepare(
      'SELECT * FROM community_memberships WHERE community_id = ? AND user_id = ?'
    ).get(communityId, userId) || null;
  }

  /**
   * Soft-delete. The row survives as 'left' or 'removed' because audit and
   * federation both need to know the membership existed — and because a ban
   * applied after a departure must still have something to refer to.
   */
  setCommunityMemberState(communityId, userId, state) {
    const now = new Date().toISOString();
    const membership = this.getCommunityMembership(communityId, userId);

    // CORTEX-COMM-005 — being removed has to mean something after the fact.
    //
    // Role grants used to survive every exit, so a removed admin could walk
    // back in through an ordinary join and be an admin again without anyone
    // granting them anything. Removal that a person can undo by themselves is
    // not removal.
    //
    // REMOVED and BANNED therefore revoke the grants; LEFT keeps them, because
    // leaving is the member's own decision and coming back to the rank you set
    // down is reasonable. The two were one code path and one behaviour before,
    // which is how the unsafe half went unnoticed.
    const revoking = (state === 'removed' || state === 'banned');
    const heldRoles = revoking && membership
      ? this.getMemberRoles(communityId, userId).map(r => r.name)
      : [];

    const tx = this.db.transaction(() => {
      this.db.prepare(`
        UPDATE community_memberships SET state = ?, updated_at = ?, version = version + 1
        WHERE community_id = ? AND user_id = ?
      `).run(state, now, communityId, userId);

      if (revoking && membership) {
        this.db.prepare('DELETE FROM community_membership_roles WHERE membership_id = ?')
          .run(membership.id);
        // The history is not lost, it moves somewhere a member cannot restore
        // it from: the audit log records exactly what was taken away.
        if (heldRoles.length) {
          this.logCommunityAudit(communityId, {
            actorId: null, action: 'role.revoked_on_exit',
            targetType: 'user', targetId: userId,
            metadata: { state, roles: heldRoles },
          });
        }
      }
    });
    tx();
    return this.getCommunityMembership(communityId, userId);
  }

  listCommunityMembers(communityId, { state = 'active', limit = null, offset = 0, q = null, staffOnly = false, roleId = null } = {}) {
    // Paged since v2.105.0 (CORTEX-COMM-013). `memberPageSize` was defined in
    // limits.js from the start and never used here, so a Community approaching
    // its 10,000-member cap serialised all of them on every open of the member
    // list — on a synchronous server, where that is everyone else's latency too.
    const filter = this._communityMemberFilter(q, staffOnly, roleId);
    let sql = `
      SELECT m.*, u.handle, u.display_name, u.avatar_url, u.is_cross_port, u.home_node
      FROM community_memberships m
      JOIN users u ON u.id = m.user_id
      WHERE m.community_id = ? AND (? IS NULL OR m.state = ?)${filter.sql}
      ORDER BY u.display_name COLLATE NOCASE ASC`;
    const params = [communityId, state, state, ...filter.params];
    if (limit != null) {
      sql += ' LIMIT ? OFFSET ?';
      params.push(limit, Math.max(0, offset));
    }
    return this.db.prepare(sql).all(...params);
  }

  /** How many members a Community has, without loading any of them. */
  countCommunityMembers(communityId, { state = 'active', q = null, staffOnly = false, roleId = null } = {}) {
    const filter = this._communityMemberFilter(q, staffOnly, roleId);
    return this.db.prepare(`
      SELECT COUNT(*) AS c FROM community_memberships m
      JOIN users u ON u.id = m.user_id
      WHERE m.community_id = ? AND (? IS NULL OR m.state = ?)${filter.sql}`
    ).get(communityId, state, state, ...filter.params).c;
  }

  /**
   * The Community manager's member filters (v2.124.0).
   *
   * `q` matches handle or display name as plain text: instr() rather than LIKE,
   * so a typed % or _ is a character and not a wildcard. `staffOnly` keeps the
   * people holding a role above `member` (priority 100), which is how ROLES can
   * list every admin and moderator even when the member list is paged.
   */
  _communityMemberFilter(q, staffOnly, roleId = null) {
    let sql = '';
    const params = [];
    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    if (needle) {
      sql += ' AND (instr(lower(u.handle), ?) > 0 OR instr(lower(COALESCE(u.display_name, \'\')), ?) > 0)';
      params.push(needle, needle);
    }
    if (staffOnly) {
      sql += ` AND EXISTS (
        SELECT 1 FROM community_membership_roles mr
        JOIN community_roles r ON r.id = mr.role_id
        WHERE mr.membership_id = m.id AND r.community_id = m.community_id AND r.priority > 100)`;
    }
    // `roleId` (v2.139.0) keeps the holders of one role. The role must be this
    // Community's, so another Community's role id matches nobody.
    if (roleId) {
      sql += ` AND EXISTS (
        SELECT 1 FROM community_membership_roles mr
        JOIN community_roles r ON r.id = mr.role_id
        WHERE mr.membership_id = m.id AND r.id = ? AND r.community_id = m.community_id)`;
      params.push(roleId);
    }
    return { sql, params };
  }

  /**
   * Roles for many members in one query (CORTEX-COMM-013).
   *
   * The member list called `getMemberRoles` once per person, so rendering a
   * page of 500 meant 501 queries. Same rows, one round trip.
   */
  getMemberRolesBulk(communityId, userIds) {
    const out = new Map(userIds.map(id => [id, []]));
    if (!userIds.length) return out;
    const placeholders = userIds.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT m.user_id, r.id, r.name, r.priority
      FROM community_membership_roles mr
      JOIN community_roles r       ON r.id = mr.role_id
      JOIN community_memberships m ON m.id = mr.membership_id
      -- Same containment rule as getMemberRoles (CORTEX-COMM-024).
      WHERE m.community_id = ? AND m.user_id IN (${placeholders})
        AND r.community_id = m.community_id
      ORDER BY r.priority DESC
    `).all(communityId, ...userIds);
    for (const row of rows) {
      out.get(row.user_id)?.push({ id: row.id, name: row.name, priority: row.priority });
    }
    return out;
  }

  // ----- Roles -----

  getCommunityRole(communityId, name) {
    return this.db.prepare(
      'SELECT * FROM community_roles WHERE community_id = ? AND name = ?'
    ).get(communityId, name) || null;
  }

  listCommunityRoles(communityId) {
    return this.db.prepare(
      'SELECT * FROM community_roles WHERE community_id = ? ORDER BY priority DESC'
    ).all(communityId);
  }

  /**
   * What each of a Community's roles is used for (v2.139.0): how many active
   * members hold it, how many channels have a rule for it, and how many waves
   * are shown to it. The roles editor says so before a role is deleted.
   */
  communityRoleUsage(communityId) {
    const toMap = rows => new Map(rows.map(r => [r.role_id, r.c]));
    return {
      holders: toMap(this.db.prepare(`
        SELECT mr.role_id, COUNT(*) AS c FROM community_membership_roles mr
        JOIN community_memberships m ON m.id = mr.membership_id
        JOIN community_roles r ON r.id = mr.role_id
        WHERE r.community_id = ? AND m.community_id = r.community_id AND m.state = 'active'
        GROUP BY mr.role_id`).all(communityId)),
      channels: toMap(this.db.prepare(`
        SELECT cp.role_id, COUNT(*) AS c FROM channel_permissions cp
        JOIN community_roles r ON r.id = cp.role_id
        JOIN channels ch ON ch.id = cp.channel_id
        WHERE r.community_id = ? AND ch.community_id = r.community_id
        GROUP BY cp.role_id`).all(communityId)),
      waves: toMap(this.db.prepare(`
        SELECT a.ref_id AS role_id, COUNT(*) AS c FROM wave_audience a
        JOIN community_roles r ON r.id = a.ref_id
        WHERE a.kind = 'role' AND r.community_id = ?
        GROUP BY a.ref_id`).all(communityId)),
    };
  }

  createCommunityRole(communityId, { name, priority = 100, permissions = [] }) {
    const id = uuidv4();
    this.db.prepare(`
      INSERT INTO community_roles (id, community_id, name, priority, permissions, managed, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `).run(id, communityId, name, priority, JSON.stringify(permissions.filter(isCapability)), new Date().toISOString());
    return this.db.prepare('SELECT * FROM community_roles WHERE id = ?').get(id);
  }

  /**
   * Built-in roles cannot be deleted. Removing `owner` or `member` from under a
   * live Community leaves members holding a dangling grant and no way to
   * restore the role that administers the place.
   */
  deleteCommunityRole(roleId) {
    const role = this.db.prepare('SELECT * FROM community_roles WHERE id = ?').get(roleId);
    if (!role) return false;
    if (role.managed) return false;
    // wave_audience names roles by id with no foreign key (it also names
    // people), so its rows for this role would outlive it (v2.139.0).
    this.db.prepare("DELETE FROM wave_audience WHERE kind = 'role' AND ref_id = ?").run(roleId);
    this.db.prepare('DELETE FROM community_roles WHERE id = ?').run(roleId);
    return true;
  }

  grantCommunityRole(membershipId, roleId, { grantedBy = null, at = null } = {}) {
    // Refuse to CREATE a cross-Community grant, not merely to read one back
    // (CORTEX-COMM-024). The foreign keys check that the membership and the
    // role each exist; nothing checked they belong together, so a future
    // importer or a mistake here could store a row that unions one Community's
    // capabilities into another. Better never to hold the invalid state than
    // to filter it at every read — the reads are defended too, because the rows
    // are already out there on live nodes.
    const scope = this.db.prepare(`
      SELECT m.community_id AS membership_community, r.community_id AS role_community
      FROM community_memberships m, community_roles r
      WHERE m.id = ? AND r.id = ?
    `).get(membershipId, roleId);

    if (!scope) {
      console.warn(`[communities] refused role grant: membership ${membershipId} or role ${roleId} does not exist`);
      return false;
    }
    if (scope.membership_community !== scope.role_community) {
      console.warn(`[communities] refused cross-community role grant: membership is in ${scope.membership_community}, role belongs to ${scope.role_community}`);
      return false;
    }

    this.db.prepare(`
      INSERT OR IGNORE INTO community_membership_roles (membership_id, role_id, granted_by, granted_at)
      VALUES (?, ?, ?, ?)
    `).run(membershipId, roleId, grantedBy, at || new Date().toISOString());
    return true;
  }

  revokeCommunityRole(membershipId, roleId) {
    this.db.prepare(
      'DELETE FROM community_membership_roles WHERE membership_id = ? AND role_id = ?'
    ).run(membershipId, roleId);
  }

  getMemberRoles(communityId, userId) {
    return this.db.prepare(`
      SELECT r.* FROM community_membership_roles mr
      JOIN community_roles r      ON r.id = mr.role_id
      JOIN community_memberships m ON m.id = mr.membership_id
      -- The ROLE has to belong to the same Community as the membership
      -- (CORTEX-COMM-024). The foreign keys check that each referenced row
      -- exists, never that the two belong together, so a role from Community A
      -- granted against a membership in B would have its capabilities unioned
      -- into B's answer. The live routes check scope separately, so there is no
      -- path to it today — this is the predicate that means there never is one.
      WHERE m.community_id = ? AND m.user_id = ? AND r.community_id = m.community_id
      ORDER BY r.priority DESC
    `).all(communityId, userId);
  }

  /**
   * The capability set a member actually holds — the union of their roles.
   *
   * Returns an EMPTY set for anyone whose membership is not 'active'. Someone
   * who has left or been removed keeps their role rows (see
   * setCommunityMemberState) so that rejoining restores them, and reading those
   * rows as live powers would make "removed" mean nothing at all.
   *
   * Phase 2's evaluator is the only thing that should consume this.
   */
  getMemberCapabilities(communityId, userId) {
    const membership = this.getCommunityMembership(communityId, userId);
    if (!membership || membership.state !== 'active') return new Set();
    return unionCapabilities(this.getMemberRoles(communityId, userId));
  }

  /** Highest priority held, for "may A act on B" comparisons. */
  getMemberPriority(communityId, userId) {
    const membership = this.getCommunityMembership(communityId, userId);
    if (!membership || membership.state !== 'active') return -1;
    const roles = this.getMemberRoles(communityId, userId);
    return roles.length ? Math.max(...roles.map(r => r.priority)) : 0;
  }

  // ----- Bans -----

  banFromCommunity(communityId, userId, { reason = null, bannedBy = null, expiresAt = null } = {}) {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO community_bans (id, community_id, user_id, reason, banned_by, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(community_id, user_id) DO UPDATE SET
          reason = excluded.reason, banned_by = excluded.banned_by,
          expires_at = excluded.expires_at, created_at = excluded.created_at
      `).run(uuidv4(), communityId, userId, reason, bannedBy, expiresAt, now);
      // A ban that leaves the membership active is not a ban.
      if (this.getCommunityMembership(communityId, userId)) {
        this.setCommunityMemberState(communityId, userId, 'removed');
      }
    });
    tx();
  }

  getCommunityBan(communityId, userId) {
    const ban = this.db.prepare(
      'SELECT * FROM community_bans WHERE community_id = ? AND user_id = ?'
    ).get(communityId, userId);
    if (!ban) return null;
    // An expired ban is reported as absent rather than deleted, so the record
    // of it having happened survives for moderators to see.
    if (ban.expires_at && new Date(ban.expires_at) <= new Date()) return null;
    return ban;
  }

  // ----- Channels: containers for waves -----

  /**
   * `communityId` of null creates a NODE-LEVEL channel. Whether the caller is
   * allowed to do that (admins only) is Phase 2's decision, not this method's.
   */
  createChannel({ communityId = null, name, slug, description = null, type = 'text', visibility = 'members', sortOrder = 0, createdBy = null, stage = false }) {
    const now = new Date().toISOString();
    const id = uuidv4();
    this.db.prepare(`
      INSERT INTO channels (id, community_id, name, slug, description, type, visibility, sort_order, created_by, created_at, updated_at, stage)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, communityId, name, String(slug || '').trim().toLowerCase(), description, type, visibility, sortOrder, createdBy, now, now, stage ? 1 : 0);
    return this.getChannelById(id);
  }

  getChannelById(id) {
    return this.db.prepare('SELECT * FROM channels WHERE id = ?').get(id) || null;
  }

  listChannels(communityId = null) {
    return communityId === null
      ? this.db.prepare('SELECT * FROM channels WHERE community_id IS NULL ORDER BY sort_order, name').all()
      : this.db.prepare('SELECT * FROM channels WHERE community_id = ? ORDER BY sort_order, name').all(communityId);
  }

  deleteChannel(id) {
    // ON DELETE SET NULL on waves.channel_id: deleting a container must never
    // delete the conversations inside it. They fall back to uncontained, which
    // is a state the rest of Cortex already handles because it is the normal one.
    //
    // "Uncontained" has to mean both columns, though (CORTEX-COMM-019). The
    // foreign key clears `channel_id` and knows nothing about `community_id`,
    // so a deleted channel used to leave its waves still claiming membership of
    // a Community with no channel to put them in — the comment above described
    // a state the data did not reach. Cleared first, in one transaction, so
    // there is no moment where a wave names a channel that has gone.
    this.db.transaction(() => {
      this.db.prepare(
        'UPDATE waves SET community_id = NULL, channel_id = NULL, updated_at = ? WHERE channel_id = ?'
      ).run(new Date().toISOString(), id);
      this.db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    })();
  }


  // ----- Channel permissions (v2.103.3, CORTEX-COMM-011) -----
  //
  // These rows existed from Phase 1 and nothing read them. They now decide
  // access to a restricted channel, so they need accessors and, above all, a
  // way for a Community to grant them — a restriction with no way to lift it
  // is just a locked door with the key thrown away.

  getChannelPermission(channelId, roleId) {
    return this.db.prepare(
      'SELECT * FROM channel_permissions WHERE channel_id = ? AND role_id = ?'
    ).get(channelId, roleId) || null;
  }

  listChannelPermissions(channelId) {
    return this.db.prepare(`
      SELECT cp.*, r.name AS role_name, r.priority
      FROM channel_permissions cp
      JOIN community_roles r ON r.id = cp.role_id
      WHERE cp.channel_id = ?
      ORDER BY r.priority DESC
    `).all(channelId);
  }

  setChannelPermission(channelId, roleId, { allow = [], deny = [] } = {}) {
    this.db.prepare(`
      INSERT INTO channel_permissions (channel_id, role_id, allow, deny)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(channel_id, role_id) DO UPDATE SET allow = excluded.allow, deny = excluded.deny
    `).run(channelId, roleId,
           JSON.stringify(allow.filter(isCapability)),
           JSON.stringify(deny.filter(isCapability)));
    return this.getChannelPermission(channelId, roleId);
  }

  clearChannelPermission(channelId, roleId) {
    this.db.prepare('DELETE FROM channel_permissions WHERE channel_id = ? AND role_id = ?')
      .run(channelId, roleId);
  }

  // ----- Attaching waves to channels -----

  /**
   * Move a wave into a channel, or out of one with `channelId = null`.
   *
   * THIS CHANGES NOBODY'S ACCESS. The wave keeps its participants, its privacy
   * and its encryption keys; all that changes is where it is listed. That is
   * what makes the operation safe in both directions, and it is the invariant
   * to defend if this method is ever extended — the moment attaching a wave
   * starts implying who may read it, migrating one becomes a disclosure.
   */
  setWaveChannel(waveId, channelId) {
    const channel = channelId ? this.getChannelById(channelId) : null;
    if (channelId && !channel) throw new Error('Channel not found');
    // v2.134.0: a private wave arriving in a Community channel is narrowed, and
    // participant rows stop counting there, so its people are named first.
    // Filing changes nobody's access (beyond the Community's owners and admins,
    // who see every narrowed wave). A crew wave follows its crew.
    if (channel?.community_id) {
      const w = this.db.prepare('SELECT privacy, crew_id, created_by FROM waves WHERE id = ?').get(waveId);
      const audienceEmpty = !this.db.prepare('SELECT 1 FROM wave_audience WHERE wave_id = ? LIMIT 1').get(waveId);
      if (w && audienceEmpty && !['public', 'crossServer', 'cross-server', 'group', 'crew'].includes(w.privacy)) {
        const ins = this.db.prepare(`INSERT OR IGNORE INTO wave_audience (wave_id, kind, ref_id) VALUES (?, 'user', ?)`);
        for (const r of this.db.prepare('SELECT user_id FROM wave_participants WHERE wave_id = ?').all(waveId)) ins.run(waveId, r.user_id);
        if (w.created_by && this.findUserById(w.created_by)) ins.run(waveId, w.created_by);
      }
    }
    // A wave arriving in (or leaving) a channel has no place in its order yet,
    // so it goes after the waves the channel's managers have placed.
    this.db.prepare('UPDATE waves SET community_id = ?, channel_id = ?, channel_position = NULL, updated_at = ? WHERE id = ?')
      .run(channel ? channel.community_id : null, channelId || null, new Date().toISOString(), waveId);
    return this.db.prepare('SELECT id, title, privacy, community_id, channel_id FROM waves WHERE id = ?').get(waveId);
  }

  listWavesInChannel(channelId) {
    return this.db.prepare(
      'SELECT * FROM waves WHERE channel_id = ? ORDER BY updated_at DESC'
    ).all(channelId);
  }

  /**
   * Just enough of each wave in a channel to decide who may see it
   * (CORTEX-COMM-014 / 013).
   *
   * The channel listing used to count waves with `listWavesInChannel(id).length`
   * — every column of every row, loaded and discarded, to produce one integer,
   * and an integer that counted waves the caller could not read. A member could
   * watch the private waves in a channel appear and disappear without ever
   * being in one.
   */
  /**
   * Whether a wave's channel decides who sees it, and how (v2.128.0, v2.134.0).
   *
   * - 'public': a public wave in a channel is public to the channel, not the
   *   node. A node-level channel has no Community, so its public waves are
   *   node-public, as before.
   * - 'narrowed': a wave in a Community channel that is not public. Only its
   *   audience sees it: the people and Community roles named in wave_audience,
   *   the crew of a crew wave, and the Community's owners and admins, all of
   *   whom must also be able to see the channel.
   * - null: the channel does not decide. No channel; a wave still waiting for
   *   its owner's review, which keeps the access it had; a wave with people on
   *   other servers (phase 6); a non-public wave in a node-level channel.
   *
   * Returns { kind, channel } or null. A channel that cannot be read fails
   * closed: { kind: 'unreadable' }.
   */
  channelWaveRule(wave, memo = null) {
    if (!wave) return null;
    const channelId = wave.channelId ?? wave.channel_id ?? null;
    if (!channelId) return null;
    const isPublic = wave.privacy === 'public';
    if (!isPublic) {
      if ((wave.reviewState ?? wave.review_state) === 'needs_review') return null;
      if (wave.privacy === 'crossServer' || wave.privacy === 'cross-server') return null;
    }
    // Channels are the same for everyone, so this part of the memo may be
    // shared; answers about a person are keyed by that person.
    const key = `channel\u0000${channelId}`;
    let channel;
    if (memo?.has(key)) channel = memo.get(key);
    else {
      try { channel = this.getChannelById(channelId) || null; } catch { channel = undefined; }
      memo?.set(key, channel);
    }
    if (channel === undefined) return { kind: 'unreadable' };
    if (!channel) return isPublic ? { kind: 'unreadable' } : null;
    if (channel.community_id === null) return isPublic ? { kind: 'node', channel } : null;
    return { kind: isPublic ? 'public' : 'narrowed', channel };
  }

  /**
   * May this person see this wave, as far as its channel decides? (v2.128.0,
   * narrowed waves since v2.134.0.)
   *
   * Participant rows never count here. Reading or posting in a public wave adds
   * a participant row, and so does opening any wave someone can see; honouring
   * them would let anyone who once saw a wave keep it after losing the channel,
   * or after the wave was narrowed. Only the channel and the audience decide.
   *
   * Returns null when the channel does not decide (see channelWaveRule), else
   * true or false. `memo` may be shared across waves AND people: every answer
   * about a person is keyed by that person (CORTEX-COMM-027 was a memo keyed
   * only by channel, shared across people).
   */
  channelWaveVisible(wave, userId, memo = null) {
    const rule = this.channelWaveRule(wave, memo);
    if (!rule) return null;
    if (rule.kind === 'unreadable') return false; // fail closed
    if (rule.kind === 'node') return true;
    if (!userId) return false;
    if (!this.canSeeChannelFor(rule.channel.id, userId, memo)) return false;
    if (rule.kind === 'public') return true;
    return this.narrowedWaveAdmits(wave, rule.channel.community_id, userId, memo);
  }

  /** Kept for the v2.128.0 call sites; the rule now covers narrowed waves too. */
  channelPublicWaveVisible(wave, userId, memo = null) {
    return this.channelWaveVisible(wave, userId, memo);
  }

  canSeeChannelFor(channelId, userId, memo = null) {
    const key = `see\u0000${userId}\u0000${channelId}`;
    if (memo?.has(key)) return memo.get(key);
    let ok = false;
    try { ok = canDiscoverChannel(this, { kind: 'user', userId }, channelId).allowed === true; }
    catch { ok = false; } // fail closed
    memo?.set(key, ok);
    return ok;
  }

  /**
   * Whether someone who can see a narrowed wave's channel is in its audience
   * (v2.134.0): named; holding a named role (live: a role granted later counts,
   * one taken away stops counting); in the crew of a crew wave; or an owner or
   * admin of the Community, who see every narrowed wave as Discord
   * administrators see every channel.
   */
  narrowedWaveAdmits(wave, communityId, userId, memo = null) {
    const waveId = wave?.id;
    if (!waveId || !userId) return false;
    if (this.isCommunityManager(communityId, userId, memo)) return true;
    const named = this.db.prepare(`
      SELECT 1 FROM wave_audience a
      WHERE a.wave_id = ? AND (
        (a.kind = 'user' AND a.ref_id = ?)
        OR (a.kind = 'role' AND EXISTS (
          SELECT 1 FROM community_membership_roles mr
          JOIN community_memberships m ON m.id = mr.membership_id
          JOIN community_roles r ON r.id = mr.role_id
          WHERE mr.role_id = a.ref_id AND m.user_id = ? AND m.state = 'active'
            AND m.community_id = ? AND r.community_id = ?
        ))
      ) LIMIT 1`).get(waveId, userId, userId, communityId, communityId);
    if (named) return true;
    const crewId = wave.groupId ?? wave.crewId ?? wave.crew_id ?? null;
    if ((wave.privacy === 'group' || wave.privacy === 'crew') && crewId) return this.isGroupMember(crewId, userId);
    return false;
  }

  /** A Community owner or admin: whoever effectively holds community.manage. */
  isCommunityManager(communityId, userId, memo = null) {
    const key = `manager\u0000${userId}\u0000${communityId}`;
    if (memo?.has(key)) return memo.get(key);
    let ok = false;
    try { ok = effectiveCapabilities(this, { kind: 'user', userId }, communityId).has('community.manage'); }
    catch { ok = false; }
    memo?.set(key, ok);
    return ok;
  }

  /** A non-public wave in a Community channel that is not waiting for review. */
  isNarrowedChannelWave(wave) {
    return this.channelWaveRule(wave)?.kind === 'narrowed';
  }

  getWaveAudience(waveId) {
    const rows = this.db.prepare('SELECT kind, ref_id FROM wave_audience WHERE wave_id = ?').all(waveId);
    return {
      userIds: rows.filter(r => r.kind === 'user').map(r => r.ref_id),
      roleIds: rows.filter(r => r.kind === 'role').map(r => r.ref_id),
    };
  }

  setWaveAudience(waveId, { userIds = [], roleIds = [] } = {}) {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM wave_audience WHERE wave_id = ?').run(waveId);
      const ins = this.db.prepare('INSERT OR IGNORE INTO wave_audience (wave_id, kind, ref_id) VALUES (?, ?, ?)');
      for (const u of new Set(userIds)) ins.run(waveId, 'user', u);
      for (const r of new Set(roleIds)) ins.run(waveId, 'role', r);
    });
    tx();
  }

  clearWaveAudience(waveId) {
    this.db.prepare('DELETE FROM wave_audience WHERE wave_id = ?').run(waveId);
  }

  isWaveAudienceUser(waveId, userId) {
    return !!this.db.prepare(`SELECT 1 FROM wave_audience WHERE wave_id = ? AND kind = 'user' AND ref_id = ?`).get(waveId, userId);
  }

  addWaveAudienceUser(waveId, userId) {
    this.db.prepare(`INSERT OR IGNORE INTO wave_audience (wave_id, kind, ref_id) VALUES (?, 'user', ?)`).run(waveId, userId);
  }

  removeWaveAudienceUser(waveId, userId) {
    this.db.prepare(`DELETE FROM wave_audience WHERE wave_id = ? AND kind = 'user' AND ref_id = ?`).run(waveId, userId);
  }

  setWaveReviewState(waveId, state) {
    this.db.prepare('UPDATE waves SET review_state = ? WHERE id = ?').run(state, waveId);
  }

  /**
   * Narrowed waves someone may be in without a participant row (v2.134.0):
   * named, holding a named role, or managing the Community. The wave lists add
   * these and then filter every wave through channelWaveVisible, so this only
   * has to be a superset.
   */
  audienceWaveIdsForUser(userId) {
    return this.db.prepare(`
      SELECT DISTINCT w.id FROM waves w
      JOIN channels ch ON ch.id = w.channel_id
      WHERE w.privacy NOT IN ('public', 'crossServer', 'cross-server')
        AND (w.review_state IS NULL OR w.review_state != 'needs_review')
        AND ch.community_id IS NOT NULL
        AND (w.is_profile_wave IS NULL OR w.is_profile_wave = 0)
        AND (
          EXISTS (SELECT 1 FROM wave_audience a WHERE a.wave_id = w.id AND a.kind = 'user' AND a.ref_id = ?)
          OR EXISTS (
            SELECT 1 FROM wave_audience a
            JOIN community_membership_roles mr ON mr.role_id = a.ref_id
            JOIN community_memberships m ON m.id = mr.membership_id
            WHERE a.wave_id = w.id AND a.kind = 'role' AND m.user_id = ? AND m.state = 'active')
          OR EXISTS (
            SELECT 1 FROM community_memberships m
            JOIN community_membership_roles mr ON mr.membership_id = m.id
            JOIN community_roles r ON r.id = mr.role_id
            WHERE m.community_id = ch.community_id AND m.user_id = ? AND m.state = 'active'
              AND r.permissions LIKE '%community.manage%')
        )`).all(userId, userId, userId).map(r => r.id);
  }

  /**
   * Everyone a narrowed wave admits (v2.134.0), for fan-out: live updates,
   * push, @everyone. Candidates are the named people, the holders of named
   * roles, the crew of a crew wave and the Community's members who might
   * manage it; each is then asked through channelWaveVisible, one by one.
   * `only` narrows the candidates first (live updates ask only about people
   * who are connected). Null for a wave that is not narrowed.
   */
  narrowedWaveMemberIds(wave, { only = null } = {}) {
    const rule = this.channelWaveRule(wave);
    if (rule?.kind !== 'narrowed') return null;
    const communityId = rule.channel.community_id;
    const candidates = new Set(this.db.prepare(`
      SELECT a.ref_id AS user_id FROM wave_audience a WHERE a.wave_id = ? AND a.kind = 'user'
      UNION
      SELECT m.user_id FROM wave_audience a
        JOIN community_membership_roles mr ON mr.role_id = a.ref_id
        JOIN community_memberships m ON m.id = mr.membership_id
        WHERE a.wave_id = ? AND a.kind = 'role' AND m.state = 'active' AND m.community_id = ?
      UNION
      SELECT m.user_id FROM community_memberships m
        JOIN community_membership_roles mr ON mr.membership_id = m.id
        JOIN community_roles r ON r.id = mr.role_id
        WHERE m.community_id = ? AND m.state = 'active' AND r.permissions LIKE '%community.manage%'
    `).all(wave.id, wave.id, communityId, communityId).map(r => r.user_id));
    const crewId = wave.groupId ?? wave.crewId ?? wave.crew_id ?? null;
    if ((wave.privacy === 'group' || wave.privacy === 'crew') && crewId) {
      for (const r of this.db.prepare('SELECT user_id FROM crew_members WHERE crew_id = ?').all(crewId)) candidates.add(r.user_id);
    }
    const memo = new Map();
    return new Set([...candidates].filter(uid => (!only || only(uid)) && this.channelWaveVisible(wave, uid, memo) === true));
  }

  /**
   * Sort the channel waves that existed before v2.134.0, once. A non-public
   * wave whose people (participants and creator, or its crew) can all see the
   * channel becomes narrowed: a private wave to those people by name, a crew
   * wave to its crew. One that includes anyone who cannot is marked for its
   * owner's review and keeps its access until then.
   */
  migrateChannelWaveAudiences() {
    const rows = this.db.prepare(`
      SELECT w.id, w.privacy, w.crew_id, w.channel_id, w.created_by
      FROM waves w JOIN channels ch ON ch.id = w.channel_id
      WHERE ch.community_id IS NOT NULL AND w.privacy NOT IN ('public', 'crossServer', 'cross-server')
        AND w.review_state IS NULL
    `).all();
    let narrowed = 0, review = 0;
    const memo = new Map();
    const tx = this.db.transaction(() => {
      for (const w of rows) {
        if (this.narrowIfAllInside(w, memo)) { narrowed++; continue; }
        this.setWaveReviewState(w.id, 'needs_review');
        review++;
      }
    });
    tx();
    return { narrowed, review };
  }

  /**
   * Narrow a non-public channel wave when everyone in it can see its channel:
   * a private wave to its people by name (participant rows stop counting), a
   * crew wave to its crew, which stays live. Clears a review. False, changing
   * nothing, while anyone in it cannot see the channel. `w` is a waves row.
   */
  narrowIfAllInside(w, memo = new Map()) {
    const isCrew = (w.privacy === 'group' || w.privacy === 'crew') && w.crew_id;
    const people = new Set(this.db.prepare('SELECT user_id FROM wave_participants WHERE wave_id = ?').all(w.id).map(r => r.user_id));
    if (isCrew) {
      for (const m of this.db.prepare('SELECT user_id FROM crew_members WHERE crew_id = ?').all(w.crew_id)) people.add(m.user_id);
    } else if (w.created_by && this.findUserById(w.created_by)) {
      people.add(w.created_by);
    }
    if ([...people].some(uid => !this.canSeeChannelFor(w.channel_id, uid, memo))) return false;
    if (!isCrew) {
      const ins = this.db.prepare(`INSERT OR IGNORE INTO wave_audience (wave_id, kind, ref_id) VALUES (?, 'user', ?)`);
      for (const uid of people) ins.run(w.id, uid);
    }
    if (w.review_state) this.setWaveReviewState(w.id, null);
    return true;
  }

  /**
   * Waves in review in one Community whose people can now all see their
   * channel (the people outside were invited and joined): narrowed as the
   * migration would have narrowed them (v2.135.1). Returns their ids.
   */
  settleReviewWaves(communityId) {
    const rows = this.db.prepare(`
      SELECT w.id, w.privacy, w.crew_id, w.channel_id, w.created_by, w.review_state
      FROM waves w JOIN channels ch ON ch.id = w.channel_id
      WHERE ch.community_id = ? AND w.review_state = 'needs_review'
        AND w.privacy NOT IN ('public', 'crossServer', 'cross-server')
    `).all(communityId);
    const memo = new Map();
    const settled = [];
    this.db.transaction(() => {
      for (const w of rows) if (this.narrowIfAllInside(w, memo)) settled.push(w.id);
    })();
    return settled;
  }

  /**
   * For a wave in a Community channel, a predicate saying who of its
   * participants may still see it; null when the channel does not decide
   * (v2.128.0, narrowed waves since v2.134.0). Each person is asked for
   * themselves.
   */
  channelPublicWaveAudience(waveId) {
    const w = this.db.prepare('SELECT id, privacy, channel_id, crew_id, review_state FROM waves WHERE id = ?').get(waveId);
    const memo = new Map();
    if (!this.channelWaveRule(w, memo)) return null;
    return (userId) => this.channelWaveVisible(w, userId, memo) === true;
  }

  /**
   * Which Communities may this person know exist? (CORTEX-COMM-014)
   *
   * A wave carries the id of the channel and Community it was filed into, and
   * the wave list handed those out to every participant. Wave membership and
   * Community membership are not the same thing: someone invited into a single
   * wave that happens to live in a private Community's channel could read the
   * private Community's id straight out of their own sidebar payload, and from
   * there probe for more.
   *
   * Public Communities are knowable by anyone; the rest need an active
   * membership. Computed once per list rather than per wave.
   */
  visibleCommunityIds(userId) {
    const ids = new Set();
    try {
      for (const r of this.db.prepare("SELECT id FROM communities WHERE visibility = 'public' AND status = 'active'").all()) {
        ids.add(r.id);
      }
      if (userId) {
        for (const r of this.db.prepare(
          "SELECT community_id FROM community_memberships WHERE user_id = ? AND state = 'active'"
        ).all(userId)) {
          ids.add(r.community_id);
        }
      }
    } catch { /* Communities may not exist on an older node */ }
    return ids;
  }

  listChannelWaveContainment(channelId, limit = 500) {
    return this.db.prepare(`
      SELECT id, privacy, crew_id, federation_state
      FROM waves WHERE channel_id = ?
      ORDER BY updated_at DESC LIMIT ?
    `).all(channelId, limit);
  }



  // ----- Wave invitations (v2.130.0) -----
  // Pending only: see the migration. Expired rows are dropped as they are read.

  _dropExpiredWaveInvitations() {
    this.db.prepare('DELETE FROM wave_invitations WHERE expires_at <= ?').run(new Date().toISOString());
  }

  createWaveInvitation({ waveId, invitedUserId, invitedBy, ttlDays = 30 }) {
    this._dropExpiredWaveInvitations();
    const now = new Date();
    const row = {
      id: `winv-${uuidv4()}`,
      wave_id: waveId,
      invited_user_id: invitedUserId,
      invited_by: invitedBy,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + ttlDays * 86400000).toISOString(),
    };
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO wave_invitations (id, wave_id, invited_user_id, invited_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(row.id, row.wave_id, row.invited_user_id, row.invited_by, row.created_at, row.expires_at);
    // Already invited: the existing question stands; do not ask twice.
    return result.changes > 0 ? row : null;
  }

  getWaveInvitation(id) {
    this._dropExpiredWaveInvitations();
    return this.db.prepare('SELECT * FROM wave_invitations WHERE id = ?').get(id) || null;
  }

  getWaveInvitationFor(waveId, userId) {
    this._dropExpiredWaveInvitations();
    return this.db.prepare('SELECT * FROM wave_invitations WHERE wave_id = ? AND invited_user_id = ?').get(waveId, userId) || null;
  }

  listWaveInvitationsForUser(userId) {
    this._dropExpiredWaveInvitations();
    return this.db.prepare(`
      SELECT i.*, w.title AS wave_title, w.privacy AS wave_privacy, w.encrypted AS wave_encrypted,
             u.handle AS inviter_handle, u.display_name AS inviter_name, u.avatar AS inviter_avatar
      FROM wave_invitations i
      JOIN waves w ON w.id = i.wave_id
      LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.invited_user_id = ?
      ORDER BY i.created_at DESC
    `).all(userId);
  }

  listWaveInvitationsForWave(waveId) {
    this._dropExpiredWaveInvitations();
    return this.db.prepare(`
      SELECT i.id, i.invited_user_id, i.invited_by, i.created_at,
             u.handle, u.display_name, u.avatar
      FROM wave_invitations i JOIN users u ON u.id = i.invited_user_id
      WHERE i.wave_id = ?
      ORDER BY i.created_at
    `).all(waveId);
  }

  deleteWaveInvitation(id) {
    return this.db.prepare('DELETE FROM wave_invitations WHERE id = ?').run(id).changes > 0;
  }

  // ----- Invitations across servers (v2.137.0) -----
  // Sent: on the wave's server, who elsewhere was asked. Received: on the
  // invitee's server, the question. Both pending only, like wave_invitations.

  _dropExpiredFederatedInvitations() {
    const now = new Date().toISOString();
    this.db.prepare('DELETE FROM remote_wave_invitations WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM federated_wave_invitations WHERE expires_at <= ?').run(now);
  }

  createRemoteWaveInvitation({ waveId, nodeName, handle, invitedBy, ttlDays = 30 }) {
    this._dropExpiredFederatedInvitations();
    const now = new Date();
    const row = {
      id: `rinv-${uuidv4()}`, wave_id: waveId, node_name: nodeName, handle: String(handle).toLowerCase(),
      invited_by: invitedBy, created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + ttlDays * 86400000).toISOString(),
    };
    // Review 3B round 6: numbered from a counter per wave that outlives its
    // invitations, so a replacement is always numbered after what it replaced.
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        INSERT OR IGNORE INTO remote_wave_invitations (id, wave_id, node_name, handle, invited_by, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.wave_id, row.node_name, row.handle, row.invited_by, row.created_at, row.expires_at);
      if (result.changes === 0) return null;
      row.seq = this.db.prepare(`
        INSERT INTO remote_invitation_order (wave_id, seq) VALUES (?, 1)
        ON CONFLICT (wave_id) DO UPDATE SET seq = seq + 1
        RETURNING seq
      `).get(waveId).seq;
      this.db.prepare('UPDATE remote_wave_invitations SET seq = ? WHERE id = ?').run(row.seq, row.id);
      return row;
    })();
  }

  getRemoteWaveInvitation(id) {
    this._dropExpiredFederatedInvitations();
    return this.db.prepare('SELECT * FROM remote_wave_invitations WHERE id = ?').get(id) || null;
  }

  findRemoteWaveInvitation(waveId, nodeName, handle) {
    this._dropExpiredFederatedInvitations();
    return this.db.prepare('SELECT * FROM remote_wave_invitations WHERE wave_id = ? AND node_name = ? AND handle = ?')
      .get(waveId, nodeName, String(handle).toLowerCase()) || null;
  }

  listRemoteWaveInvitations(waveId) {
    this._dropExpiredFederatedInvitations();
    return this.db.prepare('SELECT * FROM remote_wave_invitations WHERE wave_id = ? ORDER BY created_at').all(waveId);
  }

  deleteRemoteWaveInvitation(id) {
    return this.db.prepare('DELETE FROM remote_wave_invitations WHERE id = ?').run(id).changes > 0;
  }

  createFederatedWaveInvitation({ invitedUserId, originNode, originWaveId, waveTitle, inviter, memberCount = 0, ttlDays = 30, originInvitationId = null }) {
    this._dropExpiredFederatedInvitations();
    const now = new Date();
    const row = {
      id: `finv-${uuidv4()}`, invited_user_id: invitedUserId, origin_node: originNode, origin_wave_id: originWaveId,
      wave_title: String(waveTitle || '').slice(0, 200), inviter: JSON.stringify(inviter || {}),
      member_count: Math.max(0, Math.min(10000, parseInt(memberCount, 10) || 0)),
      created_at: now.toISOString(), expires_at: new Date(now.getTime() + ttlDays * 86400000).toISOString(),
    };
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO federated_wave_invitations
        (id, invited_user_id, origin_node, origin_wave_id, wave_title, inviter, member_count, created_at, expires_at, origin_invitation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(row.id, row.invited_user_id, row.origin_node, row.origin_wave_id, row.wave_title, row.inviter,
      row.member_count, row.created_at, row.expires_at, originInvitationId);
    // Review 3B round 5: asked already, but by a new invitation there (the
    // first withdrawn or expired, and its notice not here yet). The question
    // stands, now about the new one, with a new membership id when accepted.
    if (result.changes === 0 && originInvitationId) {
      this.db.prepare(`UPDATE federated_wave_invitations SET origin_invitation_id = ?, membership_id = NULL, membership_number = NULL
                        WHERE invited_user_id = ? AND origin_node = ? AND origin_wave_id = ?
                          AND (origin_invitation_id IS NULL OR origin_invitation_id <> ?)`)
        .run(originInvitationId, invitedUserId, originNode, originWaveId, originInvitationId);
    }
    return result.changes > 0 ? { ...row, origin_invitation_id: originInvitationId } : null;
  }

  getFederatedWaveInvitation(id) {
    this._dropExpiredFederatedInvitations();
    return this.db.prepare('SELECT * FROM federated_wave_invitations WHERE id = ?').get(id) || null;
  }

  listFederatedWaveInvitationsForUser(userId) {
    this._dropExpiredFederatedInvitations();
    return this.db.prepare('SELECT * FROM federated_wave_invitations WHERE invited_user_id = ? ORDER BY created_at DESC').all(userId);
  }

  deleteFederatedWaveInvitation(id) {
    return this.db.prepare('DELETE FROM federated_wave_invitations WHERE id = ?').run(id).changes > 0;
  }

  // ----- People in a wave on other servers (v2.138.0), on the wave's server -----

  addWaveRemoteMember(waveId, { nodeName, handle, remoteUserId = null, displayName = null, avatar = null }) {
    if (!nodeName || !handle) return false;
    const h = String(handle).toLowerCase();
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO wave_remote_members (wave_id, node_name, handle, remote_user_id, display_name, avatar, joined_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(waveId, nodeName, h, remoteUserId, displayName, avatar, new Date().toISOString());
    if (!result.changes && (remoteUserId || displayName)) {
      this.db.prepare(`UPDATE wave_remote_members SET remote_user_id = COALESCE(?, remote_user_id), display_name = COALESCE(?, display_name),
                         avatar = COALESCE(?, avatar) WHERE wave_id = ? AND node_name = ? AND handle = ?`)
        .run(remoteUserId, displayName, avatar, waveId, nodeName, h);
    }
    return result.changes > 0;
  }

  listWaveRemoteMembers(waveId) {
    return this.db.prepare('SELECT * FROM wave_remote_members WHERE wave_id = ? ORDER BY joined_at').all(waveId);
  }

  getWaveRemoteMember(waveId, nodeName, handle) {
    return this.db.prepare('SELECT * FROM wave_remote_members WHERE wave_id = ? AND node_name = ? AND handle = ?')
      .get(waveId, nodeName, String(handle).toLowerCase()) || null;
  }

  removeWaveRemoteMember(waveId, nodeName, handle) {
    return this.db.prepare('DELETE FROM wave_remote_members WHERE wave_id = ? AND node_name = ? AND handle = ?')
      .run(waveId, nodeName, String(handle).toLowerCase()).changes > 0;
  }

  // ---- Batch 3B: removed stays removed ----

  /** Someone elsewhere was removed from, or left, a wave here. */
  recordWaveRemoteMemberRemoval(waveId, nodeName, handle, remoteUserId = null) {
    const uid = typeof remoteUserId === 'string' && remoteUserId ? remoteUserId.slice(0, 100) : null;
    this.db.prepare(`INSERT INTO wave_remote_member_removals (wave_id, node_name, handle, remote_user_id, removed_at) VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT (wave_id, node_name, handle) DO UPDATE SET removed_at = excluded.removed_at,
                       remote_user_id = COALESCE(excluded.remote_user_id, wave_remote_member_removals.remote_user_id)`)
      .run(waveId, nodeName, String(handle).toLowerCase(), uid, new Date().toISOString());
  }

  /** Removed (or left) by handle, or by their id on their server when one was known. */
  isWaveRemoteMemberRemoved(waveId, nodeName, { handle = null, userId = null } = {}) {
    return !!this.db.prepare(`SELECT 1 FROM wave_remote_member_removals WHERE wave_id = ? AND node_name = ?
                                AND (handle = ? OR (remote_user_id IS NOT NULL AND remote_user_id = ?))`)
      .get(waveId, nodeName, handle == null ? null : String(handle).toLowerCase(), userId == null ? null : String(userId));
  }

  /** Only an accepted invitation brings them back. */
  clearWaveRemoteMemberRemoval(waveId, nodeName, handle, remoteUserId = null) {
    this.db.prepare(`DELETE FROM wave_remote_member_removals WHERE wave_id = ? AND node_name = ?
                       AND (handle = ? OR (remote_user_id IS NOT NULL AND remote_user_id = ?))`)
      .run(waveId, nodeName, String(handle).toLowerCase(), typeof remoteUserId === 'string' ? remoteUserId : null);
  }

  /** On a wave's server: which acceptance this membership came from, and its number. */
  setWaveRemoteMembershipId(waveId, nodeName, handle, membershipId, membershipNumber = null) {
    this.db.prepare('UPDATE wave_remote_members SET membership_id = ?, membership_number = ? WHERE wave_id = ? AND node_name = ? AND handle = ?')
      .run(membershipId, membershipId && Number.isSafeInteger(membershipNumber) ? membershipNumber : null, waveId, nodeName, String(handle).toLowerCase());
  }

  /**
   * On a wave's server (review 3B round 11): a leave from that server ended
   * this person's memberships up to this number. An acceptance numbered no
   * higher was sent before that leave, so it doesn't list them again. One
   * row per person and wave; it only goes up.
   */
  recordWaveRemoteMembershipEnds(waveId, nodeName, handle, through) {
    if (!Number.isSafeInteger(through) || through <= 0) return;
    this.db.prepare(`INSERT INTO wave_remote_membership_ended (wave_id, node_name, handle, ended_through, updated_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT (wave_id, node_name, handle) DO UPDATE SET
                       ended_through = MAX(ended_through, excluded.ended_through), updated_at = excluded.updated_at`)
      .run(waveId, nodeName, String(handle).toLowerCase(), through, new Date().toISOString());
  }

  /**
   * On a wave's server (review 3B round 12): the highest membership number
   * held for this person from that server, listed or ended. An acceptance
   * numbered no higher is not a newer membership.
   */
  waveRemoteMembershipFloor(waveId, nodeName, handle) {
    const h = String(handle).toLowerCase();
    const ended = this.db.prepare('SELECT ended_through FROM wave_remote_membership_ended WHERE wave_id = ? AND node_name = ? AND handle = ?')
      .get(waveId, nodeName, h)?.ended_through || 0;
    const listed = this.db.prepare('SELECT membership_number FROM wave_remote_members WHERE wave_id = ? AND node_name = ? AND handle = ? AND membership_id IS NOT NULL')
      .get(waveId, nodeName, h)?.membership_number || 0;
    return Math.max(ended, listed);
  }

  /**
   * On a copy's server (review 3B round 11): one person's memberships of one
   * wave elsewhere. Numbers made here only go up, so every decision about a
   * late answer, leave or removal is a comparison with one of these, and no
   * list of ids is kept or pruned.
   */
  federatedMembershipState(originNode, originWaveId, userId) {
    return this.db.prepare(`SELECT last_number, accepted_number, removed_through, floor_pending FROM federated_membership_state
                             WHERE origin_node = ? AND origin_wave_id = ? AND user_id = ?`)
      .get(originNode, originWaveId, userId) || { last_number: 0, accepted_number: 0, removed_through: 0, floor_pending: 0 };
  }

  /** Raise one of the state's numbers to at least this (never lowers it). */
  raiseFederatedMembershipState(originNode, originWaveId, userId, column, value) {
    if (!['last_number', 'accepted_number', 'removed_through', 'floor_pending'].includes(column)) throw new Error('bad column');
    // Review 3B round 13: never past the highest membership number.
    if (!Number.isSafeInteger(value) || value <= 0 || value > MEMBERSHIP_NUMBER_MAX) return;
    this.db.prepare(`INSERT INTO federated_membership_state (origin_node, origin_wave_id, user_id, ${column}, updated_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT (origin_node, origin_wave_id, user_id) DO UPDATE SET
                       ${column} = MAX(${column}, excluded.${column}), updated_at = excluded.updated_at`)
      .run(originNode, originWaveId, userId, value, new Date().toISOString());
  }

  /**
   * A new membership number: above every one made before for this person in
   * that wave, and at least now in milliseconds, so it usually stays above
   * them after a database restored from before they were made. Where it
   * doesn't (the clock was ahead then), the wave's server's numbers are
   * learned (review 3B round 12): from an acceptance's answer, a removal,
   * and a leave that fell short.
   */
  nextFederatedMembershipNumber(originNode, originWaveId, userId) {
    const n = Math.max(this.federatedMembershipState(originNode, originWaveId, userId).last_number + 1, Date.now());
    // Review 3B round 13: none left (only a wave's server naming the highest
    // number, in its own wave, gets here). Null: no acceptance is sent,
    // rather than one without a number.
    if (n > MEMBERSHIP_NUMBER_MAX) return null;
    this.raiseFederatedMembershipState(originNode, originWaveId, userId, 'last_number', n);
    return n;
  }

  /** Review 3B round 13: the floor is settled; clear it unless a higher one came meanwhile. */
  clearFederatedMembershipFloor(originNode, originWaveId, userId, upTo) {
    this.db.prepare(`UPDATE federated_membership_state SET floor_pending = 0, updated_at = ?
                     WHERE origin_node = ? AND origin_wave_id = ? AND user_id = ? AND floor_pending <= ?`)
      .run(new Date().toISOString(), originNode, originWaveId, userId, upTo);
  }

  /** Review 3B round 13: every person and wave elsewhere with a floor still to settle. */
  listFederatedMembershipFloors() {
    return this.db.prepare('SELECT origin_node, origin_wave_id, user_id FROM federated_membership_state WHERE floor_pending > 0').all();
  }

  /**
   * "Up to now": a number at least every one made before for them, which
   * every later one exceeds. A leave or a removal ends their memberships up
   * to it.
   */
  federatedMembershipsThrough(originNode, originWaveId, userId) {
    const n = Math.max(this.federatedMembershipState(originNode, originWaveId, userId).last_number, Date.now());
    this.raiseFederatedMembershipState(originNode, originWaveId, userId, 'last_number', n);
    return n;
  }

  /**
   * The id and number an invitation is accepted with: made once, so asking
   * again sends the same ones. Made again only if the wave's server has
   * since removed every membership up to that number (review 3B round 11):
   * accepting again is then a new acceptance, not the one it ended.
   */
  federatedInvitationMembership(invitationId, makeId, makeNumber, endedThrough = 0) {
    const read = () => this.db.prepare('SELECT membership_id, membership_number FROM federated_wave_invitations WHERE id = ?').get(invitationId);
    const row = read();
    if (!row) return null;
    if (row.membership_id && Number.isSafeInteger(row.membership_number) && row.membership_number > endedThrough) {
      return { id: row.membership_id, number: row.membership_number };
    }
    const renew = row.membership_id && Number.isSafeInteger(row.membership_number);
    // Review 3B round 13: no number left; nothing is accepted without one.
    const number = makeNumber();
    if (!Number.isSafeInteger(number)) return { id: null, number: null, exhausted: true };
    this.db.prepare('UPDATE federated_wave_invitations SET membership_id = ?, membership_number = ? WHERE id = ?')
      .run(renew || !row.membership_id ? makeId() : row.membership_id, number, invitationId);
    const now = read();
    return now?.membership_id ? { id: now.membership_id, number: now.membership_number } : null;
  }

  /**
   * Review 3B round 12: an invitation here holds this membership number (its
   * acceptance may be asked again). Review 3B round 14: only one still open.
   * Expired rows are deleted only by other invitation operations, so one
   * left behind would otherwise put a floor off for good.
   */
  hasFederatedInvitationMembership(originNode, originWaveId, userId, membershipNumber) {
    return !!this.db.prepare(`SELECT 1 FROM federated_wave_invitations WHERE origin_node = ? AND origin_wave_id = ?
                                AND invited_user_id = ? AND membership_number = ?
                                AND expires_at > ?`)
      .get(originNode, originWaveId, userId, membershipNumber, new Date().toISOString());
  }

  /**
   * On an invitee's server (review 3B round 6): may an invitation numbered
   * `seq` be put to this person? Only if nothing newer from that wave has
   * been seen for them, and this one was not answered or withdrawn here. A
   * yes remembers it as the newest. Invitations without a number (a server
   * before 3B) are not checked.
   */
  admitFederatedInvitation(originNode, originWaveId, userId, invitationId, seq) {
    if (!Number.isInteger(seq) || seq < 1 || !invitationId) return true;
    const now = new Date();
    this.db.prepare('DELETE FROM federated_invitation_marks WHERE updated_at < ?')
      .run(new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000).toISOString());
    const mark = this.db.prepare('SELECT seq, invitation_id, closed FROM federated_invitation_marks WHERE origin_node = ? AND origin_wave_id = ? AND user_id = ?')
      .get(originNode, originWaveId, userId);
    if (mark && seq < mark.seq) return false;
    if (mark && seq === mark.seq) return !mark.closed && mark.invitation_id === invitationId;
    this.db.prepare(`INSERT INTO federated_invitation_marks (origin_node, origin_wave_id, user_id, seq, invitation_id, closed, updated_at)
                     VALUES (?, ?, ?, ?, ?, 0, ?)
                     ON CONFLICT (origin_node, origin_wave_id, user_id)
                     DO UPDATE SET seq = excluded.seq, invitation_id = excluded.invitation_id, closed = 0, updated_at = excluded.updated_at`)
      .run(originNode, originWaveId, userId, seq, invitationId, now.toISOString());
    return true;
  }

  /**
   * On an invitee's server: an invitation was answered or withdrawn, so a
   * late delivery of it is not put to them again. A withdrawal arriving
   * before its invitation (`seq` newer than any seen) is remembered, closed.
   */
  closeFederatedInvitation(originNode, originWaveId, userId, invitationId, seq = null) {
    if (!invitationId) return;
    const mark = this.db.prepare('SELECT seq, invitation_id FROM federated_invitation_marks WHERE origin_node = ? AND origin_wave_id = ? AND user_id = ?')
      .get(originNode, originWaveId, userId);
    const now = new Date().toISOString();
    if (Number.isInteger(seq) && seq > 0 && (!mark || seq > mark.seq)) {
      this.db.prepare(`INSERT INTO federated_invitation_marks (origin_node, origin_wave_id, user_id, seq, invitation_id, closed, updated_at)
                       VALUES (?, ?, ?, ?, ?, 1, ?)
                       ON CONFLICT (origin_node, origin_wave_id, user_id)
                       DO UPDATE SET seq = excluded.seq, invitation_id = excluded.invitation_id, closed = 1, updated_at = excluded.updated_at`)
        .run(originNode, originWaveId, userId, seq, invitationId, now);
      return;
    }
    if (mark && mark.invitation_id === invitationId) {
      this.db.prepare('UPDATE federated_invitation_marks SET closed = 1, updated_at = ? WHERE origin_node = ? AND origin_wave_id = ? AND user_id = ?')
        .run(now, originNode, originWaveId, userId);
    }
  }

  /** On an invitee's server: the newest invitation from that wave seen for them, if numbered. */
  federatedInvitationMark(originNode, originWaveId, userId) {
    return this.db.prepare('SELECT seq, invitation_id, closed FROM federated_invitation_marks WHERE origin_node = ? AND origin_wave_id = ? AND user_id = ?')
      .get(originNode, originWaveId, userId) || null;
  }

  /**
   * The origin withdrew it: drop the question it put to this person. A
   * withdrawal naming an invitation drops only that one (review 3B round 5):
   * a late one must not drop the invitation that replaced it.
   */
  deleteFederatedWaveInvitationFrom(originNode, originWaveId, userId, originInvitationId = null) {
    if (originInvitationId) {
      return this.db.prepare(`DELETE FROM federated_wave_invitations WHERE origin_node = ? AND origin_wave_id = ? AND invited_user_id = ?
                                AND (origin_invitation_id IS NULL OR origin_invitation_id = ?)`)
        .run(originNode, originWaveId, userId, originInvitationId).changes > 0;
    }
    return this.db.prepare('DELETE FROM federated_wave_invitations WHERE origin_node = ? AND origin_wave_id = ? AND invited_user_id = ?')
      .run(originNode, originWaveId, userId).changes > 0;
  }

  // ----- Attachments (v2.104.0, CORTEX-COMM-009) -----

  /**
   * Record that a stored file belongs to a wave.
   *
   * Idempotent, and it will not silently move a file from one wave to another:
   * re-binding an already-bound path to a different wave is refused, because
   * the only reason to do that is to make somebody else's attachment readable
   * from a conversation the caller controls.
   */
  bindAttachment({ path, waveId, uploadedBy }) {
    const existing = this.db.prepare('SELECT * FROM attachments WHERE path = ?').get(path);
    const now = new Date().toISOString();

    if (existing) {
      if (existing.wave_id && waveId && existing.wave_id !== waveId) return { ok: false, reason: 'already bound' };
      if (!existing.wave_id && waveId) {
        this.db.prepare('UPDATE attachments SET wave_id = ?, bound_at = ? WHERE id = ?')
          .run(waveId, now, existing.id);
      }
      return { ok: true, attachment: this.getAttachmentByPath(path) };
    }

    this.db.prepare(`
      INSERT INTO attachments (id, path, wave_id, uploaded_by, created_at, bound_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(uuidv4(), path, waveId || null, uploadedBy || null, now, waveId ? now : null);
    return { ok: true, attachment: this.getAttachmentByPath(path) };
  }

  getAttachmentByPath(path) {
    return this.db.prepare('SELECT * FROM attachments WHERE path = ?').get(path) || null;
  }

  /** True if this path belonged to a wave that has since been deleted (v2.113.3). */
  isAttachmentTombstoned(path) {
    return !!this.db.prepare('SELECT 1 FROM attachment_tombstones WHERE path = ?').get(path);
  }

  /** Tombstoned files not yet removed from storage. */
  getUnremovedAttachmentTombstones(limit = 200) {
    return this.db.prepare('SELECT path FROM attachment_tombstones WHERE removed_at IS NULL ORDER BY queued_at LIMIT ?')
      .all(limit).map(r => r.path);
  }

  markAttachmentTombstoneRemoved(path) {
    this.db.prepare(`UPDATE attachment_tombstones SET removed_at = datetime('now') WHERE path = ?`).run(path);
  }

  // ----- Communities: Phase 3 additions (v2.96.0) -----

  /** The Communities a person belongs to — what the rail renders. */
  listUserCommunities(userId) {
    return this.db.prepare(`
      SELECT c.*, m.state AS membership_state
      FROM community_memberships m
      JOIN communities c ON c.id = m.community_id
      WHERE m.user_id = ? AND m.state = 'active' AND c.status = 'active'
      ORDER BY c.name COLLATE NOCASE ASC
    `).all(userId);
  }

  /**
   * Search discoverable Communities.
   *
   * `public` only. Unlisted is excluded by definition — that is the whole
   * difference between the two — and excluding it here rather than at the
   * caller means a new caller cannot leak them by forgetting (threat model M-1).
   */
  searchCommunities(query, { limit = 25 } = {}) {
    const q = `%${String(query || '').trim()}%`;
    return this.db.prepare(`
      SELECT id, slug, name, description, visibility, created_at FROM communities
      WHERE visibility = 'public' AND status = 'active' AND (name LIKE ? OR slug LIKE ?)
      ORDER BY name COLLATE NOCASE ASC LIMIT ?
    `).all(q, q, limit);
  }

  updateCommunityRole(roleId, { name, priority, permissions }) {
    const role = this.db.prepare('SELECT * FROM community_roles WHERE id = ?').get(roleId);
    if (!role || role.managed) return null;
    this.db.prepare('UPDATE community_roles SET name = ?, priority = ?, permissions = ? WHERE id = ?')
      .run(name ?? role.name, priority ?? role.priority,
           permissions ? JSON.stringify(permissions.filter(isCapability)) : role.permissions, roleId);
    return this.db.prepare('SELECT * FROM community_roles WHERE id = ?').get(roleId);
  }

  updateChannel(id, fields = {}) {
    const allowed = ['name', 'description', 'type', 'visibility', 'sort_order', 'stage'];
    const sets = [], values = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!allowed.includes(key)) continue;
      sets.push(`${key} = ?`); values.push(value);
    }
    if (!sets.length) return this.getChannelById(id);
    sets.push('updated_at = ?'); values.push(new Date().toISOString(), id);
    this.db.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getChannelById(id);
  }

  /**
   * Soft-delete. The row stays so that its waves keep a coherent history and an
   * audit trail still resolves; `status` gates every read path.
   *
   * Waves are deliberately NOT deleted — a container disappearing must never
   * take conversations with it. They fall back to uncontained, which is the
   * normal state for the great majority of waves anyway.
   */
  deleteCommunity(id) {
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      this.db.prepare('UPDATE waves SET community_id = NULL, channel_id = NULL WHERE community_id = ?').run(id);
      this.db.prepare('DELETE FROM channels WHERE community_id = ?').run(id);
      this.db.prepare("UPDATE communities SET status = 'deleted', updated_at = ?, state_version = state_version + 1 WHERE id = ?")
        .run(now, id);
    });
    tx();
  }

  // ----- Invites -----

  /**
   * Mint an invite. Returns the plaintext token ONCE — only its hash is stored,
   * so a database read cannot yield a working invite (threat model I-1).
   */
  createCommunityInvite({ communityId, createdBy = null, roleId = null, maxUses = null, expiresAt = null }) {
    const token = crypto.randomBytes(24).toString('base64url');
    const id = uuidv4();
    this.db.prepare(`
      INSERT INTO community_invites (id, community_id, token_hash, created_by, role_id, max_uses, use_count, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(id, communityId, this.hashInviteToken(token), createdBy, roleId, maxUses, expiresAt, new Date().toISOString());
    return { id, token };
  }

  hashInviteToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  getCommunityInviteByToken(token) {
    return this.db.prepare('SELECT * FROM community_invites WHERE token_hash = ?')
      .get(this.hashInviteToken(token)) || null;
  }

  listCommunityInvites(communityId) {
    // Never returns token_hash. There is nothing a caller can do with it except
    // leak it, and an invite list is a screen an admin looks at.
    return this.db.prepare(`
      SELECT id, community_id, created_by, role_id, max_uses, use_count, expires_at, revoked_at, created_at
      FROM community_invites WHERE community_id = ? ORDER BY created_at DESC
    `).all(communityId);
  }

  revokeCommunityInvite(id) {
    this.db.prepare('UPDATE community_invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), id);
  }

  /**
   * Claim one use of an invite, atomically.
   *
   * Threat model I-2: read-then-write loses the race, and the prize for winning
   * it is a single-use invite redeemed by several people. The guard lives in the
   * UPDATE's WHERE clause so the database decides, and `changes === 1` is the
   * only evidence that this caller — not a concurrent one — got the use.
   */
  claimCommunityInviteUse(inviteId) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE community_invites SET use_count = use_count + 1
      WHERE id = ?
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
        AND (max_uses IS NULL OR use_count < max_uses)
    `).run(inviteId, now);
    return result.changes === 1;
  }

  /**
   * Leave a Community, refusing if it would leave nobody able to administer it.
   *
   * The check and the write are in ONE transaction on purpose: checking first
   * and writing afterwards is a race whose failure mode is a Community that
   * nobody can administer and only a node admin can rescue.
   */
  leaveCommunity(communityId, userId, { wouldOrphan }) {
    let refused = false;
    const tx = this.db.transaction(() => {
      if (wouldOrphan(this, communityId, userId)) { refused = true; return; }
      const membership = this.getCommunityMembership(communityId, userId);
      if (!membership) { refused = true; return; }
      this.db.prepare("UPDATE community_memberships SET state = 'left', updated_at = ?, version = version + 1 WHERE id = ?")
        .run(new Date().toISOString(), membership.id);
    });
    tx();
    return !refused;
  }



  /** Record that a cross-port identity was confirmed by its home node just now. */
  markCrossPortVerified(userId, at = null) {
    this.db.prepare('UPDATE users SET cross_port_verified_at = ? WHERE id = ?')
      .run(at || new Date().toISOString(), userId);
  }

  getCrossPortVerifiedAt(userId) {
    const row = this.db.prepare('SELECT cross_port_verified_at FROM users WHERE id = ?').get(userId);
    return row ? row.cross_port_verified_at : null;
  }

  // ----- Remote membership (v2.97.0, Phase 4) -----

  /**
   * Invite `handle@node` to a Community before they have any local row.
   *
   * Addressed to an ADDRESS. Nothing is granted here and no account is created:
   * the invitation simply waits, and is redeemed by the act of that person
   * cross-porting in for the first time.
   */
  /** How long a remote invitation stays open. See the expires_at migration. */
  static REMOTE_INVITATION_TTL_DAYS = 30;

  createRemoteInvitation({ communityId, handle, nodeName, roleId = null, invitedBy = null, expiresAt = undefined }) {
    const id = uuidv4();
    const now = new Date();
    const expiry = expiresAt === undefined
      ? new Date(now.getTime() + DatabaseSQLite.REMOTE_INVITATION_TTL_DAYS * 86400_000).toISOString()
      : expiresAt;
    this.db.prepare(`
      INSERT INTO community_remote_invitations
        (id, community_id, handle, node_name, role_id, invited_by, state, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(community_id, handle, node_name) DO UPDATE SET
        role_id = excluded.role_id, invited_by = excluded.invited_by,
        state = 'pending', bound_user_id = NULL, bound_at = NULL,
        expires_at = excluded.expires_at
    `).run(id, communityId, String(handle).toLowerCase(), String(nodeName).toLowerCase(),
           roleId, invitedBy, now.toISOString(), expiry);
    return this.db.prepare(
      'SELECT * FROM community_remote_invitations WHERE community_id = ? AND handle = ? AND node_name = ?'
    ).get(communityId, String(handle).toLowerCase(), String(nodeName).toLowerCase());
  }

  listRemoteInvitations(communityId) {
    return this.db.prepare(
      'SELECT * FROM community_remote_invitations WHERE community_id = ? ORDER BY created_at DESC'
    ).all(communityId);
  }

  revokeRemoteInvitation(id) {
    this.db.prepare("UPDATE community_remote_invitations SET state = 'revoked' WHERE id = ? AND state = 'pending'")
      .run(id);
  }

  /**
   * Bind every pending invitation for an address to the user who has just
   * arrived, and make them a member.
   *
   * Called once, at the end of a successful cross-port login. Idempotent: a
   * second login finds nothing pending, because binding moves the row out of
   * `pending` in the same transaction that creates the membership.
   *
   * `remoteHandle` is the handle AT HOME, which is not necessarily the local
   * one — cross-port auth suffixes on collision (`alice_pmp`). Matching on the
   * local handle would miss exactly the people whose names clashed.
   */
  bindRemoteInvitations({ userId, remoteHandle, nodeName }) {
    const handle = String(remoteHandle || '').toLowerCase();
    const node = String(nodeName || '').toLowerCase();
    if (!handle || !node) return [];

    const pending = this.db.prepare(`
      SELECT * FROM community_remote_invitations
      WHERE handle = ? AND node_name = ? AND state = 'pending'
    `).all(handle, node);
    if (!pending.length) return [];

    const bound = [];
    const now = new Date().toISOString();
    const tx = this.db.transaction(() => {
      for (const invite of pending) {
        const community = this.getCommunityById(invite.community_id);
        if (!community || community.status !== 'active') continue;
        // An invitation cannot overrule a ban imposed since it was sent.
        if (this.getCommunityBan(invite.community_id, userId)) continue;

        // An invitation has a lifetime (CORTEX-COMM-012). It binds an ADDRESS,
        // not a person — @someone@their.node — and a handle on a remote node
        // can be released and re-registered by somebody else. An invitation
        // that waits forever eventually points at whoever holds the name now.
        if (invite.expires_at && invite.expires_at <= now) {
          this.db.prepare("UPDATE community_remote_invitations SET state = 'revoked' WHERE id = ?").run(invite.id);
          continue;
        }

        const role = invite.role_id
          ? this.db.prepare('SELECT * FROM community_roles WHERE id = ?').get(invite.role_id)
          : this.getCommunityRole(invite.community_id, 'member');

        // Re-check what the role confers NOW, not what it conferred when the
        // invitation was written (CORTEX-COMM-012). Creation refuses to issue
        // an invitation for an administrative role; binding used to grant
        // whatever that role had since become. Give a harmless role
        // `member.roles` a week later and every outstanding invitation for it
        // turns into an administrative one. Bearer-invite redemption has always
        // repeated this check; the remote path never did.
        if (role && !canInviteConferRole(role).allowed) {
          try {
            this.logCommunityAudit(invite.community_id, {
              actorId: null,
              action: 'community.remote_invite_role_withheld',
              targetType: 'remote_invitation', targetId: invite.id,
              metadata: { role: role.name, note: 'The role became administrative after the invitation was issued. Membership granted without it.' },
            });
          } catch { /* audit table may predate this */ }
        }

        // The member cap applies here too (CORTEX-COMM-013). Remote binding
        // happens during a cross-port login, far from the routes that check
        // it, which is exactly why it was missed.
        const existingMembership = this.getCommunityMembership(invite.community_id, userId);
        // Already in (v2.185.7 [SECURITY]): the invitation is answered, and its
        // role isn't given. It was, by their next sign-in, without asking.
        if (existingMembership && existingMembership.state === 'active') {
          this.db.prepare(`
            UPDATE community_remote_invitations
            SET state = 'bound', bound_user_id = ?, bound_at = ? WHERE id = ?
          `).run(userId, now, invite.id);
          continue;
        }
        if (this.countCommunityMembers(invite.community_id) >= COMMUNITY_MEMBER_CAP) {
          console.warn(`[communities] remote invitation for ${invite.community_id} not bound: member cap reached`);
          continue;
        }

        const membershipId = this.addCommunityMember(invite.community_id, userId, {
          state: 'active', invitedBy: invite.invited_by, at: now,
        });

        // They still become a member — the invitation was genuine and refusing
        // it outright would strand someone who did nothing wrong. What they do
        // not get is authority nobody checked.
        // v2.185.8: someone who left holding a role the inviter doesn't rank
        // above comes back as they were. Signing in isn't asking for a role,
        // so not even the member role is added for them.
        const mayChoose = canChooseRoleFor(this, invite.invited_by, userId, invite.community_id).allowed;
        const grantable = !mayChoose ? null
          : role && canInviteConferRole(role).allowed ? role
            : this.getCommunityRole(invite.community_id, 'member');
        if (grantable) this.grantCommunityRole(membershipId, grantable.id, { grantedBy: invite.invited_by, at: now });

        this.db.prepare(`
          UPDATE community_remote_invitations
          SET state = 'bound', bound_user_id = ?, bound_at = ? WHERE id = ?
        `).run(userId, now, invite.id);
        bound.push(invite.community_id);
      }
    });
    tx();
    return bound;
  }

  // ----- Live broadcasts (v2.109.0) -----

  createBroadcast({ waveId, eventId = null, title, createdBy, viewerCap = 100, record = false }) {
    const id = uuidv4();
    this.db.prepare(`
      INSERT INTO broadcasts (id, wave_id, event_id, title, created_by, state, room_name, viewer_cap, started_at, record)
      VALUES (?, ?, ?, ?, ?, 'live', ?, ?, ?, ?)
    `).run(id, waveId, eventId, title, createdBy, `broadcast-${id}`, viewerCap, new Date().toISOString(), record ? 1 : 0);
    return this.getBroadcast(id);
  }

  /**
   * Claim the right to start a broadcast's recording. Atomic, so two studio
   * tabs (or a retry) cannot start two egresses for one broadcast.
   */
  claimBroadcastRecording(id, key) {
    const r = this.db.prepare(`
      UPDATE broadcasts SET record = 1, recording_status = 'recording', recording_key = ?, egress_id = NULL
      WHERE id = ? AND state = 'live' AND recording_status IN ('none','failed')
    `).run(key, id);
    return r.changes === 1;
  }

  setBroadcastRecording(id, fields) {
    const allowed = ['egress_id', 'recording_status', 'recording_key', 'recording_duration_ms', 'recording_size', 'recording_ping_id'];
    const keys = Object.keys(fields).filter(k => allowed.includes(k));
    if (!keys.length) return this.getBroadcast(id);
    this.db.prepare(`UPDATE broadcasts SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map(k => fields[k]), id);
    return this.getBroadcast(id);
  }

  getQueuedRecordingDeletions() {
    return this.db.prepare('SELECT recording_key FROM recording_deletions ORDER BY queued_at LIMIT 100').all().map(r => r.recording_key);
  }

  clearQueuedRecordingDeletion(key) {
    this.db.prepare('DELETE FROM recording_deletions WHERE recording_key = ?').run(key);
  }

  /** Recordings still in flight: running, or ended and waiting for the file. */
  getUnsettledBroadcastRecordings() {
    return this.db.prepare(`SELECT * FROM broadcasts WHERE recording_status IN ('recording','processing') AND egress_id IS NOT NULL`).all();
  }

  getBroadcast(id) {
    return this.db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(id) || null;
  }

  getLiveBroadcastForWave(waveId) {
    return this.db.prepare(`SELECT * FROM broadcasts WHERE wave_id = ? AND state = 'live' ORDER BY started_at DESC LIMIT 1`).get(waveId) || null;
  }

  getLiveBroadcastForEvent(eventId) {
    return this.db.prepare(`SELECT * FROM broadcasts WHERE event_id = ? AND state = 'live' ORDER BY started_at DESC LIMIT 1`).get(eventId) || null;
  }

  getBroadcastByPublicToken(token) {
    if (!token) return null;
    return this.db.prepare(`SELECT * FROM broadcasts WHERE public_token = ? AND state = 'live'`).get(token) || null;
  }

  setBroadcastPublicToken(id, token) {
    this.db.prepare('UPDATE broadcasts SET public_token = ? WHERE id = ?').run(token, id);
    return this.getBroadcast(id);
  }

  endBroadcast(id) {
    const r = this.db.prepare(`UPDATE broadcasts SET state = 'ended', ended_at = ?, public_token = NULL WHERE id = ? AND state = 'live'`)
      .run(new Date().toISOString(), id);
    return r.changes === 1;
  }

  // ----- Ownership transfer (v2.108.0, CORTEX-COMM-021) -----

  /** The live offer for a Community, expiring a stale one on the way. */
  getPendingOwnershipTransfer(communityId) {
    const row = this.db.prepare(
      `SELECT * FROM community_ownership_transfers WHERE community_id = ? AND state = 'pending' ORDER BY created_at DESC LIMIT 1`
    ).get(communityId);
    if (row && new Date(row.expires_at) <= new Date()) {
      this.db.prepare(`UPDATE community_ownership_transfers SET state = 'expired', resolved_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), row.id);
      return null;
    }
    return row || null;
  }

  getOwnershipTransfer(id) {
    return this.db.prepare('SELECT * FROM community_ownership_transfers WHERE id = ?').get(id) || null;
  }

  /** Pending offers addressed to this user, across Communities. */
  getOwnershipOffersFor(userId) {
    const now = new Date().toISOString();
    return this.db.prepare(`
      SELECT t.*, c.name AS community_name, u.handle AS from_handle, u.display_name AS from_display_name
      FROM community_ownership_transfers t
      JOIN communities c ON c.id = t.community_id
      JOIN users u ON u.id = t.from_user_id
      WHERE t.to_user_id = ? AND t.state = 'pending' AND t.expires_at > ? AND c.status = 'active'
      ORDER BY t.created_at DESC
    `).all(userId, now);
  }

  createOwnershipTransfer({ communityId, fromUserId, toUserId, ttlMs = 7 * 24 * 60 * 60 * 1000 }) {
    const id = uuidv4();
    const now = new Date();
    this.db.prepare(`
      INSERT INTO community_ownership_transfers (id, community_id, from_user_id, to_user_id, state, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `).run(id, communityId, fromUserId, toUserId, now.toISOString(), new Date(now.getTime() + ttlMs).toISOString());
    return this.getOwnershipTransfer(id);
  }

  /** Close an offer without a handover. Only a pending one moves. */
  resolveOwnershipTransfer(id, state) {
    const result = this.db.prepare(
      `UPDATE community_ownership_transfers SET state = ?, resolved_at = ? WHERE id = ? AND state = 'pending'`
    ).run(state, new Date().toISOString(), id);
    return result.changes === 1;
  }

  /**
   * The handover itself: the recipient becomes an owner, the giver steps down
   * to admin, and the offer closes — all or nothing. The caller has re-checked
   * eligibility; this re-checks only what a concurrent request could change,
   * inside the same transaction as the writes.
   */
  completeOwnershipTransfer(id) {
    const tx = this.db.transaction(() => {
      const t = this.getOwnershipTransfer(id);
      if (!t || t.state !== 'pending' || new Date(t.expires_at) <= new Date()) return { ok: false, reason: 'not_pending' };
      const ownerRole = this.getCommunityRole(t.community_id, 'owner');
      const adminRole = this.getCommunityRole(t.community_id, 'admin');
      const from = this.getCommunityMembership(t.community_id, t.from_user_id);
      const to = this.getCommunityMembership(t.community_id, t.to_user_id);
      if (!ownerRole || !from || from.state !== 'active' || !to || to.state !== 'active') return { ok: false, reason: 'ineligible' };
      const fromIsOwner = this.db.prepare(
        'SELECT 1 FROM community_membership_roles WHERE membership_id = ? AND role_id = ?'
      ).get(from.id, ownerRole.id);
      if (!fromIsOwner) return { ok: false, reason: 'no_longer_owner' };

      this.grantCommunityRole(to.id, ownerRole.id, { grantedBy: t.from_user_id });
      if (adminRole) this.grantCommunityRole(from.id, adminRole.id, { grantedBy: t.from_user_id });
      this.revokeCommunityRole(from.id, ownerRole.id);
      this.db.prepare(`UPDATE community_ownership_transfers SET state = 'accepted', resolved_at = ? WHERE id = ?`)
        .run(new Date().toISOString(), id);
      return { ok: true, transfer: this.getOwnershipTransfer(id) };
    });
    return tx();
  }

  // ----- Audit -----

  logCommunityAudit(communityId, { actorId = null, action, targetType = null, targetId = null, metadata = null }) {
    this.db.prepare(`
      INSERT INTO community_audit_log (id, community_id, actor_id, action, target_type, target_id, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uuidv4(), communityId, actorId, action, targetType, targetId,
           metadata ? JSON.stringify(metadata) : null, new Date().toISOString());
  }

  listCommunityAudit(communityId, { limit = 100 } = {}) {
    return this.db.prepare(
      'SELECT * FROM community_audit_log WHERE community_id = ? ORDER BY created_at DESC LIMIT ?'
    ).all(communityId, limit);
  }

  saveAll() {}

  // Close database connection
  close() {
    if (this.db) {
      this.db.close();
    }
  }
}

// Export for use in server.js
export default DatabaseSQLite;
