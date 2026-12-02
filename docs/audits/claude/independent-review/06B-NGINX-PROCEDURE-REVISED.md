# 06B — Revised nginx and PM2 inspection procedure (CORTEX-SEC-006, batch 1C)

**This is the current procedure.** It supersedes 06A (`06A-NGINX-PROCEDURE-REVISED.md` and `06A-nginx-exposure-check.sh`, batch 1B), which in turn replaced the commands in `06-NGINX-EXPOSURE-ASSESSMENT.md`.
- 06 and 06A are kept unchanged as the historical record.
- **Do not run 06A.** Its PM2 section reports a corrupt archive as zero.
- 06's repository evidence and 06A's sections "Why it changed" and "Limits" still apply, except where this document revises them.

**Scope.**
- SEC-006 itself stays open and belongs to batch 4 (scoped media authorisation).
- This is an assessment procedure only. It was validated on synthetic files only. Nothing was run against any production or development server's logs or configuration, and no deployed configuration was changed.

## Why it changed again

Codex's verification of batch 1B found the following.

| Problem in 06A | Fixed by |
|---|---|
| **The PM2 section read archives with `gzip … 2>/dev/null \| grep -c`.** A corrupt `.gz` printed "DEPRECATED warnings 0, JWT-shaped strings 0", and the run ended "Done. Share this output as is". | Every file, nginx and PM2 alike, goes through one read routine that keeps gzip's exit status and classifies its error text. The text is matched, never printed. A file not read in full never shows a bare zero. |
| **No overall statement of completeness.** A partial read showed only in one file's line. | Section 8 gives a verdict. It is **COMPLETE** only if the configuration was read, at least one file was scanned in each pass, every file was read in full and every counting step finished. Otherwise it is **INCOMPLETE**, with each reason listed. |
| **awk ran the expiry counter as `bash '<script path>' --count-claimed-expiry`.** That put a path into shell syntax under sudo. | The counter is fixed text. Its program travels in an environment variable, so nothing variable is parsed as shell. |
| **Configuration-derived names were printed as found.** | `log_format` names, log paths and logrotate values are printed only if they consist of ordinary characters; otherwise a placeholder is printed. |
| **"Share this output as is."** | The output names this server's log files and `log_format` names. It now says to read it before sharing. |
| **The suggested `$uri` format was called query-free without qualification.** | Section 1 now flags `$uri` as carrying path segments, which a caller chooses (see "Recommended configuration"). |

## File statuses

Each file in sections 2 (nginx) and 7 (PM2) gets exactly one status.

| Status | Meaning | Counts |
|---|---|---|
| `read in full` | gzip finished with status 0 and no error text | exact; the file's result says either "zero matches (file read in full)" or the number of matching lines |
| `TRUNCATED ARCHIVE` | gzip reported an unexpected end of file | a lower bound ("at least N … NOT a complete count") |
| `CORRUPT ARCHIVE` | gzip reported a CRC or format error, or invalid compressed data | a lower bound |
| `UNREADABLE` | no read permission, or permission was refused during the read | none: "not scanned; this is not 0" |
| `NOT A REGULAR FILE` | a directory or other non-file in the log directory | none |
| `PROCESSING FAILED` | any other non-zero exit or error text, or a dangling symlink | a lower bound |

Each pass ends with a totals line, for example:

```
PM2 logs: 6 file(s): 3 read in full (2 with matches, 1 with zero matches); 0 unreadable; 2 corrupt archive(s); 1 truncated archive(s); 0 not a regular file; 0 failed or incomplete
```

**Section 8 lists every reason the inspection is incomplete:**
- configuration not read;
- nothing scanned;
- *N* of *M* files not read in full;
- a counting step that did not finish, or a pipeline step that failed;
- claimed expiry not counted.

## Guarantees, by construction

The 06A guarantees still hold: the script is read-only, prints aggregates only, puts no credential on a command line, and writes no temporary files. Two additions:

- **No error text is printed.** gzip's messages are classified into the statuses above and discarded. (They hold only file names, but the rule is simpler without exceptions.)
- **No zero without a complete read.** A count is presented as exact only for a file read in full. The verdict is COMPLETE only when every file was.

## How to run it

On each server (dev, QA, port1, farhold, PMP, the standby), copy the script over and run it as a user who can read the logs:

```bash
sudo bash 06B-nginx-exposure-check.sh > nginx-check-$(hostname).txt
```

**Section 7 reads PM2's logs from the home directory of whoever runs the script.** To get it as the user that runs PM2 (`cortex` on production), run the script again as that user, without sudo, and look only at sections 7 and 8.

**Expect each of the two runs to say INCOMPLETE for the other's half:**
- the sudo run usually finds no PM2 logs in root's home;
- the `cortex` run usually cannot read nginx's logs.

The inspection is complete when the sudo run's nginx reasons and the `cortex` run's PM2 reasons are both absent.

**Before sharing:** the output holds no log line, credential or error text. It does, however, name the server's log files and `log_format` names, so read it before sharing it.

## Intended log layouts (what is parsed)

- **nginx access logs: `combined` or similar**, meaning `addr ident user [time] "REQUEST" …`.
  - Only the quoted request field is inspected for credential-named parameters.
  - Text elsewhere on the line (Referer, User-Agent) is counted separately.
  - Other layouts show up as a high `unparsed` count; treat that as "not checked".
- **nginx error logs: the standard error-log line.** Only the `request: "…"` field is inspected, not `upstream: "…"`.
- **PM2 `cortex-api-*.log*`: plain lines, as Cortex writes them.** The script counts lines containing `DEPRECATED`, and lines containing a JWT-shaped string (`eyJ….….`). Nothing in them is parsed further.
- **Files:**
  - nginx: everything in `/var/log/nginx`, plus every absolute `access_log`/`error_log` path in `nginx -T` and its rotations;
  - PM2: `~/.pm2/logs/cortex-api-*.log*`.
  - Plain and gzip files are both read, through `gzip -cdf`. Other compression (`.xz`, `.zst`, `.bz2`) is passed through undecompressed, so its contents are not searched. Such files show as unparsed lines.

## Limits (what a zero does not prove)

06A's limits all still apply:
- parsing assumes a combined-like format;
- parameter names come from a list;
- the JWT shape is a heuristic;
- the claimed expiry is not verified;
- only the files present are scanned;
- the error log cannot be fixed by a format.

In addition:
- **The configuration parser is simple.** It strips `#` comments and splits on `;`, so a `;` or `#` inside a quoted `log_format` string can misattribute a field. It reads the whole of `nginx -T` into memory (configurations are small).
- **"Read in full" means gzip finished cleanly.** It does not mean the file holds what was ever logged: it may have been rotated, truncated or edited before the run.
- **Lines are counted, not occurrences.** A PM2 line holding two tokens counts once. Empty lines are not counted.
- **A COMPLETE verdict covers the files listed and nothing else.** Copies elsewhere, syslog destinations and shipped logs are outside it.

## Recommended configuration (unchanged from 06A; not applied; owner decision)

06A's `cortex_minimal` format still stands as the suggestion:

```nginx
log_format cortex_minimal '$remote_addr [$time_local] "$request_method $uri $server_protocol" '
                          '$status $body_bytes_sent $request_time';
```

**Codex's qualification:** `$uri` has no query string, but its path segments are chosen by the caller and can hold anything.
- Cortex's own routes put identifiers in paths, not credentials.
- A caller can still put arbitrary text in a path, so a log in this format is lower-risk, not risk-free.

The error log is unaffected by any format. The full fix is still not putting session tokens in URLs, which is batch 4.

## Validation

**`tests/nginx-exposure-check.test.cjs`** runs 06B on synthetic files only, under both gawk and mawk. Every file is created in a temporary directory, and every path (configuration, nginx logs, PM2 logs, HOME) is overridden. The batch 1B cases are kept, and these were added:
- PM2 archives:
  - a CRC-corrupt archive;
  - a format-corrupt archive;
  - a truncated archive;
  - an intact archive;
  - a plain log;
  - a log with zero matches.
- nginx:
  - a CRC-corrupt archive;
  - an archive cut off in its header;
  - a directory in the log directory.
- Whole runs:
  - **Codex's counterexample:** a single corrupt PM2 archive is reported as `CORRUPT ARCHIVE` and the verdict is INCOMPLETE;
  - **the counterfactual:** 06A, run on the same file, prints `DEPRECATED warnings 0, JWT-shaped strings 0` and `Done. Share this output as is`;
  - a clean run says COMPLETE, with exact zeros;
  - a failed counting step (`AWK=false`) is reported as INCOMPLETE, never as zero;
  - with nothing to scan, the verdict lists each reason.

Results are in `09-BATCH-1C-HANDOFF.md`.
