# 05 — Remediation ledger

**The single inventory** of the 12 Codex findings and the 7 additional observations from `00-AUDIT-RESPONSE.md`, as of 2026-12-02. Updated the same day for batch 1B, after Codex's independent verification of batch 1 (`docs/audits/codex/BATCH-01-INDEPENDENT-VERIFICATION.md`). It carries the owner's decisions of the same date. **Update this file as work lands. The audit reports themselves stay unchanged.**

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
- **Verified (Codex)**: accepted by Codex's independent verification.

| ID | Title | Severity | Evidence (detail in 01) | Qualifications | Owner decision | Batch | Regression tests | Status |
|---|---|---|---|---|---|---|---|---|
| CORTEX-SEC-001 | Session credential in the deprecated-route log | Medium | `server.js:29106` logged `req.originalUrl`; `authenticateToken` accepts `?token=` | No current client calls these routes. The query fallback came in with `12c244a`, not `c21af7a`. | Fix the logging now; keep URL authentication | **1**, 1B | `tests/log-redaction.test.cjs`, 1B: 32 cases (userinfo, encoded embedded URLs, RSS integration with three failing feeds; counterfactuals against pre-batch-1 and batch 1) | Codex: **partially corrected** (RSS logged arbitrary text; userinfo and encoded URLs kept). **Corrected in 1B, awaiting verification**: both sites log validated fields (`lib/log-fields.js`) |
| CORTEX-SEC-002 | Session checks fail open when the table probe fails | Medium | `server.js:1074`, `database-sqlite.js:12428` | Narrow on SQLite; a v1.18 compatibility measure never retired | Batch 2, with SEC-007 | 2 | Probe throws: REST and socket deny; boot refuses (plan in 02) | Open |
| CORTEX-SEC-003 | Logout reports success after revocation errors | Medium | `server.js:5875–5911`, `:1117` | Includes A-07: the client ignores the status (`AuthProvider.jsx:446`) | Batch 2, client handling included | 2 | Each write fails: 503, a retry completes, the client shows a notice | Open |
| CORTEX-SEC-004 | The socket handshake skips the remote-standing check | Medium | `server.js:32070–32113` vs `:5586` | Includes A-03: the sweep closes without revoking, the client reconnects in 3 s, and node suspension/deletion tears nothing down (`:19954–19981`) | Batch 2; keep the offline grace | 2 | New socket refused while suspended; reconnect refused; immediate teardown on suspension | Open |
| CORTEX-SEC-005 | Logout closes other devices' sockets | Low | `server.js:5891`, `:32370` | In practice a reconnect of about 3 s | Batch 2 | 2 | Two devices: B unaffected by A's logout | Open |
| CORTEX-FED-001 | A failed inbox message is acknowledged as a duplicate on retry | Medium | `server.js:20814–20820, 21750`; `database-sqlite.js:11410` | Includes deduplication by `(sender, id)`. Current handler has no `await`, but **the owner directs that this not be relied on as a permanent guarantee**: test concurrency independently | Batch 3 | 3 | Handler throws once: retry processes it once; same id from two senders; concurrent duplicate delivery under an injected `await` | Open |
| CORTEX-SUP-001 | The audit gate passes without a valid report | Medium | `tools/audit-gate.mjs` (old `:31–36`) | Narrow trigger in CI; silent | Fix now | **1**, 1B | `tests/audit-gate.test.cjs`, 1B: 64 cases (real npm 10/11 fixtures; counterfactual against the batch 1 gate) | Codex: **partially corrected** (zero-dependency report passed; dangling references rode on an excuse). **Corrected in 1B, awaiting verification**: total checked against the lockfile; references resolved |
| CORTEX-ARCH-001 | The schema gate doesn't test upgrades from older versions | Medium | `tools/generate-schema.mjs`; CLAUDE.md wording | Staged deploys and backups compensate, but they are not tests | Batch 6 | 6 | Populated historical fixtures (plan in 02) | Open |
| CORTEX-QA-001 | Stale test comment about the schema gate | **Informational** (Codex: Low) | `tests/communities-model.test.cjs:51` | No runtime effect | Downgrade accepted; fix now | **1** | None needed (comment only); the suite runs unchanged | **Verified (Codex)**: acceptable, Informational justified |
| CORTEX-QUAL-001 | Two server sanitizer copies diverge | Informational | `server.js:1136`, `database-sqlite.js:284` | Concrete consequence: `img` style survives on SQLite. See SEC-008. | Batch 5 | 5 | Policy matrix covering each entry point | Open |
| CORTEX-QUAL-002 | Duplicate `transition` key; swipe doesn't settle | Low | `Message.jsx:277,306` | — | Fix now | **1** | `tests/client-source-warnings.test.cjs` (with counterfactual) | **Verified (Codex) with qualifications** (static). 1B: runtime-checked in headless Chrome (settles over ~200 ms; the pre-fix build snaps). Not checked on a device |
| CORTEX-AI-001 | Startup instruction size | Informational | CLAUDE.md 52 KB, MEMORY.md 15.5 KB | The saving is about 4–5k tokens, not 8k; mandatory rules exist only in personal memory | Batch 7, not authorised | 7 | Rule-retention probe, `/context` before and after (plan in 03) | Open |
| **CORTEX-SEC-006** | General session tokens in media URLs, so in nginx access and error logs | Medium | `media-proxy.js:130`, `JellyfinEmbed.jsx:47,55`, `PlexEmbed.jsx:52`, `nativeDownload.js`; `landing/nginx.conf` has no log format | **Production exposure UNVERIFIED** (no servers inspected) | Investigate now; scoped media tokens later | **1** (assessment), 1B (procedure), 4 (fix) | Batch 4: media routes refuse a general session token in the URL; scoped token expires and fits one resource only. 1B: `tests/nginx-exposure-check.test.cjs` (procedure on synthetic logs) | Codex: **not corrected** (as planned), procedure to tighten. **Procedure revised in 1B** (06A), awaiting verification; owner checks not yet run; fix open |
| **CORTEX-SEC-007** | The JSON backend silently disables revocation, logout and the ban check | Medium (when configured that way) | `server.js:2370, 4861`; `.env.example:32`; 146 `if (db.x)` guards | Production believed SQLite, not verified | Batch 2: must not silently enter that mode | 2 | Boot with the JSON backend and tracking on: refuses (or explicit, logged opt-out) | Open |
| **CORTEX-SEC-008** | Arbitrary inline style in rendered messages (UI overlay) | Low | `client/src/utils/html.js` (DOMPurify keeps `style`, checked under jsdom); `markdown.js` doesn't escape; encrypted pings skip the server allow-list | Browser effect unverified | Security hardening; browser verification and a written policy | 5 | Browser test: no message content can be placed outside its row; legitimate formatting kept | Open |
| **CORTEX-FED-002** | Federated relays are fire-and-forget | Low | `server.js:21263–21270` | — | Batch 3 | 3 | Failed relay is queued and delivered on retry | Open |
| **CORTEX-ARCH-002** | Deprecated `/api/messages*` routes past Sunset (2026-03-01) | Informational | `server.js:29101–29108` | Unknown whether anything calls them; step 7 of 06 counts calls | Investigate; don't remove without compatibility evidence and approval | 6 (investigation) | — | Open |

## Batches

| Batch | Scope | Authorised |
|---|---|---|
| 1 | SUP-001, SEC-001, QUAL-002, QA-001; SEC-006 assessment | **Yes.** Implemented (07). Codex: partially verified, acceptance on hold |
| 1B | Batch 1 deficiencies found by Codex | **Yes.** Implemented and verified locally, uncommitted, awaiting Codex verification (handoff: `08-BATCH-1B-HANDOFF.md`) |
| 2 | SEC-002, SEC-007, SEC-004 (with A-03), SEC-003 (with A-07), SEC-005 | No. First establish the intended behaviour for each storage backend and account type. |
| 3 | FED-001 (deduplication scope included), FED-002 | No |
| 4 | SEC-006 fix: scoped media authorisation, design first | No. Design review required. |
| 5 | SEC-008, QUAL-001 | No |
| 6 | ARCH-001, ARCH-002 investigation, remaining negative tests | No |
| 7 | AI-001 and shared governance: owner directives available to both agents | No |
