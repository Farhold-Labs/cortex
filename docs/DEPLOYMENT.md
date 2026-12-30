# Cortex VPS Deployment Guide

Hardened deployment of Cortex on a fresh VPS with LUKS disk encryption, SQLCipher database encryption, nginx reverse proxy, and automated encrypted backups.

**Target:** Ubuntu 22.04+ VPS with root access

---

## Table of Contents

0. [Hardware Requirements](#0-hardware-requirements)
1. [Initial Server Setup](#1-initial-server-setup)
2. [LUKS Encrypted Partition](#2-luks-encrypted-partition)
3. [Install Dependencies](#3-install-dependencies)
4. [Deploy Cortex](#4-deploy-cortex)
5. [SQLCipher Database Encryption](#5-sqlcipher-database-encryption)
6. [Configure Environment](#6-configure-environment)
7. [Build and Start](#7-build-and-start)
8. [Nginx and SSL](#8-nginx-and-ssl)
9. [Automated Encrypted Backups](#9-automated-encrypted-backups)
10. [Firewall](#10-firewall)
11. [Maintenance](#11-maintenance)

---

## 0. Hardware Requirements

**The runtime fits in ~512 MB, but building the client does not** — `vite build` needs a ~500 MB–1 GB working set. A box can run Cortex fine yet fail to build it. Size for the build, or build off-box (see below).

| | Minimum (build off-box) | Recommended (build on-box) |
|---|---|---|
| **vCPU** | 1 | 1–2 |
| **RAM** | 512 MB **+ 2 GB swap** | 2 GB |
| **Disk** | 15 GB | 25 GB+ |
| **OS** | Ubuntu 22.04+ | Ubuntu 22.04+ |
| **Node** | 20 LTS+ (24 in prod) | 20 LTS+ |

**Measured footprint (production reference node, 458 MB / 1 vCPU):**
- **Runtime:** `cortex-api` ~106 MB + `cortex-web` ~22 MB RSS, plus nginx + OS. Idle system use ~270 MB.
- **Dependencies on disk:** `server/node_modules` ~183 MB + `client/node_modules` ~488 MB (~670 MB), before build output, the SQLite/SQLCipher DB, and encrypted backups.
- **Build:** `vite build` peaks well above the available RAM on a 512 MB box, so it **requires swap plus a raised V8 heap limit** (`client/package.json` already launches vite with `--max-old-space-size=768`). On such a box the build works but is **slow (~2–3 min) and thrashes swap**, briefly degrading a co-hosted live site.

**Building on a small box (≤1 GB RAM):**
1. Ensure ≥2 GB swap exists (`swapon --show`; create with `fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile`, then add to `/etc/fstab`).
2. The build script already sets the V8 heap ceiling — swap alone is not enough, because V8 auto-caps its heap ~256 MB on low-RAM hosts regardless of swap.

**Preferred alternative — build off-box:** build the client on a workstation/CI (`cd client && npm run build`) and ship the prebuilt `client/dist` to the server (e.g. `tar -C client/dist -czf - . | ssh <deploy>@<host> 'extract into a temp dir, then atomically swap it over ~/cortex/client/dist'`). This avoids swap-thrash on the live host entirely and finishes in seconds. The server still needs the source (for `server/`), typically via the `git archive` deploy. **Before the swap, carry the previous build's assets forward** with `node client/scripts/carry-assets.mjs client/dist <new dist>` (v2.127.0): pages and installed apps still running the earlier build keep loading their screens, including the login screen, for 30 days. `npm run build` does this itself.

---

## 1. Initial Server Setup

```bash
# Update system
apt update && apt upgrade -y

# Create deploy user
adduser cortex
usermod -aG sudo cortex
```

### SSH Key Setup

Copy your SSH public key to the `cortex` user **before** disabling password auth. Run this from your local machine:

```bash
ssh-copy-id cortex@your-server-ip
```

Verify you can log in with the key (no password prompt):

```bash
ssh cortex@your-server-ip
```

### SSH Hardening

Only after confirming key-based login works:

```bash
# Disable root login and password authentication
sudo sed -i 's/#PermitRootLogin yes/PermitRootLogin no/' /etc/ssh/sshd_config
sudo sed -i 's/#PasswordAuthentication yes/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo systemctl restart sshd
```

### Remaining Setup

```bash
# Set timezone
sudo timedatectl set-timezone UTC

# Enable automatic security updates
sudo apt install -y unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades
```

---

## 2. LUKS Encrypted Partition

LUKS encrypts the partition at rest. When the server is powered off or the partition is unmounted, data is unreadable without the passphrase.

### Option A: Encrypted Data Directory (Recommended)

Use a dedicated disk or partition for Cortex data. Many VPS providers let you attach a secondary volume.

```bash
# Identify the disk (e.g., /dev/sdb or /dev/vdb)
lsblk

# Install cryptsetup
apt install -y cryptsetup

# Create LUKS partition (you'll be prompted for a passphrase)
cryptsetup luksFormat /dev/sdb

# Open (unlock) the partition
cryptsetup luksOpen /dev/sdb cortex-data

# Create filesystem
mkfs.ext4 /dev/mapper/cortex-data

# Create mount point and mount
mkdir -p /opt/cortex
mount /dev/mapper/cortex-data /opt/cortex

# Set ownership
chown cortex:cortex /opt/cortex
```

### Option B: Encrypted File Container

If you can't add a secondary disk, create a file-backed LUKS container:

```bash
# Create a 10GB container (adjust size as needed)
dd if=/dev/urandom of=/root/cortex-vault.img bs=1M count=10240

# Set up LUKS on the file
cryptsetup luksFormat /root/cortex-vault.img
cryptsetup luksOpen /root/cortex-vault.img cortex-data

# Create filesystem, mount, and set ownership
mkfs.ext4 /dev/mapper/cortex-data
mkdir -p /opt/cortex
mount /dev/mapper/cortex-data /opt/cortex
chown cortex:cortex /opt/cortex
```

### Unlocking on Boot

LUKS partitions require manual unlock after reboot (by design — automatic unlock defeats the purpose). After rebooting:

```bash
# Unlock and mount
cryptsetup luksOpen /dev/sdb cortex-data    # or /root/cortex-vault.img
mount /dev/mapper/cortex-data /opt/cortex

# Then start services
su - cortex -c "cd /opt/cortex && pm2 resurrect"
```

You can script this into an unlock helper:

```bash
cat > /usr/local/bin/cortex-unlock <<'SCRIPT'
#!/bin/bash
set -e
cryptsetup luksOpen /dev/sdb cortex-data
mount /dev/mapper/cortex-data /opt/cortex
su - cortex -c "cd /opt/cortex && pm2 resurrect"
echo "Cortex unlocked and running."
SCRIPT
chmod 700 /usr/local/bin/cortex-unlock
```

---

## 3. Install Dependencies

```bash
# Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
apt install -y nodejs

# Build tools (required for SQLCipher compilation)
apt install -y build-essential python3 git

# SQLCipher system library
apt install -y libsqlcipher-dev

# Nginx
apt install -y nginx

# Certbot for SSL
apt install -y certbot python3-certbot-nginx

# PM2
npm install -g pm2
```

---

## 4. Deploy Cortex

```bash
su - cortex
cd /opt/cortex

# Clone repository
git clone https://github.com/Farhold-Labs/cortex.git app
cd app

# Install server dependencies. server/.npmrc turns install scripts off, so
# better-sqlite3's native binding is built (or fetched) by name afterwards.
cd server
npm ci
npm rebuild better-sqlite3 --ignore-scripts=false

# Install client dependencies
cd ../client
npm ci
```

**Install scripts are off** (`ignore-scripts=true` in `.npmrc`, `server/.npmrc` and `client/.npmrc`, since 2026-12). A compromised package's install script is how the Shai-Hulud worms spread, and nothing but `better-sqlite3` needs one: `@firebase/util` and `protobufjs` only run optional checks. A package that needs its script is rebuilt by name, after reading what it runs: `npm rebuild <name> --ignore-scripts=false`. On the client that is `canvas`, only for regenerating icons. If the server stops at start with `Could not locate the bindings file`, the rebuild was skipped.

---

## 5. SQLCipher Database Encryption

SQLCipher encrypts the entire SQLite database file. Even if someone copies the `.db` file off disk, they cannot read it without the key.

### Install SQLCipher Binding

Replace the standard `better-sqlite3` with the SQLCipher-compatible fork:

```bash
cd /opt/cortex/app/server

# Remove standard sqlite binding
npm uninstall better-sqlite3

# Install SQLCipher binding (compiles against system libsqlcipher). Install
# scripts are off (server/.npmrc), so the install fetches the package and the
# named rebuild compiles it.
npm install @journeyapps/sqlcipher
npm rebuild @journeyapps/sqlcipher --ignore-scripts=false --build-from-source
```

The `@journeyapps/sqlcipher` package is a drop-in replacement — same API as `better-sqlite3` but compiled against SQLCipher.

### Generate Encryption Key

```bash
openssl rand -hex 32
```

Save this key — you need it every time the server starts. Add it to your `.env` (see next section).

### Important Notes

- **Set the key before first run.** Starting without a key creates an unencrypted database. Encrypting an existing database requires a migration (export → re-import).
- **Losing the key means losing the database.** Back it up separately from the data.
- **REQUIRE_DB_ENCRYPTION=true** makes the server exit if the key is missing, preventing accidental unencrypted startup (since v2.185.9 whatever `NODE_ENV` says).

---

## 6. Configure Environment

```bash
cd /opt/cortex/app/server
cp .env.example .env
chmod 600 .env  # Only owner can read
```

Edit `.env` with your settings:

```bash
# Core
PORT=3001
NODE_ENV=production
JWT_SECRET=<paste the output of: openssl rand -hex 64>
USE_SQLITE=true

# Domain
ALLOWED_ORIGINS=https://cortex.yourdomain.com

# Database encryption (SQLCipher)
DB_ENCRYPTION_KEY=<your-32-byte-hex-key>
REQUIRE_DB_ENCRYPTION=true

# Privacy encryption keys (generate each with: openssl rand -hex 32)
EMAIL_ENCRYPTION_KEY=<32-byte-hex>
WAVE_PARTICIPATION_KEY=<32-byte-hex>
PUSH_SUBSCRIPTION_KEY=<32-byte-hex>
CREW_MEMBERSHIP_KEY=<32-byte-hex>

# Data retention
ACTIVITY_LOG_RETENTION_DAYS=30
SESSION_MAX_AGE_DAYS=30

# GIF provider (optional)
GIF_PROVIDER=giphy
GIPHY_API_KEY=<your-key>
KLIPY_API_KEY=<your-key>

# Voice/video calls (optional — all three required together)
LIVEKIT_URL=wss://<your-project>.livekit.cloud
LIVEKIT_API_KEY=<your-key>
LIVEKIT_API_SECRET=<your-secret>

# Push notifications (optional)
VAPID_PUBLIC_KEY=<generated>
VAPID_PRIVATE_KEY=<generated>
VAPID_EMAIL=mailto:admin@yourdomain.com

# Federation (optional)
FEDERATION_ENABLED=true
FEDERATION_NODE_NAME=cortex.yourdomain.com

# Email (optional — required for password reset)
# NOTE: most cloud providers (DigitalOcean, GCP, AWS, Azure) block outbound
# SMTP port 587 by default, which silently breaks smtp/sendgrid/mailgun.
# Resend uses HTTPS on 443 and needs no support ticket. Check the startup log
# for "EMAIL WILL NOT SEND" if mail never arrives.
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_xxx
EMAIL_FROM=Cortex <noreply@yourdomain.com>   # domain must be verified in Resend
```

### Live broadcasts and recording (optional)

Live broadcasts (v2.109.0) let a member stream their camera and microphone to a wave, and optionally to a public link. Recording (v2.110.0) saves the broadcast for wave members to watch afterwards.

**1. Turn the feature on.** It is an **opt-in instance feature, off by default**: enable *LIVE BROADCASTS* under Settings → ADMINISTRATION → INSTANCE DEFAULTS → FEATURES. It is off by default because every viewer costs LiveKit minutes. When off, the routes answer 403 `FEATURE_DISABLED`.

**2. LiveKit.** Broadcasts need the same three `LIVEKIT_*` variables as calls. Give each node its **own** LiveKit project.

**3. Public links** also need the public portal enabled.

**4. Recording** additionally needs a private S3-compatible bucket:

```bash
# Backblaze B2 in production; AWS S3 or MinIO work too
RECORDING_S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com
RECORDING_S3_REGION=us-east-005
RECORDING_S3_BUCKET=cortex-recordings
RECORDING_S3_ACCESS_KEY=<key id>
RECORDING_S3_SECRET_KEY=<application key>
```

- **All five or nothing.** With any of them missing, recording is simply not offered.
- **Keep the bucket private.** Viewers stream through `/api/recordings/:id/stream`, which checks wave membership on every request.
- **Scope the key to this bucket.** LiveKit's servers upload with it, so restrict it to this one bucket with read, write and delete.
- **Sharing a bucket.** Files land at `<FEDERATION_NODE_NAME>/broadcasts/<id>.mp4`, so several nodes can share one bucket.
- **Deleting a recording** in Cortex removes the file from the bucket, every stored version of it (v2.117.0; before that, B2 kept a hidden copy). If the bucket cannot be reached, the delete fails with "try again" and nothing changes.
- **Deleting a wave** (or its broadcast) queues its recording's file in `recording_deletions`, a database trigger. The server removes queued files from the bucket in the background, so a deleted conversation does not leave its video behind.

Restart `cortex-api` after setting the variables. Settings take effect with no client rebuild.

### Voice channels and the LiveKit webhook (optional)

Voice channels (v2.118.0) are Community channels people drop in and out of, with voice, video and screen sharing.

**1. Turn them on.** Enable *VOICE CHANNELS* under Settings → ADMINISTRATION → INSTANCE DEFAULTS → FEATURES. They also need *COMMUNITIES* and the three `LIVEKIT_*` variables. They are off by default because every minute someone spends in one is billed by LiveKit.

**2. Add the webhook** in the LiveKit project (LiveKit Cloud: project → Settings → Webhooks). Point it at `https://<your node>/api/livekit/webhook` and sign it with the same API key as `LIVEKIT_API_KEY`.
- Cortex learns about joins and leaves as they happen, for voice channels and for the call indicators on waves.
- Without the webhook, everything still works, just later: Cortex asks LiveKit every 10 seconds, once for the whole node.

**3. Idle limits.** Set under Settings → ADMINISTRATION → INSTANCE DEFAULTS → VOICE CHANNELS (v2.119.0): *alone in a channel* (default 5 minutes) disconnects someone left on their own, and *nobody speaking* (default 60) empties a room where every microphone, camera and screen has been off that long. 0 turns a rule off. `VOICE_ALONE_MINUTES` and `VOICE_IDLE_MINUTES` in `.env` only change the defaults.

**Encryption needs nothing from you.** Voice channel media is encrypted end to end against LiveKit (v2.119.0) with keys derived from `JWT_SECRET`. Changing `JWT_SECRET` while people are in a voice channel splits them onto different keys until they rejoin.

**One LiveKit project per node is still the rule**, but sharing one does no harm to voice channels: a node only acts on rooms whose channel it has, and ignores the rest.

### Uploads in object storage (optional)

By default uploads (pictures, files, voice and video messages, avatars) are stored on the server's disk under `server/uploads`. Since v2.117.0 they can live in a **private** S3-compatible bucket instead, such as Backblaze B2, so the server's disk does not have to grow with them.

```bash
STORAGE_PROVIDER=s3
S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com
S3_REGION=us-east-005
S3_BUCKET=cortex-uploads
S3_ACCESS_KEY=<key id>
S3_SECRET_KEY=<application key>
```

- **Keep the bucket private.** Cortex serves every file itself, at the same `/uploads/…` and `/api/media/…` addresses as local files, and checks wave membership on each request. The bucket's own links are never handed out. A public bucket would let anyone with a link skip that check.
- **Scope the key to this one bucket** with read, write, list and delete. In B2: App Keys → Add a New Application Key → choose the bucket → Read and Write.
- **Switching an existing node is safe.** Files already on disk keep being served from disk; only new uploads go to the bucket. Links in existing messages do not change.
- **Moving existing files into the bucket:** `node tools/copy-uploads-to-s3.mjs` shows what it would copy, and `--apply` copies. It uses the same keys, checks each copy's MD5, skips files already there, and never deletes from disk. Once everything is in the bucket, a new server for this node needs no `uploads` directory: files that aren't on disk are served from the bucket.
- **Deleting** removes every stored version. B2 keeps all versions by default, and a plain delete there only hides a file.
- **Traffic.** Each view is fetched by the server from the bucket and sent on, so the server's bandwidth carries it as before. B2's egress to the server is free up to three times the stored amount per month.
- **Large uploads.** Uploads still pass through the server, and are held in memory while they do; size the server's memory for the largest video you allow.

Restart `cortex-api` after setting the variables.

### Back Up Your Keys

Store a copy of these keys somewhere secure and separate from the server (password manager, encrypted USB, etc.):

- `JWT_SECRET`
- `DB_ENCRYPTION_KEY`
- `EMAIL_ENCRYPTION_KEY`
- `WAVE_PARTICIPATION_KEY`
- `PUSH_SUBSCRIPTION_KEY`
- `CREW_MEMBERSHIP_KEY`
- `VAPID_PRIVATE_KEY`

If you lose the encryption keys, the data they protect is unrecoverable.

---

## 7. Build and Start

```bash
# Build client
cd /opt/cortex/app/client
npm run build

# Start server with PM2
cd /opt/cortex/app/server
pm2 start server.js --name cortex-api

# Serve client with PM2 — through serve.mjs, NOT `pm2 serve --spa`.
# serve.mjs composes each public page's <head> (titles, Open Graph),
# puts a readable no-JavaScript copy of /events and /portal into the page,
# handles trailing-slash routes, and returns a real 404 for a missing asset.
# A plain static server does none of that, and a 200-HTML answer for a
# missing asset can brick clients through the service worker.
cd /opt/cortex/app/client
pm2 start serve.mjs --name cortex-web     # PORT=3000, API_PORT=3001 by default

# Verify both are running
pm2 list
pm2 logs cortex-api --lines 20

# Save process list for auto-restart
pm2 save
pm2 startup  # follow the instructions it prints
```

Verify the server starts without errors. Look for:
```
🔐 Database encryption enabled
🔒 Privacy: email encryption enabled
🔒 Privacy: wave participation encryption enabled
🔒 Privacy: push subscription encryption enabled
🔒 Privacy: crew membership encryption enabled
🔒 Session storage: SQLite, session tracking on, session table readable; production (NODE_ENV is not development or test) rules
```

### Secrets, origins and private addresses (v2.185.9)

A server is a development or test one only when `NODE_ENV` is exactly
`development` or `test`. Everywhere else, including where the line is missing:

- **`JWT_SECRET`** must be set, not be an example from Cortex's own files, and be
  at least 32 characters, or the server doesn't start. Replacing it signs
  everyone out, and Jellyfin and Plex connections have to be made again.
- **The encryption keys** (`EMAIL_ENCRYPTION_KEY`, `WAVE_PARTICIPATION_KEY`,
  `PUSH_SUBSCRIPTION_KEY`, `CREW_MEMBERSHIP_KEY`, `CRAWL_SECRET_KEY`), where set,
  must be 64 hexadecimal characters. This one holds on every server.
- **`ALLOWED_ORIGINS`**, if empty, means this server's own pages only. Set it when
  people reach the server at more than one address.
- **`SEED_DEMO_DATA`** is ignored: the demo accounts have a published password.

The server connects to public addresses only, for everything somebody gave it the
address of: allied servers, Jellyfin and Plex, webhooks, news feeds and push
services. If one of those is on the same machine or network, list it in
`OUTBOUND_ALLOWED_PRIVATE`, as addresses or ranges with an optional port
(`192.168.1.20:8096,192.168.1.21:32400`). Anyone who may add a media server can
then reach what is listed, so name the one address and port. Link-local
addresses, where cloud providers answer with credentials, can't be listed.

The preflight below checks these too, without starting the server.

### Storage and session requirements (batch 2B)

Production requires SQLite storage (`USE_SQLITE=true`) and session tracking
(`SESSION_TRACKING_ENABLED` unset or `true`). The legacy JSON storage and
`SESSION_TRACKING_ENABLED=false` are refused unless `NODE_ENV` is exactly
`development` or `test`; any other value, or none, gets the production rules.
A setting with any value other than `true` or `false` is refused rather than
guessed at. A server that fails these rules exits at start with a `FATAL:`
line naming the setting; under PM2 that shows as a restart loop, and fixing
`server/.env` and restarting is the recovery.

The server reads its settings from the environment PM2 gives it and then from
`server/.env` (dotenv never overrides a variable the process already has). So
a variable set by `ecosystem.config.cjs`, a systemd unit or a shell profile
wins over `.env`.

**Preflight, before restarting onto a release that contains batch 2B.** As the
user that runs Cortex, from the application directory:

```bash
# 1. The rule the server applies, to the values it would see (.env plus this
#    shell's environment, loaded the way the server's dotenv/config loads them,
#    including DOTENV_CONFIG_PATH and DOTENV_CONFIG_OVERRIDE). Prints the
#    result and the names of failing settings, never a value. Exit 0 = PASS.
node tools/check-session-config.mjs /opt/cortex/app/server

# 2. Whether the process manager sets any of the variables itself, or points
#    dotenv elsewhere (prints a count only). If this is not 0, open the file
#    and check those lines by eye: step 1 sees them only when run with the
#    same environment and arguments.
f=/opt/cortex/app/ecosystem.config.cjs
if [ -f "$f" ]; then grep -c -E 'USE_SQLITE|SESSION_TRACKING_ENABLED|ALLOW_INSECURE_JSON_STORAGE|NODE_ENV|DOTENV_CONFIG|dotenv_config' "$f"; else echo "no ecosystem file"; fi
```

If the server is started with a custom settings file (`DOTENV_CONFIG_PATH`,
`DOTENV_CONFIG_OVERRIDE`, or `dotenv_config_…=` arguments), run step 1 with
the same: the variables in its environment, the arguments after the server
directory (batch 2D). It then reads that file, from the server directory, as
the server does, and says that a custom file was used without printing its
path.

Neither command prints secrets or other configuration. Do not paste
`pm2 env`, `printenv` or the `.env` file anywhere to answer this question:
those print every key.

Step 1 does not open the database. After the restart, the server itself
confirms the rest: it refuses to start if the session table is missing or
unreadable, and otherwise logs the `🔒 Session storage:` line above. Check for
it with:

```bash
pm2 logs cortex-api --lines 200 --nostream | grep -F 'Session storage:'
```

---

## 8. Nginx and SSL

### Copy Nginx Config

```bash
sudo cp /opt/cortex/app/landing/nginx.conf /etc/nginx/sites-available/cortex
sudo ln -s /etc/nginx/sites-available/cortex /etc/nginx/sites-enabled/cortex

# Remove default site
sudo rm -f /etc/nginx/sites-enabled/default
```

### Edit for Your Domain

Edit `/etc/nginx/sites-available/cortex` and replace:
- `farhold.com` → your root domain
- `cortex.farhold.com` → your app subdomain
- Landing page `root` path → `/opt/cortex/app/landing`

### Get SSL Certificates

```bash
# Temporarily comment out the SSL server blocks and enable HTTP-only for cert issuance,
# or let certbot handle it:
sudo certbot --nginx -d yourdomain.com -d www.yourdomain.com -d cortex.yourdomain.com

# Auto-renewal is configured automatically by certbot
sudo certbot renew --dry-run
```

### Passing on people's addresses

The server tells people apart by address when it counts new connections, and records addresses in the activity log and the list of signed-in devices. Every `location` that goes to the API, **`/ws` included**, needs:

```nginx
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

The template had it everywhere but `/ws` until v2.185.10; add it if your site file is older. The server takes the address the nearest proxy saw. With more than one proxy in front (a CDN before nginx, say), set `TRUST_PROXY` in `server/.env` to how many there are, or everyone behind the outer one looks the same. One address may open 60 live connections a minute; for a large office or school behind one address, raise `WS_CONNECTIONS_PER_MINUTE`.

### Restarts

On `pm2 restart` the server stops taking requests, tells every app to reconnect, gives what is under way a second to finish and closes the database (v2.185.10). That fits in PM2's default `kill_timeout` of 1.6 seconds. Other supervisors should allow at least two.

### Compressed wave reads

The template compresses the wave and message read responses (`/api/waves`, `/api/waves/<id>` and `/api/waves/<id>/messages|pings`) and nothing else under `/api`. nginx compresses only `text/html` by default, and a page of a wave is tens of KB of JSON, which matters on a phone. Responses carrying session tokens or keys are deliberately left out: compressing a secret next to text an attacker can influence lets the response size leak it (BREACH). If your site file predates v2.117.2, copy that `location ~ ^/api/waves…` block from `landing/nginx.conf` above your `location /api`, keeping your own `proxy_pass` port and headers.

### Test and Reload

```bash
sudo nginx -t
sudo systemctl reload nginx
```

---

## 9. Automated Encrypted Backups

Backups must happen while the LUKS partition is mounted (otherwise there's nothing to back up).

### Create Backup Script

```bash
cat > /opt/cortex/backup.sh <<'SCRIPT'
#!/bin/bash
set -euo pipefail

# Configuration
BACKUP_DIR="/opt/cortex/backups"
APP_DIR="/opt/cortex/app/server"
RETENTION_DAYS=30
DATE=$(date +%Y%m%d-%H%M%S)
BACKUP_FILE="${BACKUP_DIR}/cortex-${DATE}.tar.gz.gpg"
PASSPHRASE_FILE="/root/.cortex-backup-key"

mkdir -p "${BACKUP_DIR}"

# Create encrypted backup
# Includes: database, uploads, .env (contains encryption keys)
tar czf - \
  -C "${APP_DIR}" \
  data/ \
  uploads/ \
  .env \
  | gpg --batch --yes --symmetric \
        --cipher-algo AES256 \
        --passphrase-file "${PASSPHRASE_FILE}" \
        -o "${BACKUP_FILE}"

# Set permissions
chmod 600 "${BACKUP_FILE}"

# Delete backups older than retention period
find "${BACKUP_DIR}" -name "cortex-*.tar.gz.gpg" -mtime +${RETENTION_DAYS} -delete

echo "[$(date)] Backup complete: ${BACKUP_FILE} ($(du -h "${BACKUP_FILE}" | cut -f1))"
SCRIPT

chmod 700 /opt/cortex/backup.sh
```

### Create Backup Passphrase

```bash
# Generate and store the backup encryption passphrase
openssl rand -base64 32 > /root/.cortex-backup-key
chmod 400 /root/.cortex-backup-key
```

Store a copy of this passphrase somewhere safe and offline. Without it, backups cannot be decrypted.

### Schedule with Cron

```bash
# Daily backup at 3 AM
(crontab -l 2>/dev/null; echo "0 3 * * * /opt/cortex/backup.sh >> /var/log/cortex-backup.log 2>&1") | crontab -
```

### Restoring from Backup

```bash
# Decrypt
gpg --batch --passphrase-file /root/.cortex-backup-key \
    --decrypt cortex-20260218-030000.tar.gz.gpg \
    | tar xzf - -C /opt/cortex/app/server/

# Restart server
pm2 restart cortex-api
```

### Taking a release backup

One writer, one destination, and it verifies what it wrote:

```bash
tools/backup-release-db.sh 2.105.6        # -> ~/backups/<node>-pre-2.105.6-<ts>.db
```

It refuses if the disk lacks room, and exits non-zero if the snapshot is missing,
empty, or fails `integrity_check` — so `backup-release-db.sh X && deploy` really
does gate the deploy on a good backup. "A backup exists" and "a backup is
readable" are different claims and only the second is worth anything.

`$HOME/backups` is the canonical location. It was three directories with three
naming schemes (`~/db-backups`, `~/backups`, `~/cortex-backups`) until
2026-09-25, because the rule was honoured by hand with an inline `node -e` typed
fresh each release. That is also how a release once shipped with **no backup at
all**: nested shell quoting swallowed the variables and the failure printed
nothing. A script cannot make that mistake twice.

### Pruning release backups

The scheduled backup above rotates itself. The **pre-release** backups do not —
the standing rule that no migrating release ships without a verified database
backup means every release leaves another snapshot behind, and nothing removes
them.

On 2026-09-25 this filled the production disk. There were ~1.3 GB of snapshots
of the same 30 MB database across three directories with three naming schemes,
the release backup failed `SQLITE_FULL` with 18 MB free, and the deploy aborted.
The deploy aborting was correct; a node that cannot write is not.

```bash
tools/prune-backups.sh                 # show what would go — dry run by default
tools/prune-backups.sh --apply         # delete it
tools/prune-backups.sh --keep 6 --apply
```

It keeps the newest `--keep` snapshots per directory (default 4) and fewer
client bundles, since those rebuild from git in seconds. It will not empty a
directory, will not touch a filename it does not recognise, leaves
`env-pre-*.bak` alone, and orders by modification time rather than by filename —
two timestamp formats are in circulation and mtime is not ambiguous between them.

Run it from cron, and **pass `--keep` explicitly**: the depth is a policy
decision and belongs where an operator can read it, not in a script default that
might move under them.

```bash
(crontab -l 2>/dev/null; echo "30 4 * * 0 \$HOME/cortex/tools/prune-backups.sh --keep 6 --apply >> \$HOME/prune-backups.log 2>&1") | crontab -
```

Pick the depth from the disk, not from a habit. As of 2026-09-25 farhold keeps 6
(≈175 MB of a 978 MB margin) and the second node keeps 10, having 17 GB spare.

**Check `df -h /` before a release** on any node near its ceiling. Retention
buys headroom; it does not replace a disk that is simply too small for the
history it is being asked to hold.

### Offsite Backup

A backup that lives on the node goes down with the node. `tools/offsite-backup.sh` sends an encrypted, verified copy to S3-compatible storage (Backblaze B2 here).

**What goes in it:**
- a consistent snapshot of the live database, verified the same way as a release backup;
- `server/.env`, which holds the field-encryption keys (without them the database cannot be restored);
- `ecosystem.config.cjs`;
- `firebase-service-account.json`, when present.

Uploads are not included. On S3 storage they already live in a bucket.

**Encryption is to a public key.** Generate the keypair somewhere other than the node and copy only the public half there:

```bash
G=$(mktemp -d)
gpg --homedir $G --batch --passphrase '' --quick-gen-key "Cortex offsite backups" ed25519 sign never
FPR=$(gpg --homedir $G --list-keys --with-colons | awk -F: '/^fpr/{print $10; exit}')
gpg --homedir $G --batch --passphrase '' --quick-add-key $FPR cv25519 encr never
gpg --homedir $G --armor --export $FPR > offsite-backup.pub.asc            # goes to the node
gpg --homedir $G --batch --pinentry-mode loopback --passphrase '' \
    --armor --export-secret-keys $FPR > offsite-backup.SECRET.asc         # stays OFF the node
```

The node can then write backups but never read one. Keep the secret key in a password manager as well as on the machine you restore from: lose it and every backup is unreadable.

**Configure** `~/.config/cortex/offsite-backup.env`, `chmod 600` (the script refuses anything looser):

```bash
OFFSITE_S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com
OFFSITE_S3_REGION=us-east-005
OFFSITE_S3_BUCKET=your-backups-bucket
OFFSITE_S3_ACCESS_KEY=…
OFFSITE_S3_SECRET_KEY=…
OFFSITE_RECIPIENT=$HOME/.config/cortex/offsite-backup.pub.asc
OFFSITE_PREFIX=yournode
```

Give the key access to **that bucket only**. The script needs only `writeFiles` (plus `readFiles` for its size check), so a key without `deleteFiles` is better where you can make one.

**Retention is a lifecycle rule on the bucket.** The script never deletes. For 30 days of dailies, set the rule on the prefix to hide after 30 days and delete 1 day after hiding.

**Schedule** it daily:

```bash
(crontab -l 2>/dev/null; echo "15 3 * * * \$HOME/cortex/tools/offsite-backup.sh >> \$HOME/offsite-backup.log 2>&1") | crontab -
```

`~/.offsite-backup-last-ok` holds the time of the last verified upload, for anything that watches.

**Restore:**

```bash
gpg --import offsite-backup.SECRET.asc        # once, on the restore machine
gpg --decrypt yournode-20261016-031500.tar.zst.gpg | zstd -d | tar -x -C restore/
# restore/server/data/farhold.db, restore/server/.env, restore/ecosystem.config.cjs
```

Test a restore after setting this up. A backup nobody has decrypted is a hope, not a backup.

---

## 10. Firewall

```bash
# Install UFW
apt install -y ufw

# Default deny incoming, allow outgoing
ufw default deny incoming
ufw default allow outgoing

# Allow SSH (do this first!)
ufw allow ssh

# Allow HTTP and HTTPS
ufw allow 80/tcp
ufw allow 443/tcp

# Enable firewall
ufw enable
ufw status
```

Do **not** expose ports 3000 or 3001 — nginx proxies all traffic.

---

## 11. Maintenance

### Updating Cortex

```bash
su - cortex
cd /opt/cortex/app

# Back up the database first if the release migrates (the CHANGELOG says
# "Database migration" when it does). See "Taking a release backup" below.
tools/backup-release-db.sh <version>

git pull origin master

# Storage and session settings still meet the production rules (prints no
# values; see "Storage and session requirements" above).
node tools/check-session-config.mjs server

# Rebuild client (atomic: a failed build leaves the old dist in place)
cd client && npm run build

# Restart BOTH. serve.mjs holds index.html in memory, so without restarting
# cortex-web the new build is not served and the app can hang at
# "ESTABLISHING SIGNAL" asking for bundles that no longer exist.
pm2 restart cortex-api cortex-web
pm2 logs cortex-api --lines 20
```

Then check the release from outside:

```bash
curl -s https://<domain>/api/health                     # new version
curl -s https://<domain>/sw.js | grep CACHE_NAME        # cortex-v<new version>
curl -s -o /dev/null -w '%{http_code}\n' https://<domain>/assets/nope.js   # must be 404
```

A small droplet can run out of memory building the client. Either use
`npm run build:inplace`, or build elsewhere and copy `client/dist` over.

### Locking Down (Shutdown)

To lock the encrypted partition before maintenance or shutdown:

```bash
pm2 stop all
sudo umount /opt/cortex
sudo cryptsetup luksClose cortex-data
```

### Monitoring

```bash
pm2 monit           # Real-time process monitoring
pm2 logs            # All logs
pm2 logs cortex-api --lines 50  # Recent API logs
```

### Log Rotation

PM2 handles its own log rotation. For nginx:

```bash
# Already configured by default at /etc/logrotate.d/nginx
```

---

## Security Summary

| Layer | What It Protects | When It Protects |
|-------|-----------------|------------------|
| **UFW firewall** | Network access | Always (only 22, 80, 443 open) |
| **SSH key-only auth** | Server access | Always |
| **HTTPS (Let's Encrypt)** | Data in transit | All client-server communication |
| **LUKS encryption** | All data on disk | When server is off / partition unmounted |
| **SQLCipher** | Database contents | Even if .db file is copied while mounted |
| **E2EE (app-level)** | Message content | Always — server never sees plaintext messages |
| **Privacy encryption keys** | Metadata (emails, participation, etc.) | At rest in database |
| **GPG encrypted backups** | Backup archives | At rest, in transit, on remote storage |

---

*"The black keeps secrets. So do we."*
