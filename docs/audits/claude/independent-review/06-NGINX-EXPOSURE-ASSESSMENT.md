# 06 — nginx exposure assessment (CORTEX-SEC-006, part of batch 1)

**Question.** Under the documented deployment, could credentials carried in URL query strings be written to nginx's logs?

**Answer:** yes, from the repository evidence alone.

**Whether any server actually holds such logs is UNVERIFIED.** No server was connected to and no log was read. This page is the evidence, followed by read-only steps for the owner to check.

## What the repository shows

1. **Session access tokens travel in query strings, by design.**
   - **Client:**
     - `client/src/components/media/JellyfinEmbed.jsx:47,55`: thumbnail and stream URLs carry `&token=`;
     - `PlexEmbed.jsx:52`: the thumbnail URL carries it;
     - `JellyfinBrowserModal.jsx:174` and `PlexBrowserModal.jsx:178`: browse thumbnails;
     - `client/src/utils/nativeDownload.js`: Android downloads append `?token=` at click time.
   - **Server:** `server/lib/media-proxy.js:130`. Every Plex HLS playlist entry is rewritten to `/api/plex/hls/<session>/<resource>?token=<the session's access token>`, called with `req.token` (`server/server.js:11981, 12043`). A player fetches these every few seconds during playback, so **one watched video produces hundreds of request lines carrying the token**.
   - `authenticateToken` accepts `?token=` on every authenticated route (`server/server.js:5544`).
   - **Not session tokens** (a different credential each, with its own scope):
     - the calendar feed `?token=`;
     - the follow-box `manage` token;
     - the password-reset link, which goes to the web page, not the API.
2. **The documented nginx configuration does not change what nginx logs.**
   - `docs/DEPLOYMENT.md:455` installs `landing/nginx.conf` as the site file.
   - That file has no `access_log`, `log_format` or `error_log` directive. So the distribution's `http` block applies. On Debian and Ubuntu, that is `access_log /var/log/nginx/access.log;` with the built-in `combined` format.
3. **`combined` records `"$request"`**: the method, the full URI including its **query string**, and the protocol.
4. **nginx's error log also quotes the request line.** Upstream timeouts, refused connections and client aborts mid-stream are logged as `…, request: "GET /api/plex/hls/…?token=…"`. A media proxy produces these during ordinary playback. No `log_format` can change the error log.
5. **Retention.**
   - `docs/DEPLOYMENT.md:769–772` relies on the distribution's `/etc/logrotate.d/nginx`. On Ubuntu that is daily, `rotate 14`, compressed, mode 0640, owned by `www-data:adm`.
   - Readable by root and the `adm` group.
6. **What leaves the host.**
   - `tools/offsite-backup.sh` copies the database, `server/.env` and the Firebase file, and no logs.
   - The repository has no log shipping.
   - **Context:** the offsite backup already contains `JWT_SECRET`, which is more powerful than any logged token. So the log exposure matters mainly where logs are readable without root (the `adm` group), and if logs are ever shipped, attached to a support request or pasted.

**Token lifetime.**
- Refresh-capable clients get access tokens of 60 minutes by default (an admin can set 5 minutes to 24 hours).
- Older clients that never moved to refresh tokens hold JWTs for their chosen session length (`24h`, `7d` or `30d`).
- A logged token is usable only until it expires or its session is revoked.

**The PM2 application log.**
- Before this batch, the only application path that wrote a query token was the deprecated-route warning. It is fixed in this batch.
- The application never logs other request URLs. I searched `server/server.js`, `server/lib/` and `client/serve.mjs`.

## Read-only checks for the owner

Run these on each server: dev, QA, port1, farhold, PMP and the standby. They count and classify; **none of them prints a token**. Don't add `-o`, `-n` or a plain `cat` to them, and don't paste raw log lines into a report. Paths assume Ubuntu's defaults; adjust them if `nginx -T` shows others.

### 1. What does nginx log, and where?

```bash
sudo nginx -T 2>/dev/null | grep -nE '^\s*(access_log|error_log|log_format)\b'
```

- **No `log_format`, and `access_log` with no format name or `combined`:** query strings are logged.
- **A custom `log_format`:** it is logged if the format uses `$request`, `$request_uri` or `$args`. It is safe if it uses only `$uri`.

### 2. How many logged lines carry a token? (Counts only.)

```bash
# Access logs, current and rotated (zgrep reads plain and .gz files alike)
sudo sh -c 'for f in /var/log/nginx/access.log*; do printf "%-40s jwt=%s any-token=%s\n" "$f" \
  "$(zgrep -cE "[?&]token=eyJ" "$f")" "$(zgrep -cE "[?&]token=[^& \"]" "$f")"; done'

# Error logs
sudo sh -c 'for f in /var/log/nginx/error.log*; do printf "%-40s jwt=%s\n" "$f" "$(zgrep -cE "[?&]token=eyJ" "$f")"; done'
```

`jwt=` counts session JWTs. `any-token=` also counts the calendar and follow-box tokens, which have their own scope.

### 3. Which routes? (Paths only; the query string is cut off before printing.)

```bash
sudo sh -c 'zcat -f /var/log/nginx/access.log*' \
  | grep -E '[?&]token=eyJ' \
  | grep -oE '"(GET|HEAD|POST|PUT|DELETE) [^? ]+' \
  | sed -E 's#/[A-Za-z0-9_-]{16,}#/:id#g; s#/[0-9]+#/:n#g' \
  | sort | uniq -c | sort -rn | head -20
```

### 4. Is any logged token still valid? (Counts only.)

This decodes each token's expiry on the server itself and prints only totals. Nothing is written to disk or sent anywhere.

```bash
sudo sh -c 'zcat -f /var/log/nginx/access.log* /var/log/nginx/error.log*' \
  | grep -oE 'token=eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*' \
  | node -e '
      let n = 0, live = 0, seen = new Set();
      require("readline").createInterface({ input: process.stdin }).on("line", l => {
        const t = l.slice(6); if (seen.has(t)) return; seen.add(t); n++;
        try { const p = JSON.parse(Buffer.from(t.split(".")[1], "base64url")); if (p.exp * 1000 > Date.now()) live++; } catch {}
      }).on("close", () => console.log(`distinct tokens: ${n}, not yet expired: ${live}`));'
```

An unexpired token may still have been revoked; this count is an upper bound. Each server has its own logs and tokens.

### 5. Who can read the logs, and for how long are they kept?

```bash
ls -l --time-style=long-iso /var/log/nginx/ | head -30
getent group adm
grep -vE '^\s*(#|$)' /etc/logrotate.d/nginx
```

### 6. Do logs leave the machine?

```bash
systemctl list-units --type=service --no-pager | grep -iE 'promtail|fluent|vector|filebeat|datadog|newrelic|journalbeat' || echo "no known shippers running"
grep -rlsE 'nginx|/var/log' /etc/rsyslog.d/ /etc/vector/ /etc/promtail/ 2>/dev/null || true
grep -nsE '/var/log' ~/deploy.sh ~/standby-app.sh /opt/cortex/backup.sh 2>/dev/null || echo "deploy and backup scripts don't reference /var/log"
```

### 7. The application log (PM2) for the deprecated routes

```bash
zgrep -cE 'token=eyJ' ~/.pm2/logs/cortex-api-*.log* 2>/dev/null
zgrep -c 'DEPRECATED' ~/.pm2/logs/cortex-api-*.log* 2>/dev/null
```

The second count shows whether anything still calls the deprecated routes. That feeds the retirement question (CORTEX-ARCH-002).

## Interpreting the results

| Result | Meaning | Owner action to consider (not taken) |
|---|---|---|
| Step 1 shows `combined` or no format, and step 2 shows counts above 0 | **Exposure confirmed** on that server | Steps 3–6 size it. See below. |
| Step 4 shows tokens not yet expired | Live credentials sit in a log file | Revoke those sessions, or simply wait for them to expire (at most 24 h for refresh-capable clients) |
| Steps 5–6 show readers beyond root, or shipping | Exposure goes beyond the host's administrators | Rotate or purge the affected logs once the format is fixed |
| Step 2 shows 0 everywhere | No exposure in the retained logs; older rotated logs are gone | Still fix the format, because the next playback would log tokens |

**Recommended configuration change (not applied; owner decision).** Log the path but not the query string:

```nginx
# in the http {} block, or at the top of the site file
log_format cortex_noquery '$remote_addr - $remote_user [$time_local] '
                          '"$request_method $uri $server_protocol" $status $body_bytes_sent '
                          '"$http_referer" "$http_user_agent"';
# in each server {} block of landing/nginx.conf
access_log /var/log/nginx/access.log cortex_noquery;
```

`$uri` is the normalised path without arguments. This does not cover the **error log**: the only complete fix there is to stop putting session tokens in URLs. That is batch 4 (scoped media authorisation).

Once the owner decides, `landing/nginx.conf` and `docs/DEPLOYMENT.md` should carry the same change, so new installs start safe.
