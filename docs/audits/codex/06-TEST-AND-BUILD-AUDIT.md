# Tests and builds

## Phase 3 · Executed and test sensitivity

A fresh tracked archive of tests/media-token-crypto.test.cjs, server/lib/media-token-crypto.js and server/package.json ran with Node v24.12.0 and an empty environment. Command was `env -i PATH=/usr/bin:/bin "$(command -v node)" --permission --allow-fs-read="$snapshot" --test --test-isolation=none --test-name-pattern='round-trip|unreadable token|old-form tokens' tests/media-token-crypto.test.cjs`. Exit 0, three selected tests passed. The separate case outside the name filter was unexecuted. Phase 2 results carry forward.

| Finding | Existing coverage and missing negative case |
| --- | --- |
| SEC-001 | No exact log assertion located in sampled suites. Assert redaction for sensitive URL fields in route and proxy log formatters. |
| SEC-002 | Session tests exercise healthy revocation. Add mandatory-table probe fault coverage in REST and socket authorization. |
| SEC-003 | Normal logout does not test either revocation write failing. Assert the response and both credential states under independent injected failures. |
| SEC-004 | Communities federation includes revoked-session socket denial and peer suspension. An immediate handshake test with a valid session and withdrawn standing is needed. |
| SEC-005 | Session suite opens one socket for logout and two for password change. Add two-device logout with an unaffected live connection. |
| FED-001 | Signature and Communities tests cover origin and trust, plus identity-binding idempotency. Add transient dispatch failure and successful retry, then successful duplicate suppression. |
| SUP-001 | Phase 2 reproduced empty stdout by making npm unavailable. Add process failure, malformed report and normal advisory fixtures to CI verification. |
| ARCH-001 and QA-001 | Schema gate and explicit Community column assertions do not establish older upgrades. Add populated historical fixtures and correct stale test guidance. |
| QUAL-001 | Existing sanitizer checks do not establish parity across all writers. Compare documented policy across entry points. |
| QUAL-002 | Build warned and passed. Verify the gesture in a browser and add a duplicate-key lint check if adopted. |
| AI-001 | Estimates are documentation measurements. Verify actual loaded sources and budgets in representative authorized sessions. |

The standard sandbox failed with the previously observed loopback error. `unshare --user --map-root-user --net true` exited 1 with `/proc/self/uid_map: Operation not permitted`. No new service integration, controlled application mutations, browser/native builds, lint, type checks, registry checks or historical upgrade runs occurred. On a reviewed network-isolated Linux runner with existing client/server dependencies, execute `npm test` and selected suites such as `node --test tests/session-revocation.test.cjs tests/password-reset-sessions.test.cjs tests/federation-signature.test.cjs tests/communities-federation.test.cjs`. Separate native toolchains and authorized registry access are still needed. No project lint/type-check commands were identified.

## Phase 2 execution ledger

Phase 2 supersedes the earlier execution status. All executions used tracked Git archives under `/tmp` and cleared inherited environment variables. The schema and database test archives linked existing server dependencies. The client build copied existing client dependencies and set a temporary HOME. Node was v24.12.0. The sandbox continued to fail with `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`. Narrowly scoped escalations ran the reviewed commands.

| Exact validation command or expression | Exit | Observed result |
| --- | ---: | --- |
| `env -i PATH=/usr/bin:/bin "$(command -v node)" --test tests/alert-priority-icons.test.cjs` | 0 | 3 passed, 0 failed, 0 skipped |
| `env -i PATH=/usr/bin:/bin NODE_ENV=test "$(command -v node)" --test tests/communities-model.test.cjs tests/communities-authorize.test.cjs` | 0 | 53 passed, 0 failed, 0 skipped, including parent counts |
| `env -i PATH=/usr/bin:/bin NODE_ENV=test "$(command -v node)" tools/generate-schema.mjs --check` | 0 | 359 objects matched, with 136 tables, 218 indexes and 5 triggers |
| `env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$snapshot" npm_config_offline=true npm --ignore-scripts run build` | 0 | Vite 6.4.5, 296 modules transformed, asset injection and output swap completed. Duplicate transition key at `Message.jsx:306`. |
| `version=$(node -p "require('./package.json').version") && rg -q "cortex-v${version}" dist/sw.js` | 0 | Service-worker stamp 2.179.0 verified |
| `env -i PATH="$snapshot" "$(command -v node)" tools/audit-gate.mjs` | 0 | Unexpected clean diagnostic with no npm executable. A confirmed gate test failure, never a dependency audit pass. |

The historical smoke command used `git show v2.150.0:server/schema.sql` as the fixture, then `env -i PATH=/usr/bin:/bin NODE_ENV=test "$(command -v node)" --input-type=module -e '<fixture driver>'`. The driver executed the tagged schema in `old.db`, inserted a synthetic row using `INSERT INTO users(id,handle,password_hash,display_name,created_at) VALUES(?,?,?,?,?)`, and opened it twice through `new DatabaseSQLite({ dbPath: "old.db" }).db`. Each boot asserted the display name, `integrity_check = ok`, and empty `foreign_key_check`, then closed the database. Exit 0. No comparison of all column definitions or production data was attempted.

Full integration, browser end-to-end, security, federation, native builds, dependency registry queries, lint and type checks were not executed. No lint or type-check entry point was established. The wider server tests require reviewed subprocess and outbound-service isolation. No dependency installation occurred.

No application tests, builds, lint, type checks, or schema checks were executed. There are no pass, fail or skip totals to report. No dependencies were installed. `git diff --check` exited 0 and is a whitespace check only.

| Procedure identified | Evidence or execution status |
| --- | --- |
| `npm test` / `node --test tests/*.test.cjs` | Root manifest and CI. Full-suite side effects unreviewed. |
| `node tools/generate-schema.mjs --check` | CI. Source inspected. Requires an appropriate installed SQLite binding and an isolated application import. |
| `npm run build` in `client` | CI and client manifest. `client/scripts/build.mjs` mutates staging and output directories. Run only in a disposable checkout. |
| Lint and type checks | No corresponding CI job or manifest script identified in the sampled checks. |
| Native builds and service-worker stamp | Native toolchains unverified. The stamp check is present in CI. |

WebSocket revocation, signature validation and attachments have targeted negative assertions. The attachment suite includes counterfactual checks designed to fail when safeguards are removed. Three media-access tests declare a conditional FFmpeg skip. Neither effectiveness nor actual skip counts were established here.

## CORTEX-QA-001 — Stale test comment misstates the schema gate

**Low · Confirmed · Testing guidance.** `tests/communities-model.test.cjs:48–53` says the schema gate compares only object totals. `tools/generate-schema.mjs:66–73,139–155` checks normalized SQL definitions and detects mismatches. The comment misdirects maintainers about what the gate catches. Update the explanation and retain the explicit migration assertions. Low complexity and no runtime impact. Verify the corrected wording against the tool. Introducing commit unverified.
