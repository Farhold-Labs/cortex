#!/usr/bin/env bash
# 06A — read-only nginx exposure check for CORTEX-SEC-006 (batch 1B revision).
#
# Replaces the command list in 06-NGINX-EXPOSURE-ASSESSMENT.md (kept as the
# historical record). See 06A-NGINX-PROCEDURE-REVISED.md for how to run it and
# how to read its output.
#
# What it guarantees, by construction:
#   - It only reads: `nginx -T`, log files, logrotate and service lists. It
#     writes nothing to disk and sends nothing anywhere.
#   - It prints AGGREGATES ONLY: counts, file names, route buckets and yes/no
#     answers. No log line, no configuration line, no query value, no token.
#   - No credential ever appears in a command line: logs are read by gzip and
#     awk from files; token values travel only over a pipe (stdin) to the
#     expiry counter, which prints totals.
#   - The command you type contains nothing secret, so shell history holds
#     nothing secret.
#   - A file it cannot read or decompress is reported as such, never as 0.
#   - Lines it cannot parse are counted as "unparsed", never silently dropped.
#
# Usage (on the server, as a user who can read the logs):
#   sudo bash 06A-nginx-exposure-check.sh
# Testing overrides (used by tests/nginx-exposure-check.test.cjs):
#   NGINX_T_FILE  read this file instead of running `nginx -T`
#   LOG_DIR       instead of /var/log/nginx
#   AWK           awk implementation (default: awk)
#   SKIP_HOST_CHECKS=1  skip logrotate, groups and log-shipping checks
set -u -o pipefail
export LC_ALL=C

AWK=${AWK:-awk}
LOG_DIR=${LOG_DIR:-/var/log/nginx}
SELF=$(readlink -f -- "$0")

# ---------------------------------------------------------------------------
# Expiry counter: reads JWT-shaped strings on stdin, prints totals only.
# It decodes the CLAIMED expiry and checks nothing else (not the signature,
# the issuer, the purpose, or whether the session was revoked).
if [ "${1:-}" = "--count-claimed-expiry" ]; then
  if command -v node >/dev/null 2>&1; then
    exec node -e '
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
      });' 2>/dev/null
  fi
  cat >/dev/null
  echo "  (expiry not counted: node is not installed)"
  exit 0
fi

say() { printf '%s\n' "$*"; }
section() { printf '\n== %s ==\n' "$*"; }

say "nginx exposure check (CORTEX-SEC-006, 06A). Aggregates only."
say "host: $(hostname 2>/dev/null || echo '?')   run at: $(date -u +%FT%TZ)"

# ---------------------------------------------------------------------------
section "1. What nginx is configured to log"
if [ -n "${NGINX_T_FILE:-}" ]; then
  CONFIG=$(cat -- "$NGINX_T_FILE" 2>/dev/null) || CONFIG=""
else
  CONFIG=$(nginx -T 2>/dev/null) || CONFIG=""
fi
if [ -z "$CONFIG" ]; then
  say "  could not read the configuration (nginx -T failed). Steps 1 and the extra log paths are UNKNOWN."
fi
printf '%s\n' "$CONFIG" | "$AWK" '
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
        split(s, w, " "); name = w[2]
        risky = ""
        if (s ~ /\$request([^_a-z]|$)/) risky = risky " $request"
        if (s ~ /\$request_uri/) risky = risky " $request_uri"
        if (s ~ /\$args|\$query_string|\$arg_/) risky = risky " $args/$query_string/$arg_"
        if (s ~ /\$http_referer/) risky = risky " $http_referer"
        if (s ~ /\$http_user_agent/) risky = risky " $http_user_agent"
        if (s ~ /\$http_authorization|\$http_cookie/) risky = risky " $http_authorization/$http_cookie"
        printf "  log_format %-24s query-bearing or client-supplied fields:%s\n", name, (risky == "" ? " none" : risky)
      } else if (s ~ /^access_log /) {
        split(s, w, " ")
        if (w[2] == "off") off++
        else if (w[2] ~ /^syslog:/) sys++
        else { files++; fmt[(w[3] == "" || w[3] ~ /=/) ? "(none: combined)" : w[3]]++ }
      } else if (s ~ /^error_log /) {
        errs++
      }
    }
    printf "  log_format directives: %d\n", formats
    printf "  access_log directives: %d to files, %d to syslog, %d off\n", files, sys, off
    for (f in fmt) printf "    format used by file access logs: %-24s %d\n", f, fmt[f]
    printf "  error_log directives:  %d (the error log quotes the request line whatever the format)\n", errs
  }'

# Extra log paths named in the configuration (file names only).
EXTRA=$(printf '%s\n' "$CONFIG" | "$AWK" '
  { sub(/#.*/, "") }
  { for (i = 1; i < NF; i++) if (($i == "access_log" || $i == "error_log") && $(i + 1) ~ /^\//) { p = $(i + 1); sub(/;.*$/, "", p); print p } }' | sort -u)

# ---------------------------------------------------------------------------
# Files to scan: everything in LOG_DIR named like a log, plus the configured
# paths and their rotations. Directory names only are printed.
FILES=()
while IFS= read -r f; do FILES+=("$f"); done < <(
  {
    for f in "$LOG_DIR"/*; do [ -e "$f" ] && printf '%s\n' "$f"; done
    printf '%s\n' "$EXTRA" | while IFS= read -r p; do [ -n "$p" ] && for f in "$p" "$p".*; do [ -e "$f" ] && printf '%s\n' "$f"; done; done
  } | sort -u)

section "2. Logs scanned"
if [ "${#FILES[@]}" -eq 0 ]; then
  say "  no log files found in $LOG_DIR or the configured paths. Nothing scanned: this is NOT the same as 0."
fi

# A random marker separates files in one stream, so one awk (and one expiry
# counter) sees everything. A log line cannot forge it.
MARK="@@06A-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')@@"

{
  for f in "${FILES[@]}"; do
    case "$f" in
      *access*) kind=access ;;
      *error*)  kind=error ;;
      *)        kind=other ;;
    esac
    if [ ! -r "$f" ]; then
      printf '%s UNREADABLE %s %s\n' "$MARK" "$kind" "$f"
      continue
    fi
    printf '%s FILE %s %s\n' "$MARK" "$kind" "$f"
    if ! gzip -cdf -- "$f" 2>/dev/null; then
      printf '\n%s DECOMPRESS_FAILED %s %s\n' "$MARK" "$kind" "$f"
    fi
  done
} | "$AWK" -v MARK="$MARK" -v COUNTER="bash '$SELF' --count-claimed-expiry" '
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
  function inspect(req, where,    sp, uri, q, path, n, i, pair, name, val, eq, found, lreq) {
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
  index($0, MARK) == 1 {
    split($0, m, " ")
    if (m[2] == "UNREADABLE") { status[m[4]] = "UNREADABLE (not scanned; not 0)"; order[++nf] = m[4]; kind[m[4]] = m[3]; next }
    if (m[2] == "DECOMPRESS_FAILED") { status[m[4]] = "DECOMPRESS FAILED (partial)"; next }
    cur = m[4]; kind[cur] = m[3]; order[++nf] = cur; status[cur] = "ok"; next
  }
  {
    lines[cur]++
    rest = ""
    if (kind[cur] == "error") {
      i = index($0, ", request: \"")
      if (!i) { noreq[cur]++; rest = $0 }
      else {
        req = substr($0, i + 12); j = index(req, "\""); if (j) req = substr(req, 1, j - 1)
        parsed[cur]++; inspect(req, "error")
        rest = substr($0, 1, i - 1)
      }
    } else {
      # combined and similar: addr ident user [time] "REQUEST" ...
      if (match($0, /^[^ ]+ [^ ]+ [^ ]+ \[[^]]*\] "[^"]*"/)) {
        head = substr($0, 1, RSTART + RLENGTH - 1)
        req = substr(head, index(head, "] \"") + 3); req = substr(req, 1, length(req) - 1)
        parsed[cur]++; inspect(req, "access")
        rest = substr($0, RSTART + RLENGTH)
      } else { unparsed[cur]++; rest = $0 }
    }
    # Token-like text OUTSIDE the request field (a Referer, a User-Agent):
    # counted separately, so request-shaped text elsewhere is not mistaken
    # for a request.
    if (tolower(rest) ~ /[?&](token|access_token|x-plex-token|api_key|apikey)=/) elsewhere[cur]++
  }
  END {
    for (k = 1; k <= nf; k++) {
      f = order[k]
      printf "  %s\n", f
      printf "    status: %s   kind: %s\n", status[f], kind[f]
      if (status[f] ~ /^UNREADABLE/) continue
      printf "    lines: %d   request field parsed: %d   unparsed: %d%s\n", lines[f], parsed[f], unparsed[f], (kind[f] == "error" ? sprintf("   (error lines without a request: %d)", noreq[f]) : "")
      printf "    requests carrying a credential-named parameter: %d  (JWT-shaped: %d, other value: %d, percent-encoded: %d)\n", hits[f], jwts[f], other[f], encoded[f]
      printf "    credential-named parameter outside the request field (Referer etc.): %d\n", elsewhere[f]
    }
    print ""
    print "== 3. Which routes (requests carrying a credential-named parameter) =="
    any = 0
    for (r in routes) { printf "  %-34s %d\n", r, routes[r]; any = 1 }
    if (!any) print "  none found in the files scanned"
    print ""
    print "== 4. Claimed expiry of JWT-shaped values (request fields only) =="
    print "  Decoded claim only: signature, issuer, purpose and revocation are NOT checked."
    print "  A future claimed expiry is not proof the credential works; a past one is not proof it never did."
    if (!alljwts) print "  distinct JWT-shaped strings:              0"
    fflush()
    close(COUNTER)
  }'

if [ "${SKIP_HOST_CHECKS:-0}" != "1" ]; then
  section "5. Who can read the logs, and for how long are they kept"
  stat -c '  %A %U:%G %n' -- "$LOG_DIR" 2>/dev/null || say "  $LOG_DIR: cannot stat"
  say "  members of adm: $(getent group adm | cut -d: -f4 | tr ',' ' ' | wc -w)"
  if [ -r /etc/logrotate.d/nginx ]; then
    "$AWK" '{ sub(/#.*/, "") } $1 ~ /^(daily|weekly|monthly|rotate|maxage|compress|create|su)$/ { printf "  logrotate: %s %s %s\n", $1, $2, $3 }' /etc/logrotate.d/nginx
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
  grep -rlsE '/var/log|nginx' /etc/rsyslog.d /etc/vector /etc/promtail /etc/fluent-bit /etc/filebeat 2>/dev/null | sed 's/^/    /' || true
  for f in ~/deploy.sh ~/standby-app.sh /opt/cortex/backup.sh; do
    [ -r "$f" ] && grep -qsE '/var/log' "$f" && say "    $f"
  done
fi

section "7. The application log (PM2): deprecated-route use"
found=0
for f in "${PM2_LOG_DIR:-$HOME/.pm2/logs}"/cortex-api-*.log*; do
  [ -e "$f" ] || continue
  found=1
  if [ ! -r "$f" ]; then say "  $(basename "$f"): UNREADABLE"; continue; fi
  printf '  %s: DEPRECATED warnings %s, JWT-shaped strings %s\n' "$(basename "$f")" \
    "$(gzip -cdf -- "$f" 2>/dev/null | grep -c 'DEPRECATED')" \
    "$(gzip -cdf -- "$f" 2>/dev/null | grep -cE 'eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.')"
done
[ "$found" -eq 0 ] && say "  no PM2 logs for cortex-api under ${PM2_LOG_DIR:-$HOME/.pm2/logs} (run as the user that runs PM2)"

say ""
say "Done. Share this output as is; it holds no log line and no credential."
