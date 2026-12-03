# Code quality

## Phase 3 observation

Federation receipt and completion use distinct persisted status values, while duplicate detection reads only existence. This is a consistency defect across persistence, dispatch and sender accounting. See CORTEX-FED-001. Account-wide teardown also appears in a device-scoped path despite existing scoped helpers. See CORTEX-SEC-005.

## CORTEX-QUAL-002 — Duplicate style key overrides swipe settling

**Low · Confirmed by source inspection and build warning · Client gestures.** The style object at `client/src/components/messages/Message.jsx:277,306` defines `transition` twice. The later background transition overrides the earlier conditional transform transition. The swipe implementation therefore loses its configured settling transition on this surface. This is a UI polish issue. Browser behavior was not visually verified. Git history identifies `e04f20bd` for the newer declaration and `57752a18` for the older one. Combine the necessary transitions into one property. Low complexity. Verify a swipe return with transform animation, background hover behavior and suppression of transitions during dragging.

## CORTEX-QUAL-001 — Multiple message processing implementations require coordinated fixes

**Informational · Confirmed · Message processing**

`CLAUDE.md:158` explicitly records drift between server routes, the SQLite implementation and the client renderer. `server/server.js:1136–1175` and `server/database-sqlite.js:284–321` define their own sanitize-html options and functions. `client/src/components/messages/MessageWithEmbeds.jsx:554` performs client-side sanitization before rendering. Separate trust boundaries justify the renderer's defense. Multiple server policies create a risk that a future change reaches only some writers. No divergent sanitizer outcome was established here.

Catalog and test the intended parity of the two server policies and retain rendering defenses. Complexity is medium if caller-specific behavior differs. Verify legacy, current, federated and encrypted message handling before any consolidation. Introducing commit unverified.

The server entry point is 33,879 lines, the SQLite wrapper 18,072, and MainApp 3,065. These counts guide review prioritization. They do not establish a performance or correctness defect. Query cost, duplicate access logic, leak behavior and concurrency remain open.
