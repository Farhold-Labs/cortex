# Batch 2D independent verification

**Final Batch 2 disposition — ACCEPTABLE WITH DOCUMENTED QUALIFICATIONS.** Both outstanding corrections are verified at `ec64401b9908439ae4c7bb860b26a84ce3df7b62` on `fix/audit-batch-2`. The parent is the previously reviewed `ebe5eacd36a32620f695d60f65476d6366fefbe9`. No remaining material blocker was found in the two scoped corrections. Prior findings retain their existing dispositions and qualifications.

## Concurrent legacy renewal

**VERIFIED — ACCEPTABLE.** In `server/server.js:6762–6780`, issuance reads the stored lineage inside the SQLite transaction after the remote standing wait. It uses the signed family claim when present and otherwise uses the current session row. If the row needs a lineage, `server/database-sqlite.js:12588–12595` conditionally assigns it and returns the persisted value. Issuance uses that returned value and fails if adoption cannot be confirmed. The existing immediate transaction couples the final authorization check, lineage resolution and session insert. A queued second renewal therefore uses the first committed lineage.

The independent deterministic regression passed. Two synthetic renewals shared one stored lineage. Logout invalidated the original and both replacements for REST, WebSocket admission and renewal. A repeat logout with a replacement confirmed the lineage had ended. The unrelated login for the same account retained REST and WebSocket access. The original/replacement overlap regression also passed.

Reviewed the preserved Batch 2C TAP, which records the same deterministic regression failing on the previous implementation when the second replacement remained usable after logout. That is the author's runtime counterfactual. This review executed the corrected behavior and confirmed the baseline source difference. It did not execute the vulnerable renewal variant. The distinct password-based reauthentication boundary is now documented as creating a new login. The supported single-process runtime was exercised.

## Deployment preflight

**VERIFIED — ACCEPTABLE WITH QUALIFICATIONS.** `tools/check-session-config.mjs` selects the server working directory, applies dotenv's environment and CLI option parsing, then evaluates the shared storage policy. Its own dotenv diagnostic logging is suppressed. Eight synthetic option cases matched the reference loader, including absolute and relative paths, command-line path selection, inherited value precedence, override and missing-file behavior. The integration test confirmed that the actual server refuses the custom-path configuration before creating data.

An independent baseline comparison used a synthetic default file permitting startup and an alternate file selected by `DOTENV_CONFIG_PATH` that failed production policy. The old preflight exited 0. The corrected preflight and a reference process using the server's actual dotenv loader and shared policy both exited 1. Neither run printed the synthetic secret marker. The corrected preflight also omitted the fixture path.

The preflight must be supplied with the same effective environment, working directory and dotenv arguments as the service. It does not inspect a running process manager or open the database. Startup remains authoritative for session-table health.

## Execution and integrity

- Temporary committed archive, existing server dependencies mounted read-only, non-root Docker user, existing Node image with no pull and `--network none`. Node v24.23.0, loopback only. Container command `node --test --test-name-pattern="^2D" --test-skip-pattern="counterfactual" tests/auth-session-integrity.test.cjs`, bounded by an 85-second Docker timeout and a 110-second outer timeout. Exit 0, **4 passed, 0 failed, 0 skipped** among selected cases.
- Independent synthetic preflight comparison ran in the same isolated image under `timeout 32s docker run -i … sh -s`. Wrapper exit 0. Observed prior/current/server-loader exits were 0/1/1. An earlier invocation without Docker stdin attached did not execute the fixture and was excluded.
- The diff covers server lineage logic, preflight, focused tests, documentation and committed author evidence. No dependency or version change. `git diff --check ebe5eac..HEAD` produced no errors. The existing Swift edit retained blob hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4`; prior evidence and instructions were left untouched. Only this report was added. No real system or account access, release action or Batch 3 work occurred.
