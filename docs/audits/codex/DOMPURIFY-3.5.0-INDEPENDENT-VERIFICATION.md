# DOMPurify 3.5.0 independent verification

**Acceptable for integration.** Reviewed `fix/dompurify-3.5.0` at `5e717495dd04e969c04e3384db8cafec229dd3d2`, with implementation commit `d50dac84d8ddb37ba9d29937f60620ce7a6583cb` and base `2a509e3`. Application version remains 2.179.1. [Handoff 21 at the reviewed revision](https://github.com/Farhold-Labs/cortex/blob/5e717495dd04e969c04e3384db8cafec229dd3d2/docs/audits/claude/independent-review/21-DOMPURIFY-3.5.0-HANDOFF.md)

The published high-severity advisory GHSA-hrxw-jjj6-2g2j (CVE-2026-144292) covers DOMPurify versions below 3.5.0 and identifies 3.5.0 as patched. The client range moved from `^3.4.18` to `^3.5.0`, the lockfile resolves exactly 3.5.0, and the locked SHA-512 matched `npm view dompurify@3.5.0 dist.integrity`. The diff contains no unrelated dependency change, security exemption, or audit-gate modification. [Published advisory](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j)

The only application DOMPurify call is in `client/src/utils/html.js:6`. Its HTML profile forbids forms, takes a string and leaves `SAFE_FOR_TEMPLATES` unset. The composer preview and message renderer both use this helper. No affected option or template compilation of the sanitized message HTML was found in these paths. The server uses a separate sanitizer. The application diff is limited to the client dependency manifest and lockfile. Previously accepted server and client controls have no source changes in this branch.

## Independent execution

Used a disposable `git archive` snapshot, Node 24.12.0 and npm 11.6.2. Client dependencies came from its pinned lockfile with lifecycle scripts disabled. The focused media tests reused the installed server dependencies to supply native SQLite.

| Check | Result |
| --- | --- |
| Client `npm ci --ignore-scripts --no-audit --no-fund` and `npm run build` | Exit 0. Confirmed the generated entry bundle includes 3.5.0 and the service worker cache is stamped 2.179.1. |
| `node --test tests/audit-gate.test.cjs tests/media-access.test.cjs tests/client-logout-result.test.cjs tests/e2ee-image-embed.test.cjs` | Exit 0. 92 passed, zero failed or skipped. An initial run lacked the server SQLite dependency and failed. |
| Independent jsdom comparison using the actual patched helper and Markdown renderer against 3.4.18 | Exit 0. Ten representative inputs tested raw and after Markdown rendering yielded 20 identical outputs. Explicit assertions also checked inline video playback markup and continued removal of forms and script elements. |
| `node ../tools/audit-gate.mjs` from each package directory | Both exited 0 against the npm registry. Server 461 dependencies, client 627, clean at moderate and above under the existing production-dependency policy. |

Browser and native UI execution and the full application suite were outside this focused run. The registry gates omit development dependencies. No shared checkout switch or application edit was made and no push, merge, deployment or release occurred.
