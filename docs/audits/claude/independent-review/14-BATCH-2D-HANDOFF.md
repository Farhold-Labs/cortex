# 14 — Batch 2D handoff: renewal lineage and preflight parity

**For Codex's independent verification.** Batch 2D makes exactly the two corrections the owner authorised (2026-12-03) after Codex's verification of 2B and 2C (`docs/audits/codex/BATCH-02BC-INDEPENDENT-VERIFICATION.md`, reviewed at `ebe5eacd36a32620f695d60f65476d6366fefbe9`).

| # | Codex finding | Classification by Codex | Correction |
|---|---|---|---|
| 1 | Two concurrent legacy renewals can fork a login's lineage, so a replacement survives a successful logout | Confirmed material blocker (by source inspection; not executed) | §2 |
| 2 | The preflight ignores `DOTENV_CONFIG_PATH` and the other `dotenv/config` options, and reports PASS where the server refuses | Deployment qualification | §3 |

**Status:** implemented and verified locally by Claude. Nothing here is independently verified, and Batch 2 remains unaccepted.

**What this batch did not change:**
- The version stays 2.179.1.
- No dependency changed.
- Nothing was pushed, merged, tagged or deployed.
- No real server, account, log or federation peer was touched. All tests used synthetic accounts and throwaway directories, on loopback.

## 1. Branch

- **Branch:** `fix/audit-batch-2`, continued from `ebe5eac`. There was no rebase, reset, amend or force.
- **Commit:** one local commit holding both corrections, their tests, the documentation and the evidence.

## 2. Concurrent legacy renewal lineage

### 2.1 The defect, as Codex described it and as reproduced

**The code at `ebe5eac`:**
- `authenticateToken` stores the session row's family on the request (`req.sessionFamilyId`) before the route runs.
- `/api/auth/renew` then awaits the home node, for a cross-port person.
- Inside the issuing transaction, the route re-checked the session's validity but took the lineage from the request: `currentFamilyId(req) || 'lin-<new>'`.
- `setSessionFamily` writes only where `family_id IS NULL`, and its "0 rows" answer was ignored.

**The failure, step by step:**
1. Two renewals of one family-less legacy token both captured "no lineage" before the wait.
2. The first to resume gave the original row lineage L1 and minted its replacement under L1.
3. The second found the row still valid, minted under a fresh L2, and its write changed nothing.
4. A logout with the original ended L1 and answered `revoked: true`, but the L2 replacement kept working.

**Reproduced here by executing it.** The new test holds both renewals at a stand-in home node, then answers one, waits for its response, and answers the other. On `ebe5eac` the test fails with "the second replacement is refused after the sign-out: 200 !== 401". The counterfactual (§4) shows on the current harness that the second replacement still answers REST with 200 and opens a socket after a sign-out answered `revoked: true`.

### 2.2 The correction

**`server/database-sqlite.js` `adoptSessionLineage(tokenHash, proposed)` (:12588).**
- It sets `family_id = proposed` only where it is null, then reads `family_id` back and returns what the row actually holds.
- Called inside the issuing transaction, it returns either the value it just wrote or the one a renewal that committed earlier wrote.

**`server/server.js` `/api/auth/renew` (:6701; the comment at :6754).** Inside the existing `atomically()` block:
1. `claimed` is the token's own `fam` claim. It is fixed at signing, so it is authoritative when present.
2. `stored` is the session row's `family_id`, read now. `req.sessionFamilyId` is no longer consulted here.
3. `authorisationAtIssuance` gets `claimed || stored`.
4. If neither exists, the lineage is `adoptSessionLineage(...)`. The token is minted only against the returned value. A null return, which can't happen for a row just found valid, throws, and the route answers 503 with nothing issued.
5. With tracking off (development only, no rows), a fresh lineage is used as before.

The access-session rows are created from the token's `fam` (`createSession`, unchanged). The original row and every replacement therefore carry one lineage. The 2B logout, which ends the family's or lineage's sessions and refresh tokens, now reaches all of them.

`setSessionFamily` is no longer called by the server. I kept it because the counterfactual that restores the 2C text needs it.

### 2.3 The invariants

| Invariant (authorisation §1) | Evidence |
|---|---|
| Concurrent renewal cannot create separate revocation boundaries | T1: both replacements carry the same `fam`, and `user_sessions` holds exactly one distinct lineage for the original and both replacements |
| All replacements remain associated with the original login | T1, T3 |
| Successful logout invalidates every replacement | T1: after logout with the original, all three tokens are refused for REST (401), socket and renewal. A second logout with a replacement answers `already_revoked`, which confirms the whole lineage is gone |
| Revocation can't be circumvented by concurrent renewal or refresh | The 2B and 2C tests of a revocation landing during a pending renewal or refresh still pass (sign-out, Force Logout, ban, disable) |
| Unrelated device sessions unaffected | T1: a second legacy login of the same person keeps REST and socket |

**T3** covers renewing the original and its first replacement at once. Presenting the replacement retires the original (its `rep` claim, v2.146.1), so the original's renewal may be refused (401). Whatever is issued shares the lineage, and one logout ends it all.

### 2.4 The password refresh boundary

Codex asked for `/api/auth/refresh` (password) to be either kept in the lineage or documented as a boundary. The authorisation does not cover redesigning it, so it is **documented, not changed** (`docs/API.md`, `POST /api/auth/refresh`).
- **It is a new login.** The password is proven again, and it gets its own refresh family when `supportsRefresh` is set.
- **What a sign-out with the old token ends.** Before the new token is first used, it ends the old login only.
- **What ends the new login:** a sign-out with it, "Logout all other devices", or Force Logout, ban or disable.
- **The 2B re-check still applies.** The session, account and standing are checked after the bcrypt await, in the issuing transaction, so a revocation that completed during the await is not outlived.

If the owner wants it treated as a renewal instead, that is a design change for a later batch (§7).

## 3. Preflight consistency

### 3.1 The defect, reproduced

**How the server loads its settings.** It loads them with `import 'dotenv/config'`, with PM2 starting it in `server/`. In dotenv 17.2.3, `config.js` builds its options from `DOTENV_CONFIG_PATH`, `_ENCODING`, `_QUIET`, `_DEBUG`, `_OVERRIDE` and `_DOTENV_KEY`, then from `dotenv_config_<option>=…` arguments. A relative path is taken from the working directory.

**What the preflight did instead.** At `ebe5eac` it always read `<serverDir>/.env`.

**Codex's counterexample, reproduced before any change:**
- **Setup:** synthetic files only. `<dir>/srv/.env` has production rules with `USE_SQLITE=true`; `DOTENV_CONFIG_PATH` names `<dir>/alt.env`, which has production rules with `USE_SQLITE=false`.

| Check | Exit | Result |
|---|---|---|
| `node tools/check-session-config.mjs <dir>/srv` | 0 | `RESULT: PASS` |
| The server's loader plus the shared policy, run in `<dir>/srv` | 1 | Fails the policy |

### 3.2 The correction

`tools/check-session-config.mjs`:
- **Same options as the server.** It builds the options exactly as `dotenv/config` does: `Object.assign({}, require('dotenv/lib/env-options'), require('dotenv/lib/cli-options')(process.argv))`. Both modules are exported by dotenv.
- **Same directory as the server.** It runs `process.chdir(serverDir)` before loading, so a relative path and the default `.env` resolve as they do at boot.
- **Same dotenv as the server.** It uses the server directory's own dotenv when that directory has one, and otherwise the repository's.
- **Arguments.** `dotenv_config_…=` arguments after the server directory are honoured, so an owner whose server is started with them can pass the same ones.
- **What it prints:**
  - whether a custom file was named, without its path;
  - the names of any loader options in use;
  - as before, never a value.
- **Logging.** dotenv's own logging is forced off: `quiet: true`, `debug: false`. Its log lines print the file path, and in debug mode setting names. That changes nothing that is loaded.

`docs/DEPLOYMENT.md`:
- step 1 says it follows the server's loader;
- step 2's count now includes `DOTENV_CONFIG` and `dotenv_config`;
- a paragraph says to run the preflight with the same variables and arguments as the server.

Server startup is unchanged. It was already fail-closed, and T5 confirms it refuses under the counterexample before creating any data.

### 3.3 What remains outside the guarantee

Unchanged from 2B: the preflight sees only the environment it is run with. A variable set by PM2's ecosystem file, a systemd unit or a shell profile is seen only if the preflight is run under that same environment. The server's boot refusal and its `Session storage:` line remain authoritative. It does not open the database.

## 4. Tests

These are in `tests/auth-session-integrity.test.cjs`.

**Harness changes:**
- `homeGate().releaseOne()` answers only the oldest held question.
- New strip `STRIP['2C renewal lineage snapshot']` restores the exact 2C renewal text.
- Two existing strips now match the new text: `renew issuance recheck` and `renew lineage` (the latter now disables the adoption block).

| # | Test | Shows |
|---|---|---|
| T1 | two concurrent renewals of one login stay one login, and signing out ends both replacements | §2.3 |
| T2 | counterfactual (`2C renewal lineage snapshot`) | Different `fam`; logout answers `revoked: true`; the first replacement 401; **the second 200 on REST and admitted on a socket** |
| T3 | a renewal racing a renewal of its own replacement stays in the same lineage | §2.3 |
| T4 | the preflight agrees with the server's own loader in every case, and prints no value or path | Eight cases (below), each judged by the preflight and by a reference that runs the server's own `import 'dotenv/config'` in the server directory, then the shared policy. Same exit code, expected PASS or FAIL, no `SYNTHETIC` decoy value, no temp path |
| T5 | under the Codex counterexample the server itself refuses to start | The real server copy, `DOTENV_CONFIG_PATH` to the JSON-storage file, no `NODE_ENV`: exit 1, the production refusal, no data files |
| T6 | counterfactual: the 2C preflight passes the counterexample | The tool from `ebe5eac` (`git show`), beside a link to `server/`: exit 0, `RESULT: PASS`, while the reference exits 1 |

**T4's eight cases:**

| Case | Expected |
|---|---|
| Codex's counterexample | FAIL |
| Custom path to a good file while `.env` would fail | PASS |
| Relative `DOTENV_CONFIG_PATH` resolved from the server directory | FAIL |
| `DOTENV_CONFIG_OVERRIDE=true` lets the file beat a good inherited value | FAIL |
| The same without override | PASS |
| A `dotenv_config_path=` argument | FAIL |
| A missing custom file, so only inherited variables | FAIL |
| The ordinary case | PASS |

## 5. Commands and results

| Run | Command | Exit | Result |
|---|---|---|---|
| Counterexample, before the change | the preflight and the reference loader, synthetic files (§3.1) | 0 and 1 | Reproduced |
| Both auth suites, current tree | `timeout 1500 node --test --test-concurrency=4 --test-reporter=tap tests/auth-session-integrity.test.cjs tests/client-logout-result.test.cjs` | 0 | 119 tests, 119 pass: 113 at 2C plus 6 new. 31 top-level counterfactuals: 29 at 2C plus T2 and T6 |
| Full suite | `timeout 2400 npm test` | 0 | 1164 tests, 1164 pass, 0 skipped: 1158 at 2C plus 6 |
| Schema check | `timeout 60 node tools/generate-schema.mjs --check` | 0 | No schema change |
| Baseline: 2D tests on `ebe5eac` | the server, tools and tests at `ebe5eac` with the current test file; `--test-name-pattern="^2D" --test-skip-pattern="counterfactual"`, `timeout 900` | 1 | 4 tests: 2 fail, 2 pass |

**Baseline classification. Both failures are behavioural.**

| Test | At `ebe5eac` |
|---|---|
| T1 | **Fails:** "the second replacement is refused after the sign-out: 200 !== 401". The defect itself, executed |
| T4 | **Fails** at its first case: the preflight disagrees with the server's loader (it printed `server/.env: read` and PASS). The case loop stops at the first failure, so the other seven cases were not run at the baseline |
| T3 | **Passes:** a replacement's own `fam` claim was never affected. Regression guard |
| T5 | **Passes:** the server was already fail-closed, as Codex found. Guard |

**Raw output** is in `evidence/14-batch-2d-current.tap` and `evidence/14-batch-2d-baseline-ebe5eac.tap`, sanitised as in 2C: JWTs, `cxr_` tokens, local paths and trailing whitespace.

## 6. Preserved

- **Untouched:** `client/ios/App/CapApp-SPM/Package.swift` (modified in the working tree, blob `8e1a36737abb9c207e8e75be6367e6dee05cacf4`, not staged), CLAUDE.md, Claude memory, all Codex reports (including the untracked `BATCH-02BC-INDEPENDENT-VERIFICATION.md`), and all earlier handoffs and evidence.
- **Unchanged and still passing:** the Batch 2, 2B and 2C behaviour and its tests.
- **Not changed:** SEC-011, remote-ban propagation, automatic retries and federation protocol events.

## 7. Limitations and owner decisions

- **Single process.** Ordering is forced in one process. Across processes it rests on `BEGIN IMMEDIATE` and was not tested; this is a standing qualification.
- **Two-renewal coverage.** The test uses the cross-port renewal, whose await is the home node. A local person's renewal has no await, so its two requests can't interleave inside the route.
- **Owner decision on the password refresh.** `/api/auth/refresh` is documented as a new login (§2.4). Keep that boundary, or schedule making it a lineage-preserving renewal.
- **Preflight environment.** The preflight still cannot see a process manager's environment unless run under it (§3.3).
