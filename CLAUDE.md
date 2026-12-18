# CLAUDE.md

This file provides guidance to Claude Code when working with the Cortex codebase.

Current version: **2.179.0**. Last brought current 2026-11-24.

## Project Overview

Cortex is a privacy-first federated communication platform inspired by Google Wave with a Firefly aesthetic. Client-server architecture, real-time WebSocket communication, end-to-end encryption, and node-to-node federation.

### Terminology

| Term | Description | Old name |
|------|-------------|----------|
| **Wave** | Conversation container | (unchanged) |
| **Ping** | Individual message | Droplet |
| **Thread** | Isolated reply chain within a wave | Burst/Ripple |
| **Crew** | User group | Group |

Since **v2.82.0** these nouns are an **instance setting**, not a constant. `client/src/config/terminology.js` defines the `firefly` (default) and `standard` presets; only `{ one, many }` is configured per term and every other form — plural, capitalised, title case — is derived, so an admin cannot get the variants out of sync. UI strings go through the `T` proxy / `useTerms()` hook rather than hardcoding "wave" or "ping".

A per-user setting was considered and rejected: support, docs and email all have to agree, so the vocabulary is per-node.

**Tech stack:**
- **Server:** Node.js + Express + WebSocket (`ws`)
- **Client:** React + Vite
- **Storage:** SQLite (production) or JSON files (legacy/dev)
- **Encryption:** Web Crypto API (ECDH P-384 + AES-256-GCM)
- **Native:** Capacitor (Android/iOS) + Electron (desktop) — both load the deployed URL at runtime, so client fixes need a **server deploy** to reach them

---

## Developer Workflow

### Git branching strategy

Three permanent branches with GitHub branch protection enforced:

| Branch | Purpose | PR required | Approvals |
|--------|---------|-------------|-----------|
| `develop` | Active development — all new code merges here | Yes | 0 (self-merge OK) |
| `qa` | Testing/QA — merge from develop | Yes | 1 |
| `master` | Production — merge from qa after QA approval | Yes | 1 (stale reviews dismissed) |

The four CI checks (below) are required on all three, for admins too: a repository ruleset with no bypass (2026-12-18). The pull-request and approval rules are not enforced on admins, because with one account the owner can't approve their own PRs; `--admin` merges skip only those.

**Workflow:**
1. Branch off `develop` (e.g. `feat/file-attachments`, `fix/…`)
2. Apply the version bump at the **start** of feature work, not the end
3. Commit and push the feature branch
4. PR feature → `develop` (always `--base develop`; self-merge OK)
5. PR `develop` → `qa` when ready to test
6. PR `qa` → `master` after QA approval
7. Back-merge `master` → `qa` → `develop` after every release

**Never:** push directly to `develop`/`qa`/`master`, or cherry-pick between them.

### Version numbering

Format `vMAJOR.MINOR.PATCH`. Major = breaking/architecture, minor = features, patch = fixes.

The version lives in **five** places and they must agree:

```
server/package.json                              "version"
client/package.json                              "version"
client/src/config/constants.js                   VERSION
client/android/app/build.gradle                  versionCode 2179000 / versionName "2.179.0"
client/ios/App/App.xcodeproj/project.pbxproj     CURRENT_PROJECT_VERSION 2179000 / MARKETING_VERSION 2.179.0
```

Native build numbers are the version with no dots and a trailing two-digit patch: `2.86.0` → `28600`, `2.113.3` → `2113003`. These were forgotten for every release between v2.31.0 and v2.81.4, which meant no native build could present itself as an upgrade. Don't skip them. Remember `npm install --package-lock-only` in `server/` and `client/` so the lockfiles carry the new version too.

### Testing requirements

Before committing:

```bash
npm test                 # from the repo root: node --test tests/*.test.cjs
cd client && npm run build
pm2 restart cortex-api cortex-web && pm2 logs cortex-api --lines 20
```

Restart **`cortex-web` as well** after every client build. `serve.mjs` holds `index.html` in memory, so a new build isn't served until it restarts. Until then the app hangs at "ESTABLISHING SIGNAL", asking for bundles that no longer exist.

`tests/` holds about 35 suites; most start a disposable server against a throwaway database. Notable ones:

- `review.test.cjs`: sanitization, schema lifecycle, session/auth.
- `media-security.test.cjs`: simulated Jellyfin/Plex upstreams.
- `attachment-access.test.cjs`: the `/uploads` gate, and deleted waves.
- `communities-*.test.cjs`
- `broadcasts.test.cjs` and `broadcast-recording.test.cjs`: fake LiveKit Twirp and S3.

**Security fixes ship with a counterfactual test.** It runs the same scenario with the fix stripped out of a copy of `server.js` and asserts the bug reappears. That proves the main test fails for the right reason.

**CI** (`.github/workflows/ci.yml`, since v2.89.0) runs, on every PR:

- `npm test` and `tools/generate-schema.mjs --check`;
- a client build, checking the service worker was stamped;
- `npm audit` at moderate for server and client, through `tools/audit-gate.mjs`, which excuses only listed advisories, each with a reason and a review date on which it fails again (v2.135.0);
- `tools/secret-scan.py` over the whole history.

It runs on PRs and on pushes to the three branches. Its four checks must pass before anything merges or is pushed there, `--admin` included, so a back-merge push waits until CI has passed on that commit. Run the tests yourself before opening the PR anyway.

**Supply chain (2026-12, after AI-Hulud).** Actions are pinned to commit hashes (check a new hash is the tag's signed commit) and checkout keeps no token. npm install scripts are off (`.npmrc`); the server rebuilds `better-sqlite3` by name (`docs/DEPLOYMENT.md`). A PR touching agent settings, editor tasks, CI, `.npmrc`, git configuration or agent instruction files fails the **Agent config guard** until someone who read it submits a pull-request review whose first line is `agent-config-reviewed` **on the PR's latest commit**, then re-runs the check; a new push needs a new review. Never open a repo from outside in an agent before reading its `.claude/`, `.gemini/`, `.cursor/`, `.vscode/` and `.mcp.json`.

Then test the affected functionality manually. For UI work, drive the real running app headlessly (Chrome DevTools Protocol) at a phone size; it catches what a build cannot. Real-device behaviour (rotation, camera, downloads in the Android app) needs a person with a phone, so say when something is only verified headlessly.

### Documentation requirements

- **CHANGELOG.md** — all detailed changes, kept current with every commit, not just releases. Entries explain *why*, and record what was measured or verified.
- **CLAUDE.md** — workflow and essential architecture only (this file).
- **docs/** — deeper subsystem docs (`API.md`, `DEPLOYMENT.md`, `MEDIA-SECURITY.md`, `BUILD-NATIVE.md`, …).
- After each merge to master: git tag, GitHub release, and a bot announcement in the Cortex Updates wave.

### Release process

1. `git tag vX.Y.Z && git push origin vX.Y.Z`
2. Create the GitHub release with notes.
   - **Server-only release:** publish directly.
   - **With app builds:** create it with `--draft` **before** building, attach the builds, check the APK's `versionCode` and signing certificate, then publish.
   - **Published releases are immutable (HTTP 422).** Deleting one does not free its tag: the tag can never be published again. **Never delete a published release.** If builds were missed, release the same code as the next patch version. Details in `docs/BUILD-NATIVE.md`.
3. **Take a verified database backup before any release that migrates.** Standing rule, no exceptions. Use `tools/backup-release-db.sh <version>`: it snapshots `data/farhold.db` (or `DB_FILE`) and fails unless the copy is non-empty, passes `integrity_check` and has a `users` table. Dev and QA keep a stale empty `data/cortex.db`, which the script used to back up by mistake.
4. Deploy, restarting `cortex-api` **and** `cortex-web`, to dev, QA, port1, farhold and PMP. Verify each from outside:
   - `/api/health` reports the new version;
   - `sw.js` `CACHE_NAME` is `cortex-v<version>`;
   - the main bundle returns 200;
   - a made-up `/assets/…js` returns **404**, not 200 HTML (the v2.60.3 service-worker poisoning incident).
5. Post the release notice to the Cortex Updates wave (plain text — the bot endpoint does not take HTML).

---

## Security Guidelines

**Cortex is a privacy-first platform. Code with a hacker's mindset.**

### Principles

1. **Never trust user input** — sanitize everything with `sanitize-html`
2. **Validate on the server** — client validation is for UX only
3. **Least privilege** — users access only their own data
4. **Defense in depth** — multiple layers
5. **Fail closed** — if a security control is unavailable (e.g. requested database encryption), refuse to start rather than continue unprotected

### Attack vectors to guard against

| Attack | Prevention |
|--------|------------|
| **XSS** | Sanitize all HTML, strict CSP, escape output |
| **SQL injection** | Parameterized queries (better-sqlite3 does this) |
| **CSRF** | JWT in headers, not cookies |
| **Auth bypass** | Always use `authenticateToken`; check session revocation before handlers run |
| **Authorization bypass** | An ID is a *locator*, never a permission — see media access below |
| **Data leakage** | Check permissions before returning data; never log credentials or upstream URLs |
| **Rate-limit bypass** | Apply limiters to all sensitive endpoints |

### Message sanitization

The message allow-list is `img, a, br, p, strong, em, code, pre, video` (`server/server.js`). No headings, no lists, no `b`/`i`. Rich text reaches the user through **client-side markdown rendering at display time** (`client/src/utils/markdown.js`) — stored content stays raw markdown source and no new tags come off the wire.

**Text from the database is entity-encoded** (`sanitizeInput` escapes on the way in). Decode it only at non-HTML exits, such as emails' plain parts, push payloads, `<title>` and React text, with `plainText()` (`client/src/utils/plainText.js`, `server/lib/plain-text.js`). Decoding before HTML output reintroduces XSS; never decoding shows `&amp;` to users (v2.107.0).

**Message processing exists in three copies that drift** — `server/server.js`, `server/database-sqlite.js` (the one production actually uses) and `client/src/components/messages/MessageWithEmbeds.jsx`. Patch all three, or the fix will appear to work in one wave type and not another.

### E2EE

Encrypted pings never reach server-side processing — the server cannot read them by design. Anything that needs message content must happen pre-encryption on the client or post-decryption at render. Features that need server knowledge must be modelled as **explicit metadata**, not inferred from message text.

**Phase 0 of `docs/federated-e2ee/` (v2.143.0):**
- **Every ping send and edit goes through `sealPing()`** (`client/src/utils/sealPing.js`). The server refuses plain text in an encrypted wave (`ENCRYPTION_REQUIRED`). The focus view and thread panel sent plain text for years, and a view handed the open tab doesn't know `encrypted`: take it from the server.
- **A device wraps a wave key only for a key from `lookUpKey(userId)`**, never one carried in a request. Keys seen are kept in `user_key_records`, encrypted on the device, and a change is flagged.
- **A newcomer needs every older version of the key**, not just the current one: each ping is sealed with the version current when it was sent. A device that meets a ping sealed with a version it lacks asks (`key-request`, once a session per wave), and a member's device wraps each version it holds (`grantWaveKey`). The server stores a version only if the giver holds it and never over a key someone has (v2.145.4). A request waits on the server; members' devices answer open ones on unlock and reconnect (`/api/e2ee/key-requests`, v2.145.5).
- **A wave needs a new key when any holder of the current one is no longer in it** (`waveNeedsRekey()`, from the key rows). Its owner, admins or moderators renew it (`runPendingRotations`).

**Phase 1 (v2.149.0): fingerprints and format 2.** A key's fingerprint (`keyFingerprint()` in `client/crypto.js`) is shown in Settings → Security, on an encrypted wave's people list and on profile cards (`components/ui/KeyFingerprint.jsx`); **Mark as verified** is stored in the same encrypted record and is for one key only (`keyRecords.js`: a change makes it `lost`). Opening the people list looks up every member's key. Pings and wrapped keys carry `format`; devices read format 2 (bound with associated data to wave, author, version and recipient, an address being `<user id>@<server name>`), and **nothing writes it until phase 3**. Every `decryptPing` call passes `pingSeal(ping)`. Since v2.150.0 fingerprints and verification are of the identity (below), and a v2.149.0 verification shows as "compare once more".

**Phase 1b (v2.150.0): identity keys** (`docs/federated-e2ee/02-identity-keys.md`). A fingerprint is now of a person's **identity key** (ECDSA P-384, `identityFingerprint()`), wrapped **only by the recovery key, never the password** (a password thief must not get it). It signs a **key statement** (`"cortex-keys-v1" ‖ user id ‖ seq ‖ encryption key ‖ signing key ‖ issuedAt`), checked by the server before storing (`server/lib/key-statements.js`) and by every device on lookup (`inspectKey()` in `e2ee-context.jsx`). Verification is of the identity (`keyRecords.js`: renewed keys keep it, an older seq is refused, a new identity loses it). **Keys not signed by someone's identity get no wave key** (`lookUpKey` returns null; decided 2026-11-24). Replacing keys (`replaceKeys`, `POST /api/e2ee/keys/replace`) re-wraps every wave key, the key record and contacts in one transaction. A new recovery key must carry the identity (`identityProof`). A reset keeps the identity. Format 2 is redefined as **signed** pings (`sealSignedPing`); nothing writes it until phase 1c. Never add a path that changes someone's public key without a statement (`/keys/register`, `/keys/rotate` refuse with `USE_REPLACE_KEYS`).

**Phase 1c (v2.151.0): signed pings.** `encryptPing` signs (format 2, `sealSignedPing`) when `getSigner()` finds a statement naming the keys in use; `decryptPing` records a verdict per ping id (`pingSeal(ping)` carries `pingId`), and `PingSignatureMark` shows ✓ (signed by the fingerprint you verified) or ⚠ (forged, a replayed copy, or a different fingerprint; the text is held back). The server name in addresses is pinned by the first signed ping (`sealNodeName()`, table `e2ee_seal_name`); `/api/e2ee/status` returns it, never the current name directly.

The unlocked key lives in `E2EEProvider`, above the routes; the unlock gate (`E2EEAuthenticatedApp`) unmounts on full-page routes such as `/about` and `/watch`. So the gate's re-check must keep a key already in memory, and **any sign-out must clear it**. The provider clears it whenever the token goes null, not only when the gate's logout button is used (v2.114.1).

### Media access (v2.86.0)

Jellyfin/Plex playback requires an item-specific, **wave-scoped grant** (`media_shares`), and all playback is **proxied through Cortex** so upstream credentials never reach a client. Their access tokens are stored with AES-256-GCM under a key derived from `JWT_SECRET` (`lib/media-token-crypto.js`, v2.156.1); an unreadable token is refused (`MEDIA_RECONNECT`), never sent upstream. `server/lib/media-access.js` holds the authorization decision, `server/lib/media-proxy.js` the transport and HLS URI rewriting. A connection ID, item ID or copied embed URL grants nothing on its own. Full model in `docs/MEDIA-SECURITY.md`.

### Attachments (v2.104.0, v2.113.3)

- **The gate.** Files under `/uploads` are rows in `attachments`. A file **bound** to a wave is served only to people who can read that wave, checked on every request. Media elements authenticate with a 15-minute HttpOnly cookie from `POST /api/attachments/session`.
- **Unbound files stay public:** avatars, profile media, pre-v2.104 uploads, and anything in a public wave.
- **Recordings** (voice and video messages) are served from `/api/media`, which applies the same check through `attachmentRefusal()`, the one function both routes call (v2.116.2). Any new route that serves stored files must call it too.
- **S3 storage (v2.117.0)** hands out the same Cortex URLs as local storage. A file not on disk is streamed from the private bucket by `storage.stream()`, after the check. Never return a bucket URL. Deletes go through `lib/s3-delete.js`, which removes **every version**: on B2 a plain delete only hides the file.
- **Uploads.** Every upload goes through `uploadFile()` (`client/src/utils/uploads.js`, which gives progress, the refresh guard and cancel) and sends `waveId`. Binding fails closed: if it can't be written, the file is deleted.
- **Encrypted waves.** The client binds after decrypting, via `/api/attachments/bind`. Only the uploader may bind, because binding restricts the file.
- **Deleted waves** cascade their `attachments` rows away. A trigger writes `attachment_tombstones`, `/uploads` refuses tombstoned paths, and a sweep deletes the files.
- **Deleted accounts** tombstone their profile picture and profile videos and lose their profile wave (`forgetProfileFiles()`, v2.141.0).
- **Never treat "a file with no row" as orphaned:** that also describes every legitimate legacy upload. Act only on what a trigger recorded, the same pattern as `recording_deletions`.

### Security checklist for new features

- [ ] All user input sanitized before storage
- [ ] Authentication required on sensitive endpoints
- [ ] Authorization checked — can *this* user access *this* resource?
- [ ] Rate limiting applied where appropriate
- [ ] No sensitive data in logs or error messages
- [ ] E2EE respected (encrypted content stays encrypted on the server)
- [ ] Server-side enforcement — the client hiding a control is a courtesy, never the control

### When you find a security issue

1. Note it immediately in the code or commit message
2. Fix it before completing the feature if possible
3. If complex, create a follow-up task with a `[SECURITY]` prefix

---

## Development Commands

### Root
```bash
npm test                 # node --test tests/*.test.cjs
```

### Server
```bash
cd server
npm install
npm rebuild better-sqlite3 --ignore-scripts=false   # install scripts are off (.npmrc); the SQLite binding needs its script
npm start                # production server (port 3001)
npm run dev              # node --watch
```

### Client
```bash
cd client
npm install
npm run dev              # Vite dev server (port 3000)
npm run build            # atomic production build (see below)
npm run build:inplace    # in-place build with a raised heap limit, for low-RAM boxes
npm start                # serve.mjs — static server for dist
```

`npm run build` runs `scripts/build.mjs`, which builds into `dist.staging`, injects the service-worker asset manifest there, and only then swaps it into `dist`. A failed build leaves the previous `dist` untouched. This matters because the dev box serves `client/dist` straight out of the working copy — an in-place build 404s the live site for its duration, and the service worker then falls back to a cached shell that may be several versions old.

Production VPS nodes can OOM on a remote client build; ship a locally built `dist` or use `build:inplace`.

### Native
```bash
cd client
npm run cap:sync
npm run cap:build:android        # or :aab
npm run electron:build           # :win / :mac / :linux
```

### PM2 (production)
```bash
pm2 restart cortex-api           # backend
pm2 restart cortex-web           # static client
pm2 logs cortex-api --lines 50
```

---

## Core Architecture

### Server

- **`server/server.js`** (~27k lines) — single-file Express app in `// =====` sections: configuration, security middleware, API routes by feature, WebSocket server.
- **`server/database-sqlite.js`** (~15k lines) — SQLite wrapper and the schema-update logic.
- **`server/lib/`** — extracted modules:
  - `communities/` (domain model, the `authorize()` evaluator, limits);
  - `media-access.js` and `media-proxy.js`;
  - `broadcast-recording.js` (LiveKit Egress to S3);
  - `wave-roles.js`, `plain-text.js`, `reserved-handles.js`, `field-crypto-health.js`;
  - the field-level crypto helpers (`crew-membership-crypto.js`, `wave-participation-crypto.js`, `push-subscription-crypto.js`, `crawl-secret-crypto.js`).
- **`server/email-service.js`**, **`storage.js`**, **`holidays.js`**.

### Client

`client/CortexApp.jsx` is a ~60-line shell; the UI lives in `client/src/`:

```
src/views/        AuthProvider, MainApp, AppContent, LoginScreen, public + cross-port views
src/components/   admin calendar calls categories compose contacts crawl effects feed focus
                  groups media messages modals notifications profile reports search session
                  settings ui waves
src/hooks/        useAPI useWebSocket useTheme useTerms usePullToRefresh useSwipeActions
                  useVoiceCall useSystemBack …
src/utils/        markdown embed media html storage waveCache sessionRefresh stepUp pwa …
src/config/       constants themes terminology emojiData holidays
```

E2EE lives in `client/crypto.js`, `e2ee-context.jsx` and `e2ee-components.jsx`.

**Loading.**
- **Lazy loading.** Heavy or rare screens load on demand through `lazyComponent()` (`src/utils/lazyComponent.jsx`): LiveKit, hls.js, admin, the login screen and the broadcast pages.
- **Public pages are deliberately eager.** `/events` and `/portal` stay in the main bundle because `serve.mjs` puts a readable copy of them inside `#root` for readers without JavaScript. A lazy page would replace that copy with a spinner.
- **A page can outlive its build (v2.127.0).** Deploys keep earlier builds' hashed assets for 30 days (`scripts/carry-assets.mjs`, run by `npm run build` and the prebuilt-dist deploy). `lazyComponent()` and a root boundary reload once onto the current build if a chunk still won't load. Without both, a page running an older build went blank when it needed the lazy login screen.
- **`client/serve.mjs` is the production static server.** It composes per-page `<head>` metadata, the no-JavaScript fallback, trailing-slash routes and real 404s for missing assets. Never replace it with `pm2 serve --spa`.

**Native.** The Android app has local Capacitor plugins (`CortexOrientation`, v2.113.0) registered in `MainActivity` before `super.onCreate`. Reach them through `window.Capacitor` and never `import '@capacitor/core'`, which stubs `window.Capacitor` in browsers. See `docs/BUILD-NATIVE.md`. The installed app's version (`App.getInfo`, or `electronAPI.getAppVersion` on desktop) is shown in Settings → About; `VERSION` is always the server's build (v2.114.0).

### Database

SQLite via better-sqlite3. Tables include users, user_sessions, user_encryption_keys, waves, wave_participants, wave_encryption_keys, wave_mutes, pings, ping_read_by, groups, group_members, contacts, notifications, events, media_shares, instance_config, crawl_config.

**`server/schema.sql` is GENERATED.** Never hand-add a table to it. Schema changes go into the update logic in `database-sqlite.js`, then:

```bash
node tools/generate-schema.mjs            # regenerate
node tools/generate-schema.mjs --check    # verify only (CI-shaped)
```

Migrations are applied idempotently at boot from within `database-sqlite.js` rather than as numbered files, so a fresh install and a migrated one must end up identical — that is exactly what `--check` verifies.

### Communities (v2.94.0–v2.108.0)

A first-class layer of Community → channel → waves (a channel **contains** waves; it is not itself a wave). Anyone can create one. It is an opt-in instance feature.

- **Authorization:** one evaluator, `server/lib/communities/authorize.js`. Channel overrides pool, and deny wins.
- **Roles (v2.139.0).** Custom roles are made, edited and given in Manage Community → ROLES (`CommunityRolesEditor.jsx`, capability words in `roleWords.js`). Names are unique per Community in any case. Editing a role checks only the capabilities that change (`canEditRole`); granting one still needs every capability in it. Deleting a role must also clear `wave_audience`, which has no foreign key to roles.
- **Powers inside channel waves (v2.140.0).** `content.moderate` (remove pings by people ranked below) and `event.manage` go through `communityPowerInWave()`: held in the wave's channel, and only in a wave the person can already read; a Community power never opens a wave. ACTIVITY shows the audit log; `auditEntryView()` names only what the reader could see. **A wave leaves a channel only through `unfileWave()`**, including when its channel is deleted or its Community closed (`unfileChannelWaves()`, CORTEX-COMM-028); a public one becomes private, because public outside a channel is the whole server, which only server moderators and admins may choose (`canOpenToServer()`).
- **Managing a Community is a page** (v2.180.0), `activeView === 'community'` in `MainApp` (`CommunityPanel` → `CommunitySettingsPanel`), laid out like Settings; `openCommunityPage()` opens it and back returns to the view it came from. A Community's panel keeps its phone back entry under it.
- **Remote members** join with their home identity. Their standing is re-checked with their home node, so suspending or unpairing reaches them.
- **Ownership** transfers by offer and accept.
- **Design docs:** `docs/communities/`. The audit register is in `docs/SECURITY-AUDIT-STATE.md` and the Communities docs.
- **Sidebar order (v2.121.0)** is kept, never sorted by activity. Personal order (waves, Communities) is one encrypted row per person in `user_list_order`, under the participation key; channel order and `waves.channel_position` are shared, set with `channel.manage`. The low-bandwidth wave query names its columns, so a new wave field must be SELECTed there too.
- **Being put into a wave is asked (v2.130.0).** Every way of adding someone goes through `addOrInviteToWave()`: in a Community channel a member who can see it is added, anyone else refused; elsewhere an invitation (`wave_invitations`, pending rows only), unless they auto-accept from contacts. Blocks are honoured both ways. A new path that adds participants must use it. A crew wave's people are its whole crew (`waveMemberIds()`), and joining a crew is joining its waves, so a crew with a wave filed in a channel takes only people who can see the channel (`crewChannelRefusal()`, v2.131.0). Since v2.132.0 a wave started with two or more others makes a group with it (a crew wave; accepting joins the group); an unnamed group's name is computed by `db.groupLabel()`, never stored; and adding to or removing from a group with several waves needs `scope` (`wave` splits the wave off, `group` acts on all of them). A path that removes someone from a group wave must act on the group, not just the participant row.
- **A wave in a channel is public to the channel or narrowed (v2.128.0, v2.134.0).** `db.channelWaveVisible()` (alias `channelPublicWaveVisible`) is the one rule: can see the channel (`canDiscoverChannel`) AND public, or named in `wave_audience` (people, live Community roles), or in a crew wave's crew, or holding `community.manage` (owners and admins see every narrowed wave). Participant rows never count. Waves that had people outside their channel at migration are `review_state = 'needs_review'` and keep their old access (the rule returns null) until the owner moves them out or makes them a role. Every read, list, search, fan-out and the attachment gate goes through it; a new path that treats `privacy` alone as the answer must too. The client labels a wave by audience with `waveAudience()` (`config/constants.js`, v2.135.0), never by `privacy` alone, which would call a channel wave "Everyone". Only `community.manage` narrows (starting or filing a non-public wave in a channel). Its memo may be shared across people because every answer is keyed by the person; never key one by channel alone (CORTEX-COMM-027).
- **Two panels (v2.125.0; one home list v2.126.0).** The home panel is one list under one WAVES header: a row per Community on top, then pinned, categories and waves; one Reorder moves Communities among Communities and waves among waves. A Community (or, on desktop, a category) opens in its own panel. On desktop the home panel then shrinks to a rail (`WaveRail.jsx`; since v2.129.0 collapsing the list, ◀ or Ctrl+B, also leaves the rail): ⌂, Communities, pinned waves, then categories, or one tile per wave for someone without categories. On a phone it is a drill-down. `openContainer` in `MainApp` is navigation state, kept per device in localStorage. Grouping and unread counts come from `utils/waveGroups.js`, which the list and the rail share. `useSystemBack` ignores a pop that lands on its own entry, so stacked back handlers (a wave over a panel) each take one press. Community logos are unbound uploads like avatars (`communities.logo_url`).

### Expiring pings (v2.122.0)

- `pings.expires_at` is fixed at send: a sender's `expiresIn`, capped by the wave's `ping_ttl`. `createPing` applies the wave timer itself, so bots and webhooks can't skip it.
- **Every read must treat a due ping as gone,** not only the sweep. The wave reads mask through `hideIfExpired()`; other queries filter on `expires_at`. A new query that returns ping content needs the same.
- The sweep (`expireDuePings`, every 15 s) erases the content and everything around it. The ping's files are listed in `ping_expiry_files` at send time, and only the author's own uploads go there. The sweep tombstones them for the attachment sweep.
- Each federated port erases its own copy from the `expiresAt` that travelled with it.

### Live broadcasts (v2.109.0–v2.113.1)

A member streams to a wave through LiveKit; viewers get hidden, subscribe-only tokens.

- **Opt-in instance feature `broadcasts`,** off by default because each viewer costs LiveKit minutes. Public links need `publicPortal`.
- **Recording:** LiveKit Egress writes the room composite straight into a private S3/B2 bucket (`RECORDING_S3_*`). Viewers stream it through `/api/recordings/:id/stream`, which checks membership on each request. A sweep settles finished recordings every 30 s.
- **Deleted broadcasts:** a trigger queues their files in `recording_deletions`.
- **The studio** (`BroadcastStudio.jsx`) publishes the moment it opens. So orientation is chosen in the Go Live dialog, locked inside the START tap, and carried as `?orientation=`. Camera zoom uses the track's `zoom` capability.

### LiveKit rooms and voice channels (v2.118.0)

- **Four kinds of room:** a wave call is named after the wave, a broadcast `broadcast-<id>`, a Community voice channel `vc-<channelId>`, and a direct call `call-<id>` (v2.145.0).
- **One roster.** `server/lib/voice-roster.js` holds who is in each room. LiveKit's signed webhooks (`/api/livekit/webhook`) feed it, and a reconcile every 10 s rebuilds it. Clients follow the `call_presence` and `voice_presence` WebSocket pushes; nothing polls LiveKit per client.
- **Voice access is re-checked after the fact.** The token is checked only at join, so every successful write under `/api/communities` re-checks everyone in voice rooms and disconnects whoever lost `voice.connect`. A route that changes access outside that prefix must call `queueVoiceRecheck()`.
- **Rooms whose channel a node does not have are ignored.** They belong to another node on a shared LiveKit project.
- **What someone may publish is one rule** (v2.119.0), `voiceSourcesFor()`: capabilities, the stage, the camera limit. It goes into the token and is re-applied to live connections with UpdateParticipant whenever it could change. Stage flags live in LiveKit participant metadata.
- **Voice channel media is end-to-end encrypted against LiveKit** (v2.119.0); the key is derived from the room's session id and `JWT_SECRET`.
- **Call video goes through `CallStage.jsx` (v2.144.0):** the other person fills the space and you are a preview; rules in `utils/callLayout.js`, room options in `callRoomOptions()`. `index.html` forces LiveKit videos to `object-fit: contain !important`, so the stage sets fit through `--call-fit` and a more specific rule.
- **Direct calls (v2.145.0, `docs/direct-calls/`):** one person rings a contact, outside waves, in room `call-<id>`. The `direct_calls` row's state is the only judge of who gets a token; move it only through `moveCall()` (an atomic `UPDATE … WHERE state IN`, so one answer wins) and every change goes to both people as `direct_call`. Ringing needs contacts both ways (`isMutualContact`): anyone can add anyone as a contact without asking. The app's ring and call state live in `VoiceCallService` (`directCall`, `incomingCall`) and `DirectCallUI.jsx`. Since v2.146.0 the Android app rings natively (`calls/` in the Android project, `utils/nativeCalls.js`), but only for a push token registered with `call-ring`: a data message to an older APK shows nothing, so never send calls as data-only to every token. Since v2.148.0 a call in the app uses the call volume and holds an ongoing-call foreground service with HANG UP, which is what keeps the microphone alive when the app is in the background (`syncNativeCall()`). There is no picture-in-picture window: it was tried and dropped because the call's buttons covered the picture. Every call state change is logged with its reason (`moveCall(…, why)`), and an answered call ends for an empty room only after `DIRECT_CALL_EMPTY_GRACE_MS`.
- **Sign LiveKit tokens with `livekitJwt(at)`, never `at.toJwt()`.** The SDK dates tokens 0, and LiveKit refuses a token dated before someone's removal, so a removed person could never rejoin (v2.119.0).

### Federation

Node-to-node, **push-only and opt-in**. There is no discovery, join or subscribe path by design: a receiving node cannot request a wave. Consequences worth remembering — a port allied after a wave was promoted never received it (hence the v2.83.0 re-broadcast action), and settings that don't travel with the broadcast payload arrive at permissive defaults on the far side.

**Who may read a Verse-Wide wave is `waves.federation_audience` (v2.136.1), never `federation_state`.** `'everyone'` is a broadcast: every account here and on every allied server, made only by an instance admin (`POST /api/waves/:id/broadcast`). `'people'` is its participants, on every server; such a wave is sent only to the servers its people are on. Until v2.136.1 every federated copy was everyone's on the receiving server, so a conversation shared with one person there was readable by all (wave-access phase 6).

**People on other servers are asked (v2.137.0).** `inviteRemotePeople()` records the question on the wave's server (`remote_wave_invitations`) and sends a signed `wave_invite`; the invitee's server stores it (`federated_wave_invitations`) and makes no copy. Accepting calls `/api/federation/wave-invitations/answer` on the wave's server, which honours only a question it asked and only then adds the server to `wave_federation`; the copy is made and the history pulled (`pullFederatedHistory()`) after that. Never add a server to `wave_federation` on invitation. Blocks of remote accounts live in `remote_blocks` (by address), since `blocks` references `users(id)`; read block lists through `db.blockedIdsFor()`.

**A server's key is replaced by handshake (v2.147.0, `docs/federation-keys/`).** The next key waits beside the current one until every active ally has answered the announcement. That announcement is signed by the current key, carries a proof by the new key, and is checked against our `/identity`. Every signer goes through `signingKeyFor(node)`, which returns the new key only for an ally that confirmed; every verifier goes through `verifyWithNodeKeys()`, which accepts an ally's announced key and promotes it on first use. KEY WAS EXPOSED is the one deliberate replace-at-once. A name change is refused while allies exist. A new signer must use `signingKeyFor()`.

**Encryption across servers, phase 2 (v2.152.0):** protocol 3 (`/identity`, every envelope), `POST /api/federation/e2ee-keys` answered only for people sharing an encrypted wave with the asker (`e2eeSharingNodesFor()`), a day's cache (`remote_user_keys`, `remoteUserKeys()`), `e2ee_key_changed` pushed on every key change (`announceKeyChange()`), encryption fields on federated pings, and plain text into an encrypted wave dropped (`federatedCiphertextRefusal()`). A new path that changes someone's keys must call `announceKeyChange`.

**Encrypted waves across servers (v2.153.0, phase 3).** Allowed when every server involved speaks protocol 3 (`encryptedServersRefusal()`, else 409 `ENCRYPTED_SERVER_NOT_READY`). Since v2.155.0 `/encrypt` works on a wave with people elsewhere, on its own server only, with every server in it at protocol 4: they are told (`wave_encrypted`), and the re-encrypted history (travellers' pings included) replaces their plain copies (`pings_reencrypted`); a copy takes both only from the wave's server. A copy is encrypted at the wave's version and never renewed where it is. Keys travel only through the wave's own server: `wave_key_request` → members' devices → `/key-grant-remote` → `wave_key_grant`; renewals send each server its own people's keys (`wave_key_rotated`). A copy's server takes keys only from the wave's server (`getWaveByOrigin(sourceNode, …)`), only for people in the copy, never over an existing key. Wrapped keys carry who wrapped them, and devices check it. Never store a key from another server without those three checks. Since v2.154.0 the wave's server relays each key request to its other servers (`relayKeyRequest`, `wave_key_request_relay`); one allied with the asker's server offers it, and the grant comes back through the wave's server (`wave_key_grant_relay`), which accepts it only from a server in the wave. Copies are told the wave's servers (`wave_servers`, `federated_wave_servers`) and count them in `e2eeSharingNodesFor()`; announce changes with `announceWaveServers()`. Since v2.153.1 the first keys are format 2 too: the device reserves the wave's id (`POST /api/waves/reserve-id`, `lib/wave-id-reservation.js`, signed for that person) and creates the wave under it; never let a client name a wave id without a reservation. Since v2.155.0 `/wave-backfill` with `travellers: true` also serves the wave's people elsewhere (`author.nodeName`), and a copy drops one claiming an author on itself. Since v2.155.2 a copy is recorded once its history is pulled in full (`federated_history_pulls`), and copies made before that are pulled once more, adding only what they lack (`pullOlderCopiesHistory()`, shortly after start and every 6 hours).

**Groups and travellers (v2.138.0).** A group wave stays a group wave with people elsewhere: its group is its people here, its travellers are `wave_remote_members` on its own server (recorded on accept and when they post). `isFederatedWave()` is the test for "has people on other servers", never `privacy === 'crossServer'` alone. Removing a traveller goes through their server (`/api/federation/wave-members/remove`); leaving a copy tells the origin (`wave_member_left`); an empty copy is deleted (`dropEmptyFederatedCopy`). On a copy, `createdBy` is only whoever accepted first and must not be treated as its owner. Remote mutes live in `remote_mutes`; read mute lists through `db.mutedIdsFor()`.

### Tabletop role-playing (v2.158.0)

Opt-in instance feature `ttrpg`; design and phases in `docs/ttrpg/README.md` (phase 1 built). A **table** is a wave with `wave_tables` (system, default visibility) and `wave_table_gms`. **The server rolls** (`server/lib/dice.js`, `crypto.randomInt`); a roll (`dice_rolls`) can't be edited or deleted and goes on one ping, its roller's, in its own wave (`claimDiceRoll`, atomic, inside the ping's transaction; `pings.roll_id`). **Who sees a result is decided on every read by `rollView()`**, never hidden on the device: a new path that returns rolls must go through it. The label is the ping's text, so it's encrypted in an encrypted wave and must never be sent with the roll request (the client splits commands in `utils/diceCommand.js`). Tables in waves with people elsewhere are refused (`TTRPG_LOCAL_ONLY`) until phase 4. **Character sheets (v2.159.0)** are one blob each (`character_sheets`): JSON in a plain wave, sealed under the wave key in an encrypted one (`e2ee.encryptSheet`, bound to wave and sheet id), so all numbers are worked out on the device (`client/src/ttrpg/`). Who may read one (owner, GMs, the table unless GM-only) is `sheetReadable()` on every read. A write names `baseVersion`; a stale one gets 409 `SHEET_CONFLICT` and the device re-applies its pending changes (`useSheet` in `utils/sheets.js`): never make a write path that overwrites without it. **The GM's tools (v2.160.0)** are `table_docs` (kinds `encounter`, `encounter_gm`, `monster`, `note`), sealed the same way and written only by GMs; who reads one is its `audience`, checked by `tableDocReadable()` on every read. **GM-only documents are sealed with the GM key (v2.162.0)** in every wave: `table_gm_keys` holds copies wrapped per GM (context `cortex-gmkey-v1`), a device opens the current version only if a GM wrapped it, the server refuses an unsealed GM-only document (`tableDocBody`), a new GM gets the key only when a GM taps Share it, and a GM leaving makes the next GM device rotate and re-seal (`resealGmDocs`). Rolls can carry a `ref` (initiative). Both 5e editions share `client/src/ttrpg/dnd5e2024.js`, switched by the sheet's `system` (`dnd5e-2014` since v2.160.0). **The rules reference (v2.161.0)** is `client/src/srd/` (SRD 5.1 and 5.2 as JSON), generated by `tools/build-srd.mjs` from 5e-bits at a pinned commit: never edit it by hand. It's loaded per set on demand (`loadSrd`) and kept out of the SW precache (`inject-sw-assets.mjs`); a roll button only for strings with dice. **Fill from the SRD (v2.163.0)** is `client/src/ttrpg/fill.js` (`planFill` → `applyFill` → `undoFill`): it only adds, keys features by source and level so nothing is added twice, and stores feature references (`featureList`, text read from the SRD), never feature text. Ability Score Improvements and feats go through `applyAsiChoice()` (v2.164.0). AC is `derive().armorClass` from equipped items' `ac` (`parseArmor`), unless `acMode: 'manual'` (v2.165.0). **Maps (v2.166.0)** are `table_docs` kinds `map` and `token`; a token's owner (`owner_id`) may move it (`tableDocWritable()`), and a hidden one is GM-only. Map pictures go through `/api/waves/:id/table/map-image` (4096 px, bound to the wave, not E2EE like every attachment); fog is drawn on the client. **One table panel (v2.169.0)**: sheets, encounter, map and handouts are tabs of `TablePanel.jsx`, opened by the 🎲 in a table wave's title bar; tabs stay mounted once visited, and the last tab and open sheet are remembered per person and wave. On the Map tab the open sheet shows beside it (a column with room, a folding drawer on a phone; v2.170.0): the same pane moved, never a second `useSheet`. The map shows the encounter's turn order (`turnOrder()`, v2.171.0), from the table's half only, and offers to centre only on tokens the viewer can see. **Targeting (v2.172.0):** aimed rolls carry `hit:`/`dmg:<encounter>:<combatant>` refs; hit or miss and applying damage happen only on a GM's device (`Attacks` in `EncounterView.jsx`), because monster AC and HP are GM-sealed; never send an AC to a player's device to work it out there. **Rewards and loot (v2.173.0):** experience and gifts are written into sheets with `updateSheet`; loot is `table_docs` kind `loot`, the one kind anyone at the table may write (only GMs create or delete it), and taking writes the pile first, version-checked, then the sheet. A GM applies an amount straight to the target (`applyToTarget` in `EncounterView.jsx`, v2.175.0). SRD monsters go into the library once each, by their `srd` id (`ensureSrdMonster()`, v2.176.0), from the Monsters tab or straight from an encounter's Add. **Saving throws (v2.177.0)** are `table_docs` kind `effect` (anyone at the table makes one, its owner and GMs change it); the damage and each save are rolls (`fx:<effect>:dmg`, `fx:<effect>:<combatant>`), and only the GM's device turns them into outcomes and applies damage (`effectOutcome()` in `ttrpg/saves.js`), counting a save only from the target's owner or a GM. **Damage types (v2.178.0)** travel with damage (`dmg:<enc>:<cid>:<type>`, an effect's `damageType`) and meet the target's defenses on the GM's device (`ttrpg/damage.js`: a stat block's `defenses` line, a sheet's `defenses`), which the GM can override. **Conditions, advantage and higher slots (v2.179.0):** an effect's `condition` goes onto whoever fails it when the GM applies; each save's advantage or disadvantage comes from `saveMode()` and the roller may change it; Paralyzed and the like fail Strength and Dexterity saves without a roll (`autoFail`); a spell's dice per slot (`upcast`) follow the sheet's **Lv** choice. **Bringing everyone to a map (v2.174.0)** is `summon` in the map document itself (`latestSummon()`), followed by `WaveView`; never a separate broadcast. A GM gives a sheet to someone with `POST …/sheets/:sheetId/owner` (`assignSheet()` in `utils/sheets.js`), its tokens and encounter entries with it.

### Role-based access control

Hierarchy **Admin > Moderator > User**.

| Role | Level | Permissions |
|------|-------|-------------|
| **User** | 1 | Normal access to own data |
| **Moderator** | 2 | Reports, warnings, user management, activity log |
| **Admin** | 3 | Moderator permissions + handle requests, crawl bar, alerts, federation, public portal, instance config, role assignment |

```javascript
// server.js
const ROLES = { ADMIN: 'admin', MODERATOR: 'moderator', USER: 'user' };
if (!requireRole(user, ROLES.MODERATOR, res)) return;   // 403 if below
if (hasRole(user, ROLES.ADMIN)) { … }                   // boolean

// client — constants.js
if (canAccess(user, 'moderator')) { … }
```

`role` column on users; the first user gets `admin`.

### Instance configuration

Preferences resolve in **three layers: code default ← instance default ← user override**. Store **only explicit overrides** — `null` clears an override, and `false` is a real value, not an absence. Feature switches (videoFeed, crawlBar, calendar, publicPortal, registration) are enforced **server-side with 403**; hiding the UI is not the control. Public read via `GET /api/instance-config`.

**Opt-in instance features** (off unless an admin enables them) are listed in `INSTANCE_OPT_IN_FEATURES`: `publicServerEvents`, `communities`, `broadcasts`, `voiceChannels` and `ttrpg`.

Instance-level settings also cover branding, terminology, notification defaults, security policy and **timezone** — naive event times are interpreted in the instance zone, not the server's, because a UTC box rolls "today" over at the wrong moment for its users.

### Sessions and auth (v2.75.0)

The access token is **not** the session. A 1-hour rotating access token sits on top of a 90-day sliding refresh-token session, with reuse detection, step-up re-auth for sensitive actions, new-device email alerts, and password change ending all other sessions.

**Nothing is retired until its replacement is known to have arrived (v2.146.1).** A refresh swap stays pending, with the new token sealed (`pending_secret`), until the client presents it or uses the access token sent with it (`rt` claim, `settleHandshake()`); the old token presented meanwhile gets the **same** new one. Only after confirmation is a replay reuse, and it ends that login (`endLoginForReuse()`: family, its sessions by `user_sessions.family_id`, its sockets), never every device. Regenerated secrets (recovery codes, E2EE recovery key and keypair, bot keys, calendar links) wait in `credential_handovers` until confirmed or used; renewed sessions retire the old one on first use (`rep` claim). A new place that hands out a replacement must follow the same rule. Retiring at the swap signed a person out on farhold when one answer was lost. Federation keys follow the same rule since v2.147.0 (see Federation).

Every path that completes an authentication must go through `issueAuthCredentials` — it was wired only into `/api/auth/login` until v2.81.2, so most users silently kept getting legacy long-lived JWTs.

---

## Environment Variables

See **`server/.env.example`** (heavily commented) for the full list, including LiveKit and broadcast recording. Core:

```bash
PORT=3001
JWT_SECRET=…                 # openssl/crypto randomBytes(64)
ALLOWED_ORIGINS=https://your-domain.com
USE_SQLITE=true

FEDERATION_ENABLED=true
FEDERATION_NODE_NAME=cortex.example.com

# GIF provider (Tenor was shut down by Google in 2026)
GIF_PROVIDER=giphy           # giphy | klipy | both | tenor (legacy)
GIPHY_API_KEY=…
KLIPY_API_KEY=…

# Field-level encryption keys — openssl rand -hex 32 each
EMAIL_ENCRYPTION_KEY=…
WAVE_PARTICIPATION_KEY=…
PUSH_SUBSCRIPTION_KEY=…
CREW_MEMBERSHIP_KEY=…

# Push
VAPID_PUBLIC_KEY=…
VAPID_PRIVATE_KEY=…
VAPID_EMAIL=mailto:admin@example.com
FIREBASE_SERVICE_ACCOUNT_PATH=./firebase-service-account.json   # native push

# Email — cloud hosts block SMTP outright, so production nodes send over
# HTTPS via Resend. SMTP_* remain supported for self-hosted mail.
EMAIL_PROVIDER=resend
EMAIL_FROM=cortex@example.com
RESEND_API_KEY=re_…
SMTP_HOST= SMTP_PORT= SMTP_USER= SMTP_PASS= SMTP_SECURE=

# Voice/video calls and live broadcasts (LiveKit) — no client rebuild; each
# node needs its own project. Broadcasts additionally need the instance feature.
LIVEKIT_URL=wss://….livekit.cloud
LIVEKIT_API_KEY=…
LIVEKIT_API_SECRET=…

# Broadcast recording — all five, or recording is not offered. Private bucket.
RECORDING_S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com
RECORDING_S3_REGION=…  RECORDING_S3_BUCKET=…
RECORDING_S3_ACCESS_KEY=…  RECORDING_S3_SECRET_KEY=…
```

The crawl bar is **no longer configured here** — as of v2.80.0 its feeds, keys, symbols and intervals live in the database and are edited under Settings → ADMINISTRATION → CRAWL BAR CONFIG.

---

## Testing Accounts

With `SEED_DEMO_DATA=true` (password `Demo123!`): `mal` (admin), `zoe`, `wash`, `kaylee`, `jayne` — five accounts, one crew, five waves, five pings. `inara`, `simon` and `river` were listed here but have never been in `seedDemoData`.

---

## Firefly Aesthetic Theme

Dark green terminal aesthetic — background `#050805`, amber accent `#ffd23f`, status green `#0ead69`, monospace type, CRT scanlines and phosphor glow. All colours are CSS variables; themes live in `client/src/config/themes.js`, and operators can pick a separate public theme for `/portal` and `/events`.

Email is the deliberate exception: **emails are plain and light**, system fonts, dark text on white. Dark HTML email does not survive Outlook, Gmail or Apple Mail.

---

## Reference

- **CHANGELOG.md** — complete version history with technical detail
- **docs/API.md** — API endpoints
- **docs/DEPLOYMENT.md** — hardened VPS deployment, hardware sizing, broadcasts/recording setup, release backups
- **docs/HIGH-AVAILABILITY.md** — proposed warm-standby failover (DNS health checks, Litestream, lease + boot guard); not built yet
- **docs/wave-access/** — wave audiences, self-forming groups and invitations (decided 2026-10-29, phased; phase 1 shipped in v2.130.0, phase 2 the Community wave report in v2.131.0, phase 3 self-forming groups in v2.132.0, phase 4 narrowing and review in v2.134.0, phase 5 folders and audience labels in v2.135.0, phase 6 federated audience v2.136.1, invitations v2.137.0, groups and travellers v2.138.0)
- **docs/direct-calls/** — ringing a contact, outside waves (decided 2026-11-22; phase 1 built in v2.145.0, phase 2 in v2.146.0, phase 3 not built)
- **docs/federation-keys/** — replacing a server's federation key by handshake (built in v2.147.0)
- **docs/federated-e2ee/** — encryption across servers (decided 2026-11-20; phase 0 = local [SECURITY] fixes in v2.143.0, phase 1 = fingerprints and reading format 2 in v2.149.0; `02-identity-keys.md` = lasting identity fingerprints and signed pings, decided 2026-11-24, phase 1b built in v2.150.0, 1c (signed pings) in v2.151.0, phase 2 (plumbing between servers) in v2.152.0, phase 3 (encrypted waves across servers) in v2.153.0, first keys bound in v2.153.1, key requests relayed in v2.154.0, encrypting later and full history in v2.155.0, older copies' history in v2.155.2)
- **docs/ttrpg/** — tabletop role-playing: server-rolled dice, encrypted sheets, GM tools, cross-server tables, maps last (decided 2026-11-25, D&D 5e 2024 first; phase 1, tables and dice, built in v2.158.0; phase 2, character sheets, in v2.159.0; phase 3, the GM's tools, and the 2014 rules in v2.160.0; phase 6, the rules reference, in v2.161.0; phase 5, maps, in v2.166.0)
- **docs/PRIVACY.md** — what the software stores and who can see it (keep it true when features change)
- **OUTSTANDING-FEATURES.md** — the roadmap
- **docs/MEDIA-SECURITY.md** — Jellyfin/Plex grant model and proxy
- **docs/BUILD-NATIVE.md** — Electron and Capacitor builds
- **README.md** — user-facing documentation
