# Batch 1C independent acceptance verification

**Batch 1 disposition: NOT ACCEPTABLE — CONFIRMED MATERIAL BLOCKER.** The two SEC-001 log sinks pass targeted verification. The SEC-006 owner procedure correctly reports the original corrupt-archive fixture as incomplete, but a genuine gzip archive with damaged magic bytes still yields a complete inspection and a false zero.

## Reviewed scope and preservation

Reviewed local `fix/audit-batch-1` at `69cf1aa905482d96b4971552468ef95469fe40a3`. The branch was two commits ahead of its locally recorded remote-tracking ref. The diff from `05d0691` is confined to the two application log sinks and their helper, synthetic tests and fixtures, the replacement inspection script and procedure, the ledger, handoff and unreleased changelog. SUP-001, QUAL-002 and QA-001 were not reopened. No dependencies or version fields changed in this diff.

The unstaged Package.swift edit retained its recorded hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4`. CLAUDE.md and the two earlier verification reports matched the handoff SHA-256 evidence. No existing code, tests, reports, memory or instructions were edited by this review. Historical byte identity of external memory was outside this targeted check. No deployed service, real nginx or PM2 data, or existing account was accessed.

## CORTEX-SEC-001 · VERIFIED — ACCEPTABLE

`server/lib/log-fields.js` builds the legacy warning from enumerated methods, one of four code-defined matched route templates, the literal recognized query key `token`, a count of other keys, and an authenticated ID only if it matches the generated UUID form. The RSS line uses a positive safe-integer server-assigned feed position, a fixed source list and scheme label, and constant failure descriptions selected by exact code or name lookups. Raw error codes, request segments, feed labels, hostnames, URL userinfo and error messages are excluded. The helper falls back to fixed text if input access fails.

The independently executed tests reproduced all four previous marker cases in the old helper, and verified that feed labels, path segments, query names and error codes no longer reach the new output. The host marker was also covered. HTTP tests confirmed a query-authenticated legacy write returned 201 with deprecation headers, the matched route remained identifiable, and synthetic query values, URL userinfo and encoded content stayed out of corrected logs. RSS tests preserved actionable failure classes for userinfo, refusal and connection closure. The isolated suite also passed its synthetic baseline comparisons. This disposition covers the two specified sinks.

## CORTEX-SEC-006 · PARTIALLY CORRECTED

The original synthetic corrupt PM2 archive reproduces the false zero under 06A. Under 06B it is marked `CORRUPT ARCHIVE`, the count is labeled incomplete, and the final verdict is `INSPECTION INCOMPLETE`. The two awk variants also cover truncated archives, CRC failure and credential-free output for representative fixtures. Read statuses and lower bounds are visible. Expiry remains an unverified claim and the report is for manual interpretation, including when the script exits zero with an incomplete verdict.

**Remaining acceptance blocker.** At `docs/audits/claude/independent-review/06B-nginx-exposure-check.sh:127`, the shared reader uses `gzip -cdf` for every file. With `-f` and stdout output, gzip copies unrecognized input as plain text rather than rejecting it. A `.gz` archive whose magic bytes are damaged therefore bypasses decompression and returns success. The script counts compressed bytes as if they were log text and can report a false complete zero.

Independent synthetic reproduction used a normal nginx access fixture, a synthetic nginx config file, and a PM2 archive created by piping `DEPRECATED synthetic` with a trailing newline into gzip. The fixture then replaced the first two archive bytes using `printf 'XX' | dd of="$fixture/pm2/cortex-api-out.log.1.gz" bs=1 count=2 conv=notrunc status=none`. Running 06B with `NGINX_T_FILE`, `LOG_DIR`, `PM2_LOG_DIR` and `HOME` pointed at the fixtures, plus `SKIP_HOST_CHECKS=1`, returned exit 0. It printed `status: read in full`, `result: zero matches (file read in full)`, and `INSPECTION COMPLETE`. That is the same misleading outcome the procedure is meant to prevent, with a different kind of archive damage.

Use strict decompression for files with a known compressed suffix and a separate reader for plain logs. Add the damaged-header fixture and verify it yields an incomplete verdict without replaying decompressor stderr or log bytes. This is a targeted owner-tool correction. Deferred scoped media authorization, broader logging coverage and physical-device checks are separate workstreams.

## Execution record

Tests used a disposable Git archive under /tmp. The repository itself was never mounted in the container. Existing server dependencies were mounted read-only. Empty server/data and dependency mount points were created in the archive.

| Command | Result |
| --- | --- |
| `docker run --pull=never --rm --network none --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$snapshot:/w:ro" -v "$PWD/server/node_modules:/w/server/node_modules:ro" -w /w node:24-trixie-slim sh -c 'ls /sys/class/net; node -v; node --test --test-force-exit tests/log-redaction.test.cjs'` | Exit 0, 39 passed, zero failures or skips. Disposable synthetic accounts and loopback services. |
| `env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$snapshot" node --test "$snapshot/tests/nginx-exposure-check.test.cjs"` | Exit 0, 27 passed, zero failures or skips. Both gawk and mawk. |
| 06B with the synthetic damaged-header PM2 fixture described above | Exit 0, false complete verdict reproduced. |

Full suites and previously accepted findings were outside scope. Resolve the script blocker and reverify the focused case before accepting Batch 1 or recommending a standalone 2.179.1 release. No corrective change, release or Batch 2 work was performed.
