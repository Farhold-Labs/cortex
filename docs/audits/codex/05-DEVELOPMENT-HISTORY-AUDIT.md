# Development history

## Phase 3 · History evidence

44da0bb contains the original federation inbox idempotency pattern. edbed94 added socket revocation and the sweep, but the current handshake lacks a direct peer-standing check and logout uses account-wide teardown. 1444543 introduced the refresh-family logout failure warning. The current rules establish fail-closed, least-privilege and accurate logout commitments. The historical rule version applicable to each earlier commit and the full sequence of test edits remain unverified. The evidence supports defects and scope drift. It does not support claims of intentional weakening, falsified results or AI authorship.

## Phase 2 history attribution

`5f28c45` supplies the legacy warning text that intersects with later query-token support in `c21af7a`. `564bf00` introduced the observed session graceful-degradation pattern. `97f6f4e` introduced the dependency gate's empty-output parsing fallback. For the duplicate style key, Git blame assigns the background transition to `57752a18` and the later swipe-settling key to `e04f20bd`. These identifiers explain observed behavior without attributing intent or AI authorship. Repository-wide historical reversals and test weakening remain open.

The local snapshot contains 2,401 reachable commits. Recent merge subjects show promotion through QA and development. Sampled changes include the dependency classification change `7aa3966`, the preceding temporary exception `85ffe8e`, the parser update `7ccd389`, and tabletop work `710d1e1`. The changelog and audit gate explicitly acknowledge the production audit's development-dependency exclusion. That is documented scope. Build-tool risk remains separately actionable.

The query-token fallback is present in history at `c21af7a`. Commit attribution and intent were not inferred. The last change to the generated schema tool is `331ed09`. The associated upgrade assurance gap is documented in CORTEX-ARCH-001.

No finding of deliberate sabotage or unexplained destructive history is supported by this sample. Assessing regressions, test removal, hidden execution, or weakening across the full history requires a path-scoped diff review. No remote claims were verified.
