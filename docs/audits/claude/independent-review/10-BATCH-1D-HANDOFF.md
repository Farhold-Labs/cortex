# 10 — Batch 1D handoff (for Codex's independent verification)

**Batch 1D corrects the one defect Codex found still open in its verification of 1C.** The review is `docs/audits/codex/BATCH-01C-INDEPENDENT-VERIFICATION.md`, of `69cf1aa`.

| Finding | What 1D corrects |
|---|---|
| **CORTEX-SEC-006** (owner inspection utility only) | A `.gz` archive with damaged magic bytes is no longer read as plain text and reported as a complete zero |

**Out of scope:**
- Codex accepted SEC-001 in 1C, and SUP-001, QUAL-002 and QA-001 in 1B, with qualifications. None of them is touched.
- No application source, authentication, logging implementation, dependency, version or memory file changed.
- The SEC-006 media-token fix remains batch 4.

**Status: implemented and verified locally by Claude.** Nothing here is independently verified, and Batch 1 is not declared accepted. The version stays 2.179.1, unreleased.

## 1. The correction

**Codex's finding.** `06B-nginx-exposure-check.sh:127` read every file with `gzip -cdf`. With `-f` and output to stdout, gzip copies input it does not recognise straight through and exits 0. So a `.gz` whose first two bytes were replaced by `XX` went like this:
- it was "read in full" as text;
- its compressed bytes were counted as one log line;
- the file showed `result: zero matches (file read in full)`;
- the verdict was `INSPECTION COMPLETE`.

**The correction is a new version, `06C-nginx-exposure-check.sh`, with `06C-NGINX-PROCEDURE-REVISED.md`.** 06, 06A and 06B are unchanged.

Each file gets one reader, chosen from its name and its first four bytes before any read. A failed read is reported and never retried another way.

| The file | Reader | If the read fails |
|---|---|---|
| Name ends in `.gz` or `.tgz` (any case) | strict `gzip -cd` (no `-f`) | `CORRUPT ARCHIVE`, `TRUNCATED ARCHIVE` or `PROCESSING FAILED` |
| First bytes `1f 8b` (gzip), any other name | strict `gzip -cd` | the same |
| Name or first bytes of xz, lzma, zstd, bzip2, lz4, lzip, lzop, compress, brotli, zip, 7z | none | `UNSUPPORTED COMPRESSION: not decompressed, not scanned; this is not 0` |
| Anything else | `cat` | `UNREADABLE` or `PROCESSING FAILED` |

**Smaller changes, in the same function or its totals:**
- gzip's "not in gzip format" and "trailing garbage ignored" are classified as `CORRUPT ARCHIVE`. The text is matched and never printed, as before. 06B reported trailing garbage as `PROCESSING FAILED`.
- The totals line counts unsupported files. They count as "not read in full", so the verdict is INCOMPLETE.
- The banner, the marker prefix and the expiry counter's variable name say 06C.

**Why the other compression formats are included.** They are the same defect class.
- 06B passed `.xz`, `.zst` and `.bz2` files through undecompressed. Their contents went unsearched, yet each such file could be "read in full" with zero matches.
- The requirement is that a file not truly inspected is never reported as a successful zero scan. Marking these unsupported and incomplete is the smallest change that meets it.
- Decompressing them would be a feature, and was not added.

**Confidentiality is unchanged.**
- The script still prints aggregates only, reads only, puts no credential on a command line and writes nothing to disk.
- The four leading bytes are converted to hex inside the script and only compared.
- gzip's and cat's error text is classified and discarded.

## 2. Files

| File | Change |
|---|---|
| `docs/audits/claude/independent-review/06C-nginx-exposure-check.sh` | new (mode 755): 06B plus the reader selection above |
| `docs/audits/claude/independent-review/06C-NGINX-PROCEDURE-REVISED.md` | new: identifies itself as current, says not to run 06A or 06B, describes what changed and what was added to the limits |
| `tests/nginx-exposure-check.test.cjs` | runs 06C; 06B kept as a counterfactual; 16 new tests |
| `docs/audits/claude/independent-review/10-BATCH-1D-HANDOFF.md` | this file |
| `docs/audits/claude/independent-review/05-REMEDIATION-LEDGER.md` | SEC-006 row, legend and batch table |
| `CHANGELOG.md` | a "Batch 1D" subsection under the unreleased 2.179.1 |

## 3. Verification

**Environment:**
- this development machine;
- Node v24.12.0, gzip 1.12, GNU Awk 5.2.1 and mawk 1.3.4 20240123;
- synthetic fixtures only, in fresh temporary directories, with every path the script reads (configuration, nginx logs, PM2 logs, HOME) overridden;
- no real nginx or PM2 log or configuration was read.

As instructed, only the diagnostic utility's regression tests were run.

| # | Command | Exit | Result |
|---|---|---|---|
| 1 | Codex's reproduction by hand: a clean nginx log and configuration, `printf 'DEPRECATED synthetic\n' \| gzip > pm2/cortex-api-out.log.1.gz`, then `printf 'XX' \| dd of=… bs=1 count=2 conv=notrunc`. Run with `env -i PATH HOME NGINX_T_FILE LOG_DIR PM2_LOG_DIR SKIP_HOST_CHECKS=1 bash 06B-…sh`. | 0 | **06B:** `status: read in full`, `1 with zero matches`, `INSPECTION COMPLETE` (reproduced) |
| 2 | The same files, `bash 06C-…sh` | 0 | **06C:** `status: CORRUPT ARCHIVE`, `lines: 0`, `1 corrupt archive(s)`, `INSPECTION INCOMPLETE` with `PM2 logs: 1 of 1 file(s) not read in full`; no gzip text |
| 3 | `node --test tests/nginx-exposure-check.test.cjs` | **0** | **43 tests, 43 pass**, 0 fail, 0 skipped. The suite's own count was 27 in 1C, so 16 are new. |
| 4 | Test 3's file with `SCRIPT` pointed at `06B-nginx-exposure-check.sh` (a temporary copy in the scratch directory) | **1** | **43 tests, 28 pass, 15 fail** |

**Run 4's failures:**
- **Behavioural:**
  - damaged magic read as text;
  - trailing garbage read as complete;
  - xz, zstd and bzip2 files "read in full";
  - the verdict COMPLETE where it should be incomplete;
  - Codex's exact case.
- **Interface:** the 1C PM2 totals assertion now expects the `unsupported compression` field.
- **Passed under 06B too, as expected:** the "legitimate archives and plain logs" test. `-f` handled those, so it is a non-regression check, not a proof.

**The new tests:**
- **Codex's counterexample, exactly** (a damaged-header archive in a run that is otherwise clean): CORRUPT ARCHIVE, `lines: 0`, INCOMPLETE, no gzip text on stdout, empty stderr.
- **Counterfactual:** 06B on the same files says `read in full`, `1 with zero matches` and `INSPECTION COMPLETE`. If 06B ever stopped reproducing that, this test would fail and say so.
- **Readers, under gawk and mawk (six subtests each):**
  - **Still read in full, with exact counts:**
    - a plain nginx log;
    - an intact `.gz`;
    - a two-member `.gz`;
    - gzip content named without `.gz`;
    - a plain PM2 log;
    - an intact PM2 `.gz`.
  - **Corrupt, `lines: 0`, never zero:**
    - damaged magic in `access.log.2.gz`;
    - damaged magic in `access.log.3.GZ` (upper-case suffix);
    - damaged magic in `cortex-api-out.log.2.gz`.
  - **Corrupt with "at least 1" as a lower bound:** trailing garbage after a valid archive.
  - **Unsupported, with no counts:** `.xz` identified by name, zstd identified by its bytes with no suffix, and `.bz2` identified by name.
  - **Totals and verdict:**
    - nginx: 9 files, 4 read in full, 3 corrupt, 2 unsupported;
    - PM2: 4 files, 2 read in full, 1 corrupt, 1 unsupported;
    - INCOMPLETE, with both reasons.
  - **Confidentiality:** no synthetic token, marker (`SYNTH-TRAILING`, `SYNTH-XZ`, `SYNTH-BZ`), address or gzip message in the output.

**All 1B and 1C cases still pass against 06C:**
- CRC, format and truncation damage;
- an unreadable file;
- a directory;
- the 06A counterfactual;
- a clean COMPLETE run;
- `AWK=false`;
- nothing to scan.

**Integrity, checked before committing:**
- `git diff HEAD` is empty for:
  - 06, 06A and 06B (script and document);
  - `server/` and `client/src/`;
  - `CLAUDE.md`.
- `client/ios/App/CapApp-SPM/Package.swift`: still modified, unstaged, blob `8e1a3673…`.
- The three Codex reports are untracked and unmodified. `BATCH-01C-INDEPENDENT-VERIFICATION.md` has sha256 `28749700ee9c8bc7…`.
- Memory files were last modified on 2026-12-02 at 09:30, before this work.
- The version is still 2.179.1.

## 4. Limitations

- **Other compression formats are named, not searched.** A server whose logrotate uses xz or zstd will always get INCOMPLETE from 06C. That is correct, but it is not useful for an audit.
- **Detection by leading bytes is a heuristic.** A plain log beginning with a format's magic bytes would be called unsupported or corrupt. That errs towards INCOMPLETE.
- **A damaged gzip file is treated as text if both of these hold:**
  - its name has no `.gz` or `.tgz` suffix;
  - its magic bytes are damaged.

  Nothing distinguishes such a file from text. Logrotate's default suffix is `.gz`.
- **"Read in full" means gzip finished cleanly with nothing left over.** An archive cut exactly at a member boundary cannot be detected. Logrotate writes one member per file.
- **06C has not been run on any server.** The owner's runs (sudo for nginx, then `cortex` for PM2, on each server) are still pending, as they were for 06B.
- **Tests ran on this machine only.** Unlike 1C, there was no isolated container run, since only the utility's own tests were in scope. The script reads only paths given to it by environment variables, under temporary directories.
- **Out of scope:** SEC-006 itself (media tokens in URLs, batch 4), broader logging coverage, and physical-device checks.
