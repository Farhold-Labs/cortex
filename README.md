# CORTEX - Secure Wave Communications

**Version 2.154.0** | A privacy-first, federated communication platform inspired by Google Wave.

> *"Can't stop the signal."*

## Terminology

| Term | Description |
|------|-------------|
| **Wave** | A conversation container |
| **Ping** | An individual message |
| **Thread** | An isolated reply chain within a wave |
| **Crew** | A user group |

## Quick Start

### 1. Start the Server

```bash
cd server
npm install
npm rebuild better-sqlite3 --ignore-scripts=false  # install scripts are off (.npmrc); this one is needed
cp .env.example .env  # Edit: set JWT_SECRET, and NODE_ENV=development to try it on your own computer
npm start
```

The server doesn't start with the example `JWT_SECRET`. With `NODE_ENV=production` it answers only its own address and the ones in `ALLOWED_ORIGINS`, so the development client on port 3000 needs `development`.

Server runs at `http://localhost:3001`

### 2. Start the Client

```bash
cd client
npm install
npm run dev
```

Client runs at `http://localhost:3000`

### 3. Login

Demo accounts (password: `Demo123!`, requires `SEED_DEMO_DATA=true` and `NODE_ENV=development` in `server/.env`):
- `mal` - Malcolm Reynolds (Admin)
- `zoe`, `wash`, `kaylee`, `jayne`

---

## Features

### Core
- **Waves** — Conversation containers with threaded pings
- **Focus View** — View any ping with replies as its own wave-like context
- **Threading** — Isolate reply chains within a wave for focused conversations
- **Untabbed navigation** — Wave list clicks open a preview; pin to promote to a persistent tab (max 10)
- **Asked before being added** — Adding someone to a wave sends them an invitation: they see who invited them, the title and who is in it, and choose Accept, Decline, or Decline and block. Blocks are honoured both ways, invitations expire after 30 days, and contacts' invitations can be accepted automatically (a setting, off by default)
- **Groups that make themselves** — Start a wave with two or more people and it forms a group, named after them until someone renames it; reuse it with "New wave with these people". A group shared by several waves asks whether someone joins or leaves this wave only or the whole group
- **Crews & Contacts** — Organize connections with request/invitation workflows
- **One home list** — Communities first, then pinned waves, folders and waves, under one header. A Community or folder opens in its own panel; on desktop the list folds to a rail of icons (◀ or Ctrl+B), on a phone it drills down
- **Your own order** — Reorder Communities, folders and waves by hand; the order is kept rather than shuffled by activity, and stored encrypted
- **Folders** — Sort your own list into folders with per-folder unread badges; a folder is yours alone and changes nothing for anyone else (called categories before v2.135.0)
- **Expiring pings** — Send a ping that erases itself after a set time, or give a wave a timer that caps every ping in it
- **Search** — Full-text search across all pings (SQLite FTS5)
- **Inline emoji autocomplete** — Type `:shortcode:` to pick from 826 emoji; closing colon auto-inserts
- **PWA** — Installable app with offline support and push notifications
- **Notification Sync** — Client-side polling catches missed notifications when push is unreliable
- **Notification Preferences** — Per-type controls (mentions, replies, wave activity) with always/app-closed/never levels
- **Collapsible Messages** — Collapse long messages to compact previews
- **Support Tickets** — Unauthenticated ticket submission from the login screen; admin management panel
- **Email Notifications** — Optional email alerts when you're offline, sent through Resend (HTTPS, works on cloud hosts that block SMTP) or SMTP
- **Reactions & emoticons** — Quick reactions on any ping; typed emoticons like `:)` and `<3` become emoji
- **Wave and crew staff roles** — Owner, admin and moderator per wave or crew; crew roles carry into crew waves
- **Announcement waves** — Per wave: who can post (everyone, or only the owner and staff), and whether replies and reactions are allowed
- **Instance terminology** — The words "wave", "ping", "crew" and "thread" can be renamed for the whole server
- **Fast start on slow networks** — The app opens from cache in a couple of seconds on a congested mobile connection, and heavy parts (calls, broadcasts, admin) load only when used
- **Survives deploys** — A page or app left open across an update keeps working: earlier builds' files are kept for 30 days, and a page that still cannot load one reloads once onto the current build
- **Public Portal** — Admins can publish selected non-E2EE waves to a public, login-free reader at `/portal` (newest pings first), with per-wave `<iframe>` embed snippets

### Calendar & Events
- **Wave calendar** — Attach events to any wave with date, time, location, and description
- **Recurring events** — Weekly, bi-weekly, monthly, and yearly recurrence patterns
- **Events in the wave** — A wave event posts a card into the conversation: date, time, place, attendee tally and inline RSVP. The card holds only the event id and renders live, so edits and cancellations are reflected rather than frozen. An upcoming-events banner sits above the conversation, and events can be created without leaving the wave
- **RSVP** — Going, maybe, or can't; organizer sees attendee responses, members and public guests in one list with CSV export
- **Public event pages** — Admins can publish a wave's calendar to a login-free page: `/events` lists everything published on the server, `/events/<slug>` one wave, `/events/<slug>/<event>` a shareable page per event. Server-wide events can be published too, behind a separate opt-in switch that defaults off
- **Guest RSVP** — Members of the public can RSVP with a name, email and party size, no account required. Rate limited per IP *and* per email address; confirmation and reminder emails carry a cancellation link
- **Calendar downloads** — `.ics` per event (respecting the occurrence of a repeating event) and a subscribe link for a whole published calendar
- **Attendance** — Invite people to an event, chase the ones who haven't answered, set a capacity, and RSVP per occurrence of a repeating event
- **Change notifications** — Editing or cancelling an event tells the people it affects
- **Follow by email** — Anyone can follow a public events page or portal wave by email, with no account: double opt-in, a choice of how often to hear, and one link that unsubscribes from everything
- **Readable by machines too** — Public pages carry their own titles and previews when shared, work without JavaScript, and offer a server-wide `.ics` feed at `/api/public/events/calendar.ics`
- **Reminders** — In-app, push, and email. In-app reminders escalate as the event approaches: a corner card a day out, a centre-screen countdown fifteen minutes out. Email goes to members when they're away, and to public guests who RSVP'd

### Communities
- **Communities with channels** — Anyone can create a Community; channels inside it hold waves. Join with an invite code, browse public Communities, or be added directly
- **Roles and permissions** — Community roles with per-channel overrides (deny wins), bans, an audit log and ownership transfer (offer, then accept)
- **Across servers** — Members from allied ports join with their home identity; their standing is re-checked with their home server, so suspending or unpairing reaches them
- **Public means the Community** — A public wave in a Community channel is visible to whoever can see that channel, not to the whole server
- **Joining is the consent** — Inside a Community, members who can see a channel are added to its waves directly; anyone else cannot be added
- **Who can see this** — A wave in a channel is open to the channel, or narrowed by owners and admins to chosen people and Community roles (Discord-style; owners and admins always see narrowed waves). Roles are live
- **Waves to review** — Waves that had people who can't see their channel wait for the owner: move it out, or make it a role (optionally inviting the people outside to join). Node admins see the numbers per Community
- **Voice channels** — Drop-in voice and video rooms (opt-in per server), with a camera limit, stage channels with raised hands, moving people between rooms, and media end-to-end encrypted against LiveKit
- **Managing a Community** — Appoint admins and moderators, remove, ban, leave or close from the Community menu; logos for Communities; channel order and wave order within a channel set by staff
- **Opt-in per server** — An instance feature, off unless the admin turns it on; abuse limits and admin suspend/close controls built in

### End-to-End Encryption
- **ECDH P-384 + AES-256-GCM** — Per-wave symmetric keys distributed via key exchange. Encryption is chosen per wave (or forced for every wave with `FORCE_WAVE_ENCRYPTION`); it covers message text, not attached files
- **Zero-knowledge server** — Server never sees plaintext message content
- **Key rotation** — A wave gets a new key when anyone holding the current one leaves or is removed; newcomers are handed every older version, so they read the history
- **Fingerprints you can verify** — Each person has a lasting identity key; compare its fingerprint in Settings, on people lists and profile cards, and mark it verified. Renewed keys keep the fingerprint, and a new identity is flagged
- **Signed pings** — Every encrypted ping is signed by its author: ✓ beside people you verified, and forged or replayed pings held back with ⚠
- **Across servers** — An encrypted wave can include people on other Cortex servers. Their servers store only ciphertext; keys travel through the wave's own server, bound to the wave, version and holder, and any member on an allied server can hand a newcomer the key
- **Migration UI** — Bulk re-encryption of existing messages when enabling E2EE on a wave
- **Web Crypto API** — Native browser cryptography, no external libraries

### Privacy Hardening
- **Email protection** — Hashed (SHA-256) + encrypted (AES-256-GCM), never stored in plaintext
- **IP anonymization** — Truncated to /24 subnet before storage
- **User-Agent truncation** — Only browser and OS retained
- **Timestamp rounding** — Activity rounded to 15-min windows, sessions to 5-min
- **Metadata at rest**: How you arrange your waves (hidden, folders) is encrypted. Who is in which wave or crew is readable to whoever has the database, unless the operator encrypts the whole of it (SQLCipher, supported); see `docs/PRIVACY.md`
- **Client-encrypted contacts** — Only the user can decrypt their own contact list
- **Ghost Protocol**: Hidden waves that take a PIN to list, open, write in or search. They are hidden from someone at your device, not from the server
- **Data retention** — Activity logs and sessions auto-deleted after 30 days (configurable)
- **No third-party tracking** — No analytics, no ads, no third-party cookies

See [docs/PRIVACY.md](docs/PRIVACY.md) for the full privacy policy.

### Federation
- **Server-to-server** — Multiple Cortex instances exchange pings across the Verse
- **Federated users** — Add `@user@other-server.com` as wave participants
- **HTTP Signatures** — RSA-SHA256 signed requests for server authentication; a server's key is replaced by handshake, so allies never lose track of it
- **Cover traffic** — Decoy messages, message padding, and queue jitter resist traffic analysis
- **Trust model** — Manual allowlist of trusted federation partners (Allied Ports)
- **Cross-Port Authentication** — Sign in to any mutually-trusted Cortex instance using your home-server identity; browser-based approval with single-use, short-lived auth codes and 24-hour guest sessions

### Media
- **Voice/Video messages** — Record and send audio (5 min) and video messages
- **Voice/Video calls** — Real-time calls via LiveKit with screen sharing
- **Direct calls** — Ring a contact like a phone call, outside any wave: answer or decline, missed calls and call history. The Android app rings over the lock screen and keeps the call going in the background
- **Live broadcasts** — Stream your camera and microphone to a wave, optionally to a public link for people without an account. Viewers are hidden and silent. The studio has camera zoom (pinch or slider), a rotate button, a sideways layout, and the orientation is chosen before going live. Opt-in per server
- **Broadcast recording** — Record a broadcast to an S3-compatible bucket (Backblaze B2 in production); wave members watch it afterwards, and it is posted to the wave when ready
- **Attachments** — Any file up to 25 MB, with an uploading screen that shows progress, warns before a refresh would cancel it, and lets you keep browsing. Attached audio and video play right in the conversation
- **Private attachments** — A file posted to a wave can only be opened by people in that wave, and is deleted with the wave
- **Rich embeds** — videos play in the wave from YouTube, TikTok, Instagram, Facebook, Vimeo, Twitch, Dailymotion, Streamable and Rumble; also Spotify, Twitter and SoundCloud
- **Images & GIFs** — Upload, paste, or search via GIPHY/Klipy (Tenor was shut down by Google in 2026)
- **Media server integration** — Jellyfin, Emby, and Plex with OAuth and HLS transcoding
- **Scoped media sharing** — Shared media requires an explicit, wave-scoped grant, and playback is proxied through Cortex so upstream credentials never reach a viewer ([docs/MEDIA-SECURITY.md](docs/MEDIA-SECURITY.md))
- **S3-compatible storage** — Optional private bucket (Backblaze B2, S3, MinIO) for uploads, served through Cortex behind the same wave check as files on disk

### Crawl Bar
Configured in Settings (ADMINISTRATION → CRAWL BAR CONFIG) rather than `.env` since v2.80.0 — feeds, keys, symbols and intervals live in the database, with a TEST button for every key and feed.

- **Stock ticker** — Real-time quotes from Finnhub API
- **Weather data** — Current conditions from OpenWeatherMap, in °F, °C or both
- **Breaking news** — Headlines from NewsAPI.org, GNews.io and any number of custom RSS feeds
- **Admin alerts** — Scheduled system alerts with priority levels
- **Holiday effects** — Automatic seasonal celebrations with themed alerts and visual effects

### Customization
- **Custom themes** — Visual theme editor, gallery, create/share/install themes
- **Firefly personality** — Easter eggs and themed UI throughout
- **Outgoing webhooks** — Forward wave messages to Discord, Slack, Teams
- **Incoming webhooks** — Discord-compatible webhook URLs; point GitHub, Grafana, Uptime Kuma, etc. at Cortex with no code changes

### Security
- **Long-lived sessions without long-lived tokens** — a 60-minute rotating access token over a 90-day sliding refresh session, with reuse detection that revokes an entire token family on replay, step-up re-auth for sensitive actions, new-device email alerts, and password change ending every other session. Policy is per-instance.
- End-to-end encryption (ECDH P-384 + AES-256-GCM)
- Multi-factor authentication (TOTP and email-based 2FA)
- Account invitations — single-use, or one link shared by up to 100 people (user accounts only)
- Role-based access control (Admin / Moderator / User)
- Password recovery via email
- Rate limiting on all endpoints with persistent account lockout
- HTML sanitization, Helmet.js security headers, HSTS
- Fails closed — if requested database encryption is unavailable the server refuses to start rather than run unprotected
- HTTP Signature verification for federation
- GDPR compliance — data export ("Ship's Manifest") and account deletion ("Abandon Ship")

### Bot API
- Post pings to waves using `Authorization: Bearer bot_<key>` authentication
- Wave-scoped posting tokens as a lightweight alternative to full bot accounts
- New keys use `bot_` prefix; legacy `fh_bot_` and `cx_bot_` keys remain valid

---

## Native Apps

Both native clients are thin wrappers that load `https://cortex.farhold.com` (or a configured server URL) directly — there are no bundled web assets. UI updates are live on next launch without reinstalling.

### Electron (Desktop — Linux, Windows, macOS)

- Loads the configured server URL in a BrowserWindow (`https://cortex.farhold.com` by default)
- External links and embedded media open in the OS default browser via `shell.openExternal()`
- Custom server URL saved to `~/.config/Cortex/server-url.txt`
- macOS: `hiddenInset` title bar with inset traffic lights
- Deep links via `cortex://` protocol

See [docs/BUILD-NATIVE.md](docs/BUILD-NATIVE.md) for build instructions.

### Android (Capacitor)

- `capacitor.config.ts` sets `server.url: 'https://cortex.farhold.com'` — the WebView loads from the live server
- Push notifications via FCM with `priority: high` to bypass Android Doze mode
- Links open in the system browser; media plays natively; attachment downloads go through the system download manager
- A service worker caches the app shell, so it starts quickly on a poor connection (v2.106.0)
- A native orientation plugin turns the screen for live broadcasts even with auto-rotate off (v2.113.0 app and later)
- Signed APKs (and Windows/Linux desktop builds) are attached to the GitHub release when the app itself changes

See [docs/BUILD-NATIVE.md](docs/BUILD-NATIVE.md) for build instructions.

---

## Project Structure

```
cortex/
├── server/
│   ├── server.js              # Express + WebSocket server
│   ├── database-sqlite.js     # SQLite database layer and migrations
│   ├── lib/                   # Extracted modules: communities, media access/proxy,
│   │                          #   broadcast recording, field crypto, wave roles, …
│   ├── email-service.js       # Email provider abstraction
│   ├── storage.js             # File/S3 storage abstraction
│   ├── schema.sql             # Database schema (GENERATED — tools/generate-schema.mjs)
│   ├── holidays.js            # Holiday detection for alerts
│   └── data/                  # Data storage
├── client/
│   ├── CortexApp.jsx          # Root React component
│   ├── electron/
│   │   ├── main.js            # Electron main process
│   │   └── preload.cjs        # Electron preload (IPC bridge)
│   ├── capacitor.config.ts    # Capacitor config (iOS/Android)
│   ├── serve.mjs              # Production static server (page metadata, no-JS fallback)
│   └── src/
│       ├── views/             # Page-level components
│       ├── components/        # Feature components (admin, calls, media, etc.)
│       ├── hooks/             # Custom React hooks (API, WebSocket, etc.)
│       ├── services/          # Voice call service
│       ├── config/            # Constants, emoji data, holidays, theme config
│       └── utils/             # Shared utilities
├── landing/
│   ├── index.html             # Landing page (static)
│   └── nginx.conf             # Nginx config for landing + app
├── tests/                     # node --test suites (npm test from the repo root)
├── tools/                     # schema generator, release DB backup, secret scan
└── docs/                      # API docs, privacy policy, build instructions
```

---

## Configuration

Create `server/.env` (see `.env.example` for full list):

```bash
# Required
PORT=3001
JWT_SECRET=your-secret-key  # Replace it (32 characters or more). Generate: node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"

# Database
USE_SQLITE=true                    # SQLite (recommended)
SEED_DEMO_DATA=true                # Create demo accounts (only with NODE_ENV=development)

# Security
ALLOWED_ORIGINS=https://your-domain.com

# Privacy encryption keys (generate each: openssl rand -hex 32)
EMAIL_ENCRYPTION_KEY=<32-byte-hex>
WAVE_PARTICIPATION_KEY=<32-byte-hex>
PUSH_SUBSCRIPTION_KEY=<32-byte-hex>
CREW_MEMBERSHIP_KEY=<32-byte-hex>

# GIF Search
GIF_PROVIDER=giphy                 # giphy, klipy, both, or tenor (legacy — Tenor is shut down)
GIPHY_API_KEY=your-key
KLIPY_API_KEY=your-key

# Voice/video calls (optional — all three required together)
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your-key
LIVEKIT_API_SECRET=your-secret

# Push Notifications (optional)
VAPID_PUBLIC_KEY=your-public-key
VAPID_PRIVATE_KEY=your-private-key
VAPID_EMAIL=mailto:admin@example.com

# Federation (optional)
FEDERATION_ENABLED=false
FEDERATION_NODE_NAME=cortex.example.com

# Email Service (optional — required for password reset and email MFA)
# Most cloud hosts block SMTP port 587 outright. Resend talks HTTPS on 443
# and works anywhere, so prefer it on a hosted VPS.
EMAIL_PROVIDER=resend              # resend, smtp, sendgrid, or mailgun
RESEND_API_KEY=re_xxx
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your-email@gmail.com
SMTP_PASS=your-app-password
EMAIL_FROM=noreply@yourdomain.com

# Live broadcast recording (optional — needs LiveKit above and all five)
RECORDING_S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com
RECORDING_S3_REGION=us-east-005
RECORDING_S3_BUCKET=cortex-recordings   # keep it private
RECORDING_S3_ACCESS_KEY=your-key-id
RECORDING_S3_SECRET_KEY=your-app-key

# Crawl Bar APIs (optional, read once at first start to seed the admin
# settings; after that, manage them under Settings → ADMINISTRATION → CRAWL BAR CONFIG)
FINNHUB_API_KEY=your-key           # Stock quotes
OPENWEATHERMAP_API_KEY=your-key    # Weather data
NEWSAPI_KEY=your-key               # News headlines
GNEWS_API_KEY=your-key             # News headlines (backup)

# Support tickets (optional)
SUPPORT_WAVE_ID=thread-xxxxxxxx    # Wave to post ticket notifications to
SUPPORT_POSTING_TOKEN=bot_...      # Preferred: wave-scoped posting token
SUPPORT_BOT_KEY=bot_...            # Fallback: bot API key
```

---

## API Overview

### Authentication
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/auth/register` | Create account |
| POST | `/api/auth/login` | Login (returns JWT) |
| POST | `/api/auth/logout` | Logout current session |
| POST | `/api/auth/renew` | Silent token renewal (no password) |
| POST | `/api/auth/reauth` | Grace-period re-authentication (requires password) |
| GET | `/api/auth/me` | Current user info |

### Waves & Pings
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/waves` | List waves |
| POST | `/api/waves` | Create wave |
| GET | `/api/waves/:id` | Get wave with pings (and pending `invited`) |
| POST | `/api/waves/:id/participants` | Add someone: 200 added, 202 invited |
| POST | `/api/waves/:id/pings` | Send ping |
| PUT | `/api/pings/:id` | Edit ping (supports E2EE fields) |
| DELETE | `/api/pings/:id` | Delete ping |

### Calendar
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/events` | Events in a date range (`?from=&to=&scope=`) |
| GET | `/api/events/wave/:waveId` | Wave events (`?upcoming=1` expands recurrences, drops past) |
| POST | `/api/events` | Create event (`scope`: `personal` \| `wave` \| `server`) |
| PUT | `/api/events/:id` | Update event (including moving it between scopes) |
| DELETE | `/api/events/:id` | Delete event |
| GET/POST/DELETE | `/api/events/:id/rsvp` | Read, set, or withdraw your RSVP |
| GET | `/api/events/:id/ics` | Calendar file for one event |
| GET | `/api/admin/events/:id/attendees` | Attendee list + `?format=csv` (moderator+) |

### Public Event Pages (no authentication)
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/public/events` | Everything published on this server |
| GET | `/api/public/events/:slug` | One wave's published events |
| GET | `/api/public/events/:slug/:eventId` | One event (`?date=` selects an occurrence) |
| GET | `/api/public/events/:slug/calendar.ics` | Subscribe to a published calendar |
| POST | `/api/public/events/:slug/:eventId/rsvp` | Guest RSVP (rate limited per IP and per email) |
| DELETE | `/api/public/events/rsvp/:token` | Cancel a guest RSVP via its emailed link |

### Wave Invitations
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/wave-invitations` | Your pending invitations |
| POST | `/api/wave-invitations/:id/accept` | Accept (joins the wave) |
| POST | `/api/wave-invitations/:id/decline` | Decline (`{ block: true }` also blocks the inviter) |
| DELETE | `/api/wave-invitations/:id` | Withdraw (inviter, owner or wave admin) |

### Crews & Contacts
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/contacts/request` | Send contact request |
| POST | `/api/contacts/requests/:id/accept` | Accept request |
| POST | `/api/crews/:id/invite` | Invite to crew |
| POST | `/api/crews/invitations/:id/accept` | Accept invitation |

### Notifications
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/notifications` | List notifications |
| GET | `/api/notifications/count` | Get unread count by type |
| GET | `/api/notifications/pending` | Poll for undelivered notifications |
| PUT | `/api/notifications/preferences` | Update notification preferences |
| POST | `/api/notifications/read-all` | Mark all read |
| DELETE | `/api/notifications` | Dismiss all notifications |

### Bot API
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/bot/ping` | Post a ping as a bot (`Authorization: Bearer bot_<key>`) |
| GET | `/api/bot/waves` | List bot-accessible waves |
| GET | `/api/bot/waves/:id` | Get wave details |

### Support Tickets
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/support/ticket` | Submit ticket (public, rate-limited 5/hr) |
| GET | `/api/admin/support/tickets` | List tickets — admin only |
| PATCH | `/api/admin/support/tickets/:id/resolve` | Resolve ticket — admin only |
| PATCH | `/api/admin/support/tickets/:id/reopen` | Reopen ticket — admin only |

See [docs/API.md](docs/API.md) for complete API documentation.

---

## Deployment

### Production with PM2

```bash
# Install PM2
npm install -g pm2

# Build client
cd client && npm run build

# Start server and client
cd server && pm2 start server.js --name cortex-api
cd ../client && pm2 start serve.mjs --name cortex-web   # not `pm2 serve` — see DEPLOYMENT.md

# Auto-start on boot
pm2 startup && pm2 save
```

### Nginx

A reference nginx config is provided at `landing/nginx.conf`. It sets up:

- **farhold.com** — serves the landing page from `landing/index.html`
- **cortex.farhold.com** — proxies to client (port 3000) and server API/WebSocket/uploads (port 3001)
- **HTTP → HTTPS** redirect for all domains

```bash
# Symlink into nginx sites
sudo ln -s /path/to/cortex/landing/nginx.conf /etc/nginx/sites-enabled/cortex

# Get SSL certs
sudo certbot --nginx -d farhold.com -d www.farhold.com -d cortex.farhold.com

# Test and reload
sudo nginx -t && sudo nginx -s reload
```

To adapt for your own domain, replace `farhold.com` / `cortex.farhold.com` with your domains and update the SSL cert paths.

**Nginx Proxy Manager Note:** Disable "Cache Assets" to prevent profile images from breaking.

---

## Who Can See a Wave

A new wave is either for **people** (picked one by one, or a whole crew) or for **everyone on this server**. Inside a Community it is for the channel, unless the Community's owners or admins narrow it. Each wave's header says which:

| Label | Who can see it |
|-------|----------------|
| People | Only the people in it, each of whom accepted an invitation |
| Crew | Everyone in one crew |
| Verse-Wide | Its people, here and on allied servers. Not a choice: a wave becomes federated when someone from another server is in it |
| Everyone | Everyone on this server |
| Channel | Everyone who can see its Community channel |
| Narrowed | Only the people and roles named, and the Community's owners and admins |
| Review | Keeps its old access until the Community's owner or an admin decides |

---

## Documentation

- [CHANGELOG.md](CHANGELOG.md) — Complete version history
- [docs/API.md](docs/API.md) — API endpoint documentation
- [docs/BUILD-NATIVE.md](docs/BUILD-NATIVE.md) — Desktop and mobile build instructions
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Hardened VPS deployment guide (LUKS, SQLCipher, backups)
- [docs/MEDIA-SECURITY.md](docs/MEDIA-SECURITY.md) — Jellyfin/Plex grant model and playback proxy
- [docs/SECRET-AUDIT.md](docs/SECRET-AUDIT.md) — Git-history credential audit, method and findings
- [docs/PLAN-federated-push.md](docs/PLAN-federated-push.md) — Why native push is hard in a federated app, and the options
- [docs/communities/](docs/communities/) — Federated Communities: architecture, threat model, implementation plan (built in v2.94.0–v2.99.2), voice channels and the two-panel layout
- [docs/wave-access/](docs/wave-access/) — Wave audiences, invitations and self-forming groups (phases 1–3 shipped in v2.130.0–v2.132.0)
- [docs/HIGH-AVAILABILITY.md](docs/HIGH-AVAILABILITY.md) — Proposed warm-standby failover
- [docs/SECURITY-AUDIT-STATE.md](docs/SECURITY-AUDIT-STATE.md) — The latest security audit's findings and how each was resolved
- [docs/PRIVACY.md](docs/PRIVACY.md) — Privacy policy
- [CLAUDE.md](CLAUDE.md) — Developer workflow, branching, and architecture notes
- [OUTSTANDING-FEATURES.md](OUTSTANDING-FEATURES.md) — Future roadmap

---

## License

MIT License — See LICENSE file for details.
