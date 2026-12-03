# Batch 1D independent verification

**CORTEX-SEC-006 inspection utility — VERIFIED — ACCEPTABLE.** The damaged-gzip-header defect confirmed in [Batch 1C](BATCH-01C-INDEPENDENT-VERIFICATION.md) is corrected at `6ebf8f8c7450b18c770d4fcece8fac501de776f8` on `fix/audit-batch-1`. No blocker remains from this counterexample.

The diff from `69cf1aa` adds the 06C inspection utility and procedure, updates its tests, and records the change in the ledger, handoff and changelog. The shared reader in `06C-nginx-exposure-check.sh:123–175` selects strict `gzip -cd` for gzip names or recognized gzip headers. It records the decompressor result without switching to the plain-text reader. The plain branch uses `cat`. Failed reads are excluded from the count of fully read files.

## Independent execution

Ran from a temporary Git archive on Linux with Node 24.12.0 and GNU gzip 1.12. The outer verification command was bounded by `timeout 55s`. The targeted command `timeout 25s node --test tests/nginx-exposure-check.test.cjs` exited 0 with **43 passed, 0 failed, 0 skipped**, covering both gawk and mawk. On intact gzip and ordinary plain-text fixtures, the suite asserted full reads and expected counts. Synthetic credentials, raw log text and gzip diagnostics were absent from output.

Separately recreated the exact prior PM2 fixture. Compressed `DEPRECATED synthetic\n`, then replaced the first two bytes with `printf 'XX' | dd of="$archive" bs=1 count=2 conv=notrunc status=none`. Ran both versions with `timeout 8s bash "$script"`, a scrubbed environment and synthetic-only `HOME`, `LOG_DIR`, `PM2_LOG_DIR`, `NGINX_T_FILE` and `SKIP_HOST_CHECKS=1`.

| Script | Result |
| --- | --- |
| 06B | Exit 0, damaged archive reported as read in full with zero matches, `INSPECTION COMPLETE`. |
| 06C | Exit 0, `CORRUPT ARCHIVE`, zero lines read, lower-bound counts, `INSPECTION INCOMPLETE`. No plain-text fallback or stderr output. |

For owner use, the verdict in the output distinguishes incomplete from complete. Process exit 0 alone does not. The deferred SEC-006 media-token architecture is outside this verification.

The existing Swift edit matched its recorded hash `8e1a36737abb9c207e8e75be6367e6dee05cacf4`. Only this report was added. No application tests, builds or other audit work ran. No real logs were accessed, and no commit, push, deployment or Batch 2 work occurred.
