# Feature traceability

## Phase 3 · Representative traces

- Session termination: REST JWT and session-row validation, logout access and refresh revocation, socket registration and sweep traced. Happy-path integration assertions exist. Failure handling, device scope and initial remote standing have confirmed source gaps.
- Federation: signed ingress, local trust lookup, receipt storage, dispatch completion and sender acknowledgement traced. Verified by inspection at these boundaries. End-to-end remote identity, membership and private-message access remain open.
- Media credentials: offline tests verified encryption/decryption, rejection of unreadable tokens and migration behavior. Media delivery, file attachment enforcement and live video remain open.
- Registration, group messaging, notifications, synchronization and admin workflows remain without complete independent end-to-end traces. No new false shipped completion claim was established.

## Phase 2 verification

| Requirement | Evidence | Scope of verification |
| --- | --- | --- |
| Community bans, remote standing and channel discovery constrain capabilities | `tests/communities-authorize.test.cjs` and `tests/communities-model.test.cjs` | Both passed. Database and evaluator paths verified for their fixtures. UI, routes, sockets and federation transport remain open. |
| Priority alerts render dedicated icons | `tests/alert-priority-icons.test.cjs` | Source assertions and their counterfactual passed. Browser rendering unverified. |
| Release asset generation stamps the service worker | `npm --ignore-scripts run build` plus version marker check | Verified for web build 2.179.0. Installed native clients and service-worker upgrade behavior remain open. |
| Logout revokes credentials | `server/server.js:5875–5911` | Normal path present. Documented success is unreliable when revocation fails, as recorded in CORTEX-SEC-003. |
| Historical data survives boot migrations | Synthetic v2.150.0 schema and current SQLite wrapper | One account survived two boots. Broader fixtures and data paths remain unverified. |

| Requirement or claim | Implementation and verification evidence | Status |
| --- | --- | --- |
| Private attachments follow wave read access | `CLAUDE.md:181–193`, `server/server.js:5261–5297`, `tests/attachment-access.test.cjs:153–264` | Guard inspected. Existing integration assertions identified. Tests unexecuted. |
| Revoked sessions lose live and subsequent access | `docs/API.md:71–77`, `server/server.js:5541–5598`, `tests/session-revocation.test.cjs:147–215` | HTTP guard inspected. Runtime and socket path unverified. |
| Federation authenticates metadata and signed body | `docs/API.md:3728`, `tests/federation-signature.test.cjs:138–192` | Negative assertions identified. Reception, replay and downstream policy remain unverified. |
| Server rolls tabletop dice and restricts secret results | `docs/API.md:4882`, `tests/ttrpg-dice.test.cjs:134–238` | Existing integration assertions identified. UI and persistence trace pending. |
| Saving-throw conditions, advantage and upcast dice | `CHANGELOG.md:11–30`, commit `710d1e1` | Historical completion and test claims identified. Independent verification pending. |
| Export, advanced search, OBS ingress, persistent floating player and iOS App Store distribution | `OUTSTANDING-FEATURES.md:191–223` | Documented as deferred. Implementation status not independently verified. |

Continue with recent completion claims, then trace each through UI, server, permission checks, persistence and real-time or federation transport. No sampled shipped feature was established as falsely documented as complete.
