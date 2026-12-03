# 08 — Batch 1B handoff for independent verification

**From:** Claude (Opus 5.5), the implementing agent. **For:** Codex, or any reviewer independent of the author. **Date:** 2026-12-02.

**Authority.** The owner's "Batch 1B Corrective Remediation" of 2026-12-02. It authorises correcting only the Batch 1 deficiencies in `docs/audits/codex/BATCH-01-INDEPENDENT-VERIFICATION.md`.

**Status.** Nothing here is independently verified. Every result below is Claude's own and needs checking. Batch 1B is **uncommitted**. Nothing was pushed, merged, deployed, released or tagged, and Batch 2 has not begun.

## 1. Repository state, and the discrepancy Codex found

**State at the start of 1B, checked again at the end:**
- **Branch:** `fix/audit-batch-1`. **HEAD:** `4e25e01e44502fedf286105157149d13e449bc0a`.
- **History:** linear from the audited commit `5b4836e`.
  - `e4c6216`: the Batch 1 code, tests and version 2.179.1.
  - `4e25e01`: the audit documents.
- **`client/ios/App/CapApp-SPM/Package.swift`:** modified, blob `8e1a36737abb9c207e8e75be6367e6dee05cacf4`. That is the owner's change, unchanged from before Batch 1 and not staged.
- **Codex's report:** `docs/audits/codex/BATCH-01-INDEPENDENT-VERIFICATION.md` is untracked, SHA-256 `df09b994…7a9cd5`, unchanged since it was first read.

**The discrepancy.** 07 says "Nothing has been committed, pushed…". That was true when 07 was written. The owner then gave these instructions in the same session (times from the session transcript, UTC; reflog times in −05:00):

| Time | Owner's instruction (typed, not pasted) | What happened (reflog) |
|---|---|---|
| 18:24:52 | "commit the batch 1 changes to the branch" | 13:25:07 commit `e4c6216` |
| 18:25:18 | "commit the audit documents too" | 13:25:27 commit `4e25e01` |
| 18:26:56 | "push the branch" | 13:27:08 `origin/fix/audit-batch-1` "update by push" |
| 18:27:17 | "open the PR against develop" | PR #1248 opened (base `develop`) |
| 18:28:36 | A pasted "Authorize a local Git commit…" that said **not** to push | Arrived after the commits and the push; reported to the owner at the time, nothing redone |
| 18:29:40 | "check the CI status on PR #1248" | CI run `46941494467`: four jobs passed |

**Was the push authorised?**
- **Evidence for:** the owner's own typed message "push the branch", 12 seconds before the push.
- **Evidence against:** the later pasted authorisation said not to push. It arrived after the push.
- **Not established:** this transcript is the only record. Whether the owner meant the pasted text to supersede the earlier instruction can only be answered by the owner.

07 was **not** edited. It is a record of its moment, and this section is the correction. No history was rewritten: no reset, rebase, amend or force-push.

## 2. What Codex found, and what was done

### SUP-001: the dependency gate (Codex: partially corrected)

**Codex's counterexamples, reproduced as tests:**
1. **A zero-dependency "clean" report passed.** The test is the real server report with `metadata.dependencies.total` set to 0, judged against a lockfile listing 461.
2. **A dangling reference rode on another advisory's excuse.** The test has a `high` package `ghost` whose only `via` is `"nowhere"`, beside a real node-fetch advisory that is excused. Batch 1 passed it because it only checked that *some* actionable advisory existed.
3. **A stderr diagnostic was ignored on a clean run.** This is kept as correct behaviour: npm writes warnings to stderr on clean runs. The test uses a real one, captured from npm 11.6.2 (`npm warn Unknown env config …`).
4. **Found while fixing these:** batch 1 counted severities with `in`, so an entry with severity `constructor` passed as a valid severity.

**What the gate does now** (`tools/audit-gate.mjs`; the evaluation order is in the code):

- **Inventory.**
  - npm's own source (`@npmcli/arborist/lib/audit-report.js`) sets `metadata.dependencies.total = tree.inventory.size - 1`.
  - `npm audit` builds that tree from the lockfile (`loadVirtual`). So for a lockfile v2/v3 the total equals the number of `packages` entries other than `""`. Dev entries count too, because `--omit=dev` only filters what is *reported*.
  - **Confirmed against real projects:**

    | Project | Lockfile entries | npm's total |
    |---|---|---|
    | server | 461 | 461 |
    | client (502 of the entries are dev) | 627 | 627 |
    | workspace project (links included) | 5 | 5 |
    | empty project | 0 | 0 |
    | express fixture | 51 | 51 |

  - The gate reads `npm-shrinkwrap.json` first, then `package-lock.json`, as npm does, and requires an exact match.
  - Without a v2/v3 lockfile the total is not checked, and the clean line says so. npm refuses to audit without a lockfile anyway (`ENOLOCK`, checked).
  - **Zero stays legitimate** when the lockfile lists nothing.
- **Shape.**
  - Every entry must have: `name` (equal to its key), `isDirect`, a non-empty `via`, `effects` and `nodes` (string arrays), a string `range`, and `fixAvailable` (boolean or object).
  - Every advisory object must have: an integer `source`, plus `name`, `dependency`, `title`, `url` and `range`.
  - Severities are matched with `Object.hasOwn`.
- **Relationships.**
  - Every string in `via` must name an entry in the report.
  - Following the references, every package must reach an advisory at least as severe as itself. npm derives a package's severity from those advisories.
  - Circular, orphaned and understated entries all exit 2.
  - **Not required:** that `effects` mirror `via`. Real npm output breaks that: express's `via` lists `serve-static`, but `serve-static.effects` is `[]`. Requiring it would have rejected a legitimate report.
- **Policy: unchanged.**
  - Advisories at moderate or above fail unless excused, an excuse lapses on its date, and an unknown advisory severity fails.
  - The skip condition was rewritten with `isSeverity` but keeps its result for every input: an inherited name was already "not below moderate" in the old comparison.
  - `EXCUSED` is still empty.
- **Diagnostics.**
  - npm's error text and the last ten stderr lines are scrubbed (`redactSecrets`), put on one line and capped at 300 characters.
  - Note: npm 11.6.2 already masks registry userinfo itself (a raw run printed 0 occurrences of a synthetic password). The scrub is defence in depth, demonstrated with synthetic npm output in the tests.
- **npm versions.**
  - npm 11.6.2 (Node 24.12.0, which CI uses via `setup-node` 24) and npm 10.9.11 (installed into a scratch directory) printed **byte-identical** reports for the express fixture, and identical shapes and totals for server and client.
  - Supported producers: npm 7+ (`auditReportVersion` 2). Not tested: npm 7–9.
  - CI's npm is not pinned. Pinning it is an owner decision; the gate refuses any other report version (exit 2).

**Limit (unchanged in kind).** These checks catch incomplete and inconsistent reports. They cannot authenticate a report fabricated by a compromised npm.

### SEC-001: credentials in logs (Codex: partially corrected)

**Codex's counterexamples:**
- URL userinfo was kept.
- Fully percent-encoded embedded URLs were kept.
- The RSS catch logged arbitrary URL and error text.

All three are reproduced with synthetic credentials. The worst is real Node behaviour: a feed URL with `user:pass@` makes `fetch` throw `Request cannot be constructed from a URL that includes credentials: <the whole URL>`, and batch 1's helper left `user:pass@` in place.

**Implementation: structured fields first** (`server/lib/log-fields.js`, new):
- **Deprecated routes:** `⚠️ DEPRECATED: POST /api/messages [query: token, client, next] called by user writer`.
  - It logs the method, the path (`baseUrl + path`, no query) and the query's parameter **names**. No value is logged at all.
  - Names that aren't plain are counted, not printed (`+1 other`).
- **RSS:** `RSS feed error: "<admin label>" at <scheme://host:port>: <ErrorClass> <code>`.
  - The URL is reduced to its origin, which drops userinfo, path (a path can hold a key), query and fragment.
  - The error contributes only its class name and a code from it or its `cause`, each matched against a strict pattern. The message is never logged.
  - A URL with userinfo adds: "(the URL contains a user name or password, which fetch refuses)". It says so without saying what they are, which keeps the line useful.
  - Observed lines from the integration test:
    ```
    RSS feed error: "Userinfo feed" at http://127.0.0.1:37137: TypeError (the URL contains a user name or password, which fetch refuses)
    RSS feed error: "Path-key feed" at http://127.0.0.1:37137: TypeError ECONNREFUSED
    RSS feed error: "Hang-up feed" at http://127.0.0.1:37947: TypeError UND_ERR_SOCKET
    ```
- **Defence in depth** (`server/lib/redact.js`, kept and extended). It is still applied to the labels and the path. It now:
  - removes userinfo;
  - decodes percent-encoded runs and parameter values (up to 3 levels) and replaces the whole run if the decoded text holds anything it would remove;
  - matches a bare `token=…` in prose.

  Unchanged cases are tested, so ordinary diagnostics aren't destroyed: an encoded harmless URL, `My%20Report`, an email address, `a=b`, and ECONNREFUSED text.
- **Behaviour unchanged.** Query-token authentication still works (the test's legacy POST gets 201 with the deprecation headers), and media authorisation was not touched.

**Not claimed: exhaustive coverage.** Codex pointed at the Plex stream catch (`console.error('Plex stream URL error:', err)`). There are about 196 `console.error(…, err)` sites in `server.js`. What was checked:
- no thrown error in `server.js` or `server/lib` embeds a URL or token through a template;
- Node's `fetch` quotes the URL only in the userinfo case;
- other `fetch` failures say "fetch failed", with the address in `cause`.

So no leak is known there, but those sites were not converted, and SEC-001 should not be read as covering them.

### SEC-006: the nginx procedure only (Codex: not corrected, as planned)

- **Revised procedure:** `06A-NGINX-PROCEDURE-REVISED.md`, with the script `06A-nginx-exposure-check.sh`.
- **06 is unchanged** and kept as the historical record.
- **Codex's objections, and how each is handled:**

| Codex's objection | Handled by |
|---|---|
| Configuration lines printed (step 1) | Only presence of risky variables, counts and format names are printed |
| Script lines printed (step 6) | File names only |
| Request-shaped text in other fields | Only the request field is parsed; the same names elsewhere are counted separately |
| Dotted paths printed | Fixed route buckets; no path is printed |
| Case and encoding heuristics | Case-insensitive name list; encoded forms counted |
| Failure indistinguishable from zero | Each file is `UNREADABLE` or `DECOMPRESS FAILED`; lines that don't parse are counted |
| "Valid" meaning only a decoded `exp` | Reported as a "future CLAIMED expiry", with the warning; malformed values counted |
| Alternate destinations | Configured paths (including `location` overrides) scanned; syslog counted |
| Referer and User-Agent in the suggested format | New `cortex_minimal` format with only nginx-derived fields |

- **Other guarantees:**
  - Token values pass only over stdin, never in argv.
  - Nothing is written to disk.
  - The command typed holds nothing secret, so shell history holds nothing secret.
- **Validated** with synthetic logs under gawk and mawk: 19/19 (section 4).

**Disclosure.** During development the script was once run by mistake on the dev box (Claude's own machine). It was a stray `--help` probe, and the script has no help mode. It read that box's own nginx configuration and `/var/log/nginx`, and its output went to `/dev/null`. Nothing was printed, stored or sent. No other machine was touched, and no production system was accessed.

### QUAL-002: the swipe at runtime (Codex: verified statically, with qualifications)

The implementation was **not** changed. The check was run in headless Chrome 150 at 390×844, with mobile and touch emulation, against the dev box's own API (`localhost:3001`, account `mal`):
- The fixed client was built from the working tree.
- The pre-fix client was built from `git archive 5b4836e` in a scratch directory. The repository working tree was not touched this time.
- The pre-fix bundle hash (`index-C6m1VzRl.js`) is identical to what the dev site serves.
- **Procedure:** open "Welcome to Cortex", touch a message row, drag 50 px right (below the 72 px action threshold), release, then sample the row's computed `transform` every animation frame for 400 ms.

| Build | Transition during the drag | Transition after release | translateX per frame after release |
|---|---|---|---|
| Fixed | `background 0.1s` | `transform 0.18s ease-out, background 0.1s` | 50 50 42.6 35.6 29.2 23.3 17.8 12.9 8.6 5 2.2 0.5 0 … (0 reached at ~202 ms) |
| Pre-fix | `background 0.1s` | `background 0.1s` | 50 50 0 … (snap) |

No page exceptions occurred.

**Side effect on dev data:** opening the wave marks it read for `mal`.

**Not verified:**
- a real device;
- a full swipe past the threshold (left would pin, a write; not attempted);
- reduced-motion.

**Manual check for the owner (a phone with the deployed build):**
1. Open a wave.
2. Drag a ping right about a centimetre and let go before "RELEASE TO REPLY" appears.
3. The ping should glide back, not jump.

**The warnings test.** Codex noted that `client-source-warnings.test.cjs` fails on *any* esbuild warning. That is deliberate and stated in its header ("No client source file may carry a compiler warning"). Left unchanged.

### QA-001

Accepted by Codex. Untouched in 1B: `tests/communities-model.test.cjs` has no diff.

## 3. Changes in 1B (uncommitted)

**Modified:**
- `tools/audit-gate.mjs`
- `server/lib/redact.js`
- `server/server.js`: one import and two log lines
- `tests/audit-gate.test.cjs`
- `tests/log-redaction.test.cjs`
- `CHANGELOG.md`: a Batch 1B part under the unreleased 2.179.1
- `05-REMEDIATION-LEDGER.md`

**New:**
- `server/lib/log-fields.js`
- `tests/nginx-exposure-check.test.cjs`
- `tests/fixtures/audit-gate/`:
  - `batch1-audit-gate.mjs`: verbatim from `e4c6216`
  - `metavuln.json`: real npm 10/11 output
  - `npm-warning.stderr`: real npm 11 output
- `tests/fixtures/log-redaction/batch1-redact.mjs`: verbatim from `e4c6216`
- `06A-NGINX-PROCEDURE-REVISED.md`, `06A-nginx-exposure-check.sh`
- this file

**Not changed:**
- the version (2.179.1);
- `CLAUDE.md`;
- Claude memory;
- the Codex reports;
- 00–04, 06 and 07;
- `client/`: no diff;
- `Package.swift`.

## 4. Results (dev box, Linux, Node 24.12.0, npm 11.6.2, 2026-12-02)

| Command | Exit | Result |
|---|---|---|
| `node --test tests/audit-gate.test.cjs` | 0 | 64 tests, 64 pass, 0 skipped |
| `node --test tests/log-redaction.test.cjs` | 0 | 32 tests, 32 pass (2 HTTP suites + 2 HTTP counterfactuals) |
| `node --test tests/nginx-exposure-check.test.cjs` | 0 | 19 tests, 19 pass (gawk and mawk) |
| `node --test tests/client-source-warnings.test.cjs` | 0 | 4 pass |
| `node --test tests/communities-model.test.cjs` | 0 | 24 pass |
| `npm test` (= `node --test tests/*.test.cjs`), final tree, 20:15 UTC | 0 | **1014 tests, 1014 pass, 0 fail, 0 skipped** |
| `node tools/generate-schema.mjs --check` | 0 | 359 objects, up to date |
| `node --check server/server.js` | 0 | — |
| `npx vite build --outDir <temp>` in `client/` | 0 | Only the existing chunk-size notice |
| `(cd server && node ../tools/audit-gate.mjs)` | 0 | "audit clean at moderate and above (461 dependencies audited)" |
| `(cd client && node ../tools/audit-gate.mjs)` | 0 | "… (627 dependencies audited)" |
| `env -i PATH=/nonexistent node ../tools/audit-gate.mjs` (server) | 2 | "npm could not be started (not found)" |
| `npm_config_registry=http://127.0.0.1:9/ node ../tools/audit-gate.mjs` (server) | 2 | "npm audit failed: … ECONNREFUSED …" |
| The same with `http://ci-user:SYNTH-REG-PASS@127.0.0.1:9/` | 2 | 0 occurrences of the password in the output; npm itself also printed 0 |

**Full suite:**
- An earlier run, before the nginx tests existed: 995 tests, 995 pass, 0 fail, 0 skipped, exit 0.
- The final tree: 1014 tests, all passed (table above).
- Batch 1B adds 23 (audit gate) + 20 (redaction) + 19 (nginx) = **62 tests** to Batch 1's 952. The 952 already included Batch 1's 57.

**Counterfactuals, each shown to fail without the fix:**

| Fix | Counterfactual result |
|---|---|
| Gate | The batch 1 gate exits 0 for counterexamples 1, 2 and 4 (asserted in the test) |
| Helper | Batch 1's helper keeps the userinfo, quoted-userinfo, encoded-parameter and encoded-path examples (asserted) |
| Deprecation line | The pre-batch-1 line, in a disposable server copy, leaks the session token |
| RSS line | Batch 1's RSS line with batch 1's helper, in a disposable server copy, logs `SYNTH-FEED-PASS` |
| Swipe | The pre-fix build snaps (section 2) |

### 4a. The full suite, network-isolated

- **Host-level isolation is refused on this box:**
  - `unshare -rn`: "write failed /proc/self/uid_map: Operation not permitted", the same as Codex saw;
  - `bwrap --unshare-net`: "Failed RTM_NEWADDR";
  - `systemd-run --user -p PrivateNetwork=yes`: accepted but **silently not applied** (the registry was still reachable).
- **Docker works**, so the suite was run in a container:

  ```
  docker run --rm --network none --user 1000:1000 -e HOME=/tmp -v $PWD:/w:ro -w /w node:24-trixie-slim \
    sh -c 'node --test tests/*.test.cjs'
  ```

- **Setup:**
  - the official `node:24-trixie-slim` image (Node 24.23.0, glibc 2.41);
  - the host's installed `node_modules`;
  - the repository mounted **read-only**, so a test that wrote into the tree would have failed.
- **Network:** inside the container a `fetch` of the npm registry failed with `EAI_AGAIN`, and the only interface was `lo`.
- **Result** (2026-12-02T20:18Z): **exit 0; 1006 tests, 998 pass, 0 fail, 0 cancelled, 8 skipped.**
  - The skips are environmental: ffmpeg (3, the same 3 CI skips), gpg and zstd (4, the offsite-backup tests), and gawk (1; the mawk variant ran and passed).
  - The total is lower than 1014 because a skipped parent test never registers its subtests.
- **To reproduce elsewhere:** the same command, after `npm ci` in `server/` and `client/` on a machine whose glibc is at least the host's.

## 5. Remaining limitations

- **Gate:**
  - npm 7–9 untested.
  - CI's npm is unpinned.
  - A fabricated report from a compromised npm can't be detected.
  - Without a v2/v3 lockfile the total is unchecked, and the clean line says so.
- **SEC-001:**
  - Only the two audited sites are structured.
  - About 196 other `console.error(…, err)` sites were reviewed for patterns but not converted.
  - An opaque secret under an innocent parameter name defeats any scrubber; the structured sites avoid this by logging names only.
- **SEC-006:**
  - The fix is open (batch 4).
  - The 06A script assumes a `combined`-like format, uses a parameter-name list, and decodes claimed expiry only. Its limits are listed in 06A.
- **QUAL-002:** headless Chrome only; no device, no reduced-motion run.
- **Network:** the real-registry audits and the npm 10 install contacted `registry.npmjs.org`. The Docker image came from Docker Hub. Nothing else external was contacted.

## 6. Outstanding owner tasks

1. **Push authorisation.** Confirm whether the 18:26:56 "push the branch" stands, given the later pasted text (section 1).
2. **nginx.** Run `06A-nginx-exposure-check.sh` on each server; 06A explains how. Then decide on the format, the existing logs, and the template.
3. **Swipe.** Do the phone check in section 2.
4. **CI npm.** Decide whether to pin an npm version in CI.
5. **Release.** Whether 2.179.1 ships alone, after Codex's verification of 1B. CLAUDE.md's version line is still 2.179.0 by instruction.
6. **Batch 2.** The prerequisites from 07 are unchanged.

## 7. Each outstanding Batch 1 requirement (from Codex's report)

| Codex's requirement | Addressed? |
|---|---|
| Confirm owner intent for the committed, pushed branch; keep release evidence separate from audit records | Evidence set out (section 1); the decision is the **owner's**. 07 left unchanged; 08 and the ledger carry the update. |
| SUP-001: zero-dependency report | **Yes**: exact lockfile total |
| SUP-001: validate `via` elements, resolve references, advisory fields, own-property severities; test mixed valid/excused and orphaned entries | **Yes** |
| SUP-001: define fatal outcomes; keep diagnostics, sanitised; real warning and registry formats | **Yes**: stderr not fatal (real warning fixture); registry failure real fixture; scrubbed output |
| SUP-001: pin or document npm versions | **Documented** (npm 10.9.11 and 11.6.2 verified); pinning left to the owner |
| SEC-001: RSS allow-listed fields, bounded failure metadata, no userinfo or nested URLs; RSS sink tests | **Yes** |
| SEC-001: don't claim exhaustive coverage | **Yes**: limitation stated (section 2) |
| SEC-006: tighten the owner instructions before use | **Yes**: 06A, tested on synthetic logs |
| Run the HTTP tests and the full suite on an isolated runner; dated log | HTTP tests run locally (exit 0); full suite: section 4a |
| Verify the swipe in a browser or device and record it | **Browser yes** (headless Chrome, measured); **device no** (owner task 3) |
| Reassess a standalone patch release | **Owner's**, after independent verification of 1B |
