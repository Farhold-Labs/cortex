# Deployment and supply chain

## Phase 3 status

No registry checks or deployment executions ran. The Phase 2 reproduced clean result after a failed audit launch remains the strongest gate evidence. A runner needs authorized registry egress and should independently validate that npm produced a complete advisory report before interpreting the result. Deployment health probes, reverse-proxy inherited logging, update rollback and backup recovery are still unverified.

## Phase 2 · CORTEX-SUP-001

Medium severity retained. The offline check ran the unmodified gate with an empty environment and a PATH pointing to its temporary archive, which contained no npm executable. The gate printed `audit clean at moderate and above` and exited 0. This confirms the process-launch failure path. `97f6f4e` introduced the empty-output fallback. No registry or live CI invocation was involved, and valid audit findings still have their own nonzero path. The narrow workflow search found no `continue-on-error` in the tracked CI workflow. This does not establish deployment-wide fail-closed behavior. CORTEX-SEC-002 and CORTEX-SEC-003 record separately confirmed failure-handling issues in authentication.

The web packaging build and service-worker stamp passed using copied local dependencies. Dependency resolution and advisory status of both lockfiles remain unverified. Server package lifecycle scripts were not executed.

## CORTEX-SUP-001 — Dependency gate can report clean after a failed audit command

**Medium · Confirmed · CI and supply chain**

`tools/audit-gate.mjs:29–45,60–62` catches a subprocess exception, uses stdout as the report, and substitutes an empty JSON object for empty output. With no vulnerability entries this reaches the clean message and exits successfully. CI expects the dependency gate to fail for audit errors and policy-level findings (`.github/workflows/ci.yml:126–139`). A missing npm executable or a failure producing no stdout can bypass validation. An actual CI occurrence was not established. Introducing commit remains unverified.

Distinguish advisory-bearing npm results from missing, malformed or incomplete reports and make the latter fail CI. Low complexity. Preserve normal advisory processing and any owner-approved exception handling. Verify with a mocked subprocess returning a clean report, findings, an error report, malformed JSON and empty stdout.

CI grants contents-read and uses major-version action tags at `.github/workflows/ci.yml:26–41`. Dependency installation allows server install scripts, skips client install scripts, and audits production dependencies separately from builds. Review build-time dependencies independently. Changelog advisory IDs and version claims were observed as project assertions only. No registry audit, dependency verification, secret scan, or deployment ran.

The deployment documentation describes Nginx, TLS, backups, schema migration and preservation of earlier hashed assets. Example proxy configuration was located in `landing/nginx.conf`. Rollback safety, persistent-data boundaries, backup restorability and environment handling remain unverified.
