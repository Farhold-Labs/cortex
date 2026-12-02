# 04 — Development process recommendations

These are proposals only: CLAUDE.md and the other instruction files were not changed. "Existing" quotes or paraphrases what CLAUDE.md says today. "Proposed" is new wording for the owner to accept, change or reject.

## What the findings say about process

Nearly every confirmed defect is a case where **the rule already existed and the code broke it on an error path or a second path**:
- SEC-001: credentials in logs.
- SEC-002: fail closed.
- SEC-004: "the socket asks the same questions the HTTP API does".
- SEC-005: a rule written in a code comment.
- SUP-001: the gate's own stated purpose.

The rules are mostly adequate. What is missing is a habit of testing the **failure** path and the **second** entry point. A third pattern: a warning shown on every build (QUAL-002) went unread. And CI is advisory in practice, because merges use `--admin`.

## Area by area

| Area | Existing rule | Gap | Proposed addition |
|---|---|---|---|
| Fail-closed authorisation | Principle 5 says to fail closed: refuse to start if a control is unavailable. "Check session revocation before handlers run." | Written about startup. Says nothing about a check that fails at request time, or about a storage backend that lacks a check. | **"A security check that cannot run denies. Never treat 'can't tell' (an exception, a missing table, a missing method) as 'allowed'. Feature-detecting a check (`if (db.x)`) is allowed only where its absence is an explicit, logged configuration."** |
| Parity across entry points | Three-copy drift is noted for message processing. The socket comment states parity. | No general rule. | **"A rule enforced on REST must be enforced, by the same function, on the WebSocket handshake, the socket sweep, federation ingress and background jobs. A change to one names the others in its PR."** |
| Accurate reporting of failed operations | None in the repo. | Logout and the inbox both report success on failure. | **"A success response means the effect is durable. Distinguish done, already done, refused for good and failed (retry). Never answer 2xx from a `catch`."** |
| Credential redaction | "never log credentials or upstream URLs"; "No sensitive data in logs". | Doesn't name URLs that carry tokens, or the reverse proxy. | **"Never log a raw URL or query string from a request: log the route template. No session token in a URL. Where a URL must carry authority, mint a short-lived token scoped to one resource."** |
| Negative and failure-injection tests | "Security fixes ship with a counterfactual test." | Covers the fix, not the error paths of new code. No failure injection. | **"Every security-sensitive change includes at least one test where a dependency it relies on fails (a db write throws, the subprocess is missing, the peer answers 500), asserting that the outcome denies or reports failure."** |
| Distributed delivery integrity and idempotency | The credential handshake: "Nothing is retired until its replacement is known to have arrived" (sessions and federation keys). | Not applied to federation messages. | **"A receiver acknowledges a federated message only after its effect is committed. Deduplication is by (sender, id) and counts only completed work. Side effects run after commit."** |
| Transaction integrity | Examples only (`claimDiceRoll`, `replaceKeys`, "one transaction"). | No general rule. | **"Writes that must succeed or fail together go in one `db.transaction`. Never report partial success as success."** |
| Session revocation | The Sessions and auth section; the v2.105.2 comments on scoped teardown. | The scoped-teardown rule lives in a code comment. | **"Revocation updates the database first, then closes only the affected sockets (`disconnectRevokedSessions` / `disconnectFamily`). `disconnectUser` is for account-wide actions only. A sweep that finds lost standing revokes; it doesn't only close."** |
| Independent verification of security controls | CI audit, secret scan, schema check. Merges use `--admin`. | A gate can pass without evidence (SUP-001), and `--admin` lets a red build merge. | **"A verification tool fails unless it holds positive evidence. Treat a gate's own error as failure. Read the CI result before an `--admin` merge, and state it in the PR."** Also: an independent review (another agent or a person) of security-relevant PRs before release. |
| Build warnings | None. | QUAL-002 sat behind a build warning. | **"A new build warning fails CI"**, or at least: "read the build's warnings, and fix or explain each one". |
| Accurate feature-completion reporting | CHANGELOG entries "record what was measured or verified". CLAUDE.md asks you to say when something is verified only headlessly. | Mostly followed. The sampled history showed no false completion claims. | **"Release notes separate built / verified end-to-end / verified headlessly only / not verified."** |
| Rules outside the repository | None. | Several mandatory rules exist only in one person's AI memory (`03-…`). | **"A rule every contributor or agent must follow lives in CLAUDE.md, not only in personal memory."** |

## Suggested review checklist for security-relevant PRs

To go alongside the existing "Security checklist for new features":
- [ ] What happens if each dependency of this check (db, network, subprocess) throws? Is that tested?
- [ ] Which other entry points need the same check? REST, socket handshake, socket sweep, federation, jobs.
- [ ] Does any 2xx response depend on a write that might have failed?
- [ ] Is anything from the request URL logged?
- [ ] For federated or retried work: is it idempotent, and is it acknowledged only after commit?
- [ ] Counterfactual test present, and the CI result read before merge.

## On independent review

This audit added value mainly through cross-path comparison: REST against the socket, logout against password change, receipt against completion. Proposed:
- **Before any release that touches auth, sessions, federation or the audit gate**, run an independent review pass, by a person or a separate AI agent with no access to the author's reasoning, against the checklist above.
- **Record disagreements** in `docs/audits/` the same way, without either side editing the other's report.
