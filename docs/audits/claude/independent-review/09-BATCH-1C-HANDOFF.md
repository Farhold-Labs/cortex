# 09 — Batch 1C handoff (for Codex's independent verification)

**Batch 1C corrects the two items Codex found still open in its verification of 1B** (`docs/audits/codex/BATCH-01B-INDEPENDENT-VERIFICATION.md`, reviewing `05d0691`).

| Finding | What 1C corrects |
|---|---|
| **CORTEX-SEC-001** | The two log lines now print fixed values only |
| **CORTEX-SEC-006** (owner procedure only) | The inspection script no longer reports an incomplete read as a zero |

**Out of scope:**
- SUP-001, QUAL-002 and QA-001 are unchanged. Codex accepted them with qualifications.
- The SEC-006 media-token fix remains batch 4.

**Status: implemented and verified locally by Claude.** Nothing here is independently verified, and Batch 1 is not accepted. The version stays 2.179.1, unreleased.

## 1. Corrections implemented

### SEC-001 — fixed diagnostic fields

**Codex's finding.** 1B's helpers projected outside text: trimmed and scrubbed labels, any valid host, regex-shaped query names, raw path segments, and a code-shaped error name or code. A synthetic marker survived each of them.

**Correction.** `server/lib/log-fields.js` was rewritten. Neither line now contains text taken from the request, the feed configuration or the error.

**The deprecation warning** (`deprecatedCallLine`) prints the following:

| Field | Value | Source of safety |
|---|---|---|
| Method | `GET HEAD POST PUT PATCH DELETE OPTIONS`, else `OTHER` | enumerated |
| Route | `req.route.path`, only if it is in `DEPRECATED_ROUTES` (four literal templates in `server.js`), else `unlisted route` | code-defined, allow-listed; the request path is never used |
| Query | `token` if present (the one name in `DEPRECATED_QUERY_NAMES`), plus `+N other` | literal allow-list; other names are counted, never printed |
| User | `user-<uuid>` or `user-cp-<uuid>` (exact pattern), else `(id not in the generated form)` | the forms the server generates (`server.js` registration, `database-sqlite.js` cross-port accounts); the id comes from a JWT the server signed |

**The RSS failure line** (`feedFailureLine`) prints the following:

| Field | Value | Source of safety |
|---|---|---|
| Feed | its 1-based position in the configured list (`crawlFeedSources()` now records it before filtering), and which list: the crawl bar settings, or `NEWS_RSS_FEEDS` | an integer set by the server; non-integers print `?` |
| Scheme | `http`, `https`, `unsupported scheme` or `invalid URL` | enumerated |
| Failure | a class from a fixed table keyed on known codes and names (connection refused, connection reset, connection closed by the server, name lookup failed, timed out, host or network unreachable, TLS certificate refused, invalid URL, response too large, aborted, or that the URL contains credentials), else `other failure` | the code only selects a row and is never printed |

**Not logged any more:**
- the feed label, host and port;
- the error's name, code and message;
- the request path;
- unrecognised query parameter names.

**What remains:**
- The host is gone, and no explicit operator trust rule was added. The feed position identifies the feed in the admin's list instead.
- **Robustness.** Each builder reads only `typeof` string or integer values, never coerces an object, and catches everything, including throwing getters and a Proxy whose `ownKeys` throws. On a failure it falls back to a fixed line.
- **Defence in depth.** `redactSecrets()` still runs over the result. `redact.js` itself is unchanged since 1B.
- **Behaviour.** URL authentication, media authorisation and the deprecated routes' behaviour are unchanged.

### SEC-006 — inspection procedure read integrity

**Codex's finding.** 06A's PM2 section ran `gzip -cdf … 2>/dev/null | grep -c`, so a corrupt archive printed "DEPRECATED warnings 0, JWT-shaped strings 0", and the run ended "Done. Share this output as is".

**Correction.** The revised procedure is a new, clearly named version:
- `06B-nginx-exposure-check.sh`;
- `06B-NGINX-PROCEDURE-REVISED.md`, which states at the top that it supersedes 06A and that 06A must not be run.

06 and 06A are unchanged as the historical record.

**What 06B does:**
- **One read routine for every file, nginx and PM2 alike.** gzip's stdout goes to the counter. Its exit status and error text are captured and **classified** into a status, then discarded. They are never printed.
- **File statuses:**
  - `read in full`
  - `TRUNCATED ARCHIVE`
  - `CORRUPT ARCHIVE` (CRC error, format violation, invalid compressed data)
  - `UNREADABLE`
  - `NOT A REGULAR FILE`
  - `PROCESSING FAILED` (any other non-zero exit or error text, or a dangling symlink)
  - `UNKNOWN` (an END marker never arrived)
- **Results per file:**
  - A file read in full says "zero matches (file read in full)" or gives a count.
  - Any other file says "at least N … NOT a complete count", or prints no counts at all if it was not scanned.
- **Totals per pass:** read in full (with matches, with zero matches), unreadable, corrupt, truncated, not a regular file, failed or incomplete.
- **Section 8 verdict:** `INSPECTION COMPLETE` only if all of the following hold. Otherwise it reports `INSPECTION INCOMPLETE … LOWER BOUNDS`, with every reason listed.
  - the configuration was read;
  - each pass scanned at least one file;
  - every file was read in full;
  - every pipeline step exited 0 and the awk totals arrived;
  - the claimed-expiry count finished.

**Codex's other notes, also addressed:**
- **The expiry counter is a fixed command string.** Its JavaScript travels in an environment variable, so no path is put into shell syntax. The `--count-claimed-expiry` mode and the `SELF` path are gone.
- **Configuration-derived names are bounded.** `log_format` names, log paths and logrotate values are printed only if they use ordinary characters. Otherwise a placeholder is printed, and `stat` no longer prints the path.
- **"Share as is" is replaced** by "read it before sharing", because the output names log files and format names.
- **Section 1 now flags `$uri`** as carrying caller-chosen path segments.
- **The document states the intended log layouts, the detection limits and the parser's limits**, including that `;` or `#` inside a quoted format string is a known limit.

## 2. Files changed

**Code:**

| File | Change |
|---|---|
| `server/lib/log-fields.js` | Rewritten: `methodForLog`, `routeForLog`, `queryForLog`, `userIdForLog`, `deprecatedCallLine`, `urlSchemeForLog`, `urlHasCredentials`, `feedFailureClass`, `feedFailureLine`. 1B's `safeLabel`, `urlOrigin`, `errorKind` and `requestForLog` were removed, so nothing can reuse them. |
| `server/server.js` | The import; `crawlFeedSources()` records `position` and `list`; the RSS catch calls `feedFailureLine(src, err)`; `DEPRECATED_ROUTES` and `DEPRECATED_QUERY_NAMES` are defined, and the middleware calls `deprecatedCallLine`. |

**Tests and fixtures:**

| File | Change |
|---|---|
| `tests/log-redaction.test.cjs` | New unit and integration cases and a 1B counterfactual (section 4). The feed-server cleanup is registered before the server starts, so a failed start cannot leave it open. |
| `tests/fixtures/log-redaction/batch1b-log-fields.mjs` | Verbatim `git show 05d0691:server/lib/log-fields.js`. |
| `tests/fixtures/log-redaction/batch1b-log-lines.txt` | 1B's two log lines, verbatim from `05d0691:server/server.js`. |
| `tests/nginx-exposure-check.test.cjs` | Retargeted to 06B; adds the PM2 and nginx archive cases, the verdict, Codex's counterexample, and a 06A counterfactual. |

**Procedure:**

| File | Change |
|---|---|
| `docs/audits/claude/independent-review/06B-nginx-exposure-check.sh` | New, mode 755. |
| `docs/audits/claude/independent-review/06B-NGINX-PROCEDURE-REVISED.md` | New. |

**Records:**

| File | Change |
|---|---|
| `docs/audits/claude/independent-review/05-REMEDIATION-LEDGER.md` | Statuses; a 1C row. |
| `CHANGELOG.md` | A "Batch 1C" subsection under the unreleased `[2.179.1]`. |
| `docs/audits/claude/independent-review/09-BATCH-1C-HANDOFF.md` | This file. |

## 3. Counterexamples reproduced

Every marker and credential is synthetic. No real log, configuration or account data was used.

| Codex's counterexample | Reproduced as | 1B (verbatim fixture) | 1C |
|---|---|---|---|
| A feed label | feed named `SYNTH-LABEL-MARKER` (unit test, and HTTP via `/api/crawl/news`) | printed `"SYNTH-LABEL-MARKER"` | `feed 2 in the crawl bar settings (http): connection refused` |
| A feed host | `https://synth-host-marker.example/rss` (unit only; no DNS lookup in tests) | printed by `urlOrigin` | not printed |
| A request path segment | `PUT /api/messages/SYNTH-PATH-MARKER?token=…` (unit, and HTTP with query-token authentication) | printed | `PUT /api/messages/:id` |
| A query parameter name | `&SYNTH-QUERYNAME-MARKER=1` (unit, and HTTP) | printed | `[query: token, +1 other]` |
| An error code | `code: 'SYNTH-CODE-MARKER'`, `cause.code`, `cause.name` (unit; fetch's codes can't be injected over HTTP) | printed by `errorKind` | `other failure` |
| A corrupt PM2 archive | a format-corrupt `cortex-api-out.log.1.gz` alone in a synthetic PM2 directory | 06A: `DEPRECATED warnings 0, JWT-shaped strings 0` … `Done. Share this output as is` | `CORRUPT ARCHIVE …`, `NOT a complete count`, verdict `INSPECTION INCOMPLETE` |

**Also tested:** a truncated PM2 archive, a CRC-corrupt PM2 archive, a CRC-corrupt nginx archive, an nginx archive cut off in its header, a directory in the log directory, an unreadable file (as a non-root user), a failed counting step, and an empty run.

## 4. Regression tests

### `tests/log-redaction.test.cjs` (32 → 39 cases)

**Unit tests (`fixed log fields (batch 1C)`):**
- the five Codex markers;
- closed sets for method, route and user id;
- the failure-class table;
- hostile inputs (throwing getters, a throwing Proxy, `null`, a string thrown as an error, a non-integer position, an unknown list name);
- `urlHasCredentials`.

**Unit counterfactual:** 1B's verbatim helpers print all five markers.

**HTTP, deprecated routes:**
- Query-token authentication still works: 201, deprecation headers.
- The marker call is authenticated (not 401).
- The lines are exactly `POST /api/messages [query: token, +2 other] called by user user-<uuid>` and `PUT /api/messages/:id [query: token, +1 other] …`.
- No token and no marker appears anywhere in the server output.

**HTTP, RSS** (three failing feeds, on loopback only):
- The exact lines for userinfo, connection refused, and connection closed by the server.
- No secret, label, host or port appears.

**HTTP counterfactuals:**
- The pre-batch-1 line (exact, from `5b4836e`) leaks the token.
- Batch 1's RSS line leaks the feed password.
- **New:** 1B's lines and helpers print the path, query-name and label markers over HTTP, while still keeping out the token and the URL secrets (1B's own fixes held).

### `tests/nginx-exposure-check.test.cjs` (19 → 27 cases)

- **For both gawk and mawk:** the existing checks, plus the archive statuses, PM2 per-file statuses and totals, and the INCOMPLETE verdict with its reasons.
- **Separate tests:**
  - an empty run (INCOMPLETE, three reasons);
  - Codex's corrupt PM2 case;
  - **the 06A counterfactual** (false zero and "Done. Share this output as is");
  - a clean run (COMPLETE, three exact zeros);
  - `AWK=false` (INCOMPLETE, no zero).

## 5. Verification results

**Host:** Linux 6.8, Node 24.12.0, npm 11.6.2, gzip 1.12, GNU awk 5.2.1 and mawk. The logs are in the session scratchpad, not the repository.

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | `node --test tests/log-redaction.test.cjs` (after the change) | 0 | 39/39 |
| 2 | `node --test tests/nginx-exposure-check.test.cjs` | 0 | 27/27 |
| 3 | **Previous implementation:** `git archive 05d0691` into a scratch directory, overlaid with the **new** test files and fixtures, with 06A copied to the 06B path; `timeout 300 node --test --test-force-exit tests/log-redaction.test.cjs tests/nginx-exposure-check.test.cjs` | **1** | 59 tests: **28 failed**, 31 passed (detail below) |
| 4 | `node --test tests/log-redaction.test.cjs tests/nginx-exposure-check.test.cjs tests/audit-gate.test.cjs` | 0 | 130/130 (39 + 27 + 64) |
| 5 | `node --check server/server.js`, `node --check server/lib/log-fields.js`, `bash -n 06B-nginx-exposure-check.sh` | 0 | — |
| 6 | `npm test` (local, 2026-12-02T21:56:53Z) | 0 | **1029 tests, 1029 pass**, 0 fail, 0 skipped (1014 + 7 + 8) |
| 7 | **Isolated:** `docker run --rm --pull=never --name cortex-1c-isolated --network none --user 1000:1000 -e HOME=/tmp -v <snapshot>:/w:ro -v server/node_modules:/w/server/node_modules:ro -v client/node_modules:/w/client/node_modules:ro -w /w node:24-trixie-slim sh -c 'ls /sys/class/net; node -v; node --test tests/*.test.cjs'` (2026-12-02T21:59:27Z) | 0 | interfaces: `lo` only; Node 24.23.0; **1019 tests, 1011 pass, 0 fail, 8 skipped** |
| 8 | `node tools/generate-schema.mjs --check` | 0 | 359 objects, up to date |

**Detail of run 3 (the previous implementation, against the new tests):**
- **06A's failures are behavioural.** 06A reports no archive statuses, has no verdict, and does not say "Nothing scanned" for PM2, so 12 nginx cases fail (14 with the two awk parent tests). The 06A counterfactual passes.
- **The SEC-001 failures are at the interface:**
  - The 8 unit cases (9 with their parent) fail because 1B's module lacks the new functions.
  - The 5 HTTP tests stop at the server-copy setup, because the 1C log lines they swap are absent.
  - 14 + 14 = 28.
- **So the behavioural proof for SEC-001 is the counterfactual pair inside the suite.** 1B's verbatim helpers print all five markers (unit). 1B's verbatim lines, in a server copy, print the label, path and query-name markers over HTTP. Both are run on every `npm test`.
- **The first attempt at run 3 hung and was stopped.** When the setup assertion threw, the hang-up feed server created before it was never closed. The test now registers that cleanup first, and run 3 was repeated with the fixed tests.

**Detail of run 7 (isolated):**
- **The snapshot:** the tracked files plus the six new 1C files, copied from the working tree into a scratch directory and mounted read-only.
  - It excludes the owner's `Package.swift` edit, untracked files, `.git` and ignored files.
  - It adds empty `server/data` and `node_modules` mount points.
- **The container:** an existing local image (`sha256:b7a81c34…`); no pull, no network, a non-root uid, and no host environment passed except `HOME`.
- **The 8 skips** are the same environmental ones as in 1B: ffmpeg 3, gpg/zstd 4, gawk 1.
- **1019 = 1029 − 10:** the skipped gawk parent's 10 subtests never register. The mawk variant ran and passed.

## 6. Remaining limitations

**SEC-001:**
- **Only these two lines were changed.** Codex mentioned about 196 other whole-error logs in the server, which are out of scope (no logging refactor was authorised).
- **The host is no longer logged.** Diagnosing a feed now means looking up its position in Settings → Crawl bar config. Positions shift if the admin reorders or removes feeds.
- **User ids not in the generated form** (for example, demo seed accounts such as `user-mal`, or any legacy form) print as `(id not in the generated form)`.
- **The failure table covers the codes seen or expected from Node's fetch and TLS.** An unknown cause prints `other failure`, which is less specific than 1B's output.
- **The error-code case is unit-tested only.** fetch's codes can't be injected over HTTP. The host case is also unit-only, so that tests make no DNS lookups.

**SEC-006 procedure:**
- **Validated on synthetic files only.** Real gzip variants beyond 1.12, other locales (the script forces `LC_ALL=C`), and other kinds of compression are not exercised. `.xz`, `.zst` and `.bz2` are passed through undecompressed and show as unparsed lines, not as failures.
- **The classification depends on gzip's English messages.** Unknown text falls to `PROCESSING FAILED`, which still counts as incomplete.
- **"Read in full" means gzip finished cleanly.** It says nothing about what was rotated away beforehand.
- **The configuration parser is still simple** (see 06B, Limits).
- **The owner's runs on each server have not been done.** Each server needs two runs: the sudo run for nginx and a `cortex` run for PM2. Each run will say INCOMPLETE for the other half, as 06B explains.

**General:**
- **The full suite was not rerun by anyone independent.** Codex noted that no raw full-suite record was supplied for 1B. The raw logs are in the session scratchpad (`full-suite-1c.raw`, `docker-1c.raw`) and can be supplied, but they are not committed.
- **No browser or device checks were needed**, since no client code changed.

## 7. Repository integrity

| Check | Result |
|---|---|
| Base | `05d0691` on `fix/audit-batch-1`. No reset, rebase, amend or rewrite. |
| `client/ios/App/CapApp-SPM/Package.swift` | Still modified and uncommitted; blob `8e1a36737abb9c207e8e75be6367e6dee05cacf4` (unchanged) |
| `CLAUDE.md` | SHA-256 `466020ed…e8bec1`, unchanged; still says 2.179.0, deliberately |
| Claude memory | Not touched. The directory and `MEMORY.md` were last modified at 2026-12-02T09:30 local, before this batch. |
| Codex reports | `BATCH-01-…` SHA-256 `df09b994…a9cd5` and `BATCH-01B-…` SHA-256 `cee102a1…c25dd0`, both unchanged and untracked. The original reports under `docs/audits/codex/` and `docs/audits/claude/*.md` have no diff from `05d0691`. |
| Earlier procedure and handoff | `06-…`, `06A-…` (both files) and `08-BATCH-1B-HANDOFF.md` have no diff from `05d0691` |
| SUP-001, QUAL-002, QA-001 | `tools/audit-gate.mjs`, `tests/audit-gate.test.cjs`, `client/src`, `tests/client-source-warnings.test.cjs` and `tests/communities-model.test.cjs`: no diff |
| `server/lib/redact.js` | No diff (kept as defence in depth) |
| Version | 2.179.1 in `server/package.json`, `client/package.json` and `constants.js` (Android and iOS unchanged since batch 1) |
| Access | No production or development application data, real nginx logs or real PM2 logs were read. Every script run used synthetic overrides (`NGINX_T_FILE`, `LOG_DIR`, `PM2_LOG_DIR`, `HOME`, `SKIP_HOST_CHECKS=1`). Nothing was pushed, merged, deployed or released, and npm was not pinned. |

**Requested next step:** Codex's independent verification of 1C. Whether 2.179.1 ships, and anything in Batch 2, remain owner decisions.
