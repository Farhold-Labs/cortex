# 06C — Revised nginx and PM2 inspection procedure (CORTEX-SEC-006, batch 1D)

**This is the current procedure.** It supersedes 06B (`06B-NGINX-PROCEDURE-REVISED.md` and `06B-nginx-exposure-check.sh`, batch 1C), which superseded 06A (batch 1B), which replaced the commands in `06-NGINX-EXPOSURE-ASSESSMENT.md`.
- 06, 06A and 06B are kept unchanged as the historical record. 06B's document still calls itself "the current procedure"; that was true when it was written, and this document replaces it.
- **Do not run 06A or 06B.**
  - 06A's PM2 section reports a corrupt archive as zero.
  - 06B reads a `.gz` file whose first bytes are damaged as plain text and can say INSPECTION COMPLETE with zero matches.
- 06B's document still applies except where this one revises it: its file statuses, verdict, guarantees, how to run it, layouts, limits and recommended configuration. The changes are below.

**Scope.**
- SEC-006 itself stays open and belongs to batch 4 (scoped media authorisation).
- This is an assessment procedure only, validated on synthetic files only. Nothing was run against any server's logs or configuration, and no deployed configuration was changed.

## Why it changed again

Codex's verification of batch 1C (`docs/audits/codex/BATCH-01C-INDEPENDENT-VERIFICATION.md`) found one remaining defect.

| Problem in 06B | Fixed by |
|---|---|
| **Every file was read with `gzip -cdf`.** With `-f`, gzip copies input it does not recognise as gzip straight to its output, and exits 0. A `.gz` archive whose two magic bytes were damaged was therefore "read in full" as text. The compressed bytes were counted as log lines, and the run said `result: zero matches (file read in full)` and `INSPECTION COMPLETE`. | **One reader per file, chosen before reading. A failed read is never retried as text.** |

How 06C chooses the reader:

| The file | Reader | If the read fails |
|---|---|---|
| Name ends in `.gz` or `.tgz` (any case) | strict `gzip -cd`, with no `-f` | `CORRUPT ARCHIVE` (including "not in gzip format" and trailing garbage), `TRUNCATED ARCHIVE` or `PROCESSING FAILED`. Never read as text. |
| Any other name whose first bytes are the gzip magic (`1f 8b`) | strict `gzip -cd` | the same |
| Name or first bytes of another compression format (xz, lzma, zstd, bzip2, lz4, lzip, lzop, compress, brotli, zip, 7z) | none | `UNSUPPORTED COMPRESSION: not decompressed, not scanned; this is not 0` |
| Anything else | `cat` (plain text) | `UNREADABLE` or `PROCESSING FAILED` |

The first four bytes are read into hex to choose the reader, and never printed.

## Changes to 06B's file statuses and totals

There is one new status:

| Status | Meaning | Counts |
|---|---|---|
| `UNSUPPORTED COMPRESSION` | a compression format the script does not decompress | none: "not scanned; this is not 0" |

**Two gzip messages are now classified as `CORRUPT ARCHIVE`:** "not in gzip format" and "decompression OK, trailing garbage ignored". 06B never produced the first (it used `-f`). It reported the second as `PROCESSING FAILED`.

Each totals line gains a count, for example:

```
PM2 logs: 4 file(s): 2 read in full (2 with matches, 0 with zero matches); 0 unreadable; 1 corrupt archive(s); 0 truncated archive(s); 0 not a regular file; 1 unsupported compression; 0 failed or incomplete
```

An unsupported file counts as "not read in full", so the verdict is INCOMPLETE.

## Guarantees

06B's guarantees all still hold:
- the script is read-only;
- it prints aggregates only;
- no credential goes on a command line;
- no error text is printed;
- no zero is shown without a complete read.

One is added: **no fallback reader.** What a file is read as is decided from its name and leading bytes before any read. A failure is reported, never retried another way.

## How to run it

As in 06B, with the new name:

```bash
sudo bash 06C-nginx-exposure-check.sh > nginx-check-$(hostname).txt
```

Then run it again as the user that runs PM2 (`cortex` on production), without sudo, and read only sections 7 and 8.
- Each run will say INCOMPLETE for the other run's half.
- The inspection is complete when the sudo run lists no nginx reasons and the `cortex` run lists no PM2 reasons.
- Read the output before sharing it: it names the server's log files and `log_format` names.

## Limits added to 06B's

- **Other compression formats are not searched.** 06B passed them through as unparsed bytes. 06C names them and makes the verdict INCOMPLETE.
  - If logrotate uses, for example, `compresscmd xz`, every rotated file will be reported as unsupported.
  - Decompressing them is a possible later change; it is not in this correction.
- **Format detection by leading bytes is a heuristic.** A plain log whose first bytes happen to match a format's magic number would be reported as `UNSUPPORTED COMPRESSION` (zstd `28 b5 2f fd`, xz `fd 37 7a 58`, lz4 `04 22 4d 18`, bzip2 `BZh` and a digit, compress `1f 9d`, pack `1f a0`), or would be sent to gzip and reported as corrupt (`1f 8b`).
  - That errs towards INCOMPLETE, never towards a false zero.
  - nginx and Cortex lines begin with an address or text, not these bytes.
- **"Read in full" for an archive still means only that gzip finished cleanly, with nothing left over.**
  - A gzip file is a series of members. One cut off exactly at a member boundary decompresses cleanly and cannot be detected (gzip has no overall length).
  - Logrotate writes one member per file.
- **The `.gz` test is on the file name, as shown.** A rotation named, say, `access.log.1.gzip` falls to the leading-bytes check. That check sends gzip content to gzip, but if the first bytes were damaged it reads the file as plain text: a damaged gzip file with neither a `.gz` name nor intact leading bytes cannot be told apart from text.

## Validation

`tests/nginx-exposure-check.test.cjs` now runs 06C, on synthetic files only, under both gawk and mawk. It keeps every 1B and 1C case and adds the following.

- **Codex's counterexample, exactly:**
  - setup: a clean nginx log and configuration, plus one PM2 archive of `DEPRECATED synthetic\n` whose first two bytes are replaced by `XX`;
  - 06C reports it as `CORRUPT ARCHIVE` with `lines: 0`, gives the verdict INCOMPLETE, and prints no gzip text;
  - **counterfactual:** 06B, run on the same files, says `read in full`, `1 with zero matches` and `INSPECTION COMPLETE`.
- **The readers:**
  - damaged magic in nginx and PM2 archives, including an upper-case `.GZ` suffix;
  - trailing garbage after an archive;
  - **continued working:**
    - an intact archive;
    - a two-member archive;
    - gzip content without a `.gz` name;
    - plain nginx and PM2 logs;
  - xz identified by name, zstd identified by content only, and bzip2 identified by name.
  - Together with the 1C cases (CRC, format and truncation damage, an unreadable file, a directory, and a failed counting step), every failure is a named status and never a zero.

Results are in `10-BATCH-1D-HANDOFF.md`.
