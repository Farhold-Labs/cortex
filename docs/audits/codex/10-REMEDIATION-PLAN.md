# Remediation plan

## Phase 3 · Before the next production release

1. Correct mandatory session checks, immediate socket standing validation and logout revocation error handling (SEC-002, SEC-004, SEC-003). Validate REST and WebSocket together against one fail-closed invariant. Include scoped teardown in the same regression exercise (SEC-005).
2. Stop sensitive URL logging (SEC-001). Confirm application and inherited proxy redaction, then evaluate deployed log exposure with the owner.
3. Make dependency audit infrastructure failures fail CI (SUP-001), then run advisories against both trees before using the result as a release signal.
4. Make receiver completion and sender delivery status agree across transient errors and retries (FED-001). Start with documented acknowledgement semantics and durable idempotency.
5. Expand migration verification to representative populated databases before a migrating release (ARCH-001), then close remaining end-to-end checks. The gesture finding and memory proposal can be scheduled separately.

Require explicit authorization for remediation. The architecture report distinguishes existing security rules from proposed operational invariants.

## Phase 2 sequencing

1. Prioritize CORTEX-SEC-001, CORTEX-SEC-002 and CORTEX-SEC-003 together. Establish the supported authentication compatibility modes and client handling of retryable logout before changing policy. The logging redaction can proceed independently once approved.
2. Fix the now-reproduced empty-output audit path in CORTEX-SUP-001 and run current advisory verification against both package trees. Treat the build-time dependency tree as a separate risk surface.
3. Use the v2.150.0 smoke case as a starting fixture for CORTEX-ARCH-001. Add older supported releases, encrypted SQLite where supported, populated migrated tables and full postconditions.
4. Correct the swipe transition override in CORTEX-QUAL-002 and verify it visually. Preserve the distinct input and display responsibilities in CORTEX-QUAL-001 until parity has been tested.
5. Measure actual Claude memory loads before deciding whether to adopt the estimated context budgets. Preserve every historical record and security constraint during any owner-approved extraction.

1. **Immediate security.** Remove session credentials from legacy warnings and assess the owner-controlled log retention/exposure scope. Separate session authentication from any narrowly scoped URL media authorization. Preserve client compatibility while migrating callers (CORTEX-SEC-001).
2. **High-priority functional corrections.** Make the dependency audit gate fail on missing or invalid reports. Restore confidence in gate output before acting on a clean result (CORTEX-SUP-001).
3. **Architectural corrections.** Establish a supported upgrade baseline, then add representative historical-state migration fixtures (CORTEX-ARCH-001).
4. **Reliability and performance.** Compare server sanitization policy and call sites before deciding whether changes are needed (CORTEX-QUAL-001). Measure query and process behavior during the extended review.
5. **Testing improvements.** Correct the stale schema coverage comment (CORTEX-QA-001). Execute reviewed CI procedures in a disposable, credential-free workspace and establish end-to-end negative cases for documented authorization policies.
6. **Documentation and memory.** Reconcile the authentication API contract after the compatibility decision. Review effective Claude instruction load and preserve decision history while reducing active context (CORTEX-AI-001).
7. **Optional improvements.** Review action pinning and build-time dependency policy as part of the complete supply-chain review.

Remediation requires owner approval. These priorities are provisional pending the remaining audit.
