# Preliminary executive summary

## Phase 3 assessment

The unchanged snapshot now has 12 findings, all Confirmed by source inspection, with execution evidence recorded separately. Counts are 7 Medium, 3 Low and 2 Informational. Three findings are new. No severity changed and no previous finding was disproven.

Security and delivery failures are handled inconsistently across components. The audit gate, session-table probe, logout and inbox acknowledgement each convert a specific failure into acceptance or success. Other boundaries deny when evidence is missing. The existing seven-day cross-port offline grace is a documented availability policy contingent on a prior positive verification and active pairing.

New release priorities are the WebSocket handshake's missing immediate home-standing check and the inbox's conflation of receipt with successful processing. Device-scoped logout also closes unrelated sockets for the same account. These findings are source-confirmed. Their production occurrence was not established. Three additional offline media-token tests passed, bringing the cumulative selected count to 59. The previous schema, web build and gate results were retained.

The findings show specific gaps against current security and completion contracts. The sampled history does not establish deliberate weakening or false completion of a shipped feature. Federation transport, active-session enforcement, browser/native workflows, registry results and effective Claude loading still lack sufficient evidence for release readiness or repository-wide conclusions.

## Phase 2 assessment

The active snapshot is unchanged. Nine findings are now recorded, comprising five Medium, two Low and two Informational, all Confirmed within their stated scope. The three original Medium findings retain their severity. The audit-gate false success is now reproduced offline. Historical upgrade coverage now includes one synthetic SQLite fixture, and the token-logging investigation now includes all five legacy registrations and documented production log collection.

Two new Medium findings concern session checks that allow JWT authentication when tracking-table detection fails, and logout that reports success on revocation errors. One new Low finding concerns a duplicate React style key that overrides swipe settling. No prior finding was disproven.

The 56 selected tests, the generated-schema check, the historical smoke check, and the web build with service-worker stamp all passed. The production dependency gate failed its failure-handling check. The test selection supports specific Community authorization and model behavior. Evidence remains insufficient for release readiness, overall security posture, architecture-wide compliance or functional completeness. No new evidence establishes a false shipped completion claim or deliberate misconduct. Estimated Claude startup context is substantial, with effective configuration and real task usage still unmeasured.

The read-only audit of `develop` at `5b4836e12b686a610d921ece6db70a1a16a0000c` has established several actionable defects. This commit also matches the locally recorded `origin/master`. The review is incomplete and does not establish repository-wide trust or release readiness.

Six preliminary findings were recorded. Three are Medium and Confirmed, one is Low and Confirmed, and two are Informational and Confirmed. Confirmation means the cited implementation or configuration was verified by inspection. Live credential exposure, registry failure, and historical migration failure were not established.

- Legacy API logging includes the original request URL after authentication that accepts URL-carried JWTs. The code can expose a session credential in warnings.
- The dependency audit gate can print a clean result when npm fails with empty stdout.
- The generated-schema gate starts from today's schema, leaving older upgrade paths outside what the check proves.

The evidence establishes an authentication documentation mismatch and overstated upgrade coverage. It does not establish deliberate bypass, sabotage, unexplained destructive changes, or false completion of a specific shipped feature. Historical release test assertions were not independently reproduced. See [coverage and resumption](11-AUDIT-COVERAGE.md) for outstanding work.
