# Batch 1 independent verification

**Decision: partially verified. Hold acceptance and a standalone 2.179.1 release pending the corrections and verification below.** Batch 2 remains outside this review. Obtain owner approval only after the Batch 1 acceptance decision and after specifying SQLite/JSON support, remote standing behavior and incomplete logout handling.

## Baseline and integrity

The audited parent is `5b4836e12b686a610d921ece6db70a1a16a0000c`. The reviewed branch is `fix/audit-batch-1`, HEAD `4e25e01e44502fedf286105157149d13e449bc0a`. The handoff accurately describes a historical checkpoint but conflicts with the current checkout. `e4c6216` commits remediation and `4e25e01` commits the audit and review documents. The local remote-tracking reflog for `origin/fix/audit-batch-1` says `4e25e01 update by push`. Both commits have linear ancestry from the audited parent. Locally recorded develop, QA and master still point to the audited parent. No network Git query or production inspection was performed, so this establishes local ref history and gives no independent assurance about deployment or other remote state. No Batch 2 changes appear in the reviewed diff.

The only starting working-tree edit was `client/ios/App/CapApp-SPM/Package.swift`, hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4`, matching the audit and handoff. The committed code changes are the two server log call sites and helper, the audit gate, and the client transition. Tests add audit-gate, log-redaction and client-warning coverage and three npm fixtures. Community model changes are comments only. Release metadata and the changelog are updated. The documentation commit adds the 12 original Codex reports, five earlier **Codex-authored** response reports directly under claude, and the eight separate Claude-authored independent-review reports. Their addition is distinct from source remediation. No unrelated application changes were identified.

All original Codex SHA-256 values and the root CLAUDE.md hash matched the prior review's recorded values. Earlier response reports, independent review 00–04 and handoff files are tracked clean at the reviewed checkout. No independent pre-Batch-1 hashes for those review files or all 70 external Claude memory files were available in the reviewed evidence. Their earlier byte identity remains a handoff assertion. No memory, instructions, source, tests or existing reports were edited during this verification.

Authoritative Batch 1 scope and the 17-finding inventory were read in independent-review/05 through 07. This report preserves existing identifiers and invents no new severity for observations within them.

## Dispositions

| Item | Status | Basis |
| --- | --- | --- |
| CORTEX-SUP-001 · Medium | **PARTIALLY CORRECTED** | Old no-executable false pass reproduced. Corrected gate rejects it and both current public registry audits passed. Additional completeness checks below are needed for the stated gate guarantee. |
| CORTEX-SEC-001 · Medium | **PARTIALLY CORRECTED** | The original legacy request-token sink is corrected by inspection and synthetic helper tests. RSS still logs arbitrary source/error text through a pattern-based filter with confirmed gaps. HTTP and RSS runtime integration are unverified. |
| CORTEX-SEC-006 · Medium | **NOT CORRECTED** | Repository risk assessment verified with qualifications. Proxy changes and scoped media credentials remain deferred. Owner inspection instructions need tightening before use. |
| CORTEX-QUAL-002 · Low | **VERIFIED — ACCEPTABLE WITH QUALIFICATIONS** | One key, same non-settling background transition, added transform easing when settling. Build passed and a baseline component fails the new test. Browser and native behavior remain unverified. |
| CORTEX-QA-001 · Low → Informational proposed | **VERIFIED — ACCEPTABLE** | Comment-only diff. Assertions, fixtures and expectations are identical. Informational is justified because this is inaccurate explanatory prose with no runtime effect. |

## SUP-001

`tools/audit-gate.mjs:47–105` captures spawn error, signal, stdout/stderr and exit status, imposes a five-minute timeout, and only considers status 0 or 1. It rejects blank output, invalid JSON, empty objects, missing required fields, npm error envelopes, unknown package severity, inconsistent package counts, and status 1 with no findings. Exit 2 is operational failure. A policy violation is exit 1. Rejection and acceptance tests cover clean npm report, real advisory fixture, low-only advisories, date-bound exceptions, timeout, signal, missing binary, exit statuses, error envelope and count checks. An expired exception fails on the review date. The production exceptions map is empty. Transport failures were covered using fixtures and process tests, separate from the successful live registry checks.

The combined shape and count checks confirm internal arithmetic, not that the dependency graph was audited. A synthetic zero-dependency clean report returned 0. Zero is legitimate for an empty project, but Cortex's two nonempty lockfiles warrant an expected-input sanity check. The clean result also ignored a synthetic stderr diagnostic. npm legitimately writes some notices to stderr, so blanket rejection would be brittle. Define which independently established error outcomes are fatal, retain sanitized diagnostics, and test real npm warning and registry failure formats. Current exit-2 diagnostics replay npm error detail and the last ten stderr lines verbatim, so their confidentiality depends on npm and registry output.

The policy loop at `tools/audit-gate.mjs:106–139` validates the via array container but does not validate all its elements or resolve string references. A report with a high package whose via list cannot be resolved can still be accepted under an exception for a separate valid advisory, because the fallback only checks for at least one actionable advisory anywhere in the report. Conversely, npm uses string references for meta-vulnerabilities, and they must remain supported. Require references to resolve to valid causal records, validate object advisory fields and own-property severity names, and test mixed valid/excused and orphaned entries. Treat validation as a guard against incomplete reports. It cannot authenticate a fabricated report supplied by a compromised npm executable.

The installed npm is 11.6.2. Local Arborist `lib/audit-report.js` emits version 2 and increments vulnerability buckets per package, supporting the gate's count rule. Its dependency buckets can overlap, so summing those buckets would be incorrect. CI selects Node 24 in `.github/workflows/ci.yml:39,83,122` and does not pin a separate npm version. No explicit repository npm support range was identified. Version-2 format support is an implementation condition. Interoperability across every npm 7+ release was not verified. Pin a tested CI npm version or document and test the intended report producers.

## SEC-001

`server/server.js:2132,29110` uses the new helper. The auth middleware and media clients were untouched. The legacy warning preserves method, route, caller ID and harmless query fields. Independently executed synthetic checks confirmed repeated and mixed-case token parameters, a percent-encoded parameter name and malformed URLs with recognizable query fields. Existing unit cases verify JWT-like values in text and ordinary diagnostic preservation. The test uses synthetic data. Exact JWT detection is heuristic. Arbitrary opaque values outside recognizable query fields, URL userinfo and fully percent-encoded embedded URLs are retained. Synthetic checks confirmed that result without printing values.

RSS logs both the configurable URL and free-form exception text. The known query-token cases are covered, but the broader claim that neither field can disclose credentials is unsupported. Prefer allowlisted host/route or feed identifiers and typed, bounded failure metadata. If raw diagnostics are necessary, define explicit redaction boundaries and omit URL userinfo and credential-bearing nested URLs. Add focused RSS sink tests. The new HTTP suite checks legacy query authentication, retained diagnostic fields and absence of its synthetic token, with an original-warning counterfactual in a disposable server copy. It does not exercise the RSS catch.

The targeted search confirmed the two explicitly fixed sinks. It does not substantiate the claim that these are the only applicable application logging paths. For example, `server/server.js:11996` logs an entire error on the Plex stream path, and generic errors can include upstream URL context. No leak was observed there. Validate actual error shapes before claiming exhaustive coverage. Retaining general session credentials in media URLs and nginx logging is tracked separately under SEC-006. Batch 1 need not redesign media authorization.

## SEC-006 nginx assessment

`landing/nginx.conf` supplies no access-log format override, while deployment guidance installs that configuration. nginx's default combined format uses the full request line. Inherited logging, alternative site files, rotation, readers and forwarding vary by deployment. Upstream failure diagnostics can include the request URL independently of access logging. No deployed state was inspected. [nginx logging reference](https://nginx.org/en/docs/http/ngx_http_log_module.html) · [nginx request variables](https://nginx.org/en/docs/http/ngx_http_core_module.html)

The proposed format replaces the query-bearing request field with method, normalized URI and protocol. Keep in mind that arbitrary paths, Referer and User-Agent can still carry sensitive material. Prefer a field allowlist that excludes unneeded client-supplied headers and sensitive routes. Scope all effective access-log destinations, including location overrides. An access-log format does not sanitize error diagnostics.

- The count commands print totals and paths or file names, and use static process arguments. They stream matched material locally. No command embeds actual token values in the command line or sends them externally. Shell history stores only the command text as written.
- Step 1 can print arbitrary log-format configuration lines. Step 6 can print whole matching script lines. For a shareable report, print field presence and counts or file names only.
- Step 3 strips query strings but its regex scans an entire line and the substitution does not reliably anonymize every path. A synthetic fixture printed a dotted path segment unchanged. Prefer known route buckets with an Other counter and parse only the request-line field. The current command can also select request-shaped text in another field.
- The case-sensitive token patterns and assumed paths are heuristics. They can miss encoded or differently named fields and alternate destinations. Prefix counts alone do not establish session-token identity. Zero matches are bounded by parser coverage, selected files and retention. Search failures should remain distinguishable from zero matches.
- Step 4 decodes a claimed exp without signature, issuer, purpose, account or revocation checks. Report “matching strings with a future claimed expiry.” This is neither proof of current access nor a complete bound on live credentials across all formats. An owner review may separately validate classification against server evidence. No actual credentials were decoded here.

## Style, release and test execution

The duplicate warning test uses esbuild over client source and fails on every emitted warning in those transforms. Its positive control and baseline-file run make the check meaningful. The broad condition can couple unrelated warning policy changes to this narrow regression, and its title implies the coverage of a full bundler. Consider a duplicate-key-specific assertion or a documented all-source-warnings policy. No browser or device was driven.

`2.179.1` agrees across the server/client manifests and root package entries in their lockfiles, client VERSION, native marketing versions and unreleased changelog. Android and iOS native build values are 2179001. The lockfile diff changes version fields only. CLAUDE.md deliberately still says 2.179.0 under the instruction-file preservation rule. No release was authorized or performed in this review.

Execution used Linux, Node 24.12.0 and npm 11.6.2. A temporary Git archive used copies of existing client dependencies and a link to installed server dependencies for the schema tool. Test subprocesses used scrubbed environments. The normal sandbox again failed during loopback setup, and `unshare --user --map-root-user --net true` exited 1 because the host rejected the UID map. Commands that ran needed scoped approval. Network use was limited to the public npm registry for the two audits.

| Command in isolated snapshot | Exit and result |
| --- | --- |
| `env -i PATH="$PATH" node --test tests/audit-gate.test.cjs tests/client-source-warnings.test.cjs` | 0. 45 passed, 0 failed, 0 skipped. |
| `env -i PATH=/usr/bin:/bin "$(command -v node)" --test --test-name-pattern='^redactUrl and redactSecrets' tests/log-redaction.test.cjs` | 0. 7 passed, 0 failed, 0 skipped among selected cases. Two top-level HTTP tests and their three nested assertions were outside the filter. |
| `env -i PATH="$PATH" NODE_ENV=test node tools/generate-schema.mjs --check` | 0. 359 matching objects, comprising 136 tables, 218 indexes and 5 triggers. |
| `env -i PATH="$PATH" node --check server/server.js` | 0. |
| `env -i PATH=/nonexistent "$(command -v node)" old-gate.mjs` and same command for `tools/audit-gate.mjs` | Old 0 with false-clean text. New 2 with no usable result. Old script came directly from audited HEAD. |
| `node --test tests/client-source-warnings.test.cjs` in separate copy with audited Message.jsx | 1. One pass and three failures, including the intended duplicate-object-key at line 306. Corrected snapshot passed the suite. |
| `env -i PATH="$PATH" HOME="$snapshot" npm_config_offline=true npm --ignore-scripts run build` from client | 0. Existing chunk-size warning. An initial rg artifact check failed with 127 under the scrubbed PATH. Rechecked via grep and verified the 2.179.1 service-worker stamp, exit 0. |
| `env -i PATH="$PATH" HOME="$snapshot" npm_config_registry=https://registry.npmjs.org/ npm_config_fetch_retries=0 node ../tools/audit-gate.mjs` from server and client | 0 for both. Gate reported 461 and 627 dependencies respectively. Point-in-time result for the production dependency policy. |

52 selected cases were independently executed successfully. The raw redaction integration and its HTTP counterfactual, full suite, browser and native tests remain unexecuted. The runtime HTTP counterfactual was reviewed as source evidence only. The reported 952 existing and 1,009 cumulative counts cannot be confirmed from the handoff alone. The documented root glob includes newly added top-level files, so an ordinary post-change npm test count should not be added to the 57 without evidence of the precise selection. Obtain a dated, network-isolated full-suite log that records the actual command, test totals and skips.

## Acceptance and release recommendation

1. Confirm owner intent for the already committed and pushed branch. Update release evidence separately from preserved audit records.
2. Finish SUP-001 malformed/misleading-report validation and RSS logging-field hardening, and cover those cases with negative tests. Tighten the SEC-006 owner instructions before running them against real logs. Treat actual nginx remediation as deferred.
3. Run the reviewed local HTTP tests and full suite on an isolated runner. Verify swipe settling in a browser or device and record the result.
4. Reassess an isolated patch release after these conditions are met. Batch 2 addresses separate session risks and does not need to be bundled by default. Owner approval, supported-backend decisions and a release-readiness judgment remain required.

No corrective changes, Batch 2 work or production operations were undertaken.
