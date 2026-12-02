# 02 — Remediation proposal

This is a proposal only. Nothing here has been implemented, and remediation needs the owner's authorisation (the coding pause of 2026-12-02 is still in force). Finding IDs are Codex's; A-01 to A-07 are the additional observations listed in `00-AUDIT-RESPONSE.md`.

**Principles.**
- Make the smallest change that restores the documented rule.
- Don't redesign.
- Every security fix ships with a counterfactual test, as CLAUDE.md already requires: the same scenario with the fix stripped out must fail.

## Order at a glance

| Batch | Contents | Why this order | Size |
|---|---|---|---|
| 1 | SUP-001; SEC-001 logger; A-01 nginx log check (ops); QUAL-002; QA-001 | Cheap, independent, no compatibility questions. SUP-001 first, so later batches are gated by a gate that works. | Small |
| 2 | SEC-002 and A-02; SEC-004 and its extensions; SEC-003, SEC-005 and A-07 | One theme: authentication must fail closed and revocation must be accurate. Review together against a single invariant. | Medium |
| 3 | FED-001 and A-04 | Needs a careful idempotency review of each handler. Mixed-version behaviour must be thought through. | Medium–High |
| 4 | ARCH-001 | Must land before the next **migrating** release, not necessarily before the next release. | Medium |
| 5 | A-01 transport (scoped media tokens); A-05 and QUAL-001 style policy; AI-001 | Need owner decisions on compatibility and policy first. | Medium |

Each batch is one release. Batches 1 and 2 could share a release if the owner prefers.

---

## Batch 1

### CORTEX-SUP-001: audit gate fails closed
- **Correction.** In `tools/audit-gate.mjs`:
  - treat a spawn failure (`err.code` such as ENOENT, or `err.signal`) as failure;
  - treat empty stdout as failure;
  - treat a report without the npm 7+ `auditReportVersion` and `metadata.vulnerabilities` fields as failure.
  - Keep reading `err.stdout` when npm exits non-zero *with* a valid report: that is how advisories arrive.
- **Affected.** That file only.
- **Compatibility.** None. CI on GitHub runs npm 10+, which emits `auditReportVersion: 2`.
- **Security.** Restores the gate's meaning.
- **Tests.** A new `tests/audit-gate.test.cjs` that runs the script with a fake `npm` placed first on `PATH`. Each case and the exit it must give:

  | Case | Exit |
  |---|---|
  | (a) clean report | 0 |
  | (b) one moderate advisory | 1 |
  | (c) report with `error` | 2 |
  | (d) empty stdout, exit 1 | non-zero |
  | (e) no npm on PATH | non-zero |
  | (f) `{}` | non-zero |
  | (g) malformed JSON | non-zero |
  | (h) excused advisory before / after its date | 0 / 1 |

  Today, (d), (e) and (f) pass the gate when they should fail.
- **Complexity.** Low.
- **Dependencies.** None.
- **Rollback.** Revert the file. Until it is fixed, read the CI log for each audit step and confirm that a real report was printed.

### CORTEX-SEC-001 (logger) and A-01 (ops check)
- **Correction.**
  - `deprecatedEndpoint` logs `req.method` and `req.baseUrl + req.route.path` (the template, never the URL).
  - Separately, the owner checks each server's nginx `log_format`. If it records `$request` (the default), either:
    - define a format that logs `$uri` without `$args`; or
    - use a `map` that strips `token=` from `$request_uri`.

    Then decide what to do with the existing access logs (rotate or purge).
- **Affected.** `server/server.js` (one line), and the nginx configuration on dev, QA, port1, farhold, PMP and the standby. `landing/nginx.conf` should gain the redacting format so new installs get it.
- **Compatibility.** None.
- **Security.** Removes the token from both sinks. Tokens already logged stay valid until they expire or are revoked; access tokens last at most 24 hours, 60 minutes by default.
- **Tests.** Call a legacy route with `?token=<placeholder JWT>`, capture `console.warn`, and assert the token string is absent. Counterfactual: the current line fails it.
- **Complexity.** Low.
- **Rollback.** Trivial.

### CORTEX-QUAL-002
- **Correction.** One `transition` key: `swipe.settling ? 'transform 180ms ease-out, background 0.1s ease' : 'background 0.1s ease'`. Suppress it during a drag if the drag code relies on that.
- **Tests.** The build must produce no duplicate-key warning; add a check to CI that fails on that warning class. Check the gesture headlessly at a phone size.
- **Complexity.** Low.

### CORTEX-QA-001
- **Correction.** Reword the comment: the gate compares definitions, and the test checks the columns explicitly so that a failure names the missing column.
- **Complexity.** Trivial.

---

## Batch 2: one fail-closed invariant for authentication

**The invariant to review against.** A request or socket is admitted only when every one of these is affirmatively confirmed:
1. a valid signature;
2. a live session row, when tracking is enabled;
3. the account is not disabled or banned;
4. for a cross-port account, its home node is still active.

The same function answers for REST, the socket handshake and the sweep. When the answer is no, the session is revoked as well as the connection closed.

### CORTEX-SEC-002 and A-02
- **Correction.**
  - At boot: if `SESSION_TRACKING_ENABLED` is true and the storage backend lacks session support, or `user_sessions` is absent, refuse to start, with a message naming the setting. CLAUDE.md principle 5 already requires this.
  - `hasSessionTable()` returns true, false or throws. It must not turn an exception into false.
  - `validateSession` denies when the probe throws, with the same "Session validation unavailable" it already uses for lookup errors.
  - **Owner decision:** either refuse the JSON backend when `NODE_ENV=production`, or retire it. Then fix `.env.example`, where `USE_SQLITE=true` is commented out.
- **Affected.** `server/server.js` (`validateSession`, `revokeSessionByToken`, the boot section) and `server/database-sqlite.js` (`hasSessionTable`).
- **Compatibility.**
  - A server that sets `SESSION_TRACKING_ENABLED=false` keeps working, because the choice is explicit.
  - A JSON-backend dev setup would stop starting until it sets `USE_SQLITE=true` (or opts out explicitly, if the owner keeps that mode).
  - The production servers are believed to use SQLite already.
- **Security.** Closes the silent bypass of revocation, logout and the ban check.
- **Tests.**
  - Stub `db.hasSessionTable` to throw, then:
    - a REST call with a valid token gets 401 or 503, not 200;
    - a socket `auth` gets `auth_error`.
  - Boot with tracking enabled and the table dropped: the process exits non-zero.
  - Boot with `SESSION_TRACKING_ENABLED=false`: it starts, and the setting is visible in the startup banner. The banner already shows it.
  - Counterfactual for each.
- **Complexity.** Low–Medium.
- **Dependencies.** None.
- **Rollback.** Revert. If the boot refusal blocks a node, `SESSION_TRACKING_ENABLED=false` is an explicit, visible stopgap. It is not a silent one.

### CORTEX-SEC-004 (and the gaps found while reviewing it)
- **Correction.**
  1. The handshake calls `crossPortStandingWithdrawn(user)` and refuses with `SESSION_REVOKED`.
  2. When the sweep finds standing withdrawn, it calls `revokeAllUserSessions`, exactly as `authenticateToken` does.
  3. When a node's status leaves `active`, or the node is deleted, through `PUT` or `DELETE /api/admin/federation/nodes/:id`, the server revokes and disconnects the users whose `home_node` is that node.
  4. Refuse a handshake when `findUserById` returns null. Today `user &&` lets it through.
- **Affected.** `server/server.js`: the handshake, the sweep and the two admin routes.
- **Compatibility.** Cross-port users of a suspended node must sign in again after the node is restored. The test at `communities-federation.test.cjs:708` already expects that.
- **Security.** Live delivery is withdrawn at the moment standing is, and cannot be reopened by reconnecting.
- **Tests.**
  - With the node suspended in the database and the session row left valid, a **new** socket `auth` is refused.
  - After the sweep closes a socket, reconnecting with the same token is refused.
  - Suspending through the admin route closes the socket within 1 s, without waiting for the sweep.
  - The existing test at `session-revocation.test.cjs:181` stays.
  - Counterfactual for each.
- **Complexity.** Low–Medium.
- **Dependencies.** Shares the "admit" function with SEC-002 if the two are unified.
- **Rollback.** Revert by change. Each of the four is independent.

### CORTEX-SEC-003, CORTEX-SEC-005 and A-07 (logout)
- **Correction.**
  - **Server.**
    - Revoke the access session and the refresh family in one SQLite transaction.
    - Return 200 `{ success: true }` when both are revoked, or were already revoked: logout stays idempotent.
    - Return **503** `{ code: 'LOGOUT_INCOMPLETE' }` when either write fails.
    - Distinguish the outcomes of `revokeSessionByToken`: revoked, already revoked or not found, disabled, error.
    - Close only the revoked sockets, with `disconnectRevokedSessions(userId, 'Signed out')` (SEC-005).
  - **Client** (`AuthProvider.jsx`).
    - Always clear local credentials, as now.
    - On a non-2xx response or a network error, tell the person that sign-out on the server did not finish and that "Sign out other devices" in Settings will finish it.
- **Affected.** `server/server.js` (the logout route and `revokeSessionByToken`), `server/database-sqlite.js` (a new transactional helper) and `client/src/views/AuthProvider.jsx`.
- **Compatibility.**
  - Older clients ignore the status anyway, so a 503 changes nothing for them.
  - The native apps load the deployed client, so a server deploy reaches them.
- **Security.** The person is no longer told a credential is dead when it is not.
- **Tests.**
  - Make each write fail in turn (stub the db method to throw). Each time, assert:
    - the response is 503;
    - the persisted state shows the other write rolled back or still pending, as designed;
    - a second logout succeeds and both credentials end up revoked.
  - Two devices: logging out on A leaves B's socket open for 5 s and B's REST calls still return 200 (SEC-005).
  - Logging out twice returns 200 both times.
  - A client test that the notice appears on a 503.
- **Complexity.** Medium.
- **Dependencies.** After SEC-002, so that "tracking disabled" is an explicit outcome.
- **Rollback.** Server and client can roll back independently. A rolled-back client just goes back to ignoring the status.

---

## Batch 3: federation delivery integrity

### CORTEX-FED-001: recommended strategy

**What must stay.**
- The envelope format.
- Signed ingress (`authenticateFederationRequest`).
- At-least-once delivery from the queue.
- The rule that an already-processed duplicate is acknowledged.

**Recommended changes:**
1. **Acknowledge only completion.**
   - Change `hasReceivedFederationMessage` to return the row's `status`.
   - If the status is `processed` or `rejected`, answer `{ success: true, duplicate: true }` as now.
   - If it is `received`, the earlier attempt threw or the process died mid-handler. Re-run the handler.
   - This is safe from concurrent double-processing **in the current code**, because the handler contains no `await` between the duplicate check and the "processed" mark (verified in `01-FINDING-VALIDATION.md`). Add a test that fails if anyone introduces one; see the tests below.
2. **Make the database part atomic.**
   - Wrap the synchronous `switch` and `markFederationInboxProcessed` in one `db.db.transaction(...)`.
   - A throw then rolls back every write the handler made, so a re-run starts clean.
   - better-sqlite3 transactions are synchronous, which fits the handler as it is.
3. **Defer side effects until after commit.**
   - The handlers call `broadcastToWave`, push and relays inline. Collect those as closures in an `afterCommit` list and run them only after the transaction commits.
   - Without this step, a re-run could notify twice. The `new_ping` handler is already protected (`priorPing` at `:21213` suppresses the re-broadcast), but each handler must be checked.
4. **Record permanent refusals.**
   - Where a handler deliberately drops a message (for example `federatedCiphertextRefusal`, or a copy offered against another wave), mark the row `rejected` and answer 200 `{ rejected: true }`.
   - That ends retries for something that can never succeed, and gives an audit trail.
   - A genuinely broken message that throws keeps being retried, up to the queue's five attempts, and then fails visibly in `federation_queue.last_error`.
5. **Scope deduplication to the sender.**
   - Look up `(source_node, id)` instead of `id` alone. One way: add a unique index on `(source_node, id)` and keep the primary key, after checking for collisions in existing rows. A cheaper way: prefix the stored id with the source node for new rows.
   - Either way, one ally can no longer suppress another's message by guessing its id.
6. **Queue relays.**
   - Relays at `:21263–21270` should go through `queueFederationMessage` on failure, as `sendPingToFederatedNodes` already does (A-04).
7. **Leave historical rows alone.**
   - Rows already at `received` are past failures whose senders have since marked them delivered. No retry will come for them.
   - Report their count once at boot, so the owner can see how much was lost.
   - Do **not** replay them: their payloads were never stored on the receiver.

**Sender side.** No protocol change is needed. "2xx means delivered" becomes true once the receiver returns 2xx only after commit or a recorded rejection.

**Mixed versions.** An un-upgraded receiver keeps the old behaviour. All allied servers are operated by the owner and upgraded in the same release, so a staged roll-out needs no compatibility flag. For third-party allies, the change is still backwards compatible on the wire.

**Duplicate risk.**
- With step 2, a re-run repeats no database writes.
- With step 3, it repeats no side effects.
- The remaining risk is a crash after commit but before the 200 is sent. The row is then `processed`, so the retry gets a duplicate acknowledgement, which is correct.

**Tests** (new `tests/federation-inbox-integrity.test.cjs`, with two servers from the existing harness):
- Make a handler throw once, for example through a test-only hook guarded by `NODE_ENV=test` in the same style as `SOCKET_REVALIDATE_MS`. Then:
  - the first POST gets 500;
  - the resent identical envelope gets 200 `processed`, and the effect is present exactly once;
  - a third resend gets `duplicate: true`.
  - Counterfactual: with the current code, the second POST returns `duplicate` and the effect is absent.
- A `wave_member_left` delivery that fails once still removes the person and schedules the rekey after the retry.
- The same id from two different allies is processed for each.
- A static test that fails if the inbox handler body between the duplicate check and the "processed" mark contains `await`. This guards the safety argument in step 1.

**Complexity.** Medium–High. Steps 1, 2, 4 and 5 are small. Step 3 needs one change for each message type, about 25 of them.

**Dependencies.** None on batches 1–2.

**Rollback.**
- Steps 1 and 2 revert cleanly.
- Step 5's index is additive and harmless to leave in place.
- If step 3 is partly applied, it still behaves correctly; at worst a notification repeats.

---

## Batch 4

### CORTEX-ARCH-001
- **Correction.**
  - Add `tests/historical-upgrade.test.cjs`. It builds a database from the `schema.sql` of each supported starting version: at minimum the oldest version any known install runs, a mid-range tag such as v2.150.0, and the previous release.
  - Seed representative rows in users, waves, pings, participants, sessions, communities and attachments, then boot through `DatabaseSQLite` twice.
  - Assert:
    - the definitions match a fresh build;
    - `integrity_check` and `foreign_key_check` pass;
    - the seeded rows survive with their values.
- **Owner decision.** The oldest supported starting version.
- **Also.** Correct the CLAUDE.md sentence about what `--check` proves.
- **Complexity.** Medium.
- **Rollback.** The tests are isolated.

---

## Batch 5 (after owner decisions)

- **A-01 transport.**
  - Replace `?token=<session JWT>` in media URLs with a token scoped to one resource and short-lived, of the same shape as the attachment-session cookie.
  - Then accept `req.query.token` only on the media routes that still need it, and eventually on none.
  - Compatibility: the native apps load the deployed client, so one server deploy updates them.
  - Medium complexity.
- **A-05 and QUAL-001.**
  - Decide one message HTML policy.
  - In the client, set DOMPurify's `ALLOWED_TAGS` to the server list plus the tags markdown emits, and forbid `style` (or allow only `max-width` / `height`, which the server adds itself).
  - Then make the two server copies agree.
  - Test with a policy matrix covering each entry point (REST, SQLite write, federation, encrypted render) and assert the same output.
  - Low–Medium.
- **AI-001.** See `03-MEMORY-OPTIMIZATION-RESPONSE.md`. It changes no code.
