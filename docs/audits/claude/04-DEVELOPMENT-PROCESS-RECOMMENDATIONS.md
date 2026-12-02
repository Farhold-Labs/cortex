# Development process recommendations

## Existing rules and observed application

CLAUDE.md:74–106 already requires tests, a client build, counterfactual verification for security fixes and real UI checks for applicable changes. Lines 135–152 require fail-closed controls, revocation before handlers and credential-free logging. The observed session probe and legacy warning conflict with those rules. REST and live authorization diverge in the socket handshake. The API logout contract promises server-side revocation, while the implementation can overstate it. The gate’s dependency-installation or process failure must be assessed under the stated CI requirement. The historical rule text applicable to every introducing commit remains unverified.

## Proposed clarifications

1. When mandatory authorization evidence is missing, invalid or unavailable, deny before effects or delivery. Document any bounded availability exception, the prior evidence it requires and how explicit withdrawal overrides it. Apply the same invariant to REST, WebSockets, media and federation.
2. Represent completed, already completed, transiently failed, and permanently rejected outcomes explicitly. Acknowledge durable federation completion. Specify idempotency scope, atomic database boundaries and durable delivery of external effects in the design review.
3. Log allowlisted fields. Redact sensitive values at app, proxy and collector boundaries. Test formatters with synthetic placeholders.
4. For security-sensitive changes, record negative tests and fault injection for required stores, process exits, malformed replies, retries and partial commits. Prefer guard-level and controlled persistence faults, backed by ordinary integration tests in a network-isolated environment. Document skipped checks and their prerequisites.
5. Document logout scope and required persistence writes. Verify revoke, refresh and socket teardown outcomes together. Keep unrelated devices functioning and preserve account-wide enforcement for account actions.
6. Treat verification infrastructure failures as release failures. Record the validation actually executed, the exit and meaningful output, and the scope. Use an independent review of security controls and failure behavior before relying on green CI. Distinguish shipped implementation, verified end-to-end operation and unverified surfaces in release notes.

These are proposed wording and process changes. Resolve owner-approved compatibility exceptions first. No instruction or test updates were made.
