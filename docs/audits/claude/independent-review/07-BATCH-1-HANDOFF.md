# 07 — Batch 1 handoff for independent verification

**From:** Claude (Opus 5.5).
**For:** Codex, or any reviewer independent of the author.
**Date:** 2026-12-02.

**Authority.** The owner's "Revised Remediation Authorization" of 2026-12-02 authorises **batch 1 only**. Nothing has been committed, pushed, merged or deployed.

## State to verify against

- **Branch:** `fix/audit-batch-1`, local only and uncommitted, created from `develop` at `5b4836e12b686a610d921ece6db70a1a16a0000c` (the audited commit).
- **The owner's `client/ios/App/CapApp-SPM/Package.swift` change** is untouched, with blob hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4` before and after. It shows as modified because it was modified before this work began. **Don't commit it.**
- **Version:** 2.179.1 in the five places CLAUDE.md lists, plus both lockfiles (a version-only change, checked with `git diff`).
- **Not updated on purpose: the `Current version` line in CLAUDE.md.** The owner directed that instruction files be preserved during remediation. Updating it is an owner decision at release time.
- **Not modified:**
  - `docs/audits/codex/`;
  - the earlier Codex-written files in `docs/audits/claude/`;
  - `independent-review/00`–`04`;
  - Claude memory (the `~/.claude/projects/…/memory/` directory);
  - `CLAUDE.md`.

  The integrity check below covers them.

## What changed

| Finding | Files | What to check |
|---|---|---|
| CORTEX-SUP-001 | `tools/audit-gate.mjs` (rewritten around a pure `evaluate()` and `runNpmAudit()`); `tests/audit-gate.test.cjs`; `tests/fixtures/audit-gate/*.json` (real npm 11 output) | A pass needs a complete npm 7+ report whose counts match its entries, from an npm run that exited 0 or 1 on its own. Everything else exits 2. The severity policy and the `EXCUSED` handling must be unchanged: compare the old loop at `5b4836e:tools/audit-gate.mjs` lines 47–57 with section 6 of `evaluate()`. |
| CORTEX-SEC-001 | `server/lib/redact.js` (new); `server/server.js` (an import, the deprecated-route warning, the RSS error log); `tests/log-redaction.test.cjs` | No credential in the warning or the RSS error. The diagnostic content is kept. URL authentication is **not** changed (out of scope). |
| CORTEX-QUAL-002 | `client/src/components/messages/Message.jsx`; `tests/client-source-warnings.test.cjs` | One `transition` key. Its value while not settling equals the previously effective value (`background 0.1s ease`); while settling it adds the transform. |
| CORTEX-QA-001 | `tests/communities-model.test.cjs` (comment only) | No assertion changed: `git diff` shows only comment lines. |
| CORTEX-SEC-006 (assessment) | `docs/audits/claude/independent-review/06-NGINX-EXPOSURE-ASSESSMENT.md` | The repository evidence is accurate; production exposure is marked unverified; no step prints a token. |
| Records | `CHANGELOG.md` (2.179.1, unreleased); `independent-review/05-REMEDIATION-LEDGER.md`; this file | — |

## Verification procedure

Run from the repository root on the branch, with Node 24, in a checkout that has `server/node_modules` and `client/node_modules`.

```bash
# 1. The batch's own tests
node --test tests/audit-gate.test.cjs tests/log-redaction.test.cjs tests/client-source-warnings.test.cjs

# 2. Everything else still passes
npm test
node tools/generate-schema.mjs --check
node --check server/server.js

# 3. The gate against the real registry (needs network)
(cd server && node ../tools/audit-gate.mjs); echo "server: $?"    # expect 0
(cd client && node ../tools/audit-gate.mjs); echo "client: $?"    # expect 0

# 4. The gate when it has no result (expect exit 2 and "not a clean audit", never "audit clean")
(cd server && env -i PATH=/nonexistent "$(command -v node)" ../tools/audit-gate.mjs); echo $?
(cd server && npm_config_registry=http://127.0.0.1:9/ node ../tools/audit-gate.mjs); echo $?

# 5. No compiler warnings in the client build (only the existing chunk-size notice should appear)
(cd client && npx vite build --outDir "$(mktemp -d)" 2>&1 | grep -iE 'duplicate|warning' )
```

My results on the dev box, 2026-12-02:
- **Step 1:** 41 + 12 + 4 tests passed.
- **Step 2:** 952 tests passed, the schema check passed (359 objects), syntax OK.
- **Step 3:** both 0 (461 and 627 dependencies).
- **Step 4:** both 2.
- **Step 5:** only "Some chunks are larger than 500 kB".

**Counterfactuals.** Each security fix's test is shown to fail without the fix:
- **SUP-001**, inside the test: `oldDecision` is the pre-fix logic copied verbatim and must return 0 for six failing inputs. By hand: `git show 5b4836e:tools/audit-gate.mjs` run against a fake `npm` exits 0 with "audit clean" for empty output, `{}`, an npm killed by SIGKILL, and no npm at all (done; recorded in the CHANGELOG entry).
- **SEC-001**, inside the test: the server is copied with `${redactUrl(req.originalUrl)}` changed back to `${req.originalUrl}`, and the token must then appear in its output.
- **QUAL-002**: put `5b4836e:client/src/components/messages/Message.jsx` in place and run `tests/client-source-warnings.test.cjs`. It fails with `Message.jsx:306 duplicate-object-key` (done, then restored). The test also proves the detector fires, on a snippet.

**Suggested independent checks beyond mine:**
- Read `redact.js`'s parameter list for names Cortex uses that it misses, and for names so broad that redaction would destroy useful diagnostics.
- Confirm `evaluate()`'s consistency rule (the metadata counts equal the entries per severity) against npm's source for the npm version CI uses. I confirmed it only against real npm 11.6.2 output.
- Check whether any other server log site prints a request URL or query. I searched for `req.originalUrl`, `req.url`, `req.query` and `url` variables in `console.*` calls, and found only the two sites fixed.

## Not verified by me

- **The swipe animation on a device or in a browser.** Only the source and the compiler output were checked.
- **The gate on GitHub's runners.** Its tests need `/bin/sh`, `/bin/cat`, `/bin/sleep` and `kill`, all present on `ubuntu-latest`. I didn't push, so CI hasn't run.
- **Production nginx configurations and logs:** not inspected, by instruction. See 06 for the owner's read-only steps.
- **npm versions other than 11.6.2.**

## Decisions still open (owner)

1. **nginx:** run the read-only checks in 06 on each server. Then decide on the `cortex_noquery` log format, what to do with existing logs, and whether `landing/nginx.conf` and `DEPLOYMENT.md` adopt the format.
2. **Release:** whether 2.179.1 ships alone or waits for batch 2. On release, the CLAUDE.md `Current version` line needs updating (an instruction-file change).
3. **Batch 2 prerequisites:**
   - intended behaviour for each storage backend (SQLite; JSON, which is to be refused or retired) and account type (local, cross-port);
   - what the client says when logout is incomplete.
4. **Batch 3:** the concurrency test design. Per the owner, the current synchronous handler must not be the permanent guarantee.
5. **Batch 4:** the scoped media-token design, to be reviewed before any implementation.
6. **Batch 5:** the message HTML and CSS policy.
7. **ARCH-002:** whether anything still calls `/api/messages*` (06, step 7) before any retirement.
8. **Batch 7:** where the shared owner directives live, so both agents read them.
9. **The coding pause:** it stays in force for everything except authorised batches. The memory note recording it was **not** changed, by instruction.

## Environmental limitations

- **Dev box only:** all work was done on the dev box (192.168.33.13). No other server was contacted.
- **No live servers or browsers:** the redaction test boots a disposable server on 127.0.0.1 with a throwaway database. No browser automation was used.
- **Network calls:** the real-registry gate runs and one throwaway audit (lodash, minimist, node-fetch, in the session scratch directory) contacted the npm registry, as CI does.
- **The served client was not rebuilt:** the client build for warnings went to a temporary directory. `client/dist`, which the dev site serves, was not rebuilt.

## Integrity check

```bash
git rev-parse HEAD                                          # 5b4836e12b686a610d921ece6db70a1a16a0000c
git hash-object client/ios/App/CapApp-SPM/Package.swift     # 8e1a36737abb9c207e8e75be6367e6dee05cacf4
git diff --stat 5b4836e -- docs/audits/codex docs/audits/claude CLAUDE.md   # nothing tracked there; see below
```

The audit folders are untracked. Their SHA-256 checksums were recorded before batch 1 started and compared after it. The Codex reports, the earlier Codex-written files in `docs/audits/claude/`, `CLAUDE.md` and all 70 memory files were byte-identical. Only files 05, 06 and 07 of this folder are new.
