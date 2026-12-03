# 00 — Response to the independent Codex audit

**Reviewer:** Claude (Opus 5.5), the agent that wrote most of the audited code.
**Date:** 2026-12-02.
**Scope:** review only. No application code, tests, schema, dependencies, memory, instruction files or Codex reports were changed. Nothing was committed, pushed or deployed.

**About this folder.** `docs/audits/claude/` already held five files with the requested names, dated 12:40 today, which I did not write. To avoid overwriting them, this review is in `docs/audits/claude/independent-review/`. I read those earlier files only after reaching my own conclusions on each finding. They broadly agree with this review; where they differ, this review gives its evidence.

| File | Contents |
|---|---|
| `00-AUDIT-RESPONSE.md` | This summary, the additional observations, and the failure-handling analysis (task §4). |
| `01-FINDING-VALIDATION.md` | All 12 findings: evidence, verdicts, severity, and why the tests missed each one. |
| `02-REMEDIATION-PROPOSAL.md` | The ordered plan, including the federation delivery strategy (task §5). |
| `03-MEMORY-OPTIMIZATION-RESPONSE.md` | Context loading, the savings estimate, and a safer restructuring plan. |
| `04-DEVELOPMENT-PROCESS-RECOMMENDATIONS.md` | Existing rules compared with proposed rules. |

## Repository state

- **HEAD:** `5b4836e12b686a610d921ece6db70a1a16a0000c` on `develop`, the audited commit.
- **Working tree:** the only tracked change is the owner's `client/ios/App/CapApp-SPM/Package.swift`. Its blob hash is `8e1a36737abb9c207e8e75be6367e6dee05cacf4`, unchanged from the audit.
- **Untracked:** only `docs/audits/`.

**The current state matches the audited state.**

## Conclusions

**Verdicts on the 12 findings:**

| Verdict | Count | Findings |
|---|---|---|
| AGREE | 5 | SEC-004, FED-001, SUP-001, QA-001, QUAL-002 |
| AGREE WITH QUALIFICATIONS | 7 | SEC-001, SEC-002, SEC-003, SEC-005, ARCH-001, QUAL-001, AI-001 |
| DISAGREE WITH EVIDENCE | 0 | — |
| INSUFFICIENT EVIDENCE | 0 | — |

Every finding is real. The qualifications narrow or widen the impact; none of them reverses a finding.

**Severity.**
- **Proposed change:** QA-001 from Low to Informational. It is a stale comment with no runtime effect.
- **Kept, but understated by Codex:** SEC-004 stays Medium. The window repeats instead of closing, and there is no immediate teardown on peer suspension.
- **Kept, on a different basis:** SEC-001 stays Medium. The cited sink alone would be Low, but A-01 is the larger exposure.
- **Kept, with the realistic effect stated:** SUP-001 stays Medium and SEC-005 stays Low, but their realistic triggers and effects are narrower than they sound.
- **Retained distribution after the change:** 7 Medium, 2 Low, 3 Informational.

**Corrections to Codex's evidence:**
1. The query-token fallback was introduced in `12c244a` (v2.16.0, "for media streaming"), not in `c21af7a`. It applies to every authenticated route.
2. "Immediate teardown in normal unpairing paths": the admin routes that suspend or delete a peer tear nothing down. Teardown is lazy.

**I agree with Codex that there are no Critical or High findings,** and that nothing sampled shows deliberate weakening or false claims that a feature was complete.

## Additional observations (not in the Codex audit)

These need owner confirmation before they are treated as findings. The IDs are mine.

| ID | Observation | Evidence | Suggested severity |
|---|---|---|---|
| **A-01** | Cortex puts the session access token in URLs as a matter of course. `authenticateToken` accepts `?token=` on **every** authenticated route. nginx's default log format records query strings, and the template in the repo doesn't override it, so access logs on each server probably hold live tokens. | `media-proxy.js:130` (every Plex HLS segment), `server.js:11981,12043`; `JellyfinEmbed.jsx:47,55`, `PlexEmbed.jsx:52`, both `*BrowserModal.jsx`, `nativeDownload.js`; `server.js:5544`; `landing/nginx.conf` has no `log_format`. The deployed nginx configs were **not inspected**. | Medium |
| **A-02** | The JSON storage backend (used whenever `USE_SQLITE` isn't `true`; commented out in `.env.example`) lacks the session, refresh and account-status methods. Revocation, logout and the ban check at authentication are then skipped silently. This is the wider form of SEC-002's "graceful degradation". | `server.js:2370, 4861, 1074, 5571`; `.env.example:32`; 146 `if (db.x)` guards in `server.js`. Production is believed to set `USE_SQLITE=true` (`DEPLOYMENT.md:277`); not verified on the hosts. | Medium when misconfigured; otherwise latent |
| **A-03** | The socket sweep closes a socket whose standing was withdrawn but doesn't revoke the session, so the client simply reconnects. Suspending or deleting a peer revokes nothing at the time. Part of SEC-004. | `server.js:32446–32475, 19954–19981` | Included in SEC-004 |
| **A-04** | Federated relays are fire-and-forget, with no queueing on failure. Inbox deduplication is keyed on `id` alone, not `(sender, id)`, and some ids are predictable (`alert-subscribe-${Date.now()}`). | `server.js:21263–21270, 13347, 14929`; `database-sqlite.js:11410` | Low |
| **A-05** | The client sanitizer keeps arbitrary inline `style`, and any tag in DOMPurify's HTML profile. Encrypted pings skip the server allow-list entirely, so any participant can draw a full-screen overlay. No script execution is possible. This contradicts CLAUDE.md's "no new tags come off the wire". | `client/src/utils/html.js`; `markdown.js` doesn't escape HTML; checked by running the exact DOMPurify config under jsdom. The rendered effect was **not** checked in a browser. | Low |
| **A-06** | The legacy `/api/messages*` routes are past their own published `Sunset` date of 2026-03-01 and still served. | `server.js:29105` | Informational |
| **A-07** | The web client ignores the logout response status, so no server-side fix to SEC-003 can reach the person until the client changes too. | `AuthProvider.jsx:446–452` | Included in SEC-003 |

## How failures are handled (task §4)

**The five behaviours the task names:**

| Behaviour | Classification | Evidence of rationale |
|---|---|---|
| Session checks skipped when the table probe fails (SEC-002, A-02) | **Temporary compatibility measure, never retired.** It became incorrect error handling once SQLite was the only production backend. | Added with session tracking in `564bf00` (v1.18.0), when `user_sessions` was new and the JSON backend had no sessions. Labelled "Graceful degradation". No later document chooses to fail open on faults. |
| Logout reports success when revocation fails (SEC-003) | **Incorrect error handling.** | A log-and-continue style across the whole route (`564bf00`, then `1444543`). The route's own comment states the opposite intent. |
| Socket admitted before standing is checked (SEC-004) | **Oversight.** | `edbed94` brought the handshake up to `validateSession` but not to standing. The comment there claims parity with REST. |
| Credential in legacy logging (SEC-001) | **Oversight, from two changes meeting by accident.** | Warning `5f28c45` (v1.11.0); query tokens `12c244a` (v2.16.0, for media). Neither change considered the other. |
| Audit reporting clean when verification fails (SUP-001) | **Oversight inside a deliberate design.** | `97f6f4e`: reading stdout from the error is correct, because npm exits non-zero on findings. Defaulting empty output to `{}` was not considered. |

None of them was necessary under a documented operating constraint. The only documented failure-tolerant policy I found is the seven-day cross-port grace for an *unreachable* home server (`verifyCrossPortStanding`). It is deliberate, bounded, needs a prior positive check, and gives way to an explicit withdrawal. It is not a defect.

**Does the pattern recur elsewhere?**
- **Yes:**
  - the `if (db.method)` feature detection around security checks (A-02);
  - the catch-and-log-then-`success: true` shape, also seen in logout's push cleanup;
  - fire-and-forget relays (A-04).
- **Counter-examples:**
  - `authorize.js` denies on evaluation errors;
  - the federation signature middleware denies;
  - `attachmentRefusal` fails closed;
  - one catch even says `return true; // fail closed` (`server.js:9814`).

So the code base knows the rule and mostly follows it. The exceptions cluster in **older code (v1.x) that later security work built on without revisiting**, and in **error paths that tests never exercise**.

## Recommended order

Details are in `02-REMEDIATION-PROPOSAL.md`:
1. SUP-001; the SEC-001 logger and the A-01 nginx check; QUAL-002; QA-001.
2. SEC-002 with A-02; SEC-004 with A-03; SEC-003, SEC-005 and A-07.
3. FED-001 with A-04.
4. ARCH-001, before the next migrating release.
5. After owner decisions: A-01 scoped media tokens; A-05 and QUAL-001 style policy; AI-001.

## Memory optimisation

**Codex's loading assumptions are right for this setup.** This session showed both files re-injected in full after compaction, which also means the cost repeats.

**The token figure is high.** Current startup is about 12–17k tokens, not a precise 16.9k.

**The 8k saving is optimistic.** A conservative plan that keeps every "must / never / only through" invariant saves about 4–5k.

**The most important gap is not size.** Several mandatory rules exist only in personal AI memory, outside the repository. They should go into CLAUDE.md first.

Details are in `03-MEMORY-OPTIMIZATION-RESPONSE.md`.

## Limitations of this review

- **Nothing was reproduced at runtime.** I ran no server test suite, did not start a server and did not exercise a browser. The one execution was the DOMPurify check. Every finding is confirmed by reading the source and tracing callers.
- **Production and native were not inspected.** The deployed servers (nginx log formats, environment, actual `USE_SQLITE`) and the native apps were not looked at.
- **Unreviewed areas.** As Codex also notes, SSRF, admin routes in full, notifications, uploads beyond the gate, the client in general, and npm registry results were not reviewed. Nothing here says those areas are secure.
- **I am not independent of the code.** I wrote much of it. I have tried to offset that by citing evidence for every qualification. The one severity reduction concerns a code comment.

## Integrity

Checksums were taken before writing and compared afterwards:
- `CLAUDE.md`, the 70 memory files, the 12 Codex reports and the 5 pre-existing files in `docs/audits/claude/` are byte-identical.
- HEAD is unchanged.
- The `Package.swift` hash is unchanged.
- The only new paths are the five files in this folder.
