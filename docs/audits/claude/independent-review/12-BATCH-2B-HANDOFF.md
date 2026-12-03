# 12 — Batch 2B handoff: authentication and session security corrections

**For Codex's independent verification.** Batch 2B corrects what Codex's verification of Batch 2 (`docs/audits/codex/BATCH-02-INDEPENDENT-VERIFICATION.md`, at `0287437`) found outstanding. Batch 2 remains unaccepted, and SEC-009 is in its authorised scope (owner, 2026-12-03).

| Section of the authorisation | Finding(s) | What was outstanding |
|---|---|---|
| 1. Production security configuration | SEC-007, SEC-002 | Production honoured the JSON and tracking-off opt-ins |
| 2. Logout confirmation integrity | SEC-003 | Tracking-off SQLite answered `revoked: true` while the access token worked; the client read ambiguous answers as confirmation |
| 3. Legacy renewal and concurrent revocation | SEC-002, SEC-004 | Renewal issued after an await without re-checking; a failed session write was answered as success |
| 4. Administrative Force Logout | related to SEC-005 / SEC-009 | It only set presence |
| 5. Durable peer invalidation | SEC-004 | Teardown failures were swallowed and reported as done; restoration could revive |

**Status: implemented and verified locally by Claude. Nothing here is independently verified.**
- The version stays 2.179.1.
- Nothing was pushed, merged, tagged or deployed.
- No real server, account, log or federation peer was touched. Every test used synthetic accounts in throwaway databases, on loopback.

The authorisation text arrived cut off at "## 9. Handoff and Comm…". This handoff, the ledger update, the explicit staging and the local-only commits follow the conventions of the earlier batches.

## 1. Baseline and branch

- **Branch:** `fix/audit-batch-2`, continued from `0287437f8069c52730ba8fbcd4a186b24b94ed9f`. There was no rebase, reset, amend or force. Each commit's parent is the one before it.

| Commit | What |
|---|---|
| `e7dcffb1b2b08273a2cfaf460c615e1575f348aa` | Server, storage policy, preflight tool, `.env.example`, `docs/API.md`, `docs/DEPLOYMENT.md`, server tests |
| `c4141c00a07638f4c6fe1b3a63183a4b4ce0b43b` | Client confirmation rule and client tests |
| *(docs commit)* | This handoff, the ledger, the changelog and the raw test evidence |

**Preserved:**
- **`client/ios/App/CapApp-SPM/Package.swift`:** still modified and unstaged, blob `8e1a36737abb9c207e8e75be6367e6dee05cacf4`.
- **The five Codex verification reports** (`BATCH-01`, `01B`, `01C`, `01D`, `02`): untracked and unchanged. SHA-256 of `BATCH-02`, first 16 hex characters: `34562341550690c2`.
- **`CLAUDE.md`:** unchanged (SHA-256 prefix `466020ed6492bc06`).
- **Memory files:** not read or edited for this batch.
- **Earlier handoffs:** unchanged.

**Not done:**
- No dependency changes.
- No schema change and no migration (`tools/generate-schema.mjs --check` passes).

## 2. The model after 2B

### 2.1 How a production server is recognised

**How Cortex is started:**
- PM2 runs it with `pm2 start server.js` in `server/` (`docs/DEPLOYMENT.md` §7).
- Its settings come from the process environment, and then from `server/.env` through `import 'dotenv/config'`. Dotenv never overrides a variable the process already has.
- The documented production `.env` sets `NODE_ENV=production`, but nothing ensures that line is present.

**So "NODE_ENV is production" is not used as the test.** The rule is the reverse:
- the weaker modes need `NODE_ENV` to be exactly `development` or `test`;
- anything else, including no `NODE_ENV` at all, gets the production rules.

A forgotten line therefore fails closed. All test harnesses already set `NODE_ENV=test`; that was checked for every suite that starts a server.

**`server/lib/storage-policy.js` `evaluateStoragePolicy(env)`** is the single rule. Both the boot and the preflight use it:

| Setting | Production rules | Development or test |
|---|---|---|
| `USE_SQLITE=true` | required | the supported storage |
| `USE_SQLITE` missing or `false` | refused | JSON only with `ALLOW_INSECURE_JSON_STORAGE=true` **and** `SESSION_TRACKING_ENABLED=false` (unchanged from Batch 2) |
| `SESSION_TRACKING_ENABLED=false` on SQLite | refused | allowed, flagged |
| Any of the three set to something other than `true` or `false` | refused | refused |

**Refusals happen before any storage is created**, and their messages name settings, never values.

**One fixed boot line gives the effective result**, for example: `🔒 Session storage: SQLite, session tracking on, session table readable; production (NODE_ENV is not development or test) rules`.

**The session-table boot check is unchanged.** It applies whenever tracking is on, which in production is always.

### 2.2 The logout answer contract

The route's answers all carry `outcome`:

| Answer | Meaning |
|---|---|
| `200 revoked:true outcome:"revoked"` | This login was revoked now, in one transaction. |
| `200 revoked:true outcome:"already_revoked"` | The token is genuine and unexpired, its session row is revoked, it has a lineage, and `db.loginHasLiveCredentials` finds nothing live in that lineage. That function checks unrevoked, unexpired refresh tokens in the family and unrevoked, unexpired session rows carrying it. A revoked token without a lineage gets the ordinary 401. This path writes nothing. |
| `200 revoked:false outcome:"unsupported"` | Tracking is off (development or test), so the refresh family was revoked but the access token can't be. Or JSON storage, where nothing can be. `success` is `false`. |
| `503 LOGOUT_INCOMPLETE outcome:"failed"` | The transaction failed, or with tracking on it marked no session row. Nothing changed. |

**The client** (`client/src/utils/logoutResult.js`):
- **Confirmed** only for a 2xx with `revoked === true` and `outcome` of `revoked` or `already_revoked`.
- **Everything else is unconfirmed:**
  - any 401 or 403;
  - a body without `outcome`;
  - `unsupported`;
  - no body;
  - a network failure.
- **Local credentials are always cleared.** The existing sign-in notice is shown when the server didn't confirm.
- **Nothing retries.**

### 2.3 Issuance against revocation

`authorisationAtIssuance({ token, userId, familyId })` makes the decision again from the rows as they are now:

| Check | Refusal |
|---|---|
| Session row valid (when a token is given) | 401, or 503 if the store can't be read |
| Family not ended for reuse | 401 |
| Account exists | 401 |
| Not banned or disabled | 403 |
| Local cross-port standing | 401 |

**Each issuing path runs it after its await,** in the same `atomically()` transaction as its writes, with no await in between:

| Path | Its await |
|---|---|
| `POST /api/auth/renew` | the home-node standing check |
| `POST /api/auth/token/refresh` | the home-node standing check |
| `POST /api/auth/refresh` | `bcrypt.compare` |

**Why a re-check and a transaction together suffice, and what each contributes:**
- Node runs JavaScript to completion, and better-sqlite3 is synchronous. Within the one Cortex process, nothing else can run between the check and the last write. A revocation either completed before the check, and is seen, or runs after the writes, and covers them.
- `atomically()` opens the transaction with `BEGIN IMMEDIATE`, so the write lock is taken first. A revocation transaction on another connection or process is serialised against the check-and-issue as a whole. The check isn't left reading a snapshot that a concurrent commit outdates.
- A revocation that comes after the writes must reach what was written. That is why lineage matters (below).

**Rotating refresh now requires the token's row to be present and live inside the transaction.** The Batch 2 `|| record` fallback to the stale copy is gone. The new refresh token, the access session and the "used" mark commit together, or not at all.

**A failed session write fails the issue.**
- `createSession` now throws instead of logging and returning null.
- `issueAuthCredentials` runs in one transaction, so a sign-in can't leave a refresh family without its access session.
- `token/refresh`, `renew` and `refresh` answer `503 SESSION_UNAVAILABLE`. The presented refresh token is not spent, so a retry works with no reuse alarm.
- Sign-in and registration go through their existing `catch` and answer 500. That is a failure, not a success. The owner may want 503 (decision 3).

**Lineage.**
- A renewed token keeps its predecessor's family (`fam`); Batch 2 dropped it, so a renewed token escaped its family's revocation.
- A family-less legacy token gets a lineage id (`lin-…`). It is written onto the old session row (`db.setSessionFamily`, only where `family_id` is null) and carried by the new token.
- `currentFamilyId(req)` falls back to the session row's family. So signing out with either token of a renewed pair ends both.
- Revoking a `lin-` family matches no refresh tokens, and the logout answer reports `refresh: "none"` for it.

### 2.4 Force Logout

`POST /api/admin/users/:id/force-logout`, moderator or above:
- **Rank:** the same rule as disable and ban. Only someone of lower rank can be forced out.
- **Revocation:** `db.revokeAllLogins` (all access sessions and all refresh tokens) in one transaction. Then all sockets close, presence goes offline, and the action is logged.
- **Answers:**
  - `200 revoked:true outcome:"revoked" sessions refreshTokens`;
  - a failure is `503 FORCE_LOGOUT_INCOMPLETE success:false`, with nothing changed and nothing disconnected;
  - with tracking off, `200 success:false revoked:false outcome:"unsupported"`.
- **No client calls this route.** Codex found no UI trigger, and none was found here. The activity log label "Admin Force Logout" is now true, and no UI was changed.

### 2.5 Peer standing and teardown

**One rule, in the database layer:**
- `db.updateFederationNode` is now one transaction. When the status changes **into or out of `active`**, it calls `revokeCrossPortLoginsForNode(nodeName)` in that same transaction. That ends all sessions and refresh tokens of everyone whose home is that node, and clears their cached `cross_port_verified_at`.
- `db.deleteFederationNode` does the same before deleting.
- If anything fails, the status change or deletion rolls back with it.
- This is a single choke point. It covers the admin routes and every other path that changes a node's status: the admin handshake, the protocol accept, and the federation-request accept.

**The relationships:**

| Event | Effect |
|---|---|
| Suspend, block or remove | Logins end in the same transaction, then sockets close. On failure: 503 `FEDERATION_UPDATE_INCOMPLETE`, the node unchanged, nobody disconnected. |
| Restore (non-active to active) | Logins end too, in the same transaction. Any login that survived an earlier failed per-request teardown, or a withdrawal recorded outside these methods, is therefore ended. Only a fresh sign-in, verified by the home node, gets in. |
| Withdrawn standing seen on a request, socket or sweep | `revokeCrossPortLogins` now uses the same one-transaction `revokeAllLogins`. Its failure is logged; the request is still refused, because standing is read from the node row every time. |
| Home node declines, or is unreachable beyond the grace, at refresh or renew | All of the person's logins end (`revokeCrossPortLogins`). Batch 2 ended only the presented family and the sessions. |
| Unreachable within 7 days of the last yes | Unchanged: the grace applies. |
| Cache | The positive cache is cleared at every change of standing. A local withdrawal still outranks it, as before. |

**Unchanged:** remote-ban propagation, which is deferred to the federation workstream.

## 3. Failure semantics, summarised

Every security-relevant write in this batch is either complete and reported as complete, or did not happen and is reported as not done:

| Operation | Failure answer |
|---|---|
| Logout | 503 `LOGOUT_INCOMPLETE` |
| Refresh, renew, password re-auth | 503 `SESSION_UNAVAILABLE` |
| Sign-in | 500 |
| Force Logout | 503 `FORCE_LOGOUT_INCOMPLETE` |
| Node update or removal | 503 `FEDERATION_UPDATE_INCOMPLETE` |

**Best-effort steps happen only after the durable change:** socket closes, presence, and logs.

**An unavailable session store still answers 503 `SESSION_CHECK_UNAVAILABLE`,** and that now includes the issue-time re-check.

## 4. Affected files

| File | Change |
|---|---|
| `server/lib/storage-policy.js` | **new.** The storage and session rule |
| `tools/check-session-config.mjs` | **new.** The owner preflight |
| `server/server.js` | Boot rule; strict `createSession`; `atomically`; `authorisationAtIssuance`; transactional refresh, renew and re-auth with lineage; logout contract and `answerIfAlreadySignedOut`; Force Logout; node routes; consistent cross-port revocation |
| `server/database-sqlite.js` | `revokeAllLogins`, `atomically`, `loginHasLiveCredentials`, `setSessionFamily`, `revokeCrossPortLoginsForNode`; transactional `updateFederationNode` and `deleteFederationNode`; `familyId` on `getSessionByTokenHash` |
| `client/src/utils/logoutResult.js` | Explicit-confirmation rule |
| `server/.env.example`, `docs/API.md`, `docs/DEPLOYMENT.md` | Templates, contracts, the preflight procedure |
| `tests/auth-session-integrity.test.cjs` | 42 new cases; the Batch 2 counterfactual patterns updated to the new text |
| `tests/client-logout-result.test.cjs` | 7 new cases; the Batch 2 rule as a counterfactual |
| `docs/audits/claude/independent-review/evidence/12-batch-2b-*.tap` | Raw TAP, sanitised (see §6.3) |

## 5. Owner-operated preflight

The procedure is in `docs/DEPLOYMENT.md` under "Storage and session requirements". In short:

1. Run `node tools/check-session-config.mjs /opt/cortex/app/server`.
   - It prints PASS or FAIL, which rules applied, the storage, whether tracking is on, and the names of failing settings. It never prints a value.
   - It exits 0 or 1.
   - It applies the server's own rule to the values the server would see: the inherited environment, then `.env` without override.
2. Count whether the PM2 ecosystem file sets any of the four variables. It prints a count only. If it is not 0, the lines need a look, because they override `.env`.
3. After the restart, the server's own `🔒 Session storage:` line confirms the effective result, including that the session table is readable. It refuses to start otherwise.

The tool was tested: values are never printed (synthetic decoy secrets were planted in `.env`), PASS and FAIL cases, and inherited variables winning over `.env`.

**Deployment prerequisite:** every server's effective configuration must pass this check. A server running with `SESSION_TRACKING_ENABLED=false`, or without `NODE_ENV=development` while it relies on a development mode, will refuse to start. None of the five servers or the standby was inspected.

## 6. Tests and counterfactual evidence

### 6.1 New and changed tests

**42 new server cases** (`tests/auth-session-integrity.test.cjs`, the "Batch 2B" section). Four failure-injection hooks were added to the copy-only harness: `createSession`, `revokeAllUserSessions`, `revokeCrossPortLoginsForNode`, and the existing `revokeAllRefreshTokensForUser`. The harness also gained:
- a database-file counterfactual map (`DB_STRIP`);
- a `homeGate()` stand-in for a home node that holds each standing question until the test releases it.

**How the race tests are made deterministic:**
1. The renewal or refresh is started.
2. The test waits until the home node has been asked.
3. The revocation is performed and confirmed complete.
4. Only then is the answer released.

**Coverage by section:**
1. **Production configuration:**
   - production with the JSON opt-in, including Codex's exact command shape (`NODE_ENV=production USE_SQLITE=false ALLOW_INSECURE_JSON_STORAGE=true SESSION_TRACKING_ENABLED=false`);
   - production with tracking off;
   - missing and invalid `USE_SQLITE`, and invalid tracking;
   - no `NODE_ENV`;
   - an unusable session table;
   - a valid production configuration, which signs in and out;
   - development opt-ins still allowed;
   - policy unit cases;
   - the preflight tool.
2. **Logout:**
   - tracking-off honesty, including the family-less case Codex named;
   - `already_revoked` only when the whole lineage is gone: a revoked row with a live family gets 401, and a legacy token gets 401;
   - existing rollback and retry tests now also assert `outcome`;
   - the repeat logout now expects `already_revoked`.
3. **Renewal and refresh:**
   - each of three revocations (sign-out, Force Logout, ban) landing while a legacy renewal or a rotating refresh waits on the home node;
   - normal renewal and refresh, and the 7-day offline grace;
   - lineage for rotating and legacy renewals;
   - session-write failure on refresh, sign-in and renewal, with nothing left behind and a working retry.
4. **Force Logout:** every login and socket ended, reconnection refused, others unaffected, rollback on failure, moderation hierarchy.
5. **Peer invalidation:**
   - suspend and delete with an injected teardown failure, then a retry;
   - restoration after a failed per-request teardown;
   - a restoration whose teardown fails;
   - the cleared cache.

**7 new client cases:** Codex's ambiguous answers at unit level and through the real `AuthProvider` in jsdom.

**Two Batch 2 tests changed expectation, and the change is stated in each:**
- **"a normal logout … a repeat":** 401 becomes `200 already_revoked`. This is the new contract, and the assertions are stricter.
- **"even with the refusal bypassed, JSON storage with tracking on now denies":** registration on the bypassed JSON storage now fails outright, with no token issued. Batch 2 issued a token and then refused it on use. Both deny; the test asserts the stricter result.

### 6.2 Baseline run: the new tests against Batch 2 (`0287437`)

**How it was run:**
- A snapshot of `0287437` (`git archive` of `server`, `client/src`, the top-level client files and `client/package.json`) with the new test files copied in.
- Command: `node --test --test-concurrency=6 --test-reporter=tap --test-skip-pattern="counterfactual|refusal bypassed" tests/auth-session-integrity.test.cjs tests/client-logout-result.test.cjs`. The skip pattern is Codex's selection; those cases strip code that doesn't exist on the baseline.
- **Result: exit 1. 65 registered, 29 pass, 36 fail.** Raw output: `evidence/12-batch-2b-baseline-0287437.tap`.
- A separate run of the client file alone, with no skip pattern, gave 17 tests, 9 pass, 8 fail (`evidence/12-batch-2b-baseline-0287437-client.tap`). Both client counterfactuals pass there too.

**Every failure classified from its first failing assertion in the TAP:**

| # | Category | Tests (TAP order) | Count |
|---|---|---|---|
| A | **Behavioural: the defect itself, observed on Batch 2** | production JSON opt-in starts (5); production tracking-off starts (6); no `NODE_ENV` + JSON opt-ins starts (8); tracking-off logout says `revoked: true` (12); legacy renewal issues after sign-out, Force Logout, ban (14–16); refresh issues after Force Logout (17, the Force Logout defect: nothing was revoked) and after a ban (18); renewed rotating token outlives family sign-out (19); renewed legacy token outlives sign-out (20); session-write failure answered 200 (21); Force Logout closes nothing (22), reports success on failure (23), lets a moderator target an admin (24); node suspend and delete report 200 with failed teardown (25–26); restoration revives (27); restoration does no teardown, so the injected fault isn't reached (28, the same defect as 27); client classifier counterexamples (29–30); `AuthProvider` hides the notice for the Batch 2 tracking-off answer, a bare success, a 401 and a 403 (32–35) | **25** |
| B | **Interface or contract only** (a new field, message, boot line, module or tool) | SEC-003 rollback tests asserting `outcome: 'failed'` (1–2); repeat logout `outcome` (3); the policy module (4); the invalid-setting message (7: Batch 2 refused this case, with a different message); the production boot line (9); the development boot line (10); the preflight tool (11); `already_revoked` contract (13) | **9** |
| C | **Parent aggregate** (fails because a subtest failed) | "the rule that reads a sign-out answer" (31); "AuthProvider: logout always clears…" (36) | **2** |
| | | **Total** | **36** |

**Baseline passes worth noting:**
- A refresh waiting on the home node during a **sign-out** was already refused on Batch 2, because Batch 2 re-read the token row. This agrees with Codex's source reading, and the test stays as a regression test.
- The unusable session table refuses in production (already true).
- Normal renewal, refresh and the offline grace (regression only).

**Reconciling Batch 2's reported categories.** Batch 2's handoff gave "24 fail" as "19 behavioural + 2 semantics + 4 interface", which totals 25. The per-test TAP for that run was not kept, so the extra one can't be identified now. That breakdown should not be quoted; the aggregate (32 registered, 8 pass, 24 fail) stands. For this batch the raw TAP is kept and every row above can be checked against it.

### 6.3 Counterfactuals on the current tree

**25 counterfactuals in all, every one passing (the defect reappears).** That is the 13 from Batch 2, with their patterns updated to the new code, plus 12 new ones:

| Counterfactual | What it restores (Batch 2 text, quoted in the test) | Result |
|---|---|---|
| `SEC-007B production rules` | Batch 2's two refusals only | production starts on JSON; production starts with tracking off |
| `SEC-003B tracking-off answer` | Batch 2's last logout line | `revoked: true` with tracking off, token still works |
| `renew issuance recheck` | no re-check | the renewal issued after the sign-out works |
| `refresh issuance recheck` | no re-check | refresh mints tokens for a banned account |
| `renew lineage` | no `fam`, no row lineage | refresh token outlives sign-out; renewed legacy token outlives sign-out |
| `createSession swallows` | log and return null | refresh 200 with a token that gets 401 |
| `force logout` | presence only | sockets open, tokens and refresh still work |
| `node teardown swallowed` (DB) | failure logged, change goes ahead | suspension reported done, refresh token unrevoked |
| `restoration teardown` (DB) | no teardown on restore | the old token works again |
| client: Batch 2 rule | Batch 2 `classifyLogoutResponse` | no notice for the four ambiguous answers |

**Raw TAP for the current tree:** `evidence/12-batch-2b-current-2b.tap`.

**Sanitisation of the TAP files:**
- synthetic JWTs are replaced with `<synthetic-jwt>`;
- synthetic refresh tokens with `<synthetic-refresh-token>`;
- local paths with placeholders;
- trailing whitespace stripped, so the repository's whitespace check passes. The affected lines were whitespace-only lines inside node's TAP YAML blocks.

Nothing else is altered.

## 7. Commands executed and results

All runs were local and used synthetic data.

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | `node --test --test-concurrency=6 --test-reporter=tap tests/auth-session-integrity.test.cjs tests/client-logout-result.test.cjs` (working tree, final) | **0** | **94 tests, 94 pass**: 77 server (74 top-level + 3 subtests) and 17 client (4 top-level + 13 subtests) |
| 2 | Run 1 on the Batch 2 baseline snapshot, with skip pattern (§6.2) | 1 (expected) | 65 / 29 pass / 36 fail |
| 3 | The client file on the baseline snapshot | 1 (expected) | 17 / 9 pass / 8 fail |
| 4 | `npm test` (all `tests/*.test.cjs`) | **0** | **1139 tests, 1139 pass, 0 fail, 0 skipped** (~248 s) |
| 5 | `node tools/generate-schema.mjs --check` | **0** | 359 objects; `schema.sql` up to date |
| 6 | `npx vite build --outDir <scratch> --emptyOutDir` (in `client/`) | **0** | built; the live `client/dist` untouched |
| 7 | **Isolated:** `docker run --rm --pull=never --network none --user 1000:1000 -e HOME=/tmp -v <snapshot of c4141c0>:/w:ro -v server/node_modules:…:ro -v client/node_modules:…:ro -w /w node:24-trixie-slim sh -c 'ls /sys/class/net; node -v; node --test tests/*.test.cjs'` | **0** | 2026-12-03T18:11:27Z–18:15:39Z; interfaces: `lo` only; Node v24.23.0; **1123 tests, 1114 pass, 0 fail, 9 skipped** |
| 8 | Related suites before the test rewrite: `communities-federation`, `federation-key-handshake`, `media-security`, `session-revocation`, `token-handshake`, `review` | 0 | 94 / 94 |

**The Docker snapshot** was `git archive c4141c0` with empty `server/data`, `server/node_modules` and `client/node_modules` mount points, as in Batch 2's run 9.

**The 9 Docker skips are the same environmental ones as Batch 2:**
- ffmpeg: 3;
- gawk: 2 (06C);
- gpg and zstd: 4.

**Totals reconcile:**
- Local 1139 = Batch 2's 1090 + 49 new (42 server + 7 client).
- Docker 1123 = Batch 2's 1074 + 49.
- Local minus Docker = 16. These are the subtests of the two gawk parents (10 + 6), which never register when the parents skip; Codex reconciled the same gap.
- Docker 1123 − 9 skipped = 1114 passed.

**Earlier attempts, recorded as they happened:**
- **The first run of the updated files:** 14 failures. The Batch 2 counterfactual patterns no longer matched the changed code, and four tests expected the old logout contract. Fixed by updating the patterns and the expectations as described in §6.1.
- **The second run:** 1 failure. The JSON defence test now fails at registration, which is the stricter behaviour (§6.1).
- **The first baseline run:** 32 failures, and the `AuthProvider` bundle couldn't build. The snapshot lacked `client/messages.js`, which lives outside `client/src`. The client files were added and the run repeated.
  - Several tests stopped at a new response field before reaching their behavioural assertion. Those tests were reordered so the behavioural check comes first; no assertion was removed.
  - One mixed test was split in two: the setting-name messages, and the behavioural no-`NODE_ENV` case.
  - The numbers in §6.2 are from the final run.

## 8. Compatibility

**Storage and configuration:**
- **No storage change,** and no JSON storage or data was removed.
- **New refusals at boot** for production configurations that were previously insecure, and for invalid values (§5 prerequisite).

**Logout:**
- The answer gains fields.
- A repeat logout with an ended login now gets 200 `already_revoked` instead of 401.
- The client and server deploy together, and the native apps load the deployed client.
- A cached older bundle reads the new answers as its Batch 2 rule would: confirmed for `revoked: true`. It shows no notice for `unsupported`, because `revoked: false` was already unconfirmed in Batch 2.

**Tokens and renewal:**
- **Renewed tokens now carry `fam`.** Legacy renewals carry a `lin-` lineage, and the old session row gains `family_id`.
- Anything that reads `fam` as "a refresh family" must allow for `lin-`. That was checked:
  - password change: it excepts that family, so the device is spared;
  - "sign out other devices": the same;
  - socket close by family: the same device;
  - the sessions list: its `isCurrent` uses the session id.
- **Pre-2B renewals** have no lineage. A sign-out with their predecessor can't reach them; they expire with their original duration.

**Moderation and federation:**
- **Force Logout** now actually ends logins, and now refuses equal or higher rank. Batch 2 let a moderator "force out" an admin, though it did nothing.
- **Node restoration** now ends that node's people's logins. In practice none should exist, because suspension ended them. Paths that make a pending node active also run the teardown, which normally finds nobody.

**Failures:**
- A sign-in whose session can't be written now fails with 500, instead of answering 200 with a token that doesn't work.

## 9. Owner decisions

1. **The development marker.** This batch uses `NODE_ENV` ∈ {`development`, `test`} as the only permission for the weaker modes. The alternative is a dedicated variable such as `CORTEX_ENV`. It would mean editing every test harness and dev setup. `NODE_ENV=test` is already set everywhere, so it wasn't needed.
2. **Ban and disable do not durably revoke refresh families** (Codex; not in this scope). Lifting a ban can revive an unused family. Proposed as **CORTEX-SEC-010** for a later batch; the fix would use `revokeAllLogins`.
3. **Sign-in and registration answer 500 when the session row can't be written.** That is honest but not 503. Changing it touches each route's catch.
4. **The periodic socket sweep reports an unavailable session store as `SESSION_REVOKED` / 1008**, where admission says 1013 (Codex). It still denies. Proposed as a Low item, **CORTEX-SEC-011**.
5. **Unchanged and deferred** as instructed:
   - remote-ban propagation (federation workstream);
   - automatic logout retry;
   - real-device presentation of the notice.

## 10. Limitations

**Race coverage:**
- Races were tested deterministically for the home-node await only.
- The `bcrypt` await in `/api/auth/refresh` goes through the same helper and transaction, but no race was forced on it; its normal path is covered by existing suites.
- No multi-process test was run. Cortex runs as one process, and the in-memory parts (sockets, `deadRefreshFamilies`) are per process. The `BEGIN IMMEDIATE` serialisation is what extends the guarantee across connections; it is argued above, not tested across processes.

**Federation paths:** the node-status teardown runs for every caller of `updateFederationNode`, but it was tested through the admin routes only. The protocol accept paths were not driven.

**Faults:** faults were injected by wrapping database methods, not produced by real disk failures.

**Client:** verified in jsdom only.

**Configuration:**
- The preflight can't see variables a process manager injects unless it is run with them; the procedure says so and gives the count check.
- The server's boot refusal is the backstop.

**Media capabilities** (attachment cookies, recording grants) were not re-examined (Codex's note). Nothing here claims they end with a session.

**Answer authenticity:** the home node's standing answer is authenticated by HTTPS to the paired base URL, not by a signature on the answer. This is an observation for the federation workstream, not a demonstrated defect.

## 11. Recommended focused verification

1. **The production counterexample:** Codex's exact boot command against `c4141c0`. Expected: exit 1, the FATAL line, no data files.
2. **Logout:**
   - tracking-off SQLite: expect `revoked: false`, the token still works, refresh 401;
   - a repeat logout: expect `already_revoked`;
   - a revoked row with a live family: expect 401.
3. **The renew and refresh races** with a held home-node answer, for sign-out, Force Logout and ban. Then the same with the re-check stripped.
4. **Force Logout:**
   - two devices and an unrelated account;
   - a revocation failure answers 503 and closes nothing;
   - moderator versus admin.
5. **Peer teardown:**
   - an injected failure in `revokeCrossPortLoginsForNode` on suspend, delete and restore;
   - restoration after a failed per-request teardown.
6. **The preflight:** run it on a synthetic `.env` with decoy secrets; check its output carries no values and its exit codes.
7. **Re-read the raw baseline TAP** to confirm the §6.2 classification.
