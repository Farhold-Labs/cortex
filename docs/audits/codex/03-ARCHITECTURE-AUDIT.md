# Architecture audit

## Phase 3 · Security invariants

| Invariant | Basis and observed coverage |
| --- | --- |
| Establish authoritative access before serving protected content. Unavailable required controls deny access. | Existing CLAUDE.md:135–152. Sampled Community evaluator and signature middleware deny. Session-table and socket paths need correction. |
| Revocation follows the session or family across REST and live delivery. Account-level bans apply account-wide. | Existing revocation and least-privilege policy. Specific live and failure-path violations recorded. |
| Sensitive credentials remain out of request and application logs. | Existing CLAUDE.md:152. Legacy warning violates this invariant. Proxy configuration unverified. |
| Signed peer trust never grants local content membership or replaces a local privacy check. | Existing Community and media design direction. End-to-end federation enforcement remains unverified. |
| A dependency audit is clean only after a valid, completed audit result. | Proposed explicit CI contract based on existing gate intent. Offline reproduction violates it. |
| A successful response has a stated completion meaning. Persisted completion and retry state agree. | Proposed cross-subsystem invariant based on logout and federation retry failures. Distinguish queued, processed, permanently rejected and transient failure. |

## Phase 2 · CORTEX-ARCH-001

Medium severity retained. The current gate passed with 136 tables, 218 indexes and 5 triggers. A separate historical fixture created from the v2.150.0 tagged schema applied the watch-party rebuild and added `pings.roll_id`. A synthetic account remained intact and SQLite integrity and foreign-key checks passed on two successive opens. This demonstrates one historical boot scenario. It does not establish complete schema equivalence, encrypted database support, or historical data migration correctness for populated tables. `docs/DEPLOYMENT.md:590,722–723` requires a pre-release verified backup for migrations. The range of supported historical source versions remains undocumented in the sampled material.

Cortex has an Express server and a React client, with SQLite persistence and boot-time migrations. The documented boundaries are client-side encryption for message content, independent wave audiences inside Community channels, and server-side access enforcement for media and attachments. The sampled authorization and attachment implementations show these distinctions. The review did not establish that every REST, WebSocket, federation or background caller applies them consistently.

## CORTEX-ARCH-001 — Schema gate does not validate upgrades from historical schemas

**Medium · Confirmed · Persistence and CI**

`CLAUDE.md:302–312` and `.github/workflows/ci.yml:63–66` describe fresh and migrated schemas converging. `tools/generate-schema.mjs:79–86` builds the reference database from the current checked-in schema plus boot updates. Lines 126–158 compare this with the current schema loaded alone. The comparison checks normalized definitions, but neither input represents an older installation. Relevant history includes `331ed09`, the last observed change to the tool.

This gate verifies generated schema consistency. An upgrade omitting a change already present in the current generated schema can escape the comparison. No specific upgrade failure was demonstrated. Expected evidence is an upgrade from representative supported historical states with existing data. Add disposable historical fixtures, compare structural postconditions and verify retained data. Medium complexity. Regression risks include brittle fixtures, inconsistent encryption configuration, and failure to exercise intermediate release states. Validate a supported historical upgrade and an interrupted/repeated migration.
