# Integration corrections verification

**Acceptable for updating PR #1249.** Reviewed correction commits `41f3f925afc73e4e1b6583fab0eb4355487c5ba7` and `760c328d67d4fa0de9652ccf07502b8ad59e4eaa` on `fix/audit-batch-2`, plus their documentation-only handoff at local HEAD `1ba5db3c3194ff256308ba9c090ad289453f689e`. The correction range starts at `a918804`. The recommendation is based on local evidence. GitHub CI for the updated tip was not verified.

## Historical preflight regression

The new fixture is byte-identical to `tools/check-session-config.mjs` at `ebe5eacd36a32620f695d60f65476d6366fefbe9`. Both paths resolve to Git blob `b49e5bfbd316b382519bccadaf2d2dda7757edcd`, and an independent `git show … | cmp - …` returned 0. The test validates the fixture bytes with Node crypto and places it beside the current server dependencies and unchanged storage policy in a temporary layout. It tests three independent outcomes on the same input: the fixture accepts, the server loader rejects, and the corrected preflight rejects. Runtime history lookup was removed, and all six 2D cases passed from a Git archive with no .git directory. The correction preserves the original failing distinction and adds a check for the current tool.

## DOMPurify and rendering

The maintainer advisory identifies versions below 3.4.18 as affected and 3.4.18 as patched. The client manifest requires `^3.4.18`, the lock resolves exactly 3.4.18, and the installed copy used for tests and build reported 3.4.18. The manifest/root lock range and the single package's version, resolved tarball and integrity are the only dependency fields changed. No transitive package or server lockfile was updated. [DOMPurify maintainer advisory](https://github.com/cure53/DOMPurify/security/advisories/GHSA-qm7q-q8h9-jg8q)

The advisory concerns SAFE_FOR_TEMPLATES, which the reviewed Cortex message sanitizer does not enable. Its options and its calls from the composer preview and message renderer are unchanged. The jsdom sanitizer test passed on 3.4.18 and verified safe handling of unwanted markup while retaining formatting, mention metadata, video and download links. Image embedding and plain-text regressions also passed. This establishes compatibility for the sampled behavior. No browser or native-client run or advisory payload reproduction was performed.

## Independent execution

The test snapshot was a read-only Git archive with existing dependency mounts in a non-root Docker container, network none, Node 24.23.0, loopback only. The build used copied existing client dependencies in the temporary archive. No dependency installation occurred.

| Check | Exact validation command or scope | Result |
| --- | --- | --- |
| History-free preflight and message sanitizer | `node --test --test-name-pattern="2D\|message and preview HTML" tests/auth-session-integrity.test.cjs tests/review.test.cjs` inside the bounded Docker run. The argument contains a literal alternation pipe. | Exit 0, 7 passed, 0 failed or skipped. |
| Related rendering | `node --test tests/e2ee-image-embed.test.cjs tests/plain-text.test.cjs` in the same Docker run. | Exit 0, 10 passed, 0 failed or skipped. |
| Client build | From temporary client/, `env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$snapshot" npm_config_offline=true timeout 120s npm --ignore-scripts run build`. | Exit 0. Usual chunk-size warning. Service-worker stamp `cortex-v2.179.1` confirmed with grep, exit 0. |
| Registry policy | In server/ and client/ separately, `env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$snapshot" npm_config_registry=https://registry.npmjs.org/ npm_config_fetch_retries=0 timeout 45s node ../tools/audit-gate.mjs`. | Both exit 0, clean at moderate and above. Server 461 dependencies, client 627. Registry results are point-in-time and scoped to the gate's production-dependency policy. |
| Correction range whitespace | `git diff --check a918804..HEAD` | Exit 0. |

Docker tests were bounded by 75 seconds and an outer 175-second command. The build and registry commands had outer bounds of 150 and 110 seconds respectively. The full suite and full Batch 1 and 2 reviews were not repeated.

## Preservation

No accepted remediation logic, application source, instructions, or prior audit records changed in the correction range. The new regression retains the historical behavior check and strengthens the assertions. The existing Package.swift edit matched blob hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4`. CLAUDE.md matched its prior recorded hash. Only this verification report was added by the review. Claude memory was not accessed or modified. No PR update, commit, push, merge, deployment or Batch 3 work was performed.
