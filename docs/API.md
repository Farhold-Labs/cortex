# Cortex REST API Documentation

Version: 2.86.0

## Overview

The Cortex API is a RESTful API that powers the Cortex federated communication platform. All endpoints return JSON responses and require `Content-Type: application/json` headers for requests with body content.

### Terminology (v2.0.0)
- **Ping** = message (formerly "droplet")
- **Thread** = isolated reply chain within a wave (formerly "burst"/"ripple")
- **Crew** = user group (formerly "group")

> **Note:** The API maintains backward compatibility with the old endpoint names (`/api/droplets/*`, `/api/groups/*`) while also supporting new names (`/api/pings/*`, `/api/crews/*`).

**Base URL:** `http://localhost:3001` (development)

**Content-Type:** `application/json`

> **Coverage:** this document describes the most-used endpoints, not all of them. The server currently exposes roughly 320 routes and about half are undocumented here — treat `server/server.js` as authoritative when an endpoint is missing.

## Table of Contents

1. [Authentication](#authentication)
2. [Rate Limiting](#rate-limiting)
3. [Error Responses](#error-responses)
4. [Endpoints](#endpoints)
   - [Authentication](#authentication-endpoints)
   - [Users](#users-endpoints)
   - [Profile](#profile-endpoints)
   - [Contacts](#contacts-endpoints)
   - [Groups/Crews](#groups-endpoints)
   - [Waves](#waves-endpoints)
   - [Messages](#messages-endpoints)
   - [Pings](#pings-endpoints)
   - [Search](#search-endpoint)
   - [GIFs](#gifs-endpoints)
   - [Uploads](#uploads-endpoints)
   - [Embeds](#embeds-endpoints)
   - [Push Notifications](#push-notifications-endpoints)
   - [Moderation](#moderation-endpoints)
   - [Admin](#admin-endpoints)
   - [Reports](#reports-endpoints)
   - [Maintenance](#maintenance-endpoints)
   - [Federation](#federation-endpoints)
   - [Cross-Port Authentication](#cross-port-authentication-endpoints)
   - [Public Portal](#public-portal-endpoints)
   - [Public Event Pages](#public-event-pages-endpoints)
   - [Calendar & Events](#calendar--events-endpoints)
   - [Instance Configuration](#instance-configuration-endpoints)
   - [Invitations](#invitations-endpoints)
   - [Crawl Bar](#crawl-bar-endpoints)
   - [Live broadcasts and recording](#live-broadcasts-v21090-and-recording-v21100)
5. [WebSocket API](#websocket-api)

---

## Authentication

Cortex uses **JWT (JSON Web Tokens)** for authentication. After successful login or registration, you'll receive a token that must be included in subsequent requests.

### Token Format

All authenticated endpoints require an `Authorization` header with a Bearer token:

```
Authorization: Bearer <your-jwt-token>
```

### Token Lifecycle

- **Expiration:** Configurable per login — `24h`, `7d` (default), `30d`, or session-only (client uses `24h` TTL, stores token in `sessionStorage` only)
- **Silent renewal:** `POST /api/auth/renew` — no password required; used automatically by the client when a session is approaching expiry and the user is active. Since v2.185.8 only for a session with no refresh token, and only up to a fixed end counted from when the password was given (see the route). Since batch 2B the session, account and standing are checked again at the moment of issue (after the home-node check for people from other servers), and the new token keeps its predecessor's lineage (`fam`), so signing out or revoking either one reaches both. Since batch 2D the lineage is read from the session row inside the issuing transaction, so two renewals of the same token at once share one lineage and a sign-out ends both replacements
- **Grace-period re-auth:** `POST /api/auth/reauth` — accepts a session token this server signed, up to 1 hour after it expired; requires password; refused for accounts with two-factor authentication, which sign in again (v2.185.3); used for the re-auth overlay instead of a full logout
- **Logout:** `POST /api/auth/logout` — revokes this login server-side (its access session, the other access sessions of its refresh family or renewal lineage, and the family's refresh tokens, in one transaction), closes this login's sockets only, and updates user status to offline. Every answer from the route carries `outcome` (batch 2B):
  - `200 { success: true, revoked: true, outcome: "revoked", access: "revoked", refresh: "revoked" | "none", sessionTracking: true }`: revoked now.
  - `200 { success: true, revoked: true, outcome: "already_revoked", sessionTracking: true }`: the token is genuine and unexpired, its session row is already revoked, and nothing in its family or lineage is still live. A revoked token with no lineage (a legacy or "this session only" token never renewed) can't be checked for successors and gets the ordinary `401`.
  - `200 { success: false, revoked: false, outcome: "unsupported", access: "not-revocable", refresh, sessionTracking: false }`: session tracking is off (development and test only): the refresh family was revoked, the access token stays valid until it expires. Until batch 2B this case answered `revoked: true`.
  - `200 { success: false, revoked: false, outcome: "unsupported", sessionTracking: false }`: the legacy JSON storage (development and test only); nothing was revoked.
  - `503 { code: "LOGOUT_INCOMPLETE", revoked: false, outcome: "failed" }`: revocation failed and nothing changed; retry with the same token.
  - Errors before the route (`401`, `403`, `503 SESSION_CHECK_UNAVAILABLE`) carry no `outcome` and confirm nothing.
  - The web client clears its own credentials whatever the answer. It counts the sign-out as confirmed only for `revoked: true` with `outcome` `revoked` or `already_revoked`, and otherwise tells the person the server did not confirm it (batch 2, tightened in batch 2B). It does not retry.
- **Session check unavailable:** any authenticated request, and the WebSocket `auth` handshake, answer `503 { code: "SESSION_CHECK_UNAVAILABLE" }` (socket: `auth_error` with that code, close `1013`) when the session store can't be read. The request is refused, not admitted; retry later. It is not a sign-out.
- **Sign out other devices:** `POST /api/auth/sessions/revoke-all` and `POST /api/auth/sessions/:id/revoke` (both need step-up) also revoke those devices' refresh tokens, so they cannot refresh back in, and close their sockets.
- **Force logout (moderator and above):** `POST /api/admin/users/:id/force-logout` ends every login the person has (all access sessions and refresh tokens, in one transaction), then closes all their sockets and sets them offline (batch 2B; until then it only set presence). Only someone of lower rank can be forced out (`403` otherwise).
  - `200 { success: true, revoked: true, outcome: "revoked", sessions, refreshTokens }`.
  - `503 { success: false, revoked: false, code: "FORCE_LOGOUT_INCOMPLETE" }`: nothing changed; nothing was disconnected; retry.
  - With session tracking off (development only): `200 { success: false, revoked: false, outcome: "unsupported" }`, refresh tokens revoked and sockets closed, access tokens valid until they expire.
- **Staff password reset and MFA removal (moderator and above):** `POST /api/admin/users/:id/reset-password` and `POST /api/admin/users/:id/disable-mfa` work only on someone of lower rank (`403` otherwise), as the actions above and below do. Both need step-up (`X-Step-Up-Token`; `401 STEP_UP_REQUIRED` without it), as a role change does. An administrator who can't sign in uses the emailed reset, or another administrator lowers their role first.
  - A password reset ends every login the person has, unfinished sign-ins and reset links included, in one transaction with the new password, then closes their sockets. `200 { success: true, revoked, sessions, refreshTokens, temporaryPassword?, emailSent, message }`.
  - `503 { success: false, revoked: false, code: "PASSWORD_RESET_INCOMPLETE" }`: nothing was changed; retry.
  - Removing MFA does not end logins: they were made with the second factor.
- **A password changed during a sign-in:** a sign-in that was still checking the old password answers `401` and issues nothing.
- **Ban, disable and reinstate:** `POST /api/admin/users/:id/ban` (admin), `/disable` (moderator and above), `/reinstate` (admin), and approving an appeal (`POST /api/admin/moderation-appeals/:id/resolve` with `status: "approved"`). A ban or disable ends every login the account has (all access sessions and refresh tokens) in the same transaction as the status change, then closes its sockets. Reinstating makes the person eligible to sign in again and ends any login left from before, so nothing issued before it is usable after it: they sign in again (batch 2C, CORTEX-SEC-010).
  - `200 { success: true, revoked, sessions, refreshTokens, message }`. `revoked` is `false` only with session tracking off (development only).
  - `503 { success: false, revoked: false, code: "MODERATION_INCOMPLETE" }`: the logins could not be ended, so the status was not changed (and an appeal was not resolved); nothing was disconnected; retry.
  - A sign-in or credential issue that finds the account banned or disabled at the moment of issue (the status changed while it was checking the password or MFA code) answers `403` with `ACCOUNT_BANNED` or `ACCOUNT_DISABLED` and issues nothing.
- **Federation node suspend, block, remove or restore (admin):** `PUT`/`DELETE /api/admin/federation/nodes/:id`. A change into or out of `active`, and a removal, end every login of the people whose home is that node in the same transaction (batch 2B). If that fails, nothing changed: `503 { code: "FEDERATION_UPDATE_INCOMPLETE" }`. Since Batch 3C both need step-up (`X-Step-Up-Token`, else 401 `STEP_UP_REQUIRED`), for any change of status or address. So do `POST /api/admin/federation/nodes/:id/handshake` for a node that is `active`, `suspended` or `blocked`, `POST /api/admin/federation/request` to a `suspended` or `blocked` one, and `POST /api/admin/federation/requests/:id/accept` from one that is `active`, `suspended` or `blocked`. A first pairing doesn't. Each of these checks again after waiting on the other server, before it writes: if the node's status, key or address changed meanwhile (another admin blocked or moved it, say), 409 `NODE_CHANGED` and nothing is written; if it now has a standing, step-up is asked for.

### Example Authentication Flow

```bash
# 1. Register or login to get a token
curl -X POST http://localhost:3001/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"handle": "mal", "password": "demo123"}'

# Response:
# {
#   "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
#   "user": { ... }
# }

# 2. Use the token in subsequent requests
curl http://localhost:3001/api/waves \
  -H "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
```

---

## Rate Limiting

Cortex implements rate limiting to prevent abuse. Rate limits are tracked in memory, per IP address or, where the table says so, per account.

### Global Rate Limits

| Endpoint Category | Requests | Window | Configurable Via |
|-------------------|----------|--------|------------------|
| **Login**, per IP address and name | 30 | 15 minutes | `RATE_LIMIT_LOGIN_MAX` |
| **Login**, per IP address, any name (v2.185.7) | 300 | 15 minutes | `RATE_LIMIT_LOGIN_IP_MAX` (default: ten times the above) |
| **Wrong passwords while signed in**, per account (v2.185.7) | 10 | 15 minutes | — |
| **Password checks while signed in**, per account | 30 | 15 minutes | `RATE_LIMIT_LOGIN_MAX` |
| **Registration** | 15 | 1 hour | `RATE_LIMIT_REGISTER_MAX` |
| **General API** | 300 | 1 minute | `RATE_LIMIT_API_MAX` |
| **GIF Search** | 30 | 1 minute | `RATE_LIMIT_GIF_MAX` |
| **oEmbed** | 30 | 1 minute | `RATE_LIMIT_OEMBED_MAX` |

**Wrong passwords while signed in** is one count for every route that asks for the password: `/api/auth/step-up`, `/api/auth/refresh`, `/api/auth/reauth`, `/api/cross-port/approve`, `/api/account/delete`, `/api/auth/mfa/totp/disable`, `/api/auth/mfa/email/disable/request`, `/api/auth/mfa/recovery/email-code`, `/api/auth/mfa/recovery/regenerate` and `/api/profile/password`. Any refused request counts, a successful one doesn't. Over it, each answers `429`; the session goes on, and signing in isn't affected. Wrong passwords at `/api/auth/reauth` and the two recovery code routes count towards the account lock as well.

### Rate Limit Headers

Responses include standard rate limit headers:

```
RateLimit-Limit: 300
RateLimit-Remaining: 299
RateLimit-Reset: 1734567890
```

### Account Lockout

Failed login attempts trigger account lockout:

- **Threshold:** 15 failed attempts (configurable via `LOCKOUT_THRESHOLD`)
- **Duration:** 15 minutes (configurable via `LOCKOUT_DURATION_MINUTES`)
- **Scope:** Per handle/username

---

## Error Responses

All errors follow a consistent JSON format:

```json
{
  "error": "Human-readable error message"
}
```

### Common HTTP Status Codes

| Code | Meaning | Common Causes |
|------|---------|---------------|
| `400` | Bad Request | Missing required fields, invalid input format |
| `401` | Unauthorized | Missing or invalid authentication token |
| `403` | Forbidden | Insufficient permissions for requested action |
| `404` | Not Found | Requested resource doesn't exist |
| `409` | Conflict | Resource already exists (e.g., duplicate handle) |
| `429` | Too Many Requests | Rate limit exceeded or account locked |
| `500` | Internal Server Error | Server-side error (check logs) |

---

## Endpoints

### Authentication Endpoints

#### POST /api/auth/register

Register a new user account.

**Authentication:** Not required

**Rate Limit:** 15 requests per hour

**Request Body:**

```json
{
  "handle": "mal",
  "email": "mal@serenity.ship",
  "password": "demo123",
  "displayName": "Malcolm Reynolds"
}
```

**Validation Rules:**

- `handle`: 3-20 characters, letters/numbers/underscores only
- `email`: Valid email format
- `password`: Min 8 characters, must contain uppercase, lowercase, and number
- `displayName`: Optional, max 50 characters

**Response (201 Created):**

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": {
    "id": "user-550e8400-e29b-41d4-a716-446655440000",
    "handle": "mal",
    "email": "mal@serenity.ship",
    "displayName": "Malcolm Reynolds",
    "avatar": "M",
    "avatarUrl": null,
    "bio": null,
    "nodeName": "Local",
    "status": "online",
    "isAdmin": false,
    "preferences": {
      "theme": "firefly",
      "fontSize": "medium"
    }
  }
}
```

**Errors:**

- `400`: Invalid handle format, invalid email, weak password
- `409`: Handle or email already exists

---

#### POST /api/auth/login

Authenticate an existing user.

**Authentication:** Not required

**Rate Limit:** 30 requests per 15 minutes

**Request Body:**

```json
{
  "handle": "mal",
  "password": "demo123",
  "sessionDuration": "7d"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `handle` | string | Yes | User handle |
| `password` | string | Yes | User password |
| `sessionDuration` | string | No | `24h`, `7d` (default), or `30d`. The client may send `24h` when the user selects "This session only" and stores the token in `sessionStorage` instead of `localStorage`. |

**Response (200 OK):**

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "user": {
    "id": "user-550e8400-e29b-41d4-a716-446655440000",
    "handle": "mal",
    "email": "mal@serenity.ship",
    "displayName": "Malcolm Reynolds",
    "avatar": "M",
    "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
    "bio": "Captain of Serenity",
    "nodeName": "Local",
    "status": "online",
    "isAdmin": true,
    "preferences": {
      "theme": "firefly",
      "fontSize": "medium"
    }
  }
}
```

**Errors:**

- `400`: Missing handle or password
- `401`: Invalid credentials
- `429`: Account locked due to too many failed attempts

---

#### GET /api/auth/me

Get current authenticated user's information.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "id": "user-550e8400-e29b-41d4-a716-446655440000",
  "handle": "mal",
  "email": "mal@serenity.ship",
  "displayName": "Malcolm Reynolds",
  "avatar": "M",
  "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
  "bio": "Captain of Serenity",
  "nodeName": "Local",
  "status": "online",
  "isAdmin": true,
  "preferences": {
    "theme": "firefly",
    "fontSize": "medium"
  }
}
```

---

#### POST /api/auth/logout

Log out the current user (updates status to offline, revokes this login). The
full answer contract is under *Token Lifecycle* above.

**Authentication:** Required (a revoked token whose whole login has ended is answered `already_revoked`)

**Response (200 OK):**

```json
{
  "success": true,
  "revoked": true,
  "outcome": "revoked",
  "access": "revoked",
  "refresh": "revoked",
  "sessionTracking": true
}
```

---

#### Credential handovers (v2.146.1)

Nothing the server hands out in place of something else is retired until the
holder shows the replacement arrived. A lost answer never locks anyone out.

**Refresh tokens.** `POST /api/auth/token/refresh` with `{ refreshToken }` answers
`{ token, refreshToken, sessionExpiresAt, user }`. The new refresh token is
*pending* until the client confirms it, by:

- using the access token from the same answer on any request (it carries `rt`,
  the new refresh token's id), or `POST /api/auth/token/confirm` with it, which
  the web client calls right after storing the tokens; or
- presenting the new refresh token.

If the old token is presented while the new one is pending, the **same** new
token is sent again. Once the new one is confirmed, presenting the old one is
reuse: that login's refresh tokens, access sessions and sockets end with
`401 SESSION_REVOKED`. Other logins (other devices) are not touched. A token
from a login already ended gets `401 SESSION_REVOKED` and ends nothing further.

Since batch 2B the decision is made again after the home-node check (for
people from other servers), from the rows as they are, in the same transaction
as the new tokens: a sign-out, revocation, ban or node suspension that completed
meanwhile gets `401 SESSION_REVOKED` or `403 ACCOUNT_BANNED|ACCOUNT_DISABLED`,
and nothing is issued. If the new access session can't be written the answer is
`503 SESSION_UNAVAILABLE`, nothing is written, and the presented token is not
spent, so a retry works (until batch 2B it answered success with an access
token that did not work).

| Secret | Regenerate | The old one stops working when |
|---|---|---|
| MFA recovery codes | `POST /api/auth/mfa/recovery/regenerate` (`pendingConfirm`) | `POST /api/auth/mfa/recovery/confirm`, or a new code is used to sign in |
| E2EE recovery key | `POST /api/e2ee/recovery/regenerate` or `/setup` over an existing key (`pendingConfirm`) | `POST /api/e2ee/recovery/confirm`. `GET /api/e2ee/recovery` returns the waiting key as `pending` beside the current one |
| E2EE keypair | `POST /api/e2ee/keys/rotate` (`pendingConfirm`) | `POST /api/e2ee/keys/rotate/confirm` (until then nothing changes) |
| Bot API key | `POST /api/admin/bots/:id/regenerate` (`oldKeyActive`) | the bot first uses the new key, or `POST /api/admin/bots/:id/regenerate/confirm` |
| Calendar feed link | `POST /api/user/calendar-feed/regenerate` (`oldLinkActive`) | the new link is first fetched, or `POST /api/user/calendar-feed/confirm` |
| Guest cancel link | sent with each event reminder | never: every link a guest was sent works until the RSVP goes |
| Session (`/api/auth/renew`, `/api/auth/refresh`) | — | the new token is first used; for `/api/auth/refresh`, the whole login it belonged to, refresh token included (v2.185.8) |

**Confirmations name what they confirm (2026-12).** Each waiting replacement has a `revision`.
- **Where it comes from:** the answer that made it (`revision` beside `pendingConfirm` or `oldKeyActive`), and `pending.revision` in `GET /api/e2ee/recovery` and `GET /api/e2ee/identity`.
- **How to confirm:** send `{ revision }` with the confirmation. Only that replacement is put in place, together with anything it carries (an E2EE recovery key's identity wrap), in one transaction.
- **A different or missing `revision`:** nothing changes. That covers a newer replacement made meanwhile, one already confirmed, and an app that sends none.
  - Recovery key, recovery codes and keypair answer 409, with the codes `RECOVERY_STALE`, `RECOVERY_CODES_STALE` and `KEYPAIR_STALE`.
  - A bot key's confirmation answers **200** with `retiredOld: false`, and the old key stays in place. Check that field, not the status.
- **A failed write:** 500, with the current credential and the waiting one both kept.
- **Sign-in with a waiting MFA code, or a bot using its new key:** the code or key itself names its replacement.

#### GET /api/auth/session-check

Whether this sign-in still stands, by the same checks as every authenticated request (2026-12). `200 { ok: true }`; `401 SESSION_REVOKED` / `SESSION_EXPIRED` when it was ended; `401 SESSION_ENDED` (with `ended`: `revoked`, `expired` or `not_found`) when this access token's session row has ended, which ends a login with no refresh token and is confirmed with one refresh otherwise; `401 TOKEN_EXPIRED` when only the access token is old; `403` when the account was moderated; `503` when it can't be told. The app asks when a socket says the session ended, and on screens without a socket.

#### POST /api/auth/refresh

Refresh the current session by issuing a new JWT token. Requires a valid (non-expired) token and the user's password. Creates a new session; the old one is retired when the new token is first used (v2.146.1), not before. Rate-limited.

**Boundary (batch 2D):** because the password is proven again, this issues a new login (a new refresh family when `supportsRefresh` is set), not a renewal in the old login's lineage. Since v2.185.8 the first use of the new token ends the old login, refresh token and all (`repf` claim), as it does after `/api/auth/reauth`. Signing out with the old token before that ends the old login only; the new login is ended by signing out with it, by "Logout all other devices", or by an account-wide revocation (Force Logout, ban or disable). The same-login guarantee of `/api/auth/renew` does not extend to it.

**Authentication:** Required (token must not be expired)

**Request Body:**

```json
{
  "password": "string (required)",
  "sessionDuration": "24h | 7d | 30d (optional, defaults to 7d)"
}
```

**Response (200 OK):**

```json
{
  "token": "eyJhbGc...",
  "sessionDuration": "24h",
  "user": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "handle": "mal",
    "email": "mal@serenity.ship",
    "displayName": "Malcolm Reynolds",
    "avatar": "🚀",
    "avatarUrl": null,
    "bio": null,
    "nodeName": "farhold.com",
    "status": "online",
    "isAdmin": true,
    "role": "admin",
    "preferences": { "theme": "serenity", "fontSize": "medium" }
  }
}
```

**Response (401 Unauthorized):**

```json
{
  "error": "Invalid password"
}
```

*Added in v2.29.0*

---

### Session Management (v1.18.0)

#### GET /api/auth/sessions

List all active sessions for the current user.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "sessions": [
    {
      "id": "sess-550e8400-e29b-41d4-a716-446655440000",
      "deviceInfo": "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:146.0)",
      "ipAddress": "192.168.1.100",
      "createdAt": "2025-12-23T10:00:00.000Z",
      "lastActive": "2025-12-23T15:30:00.000Z",
      "expiresAt": "2025-12-30T10:00:00.000Z",
      "isCurrent": true
    }
  ],
  "enabled": true
}
```

---

#### POST /api/auth/sessions/:id/revoke

Revoke a specific session (cannot revoke current session via this endpoint).

**Authentication:** Required

**URL Parameters:**

- `id` (string, required): Session ID to revoke

**Response (200 OK):**

```json
{
  "success": true
}
```

**Response (400 Bad Request):**

```json
{
  "error": "Use logout to revoke current session"
}
```

---

#### POST /api/auth/sessions/revoke-all

Revoke all sessions except the current one.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true,
  "revokedCount": 3
}
```

---

#### POST /api/auth/renew

Silently renew a session token without requiring a password. Used for auto-renewal when a session is approaching expiry. Preserves the original session duration. The old token keeps working until the new one is first used (v2.146.1).

**What can be renewed (v2.185.8):** only a session with no refresh token behind it; one with a refresh token is extended at `/api/auth/token/refresh` alone. The new token carries `sit`, when the password was given, and never runs past the end counted from it, however often it is renewed: 24 hours for a sign-in for this session only (`so: true`), otherwise the security policy's absolute limit, or its idle limit where there is none.

**Authentication:** Required (valid, non-expired token)

**Rate Limit:** 1 request per 5 minutes per client

**Request Body:** None required

**Response (200 OK):**

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

**Error Responses:**
- `401 TOKEN_EXPIRED` — Token is already expired; use `/api/auth/reauth` instead
- `403 USE_REFRESH_TOKEN`: this session has a refresh token; use `/api/auth/token/refresh` (v2.185.8)
- `403 PASSWORD_REQUIRED`: the session is at its end; `/api/auth/refresh` with the password goes on (v2.185.8)
- `401 SESSION_REVOKED` / `403 ACCOUNT_BANNED|ACCOUNT_DISABLED` — the session was revoked, or the account moderated or its home server withdrawn, before the new token could be issued (checked again at issue, batch 2B)
- `503 SESSION_UNAVAILABLE` — the new session could not be written; nothing was issued; retry

---

#### POST /api/auth/reauth

Re-authenticate after session expiry using a password. Accepts a session token this server signed, up to an hour after it expired (grace period), while its session has not been ended. Wrong passwords count towards the account lock. An account with two-factor authentication gets `401 MFA_REQUIRED` and signs in again; an ended session gets `401 GRACE_EXPIRED` (v2.185.3). Issues a new token with the user's chosen session duration.

**Authentication:** Required (token may be expired within the last hour)

**Request Body:**

```json
{
  "password": "your-password",
  "sessionDuration": "7d"
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `password` | string | Yes | User's current password |
| `sessionDuration` | string | No | `24h`, `7d` (default), or `30d`; session-only logins always renew with `24h` |

**Response (200 OK):**

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

**Error Responses:**
- `401` — Password incorrect
- `403` — Token expired more than 1 hour ago; full login required

---

### Signing in with a second factor (v2.185.4)

`POST /api/auth/login` answers `{ mfaRequired, mfaChallenge, mfaMethods }` for an account with two-factor on. `mfaMethods` holds what is on: `totp`, `email`, `recovery`.

- **`POST /api/auth/mfa/send-email-code`** `{ challengeId }` → `{ challengeId }`, a new one to use from then on. `400 METHOD_OFF` unless emailed codes are on for the account; `429` while it is locked.
- **`POST /api/auth/mfa/verify`** `{ challengeId, method, code }`. `code` is a string. The challenge must come from signing in; one made to change a setting is refused. `400 METHOD_OFF` for a method that isn't on, which isn't counted. A wrong code is `400`; the fifth is `400 CODE_SPENT`, and the password starts again. Wrong codes count towards the account lock (`429`), as wrong passwords do. The lock is the account's, whether it signs in by handle or by email address.

New recovery codes (signed in):

- **`POST /api/auth/mfa/recovery/email-code`** `{ password }` → `{ challengeId }`, and a code by email, for an account with emailed codes on (`400 METHOD_OFF` otherwise).
- **`POST /api/auth/mfa/recovery/regenerate`** `{ password, mfaMethod: 'totp', mfaCode }` or `{ password, mfaMethod: 'email', mfaCode, challengeId }`. A code works once. `400 CODE_SPENT` when it is used up, expired or not made for this. Wrong codes count towards the account lock; new codes clear the count.
- Both: `403 WRONG_PASSWORD`, counted towards the account lock, then `429`.

### Account Management (v1.18.0 GDPR)

#### GET /api/account/export

Download all personal data as JSON (GDPR data export).

**Authentication:** Required, with a step-up proof (`X-Step-Up-Token`, else 401 `STEP_UP_REQUIRED`) since v2.185.10: it holds everything the person wrote, hidden waves included.

**Rate Limit:** 5 requests per hour

**Response (200 OK):**

```json
{
  "exportedAt": "2025-12-23T15:30:00.000Z",
  "user": {
    "id": "user-550e8400-e29b-41d4-a716-446655440000",
    "handle": "mal",
    "email": "mal@serenity.ship",
    "displayName": "Malcolm Reynolds",
    "bio": "Captain of Serenity",
    "createdAt": "2025-01-01T00:00:00.000Z"
  },
  "contacts": [...],
  "pings": [...],
  "waveParticipation": [...],
  "groupMemberships": [...],
  "sessions": [...],
  "activityLog": [...]
}
```

---

#### POST /api/account/delete

Permanently delete account (GDPR right to erasure). Since v2.141.0 this also deletes the account's profile wave and removes its profile picture and profile video files; an admin's `POST /api/admin/users/:id/delete` does the same.

**Authentication:** Required

**Rate Limit:** 5 requests per hour

**Request Body:**

```json
{
  "password": "current_password"
}
```

**Response (200 OK):**

```json
{
  "success": true,
  "message": "Account deleted successfully"
}
```

**Response (400 Bad Request):**

```json
{
  "error": "Cannot delete the only admin account. Transfer admin rights first."
}
```

**Response (401 Unauthorized):**

```json
{
  "error": "Invalid password"
}
```

**Deletion Behavior:**
- Sessions: All revoked
- Pings: Author set to "[Deleted User]" (content preserved)
- Waves created: Transferred to other participant, or deleted if sole participant
- Groups created: Transferred to next admin/member, or deleted if sole member
- Contacts, requests, blocks, mutes: Deleted
- Activity log: User ID set to null (records preserved)

---

### Users Endpoints

#### GET /api/users/search

Search for users by handle or display name.

**Authentication:** Required

**Query Parameters:**

- `q` (string, required): Search query

**Example:**

```bash
curl "http://localhost:3001/api/users/search?q=mal" \
  -H "Authorization: Bearer <token>"
```

**Response (200 OK):**

```json
[
  {
    "id": "user-550e8400-e29b-41d4-a716-446655440000",
    "handle": "mal",
    "displayName": "Malcolm Reynolds",
    "avatar": "M",
    "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
    "status": "online"
  }
]
```

---

#### GET /api/users/:id/profile

Get public profile information for any user.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "id": "user-550e8400-e29b-41d4-a716-446655440000",
  "handle": "mal",
  "displayName": "Malcolm Reynolds",
  "avatar": "M",
  "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
  "bio": "Captain of Serenity",
  "createdAt": "2025-11-15T12:00:00.000Z"
}
```

**Note:** This endpoint only returns public fields. Email, preferences, and other private data are not exposed.

**Someone on another server (v2.185.14):** add `?node=<server name>`. Ids are each server's own, so an id alone means the person here who has it, and only if nobody does, the one on another server known here longest. With `node` it is that server's person or 404, never someone here. The answer has `isRemote: true` and `nodeName`. 400 if `node` isn't a name. With this server's own name, only someone here.

---

### Profile Endpoints

#### PUT /api/profile

Update current user's profile.

**Authentication:** Required

**Request Body:**

```json
{
  "displayName": "Captain Reynolds",
  "avatar": "CR",
  "bio": "Captain of the Firefly-class ship Serenity"
}
```

**Field Limits:**

- `displayName`: Max 50 characters
- `avatar`: Max 2 characters
- `bio`: Max 500 characters (set to `null` to clear)

**Response (200 OK):**

```json
{
  "id": "user-550e8400-e29b-41d4-a716-446655440000",
  "handle": "mal",
  "displayName": "Captain Reynolds",
  "avatar": "CR",
  "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
  "bio": "Captain of the Firefly-class ship Serenity",
  "preferences": {
    "theme": "firefly",
    "fontSize": "medium"
  }
}
```

---

#### POST /api/profile/avatar

Upload a profile avatar image.

**Authentication:** Required

**Content-Type:** `multipart/form-data`

**Request Body:**

- `avatar` (file): Image file (jpg, jpeg, png, gif, webp)
- **Max size:** 10MB (2MB before v2.131.2); resized to 256×256
- **Processing:** Resized to 256×256, converted to webp, EXIF stripped

**Example:**

```bash
curl -X POST http://localhost:3001/api/profile/avatar \
  -H "Authorization: Bearer <token>" \
  -F "avatar=@/path/to/avatar.jpg"
```

**Response (200 OK):**

```json
{
  "success": true,
  "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp"
}
```

**Errors:**

- `400`: No file uploaded, file too large, or invalid file type

---

#### DELETE /api/profile/avatar

Delete current user's profile avatar.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### PUT /api/profile/preferences

Update user preferences (theme, font size, etc.).

**Authentication:** Required

**Request Body:**

```json
{
  "theme": "highContrast",
  "fontSize": "large",
  "colorMode": "default"
}
```

**Valid Values:**

- `theme`: `"firefly"` (default), `"highContrast"`, `"light"`
- `fontSize`: `"small"`, `"medium"`, `"large"`, `"xlarge"`
- `colorMode`: `"default"` (reserved for future use)

**Response (200 OK):**

```json
{
  "theme": "highContrast",
  "fontSize": "large",
  "colorMode": "default"
}
```

---

#### POST /api/profile/password

Change current user's password.

**Authentication:** Required

**Request Body:**

```json
{
  "currentPassword": "oldpass123",
  "newPassword": "newpass123"
}
```

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### POST /api/profile/handle-request

Request a handle (username) change.

**Authentication:** Required

**Request Body:**

```json
{
  "newHandle": "captain_mal"
}
```

**Notes:**

- Handle changes require admin approval
- 30-day cooldown between approved changes
- Old handles reserved for 90 days

**Response (201 Created):**

```json
{
  "id": "hr-550e8400-e29b-41d4-a716-446655440000",
  "userId": "user-550e8400-e29b-41d4-a716-446655440000",
  "oldHandle": "mal",
  "newHandle": "captain_mal",
  "status": "pending",
  "createdAt": "2025-12-09T12:00:00.000Z"
}
```

---

### Contacts Endpoints

#### GET /api/contacts

Get current user's contact list.

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "user-660e8400-e29b-41d4-a716-446655440001",
    "handle": "zoe",
    "displayName": "Zoe Washburne",
    "avatar": "Z",
    "avatarUrl": null,
    "status": "online",
    "addedAt": "2025-11-20T10:00:00.000Z"
  }
]
```

---

#### POST /api/contacts

Add a contact directly (deprecated - use contact requests instead).

**Authentication:** Required

**Request Body:**

```json
{
  "contactId": "user-660e8400-e29b-41d4-a716-446655440001"
}
```

**Response (201 Created):**

```json
{
  "success": true
}
```

---

#### DELETE /api/contacts/:id

Remove a contact.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### POST /api/contacts/request

Send a contact request to another user.

**Authentication:** Required

**Request Body:**

```json
{
  "toUserId": "user-660e8400-e29b-41d4-a716-446655440001",
  "message": "Let's stay in touch!"
}
```

**Response (201 Created):**

```json
{
  "id": "cr-550e8400-e29b-41d4-a716-446655440000",
  "fromUserId": "user-550e8400-e29b-41d4-a716-446655440000",
  "toUserId": "user-660e8400-e29b-41d4-a716-446655440001",
  "message": "Let's stay in touch!",
  "status": "pending",
  "createdAt": "2025-12-09T12:00:00.000Z"
}
```

**WebSocket Event:** Recipient receives `contact_request_received` event

**Errors:**

- `400`: Missing toUserId or already contacts
- `403`: Cannot send request to blocked user

---

#### GET /api/contacts/requests

Get incoming contact requests (pending).

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "cr-550e8400-e29b-41d4-a716-446655440000",
    "fromUserId": "user-770e8400-e29b-41d4-a716-446655440002",
    "fromUserHandle": "wash",
    "fromUserDisplayName": "Hoban Washburne",
    "fromUserAvatar": "W",
    "fromUserAvatarUrl": null,
    "message": "Hey there!",
    "status": "pending",
    "createdAt": "2025-12-09T11:30:00.000Z"
  }
]
```

---

#### GET /api/contacts/requests/sent

Get outgoing contact requests (sent by current user).

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "cr-660e8400-e29b-41d4-a716-446655440003",
    "toUserId": "user-880e8400-e29b-41d4-a716-446655440004",
    "toUserHandle": "kaylee",
    "toUserDisplayName": "Kaylee Frye",
    "message": "Want to connect?",
    "status": "pending",
    "createdAt": "2025-12-09T10:00:00.000Z"
  }
]
```

---

#### POST /api/contacts/requests/:id/accept

Accept a contact request.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** Sender receives `contact_request_accepted` event

**Notes:**

- Creates mutual contact relationship
- Request status updated to "accepted"

---

#### POST /api/contacts/requests/:id/decline

Decline a contact request.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** Sender receives `contact_request_declined` event

---

#### DELETE /api/contacts/requests/:id

Cancel a sent contact request.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** Recipient receives `contact_request_cancelled` event

---

### Groups Endpoints

#### GET /api/groups

Get all groups current user is a member of.

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "group-550e8400-e29b-41d4-a716-446655440000",
    "name": "Serenity Crew",
    "description": "The crew of Firefly",
    "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
    "createdAt": "2025-11-01T10:00:00.000Z",
    "privacy": "private"
  }
]
```

---

#### GET /api/groups/:id

Get details of a specific group.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "id": "group-550e8400-e29b-41d4-a716-446655440000",
  "name": "Serenity Crew",
  "description": "The crew of Firefly",
  "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
  "createdAt": "2025-11-01T10:00:00.000Z",
  "privacy": "private",
  "members": [
    {
      "id": "user-550e8400-e29b-41d4-a716-446655440000",
      "handle": "mal",
      "displayName": "Malcolm Reynolds",
      "avatar": "M",
      "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
      "role": "admin"
    }
  ]
}
```

**Errors:**

- `403`: User is not a member of the group

---

#### POST /api/groups

Create a new group.

**Authentication:** Required

**Request Body:**

```json
{
  "name": "Serenity Crew",
  "description": "The crew of Firefly",
  "privacy": "private"
}
```

**Response (201 Created):**

```json
{
  "id": "group-550e8400-e29b-41d4-a716-446655440000",
  "name": "Serenity Crew",
  "description": "The crew of Firefly",
  "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
  "createdAt": "2025-12-09T12:00:00.000Z",
  "privacy": "private"
}
```

**Notes:**

- Creator is automatically added as admin
- Valid privacy values: `"private"`, `"public"`

---

#### PUT /api/groups/:id

Update group information.

**Authentication:** Required

**Authorization:** Must be group admin

**Request Body:**

```json
{
  "name": "New Group Name",
  "description": "Updated description"
}
```

**Response (200 OK):**

```json
{
  "id": "group-550e8400-e29b-41d4-a716-446655440000",
  "name": "New Group Name",
  "description": "Updated description"
}
```

---

#### DELETE /api/groups/:id

Delete a group.

**Authentication:** Required

**Authorization:** Must be group admin

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### POST /api/groups/:id/members

Add a member to a group (deprecated - use invitations instead).

**Authentication:** Required

**Authorization:** Must be group admin

**Request Body:**

```json
{
  "userId": "user-660e8400-e29b-41d4-a716-446655440001"
}
```

**Response (201 Created):**

```json
{
  "success": true
}
```

---

#### DELETE /api/groups/:id/members/:userId

Remove a member from a group or leave a group.

**Authentication:** Required

**Authorization:** Admin to remove others, any member to remove themselves

**Response (200 OK):**

```json
{
  "success": true
}
```

**Notes:**

- When a user leaves, they lose access to all group waves
- Group participants are automatically cleaned up

---

#### PUT /api/groups/:id/members/:userId

Update a member's role.

**Authentication:** Required

**Authorization:** Must be group admin

**Request Body:**

```json
{
  "role": "admin"
}
```

**Valid Roles:**

- `"member"` - Regular group member
- `"admin"` - Can manage group, invite users, delete waves

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### POST /api/groups/:id/invite

Invite users to a group.

**Authentication:** Required

**Authorization:** Must be group member

**Request Body:**

```json
{
  "userIds": [
    "user-660e8400-e29b-41d4-a716-446655440001",
    "user-770e8400-e29b-41d4-a716-446655440002"
  ],
  "message": "Join our crew!"
}
```

**Response (201 Created):**

```json
{
  "success": true,
  "invitations": [
    {
      "id": "gi-550e8400-e29b-41d4-a716-446655440000",
      "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
      "fromUserId": "user-550e8400-e29b-41d4-a716-446655440000",
      "toUserId": "user-660e8400-e29b-41d4-a716-446655440001",
      "message": "Join our crew!",
      "status": "pending",
      "createdAt": "2025-12-09T12:00:00.000Z"
    }
  ]
}
```

**WebSocket Event:** Recipients receive `group_invitation_received` event

**Errors:**

- `403`: Cannot invite blocked users or users already in group

---

#### GET /api/groups/invitations

Get incoming group invitations (pending).

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "gi-550e8400-e29b-41d4-a716-446655440000",
    "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
    "groupName": "Serenity Crew",
    "fromUserId": "user-550e8400-e29b-41d4-a716-446655440000",
    "fromUserHandle": "mal",
    "fromUserDisplayName": "Malcolm Reynolds",
    "message": "Join our crew!",
    "status": "pending",
    "createdAt": "2025-12-09T11:30:00.000Z"
  }
]
```

---

#### GET /api/groups/:id/invitations/sent

Get outgoing invitations for a specific group.

**Authentication:** Required

**Authorization:** Must be group member

**Response (200 OK):**

```json
[
  {
    "id": "gi-660e8400-e29b-41d4-a716-446655440001",
    "toUserId": "user-880e8400-e29b-41d4-a716-446655440004",
    "toUserHandle": "kaylee",
    "toUserDisplayName": "Kaylee Frye",
    "message": "Join our crew!",
    "status": "pending",
    "createdAt": "2025-12-09T10:00:00.000Z"
  }
]
```

---

#### POST /api/groups/invitations/:id/accept

Accept a group invitation.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** Sender receives `group_invitation_accepted` event

**Notes:**

- User is added to group with "member" role
- Can now access group waves

---

#### POST /api/groups/invitations/:id/decline

Decline a group invitation.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** Sender receives `group_invitation_declined` event

---

#### DELETE /api/groups/invitations/:id

Cancel a sent group invitation.

**Authentication:** Required

**Authorization:** Must be invitation sender

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** Recipient receives `group_invitation_cancelled` event

---

### Waves Endpoints

Waves are conversation threads that can be private, group-based, cross-server, or public.

#### GET /api/waves

Get all waves for current user.

**Authentication:** Required

**Query Parameters:**

- `archived` (boolean): Include archived waves if `"true"`

**Response (200 OK):**

```json
[
  {
    "id": "wave-550e8400-e29b-41d4-a716-446655440000",
    "title": "Mission Planning",
    "privacy": "group",
    "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
    "groupName": "Serenity Crew",
    "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
    "createdAt": "2025-12-01T10:00:00.000Z",
    "creator_name": "Malcolm Reynolds",
    "creator_handle": "mal",
    "message_count": 42,
    "last_message_at": "2025-12-09T11:45:00.000Z",
    "archived": false,
    "unread_count": 3
  }
]
```

---

#### GET /api/waves/:id

Get full details of a specific wave, including messages and participants.

**Authentication:** Required

**Authorization:** Must have access to wave (participant or group member)

**Query Parameters:**

- `limit` (integer): Number of messages to return (default: 50, max: 100)

**Response (200 OK):**

```json
{
  "id": "wave-550e8400-e29b-41d4-a716-446655440000",
  "title": "Mission Planning",
  "privacy": "group",
  "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
  "group_name": "Serenity Crew",
  "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
  "createdAt": "2025-12-01T10:00:00.000Z",
  "creator_name": "Malcolm Reynolds",
  "creator_handle": "mal",
  "can_edit": true,
  "participants": [
    {
      "id": "user-550e8400-e29b-41d4-a716-446655440000",
      "handle": "mal",
      "displayName": "Malcolm Reynolds",
      "avatar": "M",
      "avatarUrl": "/uploads/avatars/user-550e8400-1734567890.webp",
      "archived": false
    }
  ],
  "messages": [
    {
      "id": "msg-550e8400-e29b-41d4-a716-446655440000",
      "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
      "authorId": "user-550e8400-e29b-41d4-a716-446655440000",
      "sender_name": "Malcolm Reynolds",
      "sender_handle": "mal",
      "sender_avatar": "M",
      "sender_avatar_url": "/uploads/avatars/user-550e8400-1734567890.webp",
      "content": "We have a job to do.",
      "parent_id": null,
      "created_at": "2025-12-09T10:00:00.000Z",
      "edited_at": null,
      "reactions": [],
      "readBy": ["user-550e8400-e29b-41d4-a716-446655440000"],
      "children": []
    }
  ],
  "all_messages": [],
  "total_messages": 42,
  "hasMoreMessages": false
}
```

**Notes:**

- `messages` are returned as a tree structure with `children` arrays
- `all_messages` contains flat list of messages
- Initial load is limited; use `/api/waves/:id/messages` for pagination

---

#### GET /api/waves/:id/messages

Load older messages for a wave (pagination).

**Authentication:** Required

**Authorization:** Must have access to wave

**Query Parameters:**

- `limit` (integer): Number of messages to return (default: 50, max: 100)
- `before` (string): Message ID to load messages before

**Response (200 OK):**

```json
{
  "messages": [
    {
      "id": "msg-660e8400-e29b-41d4-a716-446655440001",
      "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
      "authorId": "user-660e8400-e29b-41d4-a716-446655440001",
      "sender_name": "Zoe Washburne",
      "content": "Ready when you are, sir.",
      "parent_id": null,
      "created_at": "2025-12-09T09:30:00.000Z"
    }
  ],
  "hasMore": true,
  "total": 42
}
```

---

#### POST /api/waves/reserve-id

An id for a wave you are about to create (v2.153.1), so an encrypted wave's keys can be bound to it before it exists. Nothing is stored: the reservation is signed for you and lasts 10 minutes.

**Authentication:** Required

**Response:** `{ "waveId": "wave-…", "reservation": "<expiry>.<signature>", "expiresAt": "…" }`

#### POST /api/waves

Create a new wave.

**Authentication:** Required

**Request Body:**

```json
{
  "title": "New Mission",
  "privacy": "group",
  "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
  "participants": [
    "user-660e8400-e29b-41d4-a716-446655440001"
  ]
}
```

**Privacy Levels:**

- `"private"` - Only specified participants (◉)
- `"group"` - All group members (requires `groupId`) (◈)
- `"crossServer"` - Cross-server federation (◇)
- `"public"` - Visible to all users (○)

**Encrypted waves:** `encrypted: true` with `keyDistribution` (`[{ userId, encryptedWaveKey, senderPublicKey, format }]`, `userId` null for the creator). Keys are stored only for the wave's people (a crew wave's whole crew) and those invited; one for someone refused is dropped (v2.153.1). To bind the keys to the wave (format 2), first reserve its id and send `waveId` and `waveIdReservation` with the request: `400 INVALID_WAVE_RESERVATION` unless the server signed that id for you in the last 10 minutes, `409 WAVE_ID_USED` if a wave already has it.

**Response (201 Created):**

```json
{
  "id": "wave-770e8400-e29b-41d4-a716-446655440002",
  "title": "New Mission",
  "privacy": "group",
  "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
  "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
  "createdAt": "2025-12-09T12:00:00.000Z",
  "creator_name": "Malcolm Reynolds",
  "creator_handle": "mal",
  "participants": [],
  "message_count": 0
}
```

**WebSocket Event:** `wave_created` broadcast to participants

**Errors:**

- `400`: Missing title or invalid privacy
- `403`: Not a group member for group waves

---

#### PUT /api/waves/:id

Update wave title or privacy.

**Authentication:** Required

**Authorization:** Must be wave creator

**Request Body:**

```json
{
  "title": "Updated Mission Plan",
  "privacy": "private",
  "groupId": null
}
```

**Response (200 OK):**

```json
{
  "id": "wave-550e8400-e29b-41d4-a716-446655440000",
  "title": "Updated Mission Plan",
  "privacy": "private"
}
```

**WebSocket Event:** `wave_updated` broadcast to participants

---

#### POST /api/waves/:id/archive

Archive or unarchive a wave (per-user).

**Authentication:** Required

**Request Body:**

```json
{
  "archived": true
}
```

**Response (200 OK):**

```json
{
  "success": true,
  "archived": true
}
```

**Notes:**

- Archiving is per-user and doesn't affect other participants
- Archived waves are hidden by default in wave list

---

#### POST /api/waves/:id/read

Mark all messages in a wave as read.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**Notes:**

- Updates `readBy` array for all messages in the wave
- Resets unread count to 0

---

#### DELETE /api/waves/:id

Delete a wave and all its messages.

**Authentication:** Required

**Authorization:** Must be wave creator

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** `wave_deleted` broadcast to all participants

**Notes:**

- Cascade deletes all messages, message history, and participant records
- Participants are redirected if currently viewing the wave

---

### Wave invitations (v2.130.0)

Outside Communities, putting someone into a wave needs their consent. Creating a
wave with `participants`, or `POST /api/waves/:id/participants`, sends each
person an **invitation**; only accepting it makes them a participant. Inside a
Community channel, members who can see the channel are added directly (joining
the Community was the consent) and anyone else is refused. Someone who has
turned on `autoAcceptContactInvites` and has the inviter in their contacts is
added directly. Blocks are honoured in both directions.

- **`POST /api/waves`** now returns `invited` and `refused` (user id arrays) alongside the wave. Refusals give no reason.
- **`POST /api/waves/:id/participants`** `{ userId }` → `200 { added: true }`, `202 { invited: true }`, or `403 { code: "CANNOT_ADD" }` (blocked, not in the Community, or no such person, deliberately indistinguishable). Rate limited (`RATE_LIMIT_INVITE_MAX`, default 120/hour/person).
- **`GET /api/waves/:id`** includes `invited: [{ invitationId, id, handle, name, avatar, invitedBy, createdAt }]` for participants.
- **`GET /api/wave-invitations`** → `{ invitations: [{ id, waveId, waveTitle, encrypted, invitedBy, members, memberCount, createdAt, expiresAt }] }`. No messages, files or previews.
- **`POST /api/wave-invitations/:id/accept`** → `{ wave }`; re-checks blocks and the channel at acceptance.
- **`POST /api/wave-invitations/:id/decline`** `{ block?: boolean }`. The inviter is not told whether it was a block.
- **`DELETE /api/wave-invitations/:id`**: withdraw, by the inviter or the wave's owner or admins.
- **`PUT /api/waves/:id/roles/:userId`** refuses someone who cannot already see the wave (`400 NOT_IN_WAVE`).
- **`PUT /api/communities/:id/channels/:channelId/waves/:waveId`** (filing) refuses a wave with anyone in it who cannot see the channel (`409 OUTSIDERS_IN_WAVE`, with a `count`).
- **`POST /api/groups/:id/members`** sends a group invitation instead of adding (`202 { invited: true }`).

Invitations expire after 30 days. WebSocket: `wave_invitations_changed` (to the invitee, and `{ waveId }` to the wave). Notification type `wave_invitation`, with no wave id or preview.

### Groups that make themselves (v2.132.0)

A group wave is a crew wave (`privacy: 'group'`, `groupId`): everyone in the group can open it, and joining it means joining the group.

- **`POST /api/waves`** with `privacy: 'private'`, no `channelId`, no federated participants and two or more other people creates a group with the wave (the creator its admin) and returns `privacy: 'group'` and `group`. Everyone else is invited as before.
- **`group`** on wave responses (create, `GET /api/waves/:id`): `{ id, name, autoNamed, waveCount }`. `crew_name` on wave lists carries the same name.
- **Names.** A group with `autoNamed: true` has no stored name; `name` is worked out from its members (in the order they joined) and people invited to its waves: "A & B", "A, B & C", "A, B, C & D", then "A, B, C +N". `GET /api/groups` adds `autoNamed` and `waveCount`.
- **`PUT /api/groups/:id`** `{ name }` by any member renames it (`autoNamed` becomes false); `{ autoNamed: true }` hands the name back to its people. `description` remains admin-only (403 for a member).
- **`POST /api/waves/:id/participants`** `{ userId, scope? }`: for a private wave whose people (participants and pending invitations) are exactly two, the wave first becomes a group of its participants. For a group wave whose group has more than one wave, `scope` is required: without it `409 { code: "GROUP_SCOPE_REQUIRED", waveCount, groupName }`. `scope: "group"` invites to the group (accepting reaches every wave of it); `scope: "wave"` first moves this wave into a copy of the group (same people and roles) and invites to that. Any member of a group wave's group may add.
- **`DELETE /api/waves/:id/participants/:userId?scope=`**: for a group wave, removes the person from the group (`scope: "group"`, or the only wave) or moves this wave into a copy of the group without them (`scope: "wave"`). The group's admins may remove people as well as the wave's creator. Returns `{ scope }`.
- **`POST /api/waves/:id/group`**: the wave's group, making one from a private wave's participants (outside Communities, on this server, two or more people) → `{ groupId, group }`. Nobody gains or loses access to the wave.
- **`GET /api/wave-invitations`**: an invitation to a group wave carries `group: { name, waveCount }` and the group's members.

### Community wave report (v2.131.0)

Read-only. Which waves filed in a Community's channels include people who cannot see the channel (wave-access phase 2). Public waves are not counted: in a channel they already follow the channel. A wave's people are its participants plus, for a crew wave, the whole crew. Neither answer names or identifies the people outside.

- **`GET /api/communities/:id/wave-report`**, `community.manage` (owner and admins; 403 for other members, 404 for someone who cannot see the Community) → `{ community: { id, name }, scanned, waves: [{ id, title, canOpen, kind, crewName, channelId, channelName, people, outsiders }], totals: { waves, outsiders } }`. `scanned` is the number of non-public waves filed. `title` and `crewName` are null unless the caller can open the wave. `kind` is `private`, `crew` or `crossServer`. `totals.outsiders` counts distinct people.
- **`GET /api/admin/communities/wave-report`**, node admin → `{ communities: [{ id, name, status, visibility, channelWaves, affectedWaves, crewWaves, outsiders }], totals: { communities, waves, outsiders } }`, sorted by `affectedWaves`. No titles.

Also in v2.131.0: `POST /api/groups/:id/invite` lists a person in `errors` ("Cannot invite this user"), `POST /api/groups/:id/members` answers 403, and `POST /api/groups/invitations/:id/accept` answers 403, when the crew has a wave filed in a Community channel that person cannot see. Filing (`PUT …/channels/:channelId/waves/:waveId`) counts a crew wave's whole crew for `OUTSIDERS_IN_WAVE`.

Since v2.134.0 the report lists only waves waiting for review (`reviewState: 'needs_review'`); `scanned` still counts every non-public wave filed.

### Who can see a Community wave (v2.134.0)

Wave-access phase 4. A wave in a Community channel is **open to the channel** (public: whoever can see the channel) or **narrowed**: only the people and Community roles named in it, the crew of a crew wave, and the Community's owners and admins (whoever holds `community.manage`), all of whom must be able to see the channel. Roles are live. Participant rows never count. One rule decides it everywhere: `db.channelWaveVisible()`.

- **Waves on responses** carry `reviewState` (`'needs_review'` or null) on `GET /api/waves/:id` and the wave lists.
- **`GET /api/waves/:id/audience`**, anyone who can read the wave → `{ mode, communityId, channelId, channelName, canEdit, users?, roles?, crew? }`. `mode` is `channel`, `only`, `review` (waiting for the owner; keeps its old access) or `federated`. For `only`: `users: [{ id, handle, name, avatar, avatarUrl }]`, `roles: [{ id, name }]`, and for a crew wave `crew: { id, name, memberIds }`. 400 `NOT_IN_COMMUNITY` outside a Community.
- **`PUT /api/waves/:id/audience`**, `community.manage` only (403 `NARROWED_WAVE` otherwise) → the new view. `{ mode: 'channel' }` makes it public to the channel and clears the names. `{ mode: 'only', userIds, roleIds }` makes it private to exactly those (a crew wave stops following its crew), plus the caller. Anyone who cannot see the channel, or does not exist, is refused with the same `400 CANNOT_NAME`; an unknown role `400 UNKNOWN_ROLE`. 409 `NEEDS_REVIEW` for a wave in review, `CROSS_SERVER` for a Verse-Wide one. People who lose it get `removed_from_wave`; people named get `added_to_wave`.
- **`POST /api/waves`** with a `channelId` and any `privacy` but `public` → 403 `NARROWING_NOT_ALLOWED` unless the caller holds `community.manage`. A narrowed wave names its creator, and the people it was started with as they are added.
- **`PUT /api/communities/:id/channels/:channelId/waves/:waveId`** (filing): a non-public wave needs `community.manage` (403 `NARROWING_NOT_ALLOWED`); its participants and creator are named as it arrives, so nobody in it loses it. A Verse-Wide wave cannot be filed (409 `CROSS_SERVER`). Filing a wave in review into a channel all its people can see settles the review.
- **Filing and unfiling need you to be able to read the wave** (v2.185.5; 403 otherwise, server staff included). Putting it in a Community is for its owner (403 `OWNER_ONLY`), or for server moderators and admins if the wave is public. Moving it between channels of the same Community takes `channel.move_wave` in both. A wave in another Community has to be taken out of it first (409 `IN_OTHER_COMMUNITY`).
- **`DELETE …/channels/:channelId/waves/:waveId`** (unfiling) a narrowed wave: its named people who could see it keep participant rows; every other row is removed, including those of admins who only opened it, and everyone who loses it gets `removed_from_wave`.
- **`POST /api/waves/:id/participants`** on a narrowed wave: `community.manage` only; names the person (they must see the channel). **`DELETE /api/waves/:id/participants/:userId`** on a narrowed wave: yourself, or anyone by `community.manage`; removes the name. Returns `stillSees` (true if a role or being an admin still admits them).
- **`PUT /api/waves/:id`** on a Community channel wave: changing `privacy`, or a crew wave's `groupId`, → 409 `USE_AUDIENCE`.
- **`POST /api/waves/:id/invite-federated`** on a Community channel wave → 409 `IN_COMMUNITY`.

### Verse-Wide audience (v2.136.1)

- **`POST /api/waves/:id/broadcast`** `{ everyone: true|false }`, instance admins only (403 `BROADCAST_ADMIN_ONLY`), on a wave they can read (403 `NOT_IN_WAVE`, v2.185.5; `/rebroadcast` too). `true` makes the wave a broadcast: Verse-Wide, `federationAudience: 'everyone'`, sent to every allied server, readable by every account here and there. `false` keeps it to its people, and tells the servers that have it. 400 `NOT_ORIGIN` on another server's copy, `ENCRYPTED` for an end-to-end encrypted wave; 409 `IN_COMMUNITY`. → `{ wave, everyone, delivered, attempted }`. Since v2.185.8, a server with nobody listed in the wave is then out of it; it is told by a `wave_broadcast` with `audience: 'people'`, `ended: true` and no people or pings. `PUT /api/waves/:id` changing a broadcast's `privacy` does the same.
- **`PUT /api/waves/:id`** with `privacy: 'crossServer'` (making a wave Verse-Wide) is a broadcast, so admins only (403 `BROADCAST_ADMIN_ONLY`). An encrypted wave is refused (400 `ENCRYPTED`, v2.185.8).
- **`PUT /api/waves/:id`** changing `privacy` or `groupId` is for the wave's owner (403 `OWNER_ONLY`, v2.185.4). Server moderators and admins may too, on a wave they can read, but not to `group`. Sending the current values is not a change.
- **Owner, admin and moderator of a wave** mean someone who can still read it (v2.185.4): its creator, or an appointment, counts for nothing after leaving, a removal or a ban. An appointment ends then, and when a change to the wave's audience shuts the person out. The maker of a wave's event runs it on the same terms. `GET /api/waves/:id/roles` marks staff who can't read the wave `inactive: true`.
- Waves carry `federationAudience` (`'everyone'`, `'people'` or null for a wave that is not Verse-Wide). Federation `wave_broadcast` payloads carry `audience`; a receiver makes no copy from `'people'`.
### Groups and travellers (v2.138.0)

- **`GET /api/waves/:id`** → `travellers: [{ address: 'h@server', handle, nodeName, displayName, avatar, joinedAt }]` on the wave's own server, for its people (same rule as `invited`).
- **`DELETE /api/waves/:id/travellers/:address`**, the owner, a wave admin or a group admin → `{ success, removed, remainingThere, pending?, reason? }`. Someone listed is removed whatever their server says (v2.185.8): if it can't be reached, answers with an error, is out of date or no longer allied, the answer has `pending: true` and `reason`, and it is told by an inbox message once it can be. For someone not listed that is still 409 `NOT_ALLIED` / `NODE_OUTDATED` or 502 `NODE_UNREACHABLE`. Once nobody of a server is listed, the wave is no longer sent there, whatever number it reports (for a broadcast, at `remainingThere: 0`).
- **Inbox `wave_member_removed`** (v2.185.8) `{ originWaveId, handle, membershipNumber? }`, from the wave's server: the same as `POST /api/federation/wave-members/remove`, for a removal made while this server couldn't be asked. Without a `membershipNumber` it is ignored for someone who has accepted a numbered invitation since.
- **Inbox `new_ping`, on the wave's own server** (v2.185.8): taken only from an author the wave lists on the sending server (by user id, or by handle where no id is on record). Nobody is listed by posting any more, except in a broadcast.
- **`DELETE /api/waves/:id/participants/:userId`** on a copy of a wave from another server: only yourself (403 `NOT_ORIGIN` otherwise); the wave's server is told (inbox `wave_member_left { originWaveId, handle, remaining, membershipsThrough? }`; since Batch 3B `membershipsThrough` ends every membership this server made for them in that wave up to then, by number. A leave that doesn't cover the current membership's number changes nothing, and the wave's server answers it with inbox `wave_membership_floor { originWaveId, handle, membershipNumber }`: the person's server counts on from that number and, if they are no longer in the copy, have no acceptance on its way and hold no invitation with that number, leaves again above it (review round 12: a restored database whose numbers fell behind); the highest number a leave ended is remembered per person, so an acceptance numbered no higher, arriving after, lists nobody. The leave also ends, on the person's server, any acceptance numbered no higher whose answer arrives after it: `POST /api/wave-invitations/finv-…/accept` then gets 410 `INVITATION_GONE`, `removed: true`), and a copy nobody is in is deleted. Membership numbers are positive integers up to 2^52; a `membershipsThrough` that is there but not one is refused (round 13). The person's server keeps a number from `wave_membership_floor` until it is settled: once an acceptance of theirs on its way ends, and by a sweep every 10 minutes (round 13). Only an invitation not yet expired puts it off, and it is cleared only once the corrected leave is queued: while the wave's server is blocked or unpaired it is kept, and the leave goes when it is allowed again (round 14). With no number left for them in that wave, `POST /api/wave-invitations/finv-…/accept` gets 409 `MEMBERSHIP_NUMBERS_EXHAUSTED` and nothing is sent.
- **Federation, `POST /api/federation/wave-members/remove`** (signed) `{ originWaveId, handle, membershipNumber? }`, from the wave's server only → `{ ok, removed, remaining, endedThrough?, superseded? }`; without a copy and without `membershipNumber`, 404 `NO_COPY` (as from anyone else). Since Batch 3B `membershipNumber` names the membership removed (made by their server with the acceptance, `membershipId` and `membershipNumber` in `POST /api/federation/wave-invitations/answer`); their server remembers the highest number removed, counts on from it, and an acceptance numbered no higher, answered after it, changes nothing there (`POST /api/wave-invitations/finv-…/accept` → 410 `INVITATION_GONE`, `removed: true`). When a newer acceptance of theirs is on its way or was accepted by the wave's server, it is answered `{ ok, removed: false, superseded: true, remaining }`. Otherwise their server takes them out if they are in its copy, and answers `endedThrough`: every membership it made for them up to then has ended (also without a copy: their first acceptance, not answered yet). The wave's server removes its current membership only if it is the one named or numbered no higher. A `membershipNumber` that is present but malformed gets 400 `BAD_MEMBERSHIP_NUMBER`. **`DELETE /api/waves/:id/travellers/:address`** then returns 409 `MEMBERSHIP_CHANGED`, as it does when a newer membership committed here meanwhile.
- **`POST /api/federation/wave-invitations/answer`** takes `user: { id, displayName, avatar }` with an acceptance, and since Batch 3B `membershipId` and `membershipNumber` (a positive integer; an acceptance is numbered only with both).
- **End-to-end encryption on one server (v2.143.0).**
  - `POST /api/pings` and `PUT /api/pings/:id` in an encrypted wave (`encrypted` 1, or 2 while older pings are being migrated) need `encrypted: true`, a 12-byte base64 `nonce`, base64 `content` and a `keyVersion` that exists; otherwise 400 `ENCRYPTION_REQUIRED`.
  - `GET /api/waves/:id` adds `rekeyNeeded` (someone holding the current key is no longer in the wave, or a holder's account was deleted) and `canRotateKey` (owner, admin or moderator of the wave, who can read it).
  - `POST /api/waves/:id/key/rotate` `{ keyDistribution: [{ userId|null, encryptedWaveKey, senderPublicKey }] }`: wave owner, admins and moderators only (403 `NOT_WAVE_STAFF`). It must include the caller and only members who have keys (409 `KEY_MEMBERS_CHANGED`); since Batch 3C it may leave members out, and a key request is opened for each one left out. It must be wrapped with the caller's registered key (400 `SENDER_KEY_MISMATCH`). → `{ newKeyVersion }`, and `wave_key_rotated` to the wave.
  - `GET /api/e2ee/rekey-needed` → `{ waves: [{ id }] }`: waves this person should give a new key to. A `wave_rekey_needed` push `{ waveId }` goes to them when someone leaves.
  - `POST /api/waves/:id/key/distribute`: only by someone who holds the current version (403 `KEY_NOT_HELD`, v2.185.11), only to a member (403 `NOT_A_MEMBER`), once per key version (409 `KEY_EXISTS`), with the caller's own key (400 `SENDER_KEY_MISMATCH`). `/key-grant` checks the sender key too. A `wave_key_request` push carries `requesterId`; devices look the key up with `GET /api/e2ee/keys/user/:id` and ignore `requesterPublicKey`.
  - **Older versions (v2.145.4).** `POST /api/waves/:id/key-request` asks for every version of the key the caller lacks that someone in the wave holds, not only the current one; it answers `{ requestId, versions }`, and 400 only when nothing is missing. The `wave_key_request` push carries `versions` and goes to everyone in the wave. `POST /api/waves/:id/key-grant` takes `keys: [{ keyVersion, encryptedWaveKey }]` (or `encryptedWaveKey` alone for the current version, as before). Each version is stored only if the granter holds it, is not above the current version, and the requester has no key for it yet; a requester no longer in the wave → 403 `NOT_A_MEMBER`. → `{ success, stored }`. The request is settled once nothing is missing. `GET /api/e2ee/key-requests` (v2.145.5) → `{ requests: [{ requestId, waveId, requesterId, versions }] }`: requests still open in waves where the caller holds a key, from people still in them, with the versions the caller can give; devices answer them on unlock, on reconnect and every ten minutes.
  - **A copy that won't open (v2.185.12,** `docs/federated-e2ee/03-unreadable-keys.md`**).** Only for the caller's own keys; 403 when they can't read the wave, 400 when it isn't encrypted.
    - `POST /api/waves/:id/key/unreadable { publicKey, keys: [{ keyVersion, encryptedWaveKey }], readable? }` → `{ success, reported }`, or `{ success, withdrawn }` with `readable: true`. Only a copy that is still the one named counts. 409 `KEYS_CHANGED` unless `publicKey` is the caller's current key. A reported version is one the caller lacks: `/key-request` asks for it, and `/key-grant` (or a grant from another server) puts a copy beside it, format 2 only, one per giver, at most five waiting per version. `stored` counts those too. The caller can't give a version they reported.
    - `GET /api/waves/:id/key-offers` → `{ offers: [{ id, keyVersion, encryptedWaveKey, senderPublicKey, format, senderUserId, senderNode, state, giverMayRenew }], samples: { [keyVersion]: [{ authorId, authorNode, content, nonce, format }] }, originWaveId }`. Asks for a hidden wave's PIN.
    - `POST /api/waves/:id/key-offers/:offerId { accept, later? }` → accepted, it takes the reported copy's place, which is kept; 404 `OFFER_GONE` if it isn't open to the caller. Saying so twice is fine. Otherwise it is refused, or set aside to try again with `later`: `tried` (it opens nothing in the wave) or `unchecked` (its sender can't be checked just now). One that is `tried` never goes back to `unchecked`. `{ first }` says whether this was the first look at it. Its giver may offer again after a day.
    - `GET /api/e2ee/keys/remote` takes `fresh=1`: ask that server now, at most every 10 seconds a person, and 30 times a minute for each caller and server. Beyond that the answer is what is already known. `confirmed` says that it answered this request.
    - `GET /api/waves/:id/key` and `/keys/all` add `reported`. `GET /api/e2ee/key-requests` leaves out versions the caller reported, or has offered already. In `POST /api/e2ee/keys/replace`, a `drop` entry may carry `was`, the copy that was tried; 409 `WAVE_KEYS_CHANGED` if another has taken its place.
  - `GET /api/waves/:id/participants/keys` lists everyone in the wave (crew, narrowed audience), with `publicKey` or `null`.
  - `GET /api/e2ee/key-records` → `{ encryptedData, nonce, version }` (`version` 0 and nulls if none). `PUT` `{ encryptedData, nonce, expectedVersion }` saves only over the version read (409 `KEY_RECORDS_STALE` with the stored record, to merge). The record is encrypted on the device; the server never reads it.
  - `POST /api/waves/:id/encrypt-pings` changes only plain pings of that wave.
  - `POST /api/waves/:id/decrypt` `{ pings: [{ id, content }] }` takes a wave's encryption off for good. Since v2.185.9 it is the owner's only (403), on the wave's own server (409 `NOT_ORIGIN`), and not with people on other servers in it (409 `DECRYPT_SHARED`). `pings` must hold the text of every encrypted ping in the wave; ids from elsewhere are ignored. If any is left out, or table sheets or documents are sealed with the wave's key, it answers 409 `DECRYPT_INCOMPLETE` (with `missing`, how many) and nothing changes.
- **Encryption format (v2.149.0, `docs/federated-e2ee/` phase 1).** Pings and wrapped wave keys carry `format`: 1 for everything written so far, 2 for one bound to its place (a ping to its wave and author, a wrapped key to its wave, version and recipient; details in `client/crypto.js`). Devices read format 2 from this release; none writes it yet.
  - `POST /api/pings`, `PUT /api/pings/:id` take `format` (1 or 2; absent is 1; anything else 400 `ENCRYPTION_REQUIRED`). An edit records the format it was sent with. Every ping payload, including `GET /api/pings/:pingId` (which adds `authorId`), returns `format`.
  - `/key/distribute`, `/key-grant` (per key, or top level with `encryptedWaveKey`), `/key/rotate` (per entry), `POST /api/waves` and `/encrypt` (per `keyDistribution` entry) take `format`; anything but 1 or 2 is 400. `GET /api/waves/:id/key` and `/keys/all` return it.
  - `GET /api/e2ee/status` adds `userId` and `nodeName`: a person's address in a format-2 seal is `<user id>@<server name>`.
- **Identity keys (v2.150.0, `docs/federated-e2ee/02-identity-keys.md`).** A person's fingerprint is their identity key's (ECDSA P-384). It signs a statement, `"cortex-keys-v1" ‖ user id ‖ seq ‖ encryption key ‖ signing key ‖ issuedAt` (‖ one 0x00 byte, keys base64 SPKI, signature P-384/SHA-384 as r‖s), and the server stores a statement only if it checks, is for the caller, names their current (or new) encryption key and has the next seq; otherwise 400 `BAD_STATEMENT` or 409 `STATEMENT_STALE`.
  - `GET /api/e2ee/keys/user/:id` adds `identityKey` (or null) and `statement: { seq, encryptionKey, signingKey, issuedAt, signature }` (the latest, as stored). `GET /api/e2ee/keys/user/:id/statements` → `{ identityKey, statements: [{ seq, identityKey, encryptionKey, signingKey, issuedAt, signature }] }`, oldest first.
  - `GET /api/e2ee/identity` → `{ identityKey, wrappedIdentity, identitySalt, createdAt, pending, statement, current, nextSeq }` (404 `needsIdentity` with `nextSeq`). The identity is wrapped by the recovery key only; `pending` is the wrap under a recovery key awaiting confirmation; `current` is whether the latest statement names the keys on record.
  - `POST /api/e2ee/identity` `{ mode: 'create'|'replace'|'keep', identityKey, wrappedIdentity, identitySalt, signingKey, encryptedSigningKey, statement: { seq, issuedAt, signature }, recovery?: { encryptedPrivateKey, recoverySalt } }`. `create` once (409 `IDENTITY_EXISTS`); `replace` (a new identity) and `keep` (the stored one, signing for the current keys after a reset) need `recovery`, a new recovery key's wrap of the encryption key.
  - `POST /api/e2ee/keys/replace` `{ publicKey, encryptedPrivateKey, salt, recovery, signingKey, encryptedSigningKey, statement, waveKeys: [{ waveId, keyVersion, encryptedWaveKey, senderPublicKey, format } | { waveId, keyVersion, drop: true }], keyRecords: { encryptedData, nonce, expectedVersion }|null, contacts: …|null }`: new keys under the same identity. `waveKeys` must cover exactly the wave keys the caller holds (`GET /api/e2ee/wave-keys`), else 409 `WAVE_KEYS_CHANGED`. `senderPublicKey` is the new `publicKey`, except for a format-1 key the device couldn't trace to anyone, which names a keypair used once (v2.185.8). `gmKeys: [{ waveId, version, encryptedKey, nonce } | { waveId, version, drop: true }]` (v2.185.10) must likewise cover exactly the GM keys the caller holds (the same route's `gmKeys`), else 409 `GM_KEYS_CHANGED`; it may be left out by someone who holds none. All of it lands in one transaction or none (409 `KEY_RECORDS_STALE`, `CONTACTS_STALE`).
  - Keys signed by an identity can't be overwritten without a statement: `/keys/rotate` and `/keys/rotate/confirm` → 409 `USE_REPLACE_KEYS`.
  - `POST /api/e2ee/keys/register` is for an account without keys, and never replaces any, signed or not: 409 `KEYS_EXIST` (CORTEX-SEC-012). Starting over is `/keys/reset` first, which is the person's own act.
  - `POST /api/e2ee/keys/update` `{ encryptedPrivateKey, salt, publicKey? }` stores a new lock for the same key pair (a changed password, or getting back in after a reset). With `publicKey`, only if that is still the account's pair: 409 `KEYS_CHANGED` otherwise, nothing stored. With `expectedSalt` (the salt of the lock the client opened), only if that is still the lock: 409 `LOCK_CHANGED` otherwise, nothing stored. Clients should send both.
  - **Clients:** only `GET /api/e2ee/status` answering `200` with `e2eeEnabled: false` means an account has no keys. Any other answer, `503` included, means nothing is known: don't set up, replace or drop anything; ask again.
  - `POST /api/e2ee/recovery/regenerate` (and `/recovery/setup` replacing a key) for someone with an identity need `{ wrappedIdentity, identitySalt, identityProof }`, the proof being the identity's signature over `"cortex-identity-rewrap-v1" ‖ user id ‖ wrappedIdentity ‖ identitySalt`; else 403 `IDENTITY_PROOF_REQUIRED`. `/recovery/confirm` puts the new wrap in place too.
  - `POST /api/e2ee/keys/reset` keeps the identity and its statements, and removes the wave keys and GM keys that only the wiped keypair opened (GM keys since v2.185.10). `GET /api/e2ee/keys/me` adds `signingKey` and `encryptedSigningKey` (sealed under a key derived from the encryption keypair); `GET /api/e2ee/status` adds `hasIdentity`.
  - **Format 2 is redefined** before anything writes it: a format-2 ping's plaintext is `seq (4 bytes) ‖ message id (16) ‖ signature (96) ‖ text`, signed by the author's signing key from statement `seq` (`sealSignedPing` in `client/crypto.js`). Devices write it from phase 1c.
- **Signed pings (v2.151.0).** Devices send format 2 (signed) in encrypted waves once they have a fingerprint. The first format-2 ping fixes the server name in this server's people's addresses: `GET /api/e2ee/status` `nodeName` returns that name from then on, whatever the server is renamed to.
- **Encryption across servers, phase 2 (v2.152.0).** Still refused at the door (`ENCRYPTED_NO_TRAVELLERS`); this is the plumbing.
  - `GET /api/federation/identity` returns `protocolVersion: 3`, `capabilities` including `e2ee`, and `sealNodeName`. Envelopes carry `protocolVersion: 3`; the receiver stores what a signed envelope says.
  - `POST /api/federation/e2ee-keys` (signed) `{ userIds: [≤100] }` → `{ sealNodeName, people: [{ userId, handle, publicKey, identityKey, statements: [{ seq, identityKey, encryptionKey, signingKey, issuedAt, signature }] }] }`, only for people sharing an encrypted wave with the caller (or invited into one from it).
  - `GET /api/e2ee/keys/remote?node=&userId=` → `{ nodeName, userId, handle, publicKey, identityKey, statement, statements, sealNodeName, fetchedAt }`, cached a day; 404 `NOT_SHARED` if the caller shares no encrypted wave with that server, `NO_KEYS` if it has none to give.
  - Inbox `e2ee_key_changed { userId }`: the sender's person changed keys; the cache entry is dropped and `e2ee_key_changed { nodeName, userId }` goes to local members of encrypted waves shared with the sender.
  - `new_ping`, `ping_edited` and `/wave-backfill` pings carry `encrypted`, `nonce`, `keyVersion`, `format`; remote pings in wave payloads return them. Plain text for an encrypted wave from another server is dropped.
- **Encrypted waves across servers (v2.153.0).**
  - `POST /api/waves` (encrypted, with `@handle@server`) and `POST /api/waves/:id/invite-federated` (encrypted wave) need every server involved at protocol 3: else 409 `ENCRYPTED_SERVER_NOT_READY` with `servers`. `/encrypt` on a wave with people elsewhere was still 409 `ENCRYPTED_NO_TRAVELLERS` until v2.155.0 (below).
  - The invitation answer adds `wave.encrypted`, `wave.keyVersion`, `wave.sealNodeName`; the accepting server makes an encrypted copy and sends `wave_key_request` at once. `wave_invite` adds `wave.encrypted`.
  - Inbox `wave_key_request { originWaveId, user: { id, handle }, versions }` (to the wave's server, for its listed people there); members are pushed `wave_key_request` with `remote: { nodeName, userId, handle }`, and `GET /api/e2ee/key-requests` lists them with `remote`.
  - `POST /api/waves/:id/key-grant-remote { requestId, senderPublicKey, keys: [{ keyVersion, encryptedWaveKey, format }] }` → sends inbox `wave_key_grant { originWaveId, userId, keys, senderPublicKey, sender: { userId, nodeName } }` to their server.
  - `POST /api/waves/:id/key/rotate` takes `keyVersion` (must be current+1, else 409 `KEY_MEMBERS_CHANGED`), `ifNeeded` (skipped with `{ skipped: true }` if none is needed), and entries `{ remote: { nodeName, userId }, encryptedWaveKey, senderPublicKey, format }`; every server in the wave is sent inbox `wave_key_rotated { originWaveId, keyVersion, keys: [{ userId, encryptedWaveKey, format }], senderPublicKey, sender }`.
  - `GET /api/waves/:id/key` and `/keys/all` add `originWaveId`; key rows add `senderUserId`, `senderNode`; for a row from before that, `senderUserId` is whoever here has or had the key it was wrapped with, a hint the device checks (v2.185.8). `GET /api/waves/:id` travellers add `userId`.
  - `GET /api/e2ee/keys/remote` also answers for someone whose pings are in a wave the caller can read, from the cache when their server no longer answers.
- **Key requests relayed to every server in the wave (v2.154.0).**
  - The wave's server passes each key request (from its own people or another server's) to the wave's other servers: inbox `wave_key_request_relay { originWaveId, requestId, user: { id, handle, nodeName }, versions, servers }`. A server keeps it only from the wave's own server and only for someone on a server it is allied with (protocol 3), and pushes members `wave_key_request` with `remote`; `GET /api/e2ee/key-requests` lists it.
  - `POST /api/waves/:id/key-grant-remote` also works on a copy, for a relayed request: only versions the granter holds there; the copy's server sends inbox `wave_key_grant_relay { originWaveId, requestId, keys, senderPublicKey, sender: { userId } }` to the wave's server, which passes `wave_key_grant` to the asker's server (with `sender.nodeName` the granter's server) or stores the keys for its own person, never over a key they hold. Accepted only from a server in the wave.
  - Inbox `wave_key_request_settled { originWaveId, requestId }`: the other servers stop offering it.
  - Since Batch 3C, both carry `round`, a positive integer: which opening of that request it is (the wave's server re-opens one request per person under the same id, counting up each time). A copy ignores a relay about an opening no newer than the one it holds or than one already settled, and a settlement applies only to that opening or an earlier one; it is kept even if its relay hasn't arrived. A relay naming a key version the copy hasn't reached is answered 409 `NOT_YET`, as is `wave_key_grant`. Messages without `round` behave as before.
  - **Sealing with the current version (Batch 3C).** A ping or edit (`POST /api/pings`, `PUT /api/pings/:id`), a character sheet or a table document sealed with an older key version than the wave's current one is refused, 409 `KEY_RENEWED`; a GM-only document, with an older GM key version, the same. From another server, a new ping (`new_ping`), an edit (`ping_edited`), or a `new_ping` that would replace text held (a newer `version`) sealed with an older version is refused unless its `createdAt` (`editedAt`) is no later than when the next version was made here, plus five minutes, and it arrives within 15 minutes of that. History pulled from `/api/federation/wave-backfill` is checked on its times only, except a newer revision of a ping held. When nothing here says when the next version was made, old-key text is refused. Since review round 5 a ping with a `version` above 1 and no `editedAt` has no known writing time, so old-key text of that kind is refused; one with `version` 1 or none is judged by `createdAt`.
  - A `wave_key_rotated` or `wave_key_grant` for a copy that isn't encrypted yet is answered 409 `NOT_YET` (retried); so is a `wave_key_request_relay` (review round 2). So are those and `wave_key_request_settled` for a copy not made yet while someone here holds an open invitation into that wave; with no copy and no invitation they are refused or dropped as before. Since review round 3 the same holds for `wave_encrypted` and `pings_reencrypted`, and `pings_reencrypted` for a copy not yet encrypted is answered 409 `NOT_YET` until its `wave_encrypted` arrives. A key request (`wave_key_request`, `wave_key_request_relay`, and `versions` in `POST /api/waves/:id/key-request` on a copy) names at most 1,000 versions; from a longer list the newest 1,000 are kept, so the current version is always among them. Since review round 4 a copy asks for, in order: the current version, the versions the pings it holds are sealed with (newest first; since round 5 only ones the asker lacks, left out before the limit), then the rest newest first. A history pull that had to refuse plain text in an encrypted copy isn't recorded as complete, and the missing pings are fetched again later. `keyVersion` in `wave_key_rotated` must be an integer from 1 to 1,000,000, else it is refused; an invitation's answer outside that range starts the copy at 1.
  - Inbox `wave_servers { originWaveId, servers }`, and `servers` in the invitation answer: the servers in an encrypted wave, sent when one joins or leaves. A copy's server counts them as sharing the wave, so `/api/federation/e2ee-keys` and `/api/e2ee/keys/remote` answer between allied servers in it. Since Batch 3B every list carries `serversSeq`, a number the wave's server raises for each list it builds (in `wave_servers`, `wave_key_request_relay`, `wave_encrypted` and the invitation answer). A copy applies a list only if its number is higher than the last applied, so a late older list can't put back a server that left. A list without a number, from an older server, applies only until a numbered one has.
- **Encrypting a wave that has people elsewhere (v2.155.0).** Protocol 4.
  - `POST /api/waves/:id/encrypt` works on a wave with people on other servers, on its own server: every server in it must be at protocol 4 and every server only invited at 3, else 409 `ENCRYPTED_SERVER_NOT_READY` with `servers`. On a copy 409 `ENCRYPT_ON_ORIGIN`; on a broadcast (audience `everyone`) 400 `ENCRYPTED`. Keys are stored only for the wave's people. Each server in it is sent inbox `wave_encrypted { originWaveId, keyVersion, servers }`; a copy's server takes it only from the wave's server, makes the copy encrypted and sends `wave_key_request` for each of its people there who has keys.
  - `GET /api/waves/:id/unencrypted-pings` and `/encryption-status` include the pings of people on other servers held here. `POST /api/waves/:id/encrypt-pings` takes only ciphertext, and sends each server in the wave inbox `pings_reencrypted { originWaveId, pings: [{ id, content, nonce, keyVersion, format: 1 }] }`: a copy's server replaces its plain copies (theirs and its own people's), only from the wave's server, only once the copy is encrypted, only over a plain ping of that copy.
- **History from the wave's server (v2.155.0).** `POST /api/federation/wave-backfill` with `travellers: true` also returns the pings of the wave's people on other servers held there (never the asker's own people's), each `author.nodeName` their server. Without it, as before (an older server would file them as the wave server's). A copy's server drops a ping whose author is on itself.
- **Finishing a wave's encryption (v2.143.1).** `GET /api/waves/:id` adds `encryptionState` (0 plain, 1 encrypted, 2 older pings still being encrypted); `encrypted` stays a boolean. `GET /api/waves/:id/encryption-status` adds `remaining`, and its `remaining` and that of `/unencrypted-pings` and `/encrypt-pings` count exactly the pings `/unencrypted-pings` hands out (expired ones are not), so the last batch sets state 1.
- **Encrypted waves and people on other servers (v2.142.0)** are refused together, 409 `ENCRYPTED_NO_TRAVELLERS`: `POST /api/waves` with `encrypted` (or `FORCE_WAVE_ENCRYPTION`) and `@handle@server` participants, `POST /api/waves/:id/invite-federated` on an encrypted wave, and `POST /api/waves/:id/encrypt` on a Verse-Wide wave, a copy, or one with open invitations elsewhere. An invitation accepted after its wave was encrypted is answered 404 `INVITATION_GONE`.
- **`POST /api/waves`** keeps `privacy: 'group'` (or makes an automatic group from two or more others here) with `@handle@server` participants; with `privacy: 'public'` or a `channelId` they are refused (409 `CROSS_SERVER`). **`POST /api/waves/:id/invite-federated`** keeps a group wave a group wave; on a public wave 409 `PUBLIC_WAVE`. **`POST /api/waves/:id/group`** also takes a Verse-Wide conversation sent from here.
- **`POST /api/users/:id/mute`** works for someone on another server; `GET /api/users/muted` lists them with `nodeName`. Since v2.185.14 `?node=<server name>` says whose id it is, on `POST` and `DELETE` of both `/mute` and `/block`; without it an id that someone here has means them. Since v2.185.15 blocking or muting someone on another server also hides their pings from `GET /api/waves/:id`, `/api/waves/:id/pings`, and `/api/waves/:id/messages` (matched by server plus id or handle).
- **Following (v2.185.14).** `POST /api/contacts/follow` `{ userId, nodeName? }` and `DELETE /api/contacts/follow/:userId?node=`. A contact is kept by id alone: if someone here has that id, or someone on a third server known here longer, following is refused with 400 (`ID_TAKEN` when `nodeName` names a person we know).

- **Ids from other servers (v2.185.14, extended v2.185.15).** In the federation inbox (including `sender.userId` and `userId` on key messages) and `POST /api/federation/wave-invitations/answer` (`user.id`, 400 if malformed), the ids of people (up to 100 characters) and pings (up to 300) must match `[A-Za-z0-9_][A-Za-z0-9._:@-]*`. A message with another is refused for good (`rejected: true`); in a wave's history, only the ping is left out.

### Invitations across servers (v2.137.0)

People on other servers are asked, on their own server. Nothing of the wave is sent there until one of them accepts.

- **A copy of another server's wave has no owner or staff here (v2.185.9).** On a wave whose `federationState` is `participant`, `createdBy` is only whoever accepted first. `can_edit` is false, and `GET /api/waves/:id/roles` answers `{ staff: [], yourRole: null, canManage: false }`. These answer 409 `NOT_ORIGIN` to everyone, server staff included: `PUT` and `DELETE /api/waves/:id`, `POST …/participants`, `POST …/invite-federated`, `PUT …/roles/:userId`, and accepting an invitation made here. So do adding it to the portal and giving a bot or outgoing webhook access, unless it is a broadcast. Leaving it is unchanged.
- **`POST /api/waves/:id/invite-federated`** `{ participants: ['@handle@server'] }`, the wave's creator → `{ success, wave, results: { invited, queued, refused, failed } }`. `invited`: their server has the question; `queued`: not reached yet, sent again from the queue; `refused`: someone the creator has blocked (no reason given). A crew wave's members are made participants before it becomes Verse-Wide, so nobody loses it. **`POST /api/waves`** with `@handle@server` participants does the same and lists them under `invited`/`refused`; `federatedNodes` is empty until someone accepts.
- **`GET /api/waves/:id`** `invited` includes people elsewhere: `{ invitationId: 'rinv-…', id, handle: 'h@server', name, remote: true, invitedBy, createdAt }`. **`DELETE /api/wave-invitations/rinv-…`** withdraws one (inviter, owner or wave admin) and tells their server.
- **`GET /api/wave-invitations`** includes invitations from other servers: `{ id: 'finv-…', kind: 'federated', waveTitle, originNode, invitedBy: { id, handle: 'h@server', displayName, avatar }, members: [], memberCount, createdAt, expiresAt }`.
- **`POST /api/wave-invitations/finv-…/accept`** answers the wave's server first; only then is the wave made here and its history fetched → `{ success, wave }`. 410 `INVITATION_GONE` (withdrawn, expired or the wave deleted; the invitation is removed), 409 `ORIGIN_OUTDATED` (that server runs a version before v2.137.0), 409 `NOT_ALLIED`, 502 `ORIGIN_UNREACHABLE` (kept; try again), 403 if either has blocked the other since.
- **`POST /api/wave-invitations/finv-…/decline`** `{ block? }` tells the wave's server no, never whether it was a block. A block of someone on another server is kept by their address (`remote_blocks`).
- **Federation, `POST /api/federation/wave-invitations/answer`** (signed) `{ originWaveId, handle, accepted, membershipId?, membershipNumber?, invitationId? }`, from the invitee's server → `{ ok, accepted, wave?, membershipFloor? }` (`membershipId` and `membershipNumber` since Batch 3B: the acceptance's own id, 8–64 letters, digits or hyphens, and its number, made and kept by the person's server before it answers. A numbered membership ends only by a leave whose `membershipsThrough` covers its number; one without ends by any leave, as before. The same acceptance sent again, after its answer was lost, is answered the same way although the invitation is used up. An acceptance numbered no higher than a leave has already ended, or than the membership listed now, uses up the invitation and gets 404 `INVITATION_GONE` with `ended: true`. A `membershipNumber` that is there but not a valid number gets 400 `BAD_MEMBERSHIP_NUMBER` (review round 13). `membershipFloor` (review round 12) is the highest number held for that person from that server, listed or ended; their server numbers later acceptances above it. `invitationId`, since Batch 3B, is the one `wave_invite` carried: the answer is then about that invitation only, and one since withdrawn or expired gets 404 although a newer one for the same person is pending. Without it, the pending invitation for that person is answered, as before; a malformed one gets 400). Answered only if this server asked that person on that server (404 `INVITATION_GONE` otherwise); accepting makes the server one of the wave's (`wave_federation`), so it gets pings and may fetch the history (`/api/federation/wave-backfill`). Accepting consumes the invitation in the same transaction as the server and its messages, so a 500 leaves it to be answered again (CORTEX-FED-002).
- **Inbox `wave_invite`** carries `invitedBy` and `memberCount`; the receiver stores a question (no copy, no participant), declines silently if the invitee blocked the inviter, and answers at once if they are already in it. Since Batch 3B it carries `invitationId`, this server's id for the question, which the answer names, and `invitationSeq`, its number, rising per wave; a newer one for a question already stored replaces it there, and one older than an invitation already seen for that person, or answered or withdrawn there already, is ignored. **Inbox `wave_invite_withdrawn`** `{ originWaveId, handle, invitationId?, invitationSeq? }` removes the question (since Batch 3B, only if it is that invitation; remembered, so the invitation arriving after it is ignored). A leave (`wave_member_left`) from a server no longer in the wave is refused, except that while a question to that person there is pending, the membership ids it names are recorded as ended.
- **`POST /api/users/:id/block`** works for someone on another server (`id` from `remote_users`); `GET /api/users/blocked` lists them with `nodeName`. Before v2.137.0 such a block failed its foreign key and was not saved.

- **`GET /api/communities/:id/members?channel=<channelId>`** adds `canSeeChannel` to each member, for the picker, if the caller can see that channel.

**Review.** Migration marks every non-public channel wave whose people (participants and creator, or its crew) include someone who cannot see the channel `needs_review`; it keeps the access it had. The rest are narrowed (a private wave to its people by name, a crew wave to its crew).

- **`POST /api/communities/:id/waves/:waveId/review`** `{ action, invite?, roleName? }`, `community.manage` → `{ action, ... }`. 409 `NOT_IN_REVIEW` if it is not waiting.
  - `move_out`: the wave leaves the channel; nobody gains or loses access. → `{ action, wave }`.
  - `make_role`: a crew wave's crew becomes a new Community role (named `roleName`, else the crew's own name if it has one and the caller can open the wave, else the wave's title if they can, else "<wave> group"; no capabilities; granted to the crew's members who can see the channel) and the wave is narrowed to it; a hand-picked wave is narrowed to its people who can see the channel. The caller is named too. With `invite: true` each person outside who is not banned, blocked either way, or removed from the Community gets a Community invitation (and, for a hand-picked wave, is named, so accepting gives it back). Without, they lose it and get `removed_from_wave` with `reason: 'community', communityName`. → `{ action, role, inside, outside, invited }`.

**Community invitations** (personal, from a review): a membership in state `invited`.

- **`GET /api/community-invitations`** → `{ invitations: [{ communityId, communityName, logoUrl, invitedBy, createdAt }] }`.
- **`POST /api/community-invitations/:communityId/accept`** → `{ community }`: an active member with the `member` role (and any role granted with the invitation).
- **`POST /api/community-invitations/:communityId/decline`** `{ block? }`: someone who was never a member leaves no trace; a former member goes back to `left`.

### Messages Endpoints (retired)

The old names of the ping endpoints, deprecated since v1.10.0, were retired in v2.185.11. Every method of them answers 410 `ENDPOINT_RETIRED` to a signed-in caller, and nothing changes.

| Was | Use |
|-----|-----|
| `POST /api/messages` | `POST /api/pings` |
| `PUT /api/messages/:id` | `PUT /api/pings/:id` |
| `DELETE /api/messages/:id` | `DELETE /api/pings/:id` |
| `POST /api/messages/:id/react` | `POST /api/pings/:id/react` |
| `POST /api/messages/:id/read` | `POST /api/pings/:id/read` |

---

### Pings Endpoints

Pings are the new name for messages (v2.0.0, formerly "droplets" in v1.10.0).

#### GET /api/waves/:id/pings

Get pings for a wave (alias for `/api/waves/:id/messages`).

**Authentication:** Required

**Query Parameters:**

- `limit` (integer): Number of pings to return (default: 50, max: 100)
- `before` (string): Ping ID to load pings before (pagination)

**Response (200 OK):**

```json
{
  "pings": [...],
  "hasMore": true,
  "total": 42
}
```

---

#### POST /api/waves/:id/pings

Create a new ping in a wave.

**Authentication:** Required

**Request Body:**

```json
{
  "content": "This is my ping with <strong>rich content</strong>",
  "parent_id": null
}
```

**Response (201 Created):**

```json
{
  "id": "ping-880e8400-e29b-41d4-a716-446655440005",
  "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
  "authorId": "user-550e8400-e29b-41d4-a716-446655440000",
  "sender_name": "Malcolm Reynolds",
  "content": "This is my ping",
  "parent_id": null,
  "created_at": "2025-12-09T12:05:00.000Z"
}
```

**WebSocket Event:** `new_ping` (and `new_message` for backward compatibility)

**Posting without signing in (v2.185.11):** a posting token (`POST /api/post/:token`), an incoming webhook, a bot (`POST /api/bot/ping`) and its webhook stop working while the account behind them is disabled, banned or no longer vouched for by its home server. A bot and its webhook then answer 403 `BOT_OWNER_INACTIVE`. A posting token (403) and an incoming webhook (401) also stop when whoever made them can no longer read the wave or post in it. None of them puts plain text into an encrypted wave: 400 `ENCRYPTION_REQUIRED`. A bot that holds the wave's key can post a sealed ping, which is checked as a person's is.

**`parent_id` (v2.185.1):** the ping this one replies to. It must be a ping in the same wave, held here or from another server, or the wave's root ping (a burst wave starts from a ping in the wave it came from). Anything else, including a ping that doesn't exist, is 400 `PARENT_NOT_IN_WAVE`. The same applies to `POST /api/pings`, a bot's `POST /api/bot/ping` and its webhook (`POST /api/webhooks/:botId/:secret`), which take it as `parentId`. Before v2.185.1 a reply to a ping from another server failed with 500 (since v2.183.0), and a parent in another wave was accepted.

---

#### PUT /api/pings/:id

Edit an existing ping.

**Authentication:** Required

**Authorization:** Must be ping author

**Request Body:**

```json
{
  "content": "Updated ping content"
}
```

**Response (200 OK):**

```json
{
  "id": "ping-880e8400-e29b-41d4-a716-446655440005",
  "content": "Updated ping content",
  "edited_at": "2025-12-09T12:10:00.000Z",
  "version": 2
}
```

**WebSocket Event:** `ping_edited` (and `message_edited` for backward compatibility)

---

#### DELETE /api/pings/:id

Delete a ping.

**Authentication:** Required

**Authorization:** Must be ping author

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** `ping_deleted` (and `message_deleted` for backward compatibility)

---

#### POST /api/pings/:id/read

Mark a specific ping as read.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### POST /api/pings/:id/react

Add or remove a reaction (emoji) to a ping.

**Authentication:** Required

**Request Body:**

```json
{
  "emoji": "👍"
}
```

**Response (200 OK):**

```json
{
  "id": "ping-880e8400-e29b-41d4-a716-446655440005",
  "reactions": [
    {
      "emoji": "👍",
      "users": [...]
    }
  ]
}
```

---

---

### Hidden waves (Ghost Protocol)

| Method | Path | |
|---|---|---|
| POST | `/api/waves/:id/hide` | `{ hidden }`. Revealing one needs the PIN, like everything else about it |
| POST | `/api/user/ghost-pin` | `{ pinHash, currentPinHash? }`, SHA-256 hex of the PIN. Once there is a PIN, or anything hidden, it takes `currentPinHash` or an `X-Step-Up-Token`, else 401 `STEP_UP_REQUIRED` (v2.185.10) |
| POST | `/api/user/ghost-verify` | `{ pinHash }`. Opens hidden waves for this login, until 5 minutes after they were last used. 403 for a wrong PIN; 10 wrong ones in 15 minutes, per account, then 429 (v2.185.10) |
| GET | `/api/user/ghost-status` | `{ hasPin, isVerified }` |

Since v2.185.10 a request that names a wave the caller has hidden (in its address, `waveId`/`wave_id` in its query or body, by one of its pings, events, broadcasts, watch parties or webhooks, or as the target of a report) answers 403 `GHOST_LOCKED` from a login that hasn't entered the PIN. The exceptions are its key routes, which the app uses in the background. Lists that go across waves (calendar, search, video feed, active calls and watch parties, notifications, reports, Community reports, the admin lists) leave it out or leave its name out, and its live updates aren't sent to that login. The calendar feed (`feed.ics`) always leaves it out.

### Search Endpoint

#### GET /api/search

Full-text search across all accessible messages.

**Authentication:** Required

**Query Parameters:**

- `q` (string, required): Search query

What someone you blocked wrote is left out (v2.185.10), and so are your hidden waves, unless `wave` names one that is open with your PIN.

**Example:**

```bash
curl "http://localhost:3001/api/search?q=mission" \
  -H "Authorization: Bearer <token>"
```

**Response (200 OK):**

```json
[
  {
    "id": "msg-550e8400-e29b-41d4-a716-446655440000",
    "content": "We have a mission to do.",
    "snippet": "We have a <mark>mission</mark> to do.",
    "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
    "waveName": "Mission Planning",
    "authorId": "user-550e8400-e29b-41d4-a716-446655440000",
    "authorName": "Malcolm Reynolds",
    "authorHandle": "mal",
    "createdAt": "2025-12-09T10:00:00.000Z",
    "parentId": null
  }
]
```

**Notes:**

- Uses SQLite FTS5 (Full-Text Search) with BM25 ranking
- Results are relevance-ranked
- `snippet` contains highlighted matches with `<mark>` tags
- Prefix matching supported: `"term"*` matches partial words
- Falls back to LIKE search if FTS query fails

---

### GIFs Endpoints

Requires `GIPHY_API_KEY` and/or `KLIPY_API_KEY` environment variables to be set
(see `GIF_PROVIDER`). Stickers and clips (v2.60.0) are Klipy-only.

#### GET /api/gifs/search

Search for GIFs, stickers, or clips.

**Authentication:** Required

**Rate Limit:** 30 requests per minute

**Query Parameters:**

- `q` (string, required): Search query
- `limit` (integer): Number of results (default: 20, max: 50)
- `offset` (integer): Pagination offset (default: 0)
- `type` (string): `gifs` (default), `stickers`, or `clips` — stickers/clips require Klipy (503 otherwise). Clip results carry `"type": "clip"` and an `.mp4` `url` that embeds as `<video>` when posted.

**Example:**

```bash
curl "http://localhost:3001/api/gifs/search?q=excited&limit=10" \
  -H "Authorization: Bearer <token>"
```

**Response (200 OK):**

```json
{
  "gifs": [
    {
      "id": "3o7btPCcdNniyf0ArS",
      "title": "Excited Dog GIF",
      "url": "https://media.giphy.com/media/3o7btPCcdNniyf0ArS/giphy.gif",
      "preview": "https://media.giphy.com/media/3o7btPCcdNniyf0ArS/200w.gif",
      "width": 480,
      "height": 270
    }
  ],
  "pagination": {
    "total_count": 1000,
    "count": 10,
    "offset": 0
  }
}
```

**Errors:**

- `503`: GIPHY API key not configured
- `500`: GIPHY API request failed

---

#### GET /api/gifs/trending

Get trending GIFs, stickers, or clips.

**Authentication:** Required

**Rate Limit:** 30 requests per minute

**Query Parameters:**

- `limit` (integer): Number of results (default: 20, max: 50)
- `offset` (integer): Pagination offset (default: 0)
- `type` (string): `gifs` (default), `stickers`, or `clips` (Klipy-only)

**Response (200 OK):**

Same format as `/api/gifs/search`

---

### Uploads Endpoints

#### POST /api/uploads

Upload an image for use in messages.

**Authentication:** Required

**Content-Type:** `multipart/form-data`

**Request Body:**

- `image` (file): Image file (jpg, jpeg, png, gif, webp)
- **Max size:** 10MB
- **Processing:** Resized to max 1200×1200 (preserves aspect ratio), converted to webp (except animated GIFs)

**Example:**

```bash
curl -X POST http://localhost:3001/api/uploads \
  -H "Authorization: Bearer <token>" \
  -F "image=@/path/to/image.jpg"
```

**Response (200 OK):**

```json
{
  "success": true,
  "url": "/uploads/messages/user-550e8400-1734567890.webp"
}
```

**Errors:**

- `400`: No file uploaded, file too large, or invalid file type

**Notes:**

- Uploaded images are automatically embedded in messages when URL is included
- Images displayed as thumbnails with click-to-zoom lightbox

#### `waveId` — binding an upload to its conversation (v2.104.0)

Every message upload route (`/api/uploads`, `/api/uploads/file`, `/api/uploads/media`) accepts an optional `waveId` form field. Send it whenever the upload is for a wave. The file is then **bound** to that wave, and `GET /uploads/...` serves it only to people who can read the wave.

- **Membership:** a `waveId` the uploader is not in is ignored and the file is left unbound.
- **No `waveId`** (profile videos, or a message composed before its wave exists): the file is unbound and stays public. The server still records who uploaded it.
- **Fails closed** (v2.107.2): if the binding cannot be written, the stored file is deleted and the upload returns an error. A file nobody can secure is never left behind.
- **Deleting a wave** (v2.113.3) tombstones its files: from that moment `/uploads` answers 404 for them, and a background sweep deletes them from storage.
  - **Why:** before this fix, the wave's attachment rows were deleted with it, and a file with no row reads as a public pre-v2.104 upload. Deleting a private wave made its files public.
  - **Scope:** the tombstone is written by a database trigger, so it covers every way a wave is deleted.

**Reading bound files.** `<img>` and `<video>` cannot send an `Authorization` header, so they use a cookie instead:

- `POST /api/attachments/session` sets a 15-minute HttpOnly, `SameSite=Strict` cookie scoped to `/uploads`. It opens nothing once the account is disabled, banned, or no longer vouched for by its home server (v2.185.13). The response is `{ expiresInSeconds }`.
- Membership is checked on every request, not only at upload.
- Files from before v2.104.0 have no binding and stay public.

**Encrypted waves.** The server cannot read the message, so the client binds the file after decrypting it:

```
POST /api/attachments/bind    { "path": "/uploads/files/…", "waveId": "…" }
```

| Status | Meaning |
|--------|---------|
| 400 | `path` or `waveId` missing, or the path is not an uploads path (`..` is refused) |
| 403 | not in that wave, or not the uploader. Only the uploader may bind, because binding restricts the file. |
| 404 | unknown wave, or no upload record for the path |
| 409 | the file already belongs to another conversation. It is refused, not moved. |

**What `/uploads` serves inline.** Every response has `X-Content-Type-Options: nosniff` and a `sandbox` CSP. Only these types are served for display; everything else is sent as an `application/octet-stream` attachment:

- **Images:** `.jpg` `.jpeg` `.png` `.gif` `.webp` `.avif`
- **Video:** `.mp4` `.webm` `.ogg` `.ogv` `.mov` `.m4v`
- **Audio:** `.mp3` `.m4a` `.wav` `.oga` `.opus`

#### POST /api/uploads/file

Attach any file (field `file`, max **25 MB**). Executable and script extensions are refused (`.exe`, `.bat`, `.sh`, `.js`, `.ps1`, `.dll`, …).

**Response:** `{ "success": true, "url": "/uploads/files/…", "filename", "size", "mimetype" }`.

The client sends the result as a file marker. It shows as a download card, or as an audio or video player for `.mp3 .m4a .wav .ogg .oga .opus .mp4 .webm .m4v .mov` (v2.112.0). Since v2.113.2 the player **replaces** the card, with the filename and size as a caption, because the player's own menu downloads. This all happens at display time, so stored messages are unchanged.

#### POST /api/uploads/media

Voice and video messages (field `media`, plus optional `duration` in seconds).

- **Accepted types:** `audio/webm|mp4|ogg|mpeg|wav` and `video/webm|mp4|ogg`.
- **Limits:** audio up to 10 MB; the route as a whole up to 500 MB.
- **Video** is transcoded to H.264 MP4 with FFmpeg before the response.

**Response:** `{ "success": true, "url", "type": "audio"|"video", "duration", "size" }`.

#### POST /api/uploads/presign

Asks for a presigned URL so the browser uploads straight to S3, for large files.

- **Body:** `{ filename, contentType }`.
- **Needs the S3 storage backend;** returns 400 otherwise.
- **Size cap:** `S3_MAX_FILE_SIZE_MB` (default 5000).

#### Upload progress (client)

The client sends every upload through `uploadFile()` in `client/src/utils/uploads.js` (v2.111.0). It uses XHR rather than `fetch`, so it can show:

- an uploading screen with progress and the time left;
- a warning before the page is closed or refreshed mid-upload;
- a cancel button.

It refreshes the access token before a long upload, and retries once on `TOKEN_EXPIRED`. **Keep browsing** delivers the finished upload to the composer of the wave it started in, not to whichever wave is open. Any new upload path should use `uploadFile()` and send `waveId`.

---

### Embeds Endpoints

#### POST /api/embeds/detect

Detect embeddable URLs in content (YouTube, Vimeo, Spotify, TikTok, Instagram, Facebook, Twitch, Dailymotion, Streamable, Rumble, Twitter, SoundCloud, Tenor, GIPHY).

**Authentication:** Required

**Request Body:**

```json
{
  "content": "Check out this video: https://www.youtube.com/watch?v=dQw4w9WgXcQ"
}
```

**Response (200 OK):**

```json
{
  "embeds": [
    {
      "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "type": "youtube",
      "id": "dQw4w9WgXcQ"
    }
  ]
}
```

---

#### GET /api/embeds/oembed

Proxy a provider's oEmbed for a supported link: titles and pictures (Vimeo, Rumble, Tenor, GIPHY), embed HTML (Twitter, SoundCloud) and, since v2.133.0, the player address for links that do not name their video (TikTok short links, Rumble pages). Answers are cached for 15 minutes.

**Authentication:** None (public, rate limited; it proxies only public oEmbed APIs)

**Rate Limit:** `RATE_LIMIT_OEMBED_MAX` requests per minute

**Query Parameters:**

- `url` (string, required): a link from a supported provider; anything else is 400

**Example:**

```bash
curl "http://localhost:3001/api/embeds/oembed?url=https://vm.tiktok.com/ZMabc123/"
```

**Response (200 OK):**

```json
{
  "platform": "tiktok",
  "embedUrl": null,
  "contentId": "ZMabc123",
  "thumbnail": null,
  "title": null,
  "author": null,
  "html": "<iframe …>",
  "playerUrl": "https://www.tiktok.com/player/v1/7679483952507276558?music_info=1&description=1&rel=0"
}
```

`playerUrl` is set only when it is the provider's own player (`tiktok.com/player/v1/<digits>`, `rumble.com/embed/<id>`); the client puts it into an iframe as is. If the provider's oEmbed fails, the response carries `error` and whatever is known without it.

**Notes:**

- Responses are cached for 15 minutes
- Supports Twitter/X and SoundCloud
- Script tags are stripped from HTML for security

---

#### GET /api/embeds/info

Get lightweight embed info without fetching external data.

**Authentication:** Required

**Query Parameters:**

- `url` (string, required): URL to get embed info for

**Response (200 OK):**

```json
{
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "type": "youtube",
  "id": "dQw4w9WgXcQ",
  "embedUrl": "https://www.youtube.com/embed/dQw4w9WgXcQ"
}
```

---

### Push Notifications Endpoints

Requires `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` environment variables.

#### GET /api/push/vapid-key

Get public VAPID key for client-side push subscription.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "publicKey": "BKxN..."
}
```

**Errors:**

- `503`: Push notifications not configured

---

#### POST /api/push/subscribe

Subscribe to push notifications.

**Authentication:** Required

**Request Body:**

```json
{
  "subscription": {
    "endpoint": "https://fcm.googleapis.com/fcm/send/...",
    "keys": {
      "auth": "...",
      "p256dh": "..."
    }
  }
}
```

**Response (200 OK):**

```json
{
  "success": true
}
```

**Notes:**

- Subscription object obtained from browser's `PushManager.subscribe()`
- Multiple subscriptions per user supported (multi-device)

---

#### DELETE /api/push/subscribe

Unsubscribe from push notifications.

**Authentication:** Required

**Request Body:**

```json
{
  "endpoint": "https://fcm.googleapis.com/fcm/send/..."
}
```

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### POST /api/push/test

Send a test push notification (development only).

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true,
  "message": "Test notification sent"
}
```

---

### Moderation Endpoints

#### POST /api/users/:id/block

Block a user.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**Effects:**

- Blocked user cannot send contact requests
- Blocked user cannot invite you to groups
- Messages from blocked user are hidden in waves
- Block is bidirectional

---

#### DELETE /api/users/:id/block

Unblock a user.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### GET /api/users/blocked

Get list of blocked users.

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "user-990e8400-e29b-41d4-a716-446655440009",
    "handle": "niska",
    "displayName": "Adelai Niska",
    "avatar": "N",
    "avatarUrl": null
  }
]
```

---

#### POST /api/users/:id/mute

Mute a user.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

**Effects:**

- Messages from muted user are hidden in waves
- Muted user can still interact normally (one-directional)

---

#### DELETE /api/users/:id/mute

Unmute a user.

**Authentication:** Required

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### GET /api/users/muted

Get list of muted users.

**Authentication:** Required

**Response (200 OK):**

```json
[
  {
    "id": "user-aa0e8400-e29b-41d4-a716-446655440010",
    "handle": "badger",
    "displayName": "Badger",
    "avatar": "B",
    "avatarUrl": null
  }
]
```

---

### Admin Endpoints

Require `isAdmin: true` on user account.

#### GET /api/admin/handle-requests

Get all pending handle change requests.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
[
  {
    "id": "hr-550e8400-e29b-41d4-a716-446655440000",
    "userId": "user-660e8400-e29b-41d4-a716-446655440001",
    "oldHandle": "zoe",
    "newHandle": "zoe_washburne",
    "status": "pending",
    "createdAt": "2025-12-09T10:00:00.000Z",
    "user": {
      "displayName": "Zoe Washburne",
      "email": "zoe@serenity.ship"
    }
  }
]
```

---

#### POST /api/admin/handle-requests/:id/approve

Approve a handle change request.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** `handle_request_reviewed` sent to user

**Notes:**

- Updates user's handle
- Adds old handle to `handleHistory`
- Reserves old handle for 90 days

---

#### POST /api/admin/handle-requests/:id/reject

Reject a handle change request.

**Authentication:** Required

**Authorization:** Admin only

**Request Body:**

```json
{
  "reason": "Handle already taken"
}
```

**Response (200 OK):**

```json
{
  "success": true
}
```

**WebSocket Event:** `handle_request_reviewed` sent to user

---

### Reports Endpoints

#### POST /api/reports

Report content (message, user, or wave). A message can be one from another server (v2.185.11). A message or wave the caller can't read answers 404 (v2.185.10), and `GET /api/reports` gives what was reported in `context` only while they can read it.

**Authentication:** Required

**Request Body:**

```json
{
  "type": "message",
  "targetId": "msg-550e8400-e29b-41d4-a716-446655440000",
  "reason": "spam",
  "description": "This is spam content"
}
```

**Valid Types:**

- `"message"` - Report a message
- `"user"` - Report a user
- `"wave"` - Report a wave

**Valid Reasons:**

- `"spam"` - Spam or advertising
- `"harassment"` - Harassment or bullying
- `"inappropriate"` - Inappropriate content
- `"other"` - Other reason

**Response (201 Created):**

```json
{
  "id": "report-550e8400-e29b-41d4-a716-446655440000",
  "type": "message",
  "targetId": "msg-550e8400-e29b-41d4-a716-446655440000",
  "reportedBy": "user-550e8400-e29b-41d4-a716-446655440000",
  "reason": "spam",
  "description": "This is spam content",
  "status": "pending",
  "createdAt": "2025-12-09T12:00:00.000Z"
}
```

---

#### GET /api/admin/reports

Get all reports (admin only).

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
[
  {
    "id": "report-550e8400-e29b-41d4-a716-446655440000",
    "type": "message",
    "targetId": "msg-550e8400-e29b-41d4-a716-446655440000",
    "reportedBy": "user-550e8400-e29b-41d4-a716-446655440000",
    "reporterHandle": "mal",
    "reporterDisplayName": "Malcolm Reynolds",
    "reason": "spam",
    "description": "This is spam content",
    "status": "pending",
    "createdAt": "2025-12-09T12:00:00.000Z"
  }
]
```

---

#### POST /api/admin/reports/:id/resolve

Resolve a report (admin only).

**Authentication:** Required

**Authorization:** Admin only

**Request Body:**

```json
{
  "action": "deleted",
  "notes": "Content removed"
}
```

**Valid Actions:**

- `"no_action"` - No action taken
- `"warning"` - User warned
- `"deleted"` - Content deleted
- `"banned"` - User banned

**Response (200 OK):**

```json
{
  "success": true
}
```

---

### Maintenance Endpoints

Administrative endpoints for privacy hardening and data migration.

#### GET /api/admin/maintenance/privacy-status

Get encryption and privacy protection status for all data types.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
{
  "totalUsers": 150,
  "emailProtection": {
    "hashed": 150,
    "encrypted": 150,
    "plaintext": 0,
    "migrationNeeded": 0
  },
  "waveParticipation": {
    "totalWaves": 42,
    "encryptedWaves": 42,
    "cacheStats": {
      "waveCount": 42,
      "userCount": 85,
      "totalMappings": 312,
      "encryptionEnabled": true
    },
    "migrationNeeded": 0
  },
  "pushSubscriptions": {
    "totalUsers": 75,
    "totalSubscriptions": 120,
    "encryptedUsers": 75,
    "cacheStats": {
      "userCount": 75,
      "subscriptionCount": 120,
      "encryptionEnabled": true
    },
    "migrationNeeded": 0
  },
  "crewMembership": {
    "totalCrews": 8,
    "encryptedCrews": 8,
    "cacheStats": {
      "crewCount": 8,
      "userCount": 45,
      "totalMappings": 45,
      "encryptionEnabled": true
    },
    "migrationNeeded": 0
  },
  "config": {
    "emailEncryptionEnabled": true,
    "waveParticipationEncryptionEnabled": true,
    "pushSubscriptionEncryptionEnabled": true,
    "crewMembershipEncryptionEnabled": true,
    "activityLogRetentionDays": 30,
    "sessionMaxAgeDays": 30
  }
}
```

---

#### POST /api/admin/maintenance/migrate-emails

Migrate existing plaintext emails to encrypted storage.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
{
  "success": true,
  "migrated": 25,
  "message": "Migrated 25 users to encrypted email storage"
}
```

**Notes:**
- Requires `EMAIL_ENCRYPTION_KEY` environment variable
- Creates SHA-256 hash for lookup and AES-256-GCM encrypted copy for password reset

---

#### POST /api/admin/maintenance/migrate-wave-participants

Migrate wave participation data to encrypted storage.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
{
  "success": true,
  "migratedWaves": 42,
  "message": "Migrated 42 waves to encrypted storage"
}
```

**Notes:**
- Requires `WAVE_PARTICIPATION_KEY` environment variable
- Encrypts participant lists per wave using AES-256-GCM
- Server uses in-memory cache for runtime lookups

---

#### POST /api/admin/maintenance/migrate-push-subscriptions

Migrate push subscription data to encrypted storage.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
{
  "success": true,
  "migratedUsers": 75,
  "migratedSubscriptions": 120,
  "message": "Migrated 75 users with 120 push subscriptions to encrypted storage"
}
```

**Notes:**
- Requires `PUSH_SUBSCRIPTION_KEY` environment variable
- Encrypts subscription lists per user using AES-256-GCM
- User identified by SHA-256 hash for deduplication

---

#### POST /api/admin/maintenance/migrate-crew-members

Migrate crew membership data to encrypted storage.

**Authentication:** Required

**Authorization:** Admin only

**Response (200 OK):**

```json
{
  "success": true,
  "migratedCrews": 8,
  "message": "Migrated 8 crews to encrypted storage"
}
```

**Notes:**
- Requires `CREW_MEMBERSHIP_KEY` environment variable
- Encrypts member lists per crew using AES-256-GCM
- Plaintext table kept for metadata (role, joined_at)
- Server uses in-memory cache for runtime lookups

---

### Health Endpoint

#### GET /api/health

Check server health status.

**Authentication:** Not required

**Response (200 OK):**

```json
{
  "status": "ok",
  "timestamp": "2025-12-09T12:00:00.000Z"
}
```

---

## WebSocket API

Cortex uses WebSockets for real-time bidirectional communication.

**WebSocket URL:** `ws://localhost:3001` (development)

### Connection Flow

1. **Connect:** Client establishes WebSocket connection
2. **Authenticate:** Client sends `auth` message with JWT token
3. **Receive Events:** Server broadcasts events to connected clients
4. **Send Events:** Client can send typing indicators and heartbeat pings

### Authentication

After connecting, clients must authenticate by sending:

```json
{
  "type": "auth",
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

**Server Response (Success):**

```json
{
  "type": "auth_success",
  "userId": "user-550e8400-e29b-41d4-a716-446655440000"
}
```

**Server Response (Error):**

```json
{
  "type": "auth_error",
  "error": "Invalid token"
}
```

### Heartbeat

Client should send periodic ping messages to keep connection alive:

```json
{
  "type": "ping"
}
```

**Server Response:**

```json
{
  "type": "pong"
}
```

**Server Heartbeat:**

- Server sends native WebSocket ping every 30 seconds
- Connections that don't respond are terminated

### Client-Sent Events

#### Typing Indicator

Notify other wave participants that user is typing:

```json
{
  "type": "user_typing",
  "waveId": "wave-550e8400-e29b-41d4-a716-446655440000"
}
```

**Notes:**

- Throttled on client-side (typically every 2-3 seconds)
- Only sent to other participants in the wave
- Automatically expires after a few seconds

### Server-Broadcast Events

#### new_ping (v2.0.0+)

New ping created in a wave. Legacy `new_message` event also broadcast for backward compatibility.

```json
{
  "type": "new_ping",
  "data": {
    "id": "ping-880e8400-e29b-41d4-a716-446655440005",
    "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
    "authorId": "user-550e8400-e29b-41d4-a716-446655440000",
    "sender_name": "Malcolm Reynolds",
    "content": "This is a new ping",
    "created_at": "2025-12-09T12:05:00.000Z"
  }
}
```

---

#### ping_edited (v2.0.0+)

Ping was edited. Legacy `message_edited` event also broadcast for backward compatibility.

```json
{
  "type": "ping_edited",
  "data": {
    "id": "ping-880e8400-e29b-41d4-a716-446655440005",
    "content": "Updated ping content",
    "edited_at": "2025-12-09T12:10:00.000Z"
  }
}
```

---

#### ping_deleted (v2.0.0+)

Ping was deleted. Legacy `message_deleted` event also broadcast for backward compatibility.

```json
{
  "type": "ping_deleted",
  "pingId": "ping-880e8400-e29b-41d4-a716-446655440005",
  "waveId": "wave-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### new_message (legacy)

New message created in a wave. (Legacy event for backward compatibility)

```json
{
  "type": "new_message",
  "data": {
    "id": "msg-880e8400-e29b-41d4-a716-446655440005",
    "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
    "authorId": "user-550e8400-e29b-41d4-a716-446655440000",
    "sender_name": "Malcolm Reynolds",
    "content": "This is a new message",
    "created_at": "2025-12-09T12:05:00.000Z"
  }
}
```

---

#### message_edited (legacy)

Message was edited. (Legacy event for backward compatibility)

```json
{
  "type": "message_edited",
  "data": {
    "id": "msg-880e8400-e29b-41d4-a716-446655440005",
    "content": "Updated message content",
    "edited_at": "2025-12-09T12:10:00.000Z"
  }
}
```

---

#### message_deleted

Message was deleted.

```json
{
  "type": "message_deleted",
  "messageId": "msg-880e8400-e29b-41d4-a716-446655440005",
  "waveId": "wave-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### wave_created

New wave created.

```json
{
  "type": "wave_created",
  "wave": {
    "id": "wave-770e8400-e29b-41d4-a716-446655440002",
    "title": "New Mission",
    "privacy": "group",
    "createdBy": "user-550e8400-e29b-41d4-a716-446655440000",
    "createdAt": "2025-12-09T12:00:00.000Z"
  }
}
```

---

#### wave_updated

Wave title or privacy changed.

```json
{
  "type": "wave_updated",
  "wave": {
    "id": "wave-550e8400-e29b-41d4-a716-446655440000",
    "title": "Updated Mission Plan",
    "privacy": "private"
  }
}
```

---

#### wave_deleted

Wave was deleted by creator.

```json
{
  "type": "wave_deleted",
  "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
  "deletedBy": "user-550e8400-e29b-41d4-a716-446655440000",
  "wave": {
    "title": "Mission Planning"
  }
}
```

---

#### user_typing

Another user is typing in a wave.

```json
{
  "type": "user_typing",
  "waveId": "wave-550e8400-e29b-41d4-a716-446655440000",
  "userId": "user-660e8400-e29b-41d4-a716-446655440001",
  "userName": "Zoe Washburne",
  "timestamp": 1734567890000
}
```

---

#### contact_request_received

Received a new contact request.

```json
{
  "type": "contact_request_received",
  "request": {
    "id": "cr-550e8400-e29b-41d4-a716-446655440000",
    "fromUserId": "user-770e8400-e29b-41d4-a716-446655440002",
    "message": "Let's connect!"
  }
}
```

---

#### contact_request_accepted

Contact request was accepted.

```json
{
  "type": "contact_request_accepted",
  "requestId": "cr-550e8400-e29b-41d4-a716-446655440000",
  "userId": "user-660e8400-e29b-41d4-a716-446655440001"
}
```

---

#### contact_request_declined

Contact request was declined.

```json
{
  "type": "contact_request_declined",
  "requestId": "cr-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### contact_request_cancelled

Contact request was cancelled by sender.

```json
{
  "type": "contact_request_cancelled",
  "requestId": "cr-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### group_invitation_received

Received a new group invitation.

```json
{
  "type": "group_invitation_received",
  "invitation": {
    "id": "gi-550e8400-e29b-41d4-a716-446655440000",
    "groupId": "group-550e8400-e29b-41d4-a716-446655440000",
    "groupName": "Serenity Crew",
    "fromUserId": "user-550e8400-e29b-41d4-a716-446655440000",
    "message": "Join our crew!"
  }
}
```

---

#### group_invitation_accepted

Group invitation was accepted.

```json
{
  "type": "group_invitation_accepted",
  "invitationId": "gi-550e8400-e29b-41d4-a716-446655440000",
  "userId": "user-660e8400-e29b-41d4-a716-446655440001",
  "groupId": "group-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### group_invitation_declined

Group invitation was declined.

```json
{
  "type": "group_invitation_declined",
  "invitationId": "gi-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### group_invitation_cancelled

Group invitation was cancelled by sender.

```json
{
  "type": "group_invitation_cancelled",
  "invitationId": "gi-550e8400-e29b-41d4-a716-446655440000"
}
```

---

#### handle_request_reviewed

Handle change request was reviewed by admin.

```json
{
  "type": "handle_request_reviewed",
  "request": {
    "id": "hr-550e8400-e29b-41d4-a716-446655440000",
    "status": "approved",
    "newHandle": "captain_mal",
    "reviewedAt": "2025-12-09T12:00:00.000Z",
    "reason": null
  }
}
```

---

### Rate Limiting

WebSocket connections are rate-limited per IP:

- **Limit:** 10 connections per minute
- **Window:** 60 seconds
- **Action:** Connection closed with code 1008

---

### Connection Management

**Auto-Reconnect:** Clients should implement exponential backoff for reconnection

**Status Updates:**

- User status set to `"online"` on successful auth
- User status set to `"offline"` when all connections close

**Multi-Device Support:**

- Multiple WebSocket connections per user are supported
- Events broadcast to all connected clients for a user

---

## Appendix

### Environment Variables Reference

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | Server port |
| `JWT_SECRET` | *(required)* | Secret key for JWT signing. Outside development and test: not a published example, and at least 32 characters, or the server refuses to start (v2.185.9) |
| `JWT_EXPIRES_IN` | `7d` | JWT token expiration |
| `ALLOWED_ORIGINS` | `null` | CORS whitelist (comma-separated). Empty: the server's own address only, or any on a development or test server (v2.185.9) |
| `OUTBOUND_ALLOWED_PRIVATE` | `null` | Addresses or ranges on this machine or network, each with an optional port, that the server may connect to for allies, media servers, webhooks, feeds and push. Public ones need no entry; link-local ones can't be allowed (v2.185.9) |
| `SEED_DEMO_DATA` | `false` | Seed demo accounts in a new database. Development and test only; ignored elsewhere (v2.185.9) |
| `NODE_ENV` | *(unset = production rules)* | Only `development` or `test` permits the weaker modes; anything else, or nothing, is treated as production (batch 2B; since v2.185.9 for secrets, origins, https, demo accounts and private addresses too) |
| `USE_SQLITE` | *(required: `true`)* | SQLite storage. Without it, or with any value but `true`/`false`, the server refuses to start (batch 2, 2B) |
| `ALLOW_INSECURE_JSON_STORAGE` | `false` | Development and test only: allows the legacy JSON storage, only together with `SESSION_TRACKING_ENABLED=false`. No revocation, no ban check at sign-in. Refused in production |
| `SESSION_TRACKING_ENABLED` | `true` | Track and revoke access sessions; mandatory in production (`false` is refused unless `NODE_ENV` is `development` or `test`). With it on, a missing or unreadable session table stops the server from starting. Check a deployment with `node tools/check-session-config.mjs` |
| `GIPHY_API_KEY` | `null` | GIPHY API key for GIF search |
| `VAPID_PUBLIC_KEY` | `null` | VAPID public key for push notifications |
| `VAPID_PRIVATE_KEY` | `null` | VAPID private key for push notifications |
| `VAPID_EMAIL` | `mailto:admin@cortex.local` | VAPID contact email |
| `RATE_LIMIT_LOGIN_MAX` | `30` | Login requests per 15 minutes, per IP address and name |
| `RATE_LIMIT_LOGIN_IP_MAX` | ten times `RATE_LIMIT_LOGIN_MAX` | Login requests per 15 minutes from one IP address, whatever the names (v2.185.7) |
| `RATE_LIMIT_REGISTER_MAX` | `15` | Registration requests per hour |
| `RATE_LIMIT_API_MAX` | `300` | API requests per minute |
| `RATE_LIMIT_GIF_MAX` | `30` | GIF search requests per minute |
| `RATE_LIMIT_OEMBED_MAX` | `30` | oEmbed requests per minute |
| `LOCKOUT_THRESHOLD` | `15` | Failed login attempts before lockout |
| `LOCKOUT_DURATION_MINUTES` | `15` | Account lockout duration |
| `FEDERATION_ENABLED` | `false` | Enable server-to-server federation |
| `FEDERATION_NODE_NAME` | `null` | Server's public hostname for federation |

### Data Storage

**JSON Files (default):**

- `data/users.json` - User accounts
- `data/waves.json` - Waves and participants
- `data/messages.json` - Messages and history
- `data/groups.json` - Groups and members
- `data/handle-requests.json` - Handle change requests
- `data/contact-requests.json` - Contact requests
- `data/group-invitations.json` - Group invitations
- `data/moderation.json` - Blocks and mutes
- `data/reports.json` - Content reports
- `data/push-subscriptions.json` - Push notification subscriptions

**SQLite (optional):**

- `data/cortex.db` - Single database file
- Schema: `schema.sql` (14+ tables with indexes)
- Migration: `node migrate-json-to-sqlite.js`

### File Uploads

**Avatar Images:**

- Location: `uploads/avatars/`
- Format: `{userId}-{timestamp}.webp`
- Size: 256×256px, max 2MB input

**Message Images:**

- Location: `uploads/messages/`
- Format: `{userId}-{timestamp}.{ext}`
- Size: Max 1200×1200px, max 10MB input

**Static Serving:**

- `/uploads/avatars/` - Avatar images
- `/uploads/messages/` - Message images

---

## Federation Endpoints

Federation enables server-to-server communication for cross-instance waves. These endpoints require `FEDERATION_ENABLED=true`.

### Public Federation Endpoints

#### GET /api/federation/identity

Get this server's federation identity (public key). No authentication required.

**Response (200 OK):**

```json
{
  "nodeName": "cortex.example.com",
  "publicKey": "-----BEGIN PUBLIC KEY-----\nMIIBIjAN...",
  "keyId": "249a1511346f292e1347d5c8255609fe",
  "nextPublicKey": null,
  "nextKeyId": null,
  "createdAt": "2025-12-12T10:00:00.000Z",
  "protocolVersion": 2,
  "capabilities": ["decoy", "padding", "key-rotation"]
}
```

`publicKey` is always the key the server signs with by default. `nextPublicKey`/`nextKeyId` are set while a key replacement is being handed over (v2.147.0); an ally told of a new key checks it here as well. `keyId` is the first 32 hex characters of SHA-256 over the key's DER, the fingerprint admins compare.

**Response (404 Not Found):** Federation not enabled or identity not configured.

---

### Federation key handover (v2.147.0)

A server's key is replaced by handshake: nothing changes for an ally until it has confirmed the new key. Design: `docs/federation-keys/README.md`.

#### POST /api/federation/key-rotation

An ally announces its next key. **Authentication:** HTTP Signature with the ally's **current** key.

```json
{ "nodeName": "a.example", "newPublicKey": "-----BEGIN PUBLIC KEY-----…", "newKeyId": "…",
  "proofDate": "Mon, 23 Nov 2026 16:00:00 GMT", "proof": "<base64 RSA-SHA256 by the new key>" }
```

The proof signs `cortex-key-rotation\n<from>\n<to>\n<newKeyId>\n<proofDate>` and must be under 5 minutes old. The receiver also fetches the announcer's `/api/federation/identity` from its stored address and requires `nextKeyId`/`nextPublicKey` to match. Stored before answering; repeats get the same answer.

- **200** `{ "received": "<newKeyId>" }`: the announcer counts this ally as confirmed only on this answer.
- **400:** the announcement is malformed, or the key id doesn't match the key.
- **401:** bad signature, not signed with the current key, or a stale or invalid proof.
- **409:** the announcer's identity page does not list the key.
- **502:** the identity page could not be read.

From then on the receiver accepts the ally's current key or the new one. The first request that verifies with the new key makes it the key. The old key stays accepted for 5 minutes after that.

#### POST /api/federation/key-rotation/withdraw

The ally cancelled a next key: `{ "nodeName": "a.example", "keyId": "…" }`. Signed with its current key; the receiver also accepts the ally's previous key at any age. Clears the stored next key if the id matches. **200** `{ "withdrawn": "<keyId>" }`.

#### Admin

All require an admin. Those marked **step-up** need `X-Step-Up-Token`.

- **`POST /api/admin/federation/key-rotation`** (step-up): starts a replacement.
  - It makes the next key, tells every active and suspended ally at once, and answers with `keyRotation`.
  - **409** `KEY_ROTATION_IN_PROGRESS` when a replacement is already under way, or `PAIRING_IN_PROGRESS` while a pairing is outstanding.
  - With no active ally, it completes at once.
- **`POST /api/admin/federation/key-rotation/retry`:** tells every ally that hasn't answered again now. Otherwise this happens every 10 minutes, with no cap (`FEDERATION_KEY_RETRY_MS`).
- **`POST /api/admin/federation/key-rotation/cancel`** (step-up): deletes the next private key and sends withdrawals. **409** `KEY_ROTATION_CONFIRMED` once any ally has confirmed.
- **`POST /api/admin/federation/identity/replace-now`** (step-up): the key was exposed.
  - Body: `{ "confirm": "<this server's name>" }`.
  - Replaces the key at once and tells no ally. Answers `{ keyId, cutOff: [...] }`.
  - Each ally's admin must then re-run `POST /api/admin/federation/nodes/:id/handshake`. It now answers `keyChanged`, `keyId` and `previousKeyId`.
- **`GET /api/admin/federation/status`** adds `keyId` and `keyRotation`:
  - `keyRotation` is `null`, or `{ inProgress, startedAt, nextKeyId, allies: [{ nodeName, state, attempts, lastAttemptAt, lastError, suspended }], withdrawals }`;
  - `state` is `confirmed`, `waiting` or `not-yet-told`.
- **`GET /api/admin/federation/nodes`** adds each ally's `keyId` and `nextKeyId`.

**`POST /api/admin/federation/identity` refusals:**
- **409** `USE_KEY_ROTATION` for `regenerateKeys` once an identity exists.
- **409** `NAME_CHANGE_WITH_ALLIES` for a name change while any ally is active, suspended or pairing.

**Queue:** a `401` from an ally no longer uses up a delivery attempt. The message is retried for up to 7 days.

---

### Server-to-Server Endpoints

These endpoints require HTTP Signature authentication from a trusted federation node.

#### POST /api/federation/inbox

Receive signed messages from other servers. This is the main entry point for federated content delivery.

**Authentication:** HTTP Signature (RSA-SHA256)

**Request Body:**

```json
{
  "id": "msg-uuid-12345",
  "type": "wave_invite | new_ping | ping_edited | ping_deleted | user_profile | heartbeat",
  "payload": { ... }
}
```

**Message Types:**

| Type | Description | Payload |
|------|-------------|---------|
| `wave_invite` | Invite local user to federated wave | `{ wave, participants, invitedUserHandle }` |
| `new_ping` | New ping in federated wave. To the wave's own server, `author.id` and `author.handle` are required (Batch 3B): a post that doesn't name its author is refused, as is one by someone removed from or who left the wave. | `{ ping, originWaveId, author }` |
| `ping_edited` | Ping edited. From the wave's server to a copy, or (Batch 3B) from a copy's server to the wave's server for one of its own people's pings, which the wave's server then relays. Applied only if newer than the text held (`version`, else `editedAt`). | `{ pingId, originWaveId, content, editedAt, version }` |
| `ping_deleted` | Ping deleted, in the same two directions. A delete for a ping not held yet is kept as a tombstone under the sender's name, so the ping is stored deleted when it arrives if that server may delete it: the wave's own server (on a copy) or the author's (Batch 3B). | `{ pingId, originWaveId }` |
| `user_profile` | User profile update | `{ user }` |
| `heartbeat` | Connectivity test | `{}` |

**Responses.** A 2xx tells the sender to stop retrying, so it is given only when the message is settled (2026-12, CORTEX-FED-001):

| Answer | Meaning | The sender |
|---|---|---|
| `200 { success: true, processed: true }` | Applied: its writes and its receipt committed together. Live updates, push and messages to other servers go out after the commit. A write that fails, such as one ping of a wave broadcast's history, rolls the whole message back (`500`); only a part that can never be stored, such as a malformed ping, is skipped. | stops |
| `200 { success: true, rejected: true }` | Refused for good, such as a malformed payload, a wave the sender isn't in, or plain text into an encrypted wave. Recorded with the reason. | stops |
| `200 { success: true, duplicate: true }` | This sender's message with this `id` was already applied. Nothing is done again. | stops |
| `200 { success: true, duplicate: true, rejected: true }` | It was already refused. The refusal is repeated, so a sender whose first answer was lost does not take the duplicate for delivery. (v2.182.0 answered `{ success: true, duplicate: true }` here too.) | stops |
| `409 { error, code: 'NOT_YET' }` | Not applied yet: it needs something that hasn't arrived, such as an edit of a ping not held here (Batch 3B). Nothing is marked done; the receipt's last error says "not yet". | retries later |
| `500 { error }` | Not applied: everything it wrote was rolled back and nothing went out. The failure is recorded. | retries, and the retry is applied |
| `400` | No `id` or `type`. | — |

**Notes:**

- **Messages are known by their sender and `id` together.** The same `id` from two servers is two messages.
- **Every try is recorded** in `federation_inbox_receipts`, with its status, attempts and last error, for 30 days. That is longer than any sender retries.
- **Earlier messages:** those that arrived before 2026-12 and were never applied are counted in a warning at start. Their contents were never stored, so they can't be replayed.
- **Rate limit:** 500 requests per minute per node.

**How a Cortex sender treats the answer (2026-12, CORTEX-FED-002).** Every message is written to the sender's outgoing queue before it is sent, and one sender at a time claims it:

| Answer | Sender |
|---|---|
| 2xx with `{ success: true }` | Delivered, unless `rejected: true`, which is recorded as refused. Not sent again. |
| 2xx without it | Not an acknowledgement (a page from a proxy in the way, a body that failed or didn't parse): temporary. |
| 401 | The servers disagree about a key (v2.147.0). Tried again without counting an attempt, until the retry window ends. |
| 408, 409, 425, 429, 5xx, no answer | Temporary. "No answer" includes an answer whose body doesn't finish within the request's 15 s, or is larger than 16 KB. Tried again after 5, 25, then every 60 minutes. One failure holds that ally's other messages for 30 s, doubling to 15 minutes, so a server that is down is probed rather than flooded. |
| any other 4xx (403 included) | Refused for good. Recorded, and not retried. |

- **Retry window:** 7 days from when the message was written. After that it is recorded as `expired`.
- **A suspended ally** is sent nothing. Its messages wait, without using attempts, and are sent if it is restored within the window.
- **Blocking or removing an ally** cancels what waited for it, including if it is unblocked or paired again later.
- **A message about a wave is checked again when it is sent.** If the ally is no longer one of the wave's servers, or the ping was deleted or has expired, it is cancelled.
- **A wave broadcast is the wave as it is when sent.** Its audience, settings and history are rebuilt at each try under the same message `id`, never sent as the snapshot written to the queue. History leaves out deleted and expired pings.
- **An action and its outgoing messages commit together.** The ping, edit, key change, invitation or setting is written in the same transaction as its rows in the queue, so a process that stops between them loses neither.
  - **A row that can't be written rolls its action back** (since review round 2). `POST /api/waves/:id/invite-federated` → 500 `INVITE_NOT_SAVED`, with nobody invited. `POST /api/waves` keeps the wave and lists the people elsewhere under `notInvited`, to invite again. `PUT /api/waves/:id`, `POST /api/waves/:id/broadcast` and `/rebroadcast` → 500.
  - **Promoting a wave** (`PUT /api/waves/:id` with `privacy: 'crossServer'`) writes its privacy, audience, origin and broadcast rows together, with a row for each ally the broadcast goes to, suspended ones included; they get it once restored.
  - **`POST /api/waves/:id/key-grant-remote`** settles the request only when the grant's row is written. If the server it goes to can't be sent to (pending or blocked), nothing is queued and the request stays open: 409 `ALLY_UNAVAILABLE`, `stored: 0`. A grant passed on by the wave's server (inbox `wave_key_grant_relay`) is not acknowledged while the asker's server can't be sent to: the inbox answers 500 and the sending server retries it.
  - **Accepting an encrypted invitation** (`POST /api/wave-invitations/:id/accept`) succeeds even if its key request can't be written; the device asks later (`POST /api/waves/:id/key-request`).
  - **Every async route that writes to the outbox** answers 500 when a write fails, rather than leaving the request unanswered.
- **The reason recorded** for a message that wasn't delivered is the status and the ally's error code, at most 160 characters. The ally's answer body is not stored.

---

#### GET /api/federation/users/:handle

Get a local user's public profile for remote servers.

**Authentication:** HTTP Signature (RSA-SHA256)

**Response (200 OK):**

```json
{
  "user": {
    "id": "user-uuid",
    "handle": "mal",
    "displayName": "Malcolm Reynolds",
    "avatar": "M",
    "avatarUrl": "/uploads/avatars/user-uuid.webp",
    "bio": "Captain of Serenity",
    "createdAt": "2025-01-01T00:00:00.000Z"
  }
}
```

---

### User Federation Endpoints

#### GET /api/users/resolve/:identifier

Resolve a user identifier (local or federated).

**Authentication:** Required (JWT)

**Parameters:**

- `:identifier` - Local handle (`mal`) or federated (`@mal@other-server.com`)

**Response (200 OK) - Local User:**

```json
{
  "user": {
    "id": "user-uuid",
    "handle": "mal",
    "displayName": "Malcolm Reynolds",
    "avatar": "M",
    "avatarUrl": "/uploads/avatars/user-uuid.webp",
    "bio": "Captain of Serenity",
    "isLocal": true
  }
}
```

**Response (200 OK) - Federated User:**

```json
{
  "user": {
    "id": "remote-user-uuid",
    "handle": "zoe",
    "displayName": "Zoe Washburne",
    "avatar": "Z",
    "avatarUrl": null,
    "bio": "First mate",
    "isLocal": false,
    "nodeName": "other-server.com"
  }
}
```

---

### Admin Federation Endpoints

These endpoints require admin authentication.

#### GET /api/admin/federation/status

Get federation status and configuration.

**Authentication:** Required (Admin)

**Response (200 OK):**

```json
{
  "enabled": true,
  "configured": true,
  "nodeName": "cortex.example.com",
  "nodeCount": 2,
  "activeNodes": 1,
  "publicKey": "-----BEGIN PUBLIC KEY-----\nMIIBIjAN..."
}
```

---

#### POST /api/admin/federation/identity

Generate server identity (RSA keypair). Only callable if no identity exists.

**Authentication:** Required (Admin)

**Response (201 Created):**

```json
{
  "success": true,
  "identity": {
    "nodeName": "cortex.example.com",
    "publicKey": "-----BEGIN PUBLIC KEY-----\nMIIBIjAN...",
    "createdAt": "2025-12-12T10:00:00.000Z"
  }
}
```

---

#### GET /api/admin/federation/nodes

List all federation nodes.

**Authentication:** Required (Admin)

**Response (200 OK):**

```json
{
  "nodes": [
    {
      "id": "node-uuid",
      "nodeName": "other-cortex.example.com",
      "baseUrl": "https://other-cortex.example.com",
      "publicKey": "-----BEGIN PUBLIC KEY-----\n...",
      "status": "active",
      "lastContactAt": "2025-12-12T10:30:00.000Z",
      "failureCount": 0,
      "createdAt": "2025-12-12T10:00:00.000Z"
    }
  ]
}
```

**Node Status Values:**

| Status | Description |
|--------|-------------|
| `pending` | Added but not yet connected |
| `active` | Connected and exchanging messages |
| `suspended` | Temporarily disabled |
| `blocked` | Permanently blocked |

---

#### POST /api/admin/federation/nodes

Add a new federation node.

**Authentication:** Required (Admin)

**Request Body:**

```json
{
  "nodeName": "other-cortex.example.com",
  "baseUrl": "https://other-cortex.example.com"
}
```

**Response (201 Created):**

```json
{
  "success": true,
  "node": {
    "id": "node-uuid",
    "nodeName": "other-cortex.example.com",
    "baseUrl": "https://other-cortex.example.com",
    "status": "pending",
    "createdAt": "2025-12-12T10:00:00.000Z"
  }
}
```

---

#### DELETE /api/admin/federation/nodes/:id

Remove a federation node.

**Authentication:** Required (Admin)

**Response (200 OK):**

```json
{
  "success": true
}
```

---

#### GET /api/admin/federation/queue

Delivery in both directions (2026-12, CORTEX-FED-001, CORTEX-FED-002). Message contents are never returned.

**Authentication:** Required (Admin)

**Response (200 OK):**

```json
{
  "retryWindowDays": 7,
  "outgoing": [{ "node": "b.example", "status": "delivered", "n": 12 }],
  "outgoingProblems": [{ "id": "…", "targetNode": "b.example", "messageType": "new_ping", "status": "expired",
                        "attempts": 9, "lastError": "fetch failed (gave up after the retry window)",
                        "createdAt": "…", "finishedAt": "…" }],
  "incoming": [{ "node": "b.example", "status": "processed", "n": 30 }],
  "incomingProblems": [{ "sourceNode": "b.example", "envelopeId": "…", "messageType": "ping_edited", "status": "rejected",
                        "attempts": 1, "lastError": "no copy of that wave here", "receivedAt": "…" }]
}
```

- **Outgoing states:**
  - `pending`: waiting;
  - `sending`: claimed;
  - `delivered`;
  - `rejected`: refused by the ally;
  - `expired`;
  - `cancelled`;
  - `failed`: from before 2026-12.
- **Incoming states:**
  - `received`: tried and not applied;
  - `processed`;
  - `rejected`.
- **Kept:** undelivered and refused messages for 30 days, delivered ones for 7.

---

#### POST /api/admin/federation/queue/:id/retry

Send again a message that `expired`, `failed` or was `cancelled`, to an ally that is active now. Its retry window starts again, and it is tried at once. It is still checked against the wave first: a ping deleted since then is not sent.

**Authentication:** Required (Admin)

**Responses:**
- `200 { success: true }`;
- `409 NOT_RETRIABLE`: a refused message, one already delivered or waiting, or an ally that isn't active;
- `503`: the queue could not be written.

---

#### POST /api/admin/federation/nodes/:id/handshake

Initiate handshake with a federation node to exchange public keys.

**Authentication:** Required (Admin)

**Response (200 OK):**

```json
{
  "success": true,
  "node": {
    "id": "node-uuid",
    "nodeName": "other-cortex.example.com",
    "status": "active",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n..."
  }
}
```

**Notes:**

- Fetches the remote server's public key
- Updates local node record with the key
- Node status changes to `active` on success

---

### HTTP Signature Format

Server-to-server requests use HTTP Signatures (RSA-SHA256) for authentication.

**Signature Header Format:**

```
Signature: keyId="https://server.com/api/federation/identity#main-key",
           algorithm="rsa-sha256",
           headers="(request-target) host date digest",
           signature="base64-encoded-signature"
```

**Required Headers:**

| Header | Description |
|--------|-------------|
| `Host` | Target server hostname |
| `Date` | RFC 2822 formatted date |
| `Digest` | SHA-256 hash of request body (if present) |
| `Signature` | HTTP Signature header |

**Example Request:**

```bash
curl -X POST https://other-server.com/api/federation/inbox \
  -H "Host: other-server.com" \
  -H "Date: Thu, 12 Dec 2025 10:00:00 GMT" \
  -H "Digest: SHA-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=" \
  -H "Signature: keyId=\"https://my-server.com/api/federation/identity#main-key\",algorithm=\"rsa-sha256\",headers=\"(request-target) host date digest\",signature=\"...\"" \
  -H "Content-Type: application/json" \
  -d '{"id":"msg-1","type":"ping","payload":{}}'
```

---

### Federation Database Tables

| Table | Description |
|-------|-------------|
| `server_identity` | Server's RSA keypair (singleton) |
| `federation_nodes` | Trusted federation partners |
| `remote_users` | Cached profiles from other servers |
| `remote_pings` | Cached pings from federated waves |
| `wave_federation` | Wave-to-node relationships |
| `federation_queue` | The outbox: every outgoing message, claimed before sending, with its outcome (2026-12) |
| `federation_inbox_receipts` | What the inbox did with each message, by sender and id (2026-12) |
| `federation_inbox_log` | Inbound deduplication before 2026-12, read only |

---

## Cross-Port Authentication Endpoints

*(v2.56.0)* Cross-Port Authentication lets a user sign in to a **guest** Cortex instance (Server B) using their identity from their **home** instance (Server A). Both servers must have federation enabled and mutually trust each other (each listed as an active federation node on the other). Approval happens in the browser on the home server; the server-to-server code exchange is authenticated with the existing federation HTTP signatures.

**Flow:** initiate (guest) → user approves (home) → callback with code (guest) → server-to-server exchange (home) → local session issued (guest).

**Security model:**
- Auth codes are single-use, expire in 10 minutes, and are bound to the issuing server.
- The guest server can only redeem a code if it is a trusted active federation node on the home server.
- Cross-port users receive 24-hour, non-renewable sessions (vs. the standard 7-day renewable local sessions) and cannot themselves grant cross-port access to other servers.
- `state`/`nonce` are validated end-to-end to prevent CSRF/replay.
- The home server is reached only at the address it was paired with, and only the home server a request was started for can finish it. Its standing is checked again after it answers, together with issuing the session (v2.185.13).

### POST /api/cross-port/initiate

Guest server (B). Validates that the named home server is a trusted active federation node, creates a pending request (with a server-generated `nonce`), and returns the URL of the home server's approval page. No auth required.

**Request Body:**
```json
{ "homeServerUrl": "cortex.example.com" }
```

**Response:** `200 OK`
```json
{ "redirectUrl": "https://cortex.example.com/cross-port-auth?from=...&from_url=...&request_id=...&nonce=...&callback=..." }
```

### GET /api/cross-port/request-info

Home server (A). Returns the trust status of the requesting guest server, used by the approval page (`CrossPortAuthView`) on load. No auth required.

**Query Parameters:**
- `from` — guest node hostname (required)
- `from_url` — guest base URL (optional)

**Response:** `200 OK`
```json
{ "trusted": true, "guestNode": "guest.example.com", "guestBaseUrl": "https://guest.example.com", "homeNode": "cortex.example.com" }
```

### POST /api/cross-port/approve

Home server (A). The signed-in user approves the request; issues a single-use auth code and returns the guest callback URL with `code` and `state` (the original nonce) appended. **Requires authentication.** Cross-port (`is_cross_port`) users are rejected with `403`.

**Request Body:**
```json
{ "guestNode": "guest.example.com", "callbackUrl": "https://guest.example.com/cross-port/callback", "nonce": "...", "requestId": "..." }
```

**Response:** `200 OK`
```json
{ "callbackUrl": "https://guest.example.com/cross-port/callback?code=...&state=..." }
```

### POST /api/cross-port/deny

Home server (A). The user denies the request; returns the guest callback URL with `error=denied`. **Requires authentication.**

**Request Body:**
```json
{ "guestNode": "guest.example.com", "callbackUrl": "https://guest.example.com/cross-port/callback", "nonce": "..." }
```

**Response:** `200 OK`
```json
{ "callbackUrl": "https://guest.example.com/cross-port/callback?error=denied&state=..." }
```

### POST /api/federation/cross-port/exchange

Home server (A). Server-to-server redemption of an auth code for the user's identity. Authenticated with a **federation HTTP signature** (`active` nodes only). The code must be unused, unexpired, and issued for the calling `guestNode`; it is marked used on success.

**Request Body:**
```json
{ "code": "...", "guestNode": "guest.example.com" }
```

**Response:** `200 OK`
```json
{ "userId": "...", "handle": "...", "displayName": "...", "avatar": null, "avatarUrl": null, "homeNode": "cortex.example.com" }
```

### POST /api/cross-port/session

Guest server (B). Validates `state` against the pending request, exchanges the code via the home server's exchange endpoint, creates a local stub user, and issues a 24-hour JWT. No prior auth required.

Since v2.185.13 `homeServerUrl` is optional and decides nothing: the home server is the one the request was started for, at its paired address. A different one answers 400. 403 if that server isn't an active ally, also when that changed while it was asked.

**Request Body:**
```json
{ "code": "...", "state": "...", "homeServerUrl": "cortex.example.com" }
```

**Response:** `200 OK`
```json
{ "token": "<24h-jwt>", "user": { "...": "cross-port stub identity" } }
```

---

## Public Portal Endpoints

*(v2.55.0)* The Public Portal exposes admin-selected, non-E2EE waves to anonymous readers at `/portal`. Public read endpoints require no authentication and are covered by the global API rate limiter; management endpoints are admin-only. E2EE-encrypted waves cannot be added, and encrypted pings within a portal wave are returned with `isEncrypted: true` and `content: null` rather than leaking ciphertext.

### GET /api/public/portal

Lists portal waves (ordered by display order). No auth required.

**Response:** `200 OK`
```json
{ "waves": [ { "waveId": "...", "title": "Announcements", "topic": null, "displayOrder": 0 } ] }
```

### GET /api/public/portal/:waveId/messages

Returns a wave's pings **newest-first**, paginated. No auth required.

**Query Parameters:**
- `limit` — page size (default 50, max 100)
- `before` — ping id cursor; returns messages older than it

**Response:** `200 OK`
```json
{
  "messages": [
    {
      "id": "ping-...",
      "content": "<sanitized html or null if encrypted>",
      "isEncrypted": false,
      "createdAt": "2026-06-25T12:00:00.000Z",
      "author": { "displayName": "...", "handle": "...", "avatarUrl": null, "avatar": null }
    }
  ],
  "hasMore": true,
  "waveId": "...",
  "waveTitle": "Announcements"
}
```

### GET /api/admin/portal/waves

Lists the non-E2EE, non-profile waves the admin can read (v2.185.5; every one on the server before), which may be added to the portal. **Admin only.**

### GET /api/admin/portal

Lists current portal waves with full metadata (`waveId`, `label`, `title`, `topic`, `privacy`, `displayOrder`, `addedAt`). **Admin only.**

### POST /api/admin/portal

Adds a wave to the portal. **Admin only.** Rejects a wave the admin can't read (`403 NOT_IN_WAVE`, v2.185.5), E2EE-encrypted waves (`400`) and duplicates (`409`). `POST /api/admin/bots/:id/permissions` and `POST /api/waves/:waveId/webhooks` ask the same of an admin, and so does `PUT /api/webhooks/:webhookId`, except to turn one off (`{ "enabled": false }` alone).

**Request Body:**
```json
{ "waveId": "...", "label": "Optional display label" }
```

### PATCH /api/admin/portal/:waveId

Updates a portal wave's `label`, `displayOrder`, `slug` and/or `eventsEnabled`. **Admin only.** Setting a new slug or switching its events on takes reading the wave (`403 NOT_IN_WAVE`, v2.185.5).

### DELETE /api/admin/portal/:waveId

Removes a wave from the portal. **Admin only.**

---

## Public Event Pages Endpoints

*(v2.68.0 – v2.72.0)* A wave's calendar can be published to login-free pages. **Nothing is public until an admin does two things**: adds the wave to the public portal *and* switches `PUBLISH EVENTS` on for it, having given it a URL slug. An unknown slug, a wave not in the portal, and a wave with events switched off all return an identical `404`, so these endpoints cannot be used to discover what waves a server has.

Slugs are normalised (`"News Updates!"` → `news-updates`), 2–48 characters, and checked against a reserved list so one can never shadow an application route. `server` is reserved for the server-wide event route below.

All endpoints here are unauthenticated. Public responses carry **RSVP counts only** — never an attendee's name or address.

### GET /api/public/events

Everything published on this server, in date order, with recurring events expanded into occurrences. Includes server-wide events only when the operator has switched on `publicServerEvents`, which **defaults off**.

**Query:** `past=1` to include past events.

**Response:** `200 OK`
```json
{
  "events": [
    {
      "id": "event-...", "title": "Read-through: Act I",
      "date": "2026-08-25", "time": "19:00", "endTime": "21:00",
      "location": "The Barn", "rsvpEnabled": true, "isOccurrence": false,
      "googleCalendarUrl": "https://calendar.google.com/calendar/render?...",
      "scope": "wave", "slug": "earnest", "source": "Earnest",
      "href": "/events/earnest/event-...",
      "rsvpCounts": { "going": 4, "maybe": 1, "not_going": 0, "guests": 6 }
    }
  ],
  "includesServerEvents": false
}
```

### GET /api/public/events/:slug

One wave's upcoming published events. `404` if the slug is unknown or the wave is not publishing.

### GET /api/public/events/:slug/:eventId

A single event. `?date=YYYY-MM-DD` selects one occurrence of a repeating event; a date the recurrence rule does not generate returns `404`.

### GET /api/public/events/server/:eventId

A server-wide event. Requires `publicServerEvents` to be switched on.

### GET /api/public/events/:slug/:eventId/ics
### GET /api/public/events/server/:eventId/ics

A calendar file for one event, honouring `?date=` for occurrences.

`googleCalendarUrl` *(v2.72.2)* is present on every event in every public response, built from the **occurrence in hand** — so adding one week of a repeating event adds that week, not the date the series is anchored on. All-day events use an exclusive end date, a timed event with no end time defaults to an hour, and an event running past midnight has its end date rolled to the next day.

### GET /api/public/events/:slug/calendar.ics

The whole published calendar for a wave, for subscribing once rather than adding events individually.

### POST /api/public/events/:slug/:eventId/rsvp
### POST /api/public/events/server/:eventId/rsvp

Guest RSVP — no account required. **The only unauthenticated write besides registration**, so it carries two independent limits: **10 per 15 minutes per IP** and **5 per hour per email address**. Either alone would leave an attacker rotating the other uncapped.

**Body:**
```json
{ "name": "Inara Serra", "email": "inara@example.com", "guestCount": 3, "status": "going" }
```

`status` is `going` (default), `maybe` or `not_going`. `guestCount` is 1–20. One RSVP per email per event — a repeat submission updates the existing one rather than adding a duplicate, matched case-insensitively.

**Response:** `201 Created` (new) or `200 OK` (updated)
```json
{ "success": true, "updated": false, "emailed": true,
  "counts": { "going": 5, "maybe": 1, "not_going": 0, "guests": 8 } }
```

Emails are stored encrypted with a hash for lookup. A confirmation carries a cancellation link; the token is stored only as a hash and is reissued with each reminder.

### DELETE /api/public/events/rsvp/:token

Cancels a guest RSVP using the token from its email. A spent token and a forged one return the same response (`{ "success": true, "removed": false }`), revealing nothing to someone guessing.

---

## Calendar & Events Endpoints

### GET /api/events

Events in a date range. **Query:** `from`, `to` (max 93 days apart), optional `scope` (`server,personal,wave`) and `category`. Recurring events are expanded into occurrences.

### GET /api/events/wave/:waveId

A wave's events, for anyone who can read the wave (v2.185.5; a participant row is not enough). `?upcoming=1` expands recurrences and returns only what is still to come (`&limit=` up to 20); without it, every event ever attached to the wave, unexpanded.

### POST /api/events

Creates an event. `scope` is `personal`, `wave` (requires `waveId`, a wave you can read and may post in: 403 otherwise, `POSTING_RESTRICTED` where only its staff post) or `server` (moderator+). `recurrence` is `weekly`, `biweekly`, `monthly` or `yearly`, and anything but `yearly` requires `recurrenceEndDate`.

Creating a **wave** event also posts an event card into that wave. The card stores only the event id and renders live, so edits and cancellations are reflected rather than frozen.

### PUT /api/events/:id

Updates an event, **including moving it between scopes**. Moving carries the same checks as creation: moderator+ for `server`, reading and posting in the target wave (not asked again of the wave it is already in), `waveId` required when scope is `wave`. Leaving wave scope clears the wave association.

**Who may change an event, or run it** (invitations, reminders, the register): whoever made it, the staff of its wave, someone holding `event.manage` in its channel, and server moderators — each only if they can read it. A personal event is its maker's alone (v2.185.6).

### DELETE /api/events/:id

Deletes an event. Any event card ping in a wave survives with its `event_id` cleared, so the conversation underneath a cancelled event is preserved.

### GET/POST/DELETE /api/events/:id/rsvp

Read, set, or withdraw your own RSVP.

`GET` returns member RSVPs, guest RSVPs (names only — **never addresses**), combined counts and your own answer. **Reading the attendee list takes being able to read the wave** (or ownership, for a personal event). Setting one is deliberately more permissive: a publicly published event accepts an RSVP from any signed-in user.

### GET /api/events/:id/ics

A calendar file for one event.

### GET /api/admin/events/:eventId/attendees

*(moderator+, for an event they can read: the server's, their own, or one in a wave they can read; 403 otherwise since v2.185.6)* Everyone who has responded — members and guests in one list, deduplicated on account email so somebody who did both is counted once. Each row is tagged `member` or `guest`; members appear by handle, guests by name and email. **The only endpoint that returns guest email addresses.**

**Query:** `format=csv` for a spreadsheet export. A cell that starts like a formula (`=`, `+`, `-`, `@`) gets a leading apostrophe, so a spreadsheet shows it as text.

### GET /api/admin/events

*(admin)* The events the admin can read, in date order: the server's, their own, and those of waves they can read. Before v2.185.6 it listed every event. **Query:** `limit` (default 50), `offset`.

### PUT/DELETE /api/admin/events/:id

*(admin)* Changes or deletes one of those (403 for any other).

---

## Instance Configuration Endpoints

*(v2.65.0)* Server-wide defaults, feature switches and branding.

### GET /api/instance-config

Public and unauthenticated — the login screen needs it before anyone has signed in. Deliberately narrow: **branding and feature flags only**, never preference defaults or anything operator-sensitive.

### GET/PUT /api/admin/instance-config

*(admin)* Full configuration. Preference defaults store **only explicit overrides** — `null` clears one back to the code default, and `false` is a real value, not an absence.

Feature switches answer *"on unless switched off"*, with one exception: **`publicServerEvents` defaults off** and must be switched on deliberately, because publishing server-wide events to the open internet is a disclosure rather than a UI change. It also fails **closed** if the configuration cannot be read.

Switching a feature off hides it in the client **and** refuses the matching API calls with `403 { "code": "FEATURE_DISABLED" }` — users cannot re-enable it for themselves.

A successful `PUT` sends every connected client the WebSocket event `instance_config_changed` (v2.118.1). It carries no fields; clients re-read the public `GET /api/instance-config`. Clients also re-read it when their socket reconnects.

---

## Invitations Endpoints

*(v2.67.0)* Invitation links, so a server can close registration without becoming impossible to join. Since v2.123.0 one link can be shared by a group.

### POST /api/admin/invites

*(moderator+; admin for role-granting invites)* Creates an invitation. Optionally tied to an email address, with a note and an expiry of 1/7/30/90 days.

`maxUses` *(v2.123.0)*: how many people may sign up on the link, 1–100, default 1. A link with more than one use must grant the `user` role and have no `email` (both refused with 400 otherwise): a shared link passed round a group must not make several moderators, and an email invitation is for one person. Each invitation in the list carries `maxUses`, `useCount` and `usedByHandles`.

**Only the SHA-256 hash of the token is stored.** The usable link is returned exactly once, at creation, and cannot be recovered afterwards — a leaked database yields no usable invitations. Revoke and reissue is the only path if a link is lost.

### GET /api/admin/invites
### DELETE /api/admin/invites/:id

List and revoke invitations.

### GET /api/invites/:token

Public and rate-limited. Validates a token before the signup form is filled in. Responses are deliberately uniform: a token that never existed, one already used, one revoked and one expired all return the same message, revealing nothing to somebody guessing tokens.

A use is taken **in the same transaction that creates the account** *(v2.123.0)*, so a failed signup does not spend one. Taking it is a conditional `UPDATE` (a use left, not revoked, not expired), so people racing for the last use cannot both get it; the loser gets the same 400 and **no account**. Before v2.123.0 the loser's account already existed when the claim failed, which let a second person in through a closed registration.

---

## Crawl Bar Endpoints

The Crawl Bar feature provides real-time stock quotes, weather data, and news headlines in a scrolling ticker. These endpoints require JWT authentication.

### Rate Limiting

| Endpoint | Limit |
|----------|-------|
| `/api/crawl/*` | 60 requests/minute (configurable via `RATE_LIMIT_CRAWL_MAX`) |

---

### GET /api/crawl/stocks

Get stock quotes for configured symbols.

**Authentication:** Required (JWT)

**Response (200 OK):**

```json
{
  "enabled": true,
  "stocks": [
    {
      "symbol": "AAPL",
      "price": 185.42,
      "change": 2.15,
      "changePercent": 1.17
    },
    {
      "symbol": "GOOGL",
      "price": 139.80,
      "change": -0.45,
      "changePercent": -0.32
    }
  ]
}
```

**Response (501 Not Configured):**

```json
{
  "enabled": false,
  "stocks": [],
  "error": "Stock data not configured"
}
```

---

### GET /api/crawl/weather

Get weather data for user's location.

**Authentication:** Required (JWT)

**Location Priority:**
1. User preference (`user.preferences.crawlBar.location`)
2. IP geolocation (automatic)
3. Server default location

**Response (200 OK):**

```json
{
  "enabled": true,
  "weather": {
    "temp": 72,
    "tempC": 22,
    "description": "Partly cloudy",
    "location": "New York, NY"
  },
  "alerts": [
    {
      "event": "Heat Advisory",
      "sender": "NWS",
      "description": "Heat advisory in effect until 8 PM EDT"
    }
  ]
}
```

**Response (501 Not Configured):**

```json
{
  "enabled": false,
  "weather": null,
  "alerts": [],
  "error": "Weather data not configured"
}
```

---

### GET /api/crawl/news

Get news headlines.

**Authentication:** Required (JWT)

**Response (200 OK):**

```json
{
  "enabled": true,
  "news": [
    {
      "title": "Breaking: Major announcement expected today",
      "source": "Reuters",
      "url": "https://example.com/article"
    },
    {
      "title": "Markets surge on positive economic data",
      "source": "Bloomberg",
      "url": "https://example.com/article2"
    }
  ]
}
```

**Response (501 Not Configured):**

```json
{
  "enabled": false,
  "news": [],
  "error": "News data not configured"
}
```

---

### GET /api/crawl/all

Get all crawl bar data in a single request (recommended for efficiency).

**Authentication:** Required (JWT)

**Response (200 OK):**

```json
{
  "stocks": {
    "enabled": true,
    "stocks": [
      { "symbol": "AAPL", "price": 185.42, "change": 2.15, "changePercent": 1.17 }
    ]
  },
  "weather": {
    "enabled": true,
    "weather": { "temp": 72, "description": "Partly cloudy", "location": "New York, NY" },
    "alerts": []
  },
  "news": {
    "enabled": true,
    "news": [
      { "title": "Breaking news headline", "source": "Reuters", "url": "https://..." }
    ]
  }
}
```

---

### PUT /api/profile/crawl-preferences

Update user's crawl bar preferences.

**Authentication:** Required (JWT)

**Request Body:**

```json
{
  "crawlBar": {
    "enabled": true,
    "showStocks": true,
    "showWeather": true,
    "showNews": true,
    "scrollSpeed": "normal",
    "tempUnits": "CF",
    "location": {
      "lat": 40.7128,
      "lon": -74.0060,
      "name": "New York, NY"
    }
  }
}
```

**Fields:**

| Field | Type | Description |
|-------|------|-------------|
| `enabled` | boolean | Show/hide crawl bar |
| `showStocks` | boolean | Show stock section |
| `showWeather` | boolean | Show weather section |
| `showNews` | boolean | Show news section |
| `scrollSpeed` | string | "slow", "normal", or "fast" |
| `tempUnits` | string | "F" (default), "C", "CF" (°C then °F) or "FC" (°F then °C), v2.120.0. Anything else keeps the current choice |
| `location` | object | Custom location override (optional) |
| `location.lat` | number | Latitude |
| `location.lon` | number | Longitude |
| `location.name` | string | Display name |

**Response (200 OK):**

```json
{
  "success": true,
  "crawlBar": {
    "enabled": true,
    "location": null,
    "showStocks": true,
    "showWeather": true,
    "showNews": true,
    "scrollSpeed": "normal",
    "tempUnits": "CF"
  }
}
```

`PUT /api/profile/preferences` accepts the same `crawlBar` object, with the same validation.

---

### GET /api/admin/crawl/config

Get server-wide crawl bar configuration.

**Authentication:** Required (Admin)

**Response (200 OK):**

```json
{
  "config": {
    "stock_symbols": ["AAPL", "GOOGL", "MSFT", "AMZN", "TSLA"],
    "news_sources": [],
    "default_location": {
      "lat": 40.7128,
      "lon": -74.0060,
      "name": "New York, NY"
    },
    "stock_refresh_interval": 60,
    "weather_refresh_interval": 300,
    "news_refresh_interval": 180,
    "stocks_enabled": true,
    "weather_enabled": true,
    "news_enabled": true,
    "apiKeys": {
      "finnhub": true,
      "openweathermap": true,
      "newsapi": true,
      "gnews": false
    }
  }
}
```

---

### PUT /api/admin/crawl/config

Update server-wide crawl bar configuration.

**Authentication:** Required (Admin)

**Request Body (all fields optional):**

```json
{
  "stock_symbols": ["AAPL", "GOOGL", "MSFT"],
  "default_location": {
    "lat": 34.0522,
    "lon": -118.2437,
    "name": "Los Angeles, CA"
  },
  "stock_refresh_interval": 60,
  "weather_refresh_interval": 300,
  "news_refresh_interval": 180,
  "stocks_enabled": true,
  "weather_enabled": true,
  "news_enabled": true
}
```

**Response (200 OK):**

```json
{
  "config": {
    "stock_symbols": ["AAPL", "GOOGL", "MSFT"],
    "default_location": {
      "lat": 34.0522,
      "lon": -118.2437,
      "name": "Los Angeles, CA"
    },
    "stocks_enabled": true,
    "weather_enabled": true,
    "news_enabled": true,
    "apiKeys": {
      "finnhub": true,
      "openweathermap": true,
      "newsapi": true,
      "gnews": false
    }
  }
}
```

---

### Crawl Bar Database Tables

| Table | Description |
|-------|-------------|
| `crawl_config` | Server-wide crawl bar configuration (singleton) |
| `crawl_cache` | External API response caching with TTL |

---

### External API Integrations

| Provider | Endpoint | Cache TTL | Free Tier |
|----------|----------|-----------|-----------|
| **Finnhub** | Stock quotes | 60 seconds | 60 calls/min |
| **OpenWeatherMap** | Weather data | 5 minutes | 1,000 calls/day |
| **NewsAPI.org** | News headlines | 3 minutes | 100 calls/day (dev only) |
| **GNews.io** | News headlines (backup) | 3 minutes | 100 calls/day |
| **ip-api.com** | IP geolocation | Per session | 45 calls/min |

---

**End of Documentation**

For more information, see:

- [Project README](../README.md)
- [GitHub Repository](https://github.com/Farhold-Labs/cortex)


## List order (v2.121.0)

The sidebar keeps the order people give it rather than sorting by last activity. Anything not placed lists after the placed items, oldest first, so a new wave arrives at the bottom.

| Method | Path | Who | Notes |
|---|---|---|---|
| PUT | `/api/profile/list-order` | yourself | `{ waves?: [waveId…], communities?: [communityId…] }`, each the whole order (up to 5000 / 500). A list left out is kept. Waves you cannot read and Communities you are not in are dropped. → `{ waves, communities }` (how many were kept). Stored encrypted under `WAVE_PARTICIPATION_KEY`. Your other devices get `list_order_changed` |
| PUT | `/api/communities/:id/channel-order` | `channel.manage` | `{ channelIds: [...] }`: those first, in that order; the Community's other channels keep their relative order after them. Ids from elsewhere are ignored. Audited `channel.reorder` |
| PUT | `/api/communities/:id/channels/:channelId/wave-order` | `channel.manage` in the channel | `{ waveIds: [...] }` (up to 500): placed 0…n-1. Waves you cannot read, or that are not in this channel, are ignored without saying so, so the call cannot be used to ask where a wave is; the channel's other waves lose their place and list after. → `{ placed }`. Audited `channel.reorder_waves` |

Both shared routes push `community_order_changed` (`{ communityId }`) to the Community's members.

**Fields.** `GET /api/waves` (full and `minimal=true`) gives each wave `position` (your order, or `null`) and `channelPosition` (its channel's order, or `null`). `GET /api/communities/mine` returns your Communities in your order, then the rest by name. `GET /api/communities/:id/channels` adds `canManage` to each channel and `canManageChannels` to the response. A new channel goes after the existing ones unless `sortOrder` is given, and a wave moved into a channel starts unplaced.

## Expiring pings (v2.122.0)

A ping can carry an expiry, fixed when it is sent. At that time it is erased: content, reactions, read receipts, history, its pin, the notifications that quoted it, and the files its author attached. Timers are seconds, one of `300, 3600, 28800, 86400, 604800, 2419200` (5m, 1h, 8h, 1d, 1w, 4w); anything else → 400 `INVALID_EXPIRY`.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/pings` | a participant | adds `expiresIn` (seconds). With a wave timer the shorter of the two applies, so a longer choice is held to the wave's. Without `expiresIn` the wave timer applies, if any. `attachments: [path…]` (up to 50) names the uploads an **encrypted** ping carries, so they are erased with it; for plain pings the server reads them from the text. Only files the sender uploaded are counted. The ping returned has `expiresAt` (ISO or `null`) |
| PUT | `/api/pings/:id` | the author | 404 once expired. Uploads added in an edit expire with the ping |
| PUT | `/api/waves/:id` | owner or wave admin | `pingTtl`: a timer, or `null` / `0` for none. Applies to pings sent afterwards. Logged `set_ping_ttl`; a Verse-Wide origin re-broadcasts so other ports follow |

**Fields.** Pings carry `expiresAt` and `expired` (true once erased; a ping deleted by hand has `expiresAt: null` and `expired: false`). An expired ping reads as `content: ""`, `deleted: true`, `expired: true` from the moment it is due, before the sweep reaches it. Pins, search, feeds and federation backfill leave it out. Waves carry `pingTtl` (seconds or `null`) in `GET /api/waves` (full and `minimal=true`) and `GET /api/waves/:id`.

**WebSocket.** `pings_expired` (`{ waveId, pingIds }`) when the sweep (every 15 s, `PING_EXPIRY_SWEEP_MS`) erases pings. `wave_settings_changed` carries `pingTtl` when the timer changes.

**Federation.** `expiresAt` travels in `new_ping`, in wave broadcasts and in backfill; `pingTtl` travels in `wave_broadcast` and `wave_invite`. Each port erases its own copy at that time. A copy delivered after its expiry is stored as gone.

## Scoped external media sharing

See [Scoped Jellyfin/Plex media sharing](MEDIA-SECURITY.md) for the grant API, item authorization, proxied playback/HLS, revocation, and legacy-link migration.

## Direct calls (v2.145.0)

One person rings another, outside waves. Design: `docs/direct-calls/`. Needs LiveKit (503 without it). The server holds each call's state, and only the state decides who gets a token for the call's room, `call-<callId>`.

States: `ringing` → `answered` → `ended`; or `declined` (the callee said no), `cancelled` (the caller hung up first), `missed` (no answer in 45 s), `busy` (the callee was already ringing or in a call). A call as returned: `{ id, kind: 'audio'|'video', state, direction: 'outgoing'|'incoming', other: { id, handle, displayName, avatar, avatarUrl }, createdAt, answeredAt, endedAt, durationSeconds }`, always from the asker's side.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/calls` | anyone | `{ to: userId, kind }`. 201 `{ call }`. 403 `NOT_CONTACTS` unless each has the other as a contact; a block either way gives the same answer. 409 `IN_CALL` if you are already ringing or in one; 409 `BUSY` (with the `busy` call) if they are. 400 for yourself or a bad `kind`. Rate limited (`RATE_LIMIT_CALL_MAX`, 10/min) |
| GET | `/api/calls` | anyone | `{ calls, live }`: your last 50 calls, newest first, and the call ringing for you or live with you now, if any. Kept 90 days |
| GET | `/api/calls/:id` | the two people | `{ call }`; 404 for anyone else |
| POST | `/api/calls/:id/answer` | the callee | `ringing` → `answered`. Of two devices answering at once, one gets 200, the other 409 `NOT_RINGING` |
| POST | `/api/calls/:id/decline` | the callee | `ringing` → `declined`; does nothing otherwise |
| POST | `/api/calls/:id/end` | either | hang up: a ringing call becomes `cancelled` (caller) or `declined` (callee), an answered one `ended`. Already over is not an error |
| POST | `/api/calls/:id/decline-from-ring` | the ring's token | `{ token }`, no session (v2.146.0). DECLINE on the Android app's ring with the app closed. The token arrives in the ring's data message and declines that call only, while it rings. `{ state }`; a wrong token gets 404, like a call that doesn't exist. Rate limited as `/api/calls` |
| POST | `/api/calls/:id/token` | either | `{ token, url, roomName }`. The caller while it rings or once answered; the callee only once answered; 409 `NOT_JOINABLE` otherwise |

**The Android app's ring (v2.146.0).** An app registered for push with `features: ['call-ring']` (`POST /api/push/fcm/register`, which also takes `appVersion`) is sent an incoming call as a high-priority FCM data message, with no notification: `{ type: 'incoming_call', callId, callerName, kind, declineToken, expiresAt }` (milliseconds). When the call stops ringing, for any reason, it gets `{ type: 'call_ring_stop', callId, state }`. Other apps get the notification as before.

#### Client versions (v2.146.0)

| Method | Path | Who | What |
|--------|------|-----|------|
| POST | `/api/clients/report` | anyone signed in | `{ installId, platform, webVersion, appVersion }`. `installId` is a random id the install keeps (8 to 64 letters, digits, dashes); `platform` is `web`, `pwa`, `android`, `ios` or `desktop`. Versions that don't look like `2.146.0` are dropped. Stored by install, without the account |
| GET | `/api/admin/client-versions` | admins | `{ since, days, serverVersion, versions: [{ platform, webVersion, appVersion, installs, lastSeen }] }`, installs seen in the last 30 days |

- **WebSocket `direct_call`** `{ call }` goes to every device of both people on every change. A device that answered knows it; the others stop ringing.
- **Push.** The callee gets `incoming_call` (`tag: call-<id>`, `ring: true`), and on `missed`, `cancelled` or `busy` a `missed_call` notification with the same tag, which replaces it. The missed call is also a notification of type `missed_call`.
- **Ending without a hang-up.** An answered call ends when its room empties (LiveKit webhooks, or the 10 s roster reconcile), or after 30 s with nobody in it. A ring outlived by a restart is marked missed by a 15 s sweep. Every ending closes the room.
- **Contacts** from `GET /api/contacts` carry `mutual`: they have you as a contact too, so either of you can ring the other.

**Wave calls are announced (v2.145.0).** When a wave's call room goes from empty to someone, within two minutes of a call token being issued for it, the wave's people get WebSocket `wave_call_started` `{ waveId, startedBy }` and, by their wave-activity push preference, a quiet push. At most once per wave every 10 minutes. The app shows a JOIN banner in the wave from `call_presence`.

## Tabletop role-playing (v2.158.0)

Opt-in instance feature `ttrpg`: every route answers 403 `FEATURE_DISABLED` until an admin turns it on. Design: `docs/ttrpg/README.md`. A **table** is a wave with the game switched on. Waves with people on other servers can't be tables yet: 409 `TTRPG_LOCAL_ONLY`.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/waves/:id/table` | anyone who can read the wave | `{ table: { system, defaultVisibility, gms, isGm, canManage } \| null, canManage }` |
| PUT | `/api/waves/:id/table` | the wave's owner and admins | `{ system: 'dnd5e-2024'\|'generic', defaultVisibility: 'gm'\|'public', gms: [userId] }`. With no GMs, the wave's owner. Each GM must be able to read the wave (400 `GM_NOT_IN_WAVE`); at most 10. Sends WebSocket `wave_table_updated` `{ waveId }` |
| DELETE | `/api/waves/:id/table` | the wave's owner and admins | Switches the table off. Its rolls are kept |
| POST | `/api/waves/:id/rolls` | anyone who can post in the wave | `{ expression, visibility? }`, default the table's. The server rolls. 201 `{ roll }`. 400 `INVALID_DICE` with the reason; 409 `NOT_A_TABLE`; 403 `GM_ONLY` for `gm_secret` from a non-GM. Rate limited (`RATE_LIMIT_DICE_MAX`, 60/min per person) |
| GET | `/api/waves/:id/rolls` | anyone who can read the wave | `?ids=a,b` (at most 100), or the log: `?roller=&before=&limit=` (newest first, at most 200) |

**Notation** (`server/lib/dice.js`): `d20`, `3d6`, `d%`; `+`/`-` between groups and flat modifiers; `adv`/`dis` (`2d20kh1`/`2d20kl1`); `kh`/`k`/`kl`/`dh`/`dl` with a count; `r`/`ro` with a face (reroll at or under it, always or once). Spaces only around `+` and `-`. At most 100 dice, 1000 sides, 20 groups, 100 characters.

**A roll:** `{ id, waveId, rollerId, expression, terms, total, crit, visibility, pingId, createdAt, hidden: false }`. `terms[i]` is `{ type: 'mod', sign, value }` or `{ type: 'dice', sign, count, sides, keep, reroll, dice: [{ value, kept, rerolled }], subtotal }`. `crit` is `success` or `failure` for a lone kept d20, else null.

**Who sees it:** `public` is everyone's; `gm` the roller's and the GMs'; `gm_secret` (GMs only) the GMs'. Anyone else gets `{ id, waveId, rollerId, visibility, pingId, createdAt, hidden: true, expression }`, with `expression` null for `gm_secret`, and no result. This is decided on every read.

**Posting a roll:** `POST /api/pings` takes `rollId`. The roll must be the author's, in that wave, and not already posted, or 409 `ROLL_UNAVAILABLE` and no ping is made. The ping's content is the roll's label (encrypted in an encrypted wave) or `🎲 <expression>`. Pings carry `roll_id`.

### Character sheets (v2.159.0)

At a table only (409 `NOT_A_TABLE`), on one server (409 `TTRPG_LOCAL_ONLY`). A sheet is one blob: `data` is a JSON object as text in a plain wave, and ciphertext (base64, AES-GCM under the wave key, bound to `"cortex-sheet-v1" ‖ origin wave id ‖ sheet id`) with `encrypted: true`, `nonce` and `keyVersion` in an encrypted wave, where plain text is refused (400 `ENCRYPTION_REQUIRED`). At most 128 KB of JSON or 180 KB of ciphertext.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/waves/:id/sheets` | anyone who can read the wave | `{ sheets }`: the ones they may read (below) |
| GET | `/api/waves/:id/sheets/:sheetId` | anyone who may read it | `{ sheet }`; 404 for one they may not read |
| POST | `/api/waves/:id/sheets` | anyone who can post in the wave | `{ id: 'sheet-<uuid>', system: 'dnd5e-2024'\|'generic', visibility?: 'table'\|'gm', data, encrypted?, nonce?, keyVersion? }`. The device names the id, because an encrypted sheet is bound to it; 409 `SHEET_ID_TAKEN`. At most 10 each per table (409 `SHEET_LIMIT`). 201 `{ sheet }` |
| PUT | `/api/waves/:id/sheets/:sheetId` | its owner and the table's GMs | `{ baseVersion, data, …, visibility? }`. Written only if the sheet is still at `baseVersion`, else 409 `SHEET_CONFLICT` with the current `sheet`, which the device re-applies its change to. Only the owner changes `visibility` (403 `SHEET_OWNER_ONLY`); others get 403 `SHEET_READ_ONLY` |
| DELETE | `/api/waves/:id/sheets/:sheetId` | its owner and the table's GMs | |
| POST | `/api/waves/:id/sheets/:sheetId/owner` | the table's GMs | `{ userId, tokenIds? }` (v2.169.0): gives the sheet to someone at the table (400 `NOT_AT_TABLE`), and the named tokens with it (at most 50, tokens at this table only). 409 `SHEET_LIMIT` if they already have ten. The version moves on. The device names the tokens, since only it can read which sheet a token stands for |

**A sheet:** `{ id, waveId, ownerId, system, visibility, version, data, encrypted, nonce, keyVersion, updatedBy, createdAt, updatedAt, canEdit, isOwner }`. **Who may read it:** its owner, the table's GMs, and, when `visibility` is `table`, everyone who can read the wave; decided on every read. A change sends WebSocket `character_sheet_updated` `{ waveId, sheetId }` (to the wave, or for a GM-only sheet to its owner and the GMs); clients read it again. Rate limited (`RATE_LIMIT_SHEETS_MAX`, 120 writes a minute per person).

### The GM's tools (v2.160.0)

Same gates as sheets (a table, on one server). **Only GMs create, change or delete documents** (403 `GM_ONLY`), except that a player may create a `token` for the table that they own, and a token's owner may change or delete it (but not hide it); and anyone at the table may change a `loot` pile (v2.173.0: taking from it, checked by `baseVersion`, so two people can't take the same thing), though only GMs create, hide or delete one. Anyone at the table may create an `effect` (v2.177.0); it is owned by its creator (`ownerId` is always the creator; naming someone else is 403), and only its owner and the GMs change or delete it; a player can't make one GM-only. A document for the `table` is a blob like a sheet (JSON in a plain wave; ciphertext bound to `"cortex-tabledoc-v1" ‖ origin wave id ‖ doc id ‖ kind` in an encrypted one, else 400 `ENCRYPTION_REQUIRED`). **A `gm` one (v2.162.0) must be sealed with the GM key in every wave:** `{ keyScope: 'gm', encrypted: true, data, nonce, keyVersion }` with `keyVersion` a GM key version that exists, bound to `"cortex-gmdoc-v1" ‖ origin wave id ‖ doc id ‖ kind`, else 400 `GM_KEY_REQUIRED`; a `table` one with `keyScope: 'gm'` is 400. Documents carry `keyScope`.

| Kind | Audiences | |
|---|---|---|
| `encounter` | `table` | the order, round, turn; never a monster's HP |
| `encounter_gm` | `gm` | monster HP and AC, hidden combatants |
| `monster` | `gm` | a stat block |
| `note` | `gm` (default) or `table` | a GM note, or a handout when shared |
| `map` | `gm` (while prepared) or `table` | a map: picture, grid, fog (v2.166.0) |
| `token` | `table` or `gm` (hidden) | a token on a map; has an `ownerId` (v2.166.0) |
| `loot` | `table` | a pile of loot from an encounter: a fallen monster's or the spoils; anyone at the table may take from it (v2.173.0) |
| `effect` | `table` | a saving throw in an encounter (v2.177.0): name, ability, DC, damage dice, half or nothing on a success, the combatants who must save. Its damage roll carries the ref `fx:<effect id>:dmg` and each save `fx:<effect id>:<combatant id>`; the outcome is worked out from those rolls on a GM's device |

| Method | Path | Notes |
|---|---|---|
| GET | `/api/waves/:id/table-docs?kind=` | the ones this person may read: `table` ones for everyone at the table, `gm` ones for GMs |
| GET | `/api/waves/:id/table-docs/:docId` | 404 for one they may not read |
| POST | `/api/waves/:id/table-docs` | `{ id: 'doc-<uuid>', kind, audience?, data, encrypted?, nonce?, keyVersion? }`; 409 `DOC_ID_TAKEN`; at most 1000 a table (409 `DOC_LIMIT`) |
| PUT | `/api/waves/:id/table-docs/:docId` | `{ baseVersion, data, …, audience? }`; a stale one is 409 `DOC_CONFLICT` with the current `doc` |
| DELETE | `/api/waves/:id/table-docs/:docId` | |
| POST | `/api/waves/:id/table/map-image` | GMs only (v2.166.0): multipart `image` (JPG, PNG, WebP, at most 20MB), kept up to 4096 px a side as WebP and bound to the wave. `{ url, width, height }` |
| POST | `/api/waves/:id/table/turn` | `{ userId }`, GMs only: "It's your turn" (notification `ttrpg_turn` and push). 400 `NOT_AT_TABLE` for someone who can't read the wave |
| GET | `/api/waves/:id/table/gm-keys` | GMs only (v2.162.0): `{ version, gms, missing, needsRotation, lost, mine: [{ version, encryptedKey, nonce, wrappedBy, wrapperPublicKey }] }`. `gms` are the table's GMs who can read the wave; `needsRotation` when someone holding the current version isn't one; `lost` (v2.185.10) when no GM here holds it, so the next version should be made |
| POST | `/api/waves/:id/table/gm-keys` | GMs only: `{ version, keys: [{ userId, encryptedKey, nonce }] }`, the next version only (409 `GM_KEY_RACE`), wrapped for exactly the `gms` (400 `GM_KEY_RECIPIENTS`). The server records the caller and their public key as the wrapper. Sends `table_gm_key` `{ waveId }` to the GMs |
| POST | `/api/waves/:id/table/gm-keys/grant` | GMs only: `{ userId, keys: [{ version, encryptedKey, nonce }] }` to a GM lacking them; only versions the caller holds, never over one held. Returns `{ added, … }` |

A change sends WebSocket `table_doc_updated` `{ waveId, docId, kind }` (to the wave, or to the GMs for a GM-only one). **Rolls** (`POST /api/waves/:id/rolls`) take an optional `ref` (1–100 of `A-Z a-z 0-9 : _ -`, else 400 `INVALID_REF`), sent as WebSocket `table_roll` `{ waveId, rollId, ref }`; `GET /rolls?ref=<prefix>` lists rolls whose ref starts with it, each still through `rollView`. Systems: `dnd5e-2024`, `dnd5e-2014` (v2.160.0), `generic`.

## Voice channels (v2.118.0)

A Community channel of type `voice` is a LiveKit room that always exists, named `vc-<channelId>`. It holds no waves. Opt-in instance feature `voiceChannels` (403 `FEATURE_DISABLED` when off), on top of `communities`; it needs LiveKit. Design: `docs/communities/03-voice-channels.md`.

**Channel type.** `POST /api/communities/:id/channels` accepts `type: "voice"`, and with it `stage: true` (v2.119.0). It answers 403 when `voiceChannels` is off, 503 without LiveKit, and 400 for an unknown type. A channel cannot be converted to or from voice (`PATCH` → 400), but `PATCH { stage: true|false }` switches a voice channel to or from a stage (400 for other channels or a non-boolean). Channels carry `stage` (0/1). Starting or filing a wave in a voice channel → 409.

**Capabilities** (Community roles and channel overrides, deny wins, except that nothing is denied an owner since v2.185.7):

| Capability | Allows | Default roles |
|---|---|---|
| `voice.connect` | join and listen | all |
| `voice.speak` | publish a microphone | all |
| `voice.video` | publish a camera | all |
| `voice.screen` | share a screen | all |
| `voice.moderate` | server-mute, disconnect | owner, admin, moderator |

Communities created before v2.118.0 had these added to their built-in roles once, at upgrade.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/communities/:id/channels/:channelId/voice/token` | `voice.connect` in the channel | → `{ token, url, roomName, identity, userName, startMuted: true, can: { speak, video, screen, moderate }, rights: { speak, video, screen }, stage, onStage, cameraLimit, e2ee: { key, roomSid } }`. `can` is what may be published now (stage and camera limit applied), `rights` what the member's roles allow. The token's `canPublishSources` matches `can`; with nothing it has `canPublish: false`. TTL 10 min, dated now. 404 if the channel cannot be seen, 400 if not a voice channel, 409 when full (`limit`, 25) |
| GET | `/api/communities/:id/voice` | `channel.view` | `{ channels: { <channelId>: [{ userId, displayName, handle, avatar, avatarUrl, sources, onStage, speaker, hand }] }, stages: { <channelId>: bool } }` for every voice channel the caller can see |
| POST | `/api/communities/:id/channels/:channelId/voice/participants/:userId/mute` | `voice.moderate` and rank over them | mutes their microphone in the room; they may unmute. Audited `voice.mute` |
| DELETE | `/api/communities/:id/channels/:channelId/voice/participants/:userId` | `voice.moderate` and rank over them | disconnects them. Audited `voice.disconnect` |
| POST | `/api/communities/:id/channels/:channelId/voice/participants/:userId/move` | `voice.moderate` in both channels and rank over them | `{ channelId }`: another voice channel in the same Community. 409 if they lack `voice.connect` there or it is full. Their app gets `voice_move` and rejoins; if it has not left within 15 s it is removed. Audited `voice.move` (v2.119.0) |
| POST | `/api/communities/:id/channels/:channelId/voice/participants/:userId/speaker` | `voice.moderate` and rank over them | stage only: `{ speaker: true }` brings them up, `false` sends them to the audience; lowers their hand. Audited `voice.speaker` / `voice.audience` (v2.119.0) |
| POST | `/api/communities/:id/channels/:channelId/voice/hand` | in the room | stage only: `{ raised: true|false }` for yourself (v2.119.0) |
| POST | `/api/livekit/webhook` | LiveKit (signed) | `Content-Type: application/webhook+json`, verified with the API key and secret; 401 otherwise. Configure it in the LiveKit project as `https://<node>/api/livekit/webhook` |

**Access is re-checked, not just checked at join.**
- Every successful write to `/api/communities` or `/api/admin/communities`, every webhook join and every 10-second tick re-checks everyone in a voice room against `voice.connect`. A removed, banned or demoted member is disconnected.
- Deleting a voice channel or a Community closes its rooms.
- A room whose channel the node does not have is ignored. That is another node's room on a shared LiveKit project.

**What each person may publish is re-applied live** (v2.119.0), with LiveKit's UpdateParticipant, whenever it could change: a join or leave, a camera on or off, a role or override change, a stage change. LiveKit unpublishes anything no longer allowed.
- **Camera limit:** 6 cameras at once per channel (`voiceCamerasPerChannel`). With six on, nobody else may start one; a seventh that slips in is taken down (the latest goes), and its owner gets `voice_notice` `video_full`.
- **Stage:** hosts (`voice.moderate`) and people they bring up publish; the audience publishes nothing. Speaker and raised-hand flags live in the participant's LiveKit metadata, which only the server writes.

**Encryption.** Voice channel media is end-to-end encrypted against LiveKit. `e2ee.key` is an HMAC of the room's LiveKit session id (`roomSid`) under a secret derived from `JWT_SECRET`; LiveKit never receives it. A new room session means a new key. Clients that cannot encrypt (`isE2EESupported()` false) do not join.

**Idle disconnect.** Someone alone in a voice room for *aloneMinutes* is disconnected, and a room where nobody has had an unmuted track for *idleMinutes* is emptied (v2.119.0: per room; it was per person). Set under `PUT /api/admin/instance-config` `{ voice: { aloneMinutes, idleMinutes } }`, whole minutes 0–1440, `null` to fall back to `VOICE_ALONE_MINUTES` / `VOICE_IDLE_MINUTES` (defaults 5 and 60). 0 turns a rule off. Wave calls are not affected.

WebSocket events:
- `voice_presence`: `{ communityId, channelId, stage, participants }`, the participants in the same shape as the GET above. Sent to signed-in users who can see the channel, whenever someone joins, leaves, publishes or unpublishes a track, or raises a hand or is brought up.
- `voice_notice` (to one person): `{ communityId, channelId, notice }`, notice `video_full`, `speaker` or `audience` (v2.119.0).
- `voice_move` (to one person): `{ communityId, fromChannelId, channelId, name }` (v2.119.0).

**Wave calls use the same roster.**
- `GET /api/waves/active-calls` → `{ calls: [{ waveId, participantCount, participants: [userId] }] }` for waves the caller can read. It is answered from the server's roster and no longer calls LiveKit per request. `participants` now holds real user ids; before v2.118.0 it was always empty.
- WebSocket event `call_presence` → `{ waveId, participantCount, participants }`, sent to the wave's members on every join and leave. Clients load `active-calls` when the socket connects and follow the pushes after that. They no longer poll every 10 seconds.
- `GET /api/waves/:waveId/call/status` → `{ active, participantCount, participants }`, also from the roster. `active` is true while anyone is in the call, and for 30 s after someone is issued a token for it, because they are still connecting.

## Live broadcasts (v2.109.0) and recording (v2.110.0)

Opt-in instance feature `broadcasts` (403 `FEATURE_DISABLED` when off). Needs LiveKit; public links also need `publicPortal`; recording also needs the `RECORDING_S3_*` settings.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/broadcast-capabilities` | any signed-in user | `{ recording }` — whether recording can be offered |
| POST | `/api/waves/:waveId/broadcasts` | may post in the wave | `{ title, eventId?, public?, record? }` → 201 `{ broadcast, token, url }` (publisher token). 409 if the wave is already live |
| GET | `/api/waves/:waveId/broadcast` | wave member | the wave's live broadcast, or `null` |
| GET | `/api/broadcasts/:id` | wave member | `{ broadcast, canControl, isPerformer }` |
| POST | `/api/broadcasts/:id/token` | wave member | performer → publisher token; others → hidden subscribe-only token. 429 `BROADCAST_FULL` at the viewer cap, 410 when ended |
| GET | `/api/broadcasts/:id/audience` | performer / wave staff | `{ viewers, cap }` |
| POST | `/api/broadcasts/:id/public-link` | performer / wave staff | `{ enabled }`; re-enabling mints a new link |
| POST | `/api/broadcasts/:id/end` | performer / wave staff | stops any recording, closes the room |
| POST | `/api/broadcasts/:id/recording/start` | performer / wave staff | idempotent; 503 `RECORDING_UNAVAILABLE`, 502 `RECORDING_START_FAILED` |
| GET | `/api/broadcasts/:id/recording` | wave member | `{ status, durationMs, size, streamUrl, canDelete }`; `status` is `none` · `recording` · `processing` · `ready` · `failed` · `deleted`; `streamUrl` only when ready, valid 4 h |
| GET | `/api/recordings/:id/stream?t=` | holder of a stream URL who is still a wave member | MP4, single byte `Range` supported |
| DELETE | `/api/broadcasts/:id/recording` | performer / wave staff | removes the file from the bucket |
| GET | `/api/public/broadcasts/:token` | anyone | title and state of a live public broadcast |
| POST | `/api/public/broadcasts/:token/token` | anyone (rate-limited) | hidden viewer token |

WebSocket events: `broadcast_started`, `broadcast_ended`, `broadcast_recording` (`{ broadcastId, waveId, status }`). When a recording is ready, it is also posted to the wave as an ordinary ping.

Client pages that use these routes:

| Page | What it is |
|---|---|
| `/broadcast/:id` | The performer's studio. It publishes as soon as it opens. |
| `/watch/:id` | A member watching. |
| `/live/:token` | A public viewer, no account. |
| `/recording/:id` | Playing a recording afterwards. |

**Studio orientation.** The studio accepts `?orientation=landscape|portrait` (v2.113.1). The Go Live dialog sets it and turns the screen inside the START tap, because browsers only allow full screen from a user gesture. It then opens the studio with `pushState`, not a page load, because a reload drops full screen and with it the orientation lock. The studio re-locks the screen and waits up to 1.5 s for it to turn before starting the camera.

**Native orientation lock.** In the Android app, the lock goes through the native `CortexOrientation` plugin (`lock({orientation})` / `unlock()`), which works even with auto-rotate off. The plugin exists from the v2.113.0 APK; older installs fall back to the browser API.

## Community manager (v2.124.0)

What Manage Community uses beyond the routes it always had. Role grants and revocations, member removal and bans, `PATCH` and `DELETE` on the Community, and leaving all existed since v2.94.0; this release gave them controls.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/communities/:id/members` | `member.view` | adds `q` (up to 64 characters, matched as plain text against handle and display name, so `%` and `_` are characters) and `staff=1` (only members holding a role above `member`: owner, admins, moderators). Both filter in the query, so they cover the whole membership; `total` counts the filtered set |
| GET | `/api/communities/:id` | anyone who may discover it | adds `myRoles`: your own roles there, `[{ id, name, priority }]`, highest first, or `[]` if you are not a member |
| PUT / DELETE | `/api/communities/:id/members/:userId/roles/:roleId` | `member.roles` | unchanged rules: you grant only roles below your own priority whose capabilities you hold, and revoke only from people below you. Since v2.185.7 you also grant only to active members below you (`403` for yourself, a peer or someone above; `404` for someone who left). The same holds however the role arrives: `POST /api/communities/:id/members` for an active member returns `200` with the membership and changes nothing, `POST /api/communities/join` by an active member returns the community without using the invite or giving its role, and a wave review's `make_role` names peers and those above in the wave instead of giving them the role. So an owner appoints admins, and an admin appoints moderators. Both now push `community_roles_changed` (`{ communityId }`) to the person whose roles changed, so their app re-reads its channel list |

## Community powers (v2.140.0)

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/waves` | any account | `privacy: 'public'` without a `channelId` (everyone on this server) is 403 `SERVER_PUBLIC_STAFF_ONLY` unless the caller is a server moderator or admin. In a channel, unchanged |
| PUT | `/api/waves/:id` | as before | switching a wave to `public` outside a channel: the same 403. A wave already public may stay so |
| GET | `/api/waves/:id` | can read the wave | adds `can_remove_pings`: wave staff, a server moderator, or a Community member holding `content.moderate` in the wave's channel |
| DELETE | `/api/pings/:id` | the author, wave staff, or `content.moderate` | through the Community: only in a channel wave the caller can read, and only a ping by someone they outrank there (403 `OUTRANKED`). Audited `ping.remove` (target the wave) |
| PUT, DELETE | `/api/events/:id` and the event's invite, chase and register routes | as before, or `event.manage` | in the channel of the event's wave, for a wave the caller can read |
| GET | `/api/communities/:id/audit` | `audit.view` | each entry is `{ id, action, createdAt, actor: { id, name, handle } \| null, target, details }`. `target` is `{ type, id, name, gone? }`; a wave's `name` only if the caller can read it, a channel's only if they can see it listed. `details` is the stored metadata with channel ids read as names and no ping ids. Up to 200, newest first |
| DELETE | `/api/communities/:id/channels/:channelId` | `channel.manage` | every wave in it leaves as if moved out (`unfileWave()`): a public one becomes private, kept by its participants and creator; a narrowed one keeps its named people. Previously only the columns were cleared (CORTEX-COMM-028) |
| DELETE | `/api/communities/:id`, `/api/admin/communities/:id` | as before | the same, for every channel |
| DELETE | `/api/communities/:id/channels/:channelId/waves/:waveId` | as before | a public wave moved out becomes private |

## Community roles editor (v2.139.0)

Custom roles have had routes since v2.96.0; this release gave them an editor (Manage Community → ROLES) and tightened what the routes accept.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/communities/:id/roles` | `member.view` | each role adds `holders` (active members holding it). For callers with `member.roles` also `channels` (channels with a rule for it) and `waves` (waves shown to it); others are not told how many narrowed waves exist |
| POST | `/api/communities/:id/roles` | `member.roles` | `{ name, priority?, permissions? }`. A name already used in this Community, in any case and including the built-ins, is 409 `ROLE_NAME_TAKEN` (it used to be a 500). An unknown capability or a non-array `permissions` is 400, as is a non-integer `priority`; both used to be dropped silently |
| PATCH | `/api/communities/:id/roles/:roleId` | `member.roles` | renaming onto a taken name is 409 `ROLE_NAME_TAKEN`. **Only capabilities that change must be held**: a role may keep a power the editor lacks, but they can neither add nor remove one. Pushes `community_roles_changed` to everyone holding the role |
| DELETE | `/api/communities/:id/roles/:roleId` | `member.roles` | also deletes the role's entries in wave audiences (`wave_audience` has no foreign key to roles); grants and channel rules cascade as before. Pushes `community_roles_changed` to its holders |
| GET | `/api/communities/:id/members?role=<roleId>` | `member.view` | only the holders of that role. Another Community's role id matches nobody |

## Community logos (v2.125.0)

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/communities/:id/logo` | `community.manage` | multipart, field `logo`: JPEG, PNG, GIF or WebP up to 10 MB (2 MB before v2.131.2). Re-encoded to a 256×256 WebP (cropped to a square, metadata stripped). The previous logo's file is deleted. → `{ community }`. Audited `community.logo_set`; members get `community_order_changed` so their lists re-read it |
| DELETE | `/api/communities/:id/logo` | `community.manage` | removes it and deletes the file. → `{ community }`. Audited `community.logo_removed` |

Communities carry `logo_url` (a `/uploads/community-logos/…` URL, or `null`) everywhere a Community row is returned: `GET /api/communities/mine`, `GET /api/communities/:id`, search and the public list. Like an avatar it is an unbound upload, served to anyone with the URL. Closing a Community, by its owner or a node admin, deletes the file.

