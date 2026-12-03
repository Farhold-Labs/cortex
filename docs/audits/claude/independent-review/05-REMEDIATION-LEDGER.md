# 05 — Remediation ledger

**The single inventory** of the 12 Codex findings and the 7 additional observations from `00-AUDIT-RESPONSE.md`, as of 2026-12-02. Updated the same day for batch 1B, after Codex's independent verification of batch 1 (`docs/audits/codex/BATCH-01-INDEPENDENT-VERIFICATION.md`), for batch 1C, after Codex's verification of 1B (`docs/audits/codex/BATCH-01B-INDEPENDENT-VERIFICATION.md`), and on 2026-12-03 for batch 1D, after Codex's verification of 1C (`docs/audits/codex/BATCH-01C-INDEPENDENT-VERIFICATION.md`). Updated again on 2026-12-03 for the owner's acceptance of Batch 1, after Codex's verification of 1D (`docs/audits/codex/BATCH-01D-INDEPENDENT-VERIFICATION.md`), and for Batch 2. It carries the owner's decisions of the same date. **Update this file as work lands. The audit reports themselves stay unchanged.**

**Attribution.** The five files directly under `docs/audits/claude/` (not this folder) were written by **Codex**, after the review prompt went to the wrong agent. They are not Claude's response. Claude's response is this folder, `docs/audits/claude/independent-review/`.

## Counting

The 7 additional observations (A-01 to A-07) resolve to **5 distinct defects** with new IDs. The other two extend existing findings and are tracked inside them, so they are not counted twice.

| Observation | Disposition | ID |
|---|---|---|
| A-01: session tokens in media URLs, so in proxy logs | Distinct: different surface and fix from SEC-001's application log | **CORTEX-SEC-006** |
| A-02: the JSON backend silently skips mandatory checks | Distinct: SEC-002's fix (deny on a probe failure) doesn't fix it, and its fix (refuse the mode) doesn't fix SEC-002. Same root cause. | **CORTEX-SEC-007** |
| A-03: the sweep closes without revoking; suspension tears nothing down | Extends SEC-004 | — |
| A-04: relays not retried; deduplication not scoped to the sender | Relays: distinct. Deduplication scope: extends FED-001. | **CORTEX-FED-002** (relays) |
| A-05: arbitrary inline style in rendered messages | Distinct; related to QUAL-001 | **CORTEX-SEC-008** |
| A-06: deprecated routes past their Sunset date | Distinct | **CORTEX-ARCH-002** |
| A-07: the web client ignores the logout result | Extends SEC-003 | — |

**Total: 17 distinct findings.**
- 9 Medium, 4 Low, 4 Informational.
- 0 Critical or High.

## Inventory

**Statuses:**
- **Open**: nothing done.
- **Fixed, awaiting verification**: implemented in batch 1 and handed to Codex.
- **Assessed**: the investigation is done and the fix is in a later batch.
- **Partially corrected (Codex)**: Codex's rating of the batch 1 change.
- **Corrected in 1B, awaiting verification**: Claude's corrections to that. Not independently verified.
- **Corrected in 1C, awaiting verification**: Claude's corrections after Codex's verification of 1B. Not independently verified.
- **Corrected in 1D, awaiting verification**: Claude's correction after Codex's verification of 1C. Not independently verified.
- **Verified (Codex)**: accepted by Codex's independent verification.
- **Accepted (owner)**: accepted by the owner, with the qualifications recorded under "Batch 1 acceptance".
- **Implemented in Batch 2, awaiting verification**: Claude's Batch 2 implementation. Not independently verified.

| ID | Title | Severity | Evidence (detail in 01) | Qualifications | Owner decision | Batch | Regression tests | Status |
|---|---|---|---|---|---|---|---|---|
| CORTEX-SEC-001 | Session credential in the deprecated-route log | Medium | `server.js:29106` logged `req.originalUrl`; `authenticateToken` accepts `?token=` | No current client calls these routes. The query fallback came in with `12c244a`, not `c21af7a`. | Fix the logging now; keep URL authentication | **1**, 1B, 1C | `tests/log-redaction.test.cjs`: 1B 32 cases (userinfo, encoded embedded URLs, RSS integration with three failing feeds; counterfactuals against pre-batch-1 and batch 1); 1C 39 cases (Codex's label, host, path, query-name and error-code markers at unit and HTTP level; hostile inputs; counterfactual against 1B's verbatim helpers and lines) | Codex on batch 1: **partially corrected**. Codex on 1B: **partially corrected** (label, host, path, query names and error codes still reached the log). Corrected in 1C: both lines print fixed values only (method from a list, matched route template, recognised parameter names, generated user id; feed position, scheme, failure class). Codex on 1C: **Verified (Codex)** for the two specified log sinks |
| CORTEX-SEC-002 | Session checks fail open when the table probe fails | Medium | `server.js:1074`, `database-sqlite.js:12428` | Narrow on SQLite; a v1.18 compatibility measure never retired | Batch 2, with SEC-007 | 2 | `tests/auth-session-integrity.test.cjs`: unreadable table and lookup fault deny REST and socket (503 / 1013), boot refuses without a usable table, tracking-off is explicit; counterfactuals restore the probe | **Implemented in Batch 2, awaiting verification** (`11-BATCH-2-HANDOFF.md` §4.1) |
| CORTEX-SEC-003 | Logout reports success after revocation errors | Medium | `server.js:5875–5911`, `:1117` | Includes A-07: the client ignores the status (`AuthProvider.jsx:446`) | Batch 2, client handling included | 2 | Each revocation write fails: 503 `LOGOUT_INCOMPLETE`, nothing half-revoked, retry completes; `tests/client-logout-result.test.cjs`: real `AuthProvider` in jsdom shows the notice for 503 and no answer; counterfactuals for server and client | **Implemented in Batch 2, awaiting verification** (§4.4) |
| CORTEX-SEC-004 | The socket handshake skips the remote-standing check | Medium | `server.js:32070–32113` vs `:5586` | Includes A-03: the sweep closes without revoking, the client reconnects in 3 s, and node suspension/deletion tears nothing down (`:19954–19981`) | Batch 2; keep the offline grace | 2 | Suspended node: every reconnect refused and the login ended; sweep revokes; admin suspend/delete close at once; missing account refused; offline grace still admits; counterfactual for each | **Implemented in Batch 2, awaiting verification** (§4.3) |
| CORTEX-SEC-005 | Logout closes other devices' sockets | Low | `server.js:5891`, `:32370` | In practice a reconnect of about 3 s | Batch 2 | 2 | Two devices: A's logout closes A only; B's socket, REST and refresh unaffected; ban still closes both; counterfactual | **Implemented in Batch 2, awaiting verification** (§4.5) |
| CORTEX-FED-001 | A failed inbox message is acknowledged as a duplicate on retry | Medium | `server.js:20814–20820, 21750`; `database-sqlite.js:11410` | Includes deduplication by `(sender, id)`. Current handler has no `await`, but **the owner directs that this not be relied on as a permanent guarantee**: test concurrency independently | Batch 3 | 3 | Handler throws once: retry processes it once; same id from two senders; concurrent duplicate delivery under an injected `await` | Open |
| CORTEX-SUP-001 | The audit gate passes without a valid report | Medium | `tools/audit-gate.mjs` (old `:31–36`) | Narrow trigger in CI; silent | Fix now | **1**, 1B | `tests/audit-gate.test.cjs`, 1B: 64 cases (real npm 10/11 fixtures; counterfactual against the batch 1 gate) | **Verified (Codex) with qualifications** on 1B: claims limited to the tested report producers and standard root invocations; Codex recommends pinning npm in CI (owner decision; not done) |
| CORTEX-ARCH-001 | The schema gate doesn't test upgrades from older versions | Medium | `tools/generate-schema.mjs`; CLAUDE.md wording | Staged deploys and backups compensate, but they are not tests | Batch 6 | 6 | Populated historical fixtures (plan in 02) | Open |
| CORTEX-QA-001 | Stale test comment about the schema gate | **Informational** (Codex: Low) | `tests/communities-model.test.cjs:51` | No runtime effect | Downgrade accepted; fix now | **1** | None needed (comment only); the suite runs unchanged | **Verified (Codex)**: acceptable, Informational justified |
| CORTEX-QUAL-001 | Two server sanitizer copies diverge | Informational | `server.js:1136`, `database-sqlite.js:284` | Concrete consequence: `img` style survives on SQLite. See SEC-008. | Batch 5 | 5 | Policy matrix covering each entry point | Open |
| CORTEX-QUAL-002 | Duplicate `transition` key; swipe doesn't settle | Low | `Message.jsx:277,306` | — | Fix now | **1** | `tests/client-source-warnings.test.cjs` (with counterfactual) | **Verified (Codex) with qualifications** on 1B: headless Chrome A/B accepted; reduced motion, a real device and the post-threshold action not established (owner phone check) |
| CORTEX-AI-001 | Startup instruction size | Informational | CLAUDE.md 52 KB, MEMORY.md 15.5 KB | The saving is about 4–5k tokens, not 8k; mandatory rules exist only in personal memory | Batch 7, not authorised | 7 | Rule-retention probe, `/context` before and after (plan in 03) | Open |
| **CORTEX-SEC-006** | General session tokens in media URLs, so in nginx access and error logs | Medium | `media-proxy.js:130`, `JellyfinEmbed.jsx:47,55`, `PlexEmbed.jsx:52`, `nativeDownload.js`; `landing/nginx.conf` has no log format | **Production exposure UNVERIFIED** (no servers inspected) | Investigate now; scoped media tokens later | **1** (assessment), 1B, 1C and 1D (procedure), 4 (fix) | Batch 4: media routes refuse a general session token in the URL; scoped token expires and fits one resource only. `tests/nginx-exposure-check.test.cjs`: 1B 19 cases; 1C 27 (PM2 and nginx corrupt, truncated and format-damaged archives, completeness verdict, counterfactual against 06A); 1D 43 (Codex's damaged-magic archive, trailing garbage, gzip without a `.gz` name, other compression formats, intact and plain logs still read; counterfactual against 06B) | Application finding: **not corrected** (as planned; batch 4). Codex on 1B: procedure **partially corrected** (a corrupt PM2 archive read as zero). Procedure corrected in 1C (06B; 06A kept as the record). Codex on 1C: procedure **not yet acceptable** (06B's `gzip -cdf` read a `.gz` with damaged magic bytes as text and said COMPLETE). Procedure corrected in 1D (06C: one reader per file, strict `gzip -cd`, no fallback to text; 06, 06A and 06B kept as the record). Codex on 1D: procedure **Verified (Codex)**, acceptable. **Accepted (owner)** with Batch 1. Owner checks with 06C not yet run (a Batch 1 qualification) |
| **CORTEX-SEC-007** | The JSON backend silently disables revocation, logout and the ban check | Medium (when configured that way) | `server.js:2370, 4861`; `.env.example:32`; 146 `if (db.x)` guards | Production believed SQLite, not verified | Batch 2: must not silently enter that mode | 2 | No `USE_SQLITE`: exit 1 before any storage is created; opt-in alone refused; opt-in with tracking off starts, flagged insecure, logout `revoked: false`; counterfactual | **Implemented in Batch 2, awaiting verification** (§4.2). Restricted opt-in mode kept; retiring JSON storage is an owner decision |
| **CORTEX-SEC-008** | Arbitrary inline style in rendered messages (UI overlay) | Low | `client/src/utils/html.js` (DOMPurify keeps `style`, checked under jsdom); `markdown.js` doesn't escape; encrypted pings skip the server allow-list | Browser effect unverified | Security hardening; browser verification and a written policy | 5 | Browser test: no message content can be placed outside its row; legitimate formatting kept | Open |
| **CORTEX-FED-002** | Federated relays are fire-and-forget | Low | `server.js:21263–21270` | — | Batch 3 | 3 | Failed relay is queued and delivered on retry | Open |
| **CORTEX-SEC-009** (proposed) | "Logout all other devices" and single-session revoke left those devices' refresh tokens working | Medium (proposed) | `server.js` `/api/auth/sessions/revoke-all`, `/:id/revoke` at `6ebf8f8` | Found in Batch 2 while checking SEC-003's remedy; proven on the baseline | Owner: accept into Batch 2 or track separately | 2 (implemented) | B cannot refresh back in after either action; counterfactuals | **Implemented in Batch 2, awaiting verification** (§4.6). Not yet counted in the totals above |
| **CORTEX-ARCH-002** | Deprecated `/api/messages*` routes past Sunset (2026-03-01) | Informational | `server.js:29101–29108` | Unknown whether anything calls them; step 7 of 06 counts calls | Investigate; don't remove without compatibility evidence and approval | 6 (investigation) | — | Open |

## Batch 1 acceptance

**Batch 1 is accepted by the owner (2026-12-03), with its documented qualifications**, at commit `6ebf8f8c7450b18c770d4fcece8fac501de776f8` on `fix/audit-batch-1`. The final independent verification is `docs/audits/codex/BATCH-01D-INDEPENDENT-VERIFICATION.md`.

Covered: SUP-001, SEC-001, QUAL-002, QA-001 and the SEC-006 assessment procedure (batches 1, 1B, 1C and 1D). All original findings, review reports, corrective iterations and verification reports are kept unchanged.

**Qualifications that remain open (they do not block Batch 2):**
- npm version pinning in CI (SUP-001).
- Physical-device swipe verification (QUAL-002).
- The owner's nginx and PM2 inspection, run with 06C on each server (SEC-006).
- 06C's printed completeness verdict must be read; its exit code alone does not show completeness.
- A broader review of credential logging (beyond the two SEC-001 sinks).
- Scoped media authorisation, in the future SEC-006 remediation batch (batch 4).

**Acceptance does not authorise a production release, and does not establish repository-wide security.**

## Batches

| Batch | Scope | Authorised |
|---|---|---|
| 1 | SUP-001, SEC-001, QUAL-002, QA-001; SEC-006 assessment | **Yes.** Implemented (07). Codex: partially verified, acceptance on hold |
| 1B | Batch 1 deficiencies found by Codex | **Yes.** Committed locally as `05d0691` (handoff: `08-BATCH-1B-HANDOFF.md`). Codex: partially verified (SUP-001, QUAL-002, QA-001 accepted with qualifications; SEC-001 and the SEC-006 procedure not yet) |
| 1C | SEC-001 fixed fields; SEC-006 procedure read integrity | **Yes.** Committed locally as `69cf1aa` (handoff: `09-BATCH-1C-HANDOFF.md`). Codex: SEC-001 accepted; the SEC-006 procedure not yet (damaged gzip header) |
| 1D | SEC-006 procedure: strict decompression for gzip archives | **Yes.** Committed locally as `6ebf8f8` (handoff: `10-BATCH-1D-HANDOFF.md`). Codex: verified, acceptable |
| 2 | SEC-002, SEC-007, SEC-004 (with A-03), SEC-003 (with A-07), SEC-005 | **Yes**, authorised by the owner on 2026-12-03, on branch `fix/audit-batch-2` from `6ebf8f8`. Implemented and verified locally (handoff: `11-BATCH-2-HANDOFF.md`); awaiting Codex verification. Also implements proposed SEC-009. Owner decisions listed in the handoff §9 |
| 3 | FED-001 (deduplication scope included), FED-002 | No |
| 4 | SEC-006 fix: scoped media authorisation, design first | No. Design review required. |
| 5 | SEC-008, QUAL-001 | No |
| 6 | ARCH-001, ARCH-002 investigation, remaining negative tests | No |
| 7 | AI-001 and shared governance: owner directives available to both agents | No |
