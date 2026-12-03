# Security audit

## Phase 3 trust, session and failure analysis

### CORTEX-SEC-004 — Socket handshake defers remote peer standing checks

**Medium · Confirmed by source inspection · WebSocket authentication.** REST checks current home standing before continuing (server/server.js:5586–5598). The socket handshake at server/server.js:32072–32118 instead checks JWT validity, session and moderation, then registers the socket and sends auth success. The sweep checks home standing later (32445–32475), every 60 seconds by default. Immediate teardown in normal unpairing paths reduces exposure. When a still-valid session survives standing withdrawal, its socket admission can precede that check. Actual receipt of sensitive data in the interval remains unverified. The current requirement is parity between live and HTTP authorization. Relevant historical fix is edbed94. Apply the same standing check before registering the socket and retain periodic checks. Medium complexity. Test initial socket admission with locally withdrawn standing independently of eager disconnection and session revocation.

### CORTEX-FED-001 — An inbox receipt can make an unsuccessful retry look delivered

**Medium · Confirmed by source inspection · Federation reliability.** server/server.js:20814–20820 acknowledges any prior receipt as a duplicate and records receipts before dispatch. server/database-sqlite.js:11410–11428 distinguishes received and processed statuses on write, but checks only row existence. A dispatch failure returns 500 (server/server.js:21750–21755). A later retry can receive success from the receipt row, and the sender marks it delivered on HTTP success (32490–32520). The initial idempotency pattern is in 44da0bb. This violates the queue's retry intent and can silently lose delivery after a receiver failure. No particular moderation or message loss incident was verified. Track processing state explicitly, commit effect and durable completion together wherever possible, and make retries of failed or interrupted work safe. Medium to high complexity given partial writes and external effects. Verify with injected receiver persistence failure, retry, and successful duplicate suppression. No request recipe was executed.

### CORTEX-SEC-005 — Device logout closes other devices' sockets

**Low · Confirmed by source inspection · Session availability.** Logout's successful revocation branch at server/server.js:5886–5894 calls disconnectUser, which closes every socket in the account's set (32370–32384). The available selective helpers at 32396–32433 distinguish session or family. Other devices' tokens can remain valid while their sockets are closed with a revocation signal. Client reconnection and sign-out consequences remain unverified. Relevant change edbed94. Use session- or family-scoped teardown and preserve legitimate account-wide moderation. Low complexity. Verify two independent logins and assert the unaffected device keeps both its socket and REST access.

### Failure behavior matrix

| Boundary | Observed outcome | Classification |
| --- | --- | --- |
| REST JWT verification and healthy session lookup | Invalid or expired JWT denied, absent/revoked row denied, ordinary session lookup errors denied | Source-confirmed fail-closed on sampled path |
| Session table discovery | Missing table or failed discovery can skip revocation enforcement for REST and socket handshake/sweep | CORTEX-SEC-002, severity retained |
| Logout persistence | Revocation can fail while response remains successful | CORTEX-SEC-003, severity retained |
| Refresh | Rejects missing user, revoked record and known expiry. Rereads after the cross-port await and implements an unconfirmed swap resend | Source-confirmed structure. Concurrent rotation and malformed date values unverified |
| Cross-port standing | Missing/inactive pairing and explicit home denial withdraw standing. Protocol, timeout or parse failure can use a prior verification within the documented seven-day grace. No prior verification yields stale on that path. | Intentional availability policy in server/server.js:5990–6081. Actual retries and cache expiry unexecuted |
| Inbound federation custody | Unknown or inactive peer, invalid signature and stale signed date denied in shared middleware. Prior receipt can mask processing failure. | Shared guard sampled. CORTEX-FED-001 concerns completion, not peer authentication |
| Media tokens | Wrong key or corrupt stored token yields null in server/lib/media-token-crypto.js | Offline unit verification. Caller coverage remains open |
| Missing LiveKit setup | Sampled Community voice route returns 503 | Source-confirmed. Active grants and external failures remain open |

SSRF, remote identity across all routes, remote bans, private resource access, asynchronous rollback and cache invalidation were not exhaustively evaluated.

## Phase 2 · CORTEX-SEC-001

Medium severity retained. The middleware is registered on five legacy write routes at `server/server.js:29112,29162,29177,29205,29240`. The warning runs after authentication and ahead of the endpoint handlers without an environment guard. Git history locates the warning text at `5f28c45`, preceding query-token support at `c21af7a`. This establishes intersecting changes, with no inference of intent.

Supported clients still place a session credential in Jellyfin request URLs (`client/src/components/media/JellyfinEmbed.jsx:55`). Plex HLS constructs URL credentials at `server/lib/media-proxy.js:130`. Treat this finding as a compatibility concern when narrowing query authentication. Calendar-feed and password-reset URL tokens are different credentials with separate scope. These URL constructions identify handling and logging surfaces. They do not establish collection. The sampled request-metadata functions at `server/server.js:1371–1387` collect IP and user agent, without URL or authorization fields.

The documented PM2 setup collects API output (`docs/DEPLOYMENT.md:417–432,763–769`). The checked-in Nginx template contains no access-log redaction directives. Inherited log formats, external collectors, retention and deployment-specific overrides are unknown. For refresh-capable clients, access JWTs default to 60 minutes with a policy bound of 5 minutes through 24 hours (`server/server.js:163,180,292–325`). Older clients use the requested session duration. Revocation normally constrains use when the session row is available. No credentials, deployed logs or production systems were accessed.

## CORTEX-SEC-002 — Enabled session tracking can fail open on table detection

**Medium · Confirmed by inspection · Authentication.** `server/server.js:380,1073–1098` defaults tracking to enabled but treats a missing table or helper as valid with no session. `server/database-sqlite.js:12428–12437` also reports false upon a SQLite exception in the table probe. The ordinary session-row lookup has a separate fail-closed catch. The fallback appears in `564bf00`. This conflicts with the fail-closed and revocation requirements at `CLAUDE.md:135–152`. If a running server reaches the probe failure, a cryptographically valid JWT can pass without the session-table revocation check. Startup reachability under schema corruption and production occurrence remain unverified. Separate intentionally disabled compatibility mode from infrastructure failure. Fail startup or return an unavailable response when enabled tracking cannot be enforced. Medium complexity given REST, WebSocket and older-client handling. Verify with a mocked table-probe failure and normal revoked-session assertions.

## CORTEX-SEC-003 — Logout reports success after revocation errors

**Medium · Confirmed by inspection · Session lifecycle.** `server/server.js:1103–1121,5875–5911` lets access-session revocation return false on failure and catches refresh-family revocation errors, then sends a success response. The documented logout contract at `docs/API.md:71–77` promises server-side revocation. Under a partial failure the access credential or refresh family can survive the reported sign-out. Production occurrences and simultaneous failure of both writes were not established. Introducing commit remains open. Return a retryable error for failed server-side revocation, distinguish idempotent already-revoked outcomes, and coordinate revocation and socket cleanup. Medium complexity. Test injected persistence failures and repeated logout, with coverage for cookie clearing and socket state.

## Additional boundary sampling

The federation middleware at `server/server.js:19014–19095` checks federation enablement, known peer and allowed status, body digest for body-bearing objects, peer signatures and a five-minute freshness interval. Replay handling downstream and alternative entry points remain open. The Community voice token route at `server/server.js:31203–31265` requires authentication, a visible channel and connect capability, then issues a ten-minute, room-scoped LiveKit grant. Already-issued grant revocation and direct calls were outside this sample. The Community evaluator's database-level authorization and model suites passed, including bans and withdrawn remote standing. HTTP, WebSocket and federation coverage remains separate.

## CORTEX-SEC-001 — Session credentials can enter legacy endpoint logs

**Medium · Confirmed by source inspection · HTTP authentication and logging**

`server/server.js:5541–5557` accepts a regular session JWT from the query when the header is absent. `server/server.js:29102–29113` logs the unredacted original URL after the authentication middleware on a legacy message route. The API contract at `docs/API.md:58–70` specifies bearer headers. `CLAUDE.md:145–152` prohibits credential logging. The checked Git history identifies `c21af7a` for the query-token fallback, but the introducing commit for the combined behavior remains unverified.

A valid session can be exposed to parties with access to application logs until expiry or revocation. Scope depends on how callers authenticate, which legacy routes are used, and who can read logs. The source confirms the logging path. Production usage, log contents and exposure were not investigated.

**Remediation.** Log route templates and allowlisted metadata, redact sensitive query fields in application and proxy layers, and restrict any required URL credentials to specific short-lived media capabilities. Complexity is medium because older clients may rely on query authentication. Verify header-authenticated legacy requests, supported media playback, and credential-free logs using redaction unit tests. Exploit reproduction is outside this audit.

## Controls sampled

`server/server.js:5541–5598` performs JWT verification, session validation, moderation and remote-standing checks. `server/server.js:5261–5297` applies a wave access test to attachments and denies tombstoned paths while preserving documented public and legacy behavior. `server/lib/communities/authorize.js:172–230` checks resource ownership, version, remote standing, bans and membership and denies evaluation errors. These are verified source properties of the sampled paths. Coverage of all callers and alternate entrances remains open.
