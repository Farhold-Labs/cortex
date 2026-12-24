# Cortex - Outstanding Features & Future Roadmap

**Last Updated:** 4 December 2026
**Current Version:** v2.179.0

This document tracks planned but not-yet-implemented features. For completed features, see [CHANGELOG.md](CHANGELOG.md).

> **Update, 4 December 2026: the pause is replaced by scoped development.** The audit carries on beside it, and each item still needs the owner's approval before it starts. Order: **(P0)** people getting in and back in, then release readiness; **(P1)** post-quantum cryptography and the remaining audit batches. The plan is `docs/audits/claude/independent-review/22-PRIORITY-DEVELOPMENT-PLAN.md`.
>
> *The earlier note, kept for the record:*
>
> **Coding is paused (2 December 2026)** until an independent audit has completed. Nothing below is in progress. This page records the roadmap as it stood when work stopped, so it can be picked up afterwards.

---

## Completed Features (v1.5.0 - v2.179.0)

| Feature | Version |
|---------|---------|
| Message Reactions, Search, Typing Indicators, Desktop Notifications | v1.5.0 |
| PWA Support, Read Receipts | v1.6.0 |
| Contact Requests, Group Invitations, User Blocking, GIF Search | v1.7.0 |
| Profile Images, Bio, Image Upload, Rich Media Embeds, SQLite, Push Notifications | v1.8.0 |
| Threading Improvements, Mobile Gestures, Report System, API Docs | v1.9.0 |
| Pings Architecture, Focus View, Threading | v1.10.0 |
| Notification System, Wave List Badges | v1.11.0 |
| CSS Variable Themes | v1.12.0 |
| Federation (Server-to-Server, HTTP Signatures, Federated Users, Message Queue) | v1.13.0 |
| Email Service, Password Reset, TOTP/Email MFA, Activity Log, Encryption at Rest | v1.14.0 |
| Alert Pings, Web Crawl Feature | v1.15.0 |
| Ping Sharing, Social Previews, Public Ping View | v1.17.0 |
| Compact UI, @ Mention Autocomplete, PWA App Badge | v1.17.x |
| Session Management, Token Revocation, Data Export, Account Deletion, HSTS | v1.18.0 |
| Role-Based Access Control (Admin / Moderator / User) | v1.20.0 |
| Cortex Rebrand (Nomenclature Overhaul) | v2.0.0 |
| End-to-End Encryption (ECDH P-384 + AES-256-GCM), Bot System | v2.1.0 |
| Wave Categories, Pinned Waves, Drag-and-Drop Organization | v2.2.0 |
| Voice Calling (WebSocket → LiveKit) | v2.3.0–v2.5.0 |
| Architecture Refactoring, Dockable Call Window | v2.6.0–v2.6.1 |
| Voice/Video Messages, Screen Sharing in Calls | v2.7.0 |
| Random Video Feed (Discover Tab) | v2.8.0 |
| Profile Waves for Video Posting | v2.9.0 |
| Low-Bandwidth Mode | v2.10.0 |
| Custom Theme System (Editor, Gallery, Sharing) | v2.11.0 |
| S3-Compatible Object Storage | v2.13.0 |
| Jellyfin/Emby Media Server Integration | v2.14.0 |
| Plex Media Server Integration (OAuth, HLS Transcoding) | v2.15.0 |
| Outgoing Webhooks (Discord, Slack, Teams) | v2.15.5 |
| Mobile App Support (Expo Push, Deep Linking) | v2.16.0 |
| Privacy Hardening Phase 1: Data Minimization | v2.17.0 |
| Encrypted Contact Lists | v2.18.0 |
| Holiday Theme System | v2.20.0 |
| Encrypted Wave Participation | v2.21.0 |
| Encrypted Push Subscriptions | v2.22.0 |
| Collapsible Messages | v2.23.0 |
| Encrypted Crew Membership | v2.24.0 |
| UI Personality: Firefly Easter Eggs | v2.25.0 |
| Federation Theming: The Verse | v2.26.0 |
| Plausible Deniability — Ghost Protocol | v2.27.0 |
| Running Dark — Federation Cover Traffic | v2.28.0 |
| Privacy Policy | v2.28.1 |
| Session Expiry Monitoring & Renewal (JWT expiry detection, renewal modal, countdown timer) | v2.29.0 |
| Electron Desktop App (Windows/Linux native wrapper, auto-updater scaffolding) | v2.30.0 |
| Capacitor Mobile Apps (Android + iOS, FCM/APNs push, haptics) | v2.31.0 |
| Notification Preference System (per-type levels, per-user push throttle, suppress while focused) | v2.32.0 |
| General File Attachment Support (PDF, docs, ZIPs; download cards, drag-and-drop) | v2.33.0 |
| Electron Right-Click Context Menus (copy/paste, spell check, image actions) | v2.33.1 |
| Tabbed Waves (multi-wave tabs, background open, unread badges on tabs) | v2.35.0 |
| Collapsible Wave List Sidebar (Ctrl+B toggle, smooth animation) | v2.35.0 |
| macOS Electron Build Target (DMG/ZIP, hardened runtime, entitlements) | v2.35.0 |
| Wave Topics (creator-set topic displayed in header and wave list) | v2.36.0 |
| Pending Sent Crew Invitations (view and cancel outgoing invitations) | v2.36.0 |
| Reaction Notifications (in-app and push when someone reacts to your ping) | v2.41.0 |
| Scroll-to-Ping Navigation (notification and search clicks navigate to older messages) | v2.41.0 |
| Auto-Focus Message Composer (desktop auto-focus on wave open/thread open/reply) | v2.42.0 |
| Nomenclature Cleanup (droplet → ping, ripple/burst → thread across all layers) | v2.42.0 |
| Wave Posting Tokens (self-service per-wave API keys for bots and scripts) | v2.43.0 |
| Wave Members Visible to All Participants (not gated by wave creator) | v2.43.0 |
| Session Duration Preference (persists across logouts, pre-fills on next login) | v2.44.0–v2.45.2 |
| Electron Bundled Full App (local React bundle via app:// protocol, CORS bridging) | v2.45.0 |
| Android Release Signing (key.properties + signingConfig, no manual jarsigner) | v2.45.0 |
| Session UX: Proportional Warning Window, Silent Auto-Renewal, Grace Period Re-auth | v2.46.0 |
| New Auth Endpoints: POST /api/auth/renew (silent), POST /api/auth/reauth (grace period) | v2.46.0 |
| Calendar (events, recurring, RSVP, reminders, iCal/Google Calendar export, webcal feed) | v2.47.0 |
| People Nav Consolidation (Contacts + Crews merged into single People nav item) | v2.47.0 |
| Bot Post Notifications (createPingNotifications now called for bot/posting token posts) | v2.47.1 |
| Bot Owner Notifications, Posting Tokens Admin Panel, Electron Media URL Fix | v2.47.2 |
| Public Portal (admin-selected non-E2EE waves readable without login, iframe embeds) | v2.55.0 |
| Cross-Port Authentication | v2.56.0 |
| Service Worker Cache-Poisoning Fix (404-invariant for missing assets) | v2.60.3 |
| Accessibility Pass (WCAG 2.1 AA quick wins) | v2.62.0 |
| Instance Configuration (server-wide preference defaults, feature switches, branding) | v2.65.0 |
| Per-Instance Notification Defaults | v2.66.0 |
| Account Invitations (single-use hashed links, optional role grant, email or copy) | v2.67.0 |
| Portrait-Tablet Mobile Layout; Composer Restacking at Large Font Sizes | v2.67.1 |
| Desktop Header Responsive Shedding (narrow windows no longer push the bell off-screen) | v2.67.2 - v2.67.3 |
| Public Event Pages (`/events`, per-wave slugs, per-event pages, guest RSVP without an account) | v2.68.0 |
| Recurrence Expansion on Public Pages, `.ics` Downloads, Signed-In RSVP, Combined Attendee List | v2.69.0 - v2.69.1 |
| Event Scope Moves (personal ↔ wave ↔ server) + Public Event Page Navigation | v2.69.2 |
| Guest RSVP Reminder Emails; Sensible Default Event Times | v2.70.0 |
| Escalating In-App Reminders; 15-Minute Crawl-Bar Alert Sweep | v2.71.0 |
| Event Cards in Waves (live-rendering, inline RSVP, in-wave creation, E2EE labelling) | v2.72.0 |
| Documentation Audit; Guest RSVP Privacy Disclosure; Landing Page Events Card | v2.72.1 |
| Add to Google Calendar on Public Event Pages (+ zero-length / past-midnight link fixes) | v2.72.2 |
| Operator-Chosen Public Theme for /portal and /events | v2.73.0 |
| Pinned Pings + Always-Visible Wave Context Bar (wave playback removed) | v2.74.0 |
| Long-Lived Sessions: Rotating Access Tokens, Reuse Detection, Step-Up Re-Auth | v2.75.0 |
| Email over HTTPS via Resend + Boot Reachability Probe (cloud hosts block SMTP) | v2.75.1–v2.76.1 |
| Touch Gestures Across the App; Pull-Up-to-Refresh in a Wave | v2.77.0–v2.78.1 |
| Instance Timezone Setting (naive event times no longer read in the server's zone) | v2.79.0 |
| Crawl Bar Configured from the Admin Panel; TEST Buttons for Keys and Feeds | v2.80.0–v2.81.0 |
| Native App Version Numbering; Android Startup Timeout and Attachment Downloads | v2.81.2–v2.81.5 |
| Announcement Waves + Instance-Configurable Terminology | v2.82.0 |
| Federation Re-Broadcast; Announcement Settings Travel with a Federated Wave | v2.83.0–v2.83.2 |
| Per-Wave Mute (calendar reminders deliberately exempt) | v2.84.0–v2.84.2 |
| Plain, Light Email Templates Signed with the Instance Name | v2.85.0 |
| Security Release: Wave-Scoped Media Grants, Playback Proxy, Fail-Closed Encryption | v2.86.0 |
| Emoticons, Three More Quick Reactions; Half-Open WebSocket Detection | v2.87.0–v2.87.1 |
| Per-Wave and Per-Crew Staff Roles (owner / admin / moderator) | v2.88.0 |
| CI Gate (tests, schema check, build, dependency audit, secret scan); All Dependency Advisories Cleared | v2.89.0 |
| Event Attendance: Invitations, Chasing, Capacity, Per-Occurrence RSVP; Edit Events from the Wave | v2.90.0–v2.90.1 |
| Event-Change Notifications | v2.91.0 |
| Email-Only Followers of Public Pages (double opt-in, digests, one unsubscribe) | v2.92.0–v2.92.2 |
| Clickable Links in Event Descriptions; Federation Signature Minimum Set | v2.93.0–v2.93.1 |
| Communities (domain model, authorization, API, remote membership, limits, UI, hardening) | v2.94.0–v2.99.2 |
| Renewable Cross-Port Sessions; Channel Rename/Delete; Three-Dot Menus; COMMUNITIES / WAVES Sections | v2.100.0–v2.103.0 |
| Security Audit Fixes (attachments gated by wave membership, federation scoping, account deletion, revoked sessions) | v2.103.1–v2.105.5 |
| Public Pages Readable Without JavaScript; Per-Page Metadata; Aggregate Events Calendar Feed | v2.105.6–v2.105.11 |
| Congested-Network Start-Up (service worker in the Android app, per-user wave-list cache, lazy loading) | v2.106.0 |
| Escaped Text Shown as Typed; 10-Second Heartbeat; Codex Audit R-01–R-04 | v2.107.0–v2.107.2 |
| Community Ownership Transfer; Cross-Port Step-Up; Captioned Pictures in Encrypted Waves | v2.108.0 |
| Live Broadcasts (opt-in) and Broadcast Recording to S3/B2 | v2.109.0–v2.110.0 |
| Uploading Screen with Progress, Refresh Guard and Keep Browsing | v2.111.0 |
| Attached Audio and Video Play in the Conversation | v2.112.0–v2.113.2 |
| Broadcast Studio: Rotate, Sideways Layout, Camera Zoom; Choose Orientation Before Going Live | v2.113.0–v2.113.1 |
| Deleted Waves No Longer Leave Their Attachments Public | v2.113.3 |
| Settings → About (web, installed-app and server versions); E2EE Key Cleared on Every Sign-Out | v2.114.0–v2.114.1 |
| Settings Reorganised as an Accordion; MODERATION and ADMINISTRATION Categories | v2.115.0–v2.116.1 |
| Recorded Voice/Video Gated by Wave Membership; Uploads in a Private S3/B2 Bucket Served Through Cortex | v2.116.2–v2.117.0 |
| Unread Totals on Collapsed Headings; Encrypted Waves About Three Times Faster | v2.117.1–v2.117.2 |
| Community Voice Channels (opt-in; LiveKit webhook roster) | v2.118.0–v2.118.1 |
| Voice Channels Phase 3: Camera Limit, Stage Channels, Move, E2EE Against LiveKit, Idle Limits | v2.119.0 |
| Crawl Temperatures in °F, °C or Both | v2.120.0–v2.120.1 |
| Sidebar Order Kept by Hand (encrypted personal order; staff arrange channels) | v2.121.0 |
| Expiring Pings (sender timer, wave timer ceiling) | v2.122.0 |
| Holiday Effects and Alert Icons Drawn as SVG | v2.122.1–v2.122.3 |
| Shared Account Invitations (one link, up to 100 sign-ups) | v2.123.0 |
| Channel Waves Nested Under Their Channel | v2.123.1 |
| Manage Community: Appoint Admins and Moderators, Remove, Ban, Leave, Close | v2.124.0 |
| Two-Panel Wave List, Desktop Rail, Phone Drill-Down, Community Logos | v2.125.0 |
| One Home List (Communities first, one Reorder) | v2.126.0 |
| Open Pages Survive Deploys (earlier assets kept 30 days; chunk boundary reload) | v2.127.0 |
| Public Waves in a Community Channel Visible Only to the Channel | v2.128.0 |
| Collapsing the List Leaves the Rail | v2.129.0 |
| Being Put into a Wave Is Asked First (wave invitations, blocks honoured) | v2.130.0 |
| Community Wave Report (owners and node admins); Crews No Longer a Way into Channel Waves | v2.131.0 |
| List Menus Float Above the Page; Logos and Avatars Accept Phone Photos | v2.131.1–v2.131.2 |
| Groups That Make Themselves (named after their people, this wave only / whole group) | v2.132.0 |
| Community Wave Review and Narrowing (owners and admins; Make it a role, Move it out) | v2.134.0 |
| Folders; Waves Labelled by Who Can See Them | v2.135.0 |
| Review from the Wave Itself; Limit a Channel to Roles; Portal Waves Stay Public | v2.135.1–v2.136.0 |
| Verse-Wide Broadcast vs Conversation (security); Travellers Asked; Blocks Across Servers | v2.136.1–v2.137.0 |
| Group Waves With Travellers; Remove and Leave Across Servers; Remote Mutes | v2.138.0 |
| Community Roles Editor (make, edit, give and take roles; powers in plain words) | v2.139.0 |
| Community Moderators Remove Pings and Run Events; ACTIVITY Log; Server-Wide Waves Staff-Only | v2.140.0 |
| Mute From Inside a Wave; Account Deletion Removes Profile Picture and Videos | v2.141.0 |
| Encrypted Waves Kept to One Server Until Encryption Works Across Servers | v2.142.0 |
| Encryption on One Server, Phase 0: Every Reply Encrypted, Keys Renewed When People Leave, Key Changes Flagged | v2.143.0 |
| Waves Left Part-Way Through Encrypting Can Be Finished | v2.143.1 |
| Video Calls Fill the Screen: Other Person Large, You as a Preview; Upright Video on Phones | v2.144.0 |
| Video Calls: Your Own Camera Fitted, Not Zoomed; Phones Capture 3:4 | v2.144.1 |
| Video Calls: Phones Held Upright Send Upright Video | v2.144.2 |
| Direct Calls: Ring a Contact, Answer or Decline, Missed Calls, Call History; Flip Camera; Wave Calls Announced | v2.145.0 |
| Contacts Fit a Phone; Calling From a Contact's Profile | v2.145.2 (v2.145.1 tag mis-released) |
| Call Screens Clear of the Status Bar | v2.145.3 |
| Encrypted Waves: Newcomers Read the History (Older Key Versions Shared) | v2.145.4 |
| Encrypted Waves: Key Requests Answered When a Member Comes Back Online | v2.145.5 |
| Android App Rings for Calls Over the Lock Screen; Client Versions for Admins | v2.146.0 |
| Nothing Retired Until Its Replacement Arrives (refresh tokens, recovery codes, keys) | v2.146.1 |
| A Server's Federation Key Replaced by Handshake | v2.147.0 |
| Android Calls Behave Like Phone Calls (call volume, ongoing-call notification) | v2.148.0 |
| Encryption Fingerprints: Compare and Verify Keys | v2.149.0 |
| Identity Keys: Fingerprints That Last Across Key Changes | v2.150.0–v2.150.1 |
| Signed Pings: ✓ for Verified Authors, Forgeries Held Back | v2.151.0 |
| Encryption Plumbing Between Servers (protocol 3, key lookups) | v2.152.0 |
| Encrypted Waves Across Servers | v2.153.0 |
| Encrypted Waves' First Keys Bound to the Wave | v2.153.1 |
| Encrypted Waves: Key Requests Relayed to Every Server in the Wave | v2.154.0 |
| Encrypting a Wave With People Elsewhere; Late-Joining Servers Get the Whole History | v2.155.0 |
| No Password Prompt While the Remembered Key Restores | v2.155.1 |
| Older Copies Get the History They Missed | v2.155.2 |
| Watch Parties Work End to End (Start From a Jellyfin Card, Follow the Host, End) | v2.155.3 |
| Plex Watch Parties (Direct Play and Transcoded HLS) | v2.156.0 |
| Jellyfin and Plex Access Tokens Encrypted at Rest [SECURITY] | v2.156.1 |
| Plex Sign-In Picks an Address Cortex Can Reach | v2.156.2 |
| Two People Can Play the Same Plex Video at Once | v2.156.3 |
| Watch Parties Shrink to a Corner Window; System Picture-in-Picture Frees the Screen | v2.157.0–v2.157.1 |
| Tabletop Games, Phase 1: Tables and Dice the Server Rolls | v2.158.0 |
| Tabletop Games, Phase 2: Character Sheets (encrypted in encrypted waves) | v2.159.0 |
| Tabletop Games, Phase 3: The GM's Tools (encounters, initiative, stat blocks, notes); D&D 5e 2014 Rules | v2.160.0 |
| Tabletop Games, Phase 6: The Rules Reference (SRD 5.1 and 5.2) | v2.161.0 |
| GM-Only Documents Sealed to the GMs' Own Keys [SECURITY] | v2.162.0 |
| Fill a Character Sheet From the SRD | v2.163.0 |
| Ability Score Improvements, Feats and Multiclassing | v2.164.0 |
| Armour Class From Equipment; Rolling Ability Scores | v2.165.0 |
| Tabletop Games, Phase 5: Maps (tokens, fog drawn by the GM) | v2.166.0 |
| Maps Follow the Encounter; Measuring Tool | v2.167.0 |
| More Room for the Conversation on a Phone | v2.168.0–v2.168.1 |
| The Table in One Panel; GMs Give Sheets to Players | v2.169.0 |
| The Map and Your Sheet Together | v2.170.0 |
| The Order of Attack on the Map | v2.171.0 |
| Targeting in Encounters (hit or miss worked out on the GM's device) | v2.172.0 |
| Initiative for a New Encounter, Targeting Any Token, Rewards and Loot | v2.173.0 |
| The GM Brings Everyone to the Map | v2.174.0 |
| Damage Straight to the Target | v2.175.0 |
| SRD Monsters Into the GM's Library, Several at Once | v2.176.0 |
| Saving Throws for Spells and Monsters' Effects | v2.177.0 |
| Resistances, Vulnerabilities and Immunities | v2.178.0 |
| Conditions From a Failed Save, Advantage on Saves, Casting at a Higher Slot | v2.179.0 |

---

## Outstanding Features

### Near-term

- **Broadcasts from OBS / RTMP** (LiveKit Ingress), for streaming from a camera rig rather than a phone.
- **A persistent floating video player** that survives navigating away from a wave. Browser picture-in-picture dies when the embed unmounts.
- **iOS app on the App Store.** Needs a Mac, Xcode and an Apple Developer account.
- **iPhone ringing for direct calls** (`docs/direct-calls/`, phase 3). Phases 1 and 2 are built (v2.145.0, v2.146.0: ringing in the app and by push, and the Android lock-screen ring). The iPhone needs CallKit and VoIP push, so it waits for the iOS app.
- **Google Play release (parked 2026-11-30).** Legal drafts (Terms, Privacy Policy, Child Safety Standards and a Play checklist) are in PR #1220, **not to be merged until an attorney has reviewed them** and the placeholders are filled. Decided: Farhold Labs LLC is the legal party, Pennsylvania law, 13 and over. No Play developer account yet. Code still to build: per-instance legal pages (`/terms`, `/privacy`, `/child-safety`), a signup clickwrap that records the version accepted, a public `/delete-account` page (Play requires it), and removing the Android media permissions the app doesn't use.

### New user cleanup (asked 2026-12-03)
**Complexity:** Medium. Waits for the end of the coding pause.

What a new person meets between signing up and their first wave.

- **Password requirements can't be read.** They are the placeholder of the first password field, where they are cut off, and they vanish on the first keystroke (`LoginScreen.jsx`). Show them as text under the field, ticked off as they are met, on phones too. Check the other places a password is chosen (reset, change).
- **The fingerprint screen asks for a recovery key nobody was given.** Sign-up makes a recovery key and never shows it (the automatic setup in `E2EEAuthenticatedApp.jsx`). `IdentityPrompt` then asks for that key to make the fingerprint, so a new person is stuck unless they pick the option for not having one.
  - **Wanted:** sign-up makes the recovery key **and** the fingerprint by itself, shows both once, with copy and download, and goes on when the person says they saved the key. No key is ever asked for at this point.
  - **How:** the manual setup already makes both together (`setupE2EE(…, { identity: true })`) and shows the key. The automatic one should do the same.
  - **Keep:** the recovery key stays on the device and is never sent to the server or kept in plain text; only the recovery key wraps the identity, never the password (`docs/federated-e2ee/02-identity-keys.md`). Closing the app before saving the key must not leave someone without one: offer a new key next time.
  - **People already affected:** anyone who signed up this way and has no fingerprint should be offered a new recovery key first, with "I have my recovery key" as the second choice.
- **To consider: somewhere to start.** A default Community or wave that every new person lands in, explaining what Cortex is and how to use it (waves, pings, threads, encryption and the recovery key, notifications, finding people).
  - To decide: a Community or a single announcement wave; whether each server's admin chooses and edits it (likely, and using that server's own words for waves and pings); whether people can leave it; whether existing accounts get it. Being added without asking would be an exception to invitations (`addOrInviteToWave()`).

---

### Returning users: encryption and blank screens (reported 2026-12-04)
**Complexity:** Low for the first part, Medium for the rest. The first part comes before anything else here.

Reported: someone who joined long ago opens the app to a blank screen, reloads, is asked for their password, and is told it failed and to make new keys by hand. Later a wrong password is called wrong, and the right one works.

- **CORTEX-SEC-012: existing encryption keys need better protection when the app can't tell whether someone has any.** It explains part of what was reported. Being corrected first, as batch A; details follow when the correction is in production.
- **A failed automatic unlock offers to wipe the keys.** After signing in, any failure, a dropped connection included, is shown as a password mismatch whose main button is Reset Encryption Keys (`E2EEMismatchScreen`). It should tell a wrong password from a failed request, offer to try again, and offer the recovery key before a reset.
- **The blank screen: cause not found yet.** A likely way to get one: nothing catches a fault in the app's outermost screens (`ChunkBoundary` handles only missing files and passes everything else on), so the page goes empty. The "still connecting" help can't appear by then, because it belongs to the loading screen.
  - **Wanted:** a boundary around the whole app with RELOAD and RESET APP CACHE (which keeps the login), and a way to learn what the fault was.
  - **Needed to find the cause:** which app and version, how long it had been closed, and whether the page was empty or showed the loading screen.

---

### Text too dim on a Mac (reported 2026-12-04)
**Complexity:** Low to Medium. To look into.

Reported: in Chrome on a Mac, text in every theme is almost too dim to read, even at full screen brightness. Still to compare on Linux.

- **Likely cause, not yet confirmed on a Mac:** `client/index.html` sets `-webkit-font-smoothing: antialiased` on everything (since 2025-12). It works only on macOS, where it draws text thinner and so fainter. That would explain why every theme is affected, and only there. The thin default font, Courier New, makes it worse.
- **Also true everywhere:** the dimmest text colour (`--text-muted`) is below the 4.5:1 contrast WCAG asks for in 12 of the 16 themes, and as low as 2.9:1. Secondary and dim text pass. This overlaps the accessibility item below.
- **To try first:** remove the smoothing rule and compare on the same Mac. Then raise the dimmest colours theme by theme, and check the default font's weight.
- **Needs:** a person with a Mac to compare before and after. Headless tests on Linux can't show it.

---

### Ended sessions: the screen is slow to notice (found 2026-12-05)
**Complexity:** Low to Medium. Not a security gap: access ends at once.

Found in the 2.179.2 QA checks.
- **"Log out all other devices":** the other browser's requests are refused within about 3 seconds. Its screen, though, still looks signed in for 15 to 20 seconds, and once for more than 20, before it shows the sign-in page.
- **A staff password reset:** the person's requests are refused within 2 seconds. Their open screen didn't show the sign-in page within 25 seconds, and the "Encryption Locked" screen didn't within 52.
- **A ban** signs the screen out within 2 seconds, so the gap is in the other paths.

Someone checking that a lost device is out could think it failed.

- **Server side is prompt:** the server ends the sessions and closes those devices' sockets straight away (`disconnectRevokedSessions()`), with `auth_error` / `SESSION_REVOKED`.
- **Checked while the screen still looked signed in** (QA, 2026-12-05, both paths): at 0.5, 3, 8 and 15 seconds the revoked access token got 401 on the API, the refresh token got 401 `SESSION_REVOKED`, and a new socket with the token was refused (close 1008). The server closed the page's own socket at once, and nothing sent to the wave reached it afterwards. So the delay is only on screen.
- **Accepted** with 2.179.2 QA (owner, 2026-12-05) as a known limitation.
- **Likely cause:** the app doesn't sign out on that socket message or the close. It notices only on a later request or reconnect.
- **Wanted:** on `SESSION_REVOKED` (socket message, close 1008 with that reason, or any API 401 saying so), clear the session and show the sign-in page at once, on every screen, including "Encryption Locked". Find what a ban does that these paths don't.
- **Check:** two browsers, timing from the confirm to the sign-in page; and that a dropped connection alone signs no one out.

---

### Federation: edits and deletes made on another server's copy stay there (found 2026-12-05)
**Complexity:** Medium. A design gap, not a regression.

Found in the 2.179.2 QA checks, and the same in 2.179.0. In a wave shared between servers, a ping edited or deleted on the wave's own server reaches every copy. One edited or deleted by its author on another server changes only that server's copy. The other servers keep the old text, or a ping the author deleted.

- **Why:** edits and deletes are sent only from the wave's own server (`federationState === 'origin'` in the edit and delete routes). New pings from a copy already go to the origin, which relays them (`new_ping sent to origin`), but nothing does the same for edits or deletes.
- **Wanted:** a copy sends its author's edit or delete to the wave's server, which checks the author's server and that the ping is theirs, applies it, and relays it to the other copies, as for new pings. Encrypted waves carry the sealed text as edits from the origin do.
- **Care:** a server may only edit or delete pings by its own people. Versions must keep the latest edit winning everywhere. A delete must also delete the files it would remove at the origin.
- **Meanwhile:** the app could say that editing or deleting here doesn't reach other servers yet.
- **Belongs with** audit remediation Batch 3, federation delivery integrity (`docs/audits/claude/independent-review/02-REMEDIATION-PROPOSAL.md`; CORTEX-FED-001 and CORTEX-FED-002 in `05-REMEDIATION-LEDGER.md`, both open). Build it on that batch's queue, retry and deduplication rather than beside them.
- **Accepted** with 2.179.2 QA (owner, 2026-12-05) as an existing limitation.

---

### Post-quantum cryptography and changeable algorithms (initiative, 2026-12-04)
**Complexity:** High, in phases. Assessment only for now; each phase needs separate approval.

Encrypted waves are safe against today's attackers. Someone who copies the data now could read it later if a large quantum computer is ever built, because each wave's key is handed out with ECDH P-384. The preliminary assessment is in `docs/audits/pqc/`: inventory, risks, readiness, phases and the decisions needed. It awaits independent review.

- **Phase 1, changeable algorithms:** name them in every record, refuse unknown formats, raise size limits, let servers and devices say what they can do. No new cryptography.
- **Phase 2:** hybrid key exchange in TLS at each server's proxy.
- **Phase 3:** hybrid wrapping of wave keys, with old messages still readable.
- **Phases 4 to 6:** signatures between servers, identities, and retiring the old ways.
- **Waits for:** the returning-user and sign-up corrections, and audit batch 3 (federation reliability).

---

### 1. Export Wave as PDF/HTML
**Complexity:** Medium

Export entire waves for archival or sharing.

- Export wave with all pings, attachments, and media
- Formatted HTML or PDF output preserving threading structure
- Include participant metadata
- `GET /api/waves/:id/export?format=pdf|html`

---

### 2. Advanced Search Filters
**Complexity:** Medium

Enhanced search with advanced filters and boolean operators.

- Boolean operators: AND, OR, NOT
- Exact phrase matching with quotes
- Filter by: author, date range, wave privacy level, has:media, has:reactions
- Sort by: relevance, date, author
- Saved search queries

---

## Future Considerations

### Advanced API & Integrations
- OAuth Provider: Third-party app authentication
- GraphQL API: Alternative to REST

### Advanced Moderation
- AI Content Filtering: Automatic spam/harassment detection
- Auto-moderation Rules: Regex filters, word blacklists
- Appeal System: Users can appeal moderation decisions

### Federation Enhancements
- **Sweep inbox receipts.** `cleanupOldInboxLog` exists but is never called, so `federation_inbox_receipts` grows without limit (noticed in Batch 3B; planned for a later release, owner decision 2026-12-16).
- **Shorten the wait for a ping that never arrives.** An edit for a ping a copy will never get (its relay dropped by the per-wave relay budget) is retried for the whole 7-day window before it is listed for administrators as expired (noticed in Batch 3B; planned for a later release).
- Server Discovery: Automatic discovery of federation partners
- Public Directory: Opt-in public server listing
- Relay Servers: Message delivery through intermediaries

### TTRPG (Table Top Role Playing Games)
Full-featured TTRPG support for running campaigns directly in Cortex. An opt-in instance feature (**Tabletop games**), off until an admin turns it on.

**Design: `docs/ttrpg/README.md` (decided 2026-11-25).** D&D 5e (2024 and 2014) first, any system eventually. The server rolls; rolls are visible to it even in encrypted campaigns, and everything else stays encrypted.

**Built (v2.158.0–v2.179.0):** phase 1 tables and dice; phase 2 character sheets; phase 3 the GM's tools; phase 5 maps; phase 6 the rules reference; then fill from the SRD, feats and multiclassing, AC from equipment, one table panel, turn order and targeting on the map, rewards and loot, bringing everyone to the map, damage applied to the target, SRD monsters, saving throws, damage resistances, conditions from failed saves, advantage on saves and casting at higher slots.

**Still to build, roughly in the order discussed:**
- **Spell areas on the map:** place a sphere, cone, line or cube and target the tokens inside it.
- **More of the rules for saves:** Legendary Resistance (today the GM just doesn't press Apply), saves repeated at the end of each turn, concentration checks, and conditions that last a set time.
- **Phase 4: tables across servers.** A player on another server joins a table: the wave's own server rolls and signs the result, and copies accept only its rolls (the same pattern as keys for encrypted waves). Until then such tables are refused (`TTRPG_LOCAL_ONLY`).
- **Walls and self-clearing fog (asked 2026-12-01, low priority):** the GM marks walls and doors, and fog clears from each token's line of sight and how far it can see. Real secrecy would mean the server sends players only what's revealed; today fog is drawn on players' devices.
- **Live follow of the GM's view** (today the GM brings everyone once), loot on map tokens, a character builder and homebrew content.
- **Other systems:** exploding dice (`1d6!`), Fate dice (`4dF`), and rules for other open games.

The list below is the original wish list, kept for the record; the design doc supersedes it.

**Dice Rolling:**
- Inline dice notation (e.g., `/roll 2d20+5`, `/roll 4d6kh3`)
- Support for all standard dice (d4, d6, d8, d10, d12, d20, d100)
- Advantage/disadvantage, keep highest/lowest
- Dice roll history and statistics
- Secret GM rolls

**Interactive Maps:**
- Upload and share battle maps
- Token placement and movement
- Fog of war / line of sight
  - **Self-clearing fog (asked 2026-12-01, low priority):** fog that clears by itself from each token's line of sight and how far it can see, not just where the GM paints. Needs walls first: the GM marks where walls and doors are on a map, and sight is cast from each token against them. Today fog is only drawn on players' devices, so it would also want server-side secrecy (players' devices shouldn't receive what's under it).
- Grid overlay (square/hex)
- Real-time synchronized movement for all players

**Character Database:**
- Character sheet storage and management
- Support for multiple game systems
- Track HP, stats, inventory, abilities
- Share character sheets with party members

**Rules Database:**
- Built-in rules for open source RPG systems (D&D 5e SRD, Pathfinder, Fate Core, Dungeon World, etc.)
- Searchable rules reference
- Homebrew rules support

---

## Priority Matrix

| Feature | Priority | Complexity | User Impact |
|---------|----------|------------|-------------|
| Returning users: key safety (CORTEX-SEC-012) | **Highest, in progress** | Low | High |
| Returning users: blank screen, unlock failures | High (after the audit) | Medium | High |
| New user cleanup: password hints, recovery key and fingerprint at sign-up | High (after the audit) | Medium | High |
| Text too dim on a Mac; dimmest colours below WCAG contrast | High | Low to Medium | High |
| Post-quantum cryptography, phase 1 (changeable algorithms) | P1, after approval | Medium | Low now, high later |
| Post-quantum cryptography, phases 2 to 6 | P1, after approval | High | Low now, high later |
| New user cleanup: a starting Community or wave | To consider | Medium | High |
| Export Wave | Low | Medium | Low |
| Advanced Search | Low | Medium | Medium |
| OAuth Provider | Low | Medium | Medium |
| TTRPG: spell areas, more save rules | Next (after the audit) | Medium | High |
| TTRPG: tables across servers (phase 4) | Medium | High | Medium |
| TTRPG: walls and self-clearing fog | Low | High | Medium |
| Google Play release | Parked (attorney review) | Medium | High |
| Accessibility follow-ups | Medium | Medium | High |

---

## Housekeeping and Operations

- **Copy PMP's renewed TLS certificate to the standby before 2027-01-02** (`docs/HIGH-AVAILABILITY.md`). The standby is rebuilt and kept on every release with its apps stopped.
- **Accessibility (WCAG 2.1 AA).** From the 2026-08-04 assessment, after the v2.62.0 first batch; recheck each before starting: labels on the remaining icon-only buttons, menu semantics and arrow keys for the custom dropdowns, contrast of the default theme, cues that aren't colour alone, keyboard focus for clickable non-buttons, real labels on placeholder-only inputs, then a full axe and screen-reader pass.
- **Desktop auto-update (dormant):** before turning it on, give electron-builder an `artifactName` without spaces; GitHub renames `Cortex-Setup-X.exe` uploads and `latest.yml` would point at the wrong name.
- **Dependency audit:** the gate's exception list is empty (since v2.179.0). tar's advisories are fixed only in tar 8, which the Capacitor CLI, node-gyp and electron-builder don't use yet; they're build tools in `devDependencies`, so the production audit doesn't see them. Revisit when they move to tar 8.

---

*This document will be updated as features are implemented and new requests come in.*
