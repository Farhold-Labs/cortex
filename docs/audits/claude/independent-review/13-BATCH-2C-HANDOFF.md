# 13 — Batch 2C handoff: account lifecycle (CORTEX-SEC-010)

**For Codex's independent verification.** Batch 2C corrects CORTEX-SEC-010, which Codex found in its verification of Batch 2 (`docs/audits/codex/BATCH-02-INDEPENDENT-VERIFICATION.md`) and which `12-BATCH-2B-HANDOFF.md` §9 proposed. The owner acknowledged the 2B implementation at `a2e9aef2914ee227175516aba1ecc44f520e8a43` and authorised SEC-010 into Batch 2 on 2026-12-03.

**Status: implemented and verified locally by Claude. Nothing here is independently verified.**
- The version stays 2.179.1.
- Nothing was pushed, merged, tagged or deployed.
- No real server, account, log or federation peer was touched. Every test used synthetic accounts in throwaway databases, on loopback.

## 1. The owner's policy (2026-12-03), and where each part is met

| Policy | Where | Test (§4) |
|---|---|---|
| Banning or disabling revokes existing sessions and refresh credentials | `database-sqlite.js` `updateAccountStatus` (one transaction with `revokeAllLogins`) | T1, T3 |
| Applicable live connections terminate | ban and disable routes: `disconnectUser` after the commit (unchanged); reinstatement also closes any socket | T1, T3 |
| Lifting a ban or re-enabling restores eligibility, never a revoked session or refresh credential | the revocation is durable. Reinstatement also ends anything left over, for example from a ban made before this rule | T2, T4, T5, T6, T16, T17 |
| Affected users authenticate again | after reinstatement, a fresh sign-in, refresh and socket work | T2, T4 |
| Unrelated accounts unaffected | — | T1–T4 |
| Federation offline grace unchanged | not touched; the 2B tests of it still pass | 2B "normal renewal and refresh … offline grace" |
| Concurrent renewal or refresh cannot circumvent | the 2B issuance re-checks, plus a new status check in `issueAuthCredentialsNow` | T12–T17, and 2B's disable variants |
| Failed revocation is never reported as a completed operation | 503 `MODERATION_INCOMPLETE`, status unchanged, nothing disconnected, nothing logged as done | T7–T9, counterfactual T11 |

## 2. What changed

### 2.1 The database choke point

`updateAccountStatus(userId, status, …)` (`server/database-sqlite.js:7034`) is now one transaction:

1. It reads the current status.
2. It writes the new status.
3. If either the old or the new status is not `active`, it calls `revokeAllLogins(userId, reason)`. That is the 2B helper, which revokes every access session and refresh token. The reason is `account-banned`, `account-disabled` or `account-reinstated`.

A throw anywhere rolls the whole thing back, status included. The return value gains `revoked: { sessions, refreshTokens }`, or `null` when nothing was revoked.

Every status change goes through this method. Its four callers are ban, disable, reinstate and appeal approval. No other code writes `account_status`, which I checked with grep. So no route can change a status without its revocation.

**Why reinstatement revokes too.** After 2C a ban leaves nothing to revoke, so this is a second line of defence. It also matters in practice: an account banned before this change still has live refresh tokens, and lifting that ban would otherwise revive them (T5, counterfactual T6). This is the same rule 2B applied to restoring a federation node.

### 2.2 The routes (`server/server.js`)

| Route | Before (at `a2e9aef`) | Now |
|---|---|---|
| `POST /api/admin/users/:id/disable` (:18562), `/ban` (:18618) | status change, then a separate `revokeAllUserSessions` (access sessions only; refresh tokens untouched) | the status change and the full revocation in one call. A throw gives `503 MODERATION_INCOMPLETE` with nothing changed and no socket closed or log written. Success returns `revoked`, `sessions` and `refreshTokens` |
| `POST /api/admin/users/:id/reinstate` (:18673) | status change only | status change plus revocation, one transaction. A throw gives 503. Success closes any socket |
| `POST /api/admin/moderation-appeals/:id/resolve` (:18931), approved | `resolveAppeal`, then a separate status change | both in one `atomically()` block, so an approval is never recorded without its reinstatement. A throw gives 503 |

**Helpers:**
- `accountModerationIncomplete(res)` (:18543) gives the 503 answer.
- `loginsEnded(changed)` (:18552) builds the success fields. `revoked` is `false` only when session tracking is off, which is development only, because access tokens can't be revoked then.

The 503 mirrors the 2B Force Logout contract.

### 2.3 Issuance re-checks the account status

**This is a second path, found while verifying concurrency.**
- The cause: sign-in reads the user row before `await bcrypt.compare(...)` and checks the ban on that copy. A ban committed during the await was missed.
- The effect: on `a2e9aef` the sign-in then issued a refresh token after the ban had completed (baseline T12/T13 fail with `200`). That token was refused while the ban lasted, then worked once it was lifted.
- Other paths with the same shape: MFA verify, re-authentication (`/api/auth/reauth`) and registration. Cross-port sign-in issued for a banned stub without checking at all.

**The fix.** `issueAuthCredentialsNow` (:308) runs inside `issueAuthCredentials`'s 2B `atomically()` transaction. It now reads the status first and throws `{ accountModerated }` when the account is banned or disabled. Each caller's catch answers through `answerModeratedAtIssuance(err, res)` (:1112) with the sign-in's existing `403 ACCOUNT_BANNED` / `ACCOUNT_DISABLED`. The callers are: registration, login, re-authentication, MFA verify and cross-port session. The password refresh path already checked inside its transaction, so there the new check is redundant and unreachable.

**Why this ordering is enough in one process:**
- The status change and its revocation commit as one transaction.
- Issuance checks and writes as one `BEGIN IMMEDIATE` transaction.
- Node runs each synchronously.

So either the ban is wholly before the check, and the check refuses, or the issued credentials are wholly before the ban, and the ban revokes them. Across processes, `BEGIN IMMEDIATE` serialises the two writers in the same way. That was not tested (§7).

### 2.4 Renewal and refresh

Nothing new was needed for renewal and refresh.
- **Renewal and rotating refresh** (2B) already ran `authorisationAtIssuance`, which includes the status check, inside the transaction after their await.
- **The new disable cases.** `disable` was added to the 2B `REVOCATIONS` table, so the renewal and refresh concurrency tests now run for it too.
- **After reinstatement.** T16 and T17 extend the 2B refresh race: they lift the ban afterwards and show the pre-ban refresh token stays dead.

## 3. Owner decisions recorded (2026-12-03)

- **`NODE_ENV` production policy:** retained, subject to independent deployment compatibility verification. Unchanged in 2C.
- **HTTP 500 for a session persistence failure at sign-in:** accepted for now. Unchanged.
- **SEC-011:** a separate follow-up. I investigated it, found it does not undermine an authorised invariant, and did not implement it (§6).
- No automatic logout retries and no new federation protocol events were added.

## 4. Tests

These are in `tests/auth-session-integrity.test.cjs`, a new "Batch 2C" section, plus `disable` in `REVOCATIONS`.

**Harness additions:**
- **`HOOKS['hold sign-in']`:** a test-only edit to the disposable server copy. The login route waits after its password check while a `hold-login` file exists, and drops `login-arrived` when it gets there. It is not a counterfactual, and nothing in `server/` changes.
- **`faultPresent()`**.
- **New strips:**
  - `STRIP['sign-in issuance status check']`;
  - `DB_STRIP['SEC-010 account teardown']` (no revocation on any status change);
  - `DB_STRIP['reinstatement teardown']` (only a ban or disable revokes);
  - `DB_STRIP['account teardown swallowed']` (the revocation failure is caught and logged, and the status change commits).

| # | Test | Shows |
|---|---|---|
| T1, T3 | a ban / disable ends every login and socket the account has, and no one else's | Two devices with sockets. Straight after the change, before any probe, 0 live refresh tokens and 0 live sessions remain. Sockets close, old access, refresh and socket are refused, sign-in gives 403 with the right code. An unrelated account keeps its socket, REST and refresh. Response fields are checked last |
| T2, T4 | lifting a ban / disable restores sign-in, never an earlier login | After reinstatement, old access 401, old refresh 401, old socket refused. A fresh sign-in, refresh and socket work, and the unrelated account is unaffected |
| T5 | reinstating an account banned before this rule ends what that ban left | Ban set by side SQL with logins left live; reinstatement ends them |
| T6 | counterfactual (`reinstatement teardown`) | that login comes back |
| T7 | approving an appeal reinstates without reviving a login | |
| T8, T9 | a ban / disable whose revocation fails | Fault in `revokeAllRefreshTokensForUser`: 503 `MODERATION_INCOMPLETE`, `success:false`, `revoked:false`. Status still `active`, access session still valid (rolled back), socket open, no moderation-log row. The retry completes and leaves 0 live refresh tokens |
| T10 | a reinstatement whose revocation fails | Fault in `revokeAllUserSessions`: 503, still banned; the retry completes |
| T11 | counterfactual (`account teardown swallowed`) | The ban is answered 200 and recorded as in force while a refresh token is still live |
| T12, T13 | a sign-in held at its password check issues nothing after a ban / disable | 403 with the right code, no token, 0 live refresh tokens and sessions. After reinstatement a fresh sign-in works |
| T14 | counterfactual (`sign-in issuance status check` + `reinstatement teardown`) | 200 with a refresh token that is live after the ban completed, and works after reinstatement |
| T15 | counterfactual (`SEC-010 account teardown`) | With no teardown, lifting a ban revives the unused refresh token and its new access token works |
| T16, T17 | a refresh held at the home node during a ban / disable is not revived when it is lifted | |
| 2B ×2 | renewal / refresh held at the home node issues nothing after a **disable** | new rows of the 2B `REVOCATIONS` loops |

**One 2B counterfactual changed.** "Without the re-check, a refresh waiting on the home node mints tokens for a banned account" now also strips `SEC-010 account teardown`.
- Since 2C a ban revokes the refresh rows, so Batch 2's re-read of the token row refuses the refresh as well. With only the re-check stripped, the test got 401 and failed.
- Stripping both restores what it was meant to isolate. The comment in the test says so.

**Two assertion-order changes made during the baseline run.** Nothing was removed.
- **T1/T3 checked the new response fields before the behaviour.** At the baseline they stopped there, so they would have counted as contract-only. The behavioural checks now come first.
- **T1/T3 counted live refresh rows only after probing refresh.** A refused refresh ends its own family through the 2B refusal path, which hid exactly the token a ban leaves behind. The tests now count before probing.

## 5. Evidence and results

| Run | Command | Exit | Result |
|---|---|---|---|
| Both auth suites, current tree | `node --test --test-concurrency=4 --test-reporter=tap tests/auth-session-integrity.test.cjs tests/client-logout-result.test.cjs` | 0 | 113 tests, 113 pass. That is 94 before 2C plus 19 new: T1–T17 and 2 disable rows. Top-level counterfactuals: 29, which is the 25 from 2B plus 4 new (T6, T11, T14, T15) |
| Full suite | `npm test` | 0 | 1158 tests, 1158 pass. That is 1139 at 2B plus 19 |
| Schema check | `node tools/generate-schema.mjs --check` | 0 | No schema change |
| Baseline, 2C tests on `a2e9aef` | the server and tests at `a2e9aef` with the current test file, `--test-name-pattern="^2C" --test-skip-pattern="counterfactual"` | 1 | 13 tests: 11 fail, 2 pass |
| Baseline, disable rows on `a2e9aef` | `--test-name-pattern="after a disable"` | 1 | 3 tests: the 2 2B disable rows pass; T13 fails |

**Classification of the 11 baseline failures. All are behavioural; none is contract-only.**

| Tests | First failing assertion at `a2e9aef` |
|---|---|
| T1, T3 | "the ban itself ended every refresh token": live refresh tokens remained after the ban |
| T2, T4, T5, T7 | the pre-ban refresh token answered 200 after reinstatement (T5: after reinstating a pre-rule ban; T7: after appeal approval) |
| T8, T9 | 200, not 503. The baseline never revokes refresh tokens, so the injected fault is never reached. These show the missing revocation, not a swallowed failure; T11 shows the swallowed failure |
| T10 | 200, not 503. The baseline reinstatement revokes nothing, so the same reasoning applies |
| T12, T13 | 200 with a fresh access and refresh token for an account banned or disabled during the password check |

**What passes at the baseline:**
- **T16 and T17.** The 2B refusal path already ends the in-flight family, and the guest has no other login. They are regression guards, not demonstrations of the defect.
- **The 2 disable rows of the 2B loops**, for the same reason.

**Raw output** is in `evidence/13-batch-2c-current.tap`, `evidence/13-batch-2c-baseline-a2e9aef.tap` and `evidence/13-batch-2c-baseline-a2e9aef-disable.tap`. These were sanitised:
- JWTs became `<jwt>` and `cxr_` tokens became `<refresh-token>`. All were synthetic, from throwaway servers.
- Local paths became `<repo>`, `<baseline>` and `<tmp>`.
- Trailing whitespace was stripped.

**Not run in 2C:**
- **The network-isolated Docker run.** The authorisation asked for focused and authentication suites.
- **A client build.** No client file changed.

## 6. SEC-011 investigation

When the session store can't be read, the socket sweep (`server.js`, `socketRevalidateInterval`) closes the socket with `1008` and `auth_error SESSION_REVOKED`, rather than `1013` "try again".
- **What it does to access:** the socket is closed and nothing is admitted. REST requests get 2B's `503 SESSION_CHECK_UNAVAILABLE`.
- **What the mislabel costs:** availability. A client may treat a store outage as a sign-out.
- **What it does not cost:** it does not let any credential, session or socket survive a revocation, ban or withdrawal. So it doesn't undermine an authorised security invariant.

Per the owner's instruction it was **not implemented** and remains a proposed follow-up in the ledger.

## 7. Limitations

- **Single process only.** Ordering was forced in one process. The multi-process argument rests on `BEGIN IMMEDIATE` and was not tested.
- **The sign-in hold covers `/api/auth/login` only.** MFA verify, re-auth, registration and cross-port sign-in share the same `issueAuthCredentialsNow` check, but no test drives them in a race. Cross-port sign-in by a banned stub now answers 403; no test covers that either.
- **Failures were injected** by wrapping database methods in the disposable copy. No real disk or lock failure was produced.
- **Only the documented routes change status.** An operator editing `account_status` directly in SQL gets no revocation. Reinstating through the route then ends what was left, as T5 shows.
- **Not addressed:** bot API keys, calendar links and other non-session credentials of a banned account. The policy names sessions and refresh credentials.

## 8. Files

- **`server/database-sqlite.js`:** `updateAccountStatus`.
- **`server/server.js`:**
  - `issueAuthCredentialsNow`, `answerModeratedAtIssuance`, `accountModerationIncomplete`, `loginsEnded`;
  - the disable, ban, reinstate and appeal-resolve routes;
  - five issuance catch blocks.
- **`tests/auth-session-integrity.test.cjs`**.
- **`docs/API.md`:** ban, disable and reinstate entry.
- **`CHANGELOG.md`:** Batch 2C.
- **`05-REMEDIATION-LEDGER.md`:**
  - SEC-010 corrected in 2C;
  - SEC-011 recorded as a follow-up;
  - the 2B row records the owner's decisions;
  - a new 2C row.
- **This handoff, and the evidence files.**

**Preserved:**
- **Untouched:** `client/ios/App/CapApp-SPM/Package.swift` (modified in the working tree, not staged), the five untracked Codex verification reports, all previous handoffs, CLAUDE.md and Claude memory.
- **History:** nothing was rewritten.

## 9. Recommended focused verification

1. Run `node --test --test-name-pattern="2C|after a disable" tests/auth-session-integrity.test.cjs`, then the same against `a2e9aef`, skipping counterfactuals.
2. Check whether any other path writes `account_status`, or issues credentials outside `issueAuthCredentialsNow` and `authorisationAtIssuance`.
3. Judge whether ending logins on reinstatement is acceptable. It is a deliberate choice: it signs out nothing live, because a banned account has no usable login.
