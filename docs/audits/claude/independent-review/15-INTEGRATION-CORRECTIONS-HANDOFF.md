# 15 — Integration corrections for PR #1249

**For Codex's independent verification.** PR #1249 (`fix/audit-batch-2` → `develop`, head `a918804`) failed two CI jobs. The owner authorised exactly two corrections (2026-12-03). Batches 1 and 2 remain accepted with their qualifications.

**Status: implemented and verified locally by Claude; not independently verified.**
- **Not pushed.** The PR still shows `a918804`.
- **Not merged; no deploy or release.** Nothing was merged, deployed or released, and no protection rule was touched.
- **Unchanged:** the version stays 2.179.1.

## Commits

These sit on `fix/audit-batch-2`, after `a918804`, local only:

| Commit | What | Files |
|---|---|---|
| `41f3f925afc73e4e1b6583fab0eb4355487c5ba7` | The test portability correction | `tests/auth-session-integrity.test.cjs`; new `tests/fixtures/preflight-ebe5eac/check-session-config.mjs` |
| `760c328d67d4fa0de9652ccf07502b8ad59e4eaa` | DOMPurify 3.4.17 → 3.4.18 | `client/package.json`, `client/package-lock.json` |
| *(this commit)* | This handoff | `docs/audits/claude/independent-review/15-INTEGRATION-CORRECTIONS-HANDOFF.md` |

## 1. The shallow-checkout test failure

**Cause.**
- CI (`actions/checkout@v4`, default depth 1) failed one test of 1164: "2D counterfactual: the 2C preflight passes the Codex counterexample that the server refuses".
- The test read the old preflight with `git show ebe5eacd…:tools/check-session-config.mjs`, and that commit is absent from a single-commit checkout.
- The test was environment-dependent. The code under test was not at fault.

**Correction.**
- **The fixture.** The pre-2D preflight is now a verbatim fixture, `tests/fixtures/preflight-ebe5eac/check-session-config.mjs`.
  - **Source:** `tools/check-session-config.mjs` at `ebe5eacd36a32620f695d60f65476d6366fefbe9`.
  - **Git blob:** `b49e5bfbd316b382519bccadaf2d2dda7757edcd`.
  - The fixture's blob hash was confirmed equal to that object when created.
- **Self-contained hash check.** The test computes the fixture's Git blob hash itself (SHA-1 of `blob <len>\0` plus the bytes), without Git, and asserts it. An edited fixture therefore can't pass for the original.
- **Same placement as before.** The fixture is copied into `tools/` beside a link to `server/`, as before.
- **Provenance is recorded in the test**, following the precedent of `tests/fixtures/audit-gate/batch1-audit-gate.mjs`.

**What the test asserts now:**
- the fixture is byte-identical to the historical file;
- the old preflight exits 0 with `RESULT: PASS` on Codex's counterexample;
- the server's own dotenv loader plus the shared policy exits 1;
- **new:** the corrected preflight exits 1 with `RESULT: FAIL` on the same case.

No assertion was weakened or removed. The CI checkout depth is unchanged.

**History-limited verification.**
- **Setup:** `git clone --depth 1 --no-local --branch fix/audit-batch-2 file://<repo>` at `41f3f92` (exit 0). The clone held 1 commit, `git rev-parse --is-shallow-repository` gave `true`, and `git cat-file -e ebe5eac…` reported the commit absent, as in CI. Server dependencies were linked in.
- **Command:** `timeout 300 node --test --test-reporter=tap --test-name-pattern="2D" tests/auth-session-integrity.test.cjs`.
- **Result:** exit 0, 6 tests, 6 pass, including the corrected counterfactual.

## 2. DOMPurify advisory GHSA-qm7q-q8h9-jg8q

**Confirmed before changing anything:**
- **The advisory** (`gh api /advisories/GHSA-qm7q-q8h9-jg8q`): severity medium, published 2026-12-03T18:07:54Z, npm `dompurify`, vulnerable `< 3.4.18`, first patched `3.4.18`. The summary is a SAFE_FOR_TEMPLATES bypass, in which template expressions reassemble when sanitized output is reparsed.
- **The package** (`npm view dompurify@3.4.18`): published, with integrity `sha512-ofe3wI/uNm68…fhwg==`.
- **Timing:** the advisory postdates `develop`'s last green CI run (2026-12-02). The remediation did not introduce it.

**Change.**
- **Command:** `npm install dompurify@3.4.18 --ignore-scripts` in `client/`, with npm 11.6.2.
- **Diff:** `client/package.json` range `^3.4.15` → `^3.4.18`. In `client/package-lock.json`, the root dependency range and the `node_modules/dompurify` version, tarball and integrity changed; the integrity matches the registry. 5 insertions and 5 deletions, nothing else.
- **Not touched:** no other dependency moved, and `tools/audit-gate.mjs` and its exemptions are unchanged.

**Exposure note.** The client's `sanitizeMessageHtml` (`client/src/utils/html.js`) does not set `SAFE_FOR_TEMPLATES`. The upgrade is still taken because the gate fails on moderate and above, and the owner ruled out an exemption. The server does not depend on DOMPurify.

## 3. Verification

| Check | Command | Exit | Result |
|---|---|---|---|
| Preflight regression, history-limited clone | see §1 | 0 | 6/6 (`2D` tests) |
| Sanitizer, rendering, media and client tests | `node --test tests/review.test.cjs tests/e2ee-image-embed.test.cjs tests/plain-text.test.cjs tests/page-metadata.test.cjs tests/media-security.test.cjs tests/client-logout-result.test.cjs` | 0 | 108/108 |
| Formatting differential | scratch script: the client's real `renderMarkdown` then `sanitizeMessageHtml`'s exact DOMPurify configuration in jsdom, under 3.4.17 (`npm pack`) and 3.4.18 | 0 | 14/14 inputs byte-identical (see below) |
| Auth suites | `node --test --test-concurrency=4 tests/auth-session-integrity.test.cjs tests/client-logout-result.test.cjs` | 0 | 119/119 |
| Full suite | `npm test` | 0 | 1164/1164, 0 skipped |
| Schema | `node tools/generate-schema.mjs --check` | 0 | Current |
| Client build | vite build into a scratch directory, then `scripts/inject-sw-assets.mjs` there (the CI steps) | 0 and 0 | `sw.js` stamped `cortex-v2.179.1`; the bundle contains 3.4.18 and no 3.4.17 |
| Server audit | `node ../tools/audit-gate.mjs` in `server/` | 0 | Clean at moderate and above (461) |
| Client audit | `node ../tools/audit-gate.mjs` in `client/` | 0 | Clean at moderate and above (627) |
| Diff check, new commits | `git diff --check a918804..HEAD` | 0 | Clean |
| Diff check, whole PR range | `git diff --check origin/develop..HEAD` | 2 | One finding only; see below |

**What the formatting differential covered:**
- **Formatting:** bold, italic, strikethrough, inline code, headings, both list kinds, quotes, code blocks, links, and the allowed raw tags (p, br, strong, em, code, pre).
- **Embeds:** images, video with `playsinline`, a download link with `target`, a mention span with `data-user-id`, and entity-escaped text.
- **Attacks:** event handlers, `script`, `javascript:` links, `form`, `style`, `svg`, and a template expression.

**Build location.** The client build went into a scratch directory, not `client/dist`. On this box `client/dist` is served live as dev.farhold.com.

### The documented whitespace exception

`git diff --check origin/develop..HEAD` reports one finding: `docs/audits/codex/BATCH-02-INDEPENDENT-VERIFICATION.md:77: new blank line at EOF`.
- **What it is:** Codex's report ends in two newlines. It was committed byte-for-byte in `a918804`, with its blob hash checked against the original file, and it stays that way. Independent evidence is not rewritten.
- **Does it affect CI?** No: CI does not run `git diff --check`.
- **Anything else?** No other file in the range has a whitespace finding.

## 4. Preserved

- **Untouched:**
  - `client/ios/App/CapApp-SPM/Package.swift` (modified in the working tree, blob `8e1a36737abb9c207e8e75be6367e6dee05cacf4`, not staged);
  - CLAUDE.md and Claude memory;
  - every Codex report and earlier handoff;
  - all earlier evidence files.
- **Not used:** no `git add -A`, `git add .` or `commit -a`.
- **History:** nothing was rewritten.

## 5. Limitations

- **Not yet proven on GitHub.** CI was not re-run, because the commits are not pushed until Codex has verified them. The history-limited clone reproduces the failing condition (one commit, `ebe5eac` absent), but not the GitHub runner itself.
- **The formatting differential** is a scratch script over 14 inputs, in jsdom, not a browser. The committed sanitizer test (`review.test.cjs`) is the standing check.
- **Upstream changes:** the DOMPurify 3.4.18 release notes were not reviewed beyond the advisory. The upgrade is a patch release, and every test, the build and the differential pass.
- **Approvals:** after the push, PR #1249 still needs green CI to merge into `develop`. Promotion to `qa` and `master` still needs an approving review that the owner's account can't give to its own PR (see the previous report).
