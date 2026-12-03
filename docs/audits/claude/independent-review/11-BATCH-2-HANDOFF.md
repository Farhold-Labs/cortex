# 11 — Batch 2 handoff: authentication and session integrity

**For Codex's independent verification.** Batch 2 implements the coordinated fix for the authorised findings:

| Finding | Severity (01) | Summary |
|---|---|---|
| **CORTEX-SEC-002** | Medium | A session check that couldn't be made admitted the request |
| **CORTEX-SEC-007** | Medium (when so configured) | The JSON storage ran with no revocation, logout or ban enforcement |
| **CORTEX-SEC-004** | Medium | The socket handshake skipped cross-port standing (with A-03: the sweep closed without revoking, and node suspension tore nothing down) |
| **CORTEX-SEC-003** | Medium | Logout answered success after revocation errors (with A-07: the client ignored the answer) |
| **CORTEX-SEC-005** | Low | Logging out one device closed every device's socket |

**One related defect was found and fixed:** "sign out other devices" and single-session revocation left those devices' refresh tokens working. It is fixed because SEC-003's remedy depends on it; see §4.6.

**One related defect was found and not fixed:** admin force-logout. It is left as an owner decision; see §9.

**Status: implemented and verified locally by Claude.**
- Nothing here is independently verified.
- The version stays 2.179.1, unreleased.
- Nothing was pushed, merged or deployed.

## 1. Baseline and branch

- **Accepted baseline:**
  - commit `6ebf8f8c7450b18c770d4fcece8fac501de776f8` on `fix/audit-batch-1`;
  - Batch 1 was accepted by the owner on 2026-12-03, recorded in `05-REMEDIATION-LEDGER.md`, commit `c49f139`.
- **Branch:** `fix/audit-batch-2`, created from `6ebf8f8` with no rebase, reset or amend. Each Batch 2 commit has the previous one as its parent.
- **Preserved:**
  - the `client/ios/App/CapApp-SPM/Package.swift` modification: unstaged, blob `8e1a3673…`, unchanged;
  - the four Codex verification reports: untracked, unchanged;
  - `CLAUDE.md`;
  - memory;
  - every earlier handoff and audit report.

## 2. Authentication and session model (as found, and as now intended)

### Credentials

| Credential | Where | Lifetime | Revocable by |
|---|---|---|---|
| **Access token** (JWT, `userId`, `jti`, optional `fam`, `rt`, `rep`) | `Authorization: Bearer`, or `?token=` (legacy and media URLs; batch 4) | 60 min for refresh-capable clients (policy: 5 min to 24 h); the requested duration for legacy clients | its `user_sessions` row (`revoked`), while tracking is on |
| **Refresh token** (opaque, hashed in `refresh_tokens`, grouped by `family_id`) | the client's storage | 90-day sliding window with an absolute cap | `revoked_at` on its row; revoking the family ends the login |
| **Session row** (`user_sessions`) | one per access token, with `family_id` | as the token | `revoked = 1` |
| **Step-up token** (JWT, `purpose: step-up`) | `X-Step-Up-Token` | `stepUpMinutes` | not revocable; short-lived, and only meaningful with a valid session |

**A login is a refresh family.** One device's sign-in is one family. Rotation adds tokens to the family and access sessions to its rows. Legacy and "this session only" logins have no family.

### Lifecycle and the controls on each path

| Path | Code | Checks, in order (after Batch 2) |
|---|---|---|
| **Issue** (login, register, MFA, cross-port exchange, renew, reauth) | `issueAuthCredentials` (`server.js:300`), `createSession` (`:1042`) | Every completed authentication goes through `issueAuthCredentials` (a CLAUDE.md rule) |
| **REST request** | `authenticateToken` (`:5628`) | <ol><li>JWT signature and expiry</li><li>`validateSession`: row present, not revoked, not expired; a lookup failure gives **503**</li><li>dead family</li><li>account disabled or banned (403)</li><li>account exists (**new**)</li><li>cross-port standing; withdrawn means **revoke the sessions and refresh tokens**, close the sockets, and answer 401</li></ol> |
| **WebSocket admission** | handshake (`:32250`) | <ol><li>JWT</li><li>`validateSession`: unavailable gives `auth_error SESSION_CHECK_UNAVAILABLE` and close 1013 (**new**)</li><li>dead family</li><li>account exists (**new**)</li><li>disabled or banned</li><li>**cross-port standing (new)**</li><li>then register</li></ol> |
| **Existing connections** | sweep (`:32685`, every 60 s) | <ol><li>account exists</li><li>disabled or banned</li><li>standing, where withdrawn now also **revokes**</li><li>per socket, `validateSession` (fail closed)</li></ol> |
| **Refresh** | `/api/auth/token/refresh` (`:6269`) | <ol><li>record found, not revoked, not expired</li><li>account exists</li><li>disabled or banned: revoke the family</li><li>cross-port: `verifyCrossPortStanding`, the remote check with **offline grace**; anything not ok revokes the family and sessions</li><li>the swap handshake and reuse detection</li></ol> Unchanged |
| **Logout** | `/api/auth/logout` (`:5969`) | One transaction (`revokeLogin`, `database-sqlite.js:12415`): the access session, the family's access sessions and the family's refresh tokens. Failure gives **503 `LOGOUT_INCOMPLETE`**, with nothing changed. Then **this login's sockets only** (`disconnectLogin`, `:32633`) |
| **Sign out other devices** | `/sessions/revoke-all` (`:6690`), `/sessions/:id/revoke` (`:6644`) | Step-up required. Now one transaction each, revoking the other devices' **refresh tokens** too (§4.6). Their sockets close at once |
| **Password change** | `/api/profile/password` | Other refresh tokens and sessions are revoked and their sockets closed. Unchanged |
| **Admin: ban or disable** | `/api/admin/users/:id/ban`, `/disable` | `revokeAllUserSessions` and `disconnectUser`. Families are refused at the next refresh (account status). Unchanged |
| **Admin: force-logout** | `:18116` | **Revokes nothing.** It sets the status to offline and says so in its response. Not changed (§9) |
| **Peer suspended or blocked** | `PUT /api/admin/federation/nodes/:id` (`:20100`) | If the status leaves `active`, **revoke and disconnect every cross-port account from that node (new)** |
| **Peer deleted** | `DELETE /api/admin/federation/nodes/:id` (`:20135`) | The same (**new**) |
| **Account deleted** | `deleteUserAccount` | Its session rows are deleted, so REST and the socket are denied. The new missing-account checks are a second line |

### Cross-port standing

There are two questions, deliberately different:
- **`crossPortStandingWithdrawn` (`:6131`)** is local only. It asks:
  - whether the person has a home node;
  - whether the node is still a peer;
  - whether the node's status is `active`.

  These are explicit operator acts, which take effect at once. **It now gates REST, socket admission, the sweep and the admin routes alike.**
- **`verifyCrossPortStanding` (`:6178`)** asks the home node, at refresh and renew:
  - **Answers:**
    - a clear "no" from the home node is authoritative;
    - an unreachable node is tolerated for 7 days since the last "yes" (`CROSS_PORT_OFFLINE_GRACE_MS`), re-asked at most hourly.
  - **Remote bans:** learned here, at the person's next refresh (at most about an access-token lifetime). There is no push from the home node; that would be a protocol feature, outside Batch 2.
  - **Unchanged.** The test in §6 confirms the grace still applies.

### Caches

| Cache | What it holds | How it is handled |
|---|---|---|
| `deadRefreshFamilies` | logins ended for reuse | in memory; checked by REST and the handshake |
| `settledHandshakes` | handshake confirmations | in memory; idempotent |
| Standing | not cached | read from `federation_nodes` on each check |
| `cross_port_verified_at` | the home node's last "yes" | the only standing cache; used by the remote check only |

### Storage backends

| Backend | Session revocation | Refresh tokens | Ban check at authentication | Status after Batch 2 |
|---|---|---|---|---|
| **SQLite** (`USE_SQLITE=true`) | yes | yes | yes | **The supported backend; required** |
| **SQLite, `SESSION_TRACKING_ENABLED=false`** | no: access tokens are valid until they expire | yes | yes | An explicit choice; a warning at boot and `SESSIONS=❌` in the banner |
| **JSON** (legacy, v1.x) | no | no | no | **Refused by default.** Starts only with `ALLOW_INSECURE_JSON_STORAGE=true` **and** `SESSION_TRACKING_ENABLED=false`. The banner shows `STORAGE=⚠️ JSON (insecure)`, and logout answers `revoked: false` |

**Evidence on JSON users.** In a sandbox on the baseline, the JSON storage:
- started, and reported `SESSIONS=✅`;
- answered logout with `{"success":true}`;
- kept accepting the "signed-out" token;
- failed `GET /api/waves` with 500 for a fresh account;
- logged `db.getAllAlerts is not a function` at boot.

Other facts about it:
- Every test suite and the deployment docs (`DEPLOYMENT.md:277`, `README.md:258`) use SQLite.
- Nothing migrates JSON data to SQLite.

**It has no evident functioning users.** Its data is **not touched**: the refusal happens before the JSON storage is even constructed, so it creates no files (tested). Removing it is an owner decision (§9).

## 3. Failure-handling semantics

| Situation | REST | Socket | Client effect |
|---|---|---|---|
| Session store unreadable, or lookup throws (tracking on) | **503 `SESSION_CHECK_UNAVAILABLE`** (previously a 401 with no code, or a silent 200 if the table probe failed) | `auth_error` with the same code, close **1013** | `useAPI` treats 503 as an ordinary error, not a sign-out. The socket retries after 3 s |
| Revoked, unknown or expired session | 401, as before | `auth_error SESSION_REVOKED`, 1008 | As before |
| Account missing | **401 `SESSION_REVOKED`** (previously admitted to the route) | `auth_error SESSION_REVOKED` (previously admitted) | Signs out |
| Cross-port standing withdrawn | 401 `SESSION_REVOKED`; **the login is revoked** | refused, and **revoked** | Signs out; signing in again works once the node is active |
| Home node unreachable | Not checked on REST or socket (local check only). At refresh: OK within 7 days of the last "yes", refused after | admitted | Unchanged |
| Logout revocation fails | **503 `LOGOUT_INCOMPLETE`**; the transaction is rolled back, nothing changed, the sockets stay | — | The client clears its credentials and shows the notice |
| Logout with an already-revoked token | 401 (`authenticateToken`) | — | Read as "already ended"; no notice |
| Logout during a session-store outage | 503 `SESSION_CHECK_UNAVAILABLE` | — | The client clears its credentials and shows the notice |
| Boot with tracking on and no usable session table | **exit 1**, with a FATAL message naming the setting | | |
| Boot without `USE_SQLITE=true` | **exit 1**, before any storage is created | | |

**How the client reads a logout answer** (`client/src/utils/logoutResult.js`):

| Outcome | Answers |
|---|---|
| **Confirmed** | 2xx, unless it says `revoked: false`; a 401 other than `TOKEN_EXPIRED`; a 403 `ACCOUNT_DISABLED` or `ACCOUNT_BANNED` |
| **Unconfirmed** | everything else: 503, other errors, no answer, a 401 `TOKEN_EXPIRED` (its refresh family may still be alive), or `revoked: false` |

On unconfirmed, the sign-in screen shows:

> You're signed out on this device, but the server didn't confirm that this session ended. To be sure, sign in again and use Settings → Security → Active sessions → Logout all other devices.

That advice is only true because of §4.6.

**Retries.**
- A 503 `LOGOUT_INCOMPLETE` leaves the login whole, so the same token can retry. The client clears its token anyway; the person's remedy is the "other devices" control.
- The client does not retry automatically. That is a deliberate minimal change.

## 4. Implementation decisions

### 4.1 SEC-002
- **Removed the request-time probe** from:
  - `validateSession` (`:1086`);
  - `createSession` (`:1042`);
  - `revokeSessionByToken` (`:1117`).
- **Behaviour now:**
  - Only `SESSION_TRACKING_ENABLED=false` skips the check. It answers `{ valid: true, tracked: false }`.
  - Any exception gives `{ valid: false, unavailable: true }`.
  - A missing method (the JSON storage) also throws, so it fails closed. That is tested as a second line.
- **Boot check** (`:4922`): with SQLite and tracking on, `hasSessionTable()` must be `true`, or the process exits.
- **Kept as it was:** `hasSessionTable()` itself still turns errors into `false`. Its other callers are data export and account deletion; the boot check treats `false` as a refusal.

### 4.2 SEC-007
- **Two refusals before `new Database()`** (`:4893`): a missing `USE_SQLITE=true` refuses, and so does the JSON opt-in while tracking is on.
- **Visibility:** a boot warning and a `STORAGE=` field in the banner.
- **`server/.env.example` now sets `USE_SQLITE=true`** and documents the opt-in.
- **Not removed:** the JSON storage itself. That needs owner approval.

### 4.3 SEC-004
- **`revokeCrossPortLogins(userId)` (`:6150`):** revokes the person's access sessions and refresh tokens (`cross-port-withdrawn`). Errors are logged and never decide the refusal.
- **REST:** keeps its order, now with the account-exists check and the shared revocation helper.
- **Handshake:** the account-exists check, then standing, then `userId` is assigned and the socket registered.
- **Sweep:** revokes as well as closing.
- **Admin routes:** `endCrossPortLoginsForNode` (`:6162`) runs on a status change *away from* `active`, and on delete. `getCrossPortUserIdsByHomeNode` is new (`database-sqlite.js:10741`).
- **Consequence:** restoring a node does not revive old logins; its people sign in again. 02-REMEDIATION-PROPOSAL accepted this, and the existing federation test already expected it.
- **Offline grace:** untouched.

### 4.4 SEC-003
- **`DatabaseSQLite.revokeLogin`** (`database-sqlite.js:12415`) is one better-sqlite3 transaction. It also revokes the family's other access sessions, so an older, not-yet-retired access token of the same login dies too.
- **The response** carries `revoked` and `sessionTracking`.
- **Client** (`AuthProvider.jsx`):
  - `logout` reads the answer through `signOutOnServer`;
  - it sets `logoutNotice`, which `LoginScreen.jsx` shows with `role="status"` and a dismiss button;
  - signing in clears the notice.
- **Native apps:** they load the deployed client, so a server deploy reaches them. No native code changed.

### 4.5 SEC-005
- **`disconnectLogin(userId, { token, familyId })` closes only the sockets** opened with this token, or with a token of this family. Sockets with other invalid sessions are left to the sweep.
- **Unchanged:** account-wide teardown (ban, disable, password change, reuse detection) still uses its existing helpers.

### 4.6 Related defect fixed: signing other devices out left their refresh tokens alive
- **Found while checking the SEC-003 remedy.** `/sessions/revoke-all` and `/sessions/:id/revoke` revoked access sessions only. The client treats a 401 with no code as rotatable, so the "signed out" device refreshed and was back within a request. The same held for anyone holding a copy of its refresh token. Proven on the baseline (§6).
- **The fix:**
  - `revokeOtherLogins` revokes every access session except the current one, and every refresh token outside the current family, in one transaction;
  - `revokeLoginBySession` revokes that session and, when its family isn't the caller's own, the family's sessions and refresh tokens; the socket then closes at once;
  - `getSessionsByUser` now also returns `familyId`.
- **Why fix it in Batch 2:** it is within the authorised session model ("Device-specific sessions", "Session revocation"), and SEC-003's user-facing remedy depends on it. **The owner may prefer to track it separately.** Proposed ID: **CORTEX-SEC-009** (Medium).

## 5. Affected files

| File | Change |
|---|---|
| `server/server.js` | Boot checks; the session helpers; `sessionCheckUnavailable`; `authenticateToken`; `revokeCrossPortLogins` and `endCrossPortLoginsForNode`; the logout, `revoke-all` and `:id/revoke` routes; the two federation-node routes; the handshake; the sweep; `disconnectLogin`; the banner |
| `server/database-sqlite.js` | `revokeLogin`, `revokeOtherLogins`, `revokeLoginBySession`, `getCrossPortUserIdsByHomeNode`; `familyId` in `getSessionsByUser` |
| `server/.env.example` | `USE_SQLITE=true`; the opt-in and tracking documentation |
| `client/src/utils/logoutResult.js` | new: the answer rule and `signOutOnServer` |
| `client/src/views/AuthProvider.jsx` | logout reads the answer; `logoutNotice` and `dismissLogoutNotice` |
| `client/src/views/LoginScreen.jsx` | shows the notice |
| `tests/auth-session-integrity.test.cjs` | new, 35 cases |
| `tests/client-logout-result.test.cjs` | new, 10 cases |
| `docs/API.md` | the logout contract, the new codes, the environment table |
| `CHANGELOG.md`, `05-REMEDIATION-LEDGER.md`, this file | records |

**Not touched:**
- the media-token code and URL authentication (`?token=`);
- the message sanitiser;
- federation inbox and relays (FED-001 and FED-002);
- dependencies, the version and `CLAUDE.md`.

## 6. Tests and counterfactual evidence

**How the tests run.** Every server test starts a disposable copy of the server, on synthetic accounts in a throwaway SQLite (or JSON) store under the OS temp directory:
- the accounts are `admin`, `local`, `multi`, `guest` (cross-port) and `ghost`;
- the peer `their.node` has the address `http://127.0.0.1:9`, which refuses connections at once;
- a generated federation identity is seeded.

**Fault injection** is appended to the copy only, never the repository. It wraps named database methods to throw while a file of that name exists. Other faults are made by real means:
- renaming `user_sessions` at runtime;
- deleting a user row with foreign keys off;
- changing a node's status in the database;
- patching the copy's `hasSessionTable` to return `false`.

**Counterfactuals.** Each one strips exactly one fix from the copy:
- the replaced code is quoted verbatim from `6ebf8f8` in `STRIP`;
- the swap fails loudly if the current text no longer matches;
- the client counterfactual does the same to `AuthProvider` through an esbuild plugin.

**`tests/auth-session-integrity.test.cjs` (35):**

| Finding | Fixed behaviour asserted | Counterfactual shows (fix stripped) |
|---|---|---|
| SEC-002 | Session table renamed at runtime: a revoked token and a live token both get 503, and the socket gets `SESSION_CHECK_UNAVAILABLE`. After restoring, live gives 200 and revoked gives 401. A lookup fault gives 503 and socket close 1013, then recovers. No usable table at boot gives exit 1. `SESSION_TRACKING_ENABLED=false` starts, is visible in the banner, and logout still revokes the refresh family | Probe restored: the **revoked token gets 200** and the socket is admitted. Boot check, probes and old logout restored: the server **starts**, and a signed-out token still works |
| SEC-007 | No `USE_SQLITE`: exit 1, and the data directory stays empty. The opt-in alone: exit 1. Opt-in plus tracking off: starts, banner says insecure, logout `revoked: false`. With the refusal stripped, the store still denies (503) | Refusals, probes and old logout restored: the server starts with **`SESSIONS=✅`**, logout answers 200, and **the token still authenticates** |
| SEC-004 | Node suspended in the database: three socket attempts are all refused, and the login is ended (REST 401 after the node is restored; signing in again works). The sweep revokes: after restoring, REST, refresh and socket are all refused. Admin suspend and admin delete each close the guest's socket within 2.5 s with the sweep at 10 min, revoke the refresh token, and leave the local user untouched. Restore lets people sign in again. A missing account's socket is refused. **Permitted:** with the home node unreachable and the last "yes" 2 h ago, the socket is admitted, refresh gives 200, and the sweep leaves it; at 8 days, refresh gives 401 (the existing policy) | Handshake check stripped: **every reconnect is admitted**. Sweep revoke stripped: **the same token gets 200** after the node is restored. Admin teardown stripped: the socket **stays open**. Account check stripped: **admitted** |
| SEC-003 | A fault in `revokeRefreshFamily` or `revokeSessionByTokenHash` gives 503 `LOGOUT_INCOMPLETE`; the access token still gives 200, the family is untouched (no half-revocation), and a retry gives 200 with `revoked: true`, then the token gets 401 and refresh gets 401. A normal logout closes the socket, refresh gets 401, reconnect is refused, and a repeat logout gets 401. Store down: 503, nothing revoked | Old logout: **200 while refresh still mints tokens**, and **200 while the access token still works** |
| SEC-005 | A logs out: A's socket closes; B's socket is still open after 4 s (past two sweeps); B's REST and refresh give 200; A can't reconnect or refresh. A ban still closes both devices | `disconnectUser` restored: **B's socket closes** |
| §4.6 | "Logout all other devices": B's socket closes and **B's refresh gets 401**; A's REST and refresh give 200. Single revoke: B's socket closes within 2 s with the sweep at 10 min, and B's refresh gets 401; A is unaffected | Old routes: **B refreshes back in (200)**, and after a single revoke B's socket stays open |

**`tests/client-logout-result.test.cjs` (10):**
- **The answer rule:** 13 answers, plus `signOutOnServer` with a 200, a 503, a network error, an HTML (non-JSON) answer and no token.
- **The real `AuthProvider`**, bundled and run in jsdom against a fake server, for 200, 503, 401 and a network error:
  - credentials are always cleared from state and storage;
  - the notice appears exactly for the 503 and the network error.
- **Counterfactual** (baseline logout block): for a 503 or a network error, the person is signed out **with no notice**.

**The same scenarios run on the unmodified baseline tree.** Method:
- `git archive 6ebf8f8`, plus the two new test files and `logoutResult.js`;
- counterfactual tests skipped (`--test-skip-pattern=counterfactual`).

Result: **exit 1, 32 tests, 8 pass, 24 fail.**
- **19 failures are behavioural:**
  - a revoked token got 200 and the socket was admitted;
  - the server started instead of refusing (three cases);
  - a suspended node's user was admitted, and restoring the node revived a token (200);
  - admin suspend and delete left the socket open; a restored node's old login worked;
  - a missing account was admitted;
  - logout gave 200 instead of 503 (two cases);
  - B's socket was closed;
  - B refreshed back in after "other devices";
  - a single revoke left B's socket open;
  - the client showed no notice for a 503 or a network error.
- **2 failures are deliberate semantics changes.** The baseline denied, but with a 401 where 503 is now expected (lookup fault; store down during logout).
- **4 failures are interface-only:**
  - a new warning line;
  - a new banner field;
  - a counterfactual patch hook;
  - the new `revoked` field.
- **8 pass, as expected:**
  - offline grace (unchanged);
  - ban closes all devices (unchanged);
  - the rule unit tests and the client's non-notice cases (the copied utility, and outcomes that the old client also produced).

## 7. Commands executed and results

All on the development machine (Node v24.12.0) unless noted, with synthetic data only. No real logs, accounts or databases were read.

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | JSON storage boot probe in a sandbox copy at the baseline (`env -i … node server.js`, register, login, logout and a request through curl) | — | `SESSIONS=✅`; logout `{"success":true}`; the token still authenticated (the route answered 500, not 401) |
| 2 | `node --test tests/session-revocation.test.cjs` (after the server changes) | 0 | 6/6 |
| 3 | `timeout 580 node --test --test-concurrency=1 tests/auth-session-integrity.test.cjs` | 0 | **35/35** (132 s) |
| 4 | `timeout 80 node --test --test-timeout=30000 tests/client-logout-result.test.cjs` | 0 | **10/10** |
| 5 | Baseline tree (see §6): `node --test --test-concurrency=1 --test-skip-pattern=counterfactual` on both new files | 1 | 32 tests: 8 pass, 24 fail, as classified in §6 |
| 6 | `npm test` (all `tests/*.test.cjs`) | 0 | **1090/1090** pass, 0 skipped |
| 7 | `node tools/generate-schema.mjs --check` | 0 | up to date, 359 objects (no schema change) |
| 8 | `cd client && npx vite build --outDir <scratch> --emptyOutDir` (the live `client/dist` was not touched) | 0 | built; only the usual chunk-size notice |
| 9 | **Isolated:** `docker run --rm --pull=never --network none --user 1000:1000 -e HOME=/tmp -v <snapshot>:/w:ro -v server/node_modules:…:ro -v client/node_modules:…:ro -w /w node:24-trixie-slim sh -c 'ls /sys/class/net; node -v; node --test tests/*.test.cjs'` | **0** | 2026-12-03T15:13:21Z; interfaces: `lo` only; Node v24.23.0; **1074 tests, 1065 pass, 0 fail, 9 skipped**. The skips are environmental: ffmpeg (3), gawk (2), gpg/zstd (4). All 35 Batch 2 server tests and the client tests ran and passed |

**Earlier attempts, recorded as they happened:**
- **The first full run of file 3:** 3 failures, all in the tests themselves:
  - a probe used a route that reads the session table itself;
  - a counterfactual needed the probe restored as well;
  - the grace test needed a server identity, without which the standing check stops before asking.
- **File 4 hung twice:** jsdom has no `MessageChannel`, and esbuild's service kept Node alive. Both are fixed in the test; it now exits on its own in about 3.5 s.
- **The first Docker run failed to start (exit 125):** the read-only snapshot lacked the `node_modules` mount points.
- **The second Docker run gave exit 1, with 167 failures.** 161 of them were `ENOENT: mkdir '/w/server/data'`: `database-sqlite.js` creates that git-ignored directory at import, and the read-only snapshot didn't have it. Run 9 adds the empty directory, as the 1C snapshot had.

## 8. Compatibility

**Deployment prerequisite.** Every server's `server/.env` must contain `USE_SQLITE=true`, or the server will not start after deploy. `docs/DEPLOYMENT.md:277` already requires it, and production is believed to comply. **This was not checked on any server** (no access to production). The owner can check without printing values:

```bash
grep -c '^USE_SQLITE=true' server/.env
```

The answer should be 1.

**Other effects:**
- **Cross-port users of a suspended, blocked or removed node** are signed out at once. After the node is restored they sign in again.
- **Logout's response** gains fields. Older clients ignore its status, so a 503 changes nothing for them.
- **A session-store fault now gives 503**, where it used to give a 401 with no code. The 401 made `useAPI` try a refresh. With 503 the client keeps its session and shows an ordinary error.
- **"Logout all other devices" and single-session revocation now really end those devices' logins.** This is a behaviour change the person will notice: the other devices must sign in again, which was the stated intent.
- **The session list** (`getSessionsByUser`) gains `familyId`, used internally. The route's response is unchanged.
- **No migration and no schema change.**

## 9. Owner decisions required

1. **The JSON storage.** It is now refused unless explicitly opted into, and it has no evident working users. Options:
   - (a) keep the restricted opt-in mode (current);
   - (b) also refuse it when `NODE_ENV=production`;
   - (c) retire it and remove the code.

   Its data files are untouched in every case.
2. **CORTEX-SEC-009 (§4.6).** Accept it as part of Batch 2, or track it separately. It is implemented and tested here.
3. **Admin force-logout revokes nothing** (`server.js:18116`). Its response says "Existing tokens remain valid until expiry", so it is honest, but an admin would expect a forced logout. Making it revoke the account's sessions and refresh tokens and close its sockets is a small change, but it changes an admin feature. **Not done; needs a decision.**
4. **Remote bans reach this server only at the person's next refresh.** A push from the home node would be a protocol change. **Not in Batch 2.**
5. **The client doesn't retry an unconfirmed logout.** It tells the person instead. An automatic retry, or sending the refresh token so the server can end the family even with an expired access token, are possible later improvements.

## 10. Limitations

- **The client notice was verified in jsdom with the real `AuthProvider`, not in a browser or on a device.** The `LoginScreen` rendering of the notice was checked by build only.
- **SQLite faults were injected by wrapping methods, renaming the table, or patching `hasSessionTable`.** Real disk or lock errors were not produced.
- **Concurrency was not tested:** neither simultaneous logout and refresh, nor two logouts in flight.
- **Production unchanged.** The deployed servers' configuration (`USE_SQLITE`, `SESSION_TRACKING_ENABLED`) was not inspected, and nothing was deployed.
- **Not reviewed beyond the paths in §2:** bot keys, calendar-feed tokens, step-up tokens, the media `?token=` path (batch 4), and federation peer authentication.
- **Logout still sets the status to offline and removes push subscriptions before revoking**, as it did before. A logout that then fails with 503 has already done both. This was left as is: it is not a security control, and it is the pre-existing order.
- **With `SESSION_TRACKING_ENABLED=false`, a legacy token (no refresh family) has nothing revocable.** Logout still answers `revoked: true` with `sessionTracking: false`, and the client shows no notice. That configuration is an explicit operator choice.
- **The new test file takes about 2 minutes on its own**, because each scenario starts a server. With `npm test`'s concurrency the whole suite took about 2.5 minutes.

## 11. Recommended focused verification

1. **SEC-002.** Rename or lock `user_sessions` on a disposable server. Confirm that REST and the socket deny with 503 or 1013 and that no token is admitted. Confirm the boot refusal with the table missing.
2. **SEC-007.** Boot without `USE_SQLITE`, with the opt-in only, and with the opt-in plus tracking off. Confirm that no JSON files are created by the refusals.
3. **SEC-004.**
   - Suspend a node directly in the database, then try a socket with a live session, several times.
   - Sweep, restore, and reuse the token.
   - Suspend and delete through the admin routes with a long sweep interval.
   - Unreachable home node within the grace window and beyond it.
4. **SEC-003.**
   - Inject a failure into each revocation write: confirm 503, that nothing half-revoked remains, and that a retry completes.
   - Confirm the client notice in a real browser.
5. **SEC-005 and §4.6.** Two logins: logout, "Logout all other devices", and a single revoke, each with the other device's socket, REST and refresh observed.
6. **Review `STRIP` in the test file against `git show 6ebf8f8:server/server.js`**, to confirm the counterfactuals restore the real baseline code.
