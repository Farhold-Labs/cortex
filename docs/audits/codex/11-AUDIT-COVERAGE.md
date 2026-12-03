# Audit coverage and resumption record

## Phase 3 checkpoint

Three new source-confirmed findings bring the total to 12. No changes to earlier severity or evidence classifications. The audit remains incomplete.

| Scope | Coverage and remaining dependency |
| --- | --- |
| Fully verified bounded checks | Three media-token unit behaviors, alongside prior selected checks. No entire application subsystem received full coverage. |
| Partially reviewed | REST/socket authentication, logout, refresh and remote standing, signed federation ingress and inbox lifecycle. Continue static tracing and use a separate private-network runner for service tests. |
| Limited or unreviewed | Complete private-message and channel flows, admin, notifications, attachment use, browser/native, SSRF, registry, deployed configuration, broad history, historical data and managed Claude settings. Additional audit time and existing platform infrastructure required. |
| Verified invariants | Sampled invalid JWT, invalid peer signature and unreadable token behavior. Prior Community evaluator checks and current schema consistency retained. |
| Unverified invariants | Complete revocation, private-resource federation isolation, end-to-end retries, recovery, durable commits and proxy log redaction. |
| Reproduced defects | SUP-001 in Phase 2. No new application security defect reproduction or source mutation in Phase 3. |
| Source-confirmed additions | SEC-004, SEC-005 and FED-001. Production occurrence and broader impact remain unknown. |
| Execution blockers | bwrap loopback setup fails. Host denied private namespace creation. Reviewed service tests require an isolated runner. Registry access, deployed config and real Claude context measurement require separate approved environments or owner evidence. |

Tracked application files and Claude records were read only. Ignored and external files still lack an initial byte-level baseline. No production access, remediation, dependency installation, deployment, commit or push was performed.

## Phase 2 checkpoint

The audit remains open. The original baseline and six findings are preserved. Phase 2 deepened all three Medium findings and added CORTEX-SEC-002, CORTEX-SEC-003 and CORTEX-QUAL-002. No severity changes or disproven findings.

| Coverage | Verified in Phase 2 | Outstanding |
| --- | --- | --- |
| Repository and integrity | Same active branch and HEAD, original Swift edit hash unchanged, empty index, twelve audit paths only | Ignored files and external Claude memory lack a byte-by-byte baseline |
| Security | Legacy log registrations, REST session-table failure and logout failure paths, Community evaluator and role tests | Recovery, complete administration, private-wave alternate access, WebSocket revocation, caches, media and SSRF path inventory |
| Federation and voice | Main signed middleware and one Community voice token issuance path sampled | Replay/deduplication, route exceptions, SSRF, downstream federation delivery, direct calls, LiveKit live revocation |
| Persistence and QA | Current schema gate, synthetic v2.150.0 two-boot smoke case, 56 selected tests | Full suites, representative historical data and encrypted DB upgrades, runtime auth/federation, browser and native |
| Release and supply chain | Web build and stamp, negative audit-gate subprocess check | Registry advisories, complete dependency validation, deployment and restore controls |
| History, requirements and Claude | Selected origins, feature samples, memory index and settings structure, conditional context budgets | Broader history and recent feature traces, individual permission patterns, effective configuration and measured context |

The same loopback sandbox initialization error recurred. Approved bounded runs demonstrated offline isolated verification is possible for selected tasks, but the broader service-based execution has not been isolated and reviewed. No production access, dependency installation, deployment, commits or pushes occurred. Application code and Claude assets were read only. Temporary execution copies and their outputs were under `/tmp`.

The audit is in progress. The target snapshot is `5b4836e12b686a610d921ece6db70a1a16a0000c`, shared by checked-out `develop` and locally recorded `origin/master`. Local `master` is `dc255d5`, 41 commits behind. The history contains 2,401 commits reachable from HEAD and the checkout is non-shallow. No remote freshness check was performed.

The initial status showed one pre-existing unstaged change in `client/ios/App/CapApp-SPM/Package.swift`. Its observed working-copy Git blob hash is `8e1a36737abb9c207e8e75be6367e6dee05cacf4`. No staged changes or non-ignored untracked entries were reported. Ignored deployment credentials, data, logs and native build artifacts were inventoried by path only.

All twelve report files exist. The eleven companion reports contain preliminary evidence and six findings. No application tests or builds have run.

The command sandbox failed during startup with a loopback configuration error. The successful inventory commands used approved read-only escalation. The first server restart interrupted the inventory. Recovery rechecked branch, status and report paths before creating this record.

| Workstream | Completed sampling | Resume here |
| --- | --- | --- |
| Requirements | Root instructions, roadmap deferred section, README/API/deployment section inventory, recent changelog | Read the underlying privacy, federation, E2EE and Community decisions and resolve conflicts with current code. |
| Server and security | JWT middleware, legacy warnings, attachment refusal and Community evaluator | Trace login, recovery, revocation, administration, resource ownership, WebSocket authorization and media paths. Continue defensive inspection of injection, upload, logging and resource controls. |
| Federation and privacy | Signature tests inventoried, cross-port standing in auth middleware sampled | Trace trust, identity, caches, bans, replay, SSRF controls and outbound/inbound and live delivery paths. |
| Client and features | Renderer sink and sealing helper located, sampled feature matrix | Trace send/edit across client surfaces and validate recent claimed releases end to end. Native, PWA, landing and desktop paths require deeper review. |
| Database and code quality | Generated-schema gate and duplicate sanitization points sampled | Review migrations and durable transactions, historical upgrade handling, cleanup, performance and concurrency. |
| History | Local history availability, recent subjects and selected search results | Review security-sensitive diffs, removed implementations and tests, reversals and author attribution where supported. |
| QA | CI and sampled negative assertion inventory | Use a credential-free disposable snapshot and existing compatible dependencies once isolated execution is available. Inspect scripts and run the approved verification procedures. |
| Claude | Root security, architecture and reference guidance, sizes and Cortex-only memory inventory | Review topic index, local permission rules, instructions, hooks and MCP for contradictions and sensitive behavior. Verify effective context loading. |
| Supply chain | CI configuration, audit wrapper and deployment section inventory | Verify locked versions against primary advisory sources. Trace install and deployment scripts, backup/restore behavior, native build dependencies and artifact handling. |

Integrity checkpoint after report creation used `git status --short --branch --untracked-files=all`, `git hash-object client/ios/App/CapApp-SPM/Package.swift`, and `git diff --check`. The pre-existing iOS edit retained its observed hash. The twelve audit reports were the only new non-ignored paths, with no other tracked change shown. No commit, push, dependency installation, or deployment command was run. No application or Claude files were edited by this audit. Ignored developer data and outside-repository memory were not independently fingerprinted, so Git does not prove their byte-for-byte integrity. Repeat this checkpoint when the full audit finishes.
