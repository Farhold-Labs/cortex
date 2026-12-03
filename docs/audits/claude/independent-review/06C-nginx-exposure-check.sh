#!/usr/bin/env bash
# 06C — read-only nginx and PM2 exposure check for CORTEX-SEC-006 (batch 1D).
#
# Supersedes 06B-nginx-exposure-check.sh (batch 1C) and 06A (batch 1B), which
# are kept unchanged as the historical record (as is 06's command list). See
# 06C-NGINX-PROCEDURE-REVISED.md for how to run it and how to read the output.
#
# What changed from 06B (Codex's verification of batch 1C):
#   - 06B read every file with `gzip -cdf`. With -f, gzip copies input it
#     does not recognise as gzip straight through, so a .gz archive whose
#     first bytes were damaged was read as plain text: compressed bytes were
#     "scanned", the file was "read in full" with zero matches, and the
#     verdict was COMPLETE.
#   - Now each file has one reader, chosen before reading and never changed
#     after a failure:
#       * a name ending in .gz, or content starting with the gzip magic bytes:
#         strict `gzip -cd` (no -f). Anything gzip cannot decompress cleanly
#         is CORRUPT, TRUNCATED or FAILED, never re-read as text;
#       * a name or leading bytes of another compression format (xz, zstd,
#         bzip2, lz4, …): not read at all, status UNSUPPORTED COMPRESSION;
#       * anything else: read as plain text with `cat`.
#
# What changed from 06A (Codex's verification of batch 1B), kept in 06C:
#   - Every file, nginx and PM2 alike, is read once through one routine that
#     records whether the read finished. gzip's exit status and its error
#     text (classified here, never printed) give each file a status:
#     read in full, unreadable, corrupt archive, truncated archive, not a
#     regular file, or processing failed. 06A's PM2 section discarded gzip's
#     errors and printed grep's counts, so a corrupt archive read as
#     "0 warnings, 0 tokens".
#   - Files read in full say "zero matches" or how many; a file not read in
#     full never shows a bare 0: its counts are marked as a lower bound.
#   - The last section is a verdict: COMPLETE only if the configuration was
#     read, at least one file was scanned, every file was read in full and
#     every counting step finished. Otherwise INCOMPLETE, with the reasons.
#   - The expiry counter is a fixed command; no path is put into shell
#     syntax (06A built `bash '<path>' …` for awk to run under sudo).
#   - Names taken from the configuration (log_format names, log paths) are
#     printed only if they consist of ordinary characters; otherwise a
#     placeholder is printed.
#
# What it guarantees, by construction:
#   - It only reads: `nginx -T`, log files, logrotate and service lists. It
#     writes nothing to disk and sends nothing anywhere.
#   - It prints AGGREGATES ONLY: counts, file names, route buckets and yes/no
#     answers. No log line, no configuration line, no query value, no token,
#     and no error text from gzip.
#   - No credential ever appears in a command line: logs are read by gzip and
#     awk from files; token values travel only over a pipe (stdin) to the
#     expiry counter, which prints totals.
#   - The command you type contains nothing secret, so shell history holds
#     nothing secret.
#
# Usage (on the server, as a user who can read the logs):
#   sudo bash 06C-nginx-exposure-check.sh
# Testing overrides (used by tests/nginx-exposure-check.test.cjs):
#   NGINX_T_FILE  read this file instead of running `nginx -T`
#   LOG_DIR       instead of /var/log/nginx
#   PM2_LOG_DIR   instead of ~/.pm2/logs
#   AWK           awk implementation (default: awk)
#   SKIP_HOST_CHECKS=1  skip logrotate, groups and log-shipping checks
set -u -o pipefail
export LC_ALL=C

AWK=${AWK:-awk}
LOG_DIR=${LOG_DIR:-/var/log/nginx}
PM2_DIR=${PM2_LOG_DIR:-$HOME/.pm2/logs}
INCOMPLETE=()

# ---------------------------------------------------------------------------
# The expiry counter. It reads JWT-shaped strings on stdin and prints totals.
# It decodes the CLAIMED expiry and checks nothing else (not the signature,
# the issuer, the purpose, or whether the session was revoked). awk runs it
# as COUNTER, a fixed string: the script text travels in an environment
# variable, so nothing variable is ever parsed as shell syntax.
COUNT_06C_JS='
  const seen = new Set(); let future = 0, past = 0, noExp = 0, bad = 0;
  const now = Date.now() / 1000;
  require("readline").createInterface({ input: process.stdin }).on("line", (t) => {
    if (seen.has(t)) return; seen.add(t);
    try {
      const p = JSON.parse(Buffer.from(String(t).split(".")[1] || "", "base64url").toString("utf8"));
      if (typeof p?.exp !== "number") noExp++; else if (p.exp > now) future++; else past++;
    } catch { bad++; }
  }).on("close", () => {
    console.log(`  distinct JWT-shaped strings:              ${seen.size}`);
    console.log(`    with a future CLAIMED expiry:           ${future}`);
    console.log(`    with a past claimed expiry:             ${past}`);
    console.log(`    with no expiry claim:                   ${noExp}`);
    console.log(`    not decodable (malformed):              ${bad}`);
  });'
export COUNT_06C_JS
COUNTER='if command -v node >/dev/null 2>&1; then exec node -e "$COUNT_06C_JS" 2>/dev/null; fi; cat >/dev/null; echo "  (expiry not counted: node is not installed)"'

say() { printf '%s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

# A path or name from the configuration or a directory listing, printed only
# if it is made of ordinary characters.
shown() {
  case "$1" in
    *[!A-Za-z0-9_./@+:-]*|'') printf '(name with unusual characters, not shown)' ;;
    *) if [ "${#1}" -le 200 ]; then printf '%s' "$1"; else printf '(name over 200 characters, not shown)'; fi ;;
  esac
}

# How a read ended: gzip's exit status and error text, classified. The text
# is matched here and never printed.
classify() {
  local rc=$1 errs=$2
  if [ "$rc" -eq 0 ] && [ -z "$errs" ]; then echo OK; return; fi
  case "$errs" in
    *"unexpected end of file"*) echo TRUNCATED ;;
    *"not in gzip format"*|*"trailing garbage"*|*"crc error"*|*"format violated"*|*"invalid compressed data"*|*"length error"*|*"corrupt"*) echo CORRUPT ;;
    *"Permission denied"*) echo UNREADABLE ;;
    *) echo FAILED ;;
  esac
}

# Which reader a file gets, from its name and its first four bytes (turned
# into hex here, never printed): gzip, unsupported (another compression
# format), or plain. Decided before the read; a failed read is never retried
# with another reader.
reader() {
  local f=$1 lower magic
  lower=$(printf '%s' "$f" | tr 'A-Z' 'a-z')
  case "$lower" in
    *.gz|*.tgz) echo gzip; return ;;
    *.xz|*.lzma|*.zst|*.zstd|*.bz2|*.lz4|*.lz|*.lzo|*.z|*.br|*.zip|*.7z) echo unsupported; return ;;
  esac
  magic=$(head -c 4 -- "$f" 2>/dev/null | od -An -tx1 | tr -d ' \n')
  case "$magic" in
    1f8b*) echo gzip ;;
    fd377a58|28b52ffd|425a683[1-9]|04224d18|1f9d*|1fa0*) echo unsupported ;;
    *) echo plain ;;
  esac
}

# The random marker separates files in one stream. A log line cannot forge it.
MARK="@@06C-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')@@"

# emit KIND-RULE FILE...: for each file, a FILE marker, its content (from
# the one reader chosen for it), then an END marker carrying the read status.
emit() {
  local rule=$1 f kind errs rc st i=0
  shift
  exec 4>&1
  for f in "$@"; do
    case "$rule:$f" in
      pm2:*)       kind=pm2 ;;
      *:*access*)  kind=access ;;
      *:*error*)   kind=error ;;
      *)           kind=other ;;
    esac
    i=$((i + 1))
    printf '%s FILE %s %d %s\n' "$MARK" "$kind" "$i" "$(shown "$f")"
    if [ -L "$f" ] && [ ! -e "$f" ]; then st=FAILED
    elif [ ! -f "$f" ]; then st=NOTFILE
    elif [ ! -r "$f" ]; then st=UNREADABLE
    else
      case "$(reader "$f")" in
        gzip)
          # Strict: no -f, so gzip refuses what it cannot decompress and
          # nothing is passed through as text.
          errs=$(gzip -cd -- "$f" 2>&1 >&4)
          rc=$?
          st=$(classify "$rc" "$errs") ;;
        unsupported) st=UNSUPPORTED ;;
        *)
          errs=$(cat -- "$f" 2>&1 >&4)
          rc=$?
          st=$(classify "$rc" "$errs") ;;
      esac
    fi
    # The newline ends a last line that had none; empty lines are not counted.
    printf '\n%s END %s\n' "$MARK" "$st"
  done
  exec 4>&-
}

# The awk part shared by both passes: file bookkeeping, statuses, totals.
# Each pass defines count_line() and file_counts(f).
COMMON_AWK='
  function describe(st) {
    if (st == "OK")         return "read in full"
    if (st == "TRUNCATED")  return "TRUNCATED ARCHIVE: read only in part; counts are a lower bound"
    if (st == "CORRUPT")    return "CORRUPT ARCHIVE: read only in part, if at all; counts are a lower bound"
    if (st == "UNREADABLE") return "UNREADABLE: not scanned; this is not 0"
    if (st == "NOTFILE")    return "NOT A REGULAR FILE: not scanned"
    if (st == "UNSUPPORTED") return "UNSUPPORTED COMPRESSION: not decompressed, not scanned; this is not 0"
    if (st == "FAILED")     return "PROCESSING FAILED: read only in part, if at all; counts are a lower bound"
    return "UNKNOWN: the read did not report how it ended; counts are a lower bound"
  }
  index($0, MARK) == 1 {
    split($0, m, " ")
    if (m[2] == "FILE") {
      cur = m[4]; order[++nf] = cur; kind[cur] = m[3]; status[cur] = ""
      fname[cur] = substr($0, length(MARK) + length(m[2]) + length(m[3]) + length(m[4]) + 5)
    } else if (m[2] == "END") status[cur] = m[3]
    next
  }
  $0 == "" { next }
  { lines[cur]++; count_line() }
  function report_files(   k, f, st, mt) {
    for (k = 1; k <= nf; k++) {
      f = order[k]; st = status[f]
      tot["files"]++
      if (st == "") st = "UNKNOWN"
      tot[st]++
      printf "  %s\n", fname[f]
      printf "    status: %s   kind: %s\n", describe(st), kind[f]
      if (st == "UNREADABLE" || st == "NOTFILE" || st == "UNSUPPORTED") continue
      mt = file_counts(f)
      if (st == "OK") { if (mt) { tot["withmatches"]++; printf "    result: %d matching line(s)\n", mt } else { tot["zero"]++; print "    result: zero matches (file read in full)" } }
      else printf "    result: at least %d matching line(s) in the part that was read; NOT a complete count\n", mt
    }
  }
  function totals_line() {
    printf "%s TOTALS %d %d %d %d %d %d %d %d %d %d\n", MARK, tot["files"], tot["OK"], tot["withmatches"], tot["zero"], tot["UNREADABLE"], tot["CORRUPT"], tot["TRUNCATED"], tot["NOTFILE"], tot["FAILED"] + tot["UNKNOWN"], tot["UNSUPPORTED"]
  }
'

# Prints the totals of one pass and records whether it was complete.
# $1 label, $2 the captured output (with its TOTALS and PIPE lines), $3 the
# exit statuses of the pipeline (emit, awk).
settle() {
  local label=$1 out=$2 pipe=$3 t
  t=$(printf '%s\n' "$out" | grep -F "$MARK TOTALS " | tail -1)
  printf '%s\n' "$out" | grep -vF "$MARK"
  if [ -z "$t" ]; then
    INCOMPLETE+=("$label: the counting step did not finish (exit statuses: $pipe)")
    say "  $label: files read: UNKNOWN (the counting step did not finish)"
    return
  fi
  # shellcheck disable=SC2086
  set -- ${t#"$MARK TOTALS "}
  say ""
  say "  $label: $1 file(s): $2 read in full ($3 with matches, $4 with zero matches); $5 unreadable; $6 corrupt archive(s); $7 truncated archive(s); $8 not a regular file; ${10} unsupported compression; $9 failed or incomplete"
  [ "$1" -eq 0 ] && INCOMPLETE+=("$label: nothing scanned (this is NOT the same as 0)")
  [ "$1" -ne "$2" ] && INCOMPLETE+=("$label: $(( $1 - $2 )) of $1 file(s) not read in full")
  case "$pipe" in
    "0 0") ;;
    *) INCOMPLETE+=("$label: a step of the pipeline failed (exit statuses: $pipe)") ;;
  esac
}

say "nginx and PM2 exposure check (CORTEX-SEC-006, 06C). Aggregates only."
say "host: $(hostname 2>/dev/null || echo '?')   run at: $(date -u +%FT%TZ)"
command -v gzip >/dev/null 2>&1 || INCOMPLETE+=("gzip is not installed: no file could be read")

# ---------------------------------------------------------------------------
section "1. What nginx is configured to log"
if [ -n "${NGINX_T_FILE:-}" ]; then
  CONFIG=$(cat -- "$NGINX_T_FILE" 2>/dev/null) || CONFIG=""
else
  CONFIG=$(nginx -T 2>/dev/null) || CONFIG=""
fi
if [ -z "$CONFIG" ]; then
  say "  could not read the configuration (nginx -T failed). Section 1 and the configured log paths are UNKNOWN."
  INCOMPLETE+=("the nginx configuration could not be read")
fi
printf '%s\n' "$CONFIG" | "$AWK" '
  function shown(s) { return (s ~ /^[A-Za-z0-9_.-]+$/ && length(s) <= 40) ? s : "(unusual name, not shown)" }
  # Strip comments; join multi-line directives up to their ";".
  { sub(/#.*/, ""); buf = buf " " $0 }
  END {
    n = split(buf, stmts, ";")
    for (i = 1; i <= n; i++) {
      s = stmts[i]; gsub(/[ \t\r\n]+/, " ", s); sub(/^ /, "", s)
      # Only the directive itself, after any "{" or "}" that precedes it.
      k = split(s, parts, /[{}]/); s = parts[k]; sub(/^ /, "", s)
      if (s ~ /^log_format /) {
        formats++
        split(s, w, " "); name = shown(w[2])
        risky = ""
        if (s ~ /\$request([^_a-z]|$)/) risky = risky " $request"
        if (s ~ /\$request_uri/) risky = risky " $request_uri"
        if (s ~ /\$args|\$query_string|\$arg_/) risky = risky " $args/$query_string/$arg_"
        if (s ~ /\$http_referer/) risky = risky " $http_referer"
        if (s ~ /\$http_user_agent/) risky = risky " $http_user_agent"
        if (s ~ /\$http_authorization|\$http_cookie/) risky = risky " $http_authorization/$http_cookie"
        if (s ~ /\$uri/) risky = risky " $uri(path segments)"
        printf "  log_format %-24s query-bearing or client-supplied fields:%s\n", name, (risky == "" ? " none" : risky)
      } else if (s ~ /^access_log /) {
        split(s, w, " ")
        if (w[2] == "off") off++
        else if (w[2] ~ /^syslog:/) sys++
        else { files++; fmt[(w[3] == "" || w[3] ~ /=/) ? "(none: combined)" : shown(w[3])]++ }
      } else if (s ~ /^error_log /) {
        errs++
      }
    }
    printf "  log_format directives: %d\n", formats
    printf "  access_log directives: %d to files, %d to syslog, %d off\n", files, sys, off
    for (f in fmt) printf "    format used by file access logs: %-24s %d\n", f, fmt[f]
    printf "  error_log directives:  %d (the error log quotes the request line whatever the format)\n", errs
  }'

# Extra log paths named in the configuration.
EXTRA=$(printf '%s\n' "$CONFIG" | "$AWK" '
  { sub(/#.*/, "") }
  { for (i = 1; i < NF; i++) if (($i == "access_log" || $i == "error_log") && $(i + 1) ~ /^\//) { p = $(i + 1); sub(/;.*$/, "", p); print p } }' | sort -u)

# ---------------------------------------------------------------------------
# Files to scan: everything in LOG_DIR, plus the configured paths and their
# rotations.
FILES=()
while IFS= read -r f; do FILES+=("$f"); done < <(
  {
    for f in "$LOG_DIR"/*; do [ -e "$f" ] || [ -L "$f" ] && printf '%s\n' "$f"; done
    printf '%s\n' "$EXTRA" | while IFS= read -r p; do [ -n "$p" ] && for f in "$p" "$p".*; do [ -e "$f" ] && printf '%s\n' "$f"; done; done
  } | sort -u)

section "2. nginx logs scanned"
[ "${#FILES[@]}" -eq 0 ] && say "  no log files found in $(shown "$LOG_DIR") or the configured paths. Nothing scanned: this is NOT the same as 0."

NGINX_OUT=$(
  emit nginx "${FILES[@]}" | COUNT_06C_JS="$COUNT_06C_JS" "$AWK" -v MARK="$MARK" -v COUNTER="$COUNTER" "$COMMON_AWK"'
  function bucket(path) {
    if (path ~ /^\/api\/plex\/hls\//) return "/api/plex/hls/*"
    if (path ~ /^\/api\/plex\//) return "/api/plex/* (other)"
    if (path ~ /^\/api\/jellyfin\//) return "/api/jellyfin/*"
    if (path ~ /^\/api\/messages/) return "/api/messages* (deprecated)"
    if (path ~ /^\/api\/media\//) return "/api/media/*"
    if (path ~ /^\/api\/attachments\//) return "/api/attachments/*"
    if (path ~ /^\/uploads\//) return "/uploads/*"
    if (path ~ /^\/api\/calendar\//) return "/api/calendar/* (feed token)"
    if (path ~ /^\/api\//) return "/api/* (other)"
    return "other"
  }
  function jwt(v) { return v ~ /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/ }
  # Look at one request line ("METHOD URI PROTO"). Count, never print.
  function inspect(req,    sp, uri, q, path, n, i, pair, name, val, eq, found, lreq) {
    sp = index(req, " "); if (!sp) { unparsed[cur]++; return }
    uri = substr(req, sp + 1); sp = index(uri, " "); if (sp) uri = substr(uri, 1, sp - 1)
    q = index(uri, "?"); path = q ? substr(uri, 1, q - 1) : uri
    found = 0
    if (q) {
      n = split(substr(uri, q + 1), pairs, /[&;]/)
      for (i = 1; i <= n; i++) {
        eq = index(pairs[i], "="); if (!eq) continue
        name = tolower(substr(pairs[i], 1, eq - 1)); val = substr(pairs[i], eq + 1)
        if (name == "%74oken") name = "token"
        if (name ~ /^(token|access_token|x-plex-token|x-emby-token|api_key|apikey|jwt|auth)$/ && val != "") {
          found = 1
          if (jwt(val)) { jwts[cur]++; alljwts++; print val | COUNTER }
          else other[cur]++
        }
      }
    }
    lreq = tolower(req)
    if (lreq ~ /(%3f|%26|%253f|%2526)(token|access_token|x-plex-token|api_key|apikey)(%3d|%253d)/) { encoded[cur]++; found = 1 }
    if (found) { hits[cur]++; routes[bucket(path)]++ }
  }
  function count_line(   i, j, req, rest, head) {
    rest = ""
    if (kind[cur] == "error") {
      i = index($0, ", request: \"")
      if (!i) { noreq[cur]++; rest = $0 }
      else {
        req = substr($0, i + 12); j = index(req, "\""); if (j) req = substr(req, 1, j - 1)
        parsed[cur]++; inspect(req)
        rest = substr($0, 1, i - 1)
      }
    } else {
      # combined and similar: addr ident user [time] "REQUEST" ...
      if (match($0, /^[^ ]+ [^ ]+ [^ ]+ \[[^]]*\] "[^"]*"/)) {
        head = substr($0, 1, RSTART + RLENGTH - 1)
        req = substr(head, index(head, "] \"") + 3); req = substr(req, 1, length(req) - 1)
        parsed[cur]++; inspect(req)
        rest = substr($0, RSTART + RLENGTH)
      } else { unparsed[cur]++; rest = $0 }
    }
    # Token-like text OUTSIDE the request field (a Referer, a User-Agent):
    # counted separately, so request-shaped text elsewhere is not mistaken
    # for a request.
    if (tolower(rest) ~ /[?&](token|access_token|x-plex-token|api_key|apikey)=/) { elsewhere[cur]++; outside[cur] = 1 }
  }
  function file_counts(f) {
    printf "    lines: %d   request field parsed: %d   unparsed: %d%s\n", lines[f], parsed[f], unparsed[f], (kind[f] == "error" ? sprintf("   (error lines without a request: %d)", noreq[f]) : "")
    printf "    requests carrying a credential-named parameter: %d  (JWT-shaped: %d, other value: %d, percent-encoded: %d)\n", hits[f], jwts[f], other[f], encoded[f]
    printf "    credential-named parameter outside the request field (Referer etc.): %d\n", elsewhere[f]
    return hits[f] + elsewhere[f]
  }
  END {
    report_files()
    print ""
    print "== 3. Which routes (requests carrying a credential-named parameter) =="
    any = 0
    for (r in routes) { printf "  %-34s %d\n", r, routes[r]; any = 1 }
    if (!any) print "  none found in the parts of files that were read"
    print ""
    print "== 4. Claimed expiry of JWT-shaped values (request fields only) =="
    print "  Decoded claim only: signature, issuer, purpose and revocation are NOT checked."
    print "  A future claimed expiry is not proof the credential works; a past one is not proof it never did."
    if (!alljwts) print "  distinct JWT-shaped strings:              0"
    fflush()
    if (alljwts) close(COUNTER)
    totals_line()
  }'
  printf '%s PIPE %s\n' "$MARK" "${PIPESTATUS[*]}"
)
NGINX_PIPE=$(printf '%s\n' "$NGINX_OUT" | grep -F "$MARK PIPE " | tail -1); NGINX_PIPE=${NGINX_PIPE#"$MARK PIPE "}
settle "nginx logs" "$NGINX_OUT" "$NGINX_PIPE"
if ! printf '%s\n' "$NGINX_OUT" | grep -q 'distinct JWT-shaped strings'; then
  INCOMPLETE+=("the claimed-expiry count did not finish")
elif printf '%s\n' "$NGINX_OUT" | grep -q 'expiry not counted'; then
  INCOMPLETE+=("the claimed expiry was not counted (node is not installed)")
fi

if [ "${SKIP_HOST_CHECKS:-0}" != "1" ]; then
  section "5. Who can read the logs, and for how long are they kept"
  stat -c '  %A %U:%G' -- "$LOG_DIR" 2>/dev/null || say "  $(shown "$LOG_DIR"): cannot stat"
  say "  members of adm: $(getent group adm | cut -d: -f4 | tr ',' ' ' | wc -w)"
  if [ -r /etc/logrotate.d/nginx ]; then
    "$AWK" '{ sub(/#.*/, "") } $1 ~ /^(daily|weekly|monthly|rotate|maxage|compress|create|su)$/ { printf "  logrotate: %s %s %s\n", $1, ($2 ~ /^[A-Za-z0-9_.-]*$/ ? $2 : "?"), ($3 ~ /^[A-Za-z0-9_.-]*$/ ? $3 : "?") }' /etc/logrotate.d/nginx
  else
    say "  /etc/logrotate.d/nginx: not readable or absent"
  fi

  section "6. Do logs leave the machine (names only)"
  n=0
  for svc in promtail fluent-bit fluentd td-agent vector filebeat datadog-agent newrelic-infra journalbeat rsyslog; do
    if systemctl is-active --quiet "$svc" 2>/dev/null; then say "  running: $svc"; n=$((n + 1)); fi
  done
  [ "$n" -eq 0 ] && say "  none of the known shippers is running"
  say "  files that mention /var/log or nginx (names only; may be harmless):"
  grep -rlsE '/var/log|nginx' /etc/rsyslog.d /etc/vector /etc/promtail /etc/fluent-bit /etc/filebeat 2>/dev/null | while IFS= read -r f; do say "    $(shown "$f")"; done
  for f in ~/deploy.sh ~/standby-app.sh /opt/cortex/backup.sh; do
    [ -r "$f" ] && grep -qsE '/var/log' "$f" && say "    $(shown "$f")"
  done
fi

# ---------------------------------------------------------------------------
section "7. The application log (PM2): deprecated-route use"
PM2_FILES=()
for f in "$PM2_DIR"/cortex-api-*.log*; do { [ -e "$f" ] || [ -L "$f" ]; } && PM2_FILES+=("$f"); done
if [ "${#PM2_FILES[@]}" -eq 0 ]; then
  say "  no PM2 logs for cortex-api under $(shown "$PM2_DIR") (run as the user that runs PM2). Nothing scanned: this is NOT the same as 0."
fi
PM2_OUT=$(
  emit pm2 "${PM2_FILES[@]}" | "$AWK" -v MARK="$MARK" "$COMMON_AWK"'
  function count_line() {
    if (index($0, "DEPRECATED")) dep[cur]++
    if ($0 ~ /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./) jw[cur]++
  }
  function file_counts(f) {
    printf "    lines: %d   DEPRECATED warnings: %d   lines with JWT-shaped strings: %d\n", lines[f], dep[f], jw[f]
    return dep[f] + jw[f]
  }
  END { report_files(); totals_line() }'
  printf '%s PIPE %s\n' "$MARK" "${PIPESTATUS[*]}"
)
PM2_PIPE=$(printf '%s\n' "$PM2_OUT" | grep -F "$MARK PIPE " | tail -1); PM2_PIPE=${PM2_PIPE#"$MARK PIPE "}
settle "PM2 logs" "$PM2_OUT" "$PM2_PIPE"

# ---------------------------------------------------------------------------
section "8. Result"
if [ "${#INCOMPLETE[@]}" -eq 0 ]; then
  say "  INSPECTION COMPLETE: the configuration was read and every file listed was read in full."
  say "  A zero above is a zero for those files (within the limits in 06C-NGINX-PROCEDURE-REVISED.md)."
else
  say "  INSPECTION INCOMPLETE. Counts above are LOWER BOUNDS; a zero is not proof of absence."
  for r in "${INCOMPLETE[@]}"; do say "    - $r"; done
fi
say ""
say "Before sharing: the output holds no log line, no credential and no error text, but it does"
say "name this server's log files and log_format names. Read it first."
