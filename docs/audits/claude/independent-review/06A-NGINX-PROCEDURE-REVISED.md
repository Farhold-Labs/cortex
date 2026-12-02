# 06A — Revised nginx inspection procedure (CORTEX-SEC-006, batch 1B)

**This replaces the owner commands in `06-NGINX-EXPOSURE-ASSESSMENT.md` (steps 1–7).** 06 is unchanged and kept as the historical record. Its repository evidence (sections 1–6 of "What the repository shows") still stands. Only the procedure changed.

**Scope.**
- SEC-006 itself stays open and belongs to batch 4 (scoped media authorisation).
- This is an assessment procedure only. Nothing was run against any production server, and no deployed nginx configuration was changed.
- **One unintended local run.** During development the script was run once by mistake on the dev box (192.168.33.13, Claude's own machine) against that box's nginx configuration and `/var/log/nginx`. Its output went to `/dev/null`: nothing was printed, stored or copied. No other machine was involved.

## Why it changed

Codex's verification of batch 1 found these problems with the 06 commands:

| Problem in 06 | Fixed by |
|---|---|
| Step 1 printed whole `log_format` and `access_log` lines | Prints only the format names, which risky variables each uses (yes/no), and directive counts |
| Step 6 printed whole matching script lines | Prints service and file names only |
| Step 3 scanned the whole line, so request-shaped text in a Referer or User-Agent counted as a request; its path anonymiser printed some paths (a dotted segment) unchanged | Parses only the request field (in the error log, only `request: "…"`, not `upstream: "…"`). Routes are fixed buckets with an "other" count; no path is printed. Token-like text outside the request field is counted separately. |
| Case-sensitive `token=` only; encoded and other names missed | Parameter names are matched case-insensitively (`token`, `access_token`, `x-plex-token`, `x-emby-token`, `api_key`, `apikey`, `jwt`, `auth`, and `%74oken`). Percent-encoded occurrences (`%3Ftoken%3D`, double-encoded too) are counted separately. |
| A file that couldn't be read looked the same as zero | Each file is reported as `ok`, `UNREADABLE (not scanned; not 0)` or `DECOMPRESS FAILED (partial)`. Lines that can't be parsed are counted as `unparsed`. "Nothing scanned" is said in words. |
| Step 4 called a decoded `exp` "still valid" | Reported as "a future CLAIMED expiry", with the warning that signature, issuer, purpose and revocation are not checked. Malformed and expiry-less values are counted, not skipped. |
| Assumed `/var/log/nginx` only | Also scans every absolute `access_log` / `error_log` path in `nginx -T`, location-level overrides included, and their rotations. syslog destinations are counted. |

## Guarantees, by construction

- **Read-only.** It runs `nginx -T`, reads log files with `gzip -cdf` (plain and `.gz` alike), and reads the logrotate file and the service list. It writes nothing to disk, creates no temporary files, and sends nothing anywhere.
- **Aggregates only.** It prints counts, file names, route buckets and yes/no answers. It never prints a log line, a configuration line, a query value or a token.
- **No credential on a command line or in shell history.**
  - The command you type is fixed text.
  - Log content is read from files.
  - Token values pass only over a pipe (stdin) to the expiry counter, which keeps them in memory and prints totals.
- **Failures are visible**, as described above.

## How to run it

On each server (dev, QA, port1, farhold, PMP, the standby), copy the script over and run it as a user who can read the logs:

```bash
sudo bash 06A-nginx-exposure-check.sh > nginx-check-$(hostname).txt
```

Section 7 reads PM2's logs from the home directory of whoever runs the script. To get it as the user that runs PM2 (`cortex` on production), run the script again as that user, without sudo, and look only at section 7.

The output is safe to paste into a report as it is. Even so, read it before sharing it.

**Validation.**
- `tests/nginx-exposure-check.test.cjs` runs the script against synthetic logs under both gawk and mawk (Ubuntu's default awk).
- The synthetic logs include upper-case and encoded names, a token only in the Referer, request-shaped text in the User-Agent, a dotted path, garbage and binary lines, a malformed JWT, a rotated `.gz`, a corrupt `.gz`, an unreadable file, an error log with an `upstream` field, and a log path named only inside a `location` block.
- The test asserts that no synthetic credential, log line or configuration line appears in the output, and that every count is right.
- Result: 19 of 19 passed (see 08).

## Reading the output

| Section | What it tells you |
|---|---|
| 1 | Whether any file access log uses a format containing `$request`, `$request_uri` or `$args`, or uses no format at all, which means `combined`. If so, query strings are logged. |
| 2 | For each file: lines, parsed and unparsed lines, requests carrying a credential-named parameter (JWT-shaped, other, percent-encoded), and the same names appearing outside the request field. |
| 3 | Which route buckets the credential-bearing requests went to. `/api/plex/hls/*` is the expected bulk (see 06, section 1). |
| 4 | Distinct JWT-shaped values, split by **claimed** expiry: future, past, none, and malformed. |
| 5 | Directory owner and mode, the number of `adm` members, and the logrotate keywords (frequency, `rotate`, `create`). |
| 6 | Running log shippers, and the names of files that mention `/var/log` or nginx. |
| 7 | Deprecated-route warnings and JWT-shaped strings in PM2's `cortex-api` logs (ARCH-002 evidence). |

## Limits (what a zero does not prove)

- **Parsing assumes a `combined`-like access format**: `addr ident user [time] "REQUEST" …`. A custom format shows up as a high `unparsed` count. Treat that as "not checked", not as clean.
- **Parameter names are a list.** A credential under another name, or encoded in a way not listed, is not counted.
- **JWT shape is a heuristic.** A JWT-shaped value is not necessarily a Cortex session token: the calendar and follow-box tokens are opaque and count as "other value".
- **The claimed expiry is decoded without verification.** A future claim does not prove the token works (it may have been revoked or never been valid). A past claim does not prove it never worked.
- **Only the files present are scanned.** Rotated-away logs, copies on other machines and syslog destinations are outside its reach. Section 1 counts the syslog destinations.
- **The error log cannot be fixed by a log format.** The only full fix is not putting session tokens in URLs, which is batch 4.

## Recommended configuration (revised; not applied; owner decision)

Codex noted that 06's suggested format still logged the Referer and User-Agent, which clients choose and which can carry anything. The revised suggestion logs only fields nginx derives itself:

```nginx
# http {} block
log_format cortex_minimal '$remote_addr [$time_local] "$request_method $uri $server_protocol" '
                          '$status $body_bytes_sent $request_time';
# each server {} block, AND every location {} block that has its own access_log
access_log /var/log/nginx/access.log cortex_minimal;
```

**Notes on this format:**
- `$uri` is the normalised path without the query.
- Cortex's paths carry identifiers (wave, item and HLS session IDs), not credentials.
- A `location` that declares its own `access_log` does not inherit the server's format. Check them all; section 1 counts them.
- This does not touch the error log (see Limits above).
- **Existing logs keep whatever they hold.** Rotating or purging them is a separate owner decision. 06's "Interpreting the results" table still applies, with "not yet expired" read as "future claimed expiry".
