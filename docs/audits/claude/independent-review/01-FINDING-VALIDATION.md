# 01 — Finding validation

Independent assessment of the 12 findings in `docs/audits/codex/`, against `develop` at `5b4836e12b686a610d921ece6db70a1a16a0000c`. Line numbers refer to that commit. Codex's finding identifiers are kept.

**Method.** I read each cited location and the code around it. I traced callers and the tests that should have caught each defect, and dated the relevant commits with `git log`. I executed one check: the client's DOMPurify configuration, run under jsdom against a crafted input. I did not run the server test suites or start a server, so no finding here was reproduced at runtime.

**Severity scale.** I used the same scale as Codex: Critical, High, Medium, Low, Informational. Where I keep a severity but think the evidence points one way or the other, I say so.

| ID | Verdict | Codex severity | My severity |
|---|---|---|---|
| CORTEX-SEC-001 | AGREE WITH QUALIFICATIONS | Medium | Medium. The cited sink alone would be Low, but the wider exposure in A-01 is Medium. |
| CORTEX-SEC-002 | AGREE WITH QUALIFICATIONS | Medium | Medium. The probe-failure path alone would be Low, but the same bypass covers the JSON backend (A-02). |
| CORTEX-SEC-003 | AGREE WITH QUALIFICATIONS | Medium | Medium |
| CORTEX-SEC-004 | AGREE | Medium | Medium. Codex understates it: the window repeats instead of closing. |
| CORTEX-SEC-005 | AGREE WITH QUALIFICATIONS | Low | Low. In practice the effect is a reconnect of about 3 seconds. |
| CORTEX-FED-001 | AGREE | Medium | Medium |
| CORTEX-SUP-001 | AGREE | Medium | Medium. The trigger is narrow, but the failure is silent. |
| CORTEX-ARCH-001 | AGREE WITH QUALIFICATIONS | Medium | Medium |
| CORTEX-QA-001 | AGREE | Low | **Informational (change proposed).** It is a comment with no runtime effect. |
| CORTEX-QUAL-001 | AGREE WITH QUALIFICATIONS | Informational | Informational. One concrete consequence is recorded under A-05. |
| CORTEX-QUAL-002 | AGREE | Low | Low |
| CORTEX-AI-001 | AGREE WITH QUALIFICATIONS | Informational | Informational |

---

## CORTEX-SEC-001: session credentials can enter legacy endpoint logs

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Medium (retained, on a different basis)

**What the code does.**
- `authenticateToken` (`server/server.js:5541–5544`) takes the token from `Authorization` or, if there is no header, from `req.query.token`. This applies to **every** route that uses the middleware, not only media routes.
- `deprecatedEndpoint` (`server/server.js:29101–29108`) logs `req.originalUrl` with `console.warn`. It runs after `authenticateToken` on the five legacy `/api/messages*` routes.
- A legacy call authenticated by `?token=` therefore writes the JWT into PM2's log.

**Expected behaviour.**
- CLAUDE.md, Security Guidelines: "never log credentials or upstream URLs", and the checklist item "No sensitive data in logs or error messages".
- `docs/API.md:58–70` documents bearer headers only.

**This violates an established rule.**

**History.**
- Codex attributes the query-token fallback to `c21af7a`. **That attribution is wrong.** The fallback in `authenticateToken` came from `12c244a` (2026-02-07, "v2.16.0: Support query string token authentication for media streaming"). `c21af7a` (v2.86.0) removed a *separate* `queryToken` from a media route.
- The warning text dates from `5f28c45` (v1.11.0, 2025-12-11).
- So the two pieces met by accident. The documented rationale for the fallback was media streaming. Applying it to every route went beyond that rationale.

**Qualification 1: the cited sink is close to unreachable from Cortex's own clients.**
- No current client code calls `/api/messages`: a grep of `client/src` finds no caller.
- The routes are past their own published `Sunset` header (`Sat, 01 Mar 2026`).
- For the leak to happen, a third-party or very old client must call a legacy route *with* `?token=` instead of a header.
- On its own merits I would rate this sink **Low**.

**Qualification 2: the real exposure is wider, and Codex did not establish it.** This is recorded as A-01 in `00-AUDIT-RESPONSE.md`. Cortex itself routinely puts the session access token in URLs:
- `server/lib/media-proxy.js:130`: every rewritten Plex HLS playlist and segment URL carries `?token=<req.token>` (`server/server.js:11981, 12043`), and the player fetches these every few seconds.
- `client/src/components/media/JellyfinEmbed.jsx:47,55`, `PlexEmbed.jsx:52`, `JellyfinBrowserModal.jsx:174`, `PlexBrowserModal.jsx:178`: thumbnails and streams.
- `client/src/utils/nativeDownload.js`: Android downloads.

nginx's default `combined` log format records the full request line, query string included. `landing/nginx.conf` sets no `log_format` or `access_log`, so unless each server overrides it, every node's nginx access log holds live access JWTs. I did not inspect the deployed nginx configurations; that is an owner check.

**Impact.**
- The access token lives for 60 minutes by default for refresh-capable clients (bounded at 5 minutes to 24 hours). Older clients can hold longer-lived tokens.
- Revocation still works while the session row exists.
- Reading the logs needs host access. On these hosts that already implies access to the database and `JWT_SECRET`, so the practical risk comes from log shipping, backups and support bundles rather than from a host compromise.
- I keep the severity at Medium **because of the wider surface**.

**Codex's remediation:** agreed in direction.
- Redacting the logger is trivial and independent of the rest.
- Separating "session authentication" from "media capability in a URL" is the real fix. A short-lived token scoped to one resource, of the same shape as the existing attachment-session cookie, lets the query fallback be removed from `authenticateToken` without breaking playback.

**Why tests missed it:** no test asserts what is logged, and no test asserts that non-media routes refuse `?token=`.

---

## CORTEX-SEC-002: enabled session tracking can fail open on table detection

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Medium (retained)

**What the code does.**
- `validateSession` (`server/server.js:1073–1076`) returns `{ valid: true, session: null }`, labelled "Graceful degradation", in three cases:
  - `SESSION_TRACKING_ENABLED` is false;
  - `db.hasSessionTable` is absent;
  - `db.hasSessionTable()` returns false.
- `hasSessionTable()` (`server/database-sqlite.js:12428–12437`) turns any SQLite exception into `false`.
- An ordinary lookup error after the probe does deny (`:1100–1102`), so the problem is confined to the probe.

**Expected behaviour.** CLAUDE.md principle 5: "Fail closed — if a security control is unavailable … refuse to start rather than continue unprotected." The attack-vector table also says to "check session revocation before handlers run". **This violates an established rule.**

**History and rationale.**
- The pattern was introduced with session tracking itself, in `564bf00` (v1.18.0, 2025-12-23).
- At that point `user_sessions` was a new table, and the server also ran on the JSON-file backend, which has no session methods at all.
- The fallback was a **compatibility measure for that transition** that was never retired. It was not an architectural decision to fail open on infrastructure faults: nothing documents one.

**Qualification 1: on SQLite the probe-failure path alone is narrow.**
- The table is created at boot, so "missing" requires deliberate tampering.
- If SQLite is broken enough for a read of `sqlite_master` to throw, the next statements in `authenticateToken` also throw:
  - `getUserAccountStatus` at `:5571`;
  - `findUserById` at `:5586`.
- `jsonwebtoken` calls the callback synchronously, so a throw from either propagates to Express as a 500. That fail-closed outcome is accidental, not designed.
- The realistic window is a probe exception while other reads succeed. That is possible (a transient `SQLITE_BUSY` or `SQLITE_IOERR`) but rare.

**Qualification 2: the same bypass is broader than Codex reported.**
- When `USE_SQLITE` is not `true`, the server uses the JSON `Database` class (`server/server.js:2370, 4861`).
- That class has no `hasSessionTable`, `getUserAccountStatus`, `revokeAllUserSessions`, `revokeRefreshFamily` or `getSessionByTokenHash`.
- `USE_SQLITE` is **commented out** in `server/.env.example:32`.
- So a server set up from the example file starts with all of these silently skipped:
  - session revocation;
  - logout revocation;
  - the ban and disable check at authentication;
  - refresh-family revocation.
- `server/server.js` has 146 guards of the form `if (db.method)` / `db.method &&`, and several of them are security checks.
- This is recorded as A-02. The production servers set `USE_SQLITE=true` per `docs/DEPLOYMENT.md:277` (not inspected on the hosts), so A-02 is a deployment-configuration risk, not an observed production state.

**Codex's remediation:** agreed. Separate "explicitly disabled" from "unavailable":
- refuse to start when tracking is enabled but cannot be enforced;
- deny at request time if the probe fails.

I add that the JSON backend should be refused in production, or retired, as an owner decision.

**Why tests missed it:** every test server runs SQLite with a healthy table. No test injects a probe failure, and no test runs auth against the JSON backend.

---

## CORTEX-SEC-003: logout reports success after revocation errors

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Medium (retained)

**What the code does.** In `server/server.js:5875–5911`:
- `revokeSessionByToken` returns `false` on a thrown error (`:1117–1120`), the same value it returns for "not found".
- The refresh-family revocation's error is caught and logged (`:5903–5908`).
- Either way the route ends with `res.json({ success: true })`.

**Expected behaviour.** `docs/API.md:77` says logout "revokes the session server-side". The route's own comment (`:5900–5902`) says "'log out' has to mean the session is gone, not paused". **This contradicts the documented contract.**

**History.**
- The access-session half dates from `564bf00` (v1.18.0).
- The refresh-family `catch` from `1444543` (v2.75.0).
- Both follow the "log and carry on" style used throughout the route: the push cleanup above them is the same. **Incorrect error handling, not a design decision.**

**Qualification 1: the client cannot report a failure even if the server returns one.**
- `client/src/views/AuthProvider.jsx:446–452` ignores the HTTP status and always clears local state.
- A server-only fix therefore changes nothing a person sees.
- The fix needs both halves: the server returns a retryable error, and the client tells the person that signing out on the server did not complete. Local sign-out should still happen.

**Qualification 2: the three outcomes cannot currently be told apart.** `revokeSessionByToken` returns the same `false` for:
- tracking disabled;
- row not found;
- an exception.

The fix should separate them.

**Impact.**
- If the refresh family survives, the refresh token stays valid for up to 90 days. The device discards its own copy, so this matters only if the token was copied, which is exactly the case where someone signs out to cut off access.
- It requires a database write failure at that moment. Uncommon, but the person is told the opposite of the truth.

**Why tests missed it:** `tests/session-revocation.test.cjs:147` tests only the healthy path. No test injects a write failure.

---

## CORTEX-SEC-004: socket handshake defers remote peer standing checks

**Verdict:** AGREE · **Severity:** Medium (retained). Codex understates the scope.

**What the code does.**
- The WebSocket `auth` handler (`server/server.js:32070–32113`) checks:
  - the JWT;
  - `validateSession`;
  - the dead refresh families;
  - account status.
- It does **not** call `crossPortStandingWithdrawn`, which `authenticateToken` calls at `:5586`.
- The sweep (`:32446–32475`) checks standing every 60 s.

**Expected behaviour.**
- The code's own comment at `:32074`: "the socket asks the same questions the HTTP API does".
- CLAUDE.md requires revocation to reach the realtime layer ("Voice access is re-checked after the fact"; the CORTEX-COMM-008 rationale).
- **This is an internal inconsistency against a stated rule.**

**Codex's evidence needs one correction.** Codex says "immediate teardown in normal unpairing paths reduces exposure". For operator actions I found no such teardown:
- `PUT /api/admin/federation/nodes/:id` (status change, `:19954–19966`) neither revokes sessions nor closes sockets.
- `DELETE /api/admin/federation/nodes/:id` (`:19969–19981`) neither revokes sessions nor closes sockets.
- Teardown is lazy. It happens:
  - on the person's next REST request (`authenticateToken` revokes all their sessions);
  - at a refresh;
  - at the sweep.

**The sweep closes the socket but does not revoke the session** (`:32466–32474`). The client reconnects after 3 s (`client/src/hooks/useWebSocket.js`, `RECONNECT_DELAY_MS`), and because the handshake does not check standing, it is admitted again. So a cross-port user whose home node has been suspended:
- keeps a live socket for about 57 of every 60 seconds;
- does so for as long as their client avoids an ordinary REST request, until the access token expires;
- receives whatever the socket delivers in that time, such as new pings in their waves.

The stock client makes REST calls and would revoke itself quickly. A modified client need not.

**History.** `edbed94` (v2.105.2) added the sweep and socket revocation. The handshake was brought up to `validateSession` but not to standing. **An oversight.**

**Remediation, extending Codex's:**
1. Call `crossPortStandingWithdrawn(user)` in the handshake.
2. When the sweep finds standing withdrawn, revoke the sessions, as the REST path does, instead of only closing.
3. On a node's status leaving `active`, or on its deletion, eagerly revoke and disconnect that node's cross-port users.

**Why tests missed it.** `tests/session-revocation.test.cjs:181` ("unpairing a peer closes its users' sockets") asserts only that the sweep closes the socket. It never tries to reconnect with the same token. `tests/communities-federation.test.cjs:661` exercises REST only.

---

## CORTEX-SEC-005: device logout closes other devices' sockets

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Low (retained)

**What the code does.**
- Logout calls `disconnectUser(userId, 'Signed out')` (`server/server.js:5891`).
- That function closes every socket for the account, each with `auth_error` / `SESSION_REVOKED` (`:32370–32384`).

**This violates a rule written in the code.** The comment above `disconnectFamily` and `disconnectRevokedSessions` (`:32387–32392`) says device-scoped actions "cannot use `disconnectUser` — it would sign the caller out of the device they are sitting at". Both functions arrived in the same commit as the logout call (`edbed94`), so the logout call is an **oversight** in that commit.

**Qualification: the practical effect is milder than "closes other devices".** The client's `auth_error` handler (`client/src/hooks/useWebSocket.js:128–130`) only marks itself disconnected, then reconnects after 3 seconds. The other device's session is still valid, so it reconnects without signing out. What the person sees is a brief realtime gap, plus whatever events were broadcast in it, if reconnect catch-up does not cover them (I did not verify that).

**Remediation:** use `disconnectRevokedSessions(userId)` after revocation. That function is already written and tested for password change.

**Why tests missed it:** the logout test opens one socket. The two-socket test covers password change only.

---

## CORTEX-FED-001: an inbox receipt can make an unsuccessful retry look delivered

**Verdict:** AGREE · **Severity:** Medium (retained). A full analysis is in `02-REMEDIATION-PROPOSAL.md` §FED-001.

**What the code does.**
- `POST /api/federation/inbox` (`server/server.js:20803–21756`) runs these steps in order:
  1. `hasReceivedFederationMessage(id)` checks only whether a row exists (`database-sqlite.js:11410–11413`).
  2. `logFederationInbox` inserts `status='received'`.
  3. The `switch` over message types runs.
  4. `markFederationInboxProcessed` sets `status='processed'`.
- A throw in step 3 returns 500 and leaves the row at `received`.
- The sender's retry carries the same envelope id:
  - `sendPingToFederatedNodes` queues the same `fullPayload` (`:19390–19400`);
  - `processFederationQueue` resends it (`:32523`).
- On that retry the receiver finds the row and returns `{ success: true, duplicate: true }`.
- The sender marks the message delivered (`:32526`). **The message is lost permanently, with no error anywhere after the first log line.**

**Why receipt is recorded before processing.** It came in with the inbox in `44da0bb` (v1.13.0, 2025-12-12), where the comment calls it idempotency. I found no design record that justifies acknowledging an unprocessed message. **Incorrect error handling.**

**Additional facts I verified that bear on the fix:**
- **There is no `await` between the duplicate check and the "processed" mark.** The only asynchronous call inside the handler is a fire-and-forget relay at `:21265`. So within one process two deliveries of the same id cannot interleave. A row left at `received` means only one of two things: the handler threw, or the process died mid-handler. This makes "re-process when status is `received`" safe from concurrent double-processing.
- The schema already defines `status` values `received`, `processed` and `rejected` (`schema.sql:676–683`). `rejected` is never written.
- **Deduplication is keyed on `id` alone, not on `(source_node, id)`.** Some ids are predictable, such as `alert-subscribe-${Date.now()}` (`:13347`) and `new_ping-${ping.id}-${Date.now()}` (`:14929`). An allied server that guesses another's id could suppress that server's message. This is Low and is recorded as part of A-04.
- **Relays are fire-and-forget** (`:21263–21270`). A failed relay is logged and never queued. That is a separate delivery gap, A-04.

**Affected message types:**
- membership: `wave_invite`, `wave_member_left`, `wave_invite_withdrawn`, `wave_servers`;
- content: `wave_broadcast`, `new_ping`, `ping_edited`, `ping_deleted`;
- keys:
  - `wave_key_request`, `wave_key_request_relay`, `wave_key_request_settled`;
  - `wave_key_grant`, `wave_key_grant_relay`, `wave_key_rotated`;
  - `wave_encrypted`, `pings_reencrypted`, `e2ee_key_changed`;
- other: `user_profile` and the alert types.

**Consequences that matter beyond reliability:**
- If `wave_member_left` is lost, the wave's server still counts the person in the wave. It keeps sending their server new pings, and the rekey their departure should schedule (`:20920–20936`) never runs.
- If `ping_deleted` is lost, deleted content stays on the remote copy.
- If `wave_key_rotated` is lost, that server's people cannot read new pings. That is an availability problem, not a confidentiality one.

**Not affected:**
- Community bans and standing do not travel through this inbox. Standing is pulled through `/api/federation/cross-port/verify`.
- Removing a traveller uses its own endpoint (`/api/federation/wave-members/remove`).
- Invitation answers, backfill and key rotation also use separate endpoints.

**Why tests missed it.** The federation tests (`federation-signature`, `federation-groups`, `e2ee-*` and others) exercise healthy servers. None makes a receiving handler throw and then resends.

---

## CORTEX-SUP-001: dependency gate can report clean after a failed audit command

**Verdict:** AGREE · **Severity:** Medium (retained)

**What the code does.**
- `tools/audit-gate.mjs:31–36`: `out = err.stdout` on any throw, then `JSON.parse(out || '{}')`.
- If npm cannot be started (ENOENT), `err.stdout` is `undefined`. If npm fails while writing nothing to stdout, it is `''`. Both become `{}`, which has no `vulnerabilities` key, and the script prints "audit clean at moderate and above" and exits 0.
- A report of an unexpected shape, such as the old npm-6 `advisories` format, would also pass.
- Malformed JSON throws, and fails closed by accident.

**Expected behaviour.** The workflow comment (`ci.yml:126–131`) and CLAUDE.md ("`npm audit` at moderate … which excuses only listed advisories") describe a gate that fails unless it holds a real, clean report. **This violates the gate's stated intent.**

**History.** Introduced in `97f6f4e` (2026-10-31). The catch exists because "npm audit exits non-zero whenever it finds anything", which is a correct reason to read stdout from the error. Treating empty stdout as an empty report was an **oversight**.

**Severity note.**
- In CI, npm is always present, so the realistic trigger is a registry or network failure in which npm writes its error only to stderr.
- I did not verify which npm 10/11 failure modes do that. When npm writes a JSON `error` object to stdout, the gate already fails correctly (`:37–40`).
- The trigger is narrow and CI runs again on each of the three promotion PRs. But a security gate that reports a pass with no evidence is the class of defect this audit is about, so I keep Medium.

**Remediation:**
- require `metadata.vulnerabilities` and `metadata.dependencies` (or the equivalent npm-7+ fields) to be present;
- treat any spawn error (`err.code` / `err.signal`), or an empty stdout, as failure.

---

## CORTEX-ARCH-001: schema gate does not validate upgrades from historical schemas

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Medium (retained)

**What the code does.**
- `tools/generate-schema.mjs` builds from today's `schema.sql` plus the boot migrations.
- It then checks that `schema.sql` alone produces the same objects, comparing normalised SQL definitions (`:66–73`).
- That proves `schema.sql` is complete. Its header states this purpose accurately: it exists because fresh installs crashed.

**The overstatement is in CLAUDE.md, not in the tool.** CLAUDE.md, Database section: "a fresh install and a migrated one must end up identical — that is exactly what `--check` verifies". "A migrated one" there means today's schema plus migrations, not a v2.150 database upgraded. **This is a documentation claim the gate does not support.** In practice it could lead someone to treat a green CI as proof that an upgrade works.

**Qualification: compensating controls exist, but they are procedures, not tests.**
- Every migrating release is first booted against long-lived databases on dev, QA and port1. These began many versions ago and hold real data.
- A verified backup is required before any migration (CLAUDE.md release step 3, `tools/backup-release-db.sh`).
- So an upgrade defect is most likely caught before production and is recoverable when it is not. Neither control is a reproducible test, and neither covers a self-hosted install upgrading across many versions at once.

**Remediation:** agreed. Add populated historical fixtures, for example from `git show v2.150.0:server/schema.sql` as Codex did, and run them as a test, not as part of `generate-schema`. Also correct the CLAUDE.md sentence (an owner decision).

---

## CORTEX-QA-001: stale test comment misstates the schema gate

**Verdict:** AGREE · **Severity proposed: Informational (Codex: Low)**

`tests/communities-model.test.cjs:51–52` says the gate "compares object COUNTS". The tool compares normalised definitions. The comment dates from `73c057e` (v2.94.0); the comparison was already by definition before that. The comment says "CLAUDE.md records this", and CLAUDE.md no longer does. It has no runtime effect, and the assertions under it are explicit and correct, so I propose Informational. Fix it whenever that test is next edited.

---

## CORTEX-QUAL-001: multiple message processing implementations require coordinated fixes

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Informational (retained)

CLAUDE.md already records the drift between the copies: "Message processing exists in three copies that drift". This finding does not report anything new about the drift itself. **One qualification: the divergence has a concrete consequence that Codex did not establish.**
- The SQLite copy, the one production uses, allows `style` on `img` and keeps an author-supplied style (`database-sqlite.js:287, 307`). The `server.js` copy drops it.
- The client sanitizer (`client/src/utils/html.js`) uses DOMPurify's default HTML profile, which keeps arbitrary `style` attributes, and on any allowed element. I confirmed this by running the exact configuration under jsdom: `<img style="position:fixed;inset:0;width:100vw;height:100vh;z-index:99999">` survives unchanged.
- In encrypted waves no server sanitizer runs at all, and `renderMarkdown` does not escape raw HTML. So any participant can send any element that profile allows (divs, tables and so on) with any inline style.
- That allows a page-covering overlay, for example a fake "session expired" notice. Script execution is not possible.
- This contradicts CLAUDE.md's statement that "no new tags come off the wire". It is recorded as A-05, Low. I did not verify the visual effect in a browser: an ancestor with `transform` or `contain` would change how `position:fixed` behaves.

---

## CORTEX-QUAL-002: duplicate style key overrides swipe settling

**Verdict:** AGREE · **Severity:** Low (retained)

`client/src/components/messages/Message.jsx:277` sets `transition: swipe.settling ? 'transform 180ms ease-out' : undefined`, and `:306` sets `transition: 'background 0.1s ease'` in the same object literal. The later key wins, so the settle animation never runs and the message snaps back. Vite warns about this at build time. Codex's build log shows the warning, and our own builds have shown it since `e04f20bd`. **Nobody acted on a warning visible on every build.** That is a process lesson, recorded in `04-DEVELOPMENT-PROCESS-RECOMMENDATIONS.md`.

---

## CORTEX-AI-001: large startup instruction file includes extensive version history

**Verdict:** AGREE WITH QUALIFICATIONS · **Severity:** Informational (retained)

The sizes are correct: `CLAUDE.md` is 52,200 bytes, 498 lines and 7,398 words. It contains 117 version references, and its four largest sections (Tabletop, Federation, Communities, E2EE) total 21.4 KB. The qualifications concern Codex's token arithmetic and loading assumptions, which `03-MEMORY-OPTIMIZATION-RESPONSE.md` covers.
