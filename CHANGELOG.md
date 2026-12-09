# Changelog

All notable changes to Cortex will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security
- **[SECURITY] A message from an allied server is acknowledged only once it is applied (CORTEX-FED-001).**
  - **Before:** the inbox wrote a row when a message arrived and answered any later copy with that id "duplicate". When handling failed, the sender's retry was told "duplicate", marked delivered, and the message was lost with no trace. That could be someone leaving a wave (so the key they held was never renewed), a deletion, or a key renewal.
  - **Now a 2xx means one of three things:**
    - **applied:** its writes and its receipt committed in one transaction;
    - **refused for good:** recorded with why, such as a malformed message, a wave the sender isn't in, or plain text into an encrypted wave;
    - **already one of those.**
  - **A failure** rolls back everything the try wrote, answers 500 and is recorded with its reason. The sender's retry is then applied.
  - **Live updates, push, relays and messages to other servers** go out only after the commit. A rolled-back try sends nothing, and a retried message goes out once.
  - **Messages are known by their sender and id together** (`federation_inbox_receipts`, a new table). One ally can no longer suppress another's message by sending its id first.
  - **Two copies at once:** the check is repeated inside the transaction, and a receipt is finished only while it is waiting. So two copies arriving together are applied once, even if an `await` is ever added before the transaction. The transaction is synchronous, so an `await` inside it fails at once.
  - **Earlier messages:** those received before this release and never applied are counted at start. Their contents were never stored, so they can't be replayed.
  - **Compatibility:** the wire is unchanged. Older senders treat every 2xx as delivered and retry a 500, which is what these answers expect.
  - **Verified:** `tests/federation-inbox-integrity.test.cjs`, 15 tests on a disposable server with signed envelopes from fake allies. Each part of the fix has a counterfactual that removes it from a copy of the server:
    - acknowledging a message only seen loses it;
    - without the transaction, a partly failed "member left" leaves them removed, and the retry never renews the key;
    - without holding effects back, a rolled-back try still notifies, and the retry notifies again;
    - deduplicating by id alone lets one ally suppress another;
    - without the checks inside the transaction, two concurrent copies are both applied.
- **[SECURITY] Messages to allied servers are written down before they are sent, and retried until they arrive, are refused, or run out of time (CORTEX-FED-002).**
  - **Before:**
    - most messages to another server were tried once, from memory, and queued only if that try threw;
    - a relay from a wave's server to its other servers was never retried;
    - so was a key change announcement, a withdrawn invitation, a bot's ping to the wave's server, an alert deletion and alert subscriptions;
    - an alert create or update answered with an error counted as delivered;
    - a message being sent when the process stopped was lost;
    - two overlapping queue runs sent the same message again (ten times, against a slow ally, in the lab);
    - a refusal (403) was retried five times;
    - an ally unreachable for more than about 13 hours lost what it missed;
    - a suspended ally was skipped, so it never got what was said while it was suspended.
  - **Now: an outbox.**
    - Every message to an ally is a row in `federation_queue` before it is sent. Inside an inbox transaction, the row is written with that transaction.
    - A sender claims the row (`sending`, `claimed_until`, new columns), so one sender at a time sends it. A sender that dies leaves a claim that runs out, and the row is sent again.
    - Answers are told apart:
      - delivered;
      - refused for good (`rejected`, not retried, contents dropped);
      - the key disagreement of v2.147.0 (401, retried for the window);
      - temporary (backed off 5, 25, then every 60 minutes).
    - One failure holds that ally's other rows for 30 s, doubling to 15 minutes. Against an ally that is down, 15 messages over 30 minutes produced at most 10 tries, then all arrived.
  - **Retry window: 7 days.** A suspended ally is sent nothing, but its messages wait and go out if it is restored within the window (owner decision, 2026-12-09). Blocking or removing an ally cancels what waited for it.
  - **Checked again when sent.** A message about a wave isn't sent to an ally that is no longer one of the wave's servers, and a ping deleted or expired since is never sent.
  - **Visible:** what did not arrive (refused, expired, cancelled) is kept 30 days instead of being deleted after 7 unseen. Administrators see it under Federation → DELIVERY (`GET /api/admin/federation/queue`, with messages received but not applied), never with contents, and can send an expired one again (`POST /api/admin/federation/queue/:id/retry`).
  - **Compatibility:** the wire is unchanged. A receiver of any version answers as before. A Cortex sender before this treats 200 `{ rejected: true }` as delivered, which is also final.
  - **Verified: `tests/federation-delivery.test.cjs`,** with real servers, two or three, in the new federation lab (`tests/lib/federation-lab.cjs`). The lab:
    - runs in a network namespace with only loopback (bubblewrap), and refuses to run outside one;
    - has links the test breaks, slows, hangs or makes ambiguous;
    - has faults and crashes inside the servers, and a clock it moves.
  - **Reproductions:** the same file run against v2.182.0's server fails the 9 scenarios marked `[defect]`, each on the assertion its name states, and passes the rest. There are counterfactuals for:
    - the claim;
    - telling refusals from temporary failures;
    - the check at sending, which also keeps an administrator's "send again" from bringing back a deleted ping.
  - **`federation-audience`'s counterfactual** now removes the outbox's audience check as well as the targeting. The outbox alone already stops a broadcast to a server outside the wave.
  - **CI** installs bubblewrap for the lab.

## [2.182.0] - 2026-12-09

### Fixed
- **Getting back into encrypted messages after a password reset.** The keys stay locked by the password from before, and signing in with the new one led to a screen whose only offer was to reset them, which loses the messages they open. Now:
  - **The previous password or the recovery key opens them,** with everything as it was: the same keys, fingerprint and history.
  - **They are then locked with the current password,** so a new device needs only that one. When the app doesn't have it at hand it asks, and the server checks it, so a typo can't become the lock.
  - **Not now** opens the app with encrypted messages locked, and asks again next time.
  - **Starting over** comes last, says what it costs and needs a tick and a second press.
  - **A recovery key from an earlier set of keys** is recognised and left unused. Before, the app would have gone on with keys that aren't the account's.
  - **A new lock is stored only for the key pair it was made for** (`/api/e2ee/keys/update` takes `publicKey`).
  - **It replaces only the lock it was opened from** (`expectedSalt`; 409 `LOCK_CHANGED` otherwise). So of two devices locking the same pair at once, for example two passphrases chosen for an account from another server, one is told and doesn't think its lock stands.
  - **A refused or lost answer is read back,** and the screen says only what it found:
    - the lock stored, and in;
    - the old lock still standing;
    - locked elsewhere with something else;
    - couldn't confirm.
    "They still open with what you used a moment ago" is said only when that was read after the server itself refused the write. After no answer, a 5xx or a page from something in between, the old lock read back proves nothing: the write may still arrive and commit. That is "couldn't confirm". A refusal settles only its own request: while an earlier write naming the same lock might still commit, a refused retry is "couldn't confirm" too. Such a write counts as settled once the stored lock is its own, or no longer the one it names. Until then no lock read back counts as an outcome, even one that opens with what was just entered: on a retry with another passphrase, the earlier write could still replace it. A lock that turns out to be an earlier try's is said to be so ("locked with what you entered on an earlier try here").
  - **Changing your password in Settings** relocks the keys naming the lock it replaces, as recovery does. It replaces only the lock this device opened, or one that opens with the password just replaced. A lock already made with the new password is kept, and any other lock is left in place, with a message saying only that this device couldn't check it. It may be another device's, or an older passphrase. Before, the relock took the older path, which overwrote whatever lock was stored.
  - **Getting back in with a recovery key that is still waiting** sends the receipt with the revision of the wrap it opened. A renewal made meanwhile is not put in place.
  - **This was written as batch B1 (`21ae8ea`) and not accepted then.** The independent review found the receipt flaw, two locks at once, and the lost-answer claim. The corrections above and the recovery-key receipt answer them.

  **Verified:** `tests/e2ee-account-recovery.test.cjs`, 33 tests, runs the real app gate against a real server through emailed and staff resets.
  - A write whose answer is lost and which arrives after the read-back: "couldn't confirm". With the old lock taken as proof again, the screen says the old lock works while the late write replaces it.
  - A first write left on its way while the retry is refused: still "couldn't confirm", and the next try, once the first write lands, goes in. With a refusal taken as settling everything, the screen says the old lock works while the first write replaces it.
  - Someone from another server retries with a different passphrase, which is refused, while the first write is still on its way: "couldn't confirm", not in. Once the first lands, the screen says the earlier try's lock stands. With the read-back taken as success, it goes in while the first write replaces the lock.
  - A Settings relock racing a lock stored by another device: the request names the lock, the other device's lock stands, and the error says so. With the name removed, it is overwritten.
  - A message from before the reset is read again, and the new password alone opens it on a new device.
  - Wrong input, missing answers and races leave the stored keys exactly as they were.
  - **New tests:**
    - a renewal landing between opening the waiting key and its receipt;
    - two locks at once;
    - an answer lost after the lock was stored, with and without a read-back;
    - another account's recovery key, and a request naming another account.
  - **Counterfactuals:**
    - with "whichever waits" put back, the working recovery key is lost;
    - with B1's lock handling put back, both locks are stored, and the screen claims the old lock still works after it was replaced.

### Security
- **[SECURITY] Confirming a new recovery key confirms that key, not whichever one is waiting.**
  - **The defect (since v2.146.1):** a new recovery key waits until you confirm you saved it, or recover with it. The confirmation didn't say which key it was for. Make a new key on one device, and another on a second device or tab, then confirm the first: the second was put in place, though nobody had confirmed saving it. The old key stopped working too. Since v2.150.0 that key also carries your fingerprint.
  - **The same pattern applied to** MFA recovery codes, a rotated keypair and an administrator retiring a bot's old key.
  - **The fix:** every waiting replacement now has a `revision`. The answer that made it returns it, and so do `GET /api/e2ee/recovery` and `GET /api/e2ee/identity` with the waiting wrap.
    - **A confirmation must name the revision.** Only that one is put in place, and the recovery wrap and the fingerprint's wrap go in together, in one transaction.
    - **A stale or missing revision** is 409 and nothing changes.
    - **A failed write** keeps both the current key and the waiting one.
    - **Recovering with a waiting key** sends the revision of the wrap it opened.
    - **Settings,** when a confirmation is refused or gets no clear answer, asks the server where the key stands before saying anything. It never claims the old key still works without knowing.
    - **A waiting key stored before this** is given a revision the first time it is read.
    - **A bot's regenerated key, used for the first time,** is its own receipt: the key itself names the waiting row, which is taken and put in place in one transaction. A key regenerated before this release, with no revision, works too. Before this correction it was refused with 403 while the old key went on working.
  - **Verified:** `tests/recovery-receipt.test.cjs`, 12 tests with real encryption on a disposable server.
    - A bot key regenerated before the upgrade, and one after, each work on first use and retire the old key. The previous commit refuses the older one.
    - Two renewals, then confirming the first, by hand and while recovering.
    - Two confirmations at once.
    - A failure injected between the two writes.
    - An app that sends no revision.
    - A waiting key from before.
    - MFA codes, bot keys, and the logs.
    - The keys and identity are unchanged throughout.
  - **Counterfactual:** against the previous server, 9 of the 10 server tests fail. In the first, confirming the first renewal put the second in place.
  - The existing handover tests now pass the revision.
- **[SECURITY] Sign-up's recovery key can't be skipped by a reload, a second window or a request that never answers (inspection of v2.180.0).** All three were confirmed against v2.180.0.
  - **Owed is recorded by the server.** Sign-up registers its keys with `enrollmentPending: true`, in the same request. The flag (`user_encryption_keys.enrollment_pending`, added at start-up, default 0) clears in the same transaction that stores the fingerprint and its recovery key. `/api/e2ee/status` and `/api/e2ee/keys/me` report it.
    - **After every unlock** the app asks before opening. If owed, it shows a new recovery key (never the unsaved one). With no answer it shows "Couldn't Check Your Recovery Key" and keeps asking; it never opens.
    - **Only a Boolean is an answer.** A flag that is present but malformed counts as no answer. A server from before the flag sends no such field, and only that is read as nothing owed.
    - **Before,** the only record was the screen's own memory. A reload while the fingerprint couldn't be read opened the app with no recovery key.
    - **Accounts from before** have nothing recorded, so they keep the optional fingerprint prompt.
  - **Starting over after a reset keeps the identity.** Such an account owes no sign-up recovery key: the server records nothing, and the screen says "You already have a fingerprint, from before your encryption keys were replaced. The key shown here was not used". It points to Settings, where the fingerprint is kept with its own recovery key.
  - **A fingerprint made in another window or device before the tap** is now said: "The key shown here was not used and opens nothing: discard it", with the stored fingerprint. Before, the screen closed by itself, even after the person had copied the key.
  - **Requests about the recovery key and fingerprint have a time limit:** 15 s, and each read-back attempt 30 s. A request past its limit is cancelled and counts as "unknown", never "failed".
    - **TRY AGAIN** reads what the server holds first, and writes only if it holds nothing.
    - **Before,** one read that never answered held "Saving…" for good.
  - **Verified:** `tests/e2ee-key-safety.test.cjs`, with the real gate and real encryption under jsdom.
    - A fingerprint made elsewhere after COPY.
    - A reload during an identity outage.
    - The check itself unanswerable, or answered with a malformed flag (`"unknown"`, `"false"`, 0, 1, null, an object or a list). With the Boolean check removed, the malformed case opens the app.
    - A held read after the save.
    - A save whose answer never comes.
    - An account from before.
    - `tests/recovery-receipt.test.cjs` covers the server flag.
  - **Counterfactual:** with the v2.180.0 client files put back, 5 of the 6 new gate tests fail. The account from before passes on both, as it should.
  - **Two earlier tests changed in expectation:**
    - A registration kept but unanswered now asks for the recovery key before the app, instead of opening it. That is the interrupted case.
    - The SEC-012 server counterfactual matches the new registration call.

## [2.181.0] - 2026-12-09

### Security
- **[SECURITY] Changing or resetting your password ends your other logins every time, or changes nothing (CORTEX-SEC-015).**
  - **One transaction:** the new password and the end of the other logins are written together. That covers their refresh tokens, including refresh swaps still waiting, every reset link, and sign-ins still waiting for their MFA code.
  - **Before,** the password was stored first and the logins were ended afterwards. A failure there was only logged, under a success.
  - **Now a failure is 503,** with "nothing was changed". The old password, and an emailed link, still work.
  - **Your own change** keeps the login that made it. Inside the transaction it checks again that the password you proved is still the account's, that this login wasn't ended meanwhile (Force Logout, ban, a staff reset or another change) and that the account is active. Otherwise nothing changes.
  - **An emailed reset** ends every login. Its link is used up inside the transaction, so one link can't reset twice.
  - **Sockets** close after the commit.
  - **The sign-up password rules** now apply to a change and to an emailed reset. A refused password doesn't use up the link.
  - **Wrong current passwords** are limited per account: 10 in 15 minutes. Being limited signs no one out.
  - **"Must change password"** clears only with a real change. `/api/auth/clear-password-change` now answers 410.
  - **You're emailed when your password changes:** your own change, an emailed reset, or a staff reset whose temporary password wasn't itself emailed.
    - It is sent only after the change committed, so nothing is sent for a change that failed or was refused.
    - A failure to send doesn't undo the change.
    - It carries no password, token or link. It tells you to open Cortex yourself if it wasn't you.
    - Its log lines name the account and a fixed reason, never the address or the mail server's own reply, which can quote it.
  - **Links in reset and new-device emails** use the server's configured address. The request's `Origin` is used only when it is in `ALLOWED_ORIGINS`.
    - **A server with no address configured** (`CLIENT_URL`, `ALLOWED_ORIGINS` or `FEDERATION_NODE_NAME`) used to mail a reset link to `http://localhost:3000`. It now makes no link, sends nothing, logs why, and answers as always.
  - **Verified:** `tests/password-change-revocation.test.cjs`, 19 tests on a disposable server.
    - A failure injected at each statement of both transactions.
    - Races held open at the hash: Force Logout, a ban, a staff reset, two changes, a change and a reset, and one link twice.
    - Another device's access token, pending swap, refresh token, socket and MFA step all refused.
    - This device continues through its next refresh.
    - The same file against the previous server fails 12 of 13.
    - Through the real mail service with a synthetic transport, the notice's log lines carry no address, sent or failed.
    - Counterfactuals: the reset route falling back like other email links mails a localhost link, and the notice without its label logs the address.
- **Staff confirm their own password before resetting someone's password or removing their MFA,** as they already do for role changes. The app asks by itself; nothing else changes for staff.
- **Emailed MFA codes come from a secure random generator (CORTEX-SEC-014).** They are still six digits, with the same lifetime and the same limit on attempts.

  Verified: `tests/mfa-emailed-codes.test.cjs` makes the old generator predictable in a throwaway server and sees that the codes for turning email MFA on, turning it off and signing in don't follow it. With the old line back, they do.
### Fixed
- **An ended session shows the sign-in page at once, on every screen.** "Log out all other devices", a staff password reset and Force Logout already ended the other devices' access straight away. But their screens went on looking signed in until some later request failed, and the encryption screens, which have no socket, never noticed. That was found in the 2.179.2 QA checks.
  - **When the server closes a socket** for an ended session (`auth_error` with `SESSION_REVOKED`, or close 1008), the app treats it as a claim. It checks the sign-in once (`GET /api/auth/session-check`, plus at most one refresh) and goes to sign-in only on a clear answer that it ended.
  - **A server outage, a 5xx or a timeout** changes nothing, so a dropped connection signs no one out.
  - **While no authenticated socket is up,** as on the encryption screens, the same check runs every 15 s. It also runs on coming back to the app.
  - **Signing out this way** clears what any ended session clears, and nothing more.
  - **Verified in two real browsers** on a throwaway server:
    - "log out other devices", Force Logout and a staff reset reached the sign-in page in about 0.2 s;
    - the encryption unlock screen in 14.6 s;
    - a 25-second server outage signed nobody out.
    - With v2.180.0 none of the four reached it within 30 to 40 s.
  - **A login with no refresh token** ("this session only", or an older app's) is signed out too. Every authenticated route's 401 for an ended session row now carries `SESSION_ENDED`. Before, it had no code, so the check couldn't tell an ended row from an old token and concluded nothing. A login with a refresh token still confirms through one refresh, because a renewal retires the old row.
  - `tests/session-watch.test.cjs` covers what each answer means. On a real server, "log out other devices" signs out both kinds of access-only login, while a database fault concludes nothing and the login that asked stays. With the bare 401 put back, the access-only login stays signed in.

## [2.180.0] - unreleased

### Changed
- **Managing Communities is a page, laid out like Settings, instead of a popup.** The popup was at most 680px wide and 85% of the screen tall, and a Community's eight sections (About, Channels, Waves to review, Members, Invites, Roles, Activity, Leave or close) were squeezed into it in their compact size.
  - It now fills the main area, like Settings, with the same full-size collapsible sections, one open at a time. ← BACK, or the phone's or browser's back, returns to where it was opened from. Choosing WAVES, FEED or another view also leaves it.
  - It opens from the same places: the list's ⋮ (Manage Communities), and a Community's ⋮ (Manage Community, New Channel, Invite People).
  - Nothing it can do has changed, and the server still decides what each person may do.
- **Fixed with it:** on a phone, opening Manage Community from inside a Community's own panel closed the page at once. The panel dropped its back entry at the moment the page added its own, and the page took that for back. The panel's entry now stays beneath the page: one back closes the page, the next closes the panel.

  Verified:
  - `tests/community-page.test.cjs` pins the page, its section size, where it's mounted and the back-stack rule; it fails on the old files.
  - Headless Chrome on a throwaway server, desktop and phone, 17 of 17:
    - both ways in open a page in the main area at full width, not a popup;
    - the Community's name and sections show, and a section opens in place;
    - ← BACK and the system back both return, and the app stays open;
    - on a phone, from a Community's panel, one back closes only the page and a second goes to the list.
  - Before the back-stack fix, the panel case failed.

## [2.179.4] - unreleased

### Changed
- **The WAVES header no longer folds the list away.** Tapping the title (or its ▾) used to hide the whole list, leaving only the header. That made sense when the list had two sections (COMMUNITIES and WAVES, until v2.126.0). With one header, it only meant a stray tap emptied the panel, and people took it for the list disappearing. The title is now just a title; + and ⋮ are unchanged.
  - Anyone who had folded it sees the list again: the stale `farhold_list_sections` entry is removed from the browser.
  - The desktop ◀ / Ctrl+B, which shrinks the list to the rail, is a separate control and is unchanged.

  Verified: `tests/single-pane.test.cjs` pins that the header has no fold and that the list always follows it; with the old `WaveList.jsx` put back, it fails.

## [2.179.3] - unreleased

New accounts are no longer asked for a recovery key they were never given. No migration, no server change.

### Fixed
- **Sign-up shows the recovery key, then makes the fingerprint with it.**
  - **The bug:** since v2.150.0, sign-up made a recovery key, stored it and never showed it. The fingerprint window then asked the new person for that key. They couldn't know what a fingerprint was or where the key was, and CREATE MY FINGERPRINT could only fail. Reported from QA on 2.179.2.
  - **The fix:** sign-up now makes the encryption keys only, then shows a new recovery key once, with COPY and DOWNLOAD. When the person taps I'VE SAVED IT, the fingerprint is made and the recovery key stored, in one request, through the same path Settings already uses (`createIdentity({ isNewRecoveryKey: true })`). Then it shows their fingerprint, says it's in Settings under Security, and goes on to the app. No key is ever asked for (`SignupRecoveryKey` in `KeyFingerprint.jsx`).
  - **Closing the app before saving** stores nothing made with that key. The next visit finds no fingerprint and offers a new recovery key. No one is left with a recovery key they never saw.
  - **The recovery key never leaves the device:** it is generated there and only wraps keys before they are sent, as before. DOWNLOAD saves a text file made in the browser.
  - **Only proof moves the screen on** (after Codex's review of the first version). The save's own answer is never taken as the outcome, because it can be lost after the server committed, or the read after it can fail. Every save is followed by reading back what the server holds (`utils/signupReadBack.js`):
    - **a fingerprint this key opens, with its recovery wrap:** the stored fingerprint is shown;
    - **one this key doesn't open:** it was made in another window first, and the person is told this key was not used;
    - **none:** "It wasn't saved", with TRY AGAIN;
    - **no clear answer after four reads:** "Couldn't confirm", with TRY AGAIN. A retry never makes a second fingerprint; the server refuses one.

    Neither failure offers a way into the app. The second version still offered LATER there, which opened the app with no recovery key saved, or without the fingerprint ever shown (Codex's second review). Only TRY AGAIN remains; a reload is the only way out, and the next visit asks again.

    Before the tap, the screen closes by itself only on a read showing a fingerprint already exists. A failed read keeps the key on screen. The first version closed on a failed read, letting someone into the app with neither, and could show "…" with CONTINUE after a save whose read failed.
- **People who already have no fingerprint** (everyone who signed up since v2.150.0 and never set one up) are offered MAKE A RECOVERY KEY first. I HAVE MY RECOVERY KEY, the second choice, shows the key field. A new key replaces the old recovery key, which was never shown anyway, and the window says so.

  Verified:
  - **Real app, throwaway server, 13 of 13 checks,** with network use refused beyond the machine itself, at phone and desktop sizes:
    - before the tap, no recovery key or fingerprint is stored;
    - after it, both are stored and the key shown opens both;
    - after a reload there is no prompt;
    - an account closed before saving is offered a new key, and the unsaved key is refused.
  - **`tests/e2ee-key-safety.test.cjs`:** a new account sees the key screen, with nothing sent to the recovery or identity routes. With the old sign-up code put back, that test fails, showing the app with the fingerprint window over it and an unseen recovery key stored.
  - **Same file, section 4: the real component with real crypto, against a fake server that stores what it is sent and fails on demand.** It covers:
    - a failed identity read before the tap;
    - a save committed with its answer lost and reads failing, after which the fingerprint shown is checked against one derived from the stored identity;
    - every read failing, then a retry;
    - a save that didn't commit;
    - a fingerprint made meanwhile by another session with another key;
    - COPY and DOWNLOAD;
    - an existing account with a saved recovery key, through both choices: I HAVE MY RECOVERY KEY keeps the wrap, and MAKE A RECOVERY KEY replaces it.

    With the first version's component put back, the three tests for Codex's findings fail. With the second version's put back, both failure tests fail on its LATER button: they assert that the only buttons are COPY, DOWNLOAD, I'VE SAVED IT and TRY AGAIN, and that the key screen stays.

## [2.179.2] - unreleased

Urgent security corrections on top of 2.179.1, which was never released by itself. No migration.

### Security
- **DOMPurify 3.4.18 → 3.5.0 (GHSA-hrxw-jjj6-2g2j, high, published 2026-12-03).** A crafted message could rebuild a template expression after sanitizing, in apps that use DOMPurify's `SAFE_FOR_TEMPLATES` option. Cortex doesn't use that option, so its messages were not exposed. The dependency gate fails on the advisory, and no exemption is made.

  Verified: 20 formatting and attack inputs, raw and through the app's renderer, give byte-identical output under both versions; the advisory's own proof works on 3.4.18 and not on 3.5.0; the full suite, the build and both audits pass.
- **Encryption keys can't be replaced by accident (CORTEX-SEC-012).** When the app couldn't find out whether someone has encryption keys, it treated them as new and could make new ones over the old. People could lose their encrypted history.
  - **Server:** registering keys never replaces existing ones, whichever app version asks. A reset, a confirmed rotation and replacing keys in Settings work as before.
  - **App:** only a clear "no keys" from the server opens first-time setup. On anything else it says it couldn't check, changes nothing and keeps trying. It can also be opened with encryption locked.
  - **An expired sign-in is refreshed before asking.** People back after more than an hour see the unlock screen, not the new-user one. Unlocking no longer fails with "Token expired".
  - **Keys that couldn't be fetched aren't a wrong password,** and no longer lead to the offer to reset them.

  Verified: `tests/e2ee-key-safety.test.cjs` runs the real app gate with real encryption against a server giving eleven kinds of bad answer, with and without the password at hand. It covers an older app against the corrected server, new accounts, and the real server's routes. With the old behaviour put back, the keys are lost.
- **Staff actions on accounts follow rank everywhere (CORTEX-SEC-013).** Two staff actions did not compare the ranks of the two people, as the others do. They now work only on someone of lower rank, and for a password reset the rank is judged again when it is written. An unknown role is refused.
- **A staff password reset ends the person's logins.** The new password and the end of every login, unfinished sign-ins and reset links included, are one transaction. If it can't be completed nothing changes, and staff are told. Before, whoever was signed in stayed signed in.
- **A sign-in that was checking an old password while it changed gets nothing.**

  Verified: `tests/staff-authorization.test.cjs` tries every rank against every rank, proves refused actions change nothing, and injects failures and races. Counterfactuals show the old behaviour with each fix removed.

## [2.179.1] - unreleased (audit remediation, batch 1)

The first corrections from the independent audit of 2026-12-02 (`docs/audits/`). Finding IDs are the audit's. No migration, no change to what users see except a swipe that settles again.

### Security
- **The dependency gate no longer calls a failed audit clean (CORTEX-SUP-001).** `tools/audit-gate.mjs` printed "audit clean" and exited 0 in four failure cases:
  - npm could not be started;
  - npm printed nothing;
  - the report was `{}`, or any object without a `vulnerabilities` key;
  - npm was killed after printing.

  A pass now needs positive evidence: a complete npm 7+ report (`auditReportVersion` 2, the vulnerabilities map, the metadata counts) whose counts match its entries, from an npm run that ended on its own with exit 0 or 1. Anything else exits 2, with the reason. The severity policy and the dated excuses are unchanged.

  `tests/audit-gate.test.cjs` covers the cases end to end against a fake `npm`:
  - a clean report and real findings;
  - npm missing, a registry failure, empty output, malformed and incomplete JSON;
  - counts that disagree, an npm killed by a signal, and one that hangs.

  Its fixtures are real npm 11 output. The counterfactual is the old decision copied into the test, and the old gate from git run by hand: it exits 0 for empty output, `{}`, a killed npm and a missing npm.

  Verified: the real audits of `server/` and `client/` still pass (461 and 627 dependencies).
- **Session tokens are kept out of the deprecated routes' log line (CORTEX-SEC-001).** `authenticateToken` accepts `?token=`, and the `/api/messages*` deprecation warning logged `req.originalUrl`. A legacy call authenticated that way therefore wrote the caller's session token into the PM2 log.

  A new `server/lib/redact.js` (`redactUrl`, `redactSecrets`) does two things:
  - replaces the value of any credential-named query parameter;
  - replaces anything shaped like a JWT, wherever it appears.

  The warning and the RSS feed error (whose URL can carry a key, and whose error text can quote it) go through it.

  `tests/log-redaction.test.cjs` boots a server and calls a legacy route with only `?token=`. It checks that:
  - the post still succeeds with the deprecation headers;
  - the warning is still logged with the route;
  - the token appears nowhere in the output.

  Counterfactual: with the old line restored, the token is in the log. URL authentication itself is unchanged; replacing session tokens in media URLs is a separate, later change.

  nginx is not covered by this fix: its default log format records query strings, and the template sets no other. See `docs/audits/claude/independent-review/06-NGINX-EXPOSURE-ASSESSMENT.md`. Nothing on any server was changed or inspected.

### Fixed
- **A released swipe on a ping settles again instead of snapping back (CORTEX-QUAL-002).** The row's style object had `transition` twice, and the second (`background 0.1s ease`) replaced the swipe's `transform 180ms ease-out`. Now there is one key that carries both.

  `tests/client-source-warnings.test.cjs` compiles every file under `client/src` with esbuild and fails on any warning. Vite had printed this one on every build. The test also checks that the row has a single transition. Counterfactual: the old `Message.jsx` fails the test.

  Verified by build and test only, not by a swipe on a device or in a browser.

### Changed
- The comment in `tests/communities-model.test.cjs` claimed the schema check compares only object counts. It compares definitions; the comment now says so (CORTEX-QA-001, now Informational).

### Batch 1B (corrections after Codex's independent verification; still unreleased)
Codex's verification (`docs/audits/codex/BATCH-01-INDEPENDENT-VERIFICATION.md`) rated SUP-001 and SEC-001 only partly corrected and asked for the SEC-006 owner procedure to be tightened and for the swipe to be checked at runtime. Details and results are in `docs/audits/claude/independent-review/08-BATCH-1B-HANDOFF.md`. The version stays 2.179.1.

- **Security: the dependency gate checks that npm audited the whole lockfile, and that every finding traces to an advisory (CORTEX-SUP-001).**

  *Codex's counterexamples:*
  - A zero-dependency "clean" report passed for a project whose lockfile lists 461 packages.
  - A high-severity package whose `via` reference pointed at nothing passed, as long as some other, excused advisory was in the report.
  - A third found while fixing those: an entry whose severity was an inherited property name (`constructor`) passed batch 1's check.

  *The gate now requires:*
  - `metadata.dependencies.total` equals the lockfile's entry count. In npm's own source, that total is the virtual tree's inventory less the root. It counts dev packages too, and it was confirmed against the real server, client, workspace and empty projects.
  - Every entry and advisory is checked field by field.
  - Severities are matched by own property only.
  - Every string reference resolves, and every package traces to an advisory at least as severe as itself.
  - npm's diagnostics are scrubbed of credentials before printing.
  - Warnings on stderr still don't fail a clean run (a real npm 11 warning is a fixture).

  *Compatibility:* npm 11.6.2 and 10.9.11 printed byte-identical reports, kept as the `metavuln.json` fixture.

  *Counterfactual:* the batch 1 gate is kept verbatim as a fixture, and passes each of the cases above.
- **Security: the deprecated-route and RSS log lines log validated fields, not raw strings (CORTEX-SEC-001).**
  - Batch 1's pattern-based scrubbing missed URL userinfo. `fetch` quotes `https://user:pass@…` whole in its error message.
  - It also missed fully percent-encoded embedded URLs.
  - The lines now come from `server/lib/log-fields.js`:
    - the deprecation warning logs the method, the path and the query's parameter **names**;
    - the RSS error logs the admin's feed label, the URL's origin, and the error's class and code. It also says whether the URL holds a user name or password, without printing them.
  - `redact.js` stays as defence in depth. It now also removes userinfo, decodes and checks encoded text (up to three levels), and catches a bare `token=` in prose.
  - The HTTP tests now cover the RSS path too, with three feeds that fail in different ways.
  - Counterfactuals: the pre-batch-1 deprecation line leaks the token, and batch 1's RSS line with batch 1's helper leaks the feed password.
- **SEC-006 assessment: the owner's nginx procedure is now a read-only script that prints only aggregates** (`06A-nginx-exposure-check.sh`, with `06A-NGINX-PROCEDURE-REVISED.md`). 06 is kept unchanged as the record. The script is tested on synthetic logs under gawk and mawk. No server was inspected and no configuration was changed.
- **The swipe settle (QUAL-002) was verified in headless Chrome at phone size.**
  - Fixed build: after a 50 px swipe is released, the row eases back to 0 over about 200 ms, through 9 intermediate frames, under `transform 0.18s ease-out`.
  - Pre-fix build: it snaps back in one frame. That build is byte-identical to the bundle the dev site serves.
  - Not yet checked on a real device.

### Batch 1C (corrections after Codex's verification of 1B; still unreleased)
Codex's verification of 1B (`docs/audits/codex/BATCH-01B-INDEPENDENT-VERIFICATION.md`) accepted SUP-001, QUAL-002 and QA-001 with qualifications, and found two gaps. Details are in `docs/audits/claude/independent-review/09-BATCH-1C-HANDOFF.md`. The version stays 2.179.1.

- **Security: the deprecated-route and RSS log lines print fixed values only (CORTEX-SEC-001).**
  - 1B's fields were checked projections of outside text. A synthetic marker survived in the feed label, the feed host, a request path segment, a query parameter **name** and a code-shaped error field.
  - **The deprecation warning** now gives:
    - the method, from a fixed list;
    - the route template Express matched (`/api/messages/:id`), from the routes that use the middleware;
    - `token` if present, with other parameters counted, not named;
    - the user id, only in the server-generated `user-<uuid>` form.
  - **The RSS error** names the feed by its position in the configured list and by which list it was (settings or `NEWS_RSS_FEEDS`). It adds the scheme and a failure class from a fixed table (connection refused, timed out, TLS certificate refused, …, other failure). The label, host, path, code and message are never printed.
  - Both builders catch everything and never coerce an object to a string. `redact.js` still runs over the result.
  - **Counterfactual:** 1B's helpers and both lines, kept verbatim as fixtures, print every marker.
  - URL authentication and the routes' behaviour are unchanged.
- **SEC-006 assessment: the owner's inspection script reports incomplete reads (`06B-nginx-exposure-check.sh`, with `06B-NGINX-PROCEDURE-REVISED.md`; 06A kept unchanged as the record).**
  - 06A's PM2 section discarded gzip's errors, so a corrupt archive read as zero.
  - Every nginx and PM2 file now has a read status: read in full, truncated archive, corrupt archive, unreadable, not a regular file, or processing failed. gzip's error text is classified and never printed.
  - Counts for a file not read in full are marked as a lower bound.
  - A final verdict says COMPLETE only when everything was read and counted.
  - The expiry counter no longer puts a path into shell syntax.
  - Tested on synthetic files only, under gawk and mawk, with a counterfactual showing 06A's false zero.

### Batch 1D (correction after Codex's verification of 1C; still unreleased)
Codex's verification of 1C (`docs/audits/codex/BATCH-01C-INDEPENDENT-VERIFICATION.md`) accepted SEC-001. It found one remaining defect, in the owner's SEC-006 inspection script. Details are in `docs/audits/claude/independent-review/10-BATCH-1D-HANDOFF.md`. The version stays 2.179.1.

- **SEC-006 assessment: a damaged gzip archive is never read as text (`06C-nginx-exposure-check.sh`, with `06C-NGINX-PROCEDURE-REVISED.md`; 06, 06A and 06B kept unchanged as the record).**
  - 06B read every file with `gzip -cdf`. With `-f`, gzip passes input it does not recognise straight through. A `.gz` whose magic bytes were damaged was therefore "read in full" as text, with zero matches, and the run said INSPECTION COMPLETE.
  - 06C picks one reader per file before reading, and never falls back to text:
    - strict `gzip -cd` for `.gz` names and for gzip content;
    - none for other compression formats (xz, zstd, bzip2, …), which are reported as `UNSUPPORTED COMPRESSION` and make the verdict INCOMPLETE;
    - `cat` for plain logs.
  - Damaged magic and trailing garbage are now `CORRUPT ARCHIVE`.
  - Tested on synthetic files only, under gawk and mawk. The tests cover Codex's exact counterexample, show 06B's false COMPLETE as a counterfactual, and check that intact, multi-member and unsuffixed gzip files and plain logs are still read in full.

### Batch 2 (authentication and session integrity; still unreleased)
The owner accepted Batch 1 on 2026-12-03 and authorised Batch 2: CORTEX-SEC-002, -003, -004, -005 and -007. Details, the session model and the evidence are in `docs/audits/claude/independent-review/11-BATCH-2-HANDOFF.md`. Not independently verified yet. The version stays 2.179.1.

- **Security: a session that can't be checked is refused, never admitted (CORTEX-SEC-002).**
  - `validateSession` asked first whether the session table existed, and treated "no" or a failure to ask as "valid, untracked". A revoked token passed whenever the table couldn't be read.
  - Only an explicit `SESSION_TRACKING_ENABLED=false` now skips the check. Any lookup failure denies, with `503 SESSION_CHECK_UNAVAILABLE` (on a socket, `auth_error` with that code and close `1013`). A passing database fault doesn't sign anyone out.
  - With tracking on, the server refuses to start if the session table is missing or unreadable.
- **Security: no silent start on storage that can't enforce sign-out or bans (CORTEX-SEC-007).**
  - The legacy JSON storage has no sessions, refresh-token revocation or account-status checks. A server set up from `.env.example` (where `USE_SQLITE=true` was commented out) chose it, said `SESSIONS=✅`, and answered logout with success while the token kept working.
  - The server now refuses to start without `USE_SQLITE=true`. The JSON storage starts only with both `ALLOW_INSECURE_JSON_STORAGE=true` and `SESSION_TRACKING_ENABLED=false`; the banner then shows `STORAGE=⚠️ JSON (insecure)`, and logout answers `revoked: false`.
  - `.env.example` now sets `USE_SQLITE=true`. **Deployment prerequisite:** every server's `.env` must have `USE_SQLITE=true` before this is deployed.
- **Security: cross-port standing is checked at the socket, and withdrawing it ends the login (CORTEX-SEC-004).**
  - The WebSocket handshake didn't ask whether a cross-port person's home node was still paired and active. The minute sweep closed their socket without revoking anything, and the client reconnected three seconds later.
  - The handshake now asks the same question as the REST API, before registering the socket. It also refuses a token for an account that no longer exists.
  - When the REST check, the handshake or the sweep finds standing withdrawn, the person's access sessions and refresh tokens are revoked, so restoring the node revives nothing.
  - Suspending, blocking or removing a node in the admin panel signs its people out and closes their sockets at once.
  - An unreachable home node is still not a withdrawal: the seven-day offline grace is unchanged.
- **Security: logout reports what happened (CORTEX-SEC-003).**
  - The access session and refresh-token revocations each failed silently, and logout answered success anyway.
  - Logout now revokes the access session, the login's other access sessions and its refresh tokens in one transaction. A failure changes nothing and answers `503 LOGOUT_INCOMPLETE`; a retry with the same token completes.
  - The web client (and so the native apps) still clears its own credentials whatever the answer. It now shows a notice on the sign-in screen when the server didn't confirm.
- **Logout closes this device's sockets only (CORTEX-SEC-005).** It used to close every socket on the account, so the person's other devices dropped and reconnected.
- **Security: signing other devices out ends their refresh tokens (found during batch 2).** "Logout all other devices" and revoking a single session revoked only access sessions, so those devices refreshed straight back in on their next request. Both now revoke the devices' refresh tokens too, in one transaction, and a single revoke closes that device's socket at once.
- **Tests:** `tests/auth-session-integrity.test.cjs` (35 cases) and `tests/client-logout-result.test.cjs` (10). Synthetic accounts, disposable servers and injected database faults only. Every fix has a counterfactual that strips it from a copy of the server, or of `AuthProvider`, and shows the original defect.

### Batch 2D (renewal lineage and preflight parity; still unreleased)
**Batch 2 accepted by the owner on 2026-12-03, with its documented qualifications**, after Codex's final verification at `ec64401` (`docs/audits/codex/BATCH-02D-INDEPENDENT-VERIFICATION.md`). Acceptance is not a release: deploying it needs every server to pass `tools/check-session-config.mjs` first (`docs/DEPLOYMENT.md`). The qualifications are listed in the remediation ledger.

Codex's verification of 2B and 2C (`docs/audits/codex/BATCH-02BC-INDEPENDENT-VERIFICATION.md`, at `ebe5eac`) found one blocker and one deployment qualification. The owner authorised exactly those two corrections. Details: `docs/audits/claude/independent-review/14-BATCH-2D-HANDOFF.md`. Not independently verified yet. The version stays 2.179.1.

- **Security: two renewals of one login can't split it in two (CORTEX-SEC-003, -002).**
  - The legacy renewal chose the new token's lineage from what the request carried before its home-node await.
  - Two renewals of one family-less token both saw "none". The first gave the session row a lineage. The second ignored that and minted its token under another one, so a sign-out reported as complete left that token working.
  - The lineage is now read from the session row inside the issuing transaction, assigned only if it has none, and read back. Both replacements share it, and a sign-out ends both.
  - Proven with both renewals held at the home node and answered one after the other. On `ebe5eac` the second replacement still worked after the sign-out.
  - The password-based `/api/auth/refresh` is documented as a new login, not a renewal (`docs/API.md`).
- **Deployment: the preflight reads settings exactly as the server does (CORTEX-SEC-007).**
  - `tools/check-session-config.mjs` always read `server/.env`. The server's `import 'dotenv/config'` honours `DOTENV_CONFIG_PATH`, `DOTENV_CONFIG_OVERRIDE` and the other loader options, so a custom settings file could fail at boot while the preflight said PASS (Codex's counterexample).
  - The preflight now builds dotenv's options the way `dotenv/config` does: from the environment, then from `dotenv_config_…=` arguments. It applies them from the server directory, and says when a custom file was used, without printing its path.
  - Tested for agreement with the server's own loader in eight cases. Server startup was already fail-closed and is unchanged.

### Batch 2C (SEC-010: account bans end every login; still unreleased)
The owner authorised CORTEX-SEC-010 into Batch 2 with an account lifecycle policy (2026-12-03). Details and evidence: `docs/audits/claude/independent-review/13-BATCH-2C-HANDOFF.md`. Not independently verified yet. The version stays 2.179.1.

- **Security: a ban or disable ends every login, and lifting it brings none back (CORTEX-SEC-010).**
  - A ban or disable ended the account's access sessions but not its refresh tokens. Refresh was refused while the status lasted, but an unused refresh token worked again the moment the ban was lifted.
  - The status change and the revocation of every access session and refresh token are now one transaction in `updateAccountStatus`. The account's sockets close once it commits.
  - Reinstating (directly, or by approving an appeal) ends any login left over too, including logins from accounts banned before this change. The person signs in again.
  - If the logins can't be ended, the status isn't changed: the moderator gets `503 MODERATION_INCOMPLETE`, nothing is disconnected, and nothing goes in the moderation log. An appeal approval and its reinstatement are one transaction.
- **Security: a sign-in can't outlive a ban that lands while it checks the password.** Sign-in, MFA, re-authentication, registration and cross-port sign-in read the account before their await. Credential issue now re-checks the status inside its transaction and answers `403 ACCOUNT_BANNED` / `ACCOUNT_DISABLED`. Before, a ban made during the password check was followed by a fresh refresh token that survived it.
- **Tests:** 19 new cases in `tests/auth-session-integrity.test.cjs`. They cover ban, disable, reinstatement and appeal; unrelated accounts; failure injection; and a sign-in, renewal and refresh held at their await while the account is moderated. Four new counterfactuals. On the 2B code, 11 of the 13 new non-counterfactual tests fail, all on behaviour.

### Batch 2B (corrections after Codex's verification of Batch 2; still unreleased)
Codex found Batch 2 not yet acceptable (`docs/audits/codex/BATCH-02-INDEPENDENT-VERIFICATION.md`). These are the owner-authorised corrections; details and evidence are in `docs/audits/claude/independent-review/12-BATCH-2B-HANDOFF.md`. Not independently verified yet. The version stays 2.179.1.

- **Security: production can't run on JSON storage or without session tracking (CORTEX-SEC-007, -002).**
  - Batch 2 refused the JSON storage only when its opt-in flags were missing, so `NODE_ENV=production` with both flags still started on it.
  - The weaker modes now need `NODE_ENV` to be exactly `development` or `test`. Anything else, including no `NODE_ENV`, gets the production rules: SQLite and session tracking are required.
  - A value other than `true` or `false` for `USE_SQLITE`, `SESSION_TRACKING_ENABLED` or `ALLOW_INSECURE_JSON_STORAGE` is refused rather than guessed at.
  - The rule is one module, `server/lib/storage-policy.js`. The new owner preflight, `tools/check-session-config.mjs`, applies the same rule to the same values and prints no configuration value.
  - The boot logs one line with the effective result. **Deployment prerequisite:** every server must pass the preflight (`docs/DEPLOYMENT.md`, "Storage and session requirements").
- **Security: logout says exactly what happened, and the client believes only that (CORTEX-SEC-003).**
  - With session tracking off, logout answered `revoked: true` while the access token kept working.
  - Every answer now carries `outcome`: `revoked`, `already_revoked` (established only when nothing in the login's lineage is still live), `unsupported` (with `revoked: false`), or `failed`.
  - The client counted any 2xx, most 401s and a moderation 403 as a confirmed sign-out. It now needs `revoked: true` with an outcome of `revoked` or `already_revoked`, and shows the sign-in notice for everything else. It still always clears its own credentials, and it does not retry.
- **Security: renewal and refresh can't outlive a revocation that lands while they wait (CORTEX-SEC-002, -004).**
  - The legacy renewal awaited the home node, then issued a new token without looking again. A sign-out, Force Logout or ban made during the wait was outlived. A rotating refresh had the same gap for a ban.
  - All three issuing paths (`/api/auth/renew`, `/api/auth/token/refresh`, `/api/auth/refresh`) now re-check the session, the account and its standing after their await, in one transaction with their writes.
  - A renewed token keeps its predecessor's lineage. Before, it dropped its family, and the refresh token outlived the sign-out.
  - A failed session write now fails the whole issue, with nothing written. Before, the refresh answered 200 with a token that didn't work.
- **Security: Force Logout ends the person's logins.** It used to set their presence to offline and nothing else. It now revokes every access session and refresh token in one transaction, then closes every socket. A failure answers 503 with nothing changed, and only someone of lower rank can be forced out.
- **Security: suspending, removing or restoring a federation node can't leave a login half-ended (CORTEX-SEC-004).**
  - Ending the node's people's logins is now part of the same transaction as the change of status or the removal. If it fails, nothing changes and the admin gets 503.
  - Restoring a node also ends any login its people still had, so a teardown that failed earlier can never be revived.
  - A refused renewal or refresh ends all of a cross-port person's logins consistently.
  - The seven-day offline grace is unchanged.
- **Tests:** 42 new server cases and 7 new client cases, with 12 new counterfactuals restoring the Batch 2 text.
  - The race tests hold the home node's answer until the revocation has completed.
  - The raw TAP of the new tests run against Batch 2 is kept in `docs/audits/claude/independent-review/evidence/`: 65 tests, 36 fail, 25 of them behavioural.
  - `npm test`: 1139/1139. Network-isolated Docker run: 1123 tests, 1114 pass, 9 environmental skips.

## [2.179.0] - 2026-12-02

Saving throws, finished: conditions from a failed save, advantage and disadvantage, and casting at a higher slot; and a security update to the server's XML parser. No migration.

### Security

- **fast-xml-parser 5.12.1** (GHSA-7cfw-w2rf-f3jc and GHSA-474x-hrwr-fgx4, moderate: validating attributes took quadratic time, so a crafted response could tie up the server). It reaches the server through the S3 client (B2 storage and recordings) and firebase-admin's storage client, which parse XML responses; overridden in `server/package.json` until they pick it up. Same major; the three small packages it now brings in are its own maintainer's.

### CI

- **The Capacitor CLI is a dev dependency.** tar had one high advisory on 2026-12-01 (excused until 2026-12-15 in the previous release) and sixteen more by the next day, fifteen fixed only in tar 8, which no version of the Capacitor CLI, node-gyp or electron-builder uses yet. tar reached the production audit only through `@capacitor/cli`, a build tool that runs on a build machine and is installed as a dev dependency in Capacitor's own instructions; it now sits beside electron-builder in `devDependencies`, and the excuse is gone. The build machine gets tar 7.5.24 (an override), which fixes the one advisory with a tar 7 fix (GHSA-ph3c-p786-j4rp). Nothing installs the client with `--omit=dev`; `npx cap --version` still answers 8.6.3.

### Added

- **A failed save gives its condition.** An effect has a condition on a failure (Hold Person: Paralyzed; a net: Restrained), read from the spell's or the stat block's text (`failCondition()`; both SRD layouts, "…or have the Paralyzed condition", "…or be knocked prone", "Failure: … has the Poisoned condition") and changeable in the form. The GM's **Apply** now applies it with any damage, once: onto a monster's entry in the encounter, or onto a character's sheet. An effect with a condition and no damage gets an Apply too. Read from 20 of the 2014 SRD's save spells and 32 of the 2024's, and from 87 and 77 of their monsters' save actions; text that says a target *can't* have a condition (Faerie Fire's Invisible) doesn't count.
- **Advantage and disadvantage on saves.** Each save to roll has a — / Adv / Dis choice, set from the rules: Restrained gives disadvantage on Dexterity saves, 2014 Exhaustion of 3 or more on every save, and a stat block's "advantage on saving throws against…" traits give advantage when they match (Magic Resistance against spells and magic, Brave against Frightened, Duergar Resilience against poison). Both cancel out. The reason shows beside it, and the GM or player can change it. The roll is 2d20 keeping the higher or lower, and the GM sees "adv" or "dis" beside the result. An effect knows whether it's magic: a spell from a sheet always is, a stat-block action named as a spell is, and the GM's own has a checkbox.
- **Automatic failures.** A Paralyzed, Petrified, Stunned or Unconscious creature fails Strength and Dexterity saves without rolling ("Paralyzed: fails automatically"), on everyone's device, from the conditions the table can see.
- **Casting at a higher slot.** A levelled spell whose dice grow with the slot has a **Lv** choice of the slot levels the character has. The damage button, **🛡 At targets** ("Fireball (level 5)", 10d6) and **Cast** (which spends a slot of that level or higher) all follow it. The dice per level are read from the SRD's At Higher Levels text (`spellUpcast()`: 29 of the 2014 SRD's 54 levelled damage spells and 37 of the 2024's 78; the rest add targets or rays, not dice) and kept on spells taken from now on; older ones look it up. A sheet can set its own in the spell's **+ PER SLOT LEVEL**.

### Fixed

- A character's save asked from their sheet or the map now counts 2024 Exhaustion (−2 a level), as their other d20 Tests did.

Verified headlessly on dev, a GM on desktop and a player on a phone. A DC 30 net: the player chose Adv and rolled 22 ("adv" on the GM's screen), both failed, and Apply all put Restrained on the skeleton's entry and Kaylee's sheet. A second Dexterity save then suggested disadvantage for both ("Restrained"), and the skeleton's secret roll came back "8 dis". With the skeleton Paralyzed, a Strength shove showed "Paralyzed: fails automatically", FAILED, → Prone. Kaylee's Fireball, taken without upcast dice, offered Lv 3–5; at 5 its button read 10d6, its saving throw was "Fireball (level 5)", 10d6, magic; Cast spent the level-5 slot. Hold Person filled in Paralyzed. Not tried: Magic Resistance against a monster in the browser (unit-tested). Dev's table and sheet were put back.

## [2.178.0] - 2026-12-01

Resistances, vulnerabilities and immunities. Web client only, no migration.

### Added

- **Damage meets the target's defenses.** On the GM's screen, damage of a known type is halved for a resistance (rounded down), doubled for a vulnerability, halved then doubled for both, and made nothing for an immunity, with the reason beside it ("Kaylee Frye → Skeleton: 1 bludgeoning → 2 · vulnerable bludgeoning"). A **×1 ½ ×2 0** choice beside each changes it: for a magic weapon against "nonmagical" resistance, or a type nobody wrote down. It applies to aimed damage rolls in 🎯 Attacks, to saving throws (each target's "takes 9 (of 19) · resists fire"), and to a stat block's **−N → target** button. An immune target takes nothing and gets no Apply button.
- **Where the defenses come from.** A monster's: its stat block's defenses line, read as the SRD writes it ("Resistances: cold, bludgeoning, piercing, and slashing from nonmagical weapons; Immunities: fire, poison"; `parseDefenses()`). 158 of the 2024 SRD's monsters and 165 of the 2014 SRD's have damage defenses, and every one is read except the Half-Dragon's, whose resistance is chosen. The 2014 "from nonmagical weapons" is kept and shown, so the GM can decide. A GM's own stat block takes the same form (the field now shows it as a hint). A character's: new **Damage resistances, vulnerabilities and immunities** in About on the sheet, shown under conditions ("Resists fire").
- **Where the type comes from.** A sheet attack's type, a spell's (kept when it's taken from the SRD; looked up for spells taken before), a stat-block action's text ("Hit: 5 (1d6 + 2) Slashing damage"; `actionDamage().type`), a saving throw's (read from the stat block, the spell, or chosen in the form). An aimed damage roll carries its type in its ref, `dmg:<encounter>:<combatant>:fire`; refs without one still work. A roll with several types (a bite plus poison) counts as its first.

Verified headlessly on dev, a GM on desktop and a player on a phone: the player's warhammer (1 bludgeoning) against a Skeleton showed and applied 2 (vulnerable); a 4d6 fire trap rolled 19, Kaylee (resists fire, set on her sheet) took 9, and the skeleton, set to ½ by the GM, took 9 ("set by you"); poison gas against the skeleton showed "takes 0 (of 12) · immune poison" with nothing to apply. Not tried: the stat block's −N button with a type (the same calculation). Dev's table and sheet were put back.

## [2.177.0] - 2026-12-01

Saving throws for spells and monsters' effects, and a security update to the WebSocket library. No migration; a new kind of table document (`effect`).

### Security

- **`ws` 8.23.1 (GHSA-37g9-w4hg-h9qr, high).** Cortex's WebSocket server ran `ws` 8.21.3, in which a client can exhaust the server's memory through unbounded automatic pong replies: a denial of service against every node's live connections. The direct dependency is now `^8.23.1`. Published 2026-12-01; it failed the dependency audit on the next pull request.
- **`websocket-driver` 0.8.3 by override** (GHSA-v36f-rjg3-3v46 critical, GHSA-c4gv-fww2-jp3r and GHSA-9g4r-f5gq-qjrr high: message corruption and denials of service). It comes in only through `firebase-admin`'s Realtime Database client (`faye-websocket`), which Cortex never uses (it uses Firebase only for push), so it was never reachable; overridden so the audit passes. `firebase-admin` and its messaging still load.

Verified: all 889 tests pass (they drive real WebSocket connections), and a live WebSocket on dev authenticates with the new `ws`.

### Added

- **Saving throws.** A spell or a monster's effect asks its targets for a save: the ability, the DC, the damage, and half or nothing on a success. Three ways to start one:
  - **🛡 At targets** beside a save spell on a character sheet, during an encounter. The DC is the sheet's spell save DC; the dice are the spell's (cantrips grow with level); half or nothing is read from the spell's SRD text ("half as much damage"), else half for levelled spells and nothing for cantrips.
  - **🛡 DC 14 DEX** beside a stat-block action whose text has a saving throw (`saveEffectOf()` reads both SRD layouts: "Dexterity Saving Throw: DC 18 … Failure: 54 (12d8) … Success: Half damage." and "a DC 18 Dexterity saving throw, taking 54 (12d8) … or half as much damage on a successful one"). Measured: 205 of the 2024 SRD's actions and 252 of the 2014 SRD's are read, 121 and 110 of them with damage; the ones not read are Legendary Resistance (no DC) and a few that need the GM (a zombie's DC that depends on the damage, the bulette's "Strength or Dexterity").
  - **🛡 Saving throw** in the GM's encounter toolbar, filled in by hand.
  Each one is a form: name, DC, ability, damage dice, half or nothing, and who must save (ticks, with "all monsters" and "all characters"). Starting it rolls the damage.
- **Rolling the save.** A player sees the save they owe on their character's sheet and above the map ("🛡 Fireball: Kaylee Frye, Dexterity save, DC 15 · 🎲 Roll +3", their sheet's save bonus) and in the Encounter tab. A GM rolls monsters' saves in secret, one at a time or **Roll for the monsters**, with the bonus from the stat block's saves line ("DEX +5") or else the ability modifier; a GM can roll for a character too.
- **The outcome, on the GM's device.** Each target shows SAVED or FAILED and what they take (all of it, half rounded down, or nothing); **Apply** or **Apply all** takes it off monsters' HP and characters' sheets, once each. **Say** posts who saved and who failed. **Done** clears it (the GM, or whoever cast it).

### How it's kept honest

The numbers are server rolls, never values a device writes: the damage roll carries `fx:<effect>:dmg` and each save `fx:<effect>:<combatant>`. A damage roll counts only from whoever made the effect or a GM, a save only from the target's owner or a GM, and only the first that counts (a re-roll is ignored). 5e saves have no automatic success on a natural 20. A monster's save rolled in secret stays hidden from players ("the GM rolls this one"). The DC is shown to the table.

### Server

- `table_docs` kind `effect`, audience `table` only. Anyone at the table may create one and owns it (`ownerId` is always the creator; naming another is 403); its owner and the GMs change or delete it; a player can't make one GM-only. Tested, with the encounter still the GMs' alone.

Verified headlessly on dev, a GM on desktop and a player on a phone: a GM's Rockfall (2d6, half) against a character and a goblin (the goblin's secret save failed and took 9; the player rolled from the prompt on her sheet, saved, took half, 4; **Apply all** changed both); a player's Sacred Flame from her sheet (DC 10 from her sheet, nothing on a save from the SRD text; the goblin saved and took 0, with no Apply offered); a Young Black Dragon's Acid Breath from its stat block (DC 14 DEX, 14d6, half: filled in from the text), the prompt above the player's map, and her save showing on both screens. A crash found on the way (the Spells tab didn't get the new button's handler) was fixed. Dev's table and sheet were put back.

### Roadmap

- Self-clearing fog of war from each token's sight and distance, which needs walls marked on the map, is on OUTSTANDING-FEATURES.md as a low-priority item.

## [2.176.0] - 2026-12-01

SRD monsters for the GM, quicker, and the right damage. Web client only, no migration.

### Added

- **Add SRD monsters from inside an encounter.** Add → Monsters has **+ From the SRD**: search, tap **Use this one**, and the monster goes into the GM's stat blocks (if it isn't there already) and is chosen, ready to add with a count and average or rolled HP. Until now an empty library said "make some in Monsters", and the GM had to leave the encounter to do it.
- **Several at once in the Monsters tab.** The SRD picker has check boxes and **Add N monsters**.

### Fixed

- **No more duplicate copies.** A copy remembers its SRD id (`srd`, as it always has); the picker now marks those as "Already in your stat blocks", and picking one opens the copy instead of making another. Dev's test table had three Goblin Warriors from repeat picks.
- **Damage only on a condition is no longer counted.** The SRD data's Damage field adds every damage dice in an action, so the 2024 Goblin Warrior and Goblin Boss read `1d6+2+1d4`, including the 1d4 that applies only with Advantage. Their roll button rolled it every time, and v2.175.0's **−N → target** took 8 instead of 5. `actionDamage()` now reads the text first (`hitDamage()`): the first sentence after "Hit:", each "plus N (dice)" that always applies, not one followed by "damage if", not an alternative ("or … with two hands"), not a save in a later sentence. The 2014 Flying Snake's "Hit: 1 piercing damage plus 7 (3d4) poison damage" now gives `3d4+1` and 8 (it was `1+3d4`, which isn't dice, and read as 1). A Damage field of the GM's own still wins when it no longer matches the text. Measured across both SRDs (1,990 actions): exactly those five change, none loses its damage, and none gains damage it shouldn't (the Guardian Naga's "Hit: The target must make a … saving throw" is left alone). Because it's read at display time, stat blocks already copied into a library are fixed too.

Verified headlessly on dev as the GM, desktop and phone: two goblins added at once, the third already there marked and opened instead of copied, its Scimitar rolling `1d6+2`; two wolves added to a running encounter straight from the SRD. Dev's table was put back afterwards.

## [2.175.1] - 2026-12-01

A dependency fix and the rebuilt standby recorded. No migration.

### Security

- **`cross-spawn` forced to 7.1.x in the client** (npm `overrides`). GHSA-ghv9-86vm-4v8m (critical, published 2026-12-01): command injection when spawning batch files on Windows, fixed in 7.1.0. It came in only through `@capacitor/cli` → `@ionic/utils-subprocess` (7.0.6), a build tool that neither the servers nor the app run, and the bug is Windows-only. It still failed the dependency audit on every pull request. The audit gate passes with 7.1.2; `npx cap --version` and the client build still work.

## [2.175.0] - 2026-11-30

Damage straight to the target, from the GM screen. Web client only, no migration.

### Added
- **Apply a stat block's damage to the target.** In an encounter, with a target chosen (🎯 in the Attacks box, or a token tapped on the map), each action in a monster's or NPC's stat block gets a **−5 → Kaylee Frye** button. It applies the action's usual damage at once: a character's hit points on their sheet, or a monster's in the GMs' half (and so Bloodied and Down). A toast confirms it ("Goblin Warrior 1: Attack: 4 damage → Kaylee Frye"). There's no button for the monster's own entry, so it can't hit itself.
- **Damage read from the action's text.** Before, a damage button appeared only when the stat block's Damage field was filled in. An action written the way stat blocks print it ("Hit: 5 (1d6 + 2) Slashing damage") now gets the roll button (1d6+2) and the apply button (5) from its text.
  - A fixed amount ("Hit: 1 Piercing damage") gets just the apply button.
  - Only the first damage counts: "plus 3 (1d6) Poison damage" is still the GM's to add.
- **A typed amount for the target.** Under the 🎯 target in the Attacks box: an amount with **Damage** and **Heal** (Enter is Damage). It's the same thing the monster rows' HP controls do, but it works on characters too, so the GM no longer switches to Sheets to change a player's hit points.

### Verified
- `ttrpg-rules`: damage from the Damage field, from the text, a fixed amount, the first of two damages, no damage, and a Damage field that isn't dice.
- **Headless on dev** (mal, GM on desktop, in the running encounter):
  - With Kaylee as the target, Goblin Warrior 1's stat block showed `Hit +3`, `1d6+1` and `−4 → Kaylee Frye`. The last took her from 3/10 to 0/10.
  - Typing 3 and Heal put her back to 3/10.
  - With the goblin as the target, typing 2 and Damage took it from 5/11 to 3/11, and Heal 2 restored it.
  - No console errors. Dev's goblin and Kaylee, including her death saves, are as they were.
- **Not tried:** a real phone, or two GMs applying at the same moment. A monster's HP is the GMs' document, version-checked; a character's goes through the sheet's conflict retry.

## [2.174.0] - 2026-11-30

The GM brings everyone to the map. Web client only, no migration.

### Added
- **📍 Bring everyone here**, on a map in the GM screen.
  - **What it does:** everyone else at the table who has the wave open is taken to that map. Their table panel opens (or switches to the Map tab), showing the part of the map the GM is looking at, and a toast says "📍 The GM brought everyone to The Ford".
  - **Players keep control:** they can still pan, zoom and move their own tokens. It's a one-off summons, not a live follow, so moving the GM's own view later doesn't drag theirs about.
  - **A hidden map:** the GM is asked, and the map is shown to the players first.
  - **Coming in late:** someone who opens the wave within 3 hours of a summons this device hasn't followed is brought then. A summons is followed once on a device, so reopening the wave later doesn't bring them back again. A live one brings every open tab.
  - **The framing:** a GM's whole desktop view, fitted onto a phone, would shrink the map, so it's never framed smaller than the phone's own fit of the picture. It's measured from the map box's layout size, not its on-screen rectangle, which is scaled while the panel slides in.
- **How it travels:** the summons is stored in the map document (`summon: { at, by, view }`), so it reaches everyone the way any change to the map does, encrypted like it in an encrypted wave. No server change (`latestSummon()`, `viewForArea()` in `ttrpg/map.js`).

### Fixed
- **The map's + − ⤢ buttons did nothing** (since v2.166.0). They sit on the map, which captured the pointer on every press, so their clicks never fired. Pinch and the mouse wheel worked, which hid it. Found while testing this release, when the GM's zoom didn't change.

### Verified
- `ttrpg-rules`: the newest fresh summons on a shown map, too old, from the future, hidden or locked maps, and the framing (centred, all of the area, never below the phone's fit).
- **Headless on dev**, mal on desktop and zoe on a phone with the wave open and the table panel closed:
  - mal zoomed in three times (now possible) and tapped Bring everyone here.
  - zoe's panel opened on the Map tab at The Ford, with the toast. Her map was centred on exactly the point mal sent (690, 499) at 0.505 zoom, filling her screen.
  - She went to her Character tab, mal brought everyone again, and she was back on the map.
  - After a reload she was not brought again.
  - No console errors.
  - Dev's map was cleared of the test summons.
- **Not tried:** a real phone, or someone in a different wave when the summons comes (they aren't told; they're brought when they open the table's wave within 3 hours).

## [2.173.0] - 2026-11-30

Initiative for a new encounter, targeting any token, rewards and loot. Web client and one server permission; no migration.

### Fixed
- **A player never got to roll initiative for the next encounter.** The Encounter tab stays mounted (v2.169.0). It opened the running encounter only when nothing was open, so a player kept looking at the one the GM had ended, which has no Roll initiative button. It now follows the encounter the GM is running, unless the player opened one themselves and it's still going. Found because a second open encounter on dev took the tab and then held it.
- **Rolling initiative no longer needs the Encounter tab.**
  - On the map, a player who hasn't rolled for the running encounter gets "⚔ Bat cave: initiative for Kaylee Frye 🎲 Roll initiative" above the turn order.
  - The sheet's INIT button counts too: it carries the encounter's ref when the sheet has a place without an initiative.
- **A token put on the map by hand couldn't be targeted.** Tapping it did nothing, because only tokens made from the encounter (or a character's sheet) were linked to anyone.
  - Such a token is now the one combatant with its name, so a "Bat" token is the encounter's Bat. A token left over from an earlier encounter, whose combatant is gone, matches the same way. Two of a name match neither.
  - The GM can link any token under the map: a "⚠ link to…" menu on each.
  - Tapping a token that's still nobody says so, rather than nothing happening.

### Added
- **The encounter beside the map (⚔).** It sits next to the 📜 sheet button and shows the encounter where the sheet goes (a column, or a drawer on a phone). On a monster's turn its stat block opens on the GM's device. The GM taps a character's token to target them, then rolls the monster's attack and damage, and the 🎯 Attacks list (v2.172.0) shows the hit and applies the damage to the character's sheet, all without leaving the map.
- **🏆 Rewards**, in the GM's encounter view once a monster is Down or the encounter has ended.
  - **Experience:** the Down monsters' XP by Challenge Rating (hidden ones too), editable, split evenly among the ticked characters and added to their sheets. A second GM sees it was given ("Given: 50 XP to Kaylee Frye"), and giving again asks first.
  - **Gifts:** give an item or coins straight to one character.
  - **Tell the table** (on by default) posts "🏆 Kaylee Frye gains 50 XP." or "🎁 Kaylee Frye gets Potion of Healing ×2."
- **XP on the 5e sheet**, under Classes, with "level 3 at 900" or "⬆ Enough for level 3". Levelling up stays the player's own (Level up ▲). A table that levels by milestones leaves it at 0.
- **💰 Loot: players loot the bodies.**
  - The GM makes a pile for a fallen monster's body or for the encounter's spoils, then adds items and coins.
  - Everyone at the table sees the piles in the Encounter tab and takes into their character: Take, Take 1, Take all, or for coins Take a share (split by the characters in the encounter).
  - The pile says who took what. Things stack with the same thing already carried, and coins go to the purse.
  - Taking writes the pile first, checked by version, so two people can't take the same thing. If the sheet can't be written, the item goes back.
- **Server:** a new table-document kind `loot`, for the table only. It is the one kind anyone at the table may change; only GMs create, hide or delete one.
  - Anyone can take everything, as with a real pile on a real table. The GM can see who did.
  - Taking from a pile opens nothing else: the test checks that the encounter is still the GMs'.

### Verified
- **Tests:**
  - `ttrpg-gm`: who may make, take from, hide and remove a pile, and that a second taker at the same version gets `DOC_CONFLICT`.
  - `ttrpg-rules`: initiative from a sheet or the map, XP by CR, the level table, shares, taking and stacking, and tokens matched by name.
- **Headless, on dev**, zoe on a phone and mal on desktop, with "Fight at the ford" running and a second encounter, "Ambush at the ford", also open:
  - **Initiative:**
    - mal ended Fight at the ford, started "Bat cave" with Kaylee, a Goblin Warrior and a Bat, and a Bat token was put on the map by hand.
    - zoe's Encounter tab moved to Bat cave by itself (before the fix it stuck on Ambush at the ford).
    - Her map showed the Roll initiative prompt, and her roll (1d20+3 = 12) was put in the order by mal's device.
  - **Targeting:** tapping the hand-placed Bat put the crosshair on it.
  - **The GM's side:**
    - mal turned on ⚔ and the encounter sat beside his map.
    - Bringing the goblin to 0 HP offered 50 XP, and Give XP wrote it to Kaylee's sheet.
    - A pile on the goblin's body got a Scimitar and 9 gp.
  - **Loot:** zoe took both. The pile said "Kaylee Frye took Scimitar / took 9 gp", and her sheet had the Scimitar and 9 gp.
  - No console errors on either device.
  - Dev's encounter, tokens and sheet were put back afterwards.
- **Not tried:** a real phone, or two players taking the last item at the same moment in the app (the server side is tested).

## [2.172.0] - 2026-11-30

Targeting in encounters. Web client only, no migration.

### Added
- **Pick a target, and your attacks go at it.** While an encounter is running:
  - **Tap a token on the map** without dragging it to target it, and tap again to let go. The target gets a red crosshair.
  - **Or pick from 🎯 Target** at the top of your sheet.
  - The target stays until you change it. Each device has its own.
- **Aimed rolls.** The sheet's attack buttons (weapons, spell attacks) and damage buttons (weapon, critical, spell dice) roll at the target. The roll's label says so ("Kaylee Frye: Longsword attack → Goblin Warrior 1"). With no target, rolls are as before.
- **The GM's device works out hit or miss.** A monster's AC and hit points are sealed with the GM key, so only a GM's device could. A new **🎯 Attacks** list in the GM's encounter view shows the last eight aimed rolls:
  - **An attack** shows its total against the target's AC: HIT, MISS, CRITICAL (a natural 20 always hits) or MISS (a natural 1 always misses). A monster's AC comes from the GMs' half, a character's from their sheet. **Say** posts "🎯 Kaylee Frye hits Goblin Warrior 1." to the wave. What players learn is the GM's choice; the AC is never sent.
  - **Damage** offers **Apply as damage** or **as healing**, since a healing spell uses the same dice button. It changes a monster's hit points (and so Bloodied and Down) or the character's sheet, temporary HP first. Each roll can be applied once: what's applied is recorded in the GMs' half, so another GM, or the same one later, isn't offered it again.
- **The GM's monsters attack too.** The Attacks list has its own 🎯 for the GM. Stat-block attack and damage rolls, from the encounter or the Monsters tab, go at that target.
- The refs are `hit:<encounter>:<combatant>` and `dmg:<encounter>:<combatant>`, carried the way initiative rolls already were, so the server needed no change. The rules (`targetRef`, `parseTargetRef`, `attackOutcome`, `attackerOf` in `client/src/ttrpg/encounter.js`) have tests. `docs/PRIVACY.md` now says the server sees that a roll was aimed, and at which entry, by id.

### Verified
- **Headless only**, in dev's running encounter:
  - **zoe on a phone:** tapping Goblin Warrior 1's token put the crosshair on it and set her sheet's target. Her Longsword attack and damage were stored with the goblin's ref, and their pings read "… → Goblin Warrior 1".
  - **mal on desktop:** the Attacks list showed "Kaylee Frye → Goblin Warrior 1: 8 vs AC 12, MISS" and her 2 damage. Apply as damage took the goblin from 5/11 to 3/11, and the row then said "✓ applied".
  - **mal aimed at Kaylee:** he rolled Goblin Warrior 1's stat-block attack and damage. The list named the goblin as the attacker and read Kaylee's AC 13 from her sheet. Applying the damage wrote her sheet.
  - Dev's encounter and sheet were put back afterwards.
  - No console errors. All tests pass.
- Not tried on a phone itself, or with two GMs applying the same roll at the same moment.

## [2.171.0] - 2026-11-30

The order of attack on the map. Web client only, no migration.

### Added
- **The turn order above the map.** When an encounter is running, a strip above the map shows everyone in the order they act, with:
  - a number for each person's place, and their initiative;
  - **NOW** (green) for whose turn it is and **NEXT** (amber) for who's after;
  - Bloodied as a red dot, and Down crossed out.

  It replaces the "Following …, round 1 · X's turn" line and scrolls itself so the current turn is in view. Your own characters are in amber.
- **The same number on each token**, in a small badge at its top-left (green on the token whose turn it is). A Down monster loses its turn, so it has no number, the same rule as **Next turn**. A fallen character keeps theirs, for death saves.
- **Tap someone in the strip to centre the map on their token**, with a yellow ring for a moment. Someone whose token you can't see isn't offered: a token under fog would otherwise give its square away.
- Built only from the half of the encounter the table already reads, so combatants the GM hasn't revealed, and monster hit points, still don't show. The rule is `turnOrder()` in `client/src/ttrpg/map.js`, with tests.

### Verified
- **Headless only**, in dev's running encounter (round 1):
  - **As zoe on a phone (390×844):** the strip read "1 Kaylee Frye 30 NEXT, 2 Goblin Warrior 1 8 NOW, Goblin Warrior 2 (Down, not on the map)", matching the tokens' badges, 1 and 2. That goblin's token is under fog for zoe, so it wasn't offered. Tapping Goblin Warrior 1 centred the map on it and ringed it.
  - **As mal on desktop (1440×900):** the same order, and the fogged goblin could be centred.
  - No console errors. All tests pass.
- Not tried on a phone itself.

## [2.170.0] - 2026-11-30

The map and your sheet together. Web client only, no migration.

### Added
- **Your sheet beside the map.** On the table's Map tab, the sheet you have open shows too, so you don't leave the map to take damage or roll.
  - **On a wide screen** (1150 pixels and up, not a phone) it's a column beside the map, the whole sheet. The panel widens to fit both.
  - **On a phone or a narrow window** it's a drawer over the bottom of the map. Folded, it shows the sheet's top: HP with Damage, Heal and Temp, AC, initiative, speed. **▲ the whole sheet** opens it over most of the map, and **▼ back to the map** folds it again. On a 390×844 phone the map keeps 259 pixels.
  - **📜 in the panel's header** turns it on and off, remembered for the wave. It's on by default for players with a sheet open. It's off for GMs, who often open other people's sheets just to look. With no sheet open, 📜 goes to the sheets so you can pick one.
  - It's the same sheet as on the Character tab, moved rather than loaded twice, so a change in one place is the change in the other.

### Verified
- **Headless only** (Chrome), as zoe (a player) and mal (the GM) in a table wave:
  - **Phone (390×844):** the folded drawer reached the AC row, and nothing overlapped the map or its token list. Damage 1 then Heal 1 from the folded drawer took zoe's HP from 3 to 2 and back to 3. Opening, folding, hiding, showing again and the Character tab all behaved.
  - **Desktop (1440×900):** the panel was 1360 pixels: the map 919, the sheet a 440-pixel column beside it.
  - mal's map started without the sheet. 📜 with no sheet open went to the Sheets tab.
  - No console errors. All tests pass.
- Not tried on a phone itself.

## [2.169.0] - 2026-11-30

The table in one panel, and GMs can give sheets to players. No migration.

### Added
- **A GM can give a character sheet to a player.** A GM often makes the characters, or a pre-made one for a new player, and until now a sheet stayed with whoever made it.
  - **Give to a player…** in the sheet's ⋮ menu (GMs only) picks anyone in the wave. When a GM makes a new sheet, **WHO PLAYS IT** does the same in one step.
  - The player then owns it: they change it, choose who sees it, and see it under their own sheets. GMs can still change it, as with any sheet.
  - **Its tokens go with it**, so the player can move their character on the map. So do the encounters that list it, so "your turn" reaches the player and not the GM. In an encrypted wave only a device can tell which tokens stand for which sheet, so the GM's device names them.
  - New route `POST /api/waves/:id/sheets/:sheetId/owner`, GMs only, with a counterfactual test: without the GM check, a player takes someone else's sheet. Nothing is re-encrypted: a sheet is sealed to the wave and its id, not to its owner.

### Changed
- **Character sheets and the GM screen are one panel, a tab each:** Character (Sheets for GMs), Encounter, Map, Handouts (GMs: Monsters, and Notes). Until now they were two panels: opening one closed the other, and each opened at its start (the GM screen on Encounter, the sheets on the list). A player going between the map and their sheet took three or four taps every round. Now it's one tap.
  - **Each tab keeps its place** while the panel is open: the open sheet and how far down it you were, the map's zoom and pan, the open encounter.
  - **The panel remembers the last tab and the open sheet** on this device, for each wave and each person, so it reopens where you left it.
  - On a wide screen the panel widens for the map and narrows for the other tabs, as the GM screen did.
- **A 🎲 button in the wave's title bar opens the panel.** It's there only in a wave that is a table, and only with Tabletop games switched on. The ⋮ menu entries still work: **Character sheets** opens the sheets tab, and **GM screen** (players: **Encounter, map and handouts**) opens the last other tab. The message box's **Character Sheets** opens the sheets tab.
- The GM's "My rolls" setting shows on every tab but the sheets, where it doesn't apply.

### Dependencies
- **Two advisories excused on 2026-10-31 came up for review today, and the fixes had arrived:**
  - **minimatch** GHSA-g3hv-75wg-m249: a denial of service through pattern amplification.
  - **glob** GHSA-3g3m-2fjr-6pw4: a glob can keep walking the filesystem after it is cancelled.
- **Server:** `firebase-admin` 14.5.1, with Firestore 9.4.1 under it. That Firestore uses google-gax 6, which no longer brings in rimraf, glob or minimatch at all. Cortex uses firebase-admin only for push notifications. On dev the SDK initialized after the update, and all tests pass.
- **Client:** the Capacitor CLI 8.6.3, whose rimraf 6.1.4 uses glob 14 and minimatch 11. electron-builder still carries old copies, but it's a dev dependency, which the gate doesn't audit.
- The gate's list of excused advisories (`tools/audit-gate.mjs`) is empty again. Both packages now pass `npm audit` at moderate and above.

### Verified
- **Headless only** (Chrome, 390×844 phone and 1400×900 desktop), as zoe (a player) and mal (the GM) in a table wave:
  - The 🎲 shows in the table wave and not in an ordinary wave.
  - A player opened their sheet, scrolled it, went to the map and back: still the same sheet at the same place. Closing and reopening came back to the map; the sheets tab still had the sheet open.
  - mal on the same browser started on the sheets list, not zoe's sheet.
  - The GM's five tabs fit a 390-pixel phone. The desktop panel was 460 pixels wide on the sheets and 960 on the map.
  - mal made a GM-only sheet with a token and an encounter entry, and gave it to zoe from the ⋮ menu. The sheet, the token and the encounter entry were zoe's afterwards, and the sheet was listed under hers. The test data was deleted afterwards.
  - No errors in the console. All tests pass, including the new ones for giving sheets.
- Not tried on a phone itself.

## [2.168.1] - 2026-11-26

### Fixed
- **A gap under the message box on phones.** It left room for the phone's gesture bar, which the bottom navigation underneath already does, so the space was counted twice: about 22 pixels on a Pixel 7. Seen on the phone: headless Chrome reports no gesture bar, so v2.168.0's measurement missed it. The message box now sits 4 pixels above the navigation.
- **"+ Set topic" no longer takes a second line under a wave's title on a phone** when the wave has no topic; **Set topic** is in the wave's ⋮ menu there. A topic that's set still shows.

## [2.168.0] - 2026-11-26

More room for the conversation on a phone. Web client only, no migration.

### Changed
- **The wave view had lost space as features were added.** On a Pixel 7 (412×915) the messages had 504 of 915 pixels, and two GIFs didn't fit on screen together. They now have **649 pixels, 29% more**, and two GIFs fit with room to spare.
  - **The message box is one row on a narrow screen:** ⋮, the text box, ➤. The formatting (Aa) and bigger-editor (⛶) buttons moved into the ⋮ menu, instead of a second row of buttons under the text box. The placeholder is short enough for one line ("Message · @ to mention"); the long one wrapped onto two lines, and the box grew to fit it. Down from 152 to about 86 pixels.
  - **The pins and events bar is gone when there's nothing in it.** Its "No pins / No events" chips took a line of every wave. With a pin or an upcoming event it shows as before. **New event** moved to the wave's ⋮ menu.
  - **The wave title is tighter on a phone:** 4px of padding, not 12px. Down from 69 to 53 pixels.
  - **GIFs and clips in a message** are at most 240 pixels tall (or a third of the screen, whichever is less). In encrypted waves they were full width at their own height, so one tall GIF could fill a phone screen. Unencrypted waves already showed small thumbnails.
- Desktop keeps its layout. The message box goes to one row only when it's narrow, which a wide thread panel isn't.

### Verified
- **Headless only** (Chrome at the Pixel 7's 412×915):
  - The messages area measured 504 pixels before and 649 after.
  - Two tall GIF-sized pictures with their name lines took 576 pixels and both showed at once.
  - 880 tests pass.
- Not tried on the phone itself.

## [2.167.0] - 2026-11-26

Maps follow the encounter, and a measuring tool. Web client only, no migration.

### Added
- **Tokens follow the running encounter**, on everyone's screen:
  - A green pulsing ring shows whose turn it is.
  - A red ring means **Bloodied**; greyed with a red cross means **Down**.
  - The map says which encounter it's following, the round, and whose turn it is.
  - A monster's state comes from the encounter, so players still never see its HP. A character's comes from their sheet, when the viewer can read it.
  - A token is linked by the combatant it was made from, or by the character sheet it shares, so tokens placed before this version link too.
- **Tokens from the encounter:** + Token on the GM's map offers each combatant without a token yet ("From the encounter…"), or **Add all**. New tokens are placed in a row across the middle to be dragged into position. Characters' tokens can be moved by their players.
- **📏 Measure**, for everyone, GM and players. Drag from one square to another for a line and the distance, in squares and feet: a diagonal counts as one square, and the feet per square come from the grid. It stays until the next measurement.

### Verified
- **Tests:** 880 pass. New in `tests/ttrpg-rules.test.cjs`: whose turn and Bloodied/Down for monsters (from the encounter) and characters (from their sheets when readable); linking by combatant or sheet; nothing shown when not started or not running; the map following the running encounter touched last.
- **Headless only** (Chrome on dev; mal at 1400×900 as GM, zoe at 390×844):
  - mal started an encounter with Kaylee and two goblins, and Add all put the two goblins on the map. Kaylee already had a token, linked through her sheet, which showed Bloodied (her sheet has 3 of 10 HP).
  - The turn ring moved from Kaylee to Goblin Warrior 1, which showed Bloodied after 6 damage. Goblin Warrior 2 showed Down after 20.
  - zoe saw the same marks on what was visible to her, and measured 3 squares, 15 ft.

## [2.166.0] - 2026-11-25

Tabletop role-playing, phase 5: maps. Server and web client, no app build. Migrates (one new column).

### Added
- **A Map tab** on the GM screen, and on the players' screen (now "Encounter, map and handouts").
- **Uploading:** a GM uploads a picture, which is kept up to 4096 pixels a side (pictures in pings are cut to 1200). A new map stays the GM's until **Show to players**, and can be hidden again.
- **The grid:** square, with size, shift, colour and feet per square, set to line up with the picture's own grid.
- **Fog of war,** drawn on the players' screens.
  - The GM turns it on, then drags rectangles with **Reveal** or **Hide**, or uses Reveal all and Fog all.
  - Players see only the revealed squares, and other people's tokens only where they're revealed. The GM sees the fog dimmed.
- **Tokens:**
  - A GM adds one from a character sheet or by name, with a colour and a size (1×1 up to 4×4), and chooses who may move it.
  - Players add their own with **+ My token**.
  - Drag to move: it snaps to the grid, shows the distance as you go ("3 sq · 15 ft."), and moves on everyone's screen when let go.
  - A **hidden** token (a monster not yet seen) is the GMs' alone until revealed.
- **Moving around:** pan with a drag or two fingers, zoom with the wheel or a pinch, and ⤢ fits the map.

### Security and privacy
- **Tokens have owners.** A player may add a token only for themselves and only for the table, and may move or remove only their own; nobody but a GM can hide one.
  - **Enforced by the server** (`tableDocWritable`), with a counterfactual test: with the check stripped, one player moves another's token.
- **What players receive:** maps being prepared and hidden tokens are sealed with the GM key, so players never receive them. Shown maps and visible tokens are encrypted under the wave key in an encrypted wave.
- **The map picture itself is not end-to-end encrypted**, as with every attachment in Cortex. It's bound to the table's wave and served only to its members. `docs/PRIVACY.md` says so.
- **Fog is drawn on the player's screen**, as decided. Someone who looks at the picture directly sees all of it; what must stay secret belongs in hidden tokens.
- **Map uploads** are for the table's GMs only, JPG, PNG or WebP, at most 20MB.

### Not yet
- Hex grids.
- Measuring without moving a token.
- Linking tokens to the encounter's initiative order.

### Verified
- **Tests:** 879 pass.
  - **New in `tests/ttrpg-gm.test.cjs`:** map uploads (GM only, a 5000-pixel picture kept at 4096, not fetchable from outside the wave); maps GM-only until shown; tokens (a player's own, not someone else's, not hidden, moved by owner and GM, removed by owner only; hidden ones never reach players); the counterfactual.
  - **In `tests/ttrpg-rules.test.cjs`:** squares, snapping (2×2 tokens too), 5e distance, fog painting, and which tokens a player sees.
- **Headless only** (Chrome on dev; mal at 1400×900 as GM, zoe at 390×844):
  - mal uploaded a 1400×1000 map, set 100-pixel squares and showed it.
  - He turned on fog and revealed a 5×4 room by dragging, then added Kaylee's token and a hidden goblin.
  - zoe saw only the room and her own token, and dragged it to (4, 4); it moved on mal's screen.
- Nothing has been tried on a real phone.

## [2.165.0] - 2026-11-25

Character sheets: armour class from equipment, and rolling ability scores. Web client only, no migration.

### Fixed
- **Equipped armour now counts towards AC, and AC can be changed where you'd look for it.** Until now AC was a single number that only the About tab's Combat section could change, and ticking EQ on armour did nothing.
  - **Worked out from equipment by default:** the best equipped armour (its base, plus Dexterity up to its cap), or unarmoured 10 + Dex. Unarmoured, a Barbarian adds Constitution and a Monk adds Wisdom (a Monk not with a shield).
  - **Then bonuses:** every equipped item with a bonus (a shield's +2), and an "other bonus" for anything else, such as the Defense fighting style or a spell.
  - **Seeing and changing it:** tap AC at the top of the sheet to go to the AC settings. They show the breakdown ("Chain Mail 16 · Shield +2"), and **Set it myself** takes over completely.
  - **Armour from the SRD** carries its AC. Any item can be given one in Gear, such as "14 + Dex max 2", or "+2" for a shield or ring. Armour added before this version gets its AC filled in the first time its sheet is opened by someone who can edit it.
  - **Older sheets:** a sheet with an AC typed in (anything but the blank 10) keeps it as set by hand.

### Added
- **🎲 Roll or set ability scores** (Abilities tab), then put each number where you want it:
  - **Roll 4d6:** the server rolls 4d6 six times, dropping the lowest die of each, in one roll that goes into the wave like any other, so the GM sees every die.
  - **The standard array** (15, 14, 13, 12, 10, 8).
  - **Point buy:** 27 points, scores 8 to 15.

### Verified
- **Tests:** 875 pass. New, in `tests/ttrpg-rules.test.cjs`:
  - AC: armour parsing, Dex caps, carried versus worn, the best armour, shields, the other bonus, Barbarian and Monk Unarmored Defense (the Monk losing it with a shield), set by hand, and older sheets;
  - armour from the SRD carrying its AC;
  - scores: 4d6-drop-lowest read from one server roll, always 3 to 18, and the point-buy costs (the standard array costs exactly 27).
- **Headless only** (Chrome on dev, as zoe at 390×844):
  - Rolled scores (5, 17, 13, 11, 15, 7) were placed, and the roll card in the wave showed all 24 dice to the GM.
  - Chain Mail and a Shield came from the SRD as "16" and "+2". AC went from 13 unarmoured to 18 once they were equipped, 20 when set by hand, and back to 18.

## [2.164.0] - 2026-11-25

Character sheets: Ability Score Improvements, feats and multiclassing. Web client only, no migration.

### Added
- **Ability Score Improvements are applied.** Each one gets a chooser: +2 to one score, +1 to two (stopping at 20), or a feat the character qualifies for. The feats are Grappler in the 2014 SRD, and the general feats in 2024, by level and scores, with the feat's own +1 chosen too.
  - **Where it shows:** when filling from the SRD, when levelling up, and later with **Choose** on the Features tab for any that weren't decided. That includes ones added by v2.163.0.
  - **On the sheet:** the choice appears on the feature ("Ability Score Improvement: +2 INT"), and a feat is added as its own feature with its text.
- **Epic Boons (2024, level 19):** a boon or another feat. A boon can raise a score to 30.
- **Adding a class** (About → + Class (multiclass)):
  - It lists the classes with the multiclassing scores each needs, for the new class and the ones you already have. This is shown as a warning, not a block.
  - It adds the new class's level-1 features, the proficiencies multiclassing gives (Rogue: Light Armor, Thieves' Tools), its skill choice (one for a Bard, Ranger or Rogue), and the fixed hit points.
- **Fill from the SRD** also offers the multiclass skill choice for each class after the first.

### Fixed
- **Levelling up one class touches only that class.** In v2.163.0, levelling one class of a multiclassed character also added any missing features of the other classes. Nothing was ever removed, only extra features added. Found by a new test.
- **The fill screen's new views** (choosing a class, choosing for an improvement) crashed on opening, because a style was used before it was defined. Found in headless testing before release.

### Verified
- **Tests:** 872 pass. `tests/ttrpg-fill.test.cjs` now has 9, covering:
  - a Fighter 6 with two improvements, one chosen at once (+2 STR, stopping at 20) and one later (Grappler, +1 DEX);
  - Grappler not offered twice, origin feats and boons not offered at an improvement;
  - an Epic Boon taking CON to 21;
  - 2014 Grappler needing STR 13;
  - multiclassing prerequisites for both the new and the current class (Fighter's STR *or* DEX);
  - a multiclass Rogue getting one skill and its proficiencies, once.
- **Headless only** (Chrome on dev, as zoe at 390×844), on a Wizard 2:
  - added Rogue (warned it needs DEX 13 and INT 13), with its features, proficiencies and one skill;
  - Wizard 3 with the Evoker subclass;
  - Wizard 4 taking +2 INT at its improvement.

## [2.163.0] - 2026-11-25

Tabletop role-playing: fill a character sheet from the SRD. Web client only, no migration.

### Added
- **Fill from the SRD…** on a D&D 5e sheet's About and Features tabs. It shows everything it would add, adds it in one go, and offers **Undo**.
  - **Class and subclass features** for every level the character has. The subclass is matched by name, or chosen from the SRD's. They're listed on the Features tab by name and source ("Rage · Barbarian 1"); tap one for its full text.
  - **Limited-use features become resources**, with the right maximum and the right rest to get them back: Rage, Bardic Inspiration, Channel Divinity, Wild Shape, Second Wind, Action Surge, Indomitable, Ki or Focus Points, Divine Sense, Lay on Hands, Sorcery Points, Mystic Arcanum, Arcane Recovery, Favored Enemy. In 2024 several come back one at a time on a short rest; those say so.
  - **Species or race:** traits, speed and size. For 2014, the racial ability increases can be added to the scores if you choose.
  - **Background:** skills, tools, and its feature (2014) or feat (2024).
  - **Class skills:** choose as many as the class allows.
  - **Starting equipment:** choose between each option, and pick an item where it says "any martial weapon". Packs are unpacked so their weight counts, weapons become attacks, and the gold goes in the purse.
  - **Hit points:** the whole hit die at level 1, the fixed value after, plus Constitution each level. This is ticked for a sheet still on the blank 10 HP.
- **Level up** on each class (About tab). It adds that level's features (and asks for a subclass at the level that brings one), raises resources (new uses added to what's left), and adds the fixed hit points, or leaves them to you if you roll.
- **Several spells at once:** Spells → + From the SRD can show only your class's spells up to your highest spell slot, with a tick box on each; then **Add N spells**.
- **It only adds.** Nothing on the sheet is replaced, and nothing already there is added twice, so filling or levelling again is safe. **Undo** takes a fill back out and leaves anything changed since.
- **Sheet size:** feature text is read from the SRD when shown, not stored in the sheet, so sheets stay small.

### How the data is made
- `tools/build-srd.mjs` now also writes classes (features by level, the per-level counts such as Rages and Ki, subclasses, skill choices, starting equipment), all class and subclass features, species and their traits, backgrounds, and 2024 feats. It uses the same pinned 5e-bits commit, so everything is from the SRD.
- **Who decided the resource rules:** which features count as limited-use, and which rest brings them back, is my reading of the SRD class tables. It's in `classResources()` in `client/src/ttrpg/fill.js`, covered by tests.

### Not yet
- Ability score improvements and feats you choose at a level are listed as features, not applied to the sheet.
- No skill choices for a second class.
- The 2024 background ability increases are shown for you to apply.

### Verified
- **Tests:** 869 pass. New: `tests/ttrpg-fill.test.cjs` (6), all run against the real generated data.
  - Every class and level in both editions resolves to features, every species trait exists, and every item named in starting equipment is in the equipment list.
  - A 2024 Fighter 5 Champion gets the right features, resources, skills, species, background and kit, and filling it twice adds nothing twice.
  - A 2014 Barbarian levelling from 2 to 3 gets Primal Path and Frenzy only, and Rage goes from 2 to 3 with the new use added to what was left.
  - Each edition's resource rules hold.
  - Undo works and keeps later changes.
  - Hit points are right, including multiclass.
- **Headless only** (Chrome on dev, as zoe at 390×844): a new 2024 Wizard filled as a High Elf Sage.
  - 12 features, Arcane Recovery, four skills, both kits and 13 GP, and 6 HP.
  - Levelled to 2: Scholar, and 10 HP.
  - Three spells added at once from the 45 Wizard spells of level 1 or lower.

## [2.162.0] - 2026-11-25

Tabletop role-playing: the GM's notes, stat blocks and monster hit points are sealed to the GMs' own keys. Server and web client, no app build. Migrates (one new table, one new column).

### Security
- **The GM key.** A table's GM-only documents are now encrypted with a key only its GMs hold, in every wave, plain or encrypted. That covers the GM half of an encounter (monster HP and AC, hidden combatants), the stat blocks, and notes not yet shared. Neither the server nor a player who also runs the server can read them. In v2.160.0 they were only kept from players by the server, which was a stated limit; this closes it.
  - **How the key gets to each GM:** a GM's device makes the key and wraps a copy for each GM, the same way a wave's key is handed out. Each copy is bound to the wave, the version and that GM, and is opened only if its wrapper's key is one their fingerprint signed. The current version must also have been wrapped by one of the table's GMs. The server stores only the wrapped copies and can't open them.
  - **What the server enforces:** it refuses a GM-only document that isn't sealed with the GM key (`GM_KEY_REQUIRED`). It also refuses a document for the table that is, since the table couldn't read it.
  - **A new GM gets the key only when a GM chooses to share it.** The GM screen shows "Zoe is a GM here but doesn't have the GM key yet" with **Share it**, and the new GM sees that they're waiting. So a GM that a compromised server slipped onto the list gets nothing unless a real GM agrees.
  - **When someone holding the key stops being a GM** (removed, or gone from the wave), the next GM to open the screen makes a new version for the remaining GMs and seals everything again with it.
  - **Sharing a note as a handout** seals it for the table; making it GM-only again seals it with the GM key.
  - **Upgrading:** documents made before this version are sealed with the GM key the first time a GM opens the GM screen.
  - **Tested with two counterfactuals:**
    - with the read check stripped, a player gets the note, but only as ciphertext they can't open;
    - with the sealing rule stripped, the server would store a GM note as plain text.

### Verified
- **Tests:** 863 pass. `tests/ttrpg-gm.test.cjs` now has 13, covering:
  - only GMs make the key, for exactly the GMs, one version at a time, with races refused;
  - sharing only versions the giver holds, never overwriting a copy someone already holds;
  - a new version due when a GM leaves;
  - GM-only documents refused unless sealed, and handouts refused if sealed;
  - the two counterfactuals.
- **Headless only, with real encryption on dev** (mal as GM at 1280×800, zoe at 390×844):
  - The first time mal opened the GM screen, it made the key and sealed the stat blocks and encounter that predated this version.
  - mal made zoe a GM. Her screen said she was waiting; his offered Share it. After he tapped it, she could read the stat blocks.
  - mal removed zoe as a GM. His device made version 2 and sealed everything again with it, and zoe now receives no GM documents.
  - A full encounter (initiative, turns, damage to Down) and a shared handout still work.

## [2.161.0] - 2026-11-25

Tabletop role-playing, phase 6 (ahead of 4 and 5): the rules reference. Web client only, no migration.

### Added
- **📖 Rules reference** in a table's ⋮ menu, for everyone at the table. It covers spells, monsters, equipment, magic items and conditions, from SRD 5.1 (the 2014 rules) and SRD 5.2 (the 2024 rules): 319 and 339 spells, 334 and 341 monsters, 237 and 182 pieces of equipment, 239 and 243 magic items. It opens at the table's edition and can switch to the other. Search by name (or by a class, for spells) and filter by spell level, CR, category or rarity.
- **Picking from it in a sheet:**
  - **Spells:** Spells → + From the SRD. A spell arrives with its level, concentration, ritual, dice, and attack or saving throw. The sheet shows "Hit +N" or "DC N DEX" from the character's own numbers. A cantrip's dice grow at levels 5, 11 and 17. **Details** shows the full text, which is read from the reference rather than stored in the sheet.
  - **Equipment and magic items:** Gear → + Equipment from the SRD, or + Magic item. A weapon also becomes an attack, with its damage, properties, range and mastery. Finesse weapons use the better of Strength and Dexterity; ranged weapons use Dexterity.
- **Picking from it on the GM screen:** Monsters → + From the SRD makes a copy in the GM's stat blocks, ready to edit and to add to encounters. Stat blocks now also show armour, resistances, immunities and XP.

### How the data is made
- **Sourced, not typed from memory:**
  - `tools/build-srd.mjs` converts [5e-bits/5e-database](https://github.com/5e-bits/5e-database) (MIT) at a pinned commit into `client/src/srd/`, and records the commit in `SOURCE.md`.
  - The rules text is Wizards of the Coast's SRD under CC-BY-4.0, credited on the About page and at the foot of the reference.
- **Downloads:** each set is its own file, loaded the first time it's opened, and kept out of the service worker's install download. Nobody downloads its 2 MB until they use it.

### Verified
- **Tests:** 860 pass. New: `tests/ttrpg-srd.test.cjs` (4).
  - It checks every set in both editions, and spot-checks numbers against the books: Fireball, the 2014 Goblin, the 2024 Longsword, the Dagger's thrown range.
  - It rolls all of the 1,000+ dice strings in the data through the server's roller. That caught two kinds of entry with a flat number instead of dice (Aid's healing, a blowgun's damage), which now stay text instead of becoming roll buttons that fail.
- **Headless only** (Chrome on dev, as zoe at 390×844 and mal at 1280×800):
  - searching both editions;
  - Fire Bolt into a sheet, with its details;
  - a Rapier into inventory and attacks (Hit +5, 1d8+3);
  - the 2024 Goblin Warrior into the GM's stat blocks;
  - the service worker no longer downloading any of it at install.

## [2.160.0] - 2026-11-25

Tabletop role-playing, phase 3: the GM's tools. Also the D&D 5e 2014 rules, and a starting layout for classic percentile super-hero games. Server and web client, no app build. Migrates (one new table, one new column).

### Added
- **The GM screen** (⚔ in a table's ⋮ menu). Players get **Encounter and handouts** instead.
- **Encounters and initiative.**
  - **Setting one up:** the GM adds characters from the table's sheets, monsters from their stat blocks (several at once, numbered, with average or rolled HP, and optionally hidden), and anything else (an ally, a lair action).
  - **Initiative:** **Roll for monsters** rolls theirs in secret. Each player taps **Roll initiative**, which rolls from their sheet into the wave. The GM's device fills in each character's first roll by its owner, ignoring re-rolls, and sorts the order.
  - **Turns:** the GM steps through turns and rounds, and back. A downed monster loses its turn; a downed character keeps theirs for death saves.
  - **Play-by-post:** the player whose turn it is can be told, with a notification and a push.
  - **What everyone sees, live:** the order, whose turn it is ("It's your turn" for that player), conditions, characters' HP from sheets they can see, and a monster as **Bloodied** or **Down**.
  - **What only the GMs see:** a monster's HP and AC. They can damage, heal, hide, reveal, move, remove and add conditions.
- **Monster stat blocks:** the GM's own, in the 2024 layout, with roll buttons for ability checks, attacks and damage. JSON import and export. There's no SRD monster list yet: it comes with the rules reference (phase 6).
- **GM notes and handouts.** Notes are for the GMs. **Share with the table** turns one into a handout everyone can read, and posts a line in the wave saying so; it can be made GM-only again.
- **The GM's own rolls** from the screen are hidden (dice shown, result for the GMs), secret, or public.
- **D&D 5e with the 2014 rules**, as asked for, from SRD 5.1. A table or a sheet can use either edition. On a 2014 sheet:
  - Paladins and Rangers get spell slots from level 2, and their levels round down when multiclassed.
  - Exhaustion has its six 2014 effects (speed halved at 2, none at 5) rather than −2 a level.
  - A long rest gives back half your Hit Dice, not all of them.
  - It says Race and Inspiration.
  - The SRD 5.1 credit is on the About page.
- **A starting layout for the any-system sheet:** classic percentile super-heroes (FASERIP). It has the seven abilities, Resources and Popularity, Health and Karma, a d100 button, and space for powers, talents and contacts. Their rules aren't openly licensed, so the sheet has no colour chart; the book stays at the table.

### Security and privacy
- **Who may read a GM document is decided by the server on every read** (`tableDocReadable`). The encounter's GM half, stat blocks and unshared notes are 404 to players, and their changes aren't announced to them. Only GMs can write any of them. Tested with a counterfactual: with the check stripped, a player reads the GM's note.
- **Encrypted waves:** GM documents are encrypted on the device under the wave's key, bound to the wave, their id and their kind, like sheets. The server refuses plain ones there.
- **A stated limit:** GM-only documents aren't sealed to the GMs' own keys, which the design had planned. A player who also ran the server could read them. Doing it properly needs a key handed to each GM and renewed when GMs change; it's noted in `docs/ttrpg/README.md` for later.
- **Initiative codes:** a roll can carry a short code saying what it was for (`enc:<encounter>:<combatant>`), never words. A hidden roll found by its code stays hidden.
- **Turn notifications:** only a GM can send one, and only to someone who can read the wave.

### Fixed
- A player opening the encounter screen lands on the encounter the GM touched last, not the oldest one still open. Found in testing, where the player rolled initiative into a stale encounter.

### Verified
- **Tests:** 856 pass. New:
  - `tests/ttrpg-gm.test.cjs` (10): GM-only writes; audiences by kind; players reading the encounter and nothing else; handouts; stale writes; ciphertext in an encrypted wave; roll codes and their filter; turn notifications; 2014 tables and sheets; the counterfactual.
  - Six more in `tests/ttrpg-rules.test.cjs`: turns and rounds, sorting and Bloodied, initiative only from the owner's first roll, average HP, 2014 slots, Exhaustion and rests, and the FASERIP layout.
- **Headless only** (Chrome on dev; mal as GM at 1280×800, zoe at 390×844):
  - a stat block and its roll;
  - an encounter with a character and two goblins;
  - zoe's initiative roll reaching mal's order;
  - the turn coming round to zoe, with her banner and notification;
  - a goblin damaged to Down, with its HP never in zoe's view;
  - a note shared as a handout;
  - a 2014 sheet, and the FASERIP layout rolling d100.
- Nothing has been tried on a real phone.

## [2.159.0] - 2026-11-25

Tabletop role-playing, phase 2: character sheets. Server and web client, no app build. Migrates (one new table). Needs **Tabletop games** on, and a table.

### Added
- **Character sheets.** 📜 Character sheets, in a table's ⋮ menu or the message box's ⋮ menu, opens a panel beside the wave, or the whole screen on a phone. Each player makes their own sheets (up to 10 at a table), as **D&D 5e (2024 rules)** or **any system**. The sheet's owner chooses whether everyone at the table sees it or only the GMs; its owner and the GMs can change it, so a GM can take damage off a player's HP.
- **The 5e sheet** works its numbers out from the scores and classes, by the 2024 rules and from the SRD 5.2 only:
  - **Always on top:** HP with Damage (temporary hit points go first), Heal and Temp; AC, initiative, speed, proficiency, passive Perception; advantage or disadvantage for the next d20; Heroic Inspiration; conditions; Exhaustion, which takes 2 off every d20 roll and 5 ft off speed per level.
  - **Every number is a roll button:** ability checks, saves, the 18 skills (proficiency, expertise, Jack of All Trades), initiative, attacks (to hit, damage, critical damage with the dice doubled), spell attacks and spell dice. The roll goes into the wave like any other, labelled with the character's name (`Vex: Stealth (advantage)`), and its result shows at the bottom of the sheet too.
  - **Spells:** save DC and attack from the class's ability; slots for full, half (2024 Paladins and Rangers from level 1) and pact casters, and for multiclassing, which a player can override; Cast uses the lowest slot left.
  - **Rests:** limited-use features that come back on a short or long rest; Hit Point Dice spent by rolling them (the HP is added); a long rest brings back all HP and Hit Point Dice and takes a level of Exhaustion off, as 2024 has it. At 0 HP, death saves are rolled and marked (a 1 counts twice; a 20 brings you back with 1 HP).
  - Inventory with weight against carrying capacity, coins, features, proficiencies and notes.
- **The any-system sheet:** fields, resources with a maximum, and roll buttons whose dice can use a field's number, `1d20+{Agility}`. Only whole numbers go into dice, never text from a field.
- **Import and export** as JSON (the sheet's ⋮ menu; Import on the list). D&D Beyond has no way to export to other apps, so there's no import from it.
- **SRD 5.2 credit** on the About page, which its licence (CC-BY-4.0) asks for.

### Security and privacy
- **In an encrypted wave a sheet is encrypted on the device**, under the wave's key and bound to that wave and that sheet, so the server can't read it (not even the character's name) or move it to another sheet. The server refuses a plain one there (`ENCRYPTION_REQUIRED`). Checked on dev: the stored row is ciphertext and the name appears nowhere in the database.
- **Who may read a sheet is decided by the server on every read** (`sheetReadable`): a GM-only sheet is 404 to other players and is never announced to them. Tested with a counterfactual: with the check stripped, another player reads it.
- **Two people changing a sheet at once don't overwrite each other.** Every write names the version it started from; a stale one is refused with the current sheet, and the device applies its changes again on top. Checked on dev with the GM and the player taking damage off the same character at the same moment: 10 − 4 − 3 = 3.
- Sheets are in the account data export; deleting the wave or the account deletes them. `docs/PRIVACY.md` says what the server keeps.

### Verified
- 841 tests pass. New: `tests/ttrpg-sheets.test.cjs` (10: the feature and table gates, who reads, owner and GM writes, stale writes, visibility by its owner only, refusals and the limit, ciphertext only in an encrypted wave, the export, federated waves, deleting, and the counterfactual) and `tests/ttrpg-rules.test.cjs` (5: modifiers, proficiency, saves and skills; spell slots for every caster type and multiclassing; rolls with Exhaustion and criticals; HP and rests; `{field}` dice).
- **Headless only** (Chrome at 390×844 and 1280×800 on dev, as zoe and mal): making a sheet, rolling Stealth with advantage from it (the card reached the GM with "GM and roller"), the GM opening and damaging it, simultaneous damage, every tab fitting a phone, an attack roll, and an encrypted wave's sheet. Not tried on a real phone.

## [2.158.0] - 2026-11-25

Tabletop role-playing, phase 1: tables and dice the server rolls. Server and web client, no app build. Migrates (three new tables, one new column). Off unless an admin turns on **Tabletop games**.

### Added
- **Tables.** A wave's owner or admins can make it a table (⋮ → Make this a table): the game (D&D 5e with the 2024 rules, or any system), its GMs (the owner by default, up to 10), and who sees a roll by default. The default is **GM and roller**, as asked; a table can make rolls public by default instead. Switching a table off keeps its rolls. Tables are for waves on one server for now: tables across servers are phase 4.
- **Dice the server rolls.** `/roll 1d20+5 Stealth` (or `/r`), `/gmroll`, `/publicroll` and, for GMs, `/secretroll`; or **🎲 Roll Dice** in the message box's ⋮ menu, a tray with d4 to d%, a modifier, advantage and disadvantage, a label and who sees it.
  - The server rolls with `crypto.randomInt` and keeps every roll. Nobody can edit or delete one, and a roll can go on one ping only: its roller's, in its own wave. So nobody can fake a roll or reuse a good one.
  - Notation (`server/lib/dice.js`): several groups and modifiers (`2d6+1d4+3`), `adv`/`dis`, keep or drop highest or lowest (`4d6kh3`), rerolls (`2d6ro2` for Great Weapon Fighting), `d%`. At most 100 dice, 1000 sides, 100 characters, 60 rolls a minute per person.
- **Roll cards.** Each die is shown, dropped dice struck through, rerolls marked, the total large, and a natural 20 or 1 marked CRITICAL or FUMBLE.
- **Who sees a roll, decided by the server on every read.** Everyone (public); the GM and the roller (to the GM); or the GMs only (GM secret, which only a GM can roll). Anyone else gets that a roll was made, with its dice for a roll to the GM and nothing for a secret one, and never the result. Hiding it on the device was not an option: what's hidden is never sent.
- **The roll log** (⋮ → Roll log): every roll at the table, newest first, filterable by person, with the same rule. A roll made but never posted shows there too, so rolling until a good number comes up can be spotted.
- **Encrypted waves.** A roll's label is the ping's text, sealed like any ping. The server learns "1d20+4 = 13", never "Persuade the duke". `docs/PRIVACY.md` says so.
- The design: `docs/ttrpg/README.md`, with the decisions of 2026-11-25 (2024 rules, the group uses D&D Beyond now, roll visibility a table setting, fog of war drawn on screen when maps come).

### Verified
- `tests/ttrpg-dice.test.cjs` (11): the notation, refusals and limits, and the spread of real rolls; against a disposable server: off by default, who may set up a table and who may be GM, refusals (bad dice, not a table, outsiders, secret rolls by players, waves across servers), who sees what by id and in the log, a roll on one ping only (another person's, another wave's or an already posted roll is refused and leaves no ping), and switching off. **Counterfactual:** with `rollView` removed, another player sees a roll made to the GM.
- Headless Chrome on dev, a GM at 1280×800 and a player at 390×844: make a table; `/roll`, `/gmroll`, `/secretroll` and `/publicroll` show each person what they should; a bad roll explains itself; the dice tray rolls `adv+3` with a label; the roll log shows all nine rolls. In an encrypted wave the card shows the decrypted label while the stored ping is ciphertext, and the roll record holds only the dice. Not tried on a real phone.
- `/roll` in the thread panel and focus view is sent as text for now.

## [2.157.1] - 2026-11-25

Popping a watch party out to the system's picture-in-picture window now frees the screen. Web client only, no app build, no migration.

### Fixed
- **POP OUT left the player in Cortex.** The video went to the system window, but the player stayed behind as a black box over the app (full screen, or the small window), so the screen was still taken.
  - Now, while the video is popped out, the player in Cortex shrinks to a bar in its corner: the title, BRING BACK and close. The rest of the screen is free.
  - When the pop-out closes, or its own back-to-tab button is used, the video returns as the small window.
  - The video element stays in the page, unseen, because the pop-out plays from it.
- **The host's play and pause in the pop-out window weren't sent to everyone straight away.** The pop-out has its own play and pause (and skip on some systems), which reached viewers only at the next five-second sync. For the host they are now sent as they happen.

### Verified
- Headless Chrome, host and viewer: popping out leaves a 440×46 bar and the message box reachable; pausing and playing the popped-out video pauses and plays the viewer within 1.5 s; BRING BACK returns it to the small window. Not tried on a real device; the earlier 2.157.0 picture in picture was confirmed on two real phones.

## [2.157.0] - 2026-11-25

Talk while you watch: a watch party can shrink to a small window in a corner. Web client only, no app build, no migration.

### Added
- **Picture in picture for watch parties.** The player used to cover the whole app, so nobody could talk in the wave during a party.
  - CHAT shrinks it to a small window over the app (top right by default, clear of the header). Tap it, or ⤢, to fill the screen again; back does the reverse. Drag it to any corner, and it settles there.
  - The small window keeps play and pause for the host, close, and a thin progress line.
  - The same video element serves both sizes, so changing size never restarts or re-syncs playback.
  - The size and corner are remembered on this device (`cortex-watch-party-view`).
  - Where the browser offers it, POP OUT (⧉) hands the video to the system's own picture-in-picture window, which keeps playing outside the app.
  - The WATCH PARTY banner is hidden in the wave while you're watching that party; it comes back when you close the player.

### Fixed
- **The player's controls never faded on a phone.** They faded only after a touch or mouse movement had started the timer, so a viewer who never touched the screen kept the title, buttons and progress bar over the film for good. They now fade three seconds after playback starts, and lie over the picture instead of taking space under it.
- **A toast could stay on screen indefinitely.** Its timer restarted whenever the app re-rendered, because the close callback was a new function each time. During a watch party that's every few seconds, so "… started a watch party" sat over the message box. The timer now runs from when the message appears.

### Verified
- Headless Chrome, a 1280×800 host and a 390×844 phone viewer with a simulated Jellyfin server: controls fade untouched on both; CHAT shrinks the player without restarting it; both people post from the wave while the video plays and see each other's pings; dragging moves the window to the bottom-left and remembers it; a tap fills the screen again; the host pauses from the small window and the viewer pauses. Since confirmed on two real phones, with a Plex watch party.

## [2.156.3] - 2026-11-25

Two people can now play the same Plex video at once. Server only, no app build, no migration.

### Fixed
- **A second person playing a Plex video stopped it for the first,** in a watch party or not. Found testing a watch party between two phones: when the second person joined, the host's video died; when the host started again, the other's failed.
  - Cortex introduced itself to Plex with one client identifier (`cortex-media-server`) for every playback. Plex keeps one transcode per client, so each new stream ended the one before.
  - Each transcoded (HLS) playback is now its own Plex client: the decision, the playlist and every proxied segment carry that playback's identifier. Direct play carries one per person, stable across seeks.
  - Jellyfin was not affected: every stream already has its own `PlaySessionId`.
- `media-security.test.cjs`: two people and one person twice each get their own Plex client for transcoded play, every request in one playback carries the same one, and direct play differs per person. With the shared identifier put back, the test fails.

## [2.156.2] - 2026-11-25

Connecting Plex by signing in now picks an address Cortex can reach. Server and web client only, no app build, no migration.

### Fixed
- **Signing in to Plex offered the home-network address of the Plex server.** plex.tv lists every address a server has: LAN, public and relay. Cortex took the LAN one first. That was the right choice when the browser talked to Plex. Now every request goes through Cortex, and a hosted Cortex (farhold, at Bluehost) can't reach a 192.168.x.x address. The connection test timed out, and the only way round was to paste a token by hand with the public address.
  - Now each address is tried from the Cortex server (`/identity`, 5 s, all at once). The first that answers wins, in the order public, relay, LAN (`lib/plex-connection-pick.js`). A Cortex on the same LAN as its Plex, with no remote access set up, still gets the LAN address.
  - If nothing answers, the public address is offered, and the picker marks it "Cortex can't reach it".
  - Adding a connection that times out or can't be reached now says so (502, "use an address reachable from the internet"), instead of a bare "Failed to connect" and a stack trace in the error log.
- `tests/plex-connection-pick.test.cjs` (5): public over LAN, LAN when only it answers, relay, nothing answering and non-http addresses ignored, and the old preference picking the unreachable address.
- Not tried against a real plex.tv sign-in: that needs a Plex account. The picker is tested with simulated answers.

## [2.156.1] - 2026-11-25

Jellyfin and Plex access tokens are now encrypted at rest. Server only, no app build. Stored tokens are converted at boot; the schema is unchanged.

### Security
- **[SECURITY] Jellyfin and Plex access tokens were XOR'd with the first 32 characters of `JWT_SECRET`, not encrypted.** Found while testing watch parties (v2.155.3).
  - Anyone holding the database and one token they know (their own, from their own media server) recovers the key from the two. That gives them every other person's token, and the first 32 characters of `JWT_SECRET`.
  - They're now AES-256-GCM (`lib/media-token-crypto.js`), with a random IV each time and a key derived from `JWT_SECRET` by HKDF for this purpose only. The database alone reveals nothing, and the key reveals nothing about `JWT_SECRET`.
  - There's no new environment variable. The tokens were already tied to `JWT_SECRET`, and a newly required key would stop a server starting until someone added it.
- **Converted at boot.** Every token still in the old form is re-encrypted, in one transaction per table. A failure changes nothing and says so in the log.
- **Fails closed.** At runtime, a token in the old form, damaged, or written under another `JWT_SECRET` is refused, never sent upstream. Playback answers `409 MEDIA_RECONNECT` ("this media server needs to be connected again"), and the boot log counts any such tokens.

### Verified
- `tests/media-token-crypto.test.cjs`:
  - tokens round-trip, and each encryption differs;
  - a wrong secret, a flipped bit or an old-form token is refused;
  - conversion rewrites only old-form tokens, and counts but never rewrites an unreadable one;
  - **counterfactual:** the attack above recovers another person's token from the old form, and nothing from the new.
- `tests/media-security.test.cjs` seeds old-form tokens. After boot both tables hold only `v2:` values, and the log reports the conversion. The fake upstream rejects any request without the exact token, so every playback test there also shows the converted tokens are right.
- Full suite: 809 tests pass.
- **On dev:** the boot log reported one Jellyfin and one Plex token re-encrypted, both tables then held only `v2:` values, and both connections still streamed. The fake servers there don't check tokens; the media-security test is what checks they come out exact.

## [2.156.0] - 2026-11-25

Watch parties for Plex. Until now only Jellyfin could host one. Server and web, no app build. **Migrates** (rebuilds `watch_parties`).

### Added
- **Plex watch parties.** A Plex card in a ping now has START WATCH PARTY for whoever owns that Plex connection, as Jellyfin cards have had since v2.155.3. The button is one component for both (`StartWatchPartyButton.jsx`).
- **The player asks the provider's stream route for the item,** as the cards do: `/api/jellyfin/stream` or `/api/plex/stream`, with the party. A Plex item the browser can play (MP4 or MOV with H.264) streams directly; anything else, Plex transcodes to HLS. The player plays that natively where the browser can and with hls.js elsewhere, loading hls.js only then.
  - Each viewer gets their own Plex transcode, as when they play a shared Plex card.

### Changed
- **`watch_parties` holds a provider, a connection and an item** (`provider`, `connection_id`, `item_id`), not a Jellyfin connection.
  - The old table required a Jellyfin connection (`NOT NULL`, with a foreign key to `jellyfin_connections`). An older database's table is renamed aside, rebuilt from the same SQL a fresh install uses, and its parties copied over as Jellyfin parties.
  - The API's party objects carry `provider`, `connectionId` and `itemId`. A page still running the v2.155.3 client reads `connectionId` too.
- **`POST /api/watch-parties` takes `provider`** (`jellyfin`, the default, or `plex`). It refuses an identifier that isn't a valid media target (400) and a connection the person doesn't own (404).

### Security
- **[SECURITY] A party grants its item from its own provider only.** The rule that lets a wave's readers stream the host's item now also requires the party's provider to match the item's. A Plex party's id opens nothing on Jellyfin, nor the reverse, even when connection and item ids coincide. Transcoded HLS re-checks the party on every playlist and segment request, so ending a party stops that playback too.

### Verified
- `tests/media-security.test.cjs`:
  - **The access rule:** a Plex party grants its item and nothing else (another item, connection, owner, outsider, or an ended party). Counterfactual: a copy of `media-access.js` without the provider match lets a Jellyfin party open the Plex item.
  - **On a real server against a simulated Plex:** a member streams a Plex party's item, an outsider and another item get 403, and the party's id gets 403 on Jellyfin. A Plex party on a Jellyfin connection is 404, an unknown provider 400, and ending the party revokes playback.
  - The Jellyfin tests now read the new field names.
- `tests/watch-party-migration.test.cjs`: an older database's party comes through the rebuild as a Jellyfin party (position, state, title kept), and the table and its indexes match a fresh install's exactly.
- **In headless Chrome on dev** (`https://dev.farhold.com`, mal hosting and zoe watching, both at phone size), against a simulated Plex:
  - **a direct-play MP4,** and **an MKV that Plex "transcodes" to HLS.** That one ran twice: once with Chrome's own HLS, once with the viewer's HLS support hidden so hls.js played it, from a `blob:` source;
  - in each, only mal saw START WATCH PARTY;
  - play put both at 3.9 s; a seek put both within 0.1 s of 62.7 s; pause stopped both within 0.1 s;
  - a closed and reopened viewer came back at the host's position, and END closed everything;
  - Jellyfin ran again unchanged;
  - no console errors.
- **Found and fixed before commit:** taking the party code out of the Jellyfin card also deleted the card's own state, which crashed any wave showing a Jellyfin card. The build didn't catch it; the browser run did.
- **Not tried:** a real Plex server, a phone.
- Full suite: 804 tests pass.

## [2.155.3] - 2026-11-25

Watch parties work. The server side was protected and tested in v2.86.0, but the UI could not have been used: nothing showed a way to start one, the player always drew nothing, and joining called routes that don't exist. Server and web, no app build, no migration.

### Fixed
- **Starting a party.** The only button was in the Jellyfin card, and the card was always told not to show it. It now shows START WATCH PARTY to the owner of the Jellyfin connection, the only person the server lets host. A party starts in the wave the ping is in, and the player opens.
- **The player.** MainApp gave it a party id; it expected the party. Now it gets the party in one shape, made from the server's fields (`utils/watchParty.js`), used for the REST answers and every WebSocket message.
  - The host plays, pauses and seeks for everyone, and reports its position every 5 seconds.
  - Viewers follow the host's play state, and are moved when more than 2 seconds out, counting the time since the host last reported.
  - If a browser blocks a viewer's autoplay, it asks for a tap.
  - Everyone can mute and go full screen.
  - The phone's back closes the player.
  - It sits above the seasonal effects, which fell across the video.
- **Joining.** It called `/jellyfin/watch-parties/:id/join` and `/leave`, which never existed. Joining now opens the player and asks for the party's state over the WebSocket, so a late viewer starts where the host is. CLOSE closes the player; the party goes on.
- **The banner** read fields the server never sends (state, participants, host id), so it showed blanks.
  - It shows the title, who's hosting and whether it's playing, with WATCH for everyone and END for the host.
  - The viewer count is gone; nothing counts viewers.
  - It's above the messages: inside them it scrolled out of sight in any long wave.
- **Who hears about a party.** The list of active parties and the started and ended notices went by participant rows. Public and channel waves have none, so their readers never saw a party. They now use the same reach and read check as the wave's pings. The list and the join answer now include the Jellyfin connection the player streams from; never its server address.
- **One party per wave.** Starting one silently ended whatever was running, someone else's included, and nobody was told. Another member now gets `409 WATCH_PARTY_RUNNING`. A host starting again replaces their own, and its viewers are told it ended.
- **Playback values from the host are checked.** A position must be a finite number of seconds, and a command must be play, pause or seek. A position of 0 is no longer read as "no position".

### Verified
- **In headless Chrome on dev** (`https://dev.farhold.com`, so the page and API share an origin as in production), against a simulated Jellyfin serving a 90-second clip:
  - mal (host, at phone size and again at 1280×800) and zoe (viewer, phone);
  - only mal saw START WATCH PARTY, and starting opened his player;
  - zoe got the banner and a notice, and WATCH opened hers;
  - mal pressed play: both at 4 s, playing. He seeked: both at 62.9 s. He paused: both paused at 63.8 s;
  - zoe closed and reopened, and came back at the host's position;
  - mal pressed END: zoe's player closed and both banners went;
  - no errors in either console.
- `tests/media-security.test.cjs`:
  - the join answer and the active list carry the connection and never the server address;
  - an outsider's list is empty;
  - a second member is refused with 409;
  - a host's restart replaces their party and ends the first party's playback.
- **Not tried:**
  - a real Jellyfin server, or a phone;
  - the tap-to-start overlay, since every viewer in the test opened the player with a tap, which lets it play.
- Full suite: 802 tests pass. Three stubbed route tests in `review.test.cjs` now expect the wave-wide notice and the 409.

### Not changed
- **[SECURITY] Jellyfin and Plex access tokens are stored XOR'd with the first 32 characters of `JWT_SECRET`, not encrypted.** Found while setting up the test. A follow-up: they should use AES-GCM like the other field-level keys.

## [2.155.2] - 2026-11-25

Older copies of waves get the history they missed. Server only, no app build. **Migrates** (one table).

### Fixed
- **Copies made before v2.155.0 now get the earlier pings of people on other servers.** v2.155.0 made a server joining a wave late pull those pings too, but only from then on. A copy made earlier still lacked any pings posted, before it joined, by the wave's people on other servers.
  - Shortly after start, each copy not yet pulled in full is pulled once more from its wave's server. Copies are done one at a time.
  - Only pings the copy lacks are added. Pings it holds are left as they are, a deleted one stays deleted, and one claiming an author on this server is dropped, as in v2.155.0.
  - A copy is recorded once its history has come down whole (`federated_history_pulls`), at acceptance or by this pull, and isn't pulled again.
  - A copy whose wave's server is unreachable or older than protocol 4 waits. Older servers don't send other servers' pings. The pull runs again every 6 hours.
  - The wave's server's protocol is asked fresh before a copy is skipped. What a server last heard can be from before its ally upgraded: dev still had QA at protocol 3 and port1 at 2, both on 2.155.1.

### Verified
- `tests/federated-history-repull.test.cjs`, one real server and fake allies:
  - an older copy is pulled once, asking for other servers' pings;
  - its missing ping is added; held, deleted and forged ones are left out;
  - the copy is then recorded;
  - a copy whose server speaks protocol 3 isn't asked and stays unrecorded;
  - one already recorded isn't asked;
  - a server recorded at protocol 3 whose identity page now says 4 is updated, and its copy is pulled.
- **Counterfactual:** without the only-missing check, a held ping is overwritten by the origin's copy.
- `tests/federated-backfill-travellers.test.cjs`: a copy pulled at acceptance is recorded.
- Full suite: 801 tests pass.

### Documentation
- The roadmap no longer lists encryption across servers as outstanding. All four phases are built, and they're in the completed table.

## [2.155.1] - 2026-11-25

Opening the app after an hour or more away asked for the password again, although the key was remembered. Reported on farhold. Web only (the apps load it from the server), no migration.

### Fixed
- **The remembered key is no longer missed while it is being restored.** At start-up the app restores the remembered key and, since v2.150.1, asks the server whether it is still current. When the access token had expired (after an hour away), the start-up refresh finished while that request was in flight. The new token started a second check, which didn't know a restore was under way, found nothing unlocked and showed the password prompt. On a fast connection the restore finished a moment later and the prompt went away; on a phone it stayed long enough to be typed into, so it seemed to ask every time. Now every check waits for the one restore. A key already in memory is never replaced by the restored one, and a restore that finishes after signing out is dropped.

### Verified
- **In headless Chrome on dev, at phone size:** unlocked, then reopened five times with an expired access token and the key check slowed to 2 s, as on a phone.
  - The screen was sampled every half second through each open.
  - Before the fix, the password prompt was on screen for the first 4 s of every reopen.
  - After it, the prompt never appeared.
- Not tried on a real phone.
- Full suite: 796 tests pass.

## [2.155.0] - 2026-11-24

Encryption across servers: the last two gaps. A wave that already has people on other servers can now be encrypted, and a server joining a wave late gets its whole history. Server and web only, no app build, no migration. Federation **protocol 4**: encrypting such a wave needs every server in it on 2.155.0.

### Added
- **Encrypting a wave with people on other servers.** Until now Wave Settings refused it, because their servers hold the wave's earlier pings in plain text. Decided 2026-11-24: those copies are replaced.
  - Only the wave's own server can encrypt it, and only once every server in it speaks protocol 4. Servers only invited so far need protocol 3, as for any encrypted wave. A copy says whose wave it is; a broadcast to allied servers can't be encrypted.
  - The other servers are told (`wave_encrypted`), make their copies encrypted, and their people ask for the key. Members' devices answer, through the wave's server as for any newcomer.
  - The earlier pings are re-encrypted on the creator's device as before, now including the pings of people on other servers held on the wave's server. Each batch goes to the other servers (`pings_reencrypted`), which replace their plain copies, including their own people's. They take it only from the wave's server, only once their copy is encrypted, only ciphertext and only over a plain ping of that copy.
  - A ping re-encrypted by someone other than its author is format 1 (unsigned), as on one server: the creator can't sign as anyone else.
  - The confirmation says that a server could keep a copy it made before.
- **Protocol 4** (`FEDERATION_PROTOCOL_VERSION`): a server that understands `wave_encrypted` and `pings_reencrypted`. Older servers would ignore them and keep a plain copy, so they're refused by name.

### Fixed
- **A server joining late missed the pings of people on other servers.** The history a server pulls when one of its people accepts (`/api/federation/wave-backfill`) held only pings posted on the wave's server. Found in the third-server test: carol, joining from C, saw alice's earlier ping and not bob's from B. The wave's server now also serves the pings of the wave's people elsewhere, labelled with their server, never the asker's own people's, to a server that asks (`travellers: true`). An older server doesn't ask, since it would file them as the wave server's.
- **[SECURITY] A copy drops a ping in the history that claims an author on itself.** Our own people's pings are ours; the wave's server has no business handing one back.
- **[SECURITY] Keys stored at `/encrypt` only for the wave's people**, as at creation since v2.153.1.

### Verified
- `tests/federated-backfill-travellers.test.cjs`: asked without `travellers`, only the wave server's own pings; with it, a traveller's too, labelled, never the asker's own people's, nor deleted or expired ones; a server not in the wave refused; a copy asks for them and files each under its author's server. Counterfactual: without the own-server check, a ping "by" someone here is filed.
- `tests/e2ee-encrypt-with-travellers.test.cjs`: refused while a server speaks protocol 3; the other server told with the wave's servers; the earlier pings to re-encrypt include a traveller's; the re-encrypted ones sent, plain text in a batch neither stored nor sent. On a copy, only the wave server's word encrypts it, then its person asks for the key; only the wave server's batch, only after, replaces the plain copies (a traveller's and its own person's), not plain text, not a ping of another wave. Counterfactual: finding the copy by wave id alone, another server rewrites a ping here.
- `tests/federation-consent.test.cjs`: `/encrypt` with an invitation open to a server below protocol 3 is now `ENCRYPTED_SERVER_NOT_READY`.
- **In a browser** (headless Chrome, three local servers; B and C allied):
  - alice on A and bob on B posted plain pings in a wave; alice turned encryption on from Wave Settings, and the confirmation named the other servers;
  - A's and B's copies of both pings became ciphertext, with no plain text left on B, and bob's device got the key, format 2, wrapped by alice;
  - bob read the earlier pings and alice read his new one, with no ⚠;
  - carol, joining from C afterwards, got all four pings, bob's labelled as B's, and the key from bob through A, and read them all.
- Full suite: 796 tests pass.

### Documentation
- **Brought current to v2.154.0.** README (version, fingerprints, signed pings, encryption across servers, direct calls, federation key handshake), the roadmap (completed features to v2.154.0; what is left of encryption across servers), the design doc's status line, and CLAUDE.md's references.

## [2.154.0] - 2026-11-24

Encryption across servers: key requests relayed. Since v2.153.0 a newcomer on another server got the key only from a member's device on the wave's own server, so with all of them offline the newcomer waited, even with members online elsewhere. Server and web only, no app build. **Migrates** (one column, one table).

### Added
- **Key requests go to every server in the wave.** The wave's server passes each request, whether from its own people or another server's, to the wave's other servers (`wave_key_request_relay`). A server offers it to its members only if it is allied with the asker's server. Its devices look the asker up there, and the asker's device looks up whoever wrapped the key. A member's grant goes back through the wave's server (`wave_key_grant_relay`), which checks the request and passes the keys on, or stores them for its own person. Once it's settled, the other servers stop offering it.
  - Keys still travel only through the wave's own server, and no server passes on another server's people's public keys.
- **Every server in an encrypted wave is told which servers are in it** (`wave_servers`, and in the answer to an invitation). So allied servers in the same wave now answer each other's key lookups for people in it. Before, a copy knew only the wave's server: devices couldn't check the signatures of people on a third server even when allied with it, and pings from them showed without a mark.

### Security
- **[SECURITY] A relayed grant is accepted only from a server in the wave, and a relayed request only from the wave's own server.** A relayed request is offered only for someone on an allied server. A grant still settles nothing beyond the versions asked, never replaces a key someone holds, and names who wrapped it, with the server it came from.

### Verified
- **Tests:** `tests/e2ee-key-relay.test.cjs`, one real server and three fake allies.
  - **As the wave's server:**
    - the servers are sent at acceptance and announced;
    - a request is relayed to the other server only;
    - a grant from a server not in the wave goes nowhere;
    - a grant from a server in the wave reaches the asker's server, named by its own server, and settles everywhere;
    - a newcomer here is relayed and stored with who wrapped it, never overwritten.
  - **As a copy's server:**
    - the wave's servers are stored, and a server in the wave may look up people here while one not in it may not;
    - only the wave's server's relays, for allied servers, are offered;
    - a member's grant goes back with only the versions held;
    - a settle notice stops the offer.
- **Counterfactuals:**
  - without the in-the-wave check, a grant from a server not in the wave is passed on;
  - finding the copy by wave id alone, a relayed request from another server is offered.
- **In browsers** (headless Chrome, three local servers, B and C allied):
  - with the owner on A offline, C's newcomer got the key from B's member, through A, format 2;
  - the newcomer read the owner's earlier ping, and B's member read the newcomer's, with no ⚠;
  - each server now holds the other's person's keys.
- Full suite: 790 tests pass.
- **Found, not fixed here:** a server joining a wave late gets its history only from pings posted on the wave's own server. Those posted by people on other servers aren't served by the history route, encrypted or not.

- **Encrypted waves with a third server** (the test `docs/federated-e2ee/01-design.md` asked for in phase 3), on three real servers and browsers on one machine. The wave was on A, which was allied with B and C; B and C were not allied with each other.
  - **Keys:** the wave was made in the app, and B's and C's keys were format 2, wrapped by the owner on A.
  - **Reading:** everyone read every ping, and none was flagged ⚠.
  - **Separation:** B and C learnt nothing about each other's people. Neither listed the other as an ally, neither cached the other's keys, a lookup across answered `NO_KEYS`, and neither server's log mentions the other.
  - **Removal:** removing B's person renewed the key once. A and C got version 2, B's copy was dropped with its keys, and C's person read what was sent afterwards.
  - Not tried between the real servers: dev, QA and port1 are all paired with each other, and testing there would mean unpairing two of them.

## [2.153.1] - 2026-11-24

Encryption across servers: the last unbound wave keys. Since v2.153.0 every wave key a device hands over is bound to its wave, version and holder (format 2), except the first version: at creation the wave's id didn't exist yet, so those keys stayed format 1, and so did the keys made when encryption is turned on for an existing wave. Server and web only, no app build, no migration.

### Changed
- **A new encrypted wave's keys are bound from the start.** The device first asks for the wave's id (`POST /api/waves/reserve-id`), then creates the wave under it with every key wrapped format 2 for its holder. The reservation is signed by the server for the person who asked and lasts 10 minutes; nothing is stored, and an id can be used once. An app talking to an older server, which can't reserve, makes format-1 keys as before.
- **Turning encryption on for an existing wave binds its keys too.** The wave's id already exists there; it was simply never used. Keys go only to people whose keys are signed by their fingerprint, as with every other key handed over since v2.150.0; anyone left out asks, as a newcomer does.

### Fixed
- **[SECURITY] A wave's keys are stored only for its people.** Keys sent when a wave is created were stored for whoever the creator listed, including someone refused (for example, someone who had blocked the creator) and people outside a crew wave's crew. A key without access to the wave reads nothing, but it would have if they were later let in some other way. Now only the wave's people (a crew wave's whole crew) and those invited get one.

### Verified
- **Tests:** `tests/e2ee-format2-at-creation.test.cjs` covers:
  - the reservation: signed, for one person and one id, expiring (unit-tested);
  - a wave created under its reserved id, with format-2 keys;
  - a reservation refused a second time, for someone else and for another id, and an id named without one;
  - an older app's creation still working;
  - a crew wave keying its whole crew and nobody else;
  - `/encrypt` storing format 2.
- **Counterfactuals:** without the reservation check, anyone can name a wave's id; without the holder check, someone who blocked the creator, and someone outside the crew, are stored a key.
- **In a browser** (headless Chrome, two local servers):
  - a wave made through the New wave dialog, on a server that forces encryption, stored format-2 keys for both people, wrapped by the creator, and each read the other's pings;
  - turning encryption on for an existing wave from Wave Settings stored format-2 keys and encrypted the earlier ping, and the other person read both.
- Full suite: 787 tests pass.

## [2.153.0] - 2026-11-24

Encryption across servers, phase 3 (`docs/federated-e2ee/01-design.md`): an end-to-end encrypted wave can now include people on other Cortex servers. Until now encrypted waves and other servers were refused together (v2.142.0). Server and web only, no app build. **Migrates** (two columns, one table).

### Added
- **Encrypted waves with people elsewhere.** Starting an encrypted wave with `@handle@server`, or inviting someone elsewhere into one, works when their server runs v2.153.0 or later (protocol 3). An older server is still refused, by name (`ENCRYPTED_SERVER_NOT_READY`). Before deciding, this server re-reads the other server's identity page, so one upgraded since pairing isn't refused for being out of date here. Turning encryption on for a wave that already has people elsewhere is still refused: their servers' copies hold its plain history.
- **Their server makes an encrypted copy** at the wave's current key version, and asks the wave's server for the key as soon as the invitation is accepted, so it's there before the first ping.
- **Keys go through the wave's own server**, allied with every server in the wave:
  - the newcomer's server sends `wave_key_request`, naming only the wave and the person;
  - a member's device there looks up the newcomer's keys through its own server, checks they're signed by the newcomer's fingerprint, and wraps the key for them;
  - the wave's server passes it on as `wave_key_grant`.
  - Each server stores wrapped keys only for its own people. A grant is accepted only from the wave's own server, only for someone in that server's copy, and never over a key someone already has.
- **Renewing the key reaches everyone.** When someone elsewhere leaves or is removed, the wave is marked as needing a new key. The owner's device wraps the new one for everyone here and everyone elsewhere whose signed keys it can find, and each server is sent its own people's keys and the new version (`wave_key_rotated`). Anyone left out asks for it.
- **Every wave key a device hands over is now bound** to the wave's id on its own server, its version and its recipient (format 2). The key also records who wrapped it, and the device opening it checks that the wrapper's key is one their fingerprint signed (the fingerprint on record, if there is one). Keys made when a wave is created or first encrypted stay format 1.

### Fixed
- **A ping from another server now appears in an open wave straight away**, in every federated wave. It arrived under `ping` rather than `data`, so the app never reloaded for one.
- **Pings from someone who has left can still be checked.** Their server stops answering for them once they share no encrypted wave, so this server keeps their keys, and a device may look up anyone whose pings are in a wave it can read. When nothing at all is known of an author's keys, their ping is shown without a mark, as an unsigned one is, rather than as a forgery.
- **One departure means one renewal.** A device renewing a key because one was pending sends `ifNeeded`, and the server skips it if another device or page already made it. A departure reported twice (removed here, then reported by their server) is marked once.

### Verified
- **Tests:** `tests/e2ee-across-servers.test.cjs`, with a real server and a fake ally, from both sides. It covers:
  - the refusal of servers that aren't ready;
  - an encrypted answer and copy, and the request at acceptance;
  - requests kept only for the wave's people;
  - grants with their wrapper, stored on the copy's server only from the wave's server, only for people in the copy, never over a key someone has;
  - renewals sending each server its own people's keys;
  - a stale version refused, a renewal skipped when none is needed;
  - a departure marked once, and keys still found for someone who left.
  - Counterfactuals: finding the copy by wave id alone, a server that isn't the wave's hands out keys; without the membership check, a request for someone not in the wave is kept.
  - `federation-consent.test.cjs` now expects older servers to be refused as not ready.
- **Two real servers on one machine, paired, with real browsers** (a.test with alice, b.test with bob; each app behind a small stand-in for nginx):
  - both set up encryption and got fingerprints;
  - alice's encrypted wave with bob was created;
  - bob's copy was encrypted, and his key arrived from alice's device before the first ping;
  - each read the other's signed pings, live;
  - a renewal reached bob's server and he read the new ping and the old ones;
  - removing bob dropped his copy and renewed the key once, without him.
- **Between the real dev and QA servers** (2026-11-24, a throwaway account `e2eetest` on QA, mal on dev):
  - QA reported protocol 3; dev's encrypted wave with the QA account was created;
  - QA's copy was encrypted, and its key came from mal's device on dev (bound, format 2, wrapper recorded);
  - each read the other's pings;
  - a renewal reached QA, which read the new ping and the old;
  - removing the QA account renewed dev's key once (2 → 3), and QA dropped its copy; mal still read the QA account's old ping.
  - Not tried on a phone.

## [2.152.0] - 2026-11-24

Encryption across servers, phase 2 (`docs/federated-e2ee/01-design.md`): the plumbing between servers. Encrypted waves and people on other servers are **still refused together**; this is what phase 3 builds on, so nothing changes for anyone yet. Server only, no app build. **Migrates** (four columns on `remote_pings`, one new table).

### Added
- **Protocol 3.** A server that can take part in encrypted waves says so: `/api/federation/identity` returns `protocolVersion: 3`, the capability `e2ee`, and `sealNodeName`, the name its people's addresses use in signed pings (pinned since v2.151.0, so it can differ from its federation name). Every signed envelope carries the version, and the receiver keeps what its ally last said, so an upgrade after pairing is noticed.
- **Looking up keys on another server**, `POST /api/federation/e2ee-keys` (signed): a person's encryption key, identity key and every key statement, by their id on their own server.
  - **[SECURITY] Answered only for people who share an encrypted wave with the asking server,** or are being invited into one from it. Anyone else is left out without saying whether they exist, so no server can use it as a directory of everyone's keys.
  - **Cached for a day** (`remote_user_keys`). A device asks through its own server (`GET /api/e2ee/keys/remote?node=&userId=`), and only about a server it shares an encrypted conversation with.
  - **A key change is pushed:** when someone sets up, replaces or resets their keys (or an admin resets them), their server sends `e2ee_key_changed` to every ally sharing an encrypted wave with them, which forgets its copy and tells the people in those waves.
- **Encryption fields travel with pings.** New pings, edits and history (backfill) carry `encrypted`, `nonce`, `keyVersion` and `format`. The receiving server stores them with the copy (`remote_pings`) and gives them to devices.
- **Plain text from another server into an encrypted wave is dropped**, and logged, for new pings, edits and history alike: the same rule a local ping has had since v2.143.0.

### Verified
- **Tests:** `tests/e2ee-federation-plumbing.test.cjs`, with a real server and a fake ally. It covers:
  - protocol 3 and the seal name;
  - an ally's envelope updating what it speaks;
  - the key lookup answering the ally that shares a wave, and nothing to one that doesn't;
  - ciphertext from the ally stored with its fields, and its plain text (new ping or edit) dropped;
  - an encrypted ping going out with its fields;
  - backfill serving them;
  - a device's lookup cached, then asked again after the ally's change push;
  - a key change here announced to the ally.
- **Counterfactuals:**
  - without the sharing check, a paired server that shares nothing reads everyone's keys;
  - without the refusal, plain text from another server is stored in an encrypted wave.
- Not tried between two real servers: nothing can use it until phase 3 lifts the refusal.

## [2.151.0] - 2026-11-24

Signed pings, phase 1c (`docs/federated-e2ee/02-identity-keys.md`). In an encrypted wave, every ping is sealed with the wave's shared key, so any member could post one in someone else's name and nobody could tell. Now each ping is signed by its author, and a ✓ beside their name says it was signed by the fingerprint you verified. Server and web only, no app build. **Migrates** (one small table).

### Added
- **Pings are signed.** In an encrypted wave a device with a fingerprint signs each ping and edit with its signing key, inside the encryption (format 2). A device without one yet sends format 1, as before. Messages already sent stay as they are; they can't be signed after the fact.
- **The mark beside the author:**
  - **✓** the ping is signed by the fingerprint you verified for them;
  - **⚠ Not shown: its signature doesn't check** — someone sealed it in their name (only a member holding the wave key can), so the text is held back;
  - **⚠ Not shown: a copy of an earlier ping** — the same signed ping (each carries a message id) served again as another;
  - **⚠ Signed under a different fingerprint** from the one you verified;
  - nothing for people you haven't verified, and for format-1 pings, so a mark on every ping doesn't teach people to ignore it.

### Changed
- **The server name in signed pings is fixed by the first one.** A signed ping names its author as `<user id>@<server name>`, so a rename (or a first name given when federation is turned on) would make every one already sent unreadable. The server now keeps the name from the first signed ping and tells devices that one (`/api/e2ee/status`), and says so at boot if it has since been renamed. The design doc said to refuse renames instead; that would have trapped a server that hadn't named itself yet.

### Verified
- **Tests:** `tests/e2ee-signed-pings.test.cjs`: after a signed ping and a rename, devices are still told the first name; before any signed ping the name follows the server. Counterfactual: without the pin, the rename changes it. Signing and checking themselves: `e2ee-identity.test.cjs`.
- **Headless Chrome on dev, two accounts:**
  - Zoe had no key for the test wave since her reset. Mal's device gave her one on unlock, after checking her signed keys.
  - Mal sent a ping from the composer: stored as format 2, and the name pinned as `dev.farhold.com`. Zoe read it.
  - After Zoe verified Mal, his name on that ping showed ✓; it hadn't before.
  - A ping sealed in Mal's name with the wave key Zoe holds, signed by another key: held back with "its signature doesn't check". A copy of Mal's genuine ping under a new id: held back as "a copy of an earlier ping". The genuine one kept its ✓. (Both test pings deleted.)
  - At 390 px the ✓ stays with the last word of the name, nothing scrolls sideways.
  - Not tried on a phone.

## [2.150.1] - 2026-11-24

A fingerprint couldn't be made in a browser left signed in across a password reset, with an error that didn't say why. Two causes, both fixed. Server and web only, no app build, no migration.

### Security
- **[SECURITY] Resetting a password by email now ends every session**, as changing it in Settings has since v2.75.0: sessions, refresh tokens and live connections. It never did, so someone resetting because they thought their account was taken left the intruder signed in. `tests/password-reset-sessions.test.cjs`, with a counterfactual: a copy of `server.js` without the revocation keeps the old session working after the reset.

### Fixed
- **A browser holding encryption keys the server no longer has now notices.** The key remembered for this session (so you aren't asked to unlock every time) is checked against the server's when the app starts. If they differ, after a password reset or keys replaced on another device, it is dropped and the password asked for. Offline it is kept, so the app still starts on a bad connection. Before, the old key went on being used, and making a fingerprint failed with "Key statement signature does not check".
- **Your fingerprint says so if the page's keys are out of date:** "Your encryption keys changed on another device… Sign out and sign in again with your current password."

### Verified
- `tests/password-reset-sessions.test.cjs`: after a reset the old session gets 401 and can't be refreshed; the new password signs in. The counterfactual passes with the fix stripped.
- Headless Chrome on dev: a reload with the key unchanged did not ask for the password; with the key changed in the database it did, and logged why (then restored).

## [2.150.0] - 2026-11-24

Identity keys, phase 1b (`docs/federated-e2ee/02-identity-keys.md`, decided 2026-11-24): a fingerprint now lasts. In v2.149.0 it was the fingerprint of the encryption key, so every legitimate key change (a forgotten password with no recovery key, an account broken into) lost everyone's verification. Server and web only, no app build. **Migrates** (two tables, two columns).

### Added
- **An identity key per person, and its fingerprint.** The identity (ECDSA P-384) signs a statement naming the person's encryption key and a new signing key, with a number that only goes up. The fingerprint (SHA-256 over `cortex-id-v1` and the key, the same 8 groups) is the identity's, so keys can be replaced under it and the fingerprint, and every verification of it, stays.
  - **Locked by the recovery key alone.** The login password unlocks the encryption key, so a password thief would otherwise take the identity too and stay verified.
  - **Settings → Security → Your fingerprint:** create it (with your recovery key, or a new one if you've lost it), **Replace my keys** (password and recovery key: new encryption and signing keys, same fingerprint), **Replace my fingerprint** (a new identity and recovery key; everyone who verified you sees it change).
  - **Everyone gets asked once a session** until they have one, since it needs their recovery key. A setup that shows the recovery key makes it at once; automatic setup at registration never shows that key, so it leaves it to the prompt.
  - **After a reset** the identity is kept: enter your previous recovery key to keep your fingerprint, or start a new one.
- **Devices check every statement** on lookup: signed by the identity served, for this person, naming the key served, no older than one already seen.
  - **Keys not signed by someone's identity get no wave key** (Jared, 2026-11-24). A person's own app never makes them, so it means the server, or a bug. The people list says KEYS NOT SIGNED and the wave says why.
  - Renewed keys under the same identity are quiet; a new identity is flagged, and drops a verification as before.
  - **Your own** identity is noted in your record too: a change you didn't make on this device is shown in Settings with its date.
- **The server checks each statement before storing it** (`server/lib/key-statements.js`): signature, person, current key, next number. Keys signed by an identity can't be overwritten without one (`/keys/register`, `/keys/rotate` → 409 `USE_REPLACE_KEYS`). A new recovery key must carry the identity, proven by its signature (403 `IDENTITY_PROOF_REQUIRED` otherwise).

### Changed
- **Verification is of the identity.** A v2.149.0 verification was of an encryption key and can't carry over (the server could make someone an identity and sign their old key with it): it shows as **compare once more**.
- **Format 2 is redefined, still unwritten:** a format-2 ping is now signed by its author's signing key, inside the encryption (`sealSignedPing`). Today any member of an encrypted wave can post in another's name, because pings are sealed with the shared wave key; with signatures they can't. Devices read it from this release and write it from phase 1c, when the ✓ and ⚠ beside authors come too.
- **Replace my keys re-seals everything** sealed to the old keypair in the same request, applied in one transaction: every wave key held (one that won't open is dropped and asked for again), the record of keys seen, and the contacts.

### Verified
- **Tests:** `tests/e2ee-identity.test.cjs`.
  - The fingerprint is checked against `node:crypto`.
  - A statement signed by client code checks with the server's code and fails for another person, number, key, time or identity.
  - A member holding the wave key can seal a ping in someone else's name that opens (the counterfactual inside the test); only the signature stops it.
  - Records: renewal keeps a verification, an older statement is refused, a new identity loses it, unsigned is flagged and settles, two devices merge.
  - Server: refused statements (other identity, out of order, wrong key), create once, replace keys keeping the identity and every wave key, the recovery rewrap proof (refused without and with a forged one), a reset keeping the identity, keep and replace.
  - Counterfactual: a copy of `server.js` without the signature check stores a statement signed by another identity.
- **Headless Chrome on dev, two accounts:**
  - The prompt appeared for both. Each made a fingerprint with a new recovery key, and it matches the one computed from the database.
  - Mal's v2.149.0 verification of Zoe showed COMPARE ONCE MORE; after comparing it showed VERIFIED.
  - Zoe replaced her keys: same fingerprint, new key in the database, the wave still readable. Mal still saw her verified, with no warning.
  - With Zoe's key swapped in the database for one her identity never signed, Mal saw KEYS NOT SIGNED on her row and in the wave. Restored, it settled back to verified.
  - Zoe replaced her fingerprint: Mal saw CHANGED SINCE YOU VERIFIED.
  - After a reset, the prompt offered to keep it; her previous recovery key kept the same fingerprint.
  - Regenerating the recovery key without the current one was refused with the reason; with it, the new key opens the identity and the old one doesn't.
  - At 390 px the Replace my keys form fits without scrolling sideways.
  - Not tried on a phone.

## [2.149.0] - 2026-11-23

Encryption across servers, phase 1 (`docs/federated-e2ee/`): people can compare and verify each other's keys, and devices learn to read the format that phase 3 will write. Server and web only, no app build. **Migrates** (one column on two tables).

### Added
- **Key fingerprints.** Every encryption key has a fingerprint, 32 characters in 8 groups (`3F9A 0C71 …`): the first 128 bits of SHA-256 over `cortex-fp-v1` and the key. Two people who read theirs to each other, over a call or in person, and find them the same know the server hasn't swapped either key. The server hands out public keys, so until now a swapped key was only visible as "key changed" if your device had seen the old one.
  - **Your own:** Settings → Security → Your encryption key.
  - **Someone else's:** the people list of an encrypted wave (KEY under each name) and their profile card.
- **Mark as verified.** After comparing, mark someone's key as verified. The mark is for that key only.
  - If their key changes, the mark is dropped and their entry says **changed since you verified** until you compare the new one. The wave's "key changed" notice says so too. Dismissing the notice doesn't bring the verification back.
  - The mark is kept in the same record of keys seen as before, encrypted under your own key, so it follows you between devices and the server can neither read nor forge it.
  - Opening the people list now looks up each member's key. A swapped key shows there straight away, not only the next time your device hands someone a wave key.

### Changed
- **Devices read encryption format 2** (nothing writes it yet). Format 1, everything written so far, binds a ping or a wrapped wave key to nothing. A server could hand someone one wave's wrapped key as another's, or move a ping between waves, and no device would notice. Format 2 binds:
  - **a wrapped key** to its wave, key version and recipient, with HKDF instead of the raw ECDH output;
  - **a ping** to its wave and author.
  - An address is `<user id>@<server name>`, the id rather than the handle, because a handle can change.
  - Pings and wrapped keys carry a `format` column (1 by default), accepted on every write and returned on every read; anything but 1 or 2 is refused. Devices must read format 2 before any device writes it, so writing comes with phase 3.

### Verified
- **Tests:** `tests/e2ee-fingerprints.test.cjs`.
  - The fingerprint is checked against `node:crypto`.
  - Format 2 opens in place and fails for another wave, version, recipient, server or author, and never opens as format 1.
  - The counterfactual strips the binding from a copy of `crypto.js` and shows a ping moved to another wave then opens.
  - Verification: kept for one key, lost on change, merged across two devices.
  - Server: formats stored, returned and refused.
- **Headless Chrome on dev, two accounts:**
  - Settings shows each fingerprint as computed independently from the database.
  - Mal's people list shows Zoe's fingerprint the same as Zoe's own Settings, and Mark as verified survives a reload.
  - With Zoe's key swapped in the database, her entry reads "changed since you verified" as soon as the list opens (then restored).
  - Three format-2 pings posted through the API: the one bound correctly opens in the app. The one bound to another author and the one bound to another wave show "[Unable to decrypt]". They were then deleted.
  - At 390 px the people row fits without scrolling sideways.
  - Not tried on a phone.

## [2.148.0] - 2026-11-23

Calls in the Android app behave like phone calls, two video calls that hung up just after being answered get a likely fix and a record, and leaving or removing someone always asks first. **Needs the v2.148.0 APK** for the call changes; the rest is server and web. No migration.

### Added
- **Call volume, not media volume** (Android app). While a call lasts the volume buttons set the call volume, as on a phone call; a phone with media turned down is no longer silent on a call. Sound goes to a connected headset or Bluetooth device, else the loudspeaker (never the earpiece), and follows a headset plugged in mid-call. Everything goes back when the call ends.
- **Leave the app and the call carries on** (Android app). Press Home or switch apps during a call and Cortex goes to the background like any app. An **ongoing-call notification** with a timer and HANG UP is the way back. It is also what keeps your microphone working in the background: Android silences the microphone of an app that isn't on screen unless it says it is in a call.
  - A floating picture-in-picture window was tried first. It was dropped after testing on a phone: the call's buttons covered the picture, and the notification already gives the call a way back.
- These apply to every call in the app: direct calls, wave calls and voice channels.

### Fixed
- **Two video calls on farhold (5:56pm EST, 2026-11-23) ended 0.8 s and 20 s after being answered.** The third, an audio call, lasted 18 minutes.
  - **What the server recorded:** only the state changes. Nothing said who or what ended a call, and the same calls on dev in a browser stayed up.
  - **Most likely cause:** an answered call ended the moment its room read empty. One side reconnecting while the other was still joining therefore hung it up.
  - **The fix:** the room must now stay empty for 10 seconds (`DIRECT_CALL_EMPTY_GRACE_MS`).
  - **Logging:** every call state change is now logged with a timestamp and its reason: who hung up and from which kind of app, no answer, or room empty for how long. Joins are logged too. The next failure will say what happened.
- **Leaving or removing always asks, in the app.**
  - Removing a contact and removing someone from a crew acted on one tap.
  - Leaving a wave, leaving a crew and removing someone from a wave used the browser's own `confirm()`. A browser can be told to stop showing that, and it looks like the browser asking rather than Cortex.
  - All five now ask with an in-app dialog (`askConfirm()`) that names the person or wave, with Cancel and the action spelled out. Cancel, a tap outside and Escape all mean no.
- The full-screen ring registered its receiver in a way lint flagged; it uses `ContextCompat.registerReceiver` now. Behaviour is unchanged: it was already correct on Android 13+.

### Verified
- `direct-calls` adds a test that a room empty for a moment (the caller dropping and coming back before the callee joined) no longer ends the call, that it does end once the grace has passed, and that both are logged with their reason.
- Headless Chrome on dev at 390 px:
  - LEAVE in a wave's people panel shows the in-app dialog; Cancel keeps you in the wave and Leave leaves it, with no browser dialog either way.
  - Removing a contact asks, and Cancel leaves the contacts unchanged.
- A video call between two accounts on dev stayed up after the answer, so the farhold failures did not reproduce in a browser.
- **Android:** the APK builds, and lint reports no errors. A test build pointed at dev was tried on a phone; the floating window was removed after that test. This box has no emulator (no KVM).
- Read on farhold (read-only, with permission): tonight's `direct_calls` rows and the API log, which had no call lines at all.

## [2.147.1] - 2026-11-23

**A key replacement straight after another is confirmed at once.** Found replacing QA's key for real. The first replacement went through: dev and port1 confirmed within a second and switched on first use. A second one, started a few minutes later with no traffic in between, was refused by both allies ("Announcement must be signed with the current key"). Server only, no migration.

### Fixed
- **Cause:** the second announcement was the first request each ally saw signed with QA's new key. Verifying it switched the ally to that key, but the announcement route accepted only the key that was current *before* the request.
- **Effect:** each ally confirmed on the resend 10 minutes later, so nothing broke; the change just waited.
- **Fix:** the route now refuses only the key that was replaced.

### Verified
- **QA, for real:** QA replaced its key with fred's REPLACE KEY at 18:07 EST. The second change was then cancelled, and both allies dropped the cancelled key within 15 seconds.
  - dev and port1 each checked the new key against QA's identity page, stored it and confirmed.
  - QA deleted the old private key 3 seconds after the press.
  - Both allies switched to the new key on first use, keeping the old one only for the 5-minute grace.
- **Test:** `federation-key-handshake` adds two replacements back to back with no traffic between. Before the fix it fails with the same 401 seen on QA.

## [2.147.0] - 2026-11-23

**A server's federation key is replaced by handshake.** Replacing the key took effect at once and told no one. Every allied server went on checking our signatures against the key it had saved, so it refused everything: posts, edits, invitations, history, people signed in from another server. The queue then dropped each message after five refusals. This applies v2.146.1's rule to the last credential it left out: nothing is retired until its replacement is known to have arrived. Design: `docs/federation-keys/README.md`. **Migrates** (three columns on `server_identity`, four on `federation_nodes`, table `federation_key_handovers`). Every ally needs v2.147.0 before anyone changes a key.

### Added
- **REPLACE KEY** (Settings → ADMINISTRATION → FEDERATION → STATUS & IDENTITY):
  - **Both keys during a change.** The next key waits beside the current one. Each active ally is told (`POST /api/federation/key-rotation`) and counts as having it only when it answers. An ally that doesn't answer is told again every 10 minutes, with no cap.
  - **No ally sees a key it can't check.** We sign to an ally with the new key only after it confirmed. The ally switches when the new key first verifies, and accepts the old one for 5 more minutes for requests already in flight.
  - **The old private key is deleted only when every active ally has confirmed.** An ally that is offline holds the change open; the panel shows each ally's state and last error. A suspended ally is still told but not waited for.
- **[SECURITY] An announcement needs three things:** a signature by the current key, a proof signed by the new key naming both servers, and the announcer's own `/api/federation/identity`, fetched from its address, listing the same next key. A thief holding only the old key can't swap in a key of their own; they would need the domain as well.
- **A lost answer costs only a resend.** The ally stores the key before replying and answers a repeat the same way.
- **CANCEL** until any ally confirms. The new private key is deleted at once, and allies are told to forget it, including one whose answer was lost.
- **KEY WAS EXPOSED** is the deliberate exception. After step-up and typing the server's name, the key is replaced at once and nobody is told, because an announcement signed by a leaked key is what the thief could forge. Each ally's admin presses the new **FETCH KEY AGAIN**, which says when the key changed and shows the fingerprint, and the two admins compare it over another channel.
- **Key fingerprints** (32 hex characters of SHA-256 over the key) are shown for this server and for every ally, with any next key an ally has announced.

### Fixed
- **A refused signature no longer loses queued messages.** A `401` from an ally doesn't use up a delivery attempt; the message is kept and tried again for up to a week.
- **The identity form refuses what used to break every pairing.** A name change while the server has allies is refused (409 `NAME_CHANGE_WITH_ALLIES`), since each ally knows the server by that name. `regenerateKeys` on an existing identity is refused (409 `USE_KEY_ROTATION`), since it went around the handover.

### Verified
- **`federation-key-handshake`** (new) runs three real servers, with two allies behind proxies that drop announcements or lose answers. It covers:
  - an ally offline: the change stays open, A still signs to it with the old key, and nothing is deleted;
  - a lost answer: the ally stored the key, and the resend finishes the change with nothing duplicated;
  - the ally switching on first use, the old key accepted just after and refused once its 5 minutes are over;
  - three forged announcements refused;
  - a queued message kept after a 401, its attempts unused;
  - refusals of a name change, of `regenerateKeys`, of a change during pairing, and of cancel after a confirmation;
  - cancel, with the withdrawal reaching the ally whose answer was lost;
  - a suspended ally told but not waited for;
  - the exposed-key path, with the ally's re-fetch reporting the same fingerprint.
- **Counterfactual:** a copy of `server.js` in which A signs with the new key before the ally confirmed. The ally that missed the announcement then refuses A, which is the failure this release prevents. It also showed that the announcement itself must always be signed with the current key.
- Full suite 759/759.
- Headless Chrome on dev at 390 px: the key panel, the in-progress view (status faked in the browser, so no change was started against dev's real allies) and the allies list, with no horizontal scroll and no errors. Dev's boot log shows the migration.

## [2.146.1] - 2026-11-23

**Nothing is retired until its replacement is known to have arrived.** A person on farhold was signed out mid-sentence: their browser traded its refresh token for a new one, the answer never reached the tab, and 55 minutes later the tab presented the token it still had. The server took that for theft and ended every session the account had, including their phone's. **Migrates** (two columns on `refresh_tokens`, one on `user_sessions`, tables `credential_handovers` and `guest_cancel_tokens`).

### Fixed
- **[SECURITY] Refresh-token swaps are a handshake.** A swap is complete only when the client shows it has the new token: by presenting it, or by using the access token sent with it (`rt` claim), which the web client does at once through `POST /api/auth/token/confirm`. Until then the old token still works and gets the **same** new token again, kept sealed (AES-256-GCM, key derived from `JWT_SECRET`) and deleted on confirmation. Two tabs presenting one token at once get the same answer. A replay after confirmation is still treated as theft, and a thief who redeems first is still caught when the person comes back.
- **[SECURITY] Theft ends one login, not every device.** Reuse revokes that login's refresh tokens, its access sessions (new `user_sessions.family_id`) and its sockets. Before, it also ran `revokeAllUserSessions`, so a problem in one browser signed the person out of their phone. A token from a login already ended no longer re-runs the teardown, which could end a login made since.
- **Renewed sessions** (`/api/auth/renew`, `/api/auth/refresh`) retire the old session when the new token is first used (`rep` claim), not when it is sent. `/api/auth/refresh` revoked the old one before even issuing the new one.
- **Regenerated secrets wait for their receipt** (`credential_handovers`): MFA recovery codes and the E2EE recovery key until "I'VE SAVED THEM/IT" (or a new code or key is used), bot API keys until the bot first uses the new key or an admin presses RETIRE OLD KEY NOW, calendar links until the new link is fetched. The unused `/api/e2ee/keys/rotate` changes nothing until `/rotate/confirm`. Account deletion removes waiting handovers (they have no foreign key).
- **Guest cancel links:** each reminder carried a new link and killed the earlier ones, so a reminder that never arrived left the guest without a working link. Every link sent now works until the RSVP goes.
- **The web client** queues refreshes across tabs with a browser lock (a tab that waited uses what the other stored), and on a 401 retries with a token another request already stored before refreshing again. The tab on farhold made two swaps 1.6 seconds apart; the second answer was the one lost.
- **The personal calendar feed never answered:** `/api/events/:id` was registered before `/api/events/feed.ics` and refused it for want of a login. No client links to it yet.
- The bot-key confirmation dialog showed the text for E2EE keys.

### Verified
- `token-handshake` (new, 18 tests): the lost answer resent unchanged with the other device untouched; two simultaneous presentations; confirmation by the confirm call, by any request and by presenting the new token; reuse after confirmation ending only that login; thief-first still caught; a dead login's replay not ending a new one; the pending token stored sealed and gone after confirmation; renew and password refresh; recovery codes (old works, new use retires old, explicit confirm); E2EE recovery key and keypair; bot keys (first use, admin retire); calendar links; guest cancel links; handovers removed with the account. **Counterfactual:** with the resend removed from a copy of `server.js`, the lost answer signs the person out (`SESSION_REVOKED`). Full suite 757/757.
- Headless Chrome on dev (360 px), two tabs sharing one stored token with a broken access token: one swap, the receipt sent straight after it, both tabs still signed in, no errors.
- Read on farhold (read-only) to find the cause: family `fam-42aa0b7b…` (Chrome/Windows) swapped at 12:59:52 and 12:59:53, the second token never used, reuse at 13:55:02.
- **Not covered:** federation node keys. Regenerating them (`regenerateKeys` on the identity route) still switches at once; peers must acknowledge a new key, which needs a protocol and is left for its own change (done in v2.147.0).

## [2.146.0] - 2026-11-22

Direct calls phase 2: the Android app rings like a phone, over the lock screen and with the app closed. And admins can see which versions of the app are in use. **Migrates** (one new table, `client_versions`). **Needs the v2.146.0 APK** for the ring; older apps keep the v2.145 notification.

### Added
- **The Android app rings for a call like a phone call** (docs/direct-calls/, phase 2). The ring is the phone's own ringtone, repeating, with vibration, in a call-style notification with ANSWER and DECLINE. When the phone is locked or asleep it lights the screen with a full-screen call screen over the lock screen. ANSWER opens the app straight into the call, still above the lock screen until it ends. DECLINE tells the server without opening the app. The ring stops wherever the call stops ringing: answered on another device, given up by the caller, declined, or timed out.
  - **How it gets there:** an app that can ring says so when it registers for push (`features: ['call-ring']`, from the new `CortexCalls` plugin). Only then is an incoming call sent as a high-priority FCM *data* message, which the app's own messaging service (`CallMessagingService`, in place of the push plugin's) turns into the ring. A data message to an older app would show nothing at all, so older apps keep the plain notification. When the call stops ringing the server sends a `call_ring_stop` the same way.
  - **DECLINE with the app closed** has no session to use. The ring carries a token, an HMAC of the call and the callee, that can decline that one call while it rings and nothing else (`POST /api/calls/:id/decline-from-ring`). A wrong token gets the same 404 as a call that doesn't exist.
  - With the app open, the app's own call screen rings instead, as in v2.145.0.
  - **Needs `USE_FULL_SCREEN_INTENT`.** Google Play allows it only for calling and alarm apps and asks for a declaration in the Play Console; Cortex qualifies. Without the permission (the user can turn it off on Android 14+) the ring still comes as a heads-up call notification.
- **Settings → ADMINISTRATION → CLIENT VERSIONS:** the installs seen in the last 30 days, by platform (Android, iPhone, desktop, installed web app, browser), installed app version and web build. Each install reports once per load under a random id it keeps (`POST /api/clients/report`); the server stores no account with it, and drops an install after 90 days without a report. The apps load their web build from the server, so the app version only matters for what the app does itself, such as this ring. Installs on a build before v2.146.0 don't report, so they don't show.
  - The push registration also records the installed app's version with each Android push token.

### Changed
- `getInstalledApp()` moved from the About panel to `src/utils/installedApp.js`, shared with the version report.

### Verified
- `android-call-ring` (new, 4 tests): with Firebase replaced by a recorder, an app registered with `call-ring` gets a data message with no notification, caller, kind, deadline and a 64-hex decline token, high priority, living no longer than the ring; an older app's token on the same account gets the notification. Answering sends `call_ring_stop` to the ringing app only. Six wrong tokens, including the previous call's, are refused and leave it ringing; the token opens no other route (401); the right one declines and the caller hears it. Counterfactual: with the token check removed from a copy of `server.js`, a made-up token declines someone's call. Version reports: unauthenticated refused, bad ids and platforms 400, junk versions dropped, one row per install, admin-only counts, no account column.
- The Android code compiles (`compileReleaseJavaWithJavac`); the merged manifest has `CallMessagingService` and not the push plugin's service. **The ring itself is not verified on a phone yet**: lock screen, screen off, app closed, ANSWER and DECLINE need a person with the APK.

## [2.145.5] - 2026-11-22

A newcomer's request for an encrypted wave's older keys is answered even if nobody who holds them was online when they asked. No migration.

### Fixed
- **Getting the older keys (v2.145.4) needed a member's app open at the same moment.** A key request was only ever pushed to whoever was online when it was made, and the newcomer's app asks once per session. Tried on farhold, it took several refreshes on both devices. Now the request waits on the server, and a member's app answers any still open when it unlocks, reconnects, or every ten minutes (`GET /api/e2ee/key-requests`, alongside the pending key renewals). The answer reaches the newcomer as `wave_key_granted`, and their open wave reloads by itself.
  - Listed only for someone who holds a key in that wave, only for a requester still in it, and only the versions this person can give. Your own requests aren't listed.
- Some of the refreshes were the release itself: an open app runs the build it loaded, and the first refresh after a release only fetches the new one.

### Verified
- `e2ee-history-keys`: a member finds the newcomer's request with exactly the version they lack; an outsider and the newcomer don't see it; it's gone once granted; none for someone who has left. `npm test`: all pass.
- Real crypto in browsers on dev: as in v2.145.4, Wash is added to an encrypted wave on its third key version. With Mal's app closed, Wash's two earlier pings show "[Unable to decrypt]" for six seconds and he holds only version 3. Mal opens the app: within 2 s, without Wash refreshing, his wave reloads and both pings read. No console errors.

## [2.145.4] - 2026-11-22

Someone added to an encrypted wave can read what was said before they joined. No migration.

### Fixed
- **A newcomer to an encrypted wave saw "Unable to decrypt" on every older ping, and renewing the key didn't help.** Each ping is sealed with the version of the wave's key that was current when it was sent, and the key gets a new version whenever it is renewed (since v2.143.0, every time someone leaves). Someone added later was only ever given the current version, whether through a key request, the invite or a renewal. A renewal only adds another version, which covers new pings, not old ones. Before v2.143.0 most waves stayed on version 1, so this rarely showed.
  - **The newcomer's device asks** as soon as it meets a ping sealed with a version it doesn't hold, once a session per wave. Before, it only asked when it had no key at all.
  - **A key request names every version they lack** that someone in the wave holds (`key-request` → `versions`), and goes to everyone in the wave, not just participant rows.
  - **A member's device wraps each of those versions it holds** (`key-grant` with `keys`); it sent only the current one.
  - **The server stores a version only if** the giver holds it, it isn't beyond the current version, the person has no key for it yet (a member can't swap someone's key for one they made up), and the person is still in the wave. A request is settled once nothing is missing, so another member can fill in versions the first didn't have.
- Whether a newcomer should see the history is the same as for a wave that isn't encrypted, and as it was before v2.143.0: they do. Someone who has left gets no key made after they left.

### Verified
- `tests/e2ee-history-keys.test.cjs` (real server): a wave renewed to version 2; a newcomer holding only version 2 asks and is told `[1]`; an outsider is refused; a grant of versions 1, 2 and 7 stores only 1 (their own 2 kept unchanged, 7 held by nobody ignored); a wrong sender key is refused; nothing left to ask afterwards; someone removed before the grant gets nothing. Counterfactual: with the old request rule, the newcomer can't even ask.
- Real crypto in browsers on dev: Mal encrypts a wave with two pings in it from wave settings (version 1); Kaylee leaves and Mal's device renews it (version 2); Wash is added and Zoe leaves (version 3, Wash included). Wash holds only version 3. He opens the wave: within 2 s his device has asked, Mal's has granted versions 1 and 2, and both earlier pings read correctly. No "[Unable to decrypt]", no console errors.
- **Waves where nobody who holds the old keys opens the app** stay unreadable for the newcomer until someone who does comes online; the request is sent again each session.

## [2.145.3] - 2026-11-22

Call screens keep clear of a phone's status bar. No migration.

### Fixed
- **In the Android app, a call's header sat under the status bar** (the clock and notification icons). The app targets Android 16, where every app is drawn edge to edge, and Capacitor 8 hands the bar's height to the page as `env(safe-area-inset-top)`. The main header and the broadcast pages already use it; the full-screen call window, the wave call screen and the incoming call screen did not. All three now leave room for the status bar and the notch, and the wave call screen also for the home indicator.

### Verified
- Headless at 390 px with a faked 40 px status bar and 24 px home bar (`Emulation.setSafeAreaInsetsOverride`): the page reads `env(safe-area-inset-top)` as 40; the main header starts at 53; Zoe's incoming call screen starts at 88 (48 + 40); Mal's call header at 55, under the bar; the controls end above the home bar. No console errors.
- **Not verified in the Android app itself**; it loads the deployed site, so the fix reaches it with the deploy.

## [2.145.2] - 2026-11-22

The contacts fix of v2.145.1, released for real. No migration.

### Fixed
- **v2.145.1 was never released.** Its merge to master stopped on a failed test run, but the release steps carried on: the `v2.145.1` tag and GitHub release point at v2.145.0's code, the servers were redeployed with v2.145.0, and the announcement went out. A published release can't be retagged or deleted, so the same fix ships as v2.145.2. The release steps now stop on any failure: the merge check's output was piped through `tail`, which hid its exit code.
- **A direct-call test was timing-sensitive.** It let an answered call stand empty for only 0.8 s, and on a slow CI machine the sweep ended the call before the test's fake joins arrived. That test now allows 5 s, and the test ring 4 s. The app is unchanged: in real use an answered call has 30 s.

### Verified
- `direct-calls`: 6/6, twice, and four copies at once on one machine. `npm test`: 733/733.

## [2.145.1] - 2026-11-22

Contacts fit a phone again. No migration. **Not released: see v2.145.2.** Its tag points at v2.145.0's code.

### Fixed
- **The contacts list ran off a phone's screen.** v2.145.0 put 📞 and 🎥 on each contact row, beside ✕. Each row is a grid item, and a grid item doesn't shrink below its content unless told to, so the row stayed 418 px wide on a 360 or 390 px screen and the buttons and ✕ went past the edge. Calling now lives on the profile a tap on a contact opens (CALL and VIDEO CALL, there since v2.145.0), and rows are back to the name and ✕. Rows can now also shrink (`minWidth: 0`), so a long name shortens with "…" instead.
- The empty call history now says how to call: tap a contact, then CALL or VIDEO CALL.

### Verified
- Headless on dev as Mal at 320, 360 and 390 px: every contact row ends 16 px inside the screen; tapping Zoe opens her profile with 📞 CALL and 🎥 VIDEO CALL, wrapping inside the screen.
- Seen while checking, and not changed: at 320 px the header's 🔍 button sticks out 13 px, on every page. It predates calls.

## [2.145.0] - 2026-11-22

Ring a contact, like a phone call. Phase 1 of `docs/direct-calls/`. **Migrates:** adds the `direct_calls` table.

### Added
- **Direct calls.** A wave call is a room people can join; nothing rings, and nobody is told. Now you can call a contact: 📞 or 🎥 beside them in People → CONTACTS, or CALL / VIDEO CALL on their profile.
  - **Who can ring whom:** only people who have each other as contacts. Anyone can add anyone as a contact without asking, so one-sided contact would let a stranger ring. A block either way is refused with the same answer, so it isn't revealed.
  - **It rings** on every device the callee is signed in on: a full-screen incoming call with a ringtone (made in the browser, no audio file), DECLINE, VOICE (answer without your camera) and ANSWER. Answering on one device stops the others ringing. With the app closed, a push says "Mal is calling" and stays until it is dealt with; opening the app shows the ring if it is still ringing.
  - **The caller** sees their own camera and "Calling Zoe…" while it rings, and hears a ringback. They are told when it is declined, unanswered after 45 seconds, or the other person is on another call.
  - **In the call** the other person fills the screen (the v2.144 layout), from the start, video or not. The header names them; HANG UP ends it for both, with its length ("Call ended · 4:12").
  - **Missed calls** (unanswered, or the caller hung up first) become a notification and a push that replaces the ring's. Tapping it opens the call history.
  - **Call history:** People → CALLS, with missed calls in orange and a count on the tab. Who, which way, audio or video, how long, when; 📞 and 🎥 to call back. Kept 90 days.
  - **After a reload in the middle of a call:** a bar offers REJOIN or HANG UP.
  - **The server decides everything** (`direct_calls`, routes under `/api/calls`, docs/API.md): a call's state is the only judge of who gets a token for its LiveKit room, and only the two people ever can. State changes are a single conditional update, so of two devices answering at once one wins. An answered call ends when its room empties, or after 30 s with nobody in it; a ring outlived by a restart is marked missed by a sweep. Every ending closes the room.
- **Flip camera** on phones (🔄 Flip), in any call: the same camera track restarted on the other camera, as the broadcast studio does. The back camera isn't mirrored.
- **Wave calls are announced.** A call starting in a wave now sends its people a `wave_call_started` message and a quiet push (by their wave-activity push setting), at most once every 10 minutes per wave, and the wave shows a "A call is going on here · JOIN" banner. Before, a small 📞 count in the header was all there was, and in a private wave nobody knew to join.

### Fixed
- **The upright-camera check (v2.144.2) ran before a restarted camera was ready,** so after a flip it measured the old picture. It now measures again whenever the camera restarts, still retrying at most once per camera.

### Verified
- `tests/direct-calls.test.cjs` (6 tests, real server, fake LiveKit): contacts both ways (one-sided and strangers refused, blocks either way refused the same as strangers, `mutual` on contacts); a ring reaches two of the callee's devices; the caller's token while ringing, the callee's only once answered, nobody else's ever (404); two answers at once, one wins; hang-up ends it for both and closes the room; declined, cancelled, unanswered and busy, with the missed-call notifications; one call at a time; each person's history from their side; an answered call ending when its room empties and when nobody ever joined; wave call announced once, not to outsiders. Counterfactual: with the contacts check removed, a stranger gets through.
- `npm test`: 733/733. Schema regenerated.
- Headless on dev, real calls through LiveKit with fake cameras: Mal at 390 px rings Zoe at 1280 px from CONTACTS. Mal sees his own upright camera and "Calling Zoe Washburne…"; Zoe gets the full-screen ring. She answers: on Mal's phone Zoe fills the screen with Mal's 107×143 preview in the corner, the header reads "📞 Zoe Washburne", and the buttons are Mute, Camera, Flip, Share, Hang up. Flip keeps the picture upright and unmirrored. Hang up ends it on both ("Call ended · 0:16"). Zoe rings Mal, Mal declines, the ring goes away. CALLS lists all of it. No console errors, no overflow.
- Headless wave call on dev: Mal starts a video call in a wave; Zoe, in the same wave, sees "📞 A call is going on here · 1 person in it · JOIN"; Mal, in the call, doesn't. It clears after Mal leaves (within one 10 s roster tick on dev, which has no LiveKit webhook).
- **Not verified:** real phones (ringtone with the screen locked, the push ringing a closed app, flip on a real back camera), and two people on real networks.

## [2.144.2] - 2026-11-22

Phones held upright send upright video. No migration.

### Fixed
- **A phone's camera was sideways in calls, in the Android app and the web.** Tried on a real phone: with v2.144.1 fitting your own picture whole, it showed as a landscape picture on an upright phone (v2.144.0 had hidden this by cropping it to fill the screen). Phone browsers read camera sizes in the sensor's own landscape terms and turn the picture to match how the phone is held. v2.144.0 and v2.144.1 asked for an upright size (720×1280, then 720×960), which comes out sideways. Phones now ask for 960×720 with no aspect ratio, as the broadcast studio has since v2.113.0 (1280×720) with upright broadcasts on real phones. 4:3 is the sensor's shape, so nothing is cropped.
- **A guard for a browser that does not turn the picture** (`UprightCamera` in `CallStage.jsx`, rule `uprightRetry()`): on a phone held upright, if the camera's actual picture is wider than tall, it is asked once more with the size turned, keeping the same camera. It measures the frames arriving, not `getSettings()`, which can report the sensor's unturned size.

### Verified
- `call-layout` tests (9): phones ask 960×720 with no aspect ratio; the retry turns a sideways picture on an upright screen only, once, and leaves a sideways phone alone.
- Headless at 390×844 on dev with a fake camera, which never turns its picture: the first picture was sideways, the guard asked again, and the call showed 720×960 upright, fitted and mirrored. No console errors.
- **Not verified on a phone yet.**

## [2.144.1] - 2026-11-22

Your own camera is no longer zoomed in. No migration.

### Fixed
- **Your own picture looked zoomed in on a phone.** Tried on a real phone, alone in a call: the orientation was right, but the picture was cropped instead of fitted. Two crops added up:
  - **Filling the screen.** On a phone a camera fills the screen by cropping, and that included your own camera when it fills the screen (alone, or after tapping your preview). Your own camera there is now fitted whole (`fitFor(…, { self })`); you are checking your framing. Other people still fill the screen.
  - **The sensor.** v2.144.0 asked phones for 9:16 (720×1280). A phone camera's sensor is 4:3, so the browser cropped the sensor to make 9:16. Phones now ask for 3:4 upright (720×960), which the sensor gives whole. That also matches the preview's 3:4 corner box.

### Verified
- `call-layout` tests cover both: your own camera is never cropped when it fills the screen, and phones ask for 3:4.
- **Not verified on a phone yet;** the zoom was only seen on a real one.

## [2.144.0] - 2026-11-21

Video calls look like video calls: the other person fills the screen, and you are a small preview in the lower right. No migration.

### Changed
- **Layout.** People testing calls said they worked but didn't feel right: the call didn't fill the screen, and everyone, yourself included, was an equal tile, like a Teams meeting. A call now (`CallStage.jsx`, rules in `utils/callLayout.js`):
  - **fills the window** as soon as there is video in a wave call. It started as a one-line bar at the bottom, which had to be enlarged twice. Once per call, so leaving full screen sticks; Community voice channels keep the dock.
  - shows **the other person filling the space**, and **you as a mirrored preview in the lower right**.
  - **With three or more,** the last person to speak who has a camera fills the space, and silence doesn't hand it back and forth. The others are thumbnails along the bottom.
  - **A shared screen fills the space,** fitted rather than cropped. Your own shared screen is a thumbnail.
  - **Tap a thumbnail, or your preview, to make it fill the space;** tap again to go back.
  - **When their camera is off,** their name and initial fill the space.
- **Phones send upright video.** A phone asks its camera for 720×1280 instead of 1280×720.
- **On a phone, a camera always fills the screen,** cropping the sides of a landscape picture, as phone calls do. Elsewhere a picture the other way round from the window is fitted with bars, so an upright phone in a landscape window isn't cut to a strip of face.
- **Calls send each viewer only the size they show** (LiveKit `adaptiveStream`), and stop sending layers nobody watches (`dynacast`).

### Fixed
- **Every call video was forced to "fit inside" since v2.7.0.** An `object-fit: contain !important` rule in `index.html` covers every LiveKit video, so no call could fill a screen. The call stage now sets its own fit, through a more specific rule.
- **The call screen's videos were rebuilt on every change of call state.** Its layout was a component defined inside `CallModal`, so each change unmounted and remounted every video. It now uses the same stage as the dock.
- **Full screen was taller than a phone's visible screen.** It was sized `100vh`, which put the controls under the browser's toolbar; it now uses `inset: 0`, and the controls clear the home indicator.
- **Full screen no longer repeats the bar's buttons in its header.**

### Verified
- `npm test`: 726/726. `call-layout` covers two people, a camera off, being alone, three people, screen shares, taps, fit rules and the phone camera settings.
- Real calls through LiveKit on dev, in headless Chrome with a fake camera:
  - **Two people.** Mal at 390 px starts a video call, which fills his screen; his own picture is 720×1280. Zoe joins at 1280 px and turns her camera on. On Mal's phone, Zoe fills the screen and Mal is a 107×143 preview in the lower right, mirrored. On Zoe's desktop, Mal's upright video fills the window, fitted, with Zoe's preview in the corner. Tapping the preview swaps, and tapping again goes back. Received video ramps 320×180 → 640×360 → 1280×720 over 20 s.
  - **Three people (Wash joins).** The speaker fills the space, the third person is a thumbnail at the lower left, and the preview stays at the lower right. Computed `object-fit` is `cover` where intended.
  - No console errors, no overflow.
- **Not tested:** real phones, including rotation and iOS Safari's camera.

## [2.143.1] - 2026-11-21

A wave left part-way through encrypting its older messages can be finished. No migration.

### Fixed
- **Encrypting a wave's older messages could never be finished once interrupted.** Encrypting an existing wave sets it to state 2 and encrypts the older pings in batches; the last batch sets state 1. If that stopped early, nothing offered to carry on:
  - The wave view's "Continue encrypting" banner (and the "enable encryption" notice) compared `encrypted` with 2 and 0, but the server has sent a boolean since v2.8.0. So neither has ever shown.
  - Progress was all pings minus encrypted ones, while the batches are handed only pings that haven't expired. An expired ping, kept as an erased row, therefore kept a wave at state 2 however many times it was finished. Wave settings' own loop could also repeat forever on a batch that changed nothing, and then report "fully encrypted".

  Until v2.143.0 state 2 also read as unencrypted, so everyone kept writing plain text into such a wave. Farhold had one, with 1,012 plain messages from March to November (`tools/find-plaintext-in-encrypted-waves.mjs`). Now:
  - `GET /api/waves/:id` carries `encryptionState`.
  - `remaining` counts exactly what the batches are handed.
  - A banner above the messages (it was inside the scroller, above a thousand of them) tells its creator how many older pings aren't encrypted, with ENCRYPT, and tells everyone else who can finish it.
  - Both loops stop on a batch that changes nothing, and settings says when some were left.
  - The "enable encryption" notice was removed rather than shown on every unencrypted wave; encryption is enabled from wave settings.

### Verified
- `npm test`: 718/718. `e2ee-migration-state`: a plain wave with four pings, one expired, is encrypted. It reads `encrypted: true, encryptionState: 2` with `remaining` 3. The three pings handed out are encrypted in one batch, which ends with state 1. The counterfactual puts the old count back and sees the wave stay at 2.
- Headless on dev at 390 and 1280 px: 60 plain pings (with "&"), encryption enabled, and only 10 encrypted, as an interrupted run would leave it.
  - Zoe sees "50 older pings in this wave aren't encrypted yet. The person who started this wave can finish encrypting them."
  - Mal sees the same count with ENCRYPT; one tap leaves state 1 and no plain pings.
  - Both read every message afterwards ("&" shown as typed), and the banner is gone.
  - No console errors, no overflow.

## [2.143.0] - 2026-11-20

End-to-end encryption on one server, made to do what it says (phase 0 of `docs/federated-e2ee/01-design.md`). One migration: `user_key_records`, and `wave_key_metadata.rekey_needed_at`.

### Security
- **[SECURITY] Replies and edits made in the focus view and the thread panel were stored as plain text in encrypted waves**, since those views were written (v2.6.0, v2.38.0). Each had its own send and edit, and neither encrypted. Worse, the `wave` they are given is the open tab (`id`, `title`, `privacy`), so they couldn't tell the wave was encrypted. Every send and edit now goes through one helper, `sealPing()`. The two views take `encrypted` from the wave they load from the server, and now load it when they open; before, they waited for a reload, which is also why a thread opened fresh showed "No replies yet". The main view also sent plain text while encryption was locked; it now refuses and says why. `tools/find-plaintext-in-encrypted-waves.mjs` (read-only) counts what was stored before this, including earlier versions kept by edits (`ping_history`). On dev: none.
- **[SECURITY] The server now refuses plain text in an encrypted wave**: 400 `ENCRYPTION_REQUIRED` on `POST /api/pings` and `PUT /api/pings/:id` unless the body is `encrypted`, carries a 12-byte nonce and base64 content, and names a key version that exists. The server can't read the content, but it can insist on the form. Bots and the server's own pings don't use these routes. A wave part-way through encrypting its older messages (state 2) now counts as encrypted everywhere; the wave mappers read it as unencrypted, so clients sent plain text into it.
- **[SECURITY] A device gave the wave key to whatever public key the server named.** On a `wave_key_request` push, the client wrapped the key for the `requesterPublicKey` inside the push. So a server could get any wave's key from every online member with one message, no change to the app, nothing visible. Now:
  - the device looks the requester's key up itself (`lookUpKey`) and ignores the one in the push;
  - each person keeps a record of the keys their devices have seen, stored on the server encrypted under their own key, with associated data (`user_key_records`; `GET/PUT /api/e2ee/key-records`, which saves only over the version it read, 409 `KEY_RECORDS_STALE`, and the devices merge);
  - a changed key still gets the wave key (Jared, 2026-11-20), and is flagged in every encrypted wave shared with that person until dismissed ("Zoe's encryption key has changed…").
  Wave creation, enabling encryption, rotation and adding someone go through the same lookup. A server can still substitute a key; it can no longer do it without everyone who knew the old key seeing it. Fingerprints to compare are phase 1.
- **[SECURITY] Wave keys were never renewed.** `rotateWaveKey` existed and nothing called it, so someone removed from an encrypted wave kept a key that opens everything sent after. Now:
  - A wave needs a new key when anyone holding the current one is no longer in it, however they left (left, removed, left the crew, lost the Community role), or when a holder's account is deleted (`rekey_needed_at`, set before the cascade removes their rows). This is worked out from the key rows on every read (`waveNeedsRekey()`), so no removal path can forget it. People with a pending invitation are expected holders.
  - The wave's owner, admins and moderators renew it (Jared, 2026-11-20; it was the creator or any instance admin). Their device does this when it unlocks, when told (`wave_rekey_needed`), every ten minutes, and on opening the wave (`GET /api/e2ee/rekey-needed`).
  - The new key must reach exactly the people still in the wave who have keys (409 `KEY_MEMBERS_CHANGED`, and the device retries), wrapped with the rotator's own registered key.
  - Until then, members see "Someone who left this wave still has its key. It is renewed when the owner or a moderator is next online."
  - Each ping is labelled with the key version it was actually sealed with. It used to ask the server for the current version separately, which after a rotation labels old-key ciphertext with the new version.
- **[SECURITY] `/api/waves/:id/encrypt-pings` could overwrite any ping anywhere.** `encryptPingContent` matched on the ping id alone, so a wave's creator could replace the content of pings in other waves, encrypted or not, by naming their ids. It now changes only plain pings of that wave.
- `/key/distribute` gives the key only to someone in the wave (403 `NOT_A_MEMBER`), only once per key version (409 `KEY_EXISTS`; it overwrote, so any member could lock another out), and only wrapped with the sender's own key (400 `SENDER_KEY_MISMATCH`, also on `/key-grant`). `distributeKeyToParticipant` never worked: it passed the cache entry as the key and an unserialised body. It now works, for people added outright; invited people get the key through a request when they first open the wave, as they always did. `/participants/keys` lists everyone in the wave (a crew wave's crew, a narrowed wave's audience), not only participant rows.

### Docs
- PRIVACY.md no longer says the operator cannot read encrypted conversations without qualification: the app comes from the server, which could serve a different one, and before v2.143.0 the server could obtain wave keys without that.
- `docs/federated-e2ee/01-design.md`: proposed design for end-to-end encrypted waves with people on other servers. Writing it found two **[SECURITY]** gaps in encryption on a single server, fixed in v2.143.0:
  - A device gives the wave key to whatever public key a `wave_key_request` push carries, so a server can obtain any wave's key by sending one message.
  - Nothing ever calls `rotateWaveKey`, so removing someone doesn't change the key they hold.
  Both are phase 0 of the design.
- Design decided (Jared, 2026-11-20):
  - a changed key still gets the wave key, and the change is flagged;
  - keys come only from servers allied with yours;
  - the wave's owner, admins and moderators rotate;
  - phase 0 ships first;
  - fingerprints are 128-bit hex.

### Verified
- `npm test`: 716/716. `e2ee-phase0` exercises each rule against a real server, and its counterfactual takes the fixes out of a copy of it and sees:
  - plain text accepted (send, thread reply, edit);
  - one member overwriting another's key, and the key given to an outsider;
  - a new key given to someone who left;
  - another wave's ping overwritten.
  `e2ee-key-records` covers new, same, changed, merged and dismissed records, and `sealPing`.
- Headless on dev, at 390 and 1280 px, with real keys (the test unwraps them with `client/crypto.js` itself):
  - zoe's reply from the thread panel of an encrypted wave is stored `encrypted=1` and opens with the wave key;
  - wash leaves, and mal's open device renews the key by itself (version 1 → 2; mal and zoe hold it, wash doesn't); zoe's next ping is sealed with version 2 and mal reads it in the thread;
  - zoe resets her encryption and asks for the key; mal's device gives it to her new key (it opens with her new private key) and shows the change flag, which OK dismisses;
  - with the owner signed out, a member sees the waiting notice, and the key is renewed as soon as the owner signs in.
  No console errors, no horizontal overflow.

## [2.142.0] - 2026-11-07

End-to-end encrypted waves and people on other servers are kept apart until encryption works across servers. No migration.

### Fixed
- **An encrypted wave could include people on other servers, who could not read it, and whose own messages were stored as plain text in it.** Federation sends a ping's content but no nonce, key version or encrypted flag, and no wave key ever reaches another server, so they saw ciphertext; their server did not know the wave was encrypted, so their pings came back unencrypted and were kept that way inside a wave that showed as encrypted. Nothing refused it. Now each way of combining the two answers 409 `ENCRYPTED_NO_TRAVELLERS` ("People on other servers can't read an end-to-end encrypted wave yet, so it can't include them"):
  - starting an encrypted wave with `@handle@server` people (so a server with `FORCE_WAVE_ENCRYPTION` cannot start a wave with people elsewhere at all; no server has it on);
  - inviting people on other servers into an encrypted wave;
  - encrypting a Verse-Wide wave, a copy of one, or a wave with invitations still open elsewhere.
  An invitation sent before the wave was encrypted and accepted after is answered as withdrawn (404 `INVITATION_GONE`, which servers since v2.137.0 understand), so their server makes no copy. Wave settings say why in place of the invite and encrypt buttons. Admin broadcast already refused encrypted waves.
- `tools/find-encrypted-federated-waves.mjs` lists, read-only, encrypted waves that people on other servers were already in, with how many of their pings are stored in plain text. Dev has none.

### CI
- The test job's client install began failing when GitHub's `ubuntu-latest` became ubuntu-26.04: `canvas`, a dev dependency used only to regenerate icons, has no prebuilt binary there and cannot compile without cairo and pixman. Both client installs now use `npm ci --ignore-scripts`; the tests need only plain-JS jsdom and DOMPurify, and the build's esbuild and Rollup binaries arrive as optional packages. A clean install that way builds and stamps `cortex-v2.142.0`. Pinning the old image was rejected: production runs 26.04.

### Decided
- The full feature (docs: OUTSTANDING-FEATURES, "End-to-End Encryption for Federation"): a person's public key comes from their home server over signed federation, and members can see and compare key fingerprints, with a change flagged. Jared, 2026-11-07.

### Verified
- `npm test`: 711/711. `federation-consent`: starting an encrypted wave with someone elsewhere, inviting someone elsewhere into an encrypted wave and encrypting a wave with an open invitation elsewhere are each 409 `ENCRYPTED_NO_TRAVELLERS`, and their server is never asked; an invitation answered after its wave was encrypted is 404 `INVITATION_GONE` and the wave's history stays closed to that server (403). The counterfactual takes the four checks out of a copy of the server and sees the wave made (201), the invitation sent twice, encryption accepted, and the late answer joining (200) with the history served (200).
- The finder on a scratch copy of the dev database with one Verse-Wide wave marked encrypted lists it with its server, person and open invitation.
- Headless on dev at 390 px: Mal's wave settings on "Travellers check" (Verse-Wide) show the note in place of the encrypt button; no overflow, no console errors.

## [2.141.0] - 2026-11-07

Mute from inside a wave, and a deleted account takes its profile picture and videos with it. No migration.

### Added
- **Mute in the open wave's ⋮ menu.** Per-wave mute (v2.84.0) was only in the wave list's row menu, so muting the wave you were reading meant leaving it. The open wave's ⋮ now has *Mute notifications* / *Unmute*, the same call and the same toast as the list, and the list follows. Server side unchanged.

### Fixed
- **Deleting an account left its profile picture and profile videos at their old addresses.** Both are unbound uploads, readable by anyone with the link, so nothing the deletion cascaded reached them; PRIVACY.md listed it as a known gap. Since v2.116.2 each boot binds a profile video to its profile wave, and deleting that wave tombstoned it, but only when the account was alone in the wave, and only for videos posted before the server last restarted. Now the deletion (`forgetProfileFiles()`, inside its transaction) deletes the profile wave whoever else is in it, and tombstones the avatar and the media of the person's own pings in it. Tombstoned files are refused by `/uploads` and `/api/media` at once, and both deletion routes (your own, and an admin's) start the attachment sweep, which removes them from disk or the bucket. Only files that are theirs: an attachment row naming someone else as uploader is left alone, and a URL that is not a Cortex upload, or could climb out of the uploads directory, is ignored. Profile pictures and videos of accounts deleted before this release are not found by this; nothing records which they were.

### Verified
- `npm test`: 709/709.
  - `attachment-access`: an account with a profile picture uploaded through the API and a profile video posted since the last boot deletes itself; both URLs then answer 404 and both files are gone from disk. The counterfactual removes the `forgetProfileFiles()` call from a copy of the server and sees both still served (200) and on disk.
  - `account-deletion`: the profile wave is deleted although someone else is in it; the avatar and the person's own video are tombstoned and the video's unbound row removed; a ping pointing at someone else's upload and one pointing at `/uploads/../server.js` tombstone nothing; foreign keys hold.
- Headless on dev at 390 px: Zoe opens Crew Discussion, ⋮ lists *Mute notifications* between *Mark All Read* and *Archive Wave*; tapping it shows "Muted — notifications off for this wave" and the menu then reads *Unmute*; unmuting turns it back. No page wider than the screen, no console errors.

## [2.140.0] - 2026-11-06

Community powers that did nothing now do something, and only server staff open a wave to everyone on the server. `content.moderate`, `event.manage` and `audit.view` have been held by every Community moderator and admin since v2.94.0 and checked by nothing, or, for the audit log, readable through an API with no screen. No migration.

### Security
- **[SECURITY] Deleting a channel or closing a Community opened its waves (CORTEX-COMM-028).** A public wave in a channel is public to the people who can see the channel (v2.128.0); a narrowed wave is its named audience's (v2.134.0). Taking a wave out by hand reconciled that (`unfileWave()`). Deleting the channel, or closing the Community (owner or node admin), cleared the wave's channel and Community and nothing else: a members-only wave became readable by every account on the server, and a narrowed wave went back to its participant rows, so the people it was narrowed to lost it unless they had one. Every wave now leaves through `unfileWave()` in the same transaction, before the delete, and the people who lost it are told. `tools/find-detached-channel-waves.mjs` lists, read-only, the waves an earlier delete left behind; dev has none.

### Changed
- **Everyone on this server is for server moderators and admins.** Creating a wave with `privacy: 'public'` outside a channel, or switching one to public in its settings, is 403 `SERVER_PUBLIC_STAFF_ONLY` for anyone else. The Communities plan always said so (docs/wave-access/01-design.md); it was never enforced. A wave already open to everyone may stay so; a public wave in a Community channel is the channel's and is not affected. The new-wave dialog and wave settings offer *Everyone on this server* only to staff.
- **A public wave leaving its channel becomes private.** Out of the channel, public would mean the whole server, which nobody chose. Its participant rows keep it, and its creator. Moving it out asks first. So an ordinary member can no longer file a wave into a channel unless it is already public: they start it in the channel instead. Moving their channel waves between channels is unchanged.
- The moderator's line in ROLES reads "Keeps order: removes pings, removes and bans members, runs events and voice."
- The role editor offers the three powers: *See the community's activity*, *Remove pings in channel waves they can read, by people ranked below them*, *Run the events in channel waves they can read*. `channel.move_wave` reads *Move their own waves between channels, and out of them*.

### Added
- **Removing pings (`content.moderate`).** A member holding it in a wave's channel (channel overrides apply) may remove someone else's ping there, if they can read the wave and rank above its author in the Community. A Community power never opens a wave: a narrowed wave stays its audience's. Wave staff (v2.88.0) and server moderators are not ranked, as before. Removals through the Community are written to its log (`ping.remove`). `GET /api/waves/:id` gives `can_remove_pings`, and a ping's ⋮ offers *Remove* on other people's pings when it is true; the thread panel too. **Wave staff could remove pings since v2.88.0 with no way to in the app**: Delete was offered only on your own.
- **Running events (`event.manage`).** Someone holding it in the channel of the wave an event belongs to may edit it, invite, chase and take the register, like wave staff.
- **ACTIVITY**, the Community's audit log in Manage Community, for `audit.view` (owners, admins, moderators): "Malcolm Reynolds gave Zoe Washburne Moderator", newest first, 50 at a time up to the 200 the API returns. `GET /api/communities/:id/audit` now names people, roles, channels and waves: a wave's title only if the reader can open it, a channel's name only if they can see it listed, and the removed ping's id not at all. Role create, change and delete record the role's name, so the log still reads after the role is gone.

### Fixed
- Deleting your own ping asked to "Delete Wave" and warned that "All messages will be permanently deleted". It now says *Delete ping*.
- Filing a wave only some people can see told members to "Make it public first", which only staff can now do; it says to start a new one in the channel.

### Verified
- `npm test`: 706/706. New `community-powers.test.cjs`:
  - deleting a channel: an outsider cannot read its members-only wave before or after, which is now private; its creator can. A narrowed wave stays its named member's; an admin who posted in it, not named, loses it. Closing a Community: the same. The counterfactual skips `unfileChannelWaves()` and sees the outsider read the wave (both cases) and the named member locked out;
  - a member's public wave outside a channel is 403 `SERVER_PUBLIC_STAFF_ONLY`, a server moderator's 201, a member's in a channel 201; widening a private wave is refused for a member and allowed for staff; a public wave moved out reads private and neither an outsider nor another member can open it;
  - `can_remove_pings` true for the Community moderator and the wave's creator, false for a member; a member cannot remove a ping (403), the moderator cannot remove the Community admin's (`OUTRANKED`) and can remove a member's; a custom role holding `content.moderate` at 150 is refused under a channel deny and allowed without it; nobody removes in a narrowed wave they cannot read, or from outside the Community;
  - the moderator edits a channel wave's event; the custom role and an outsider cannot;
  - the log: a member is 403; the removal names its moderator and the wave, with no ping id; a narrowed wave's title for the owner and not for the moderator; a grant names its person and role; a deleted channel reads as gone.
- Existing tests that had ordinary accounts create server-wide public waves now start them in a channel, or briefly make the account a moderator (`communities-routes`, `community-portal-access`, `federation-groups`, which also checks the refusal). `communities-routes` also checks that a deleted channel's public wave is private and closed to an outsider.
- Headless on dev at 390 px and 1280 px: Hoban's new-wave dialog has no *Everyone on this server*, Mal's has it; Zoe as Community moderator opens Hoban's channel wave, ⋮ on his ping offers only *Remove*, the dialog reads "Remove Hoban Washburne's ping? It goes for everyone.", and the ping goes; Mal opens ACTIVITY and reads "Zoe Washburne removed a ping in "Powers check"" and "Malcolm Reynolds deleted a role" for a role deleted before this release. No page wider than the screen, no console errors. Test waves deleted and Zoe's role taken away afterwards.

## [2.139.0] - 2026-11-06

The Community roles editor. Custom roles have existed on the server since v2.96.0, and limiting a channel (v2.136.0) and narrowing a wave (v2.134.0) are both chosen by role, but the app could only appoint admins and moderators: the only other roles were those "Make it a role" created in review, and nothing could rename, change or delete them. No migration.

### Added
- **COMMUNITY ROLES, under Manage Community → ROLES.** Lists the community's own roles with how many people hold each, its rank, and what it adds, in words ("Can also add people and make invite codes."). Anyone who can see the member list sees it.
  - **New role / Edit**: a name, a rank and what it lets them do. Rank is offered as *With members*, *Above members* or *Above moderators* (priority 100, 150, 250), only below your own, and says what it means: removing, banning and taking roles away reach only people ranked below. Capabilities are grouped (Community, People, Channels, Voice when voice channels are on), each marked when every member already has it, and greyed out when you don't hold it.
  - **People**: who holds a role, with *Take away* for those ranked below you.
  - **Delete** says what goes with it: how many people hold it, how many channels have rules for it, and how many waves are shown to it.
- **Each member's ⋮** offers *Give* and *Take away* for the community's own roles, under the same rules as the server: you give only a role ranked below you holding nothing you lack, and take one away only from someone ranked below you. Their roles are listed under their name.
- Built-in role names read *Owner*, *Admin*, *Moderator*, *Member* wherever roles are chosen (channel access, who can see a wave); the channel access editor's "no roles yet" points to ROLES.

### Changed
- **Editing a role checks only what changes.** The rule was that every capability in the new list must be one you hold, so an admin could not tick one box on a role the owner had given something admins lack: the list they sent back still contained it. Now adding or removing a power you lack is refused, and keeping one is not. Granting a role still requires holding everything in it.
- `GET /api/communities/:id/roles` gives each role's `holders`; role managers also get `channels` and `waves` (other members are not told how many narrowed waves exist). `GET /members?role=` lists one role's holders.
- Editing or deleting a role tells everyone holding it (`community_roles_changed`), so their app re-reads its channels and waves; only granting and revoking did.
- The moderator's description no longer says it "moderates content": nothing checks that capability yet.

### Fixed
- **A role name already in use answered 500** (the table's UNIQUE constraint). Names are now unique per Community whatever their case, built-ins included, and a clash is 409 `ROLE_NAME_TAKEN`: "Admin" beside the built-in "admin" would read as the same role.
- **Creating a role dropped what it could not use**: an unknown capability was silently left out and a non-integer priority became 100. Both are now refused (400), as editing has refused them since CORTEX-COMM-017.
- **Deleting a role left it in wave audiences.** `wave_audience` names roles without a foreign key (it also names people), so its rows outlived the role. They are deleted with it.

### Verified
- `npm test`: 697/697. New `community-roles-editor.test.cjs`:
  - a role is made with no powers; `cast`, `CAST `, `Admin` and `owner` beside it are 409; renaming onto `moderator` is 409; changing a role's own case is allowed;
  - unknown capabilities, a string for `permissions` and a string priority are 400, and nothing is created;
  - an admin makes a role at 250 with `voice.moderate`, not one at 300 or one with `community.delete`; a member makes none;
  - on a role holding `community.transfer`, an admin adds `member.invite` (200) but cannot remove `community.transfer` or add `community.delete` (403), can rename it, cannot raise it to 300, and cannot give it to anyone;
  - holders, channel rules and wave audiences are counted; a member sees `holders` but not `channels` or `waves`; `?role=` lists the one holder, and another Community's role id lists nobody;
  - deleting leaves no grants, channel rules or audience rows; built-in roles cannot be deleted.
- `communities-audit-closure.test.cjs` created its role with `wave.create`, which is not a capability and used to be dropped; it now uses `channel.create_wave`.
- Headless on dev at 390 px and 1280 px, as the owner: New role → "Cast & crew", Above members, *Add people and make invite codes* → listed as "1 person · above members / Can also add people and make invite codes." after *Give Cast & crew* from Hoban's ⋮, whose row then reads "Cast & crew" with *Take away*; People lists him; Delete says "The 1 person with it loses it."; no page wider than the screen, no console errors.

### Not changed
- `content.moderate`, `event.manage`, `audit.view` and `community.migrate` are not offered: nothing checks the first two yet, the audit log has no screen, and migration has no flow. A role holding them keeps them. Closing and handing over the community stay the owner's.
- Built-in roles still cannot be edited or deleted.

## [2.138.0] - 2026-11-02

Groups and travellers: the last part of wave-access phase 6. A group wave keeps its group when people on other servers join, and the wave's owner can see and remove them. Migrating (adds `wave_remote_members` and `remote_mutes`).

### Changed
- **A group wave keeps its group with people elsewhere in it.** Starting a wave with two or more others makes a group of its people here, even when some are on other servers; inviting travellers into a group wave keeps the group. (v2.137.0 turned it into a Verse-Wide wave, so its crew stopped mattering.) The group is its people here; people elsewhere are the wave's **travellers**.
- **The wave lists its travellers** (◇ TRAVELER, with their address) in the participants panel. Its server records them when their server accepts the invitation, and, for travellers who joined before v2.137.0 when nobody recorded them, when they post.
- **Removing a traveller.** The owner, a wave admin or a group admin presses REMOVE; their server takes them off its copy and says how many are left there. At none, the wave is no longer sent there, and that server's copy is deleted with everything cached of it.
- **Leaving a copy tells the wave's server**, which stops listing them; once nobody there is left, it stops sending the wave there. A copy nobody is in any more is deleted.
- **New wave with these people** includes the travellers (they are asked again), and works for a conversation with people elsewhere (it becomes a group of its people here). The new-wave dialog keeps travellers when a group is chosen; it used to drop them.
- People elsewhere join only a conversation kept to its people: inviting them into a wave everyone here can read is refused (409 `PUBLIC_WAVE`), as is starting a public or Community wave with them (409 `CROSS_SERVER`). Both used to turn the wave quietly into one only its participants could read.
- Settings changes (who may post, replies, reactions, the message timer) reach other servers for every wave sent there, not only Verse-Wide ones; Community checks treat any wave with people elsewhere as such.

### Security
- **On a copy, whoever accepted first was its owner here.** They could remove everyone else on their server from someone else's conversation, and could not leave it themselves ("Wave creator cannot leave"). On a copy, people now only leave; removing is the wave owner's, on the wave's server.
- **Only the server a copy came from can remove people from it** (the copy is found by sender and wave id). A server can report only its own people leaving.
- **Muting someone on another server is saved.** Like blocks before v2.137.0, `mutes` references local accounts only, so it failed its foreign key; mutes now live in `remote_mutes` and count wherever mute lists are read, including the data export.

### Verified
- `npm test`: 690/690. New `federation-groups.test.cjs` plays two other servers:
  - a wave started with bob, dave and zed@near is a group wave sent from here; bob reads it through the group; zed is invited;
  - zed's server accepting lists him by name, and a settings change reaches his server; yan, who posts without having been recorded, is listed;
  - a server outside the wave saying yan left changes nothing; his own server saying so removes him;
  - bob cannot remove zed (403); alice can: his server is asked, he is no longer listed, and with nobody there left that server gets no more pings and may not fetch the history (403);
  - inviting travellers into a public wave or starting one with them is refused; a conversation with someone elsewhere becomes a group of its people here, still sent from here;
  - on a copy, the first to accept cannot remove bob (403) and can leave; the wave's server is told (`alice:0`), and the empty copy is deleted;
  - another server cannot remove bob from a copy (404); the wave's server can (`remaining: 1`);
  - muting carol@peer is saved and listed.
- Counterfactuals: finding the copy by wave id alone, another server removes bob; without the copy rule, whoever accepted first removes the others. (A third, for the partner check on `wave_member_left`, could not fail: the list is kept per server, so a server can only ever strike its own people. The check stays as a second line; the test asserts the outcome.)
- Headless on dev at 390 px: the participants panel lists a traveller (◇ TRAVELER, @river@qa.farhold.com) with REMOVE; against QA (v2.137.0) REMOVE answers "qa.farhold.com needs to update Cortex before people can be removed there".

### Not changed
- A copy on another server does not know its wave's travellers from third servers; it shows them as they post.
- Wave roles (owner, admin, moderator) still do not travel to other servers.

## [2.137.0] - 2026-11-02

People on other servers are asked before they join a conversation, and blocks work across servers. Wave-access phase 6, second part. Migrating (adds `remote_wave_invitations`, `federated_wave_invitations`, `remote_blocks`).

### Changed
- **Travellers are asked.** Inviting someone on another server (*Invite travelers*, or starting a wave with `@handle@server`) used to put them straight in: their server made a copy, added them, and the wave's server started sending it there. Now:
  - the wave's server records who it asked (`remote_wave_invitations`) and sends a signed invitation saying who is asking;
  - their own server puts the question in their INVITATIONS box ("From qa.farhold.com (@inara@qa.farhold.com) · 3 in it") and holds nothing of the conversation; pings for it are dropped;
  - **Accept** answers the wave's server first (`POST /api/federation/wave-invitations/answer`). Only once it agrees is the copy made, the person added and the history fetched;
  - **Decline** tells it no, never whether it was also a block. A withdrawn invitation disappears from their box; an expired or deleted one says so when accepted (410), and one from a server still on an older version says that server needs to update (409 `ORIGIN_OUTDATED`).
- **The wave shows who elsewhere it is waiting on** (`@yan@near.example`, INVITED), and the inviter or owner can withdraw it; their server is told.
- **Inviting travellers into a crew wave no longer drops its crew.** Becoming Verse-Wide cleared the wave's crew, so every crew member without a participant row lost it. The crew's members are now named first.

### Security
- **A paired server could not be told no.** Being paired is not being invited: the wave's server honours an answer only for a question it put to that person on that server, and adds a server to the wave (`wave_federation`, which decides who gets its pings and may fetch its history) only on acceptance. It used to add the server the moment it sent the invitation.
- **Blocks are honoured across servers.** The inviter's server refuses to ask someone the inviter blocked; the invitee's server declines an invitation from someone they blocked. A block of someone on another server is now saved: `blocks` references local accounts only, so it failed its foreign key and nothing was stored (the button said it worked). They live in `remote_blocks`, by address, and count wherever block lists are read (`db.blockedIdsFor()`), including the data export.

### Fixed
- **The Invite travelers dialog never worked.** It encoded its request twice and read the reply as a raw response, so every invitation showed "Failed to invite travelers". It now sends properly, reports who was asked, and shows the server's own error. Its title said "Broadcast to the Verse"; it now says *Invite travelers*. At phone width its ADD button ran past the edge.

### Verified
- `npm test`: 678/678. New `federation-consent.test.cjs` plays three other servers against a real instance:
  - an invitation from another server is a question and makes no copy; a ping for it before acceptance is dropped;
  - accepting answers that server (`origin-chat:alice:true`), makes the wave, fetches its history; another account still gets 403;
  - bob's block of carol@peer is saved and listed, and her invitation is declined (`bob:false`) without asking him;
  - decline and block answers no and keeps nothing; withdrawn and gone invitations go away;
  - sending: the invited server gets the invitation with the inviter and no pings until it answers, and may not fetch the history (403); a server claiming someone accepted who was never asked gets 404 and no history; once zed accepts, his server gets the next ping and the history, and a second answer is 404;
  - withdrawing tells their server; someone alice blocked on another server is refused and never sent anything.
- Counterfactuals: without the invitation check, a paired server nobody invited joins and reads the history (200/200); without the block check, someone who blocked the inviter is still asked.
- `federation-audience.test.cjs` updated: invitations are accepted before a copy exists.
- Headless on dev at 390 px: the invitation from another server shows in the INVITATIONS box; ACCEPT against QA (still on v2.136.1) answers "qa.farhold.com needs to update Cortex before this can be accepted"; the Invite travelers dialog fits and shows the server's error for a server that is not allied.

### Not changed
- Groups for waves with people on other servers (the last part of phase 6) are still to come. A Verse-Wide wave's people are its participants, here and on each server.
- Invitations from other servers are always asked; "accept invitations from my contacts automatically" applies to people on this server only.

## [2.136.1] - 2026-11-02

**[SECURITY]** Who may read a Verse-Wide wave. Wave-access phase 6 starts here, with the leak it found. Migrating (adds `waves.federation_audience`).

### Security
- **A conversation shared with one person on another server was readable by everyone on that server.** "Verse-Wide" meant two things. One was a broadcast, sent to every allied server for everyone there (Cortex Updates). The other was a conversation someone invited a person on another server into (*Invite travelers*). The receiving server could not tell them apart and let every account read every federated copy (`canAccessWave*` and both wave lists treated any `federation_state = 'participant'` wave as everyone's). So inviting @alice@pmp into a private conversation shared it with every account on PMP.
- **The sending server widened them too.** Changing a Verse-Wide wave's announcement settings or message timer, or re-broadcasting it, sent it as a broadcast to *every* allied server, including servers none of its people were on. Once there, the copy was everyone's.

### Changed
- Every Verse-Wide wave records its audience (`federation_audience`):
  - `'everyone'` is a broadcast: every account here and on every allied server may read it, on its home server too (before, only its participants could there, which is likely why a farhold account could not see Cortex Updates while every PMP account could);
  - `'people'` is only its participants, on every server.
- **Only an instance admin broadcasts.** Wave settings → THE VERSE → *Broadcast to allied ports* / *Stop broadcasting* (`POST /api/waves/:id/broadcast { everyone }`, admins only, 403 `BROADCAST_ADMIN_ONLY`); switching a wave's privacy to Verse-Wide is admin-only for the same reason. v2.135.0 had removed that choice from the settings without replacing it.
- A conversation is sent only to the servers its people are on (`broadcastWaveToAlliedNodes`); the payload carries `audience`. A receiving server makes no copy from a `'people'` update for a conversation nobody there is in, and follows the origin when it broadcasts a wave or stops. A sender from before v2.136.1 says nothing, which still means a broadcast.
- The settings button that opened the invite dialog said "Broadcast to the Verse"; it now says *Invite travelers from other ports*. The labels say *Verse-Wide* only for a broadcast ("Everyone here and on every allied port"); a conversation with travellers is *People* ("Only the people in it, here and on other ports").

### Migration
- Existing Verse-Wide waves are sorted at boot, and on every boot for any without an audience. A copy made by a broadcast has an id starting `wave-` and a local admin as its owner: `'everyone'`. Everything else is `'people'`: copies made by an invitation (a bare id), and every wave sent *from* this server. Making one a broadcast again is an admin's explicit choice. **Cortex Updates on farhold will be `'people'`: an admin turns it back into a broadcast under its settings.** Copies already on other servers follow on that broadcast.

### Verified
- `npm test`: 665/665. New `federation-audience.test.cjs` plays a signed peer and two allied servers:
  - copies from before are sorted (an invitation's copy refused to an uninvited account, a broadcast's read);
  - an invitation for alice is hers alone (bob: 403, and not listed);
  - a broadcast is everyone's, a `'people'` update makes no copy, and the origin can take a broadcast back;
  - a member cannot broadcast (`BROADCAST_ADMIN_ONLY`), and a settings change reaches only the invited server, as `people`;
  - an admin's broadcast reaches the other server as `everyone` and is readable at home.
- Two counterfactuals: with the old read rule, the uninvited account reads the private conversation; with the old targets, a settings change reaches the uninvited server.
- Headless on dev: Wave settings → THE VERSE shows *Invite travelers from other ports* and, for an admin, *Broadcast to allied ports* with its explanation.

## [2.136.0] - 2026-11-02

Portal waves are honest about being public inside Communities, and a channel can be limited to chosen roles from the app. No migration.

### Added
- **Limit who can see a channel.** Manage Community → CHANNELS → **Access**: *Everyone in the community* or *Only these roles* (plus owners and admins, who see every channel). The server has had restricted channels since v2.103.3 (`visibility: 'restricted'`, admitting roles allowed `channel.view`, and anyone who manages channels), but nothing in the app could set them, so no channel could be limited. The editor changes only `channel.view` on each role's override and keeps any other allow or deny; it lets roles in before restricting, so members are not locked out for a moment. A limited channel is marked LIMITED in the list. Everyone in the Community refreshes their channels and waves live when a channel's visibility or a role's access changes (`community_roles_changed`), where before they kept seeing it until they reloaded.

### Changed
- **A portal wave may not be made to look less than public.** The public portal shows a wave to anyone on the internet, whatever its privacy, while a Community says who can see it. Now:
  - a portal wave may be filed only into an open channel of a public Community, and *Who can see this* says "Also published on the public portal" to everyone who opens it;
  - narrowing it, making it a role in review, filing it into a private or unlisted Community or a limited channel, limiting its channel and making its Community private or unlisted are all refused (409 `ON_PORTAL`: remove it from the portal first);
  - the portal refuses a wave that is narrowed, or in a private or unlisted Community or a limited channel (409 `NOT_PUBLIC_IN_COMMUNITY`).

  Waves already on the portal are not changed; *Who can see this* now says they are on it.

### Verified
- `npm test`: 657/657. New `community-portal-access.test.cjs`: the portal wave files into a public Community and says so to members too; every way of hiding it is refused; the portal refuses a wave in a private Community; a channel limited to a role admits its role holder and the owner, not another member, and lists itself only to them; opened again, the member reads it. Counterfactual: without the check, the portal wave files into a private Community.
- Headless on dev at 390 px: Manage Community → CHANNELS → Access shows the two choices and the roles (moderator, member; owner and admin left out); buttons wrap under a long channel name.

## [2.135.1] - 2026-11-02

Deciding a Community wave in review, from the wave itself (Jared: inviting a wave's people meant leaving the wave, and how to make it a role was not obvious). No migration.

### Added
- **Invite them to join**, a third review choice: the people in the wave who can't see its channel are invited to the Community, and the wave keeps waiting with its old access. Once all of them have joined, it is narrowed to its people (a crew wave to its crew) by itself, as the v2.134.0 migration would have, with nothing more to decide. `POST /api/communities/:id/waves/:waveId/review` takes `action: 'invite'`; it invites nobody twice and answers `{ outside, invited, waiting }`.
- **Review from the wave.** For the Community's owners and admins, *Who can see this* on a wave in review explains the three choices and offers them: INVITE THEM TO JOIN, MAKE IT A ROLE, MOVE IT OUT. `GET /api/waves/:id/audience` carries `review: { kind, people, outsiders, invited }` for them only. Manage Community → WAVES TO REVIEW uses the same component and shows how many are already invited.
- **File it and invite them.** Moving a wave into a Community channel was refused whenever someone in it couldn't see the channel (v2.130.0), which on farhold is most waves. The Community's owners and admins are now asked instead: file it anyway and invite the people outside to join. A wave that isn't public goes in under review and keeps its people until they have all joined, then settles; a public wave is the channel's at once, and they see it once they join. `PUT /api/communities/:id/channels/:channelId/waves/:waveId` takes `{ inviteOutsiders: true }`; the 409 `OUTSIDERS_IN_WAVE` now says `canInvite` and `waitsForThem`. Members are still refused, and so is a wave with people on other servers.
- On a phone the header badge of a wave in review says **Review** (other badges stay a dot), and tapping it opens those choices.

### Fixed
- **Error messages from the server never reached the screen** in moving a wave to a channel, Manage Community, joining or creating a Community, and stage moves: they read `err.error`, which the app's API errors don't have (the message is in `err.data.error`), so every refusal said only "Could not move that wave" and the like. Jared saw exactly that moving waves into his Community. All 22 now show the server's reason.

### Changed
- Accepting a Community invitation settles any wave in review in that Community whose people can now all see their channel (`db.settleReviewWaves`, sharing `narrowIfAllInside` with the migration).

### Verified
- `npm test`: 651/651. The review test adds a crew wave in review, invited by an admin (a member gets 403; a second invite invites nobody; nothing changes before the answer; only the admin's view carries `review`), then settled when the person outside accepts (narrowed to its crew; a member outside it gets 403).
- Headless on dev at 390 px: the review wave's header reads Review; tapping it shows the explanation and the three buttons. Moving a wave with someone outside into a channel from ⋮ asks, then reports "Moved to #General. 1 invited to join. It waits for review until they join."
- The review test also files a wave with someone outside: a member gets 409 without the choice (and with `inviteOutsiders` too); the owner is offered it, files it under review, nobody gains or loses it, and it settles once they join.

## [2.135.0] - 2026-10-30

Wave-access phase 5, the clean-up: categories are called folders, and waves are labelled by who can see them instead of by a privacy level. No migration; the API is unchanged.

### Changed
- **Categories are Folders.** The wave list, the rail and the manager all say it: "Manage Folders", "NOT IN A FOLDER" (was UNCATEGORIZED), and a "MOVE TO FOLDER" heading in a wave's ⋮ menu, so folders no longer sit unlabelled beside Community channels. The folder routes' error messages say folder too. The API keeps its `/wave-categories` paths and `category` fields, so older apps keep working. Deleting a folder now says the waves in it stay in your list (it said "Jettison", and that they would "go uncategorized").
- **The new-wave dialog asks who can see it.** Two choices, *People* (pick people one by one, or a whole crew) and *Everyone on this server*, replace the four privacy levels. *Verse-Wide* is no longer something to pick: a wave with someone from another server is federated because of who is in it, which the server already decided (it forced `crossServer` whenever federated people were added). Picking a crew clears people picked one by one, and the other way round, since a crew wave's people are its crew.
- **Wave settings** say WHO CAN SEE IT, offer People, a whole crew or Everyone on this server, and describe a federated wave instead of offering to switch it.
- **Waves are labelled by audience.** The header badge, the list dot and the focus and thread views read `waveAudience(wave)`: People, Crew, Verse-Wide, Everyone, and, in a Community channel, **Channel**, **Narrowed** or **Review**. Before, a wave open to its channel was labelled "Public", which since v2.128.0 has not meant the whole server. In a Community the badge is a button that opens *Who can see this*.

### CI
- **The dependency audit can excuse an advisory, in writing and only until a review date.** Two moderate advisories were published on 2026-10-30, minimatch < 11.0.1 (GHSA-g3hv-75wg-m249, a pattern DoS) and glob 9–14.0.1 (GHSA-3g3m-2fjr-6pw4, an aborted glob keeps walking). Each is fixed only in a new major version. They reach us through rimraf/glob under firebase-admin (google-gax) on the server and through electron-builder and the Capacitor CLI on the client. Nothing there matches a pattern or walks a path a user chose, and npm's suggested fix downgrades those packages by years. `tools/audit-gate.mjs` runs `npm audit --omit=dev` as before and fails on anything moderate or worse, except advisories listed with a reason and a date. Both are excused until 2026-11-30; on that date they fail again unless upstream has moved or someone decides again. Its first run proved the gate: with only minimatch listed, it failed on glob.

### Fixed
- A Community channel in a wave's ⋮ menu said filing a wave there "does not change who can read it". Since v2.128.0 it does: everyone who can see the channel can see the wave. The hint now says so.

### Verified
- `npm test`: 650/650.
- Headless on dev, at phone (390 px) and desktop width:
  - the list shows NOT IN A FOLDER and a folder's empty text;
  - the new-wave dialog shows WHO CAN SEE IT with People / Everyone on this server, contacts, OR A WHOLE CREW and travellers; picking a crew highlights it;
  - channel waves' badges read Channel, Narrowed and Review with their descriptions, and tapping the badge opens Who can see this.

## [2.134.0] - 2026-10-30

Wave-access phase 4: inside a Community, a conversation is open to its channel or narrowed to chosen people and roles, Discord-style, and the conversations that had people outside their channel wait for the owner's decision. Migrating release.

### Added
- **Who can see this** (wave ⋮, for a wave in a Community channel). Everyone sees who can: the channel, or the people and roles it is narrowed to, "and the community's owners and admins". Owners and admins change it: open to the channel, or only chosen people and Community roles. Roles are live: someone given the role later sees it, someone who loses it does not. The picker lists only members who can see the channel (`GET /api/communities/:id/members?channel=` marks them) and the Community's roles; the server refuses anyone else with one answer whether or not they exist. Narrowing takes the wave away from everyone else at once (`removed_from_wave`).
- **Review** (Manage Community → WAVES TO REVIEW): each wave waiting for a decision has MOVE IT OUT (it leaves the Community; nobody gains or loses access) and MAKE IT A ROLE (a crew becomes a new Community role, copied and granted to its members who can see the channel; a hand-picked wave keeps its people who can see the channel). "Invite the people outside to join the community" is on by default; without it they lose the wave and are told it now belongs to a Community they are not in. A wave waiting shows REVIEW in the list. `POST /api/communities/:id/waves/:waveId/review`.
- **Community invitations**, from a review: they appear in the invitations box at the top of the list (JOIN, DECLINE, DECLINE & BLOCK). Joining makes the person a member with the role, so they keep the wave. A membership in state `invited`; declining leaves no trace for someone who was never a member.

### Changed
- **Owners and admins only narrow.** A member can no longer start, or file into a channel, a wave only some people see (403 `NARROWING_NOT_ALLOWED`); the new-wave dialog in a channel has no privacy choice and says why. For a private conversation, a member starts one outside the Community (decision #2, confirmed by Jared: owners and admins see narrowed waves, as Discord administrators see every channel).
- **Participant rows never count in a Community channel.** They did for private and crew waves filed in channels; now the wave's audience decides, everywhere (`db.channelWaveVisible()`): reads, both wave lists, search, the video feed, live updates, push, `@everyone` and the attachment gate.
- Filing a private wave names its people as it arrives (`db.setWaveChannel`), so nobody in it loses it. Taking a narrowed wave out keeps its named people who could see it and drops every other participant row, including those of admins who only opened it.
- Wave settings no longer change the privacy, or the crew, of a Community channel wave (409 `USE_AUDIENCE`): that is Who can see this. A Community channel wave cannot be made Verse-Wide (409 `IN_COMMUNITY`).
- `@everyone`, live updates and push reach a narrowed wave's whole audience, participant row or not, and nobody else.
- Becoming or stopping being a role holder re-reads the wave list (`community_roles_changed`), since roles now decide which narrowed waves someone sees.

### Migration
- `waves.review_state` and `wave_audience (wave_id, kind 'user'|'role', ref_id)`. Once, at the first boot: every non-public wave in a Community channel whose people (participants and creator, or its crew) can all see the channel is narrowed (a private wave to its people by name, a crew wave to its crew); one that includes anyone who cannot is marked `needs_review` and keeps exactly the access it had. Dev: 1 narrowed, 2 to review.

### Security
- The visibility memo is now keyed by person as well as channel, so sharing one across people is safe (the CORTEX-COMM-027 class cannot recur through it). The COMM-027 counterfactual now also restores the old key.
- `assertNeverGrantsWaveAccess` stays: Community membership alone still grants no wave. Its comment now names `db.channelWaveVisible()` as the one place where a wave's audience (which can be a Community role) decides.

### Verified
- `tests/community-wave-audience.test.cjs` (14 checks, real server): only owners and admins narrow; outsiders and non-existent accounts refused alike; a narrowed wave admits its named people, role holders, owner and admins, not a member who posted in it while it was open, not other members; both list modes; `@everyone`; roles live; adding and leaving; widening; moving out; the migration on pre-v2.134 data (3 to review); review keeps old access; Make it a role with and without invitations; Move it out; the invitation accepted gives the wave back; a channel crew wave's crew cannot be swapped. Counterfactuals: with participant rows counting again, the member who posted keeps the narrowed wave and the role means nothing; without the unfiling clean-up, the admin who looked in keeps the wave outside the Community.
- Existing tests that encoded the old rules were updated where the rule deliberately changed (members filing private waves, the owner not seeing a filed private wave, outsiders kept in channel waves); `community-wave-report.test.cjs` now builds its outsider waves as pre-v2.134 data and runs the real migration. Full suite 650/650.
- Headless at phone width on dev after migrating its database (backup taken first): the REVIEW marker beside a waiting wave, Who can see this for the owner (editable) and for a named member (read-only), the review confirm step with the invitation option, and the channel new-wave dialog.

## [2.133.1] - 2026-10-30

### Security
- **CORTEX-COMM-027: `@everyone` in a restricted channel could reach the whole Community.** v2.133.0's `everyoneMentionIds()` checked each member against the channel but shared one memo across all of them, and that memo is keyed by channel and meant for one person. Every member got the first member's answer: whenever the alphabetically first member could see a restricted channel, `@everyone` in it notified every member, with a preview of the message. Each member is now asked separately. `tests/everyone-mention.test.cjs` now has its author sort first, and a counterfactual shares the memo again and sees someone outside the restricted channel notified. Found while extending the same function for wave-access phase 4; the v2.133.0 test passed only because of how its names sorted.

## [2.133.0] - 2026-10-30

Video links play in the wave. YouTube already did; TikTok was only a card that opened TikTok, and most other providers were plain links. And `@everyone` in a Community reaches the Community.

### Changed
- **`@everyone` in a Community channel reaches every member who can see the channel** (`everyoneMentionIds()`). It reached the wave's participant rows, and a member becomes a participant only by opening or posting in the wave, so it missed everyone who had not been in that wave yet. It still never reaches a member kept out of a restricted channel (the notification carries a preview of the message), anyone outside the Community, someone who has blocked the author or been blocked by them, or the rest of the node.
- Away from Communities, `@everyone` reaches everyone the wave admits (`waveMemberIds()`): a crew wave now reaches its whole crew, not only those who had opened it. A private wave filed in a channel is still only its own people, and a public wave outside a Community still reaches only its participants.
- Verified by `tests/everyone-mention.test.cjs`: a member who never opened the wave is reached; a blocker, an outsider, the rest of the node and anyone outside a restricted channel are not; a crew member who never opened the crew wave is reached. The counterfactual puts the participant rows back and the first and last are missed again.

### Added
- **TikTok plays in place.** The card that left the app is gone. TikTok's iframe player (`tiktok.com/player/v1/<id>`) replaces it, in an upright box. The old card existed because TikTok's `embed.js` rewrote the page and could not live inside React; the iframe player has no such problem. Short links (`vm.tiktok.com`, `vt.tiktok.com`, `tiktok.com/t/…`) do not say which video they are, so the server asks TikTok's oEmbed for the video number (`embed_product_id`), or failing that follows the short link's redirect once.
- **Instagram** posts and reels (`/p/`, `/reel/`, `/reels/`, `/tv/`) through Instagram's `/embed/` frame.
- **Facebook** videos, watch links, reels, `fb.watch` and share links through Facebook's video plugin.
- **Twitch** videos, clips and channels. Twitch refuses to play unless told the framing site's host (`parent=`), which the client fills in from the page.
- **Dailymotion**, **Streamable** and **Rumble.** A Rumble page's address is not its player's, so the server takes the player from Rumble's oEmbed.
- **Upright video gets an upright box:** TikTok, Instagram, Facebook reels and YouTube Shorts. All players now keep their shape at any width; they were a fixed 315 px high, which letterboxed on a phone.

### Security
- The oEmbed proxy (`GET /api/embeds/oembed`) now returns `playerUrl`, and the client puts it straight into an iframe, so it is accepted only if it is the provider's own player (`OEMBED_PLAYERS`: `tiktok.com/player/v1/<digits>`, `rumble.com/embed/<id>`). A TikTok short link is re-requested on TikTok's own host from the captured code, never fetched as given.
- The new providers' link patterns are anchored to their host. The old ones match anywhere in a link, so `https://example.com/?u=https://www.tiktok.com/@a/video/1` counted as TikTok.
- `frame-src` lists the new player hosts.

### Verified
- `tests/video-embeds.test.cjs` (7 tests): each provider's player address, Twitch's `parent`, short links waiting for the server, Shorts upright, links that only mention a provider refused, and the server's player check (a foreign host, a look-alike host, `javascript:` and a non-numeric TikTok id all refused).
- Headless at phone width on dev, with real posts: a NASA TikTok loaded and **played** in the wave (the frame changed and the play button went away); an Instagram post, a Rumble video (player taken from oEmbed), a Facebook video and an upright YouTube Short all loaded. TikTok's oEmbed no longer gives a title or picture, so a TikTok card shows only the logo until it is tapped. An Instagram reel and Twitch were not tried with real posts.

## [2.132.0] - 2026-10-29

Phase 3 of the wave-access redesign (docs/wave-access/01-design.md): groups that make themselves. Starting a conversation with a few people no longer means making a crew first.

### Added

- **A wave started with two or more other people gets a group of its own** (outside Communities, on this server). Everyone is still asked first; accepting the invitation joins the group. The new-wave dialog says so when two or more people are picked.
- **Group names follow their people** until someone renames it: "Mal & Zoe", "Mal, Zoe & Wash", past four "Mal, Zoe, Wash +3", including people invited and not yet answered. The name is worked out whenever it is shown and **not stored**, so the server does not keep who-is-with-whom in plain text beside the encrypted membership (`crews.auto_named`).
- **Anyone in a group may rename it** (People → Crews → RENAME), and USE NAMES hands the name back to its people. The description stays with its admins.
- **A one-to-one conversation becomes a group when a third person is added.** The two already in it are not asked again. Private waves that already had three or more people stay as they are (Jared, 2026-10-29: leave existing waves; only conversations of three or more become groups).
- **A group shared by several waves asks** when someone is added or removed: **This wave only** (the wave moves into a group of its own with everyone already in it; nobody is asked again) or **The whole group** (invited to, or removed from, every wave of it). An invitation to a group of several waves says so on its card.
- **New wave with these people** in a wave's ⋮ menu, and **+ NEW WAVE** on a group: a new conversation with the same group, nobody asked again. From a private wave it first makes its people a group; nobody gains or loses access to that wave.
- `POST /api/waves/:id/group`; `scope` on adding and removing; `group` on wave responses; `autoNamed` and `waveCount` on groups (docs/API.md).

### Fixed

- **Removing someone from a crew wave did not remove them.** It deleted their participant row, but a crew wave is open to its whole crew, so they could still open it. Removing or leaving a group wave now acts on the group (or splits the wave off without them). Counterfactual test.
- Removing someone from a crew now also clears them from the crew's waves in the participation cache, so live updates stop reaching them.
- A group's members who had never opened one of its waves could not add people to it.

### Unchanged

- Waves with people on other servers (phase 6), Community waves, and public waves. "Crew" stays the Firefly word for a group (instance terminology).

### Database

- `crews.auto_named` (0 for every existing crew). Migrating: back up first.

### Verified

- `tests/self-forming-groups.test.cjs` against a disposable server: a three-person wave makes a group named after its people with both still asked; accepting joins it; a one-to-one stays direct and becomes a group on the third person without asking the second again; a new wave with the group asks nobody; a shared group answers 409 until told which; the whole group reaches both waves; this wave only splits it off and keeps everyone in; removal takes someone out of the group; any member renames, clearing hands the name back, the description stays with admins. The counterfactual restores row-only removal and sees the removed person still open the wave. Full suite 622 pass.
- Headless on dev at 390 px: the new-wave dialog's hint, a wave created there becoming a group named "Malcolm Reynolds, Zoe Washburne & Hoban Washburne", the ⋮ menu's "New wave with these people", and the this-wave-or-whole-group dialog when inviting Kaylee into a group of two waves (choosing this wave only moved the wave into a new group; the other kept the old one).

## [2.131.2] - 2026-10-29

### Fixed

- **A Community logo (or a profile picture) could not be set from a phone photo.** Reported by Jared: no icon could be added to PMP Board on PMP. Logos and avatars were capped at 2 MB, and the app refused a larger file before sending it, so nothing reached the server or its logs; PMP Board's audit log has no logo ever set, and its owner is the account that tried. An ordinary phone photo is 3 to 6 MB. Both are re-encoded to 256×256 on the server, so the original's size costs only the upload: the limit is now 10 MB, the same as pictures in messages, in the app and on the server. The logo hint now says which formats and how large.

### Verified

- `tests/community-manager.test.cjs` uploads a 4 MB 2400×1800 JPEG as a logo (stored as a 256×256 WebP) and is refused for an 11 MB file.

## [2.131.1] - 2026-10-29

### Fixed

- **A Community's ⋮ menu gave the wave list scroll bars.** Reported by Jared: the menu on the last Community in the home list opened under the list and the panel grew scroll bars on two sides. Every menu in the wave list (a wave's ⋮, a Community's ⋮, the list's + and ⋮, a panel's ⋮, a category's ⋮) was `position: absolute` under its button inside the scrolling list, so near the bottom it stretched what the list could scroll and was cut off by it. They now share `FloatingMenu` (`components/ui/FloatingMenu.jsx`), rendered into the page body at fixed coordinates: it takes no room in the list, opens upward when there is no room below, stays inside the window, and closes on Escape, a scroll or a resize.

### Verified

- Headless on dev at 1280 and 390 px: the last Community's ⋮ opens a menu that is inside the window and on top, no element gains scroll, and Manage Community opens from it. The same check against the v2.131.0 build reproduced the bug (opening the menu created a 289×221 scrolling box). `tests/floating-menu.test.cjs` pins the shared menu. Full suite 614 pass.

## [2.131.0] - 2026-10-29

Phase 2 of the wave-access redesign (docs/wave-access/01-design.md): the Community wave report. Before any Community switches to "only people who can see the channel", its owner will decide each filed wave whose people include someone who cannot see it. This measures how many there are, in the app, rather than by querying production by hand.

### Added

- **Manage Community → WAVES TO REVIEW** (owners and admins, `community.manage`): each filed wave whose people include someone who cannot see its channel, with its channel, its kind (private, crew, across servers) and "N of M can't see #channel". The title, and the crew's name, are shown only if you can open the wave yourself; filing a wave lists it in a channel, it does not make it readable. Nothing changes for anyone: the section says so.
- **Settings → ADMINISTRATION → COMMUNITY WAVES** (node admins): per Community, how many waves to review, how many of them are crew waves, how many people are outside and how many non-public waves are filed. Numbers only: a node admin is not a member of these Communities, so no titles and no names.
- Nobody is told who the people outside are, in either view: who is in a crew or a private wave is not the Community's to learn.
- `GET /api/communities/:id/wave-report` and `GET /api/admin/communities/wave-report` (docs/API.md).

### Fixed

- **A new crew member was refused crew actions until the server restarted.** Accepting a crew invitation wrote `crew_members` only; the encrypted membership and its in-memory cache, which the crew's own routes check, never heard of it. The member could see the crew's waves but was refused inviting others, listing invitations sent and starting a crew wave. Accepting now updates both. Deleting a crew also clears its encrypted membership, which it used to leave behind. `tests/crew-cache.test.cjs`, with a counterfactual that drops the update and sees the refusal return.

### Security

- **Crews were a way into Community channel waves** (CORTEX-COMM-026). v2.130.0 refused outsiders when adding or filing, but filing counted only participant rows, so a crew wave whose crew included an outsider could still be filed into a channel; and joining a crew joins its waves, so accepting an invitation to a crew whose wave was already filed reached that wave. Filing now counts the whole crew, and a crew invitation, a crew admin's add and the acceptance itself are refused when the crew has a wave filed in a channel the person cannot see. People already in such crews keep their access until the owner reviews the wave.

### Verified

- `tests/community-wave-report.test.cjs` against a disposable server: an owner's report lists a private wave someone left the Community from, a crew wave whose crew member left, and a wave the owner is not in (counted, title hidden), and not a members-only wave; totals 3 waves, 2 people; no outsider id or handle in either report; a member gets 403 and a stranger 404; the node admin's report has the same numbers and no titles; a crew wave with an outsider cannot be filed; a crew invitation answered after the filing, a new invitation and an admin's add are all refused. The counterfactual puts the v2.130.0 crew handling back and sees the filing succeed, the report miss the crew wave and the late joiner open it. Full suite 612 pass.
- Headless on dev at 390 px: mal (owner of Test Private Community and node admin) sees two waves to review, one titled and one "A wave you are not in", and the node-admin section shows the Community with 2 to review and 1 person outside; no horizontal scroll, no page errors.

### Docs

- README brought from v2.117.0 to v2.130.0: invitations before being added, the one home list and rail, hand-kept order, expiring pings, pages that survive deploys, Community voice channels, management and members-only public waves, shared account invitations, crawl temperature units, the wave-invitation endpoints, and the privacy levels as they now behave.
- OUTSTANDING-FEATURES.md: completed table through v2.130.0; wave-access phases 2–6 listed as near-term.
- docs/PRIVACY.md (v2.130.0+): declining, blocking and auto-accept for wave invitations, and why Communities have none. docs/communities/README.md no longer says no code has been written; voice channels and the two-panel layout marked built. HIGH-AVAILABILITY.md: the standby carries every release. CLAUDE.md: phase 1 of docs/wave-access shipped.

## [2.130.0] - 2026-10-29

Phase 1 of the wave-access redesign (docs/wave-access/01-design.md): being put into a conversation is asked first.

### Security and privacy

- **People were put into waves without being asked, and blocks were not checked.** Creating a wave with people, or adding someone later, made them a participant on the spot. Neither path checked blocks, so someone who had blocked you could still be put into your wave; only contact requests and crew invitations checked. Jared's original rule is that permission must be asked.
  - **Outside Communities, adding someone now sends an invitation.** They see who invited them, the title and who is already in it, and nothing of the conversation, until they choose **Accept**, **Decline** or **Decline & block**. Invitations wait in a new INVITATIONS section at the top of the wave list, with a notification and a push. Pending people show as INVITED in the wave, and the inviter or the owner can withdraw. Invitations expire after 30 days and are rate limited.
  - **Blocks are honoured in both directions** when creating, adding, accepting and auto-accepting. Refusals read the same whatever the reason.
  - **Accept invitations from my contacts automatically:** a new setting under Settings → Privacy & Safety → Invitations, off by default.
- **Inside a Community, only people who can see the channel can be put into its waves** (Jared: "you shouldn't be able to add a user to a wave in a community that they are not a member of"). Members are added directly, since joining the Community was their consent; anyone else is refused. Filing a wave into a channel is refused while anyone in it cannot see the channel (it says how many, not who). Existing waves with outsiders keep their people until the owner reviews them in a later phase.
- **Other back doors closed:** appointing someone wave staff no longer joins a person who could not see the wave; a crew admin's direct add now sends a crew invitation.
- **Pending invitations only are stored.** The row is deleted on accept, decline, withdraw or expiry; an accepted invitation becomes ordinary (encrypted) participation. The design had proposed an encrypted table; keeping no history protects who-invited-whom more simply. docs/PRIVACY.md says so.
- **Encrypted waves** keep working: the inviter's client still wraps the wave key for the invitee, and the server releases it only once they can open the wave.
- **Unchanged here:** invitations from other servers (phase 6), and the public conversation started by replying to a profile video.

### Verified

- `tests/wave-invitations.test.cjs` against a disposable server: invite on create and on add; nothing readable before accepting and no content in the invitation; accept; decline-and-block stops the next invitation; someone who blocked the creator is never invited; withdraw; auto-accept only when on; Community members added and outsiders refused, including by filing; staff appointment and crew direct-add closed. The counterfactual strips the consent step from a copy and sees a blocked person and an outsider go straight in. Six older suites updated to accept their invitations (and COMM-014 builds its outsider-in-a-channel wave the way such waves exist now). Full suite 601 pass.
- Headless on dev at 390 px: zoe sees the invitation at the top of her list, accepts, and the wave opens; mal sees zoe as a participant and wash as invited. The migration created `wave_invitations` on dev after a verified backup.

## [2.129.0] - 2026-10-29

Collapsing the wave list on desktop folds it to the rail instead of hiding it.

### Changed

- **◀ (and Ctrl+B) collapse the list to the rail.** Collapsing used to fold the list away completely, leaving only the thin ▶ handle, so getting to another Community or wave meant expanding it again first. Jared asked for it to drop to the rail instead. The rail (v2.125.0) now shows whenever the list is collapsed, as well as beside an open Community or category panel.
- **On a collapsed rail:** a Community or category tile opens the list again with that panel; ⌂ opens it again at the home list; a wave tile opens the wave and leaves the rail collapsed.

### Verified

- Headless on dev at 1280 px: collapsing shows the rail and takes the list to 0 width; a Community tile reopens the list with its panel; a wave tile opens the wave and stays collapsed; ⌂ reopens the home list; Ctrl+B toggles list and rail; no page errors. `tests/two-panel.test.cjs` updated (6 tests).

## [2.128.0] - 2026-10-29

A public wave inside a Community is now public to that Community, not to everyone on the server.

### Security

- **[SECURITY] A private Community's public waves were visible to every account on the server (CORTEX-COMM-025, High).** Jared logged in with an account in no Community and saw the public waves of a private one. The Communities plan (§2b) says `privacy` is read relative to its container, so a public wave in a channel means visible to that channel; nothing implemented it. Every check read `privacy === 'public'` as "everyone on the node". An outsider could:
  - see the wave in their WAVES list (the channel and Community ids were hidden, so it looked like an ordinary public wave);
  - open and read it, and find its messages in search and its videos in the feed;
  - receive every new message live over the WebSocket;
  - post in it, which made them a participant;
  - fetch its files without signing in (the attachment gate treated public waves as published).
  Opening or posting in a public wave adds the reader as a participant, and notifications, mentions, `@everyone` and push are all sent to participants, so anyone who found one of these waves, and any member later removed, kept receiving it.
- **The fix is one rule**, `db.channelPublicWaveVisible()`: a public wave in a Community channel is visible to whoever may see the channel (`canDiscoverChannel`: an active member in good standing, not banned, and let into a restricted channel). Participant rows do not count, which is what closes the door on people who joined through the leak. It is applied to:
  - reading (`canAccessWave`, `canAccessWaveFromCache`) and therefore posting, pinning, filing and marking read;
  - both wave list queries and the video feed;
  - search, which now uses the wave-read check itself (it also used to leave crew members out of their own crew waves' results);
  - live updates (`broadcastToWave`) and both participant lookups, so every fan-out that starts from the participant list;
  - the attachment gate: only a public wave outside any channel keeps anonymously readable files.
- **Unchanged:** public waves outside Communities, waves in node-level channels, and private, crew and cross-server waves anywhere. The rule only restricts; Community membership still never grants access to a wave.
- **Jared chose members only for public Communities too:** non-members can still find a public Community, see its channels and join, but its public waves are for members.

### Verified

- `tests/community-public-waves.test.cjs` against a disposable server: an outsider cannot list, read, read the pings of, search, hear live, post in, or fetch files from a private Community's public wave; a member removed after reading and posting loses all of it, including `@mention` and `@everyone` notifications; a member keeps all of it; a node-wide public wave is still public. The counterfactual strips the rule from a copy of the server and confirms the leak returns: listed, readable, searchable, pushed live, file served, removed member still in. Full suite 589 pass.

## [2.127.0] - 2026-10-29

Older apps and tabs can sign in again without clearing their cache.

### Fixed

- **A page that outlived its build could not show the login screen.** Jared reported older clients failing to log in until their cache was cleared. Reproduced on dev: a page keeps running the build it started with, and every deploy deleted that build's files. The login screen has been loaded on demand since v2.107.0, so when such a page signed out, or its session expired, the import 404'd (`Failed to fetch dynamically imported module …/LoginScreen-….js`). Nothing caught the error, so the whole app unmounted to a blank screen. The Android app resumes the same page rather than reloading it, so it stayed blank until the cache was cleared. With this many releases in a row, most long-running pages were hitting it.
  - **Earlier builds' files are kept for 30 days.** `client/scripts/carry-assets.mjs` copies the previous build's hashed assets into the new one, keeping each file's age, and drops files more than 30 days old. `npm run build` runs it before the swap and after the service worker is stamped, so the new worker does not precache the old files. The production deploy runs it on the prebuilt dist (docs/DEPLOYMENT.md). A made-up asset still returns 404 (the v2.60.3 rule).
  - **A screen whose file still will not load reloads once onto the current build.** `lazyComponent()` now has an error boundary. A second failure within a minute shows "Cortex has been updated, and this screen could not load" with a RELOAD button, rather than looping. Screens loaded with `React.lazy` directly are covered by the same boundary at the root, and `vite:preloadError` and unhandled chunk rejections take the same path. Other errors pass through unchanged.

### Verified

- On dev, headless at 390 px: with the login file failing once, signing out reloads once and shows the login form; with it failing every time, one reload, then the message and RELOAD. The previous build's LoginScreen file is still served (200) after a rebuild that kept 113 earlier files; `/assets/nope-zz9.js` is still 404. `tests/stale-build.test.cjs` (4 tests).

## [2.126.0] - 2026-10-29

The home panel is one list again: your Communities at the top, then your waves, under one header.

### Changed

- **One WAVES header instead of COMMUNITIES and WAVES.** v2.102.0 split the list in two because each Community unfolded into all its channels and waves there. Since v2.125.0 a Community is one row that opens its own panel, so the split only cost room: the Communities sat in their own box, capped at 45% of the height, scrolling separately. Now Communities come first and everything scrolls together. Jared chose "Communities first" over a freely mixed order.
- **+ creates or joins.** With Communities on, + offers New wave, New Community, Browse Public Communities and Join With A Code; without them it opens a new wave as before.
- **⋮ manages:** Manage Communities, Manage Categories, Ghost Protocol, Show Archived, Reorder.
- **One Reorder** puts arrows on both halves. Communities move among Communities and waves among waves, each saved in the order it already had, so there is no migration.
- **The header's unread total** counts each wave once. A pinned channel wave used to count under both headers.

### Fixed

- **Reordering Communities showed the new order only after a reload.** Since v2.125.0 the Community rows and the rail are drawn from the list of Communities, but a reorder re-sorted only the channels. Both now move at once.
- **The offline list could lose its Communities.** Moving channels rewrote the cached channel list with an empty list of Communities, so the next cold start showed none until the network answered. A channels-only write now keeps the saved Communities.

### Verified

- Headless on dev at 1280 and 390 px: one header, Communities above PINNED/categories/UNCATEGORIZED in one scroll, both menus, Reorder arrows on Communities and waves, a Community move redrawing at once and surviving a reload; no page errors. `tests/single-pane.test.cjs` (6 tests); full suite 579 pass.

## [2.125.0] - 2026-10-29

Communities open in their own panel. On desktop the list folds to a rail of everything else; on a phone it is a drill-down. Communities can have logos.

### Added
- **Two panels.** The home panel lists one row per Community, with its logo or initials, unread total and 🔊 while anyone is in voice. Your own waves follow, as before. Tapping a Community opens its panel: ‹ back, its logo and name, ⋮ (New Channel, Invite People, Manage Community, Reorder), then its channels with their waves. The nested Community → channel → wave tree in one 300px column is gone (decided: no option to keep it).
- **The rail (desktop).** While a Community or category is open, the home panel becomes a 56px rail:
  - ⌂ (home), then your Communities;
  - pinned waves;
  - your categories plus UNCATEGORIZED, or, for someone with no categories, one tile per wave.

  A Community or category tile opens its panel. A wave tile opens the wave and leaves the panel alone. Every tile shows an unread dot, and a Community shows 🔊 while anyone is in voice. The rail scrolls and is never capped.
- **Category panels (desktop).** "▣ Open in Panel" in a category's ⋮ (and UNCATEGORIZED's), or its rail tile, shows that category's waves beside the rail.
- **Phone drill-down.** Home → Community → wave. Back (the ‹ or Android back) goes to the Community, then home. WAVES pressed again, with no wave open, goes home.
- **Opening a channel wave from anywhere opens its Community**: a notification, search, a pinned row or a link. What you had open is remembered per device.
- **Community logos.** Upload, replace or remove one in Manage Community → ABOUT (`community.manage`). It replaces the initials on the rail, the home row and the panel header. The server re-encodes it to a 256px WebP, deletes the old file on replace or remove, and deletes it when the Community is closed. `POST`/`DELETE /api/communities/:id/logo`; `communities.logo_url`. Like avatars, logos are unbound uploads. See PRIVACY.md.

### Changed
- **The home panel lists every Community you are in,** including ones with no channels yet. These used to be missing from the list.
- `utils/waveGroups.js` is now the one place that files waves into channels, categories and PINNED and counts their unread. The list, the panels and the rail all use it.

### Fixed
- **Stacked back handlers.** `useSystemBack` acted on every `popstate`, so with a wave open over a Community's panel one back press closed both. A handler now ignores a pop that lands on its own entry.

### Verified
- `tests/two-panel.test.cjs` (5):
  - initials;
  - the grouping rules, including a pinned channel wave counting toward its channel;
  - the back rule;
  - the rail being desktop-only, with wave tiles leaving the panel;
  - panels closing only once the real lists are in.
- `tests/community-manager.test.cjs` gains the logo routes:
  - managers only;
  - SVG refused;
  - stored as 256×256 WebP;
  - visible in `/communities/mine` and served;
  - the old file deleted on replace and on remove.
- **Headless on dev, migrated after a verified backup:**
  - **1280px:** home rows; opening a Community shows the rail (⌂, 4 Communities, GENERAL, UNCATEGORIZED); opening a channel wave keeps the panel; the GENERAL tile opens its panel; ⌂ removes the rail.
  - **390px:** Community → wave → back lands in the Community → back lands home.
  - **Logo upload through ABOUT:** shows on the rail and the header.
  - No page errors.
- **Not verified:** Android system back and the installed apps (need a phone), and logos on S3/B2 storage (dev serves uploads locally here).

## [2.124.0] - 2026-10-28

Manage Community, redesigned: it folds into sections, and Communities can finally have admins and moderators.

### Added
- **Appointing admins and moderators.** Every member's row in MEMBERS has a ⋮ with Make admin, Make moderator, Remove admin / Remove moderator, Hand over, Remove and Ban. It offers only what your rank allows, the server's own two rules: you act only on people below you, and grant only roles below your own. So an owner appoints admins, and an admin appoints moderators. A person holds one staff role at a time; changing it grants the new one before dropping the old. The built-in `admin` and `moderator` roles, the grant and revoke routes and the rank checks have all existed since v2.94.0, with no control anywhere to use them.
- **ROLES** lists the owner, admins and moderators with a line on what each may do, from `GET /members?staff=1`, so it is complete however many members there are.
- **Removing and banning members** (with an optional reason, kept in the audit log), **editing the name, description and visibility** (ABOUT), **leaving** and **closing** the Community (LEAVE OR CLOSE; closing asks you to confirm it is you). All were server routes with no UI.
- **Member search.** MEMBERS has a filter box searched on the server (`?q=`), so it finds people beyond the first page of 500, plus Show more.
- `myRoles` on `GET /api/communities/:id`, and a `community_roles_changed` push to the person whose roles changed, so a new admin's sidebar offers channel management without a reload.

### Changed
- **One section open at a time.** ABOUT, CHANNELS, MEMBERS, INVITES, ROLES and LEAVE OR CLOSE are an accordion like Settings, each shown only to people who can use it, with counts in the headers. "+ New Channel" opens CHANNELS and "Invite People" opens INVITES. Switching, creating, joining and browsing Communities fold into YOUR COMMUNITIES, which starts closed when the screen opens on a Community. Previously everything was open at once and MEMBERS was several phone screens down.
- `CollapsibleSection` has a `dense` variant (about half the height), used here.

### Verified
- `tests/community-manager.test.cjs` (8): `myRoles` for members and non-members; owner appoints an admin, an admin cannot make a peer, an admin appoints and removes a moderator, a moderator appoints nobody, nobody acts upward; `staff=1` lists exactly owner, admin and moderator; `q` is plain text (`_` and `%` do not act as wildcards) and non-members still get 403; the push reaches the person's WebSocket on grant and on revoke.
- Headless on dev at 390px and 1280px: the manager opens with every section closed; Make moderator on a member shows MODERATOR on their row and in ROLES, offers Remove moderator, and Remove moderator puts them back. No page errors.
- Not exercised in a browser: Ban, Remove, Close and Leave (they call routes with their own tests), and the push arriving in a second person's open app.

## [2.123.1] - 2026-10-28

Community channels in the wave list are nested properly, and their names keep up with the size settings.

### Fixed
- **Waves in a channel sat outside it.** A channel header was indented one step, but the waves filed in it were drawn exactly like top-level waves, so they sat level with the Community heading and to the left of their own channel. They are now one step past the channel (12px → 24px → 36px at Medium).
- **Nesting steps are rem, not px.** A fixed 12px step all but disappeared at X-Large FONT SIZE. Section headers, channel waves, the "No channels yet" / "No waves filed here yet" lines and voice-channel occupant rows now step in 0.75rem, so the hierarchy reads the same at every size.
- **Channel names were a fixed 0.75rem.** Wave titles follow WAVE DENSITY (0.8 / 0.85 / 0.95rem) but channel names did not, so at Spacious a channel name was smaller than the waves inside it (15.6px against 19.8px at X-Large). Text and voice channel names now use the same size as wave titles, and Community / category headings grow with density too (`headingSize` 0.72 / 0.75 / 0.85rem).

### Verified
- Measured headlessly at 390px and 1280px across Small+Compact, Medium+Comfy and X-Large+Spacious: Community heading, channel and channel wave land at 11/22/32, 12/24/36 and 16/31/47px, and channel names match wave titles at each density. Personal waves are unchanged at Medium.
- Voice-channel occupant rows were changed on the same steps but not seen on screen; dev has no one in a voice channel.

## [2.123.0] - 2026-10-28

One invitation link for a whole group. An admin invited their crew on a 7-day link and the first person to sign up used it up: account invitations were single-use, and everyone after got "This invitation is not valid".

### Added

- **Shared invitations.** Settings → ADMINISTRATION → INVITATIONS → NEW INVITATION has a PEOPLE WHO CAN USE IT choice: 1 (the default, as before), 5, 10, 25, 50 or 100. The link works until that many people have signed up, it expires, or it is revoked.
  - A shared link makes **user accounts only** and is **not tied to an email address**; the server refuses either with 400. A link passed round a group must not make several moderators, and an email invitation is for one person. The form hides ROLE, EMAIL and DELIVERY while more than one use is chosen.
  - Capped at 100 uses, so a link that leaks beyond the group cannot open the server to everyone.
  - The ISSUED list shows "used 3 / 10" and who signed up with each invitation. Revoking a partly used one stops the remaining uses.
- `POST /api/admin/invites` takes `maxUses`; listed invitations carry `maxUses`, `useCount` and `usedByHandles` (docs/API.md).
- Schema: `user_invitations.max_uses` (default 1) and `use_count`, and a `user_invitation_uses` table (invitation, account, time). Every existing invitation stays single-use, one already redeemed counts as used, and its taker is copied into the new table.

### Security

- **The last use of an invitation can only be taken once.** Taking a use and creating the account are now one transaction, and the account exists only if a use was left. Before, the account was created first and the invitation claimed afterwards, so someone who lost a race for a link still kept their account (as a plain user) even with registration closed. With shared links that race becomes likely at the last use.
- The use is also refused if the invitation expired or was revoked between the signup form loading and the account being created; before, only the earlier check looked at that.

### Verified

- `tests/invite-uses.test.cjs` (4 tests):
  - four people on a three-use link: three accounts, and the fourth gets none;
  - revoke stops a partly used link, an expired one admits nobody, and a failed signup spends no use;
  - **counterfactual:** with the use guard stripped from a copy of `database-sqlite.js`, the fourth person gets an account;
  - migration from the v2.67.0 table shape: a used invitation stays used and keeps its taker, an unused one stays single-use;
  - through a real server: the 400s for 0, 101, 2.5, text, a shared moderator link and a shared email invitation; three signups on one link, the fourth refused with no account, the list showing 3 / 3 and the three handles; a plain invitation still single-use.
- Full suite passes (557 tests). `generate-schema --check` passes.
- Headless at 390 px on dev: created a 10-use invitation from the admin panel (ROLE, EMAIL and DELIVERY hidden, the explanation shown), signed two accounts up with it, and the ISSUED list read "used 2 / 10" and "signed up: @invcrewa, @invcrewb". 0 console errors. The invitation was revoked and the two accounts deleted afterwards.

## [2.122.3] - 2026-10-28

Alert priority icons are drawn too, the last emoji the alert views depended on.

### Fixed

- **Critical, warning, info and celebration** were the emoji 🚨 ⚠️ ℹ️ 🎉. They showed as boxes without an emoji font and, with one, came out in the font's colours rather than the alert's. `AlertPriorityIcon.jsx` draws a beacon, a warning triangle, an info circle and a party popper, each in the priority's colour.
  - Used in the crawl bar (system alerts and the weather "ALERT:" line), the alert detail popup, the admin SYSTEM ALERTS list and the crew alerts list, and on the crew view's SYSTEM ALERTS heading.
  - The priority `<select>` options read "Info", "Warning", "Critical", "Celebration": an option can only hold text, so the emoji came off rather than being drawn.
  - A celebration alert with no recognised holiday now gets the party popper.

### Verified

- `tests/alert-priority-icons.test.cjs` (3 tests): no priority table, option, weather line or heading in the four alert views uses an emoji, every priority has a shape, and the check catches the v2.122.2 lines (tables, options, the weather line and the heading).
- Full suite passes (553 tests).
- Headless at 390 px on dev: posted one alert of each priority. The crawl bar drew all three icons with no emoji, the popup showed the beacon and CRITICAL, and there were 0 console errors. The test alerts were deleted. Icons rendered at 14 px and 20 px on dark and light backgrounds.
- The admin and crew alert lists were checked by build and test only, not opened headlessly.

## [2.122.2] - 2026-10-28

Every holiday is now drawn, not typed. v2.122.1 fixed the Halloween, autumn, Valentine's, St. Patrick's and Easter shapes; this release covers the rest of the year.

### Fixed

- **Christmas snow** was a `*` character, so each flake looked like whatever the font's asterisk was. Flakes are now a six-armed SVG snowflake in the holiday's colours.
- **The crawl-bar holiday alert** started its title with an emoji (🎃, 🎄, 🕎, 🇺🇸…), which shows as a box where no colour emoji font is installed. The crawl bar also asked for `/holidays/<id>.png`, which exists only for ElderXeke, so every other holiday's picture 404'd and was hidden. Each holiday now gets a drawn picture (firework, heart, shamrock, egg, flag, pumpkin, turkey, tree, menorah); ElderXeke keeps its image.
  - New shapes in `glyphs.jsx`: Snowflake, ChristmasTree, Menorah, Firework, Flag, Turkey. `HolidayIcon.jsx` picks one from the alert title.
  - The server no longer puts an emoji in the title (or a ✨ in ElderXeke's text). Alerts already in a database, or arriving from a node not yet upgraded, still carry one; the client strips it.
  - The alert detail modal had no style for celebration alerts and showed them as "ℹ️ INFO". It now says CELEBRATION, with the holiday's picture. The admin alert list shows the picture too.
- New Year's and Independence Day fireworks, Hanukkah's candle glow and ElderXeke's aurora were already CSS shapes and needed no change.

### Verified

- `tests/holiday-glyphs.test.cjs` (6 tests): no effect renders a character as a particle (it catches the old `*` snow), no emoji in the server's holiday alert, every holiday in the client config has a drawn alert picture and a title match, and old emoji titles come out clean (🎃, the 🇺🇸 flag pair, ☘️ with its variation selector, ✨).
- Full suite passes (550 tests).
- Headless at 390 px on dev, with Halloween active: the crawl-bar alert reads "Halloween celebration is active!" with a 16 px pumpkin, the modal shows CELEBRATION and the pumpkin, 0 console errors. All ten alert pictures rendered at 14 px and 20 px, and every shape in a gallery on dark and light backgrounds.

## [2.122.1] - 2026-10-28

Holiday effects show what they were meant to. Halloween is drawing Chinese characters, empty boxes and, on Windows, icons where its bats and ghosts should be.

### Fixed
- **Halloween and Thanksgiving effects drew the wrong characters on every system.** They used `String.fromCharCode(0x1F987)` and the like. `fromCharCode` takes a 16-bit value, so every emoji above U+FFFF was cut down to a different character:
  - the bat became 驪 (U+F987);
  - the ghost and the three Thanksgiving leaves became private-use codes, which show as empty boxes, or as whatever icon a system font puts there (on Windows, Segoe's icon fonts live in that range, which is probably where the hourglasses came from).

  It was never a font problem, so no font would have fixed it.
- **The effects are now drawn as SVG shapes** (`client/src/components/effects/glyphs.jsx`), so they look the same everywhere and take the holiday's colours:
  - Halloween: bats, ghosts, jack-o'-lanterns and two witches on broomsticks (it had only bats and ghosts);
  - Thanksgiving: maple, oak and plain leaves;
  - Valentine's hearts, St Patrick's shamrocks, and Easter's eggs, flowers and butterflies. These used characters that do exist, but depended on fonts some systems lack. Easter's "egg" was actually a florette, and none of Easter's shapes took the holiday colours.

### Security
- `qs` 6.17.0, via Express 4.22.3 (server): GHSA-6pq8-jhm2-2vcw, moderate. `qs.stringify` with `arrayFormat: 'comma'` could throw on crafted array elements. Cortex never calls `qs` directly; the update is to clear the advisory, which CI's audit gate flagged.

### Docs
- `docs/HIGH-AVAILABILITY.md`: proposal for a warm standby in another provider, written after the 2026-10-26 Bluehost Ashburn outage took farhold and PMP down together. Covers health-checked DNS failover (TTL 60, TLS kept end to end, Cloudflare proxying rejected for privacy), Litestream replication to B2, a lease and boot guard against split brain, the failover runbook, DNS-01 certificates, and phases.
- HA doc brought up to date: farhold.com is on Cloudflare (DNS-only, `cortex` TTL 60). The standby box is in place. Both boxes renew farhold's certificates by DNS-01 through a token limited to that zone; PMP's certificate still renews over HTTP and is skipped on the standby. Adds the zone-move lesson: the import missed five records, and a wildcard silently answered for them.

### Verified
- `tests/holiday-glyphs.test.cjs` (3 tests) fails the build if any client code passes `fromCharCode` a code point above U+FFFF. Run against the v2.122.0 code, it fails and names all five broken calls.
- Every shape rendered in headless Chrome on dark and light backgrounds. The live Halloween effect checked in the running app at 390 px: 25 shapes, no stray text, no console errors.

## [2.122.0] - 2026-10-26

Pings can disappear. A sender can give a ping a timer, and a wave's owner or admins can give the wave one that every new ping gets.

### Added

- **Disappearing pings.** ⋮ → **⏳ Disappearing** in the message box: 5m, 1h, 8h, 1d, 1w or 4w.
  - The choice stays for the next pings until it is changed or you leave the wave. A bar above the box says what the next ping will get.
  - Each expiring ping shows its time left (⏳3h). That includes pings grouped under one header.
  - At its time it goes from the screen without waiting for the server. Each app runs its own timer.
- **A wave timer.** Wave settings → DISAPPEARING PINGS (owner and wave admins, like the other settings).
  - It is a ceiling. Every new ping gets it, including pings from bots, webhooks and event cards. A sender may choose a shorter time, never a longer one or none, because that would defeat the reason the wave has one.
  - Pings already sent keep the expiry they were sent with: people wrote them under the old terms.
  - The clock starts when a ping is sent, not when it is read, so everyone loses it at the same moment. Starting it on first read was considered and turned down: it is more complex and tells the server when people read.
- **What is left.** An expired ping that has replies stays as a muted "⏳ ping expired" line, so the replies keep their place. A reply's quote of it says the same. One with no replies simply goes, like a deleted ping.
- API:
  - `expiresIn` (seconds) on `POST /api/pings`, and `attachments` (the paths an encrypted ping carries);
  - `pingTtl` on `PUT /api/waves/:id`;
  - `expiresAt` / `expired` on pings and `pingTtl` on waves;
  - WebSocket `pings_expired`.

  Details in `docs/API.md`.

### Fixed

- A ping under a deleted one lost its author's name. Grouping counted the hidden ping above it, so the next ping from the same person was drawn as part of a group whose header was gone. This was always true of deleted pings; with disappearing pings it would happen constantly.

### Security and privacy

- **Erased, not hidden.** Every 15 seconds a sweep replaces an expired ping's content (or ciphertext) with nothing. It also removes:
  - its reactions, read receipts and edit history;
  - its pin, any notification that quoted it, and its search-index entry;
  - its files.
- **Nothing readable in the gap.** Between the expiry and the sweep, every read already treats the ping as gone: the wave view (full and low-bandwidth), single pings, pins, both searches, the video feeds, federation backfill and the encrypt-this-wave pass. An expired ping cannot be edited back to life (404).
- **Its files go with it.** At send time the server notes the files a ping carries: its recording, the uploads its text links, or, in an encrypted wave whose text it cannot read, the paths the app names from the plaintext. At expiry they are tombstoned, so `/uploads` refuses them at once, and the attachment sweep deletes them from storage, every version on B2.
  - **Only files the ping's author uploaded count.** Naming someone else's attachment must not be a way to get it erased. A file with no attachment row (a legacy upload) is left alone.
  - Counterfactual: with the ownership check stripped from a copy of `database-sqlite.js`, the other person's file is erased.
- **Federation.** The expiry travels with the ping, and the wave timer with the wave (broadcasts, invites, re-broadcasts). Each port erases its own copy at that time; nothing has to be sent.
  - A copy that arrives already expired, or is re-delivered after expiry, is stored as gone, so a backfill cannot revive it.
  - **A port running an older version keeps its copy**, because it does not know about expiry. Every allied port should upgrade.
- **What expiry cannot reach:** what someone saw, copied or screenshotted; push notifications and emails already delivered; and database backups taken while the ping existed, until those backups age out. `docs/PRIVACY.md` says so.

### Database

- `pings.expires_at`, `remote_pings.expires_at`, `waves.ping_ttl` (all nullable), partial indexes on the expiries, and table `ping_expiry_files`. Additive; verified backup before upgrading as always.

### Verified

- `tests/expiring-pings.test.cjs` (8):
  - **Hidden before the sweep.** An expired ping reads as gone before the sweep in every read path above. The sweep then erases the row and its search-index entry.
  - **Deleting is not expiring.** A ping deleted by hand reads as deleted, not expired.
  - **The wave timer reaches bots.** It is applied even to a ping created with no timer of its own.
  - **Federated copies.** One that arrives already expired is stored as gone; one that expires is hidden before the sweep and cannot be revived by re-delivery.
  - **Someone else's file stays.** It is not erased, and neither is a legacy file, with a counterfactual.
  - **Through a real server:**
    - only listed timers are accepted;
    - members cannot set the wave timer, and both wave lists carry it;
    - a longer choice is held to the wave timer, a shorter one kept;
    - the reply keeps its parent, and the notification goes;
    - the uploaded file is deleted from disk and no longer served, while another person's file is still served;
    - editing the expired ping returns 404;
    - search stops finding a ping the moment it is due.
- In the running app on dev at 390 px:
  - ⋮ → Disappearing → 5m set the bar and sent the ping with a 5-minute expiry; the badge counted down (⏳5m, then ⏳6s).
  - At the expiry both pings left the screen. The reply's quote read "⏳ ping expired" and kept its author header, and the sweep erased both rows.
  - With a 1-day wave timer the bar read "Disappears after 1 day (this wave's timer)" and offered only 5m–1d. Saving 1h in wave settings stored it.
  - No console errors.
  - Not tried in the browser: an encrypted wave. The server side of that path (named attachments) is covered by the tests.

## [2.121.0] - 2026-10-25

The wave list keeps the order you give it. It was sorted by last activity, so a wave jumped to the top every time someone posted in it; with unread counts on every heading (v2.117.1) the jump no longer earned its keep, and it made the list impossible to arrange.

### Added

- **Reorder mode.** **↕ Reorder** in the ⋮ menu of WAVES or COMMUNITIES puts ▲ ▼ on each row until you tap DONE. While it is on, a tap on a row does nothing, so a missed arrow cannot open a wave. Buttons rather than dragging: a drag on a phone fights the list's own scrolling. Not offered in the archived or hidden lists, which hold only some of your waves.
  - **Your own order:** your waves (within PINNED, each category and UNCATEGORIZED), your categories, and your Communities. One order across all your waves, so a wave keeps its place when it is filed elsewhere.
  - **A Community's order, for everyone:** whoever may manage channels (`channel.manage`) arranges the channels and the waves in each channel. Members see the change straight away (`community_order_changed`).
  - Anything not yet placed lists after what was arranged, oldest first, so a new wave arrives at the bottom (chosen over the top). New channels also go last; until now each was created at position 0 and sorted by name.
- `PUT /api/profile/list-order`, `PUT /api/communities/:id/channel-order`, `PUT /api/communities/:id/channels/:channelId/wave-order`; `position` and `channelPosition` on wave lists; `canManage` / `canManageChannels` on the channel list. Details in `docs/API.md`.

### Changed

- **Unread counts are always on the headings.** COMMUNITIES and WAVES show their total open or folded (it was folded only). A pinned wave in a Community channel now counts toward its channel and Community as well as PINNED; before, its unread pings showed only under PINNED.
- The wave list is no longer reordered by activity, on the server or the client.

### Fixed

- The low-bandwidth wave list (`minimal=true`, used by the app) never included `createdAt`, so anything ordered by age fell back to id order. Its query names its columns, the trap noted there in v2.100.0; `created_at` and `channel_position` are now selected, and a test compares it field by field with the full list.

### Security and privacy

- **Your order is encrypted.** The ids of the waves you arrange are a list of the waves you are in, which `WAVE_PARTICIPATION_KEY` exists to hide, so the order is one AES-256-GCM row per person (`user_list_order`) under that key, removed with the account. A row that will not decrypt reads as no order: the cost is the arrangement, never the waves.
- **Arranging a channel reveals nothing.** A manager can only place waves they can read; ids they cannot read, or that are elsewhere, are ignored silently, so the call cannot be used to ask where a wave is. Both guards have counterfactual runs: with either filter removed, its test fails.

- **Dependency advisories published since v2.120.1** (CI's audit job failed on this PR), all by `npm audit fix` within range:
  - server: body-parser 1.20.9 (GHSA-27r3-jxmh-p828, high, denial of service via trailing bytes after a compressed body), multer 2.5.0 (GHSA-q7qp-rjg7-q26m, high, denial of service via a pending fileFilter after teardown), nodemailer 10.2.1 (three moderate address-parser advisories where quoting or comments could turn display text into a recipient);
  - client: DOMPurify 3.4.17 (critical, three bypasses; `utils/html.js` calls `sanitize` without `SAFE_FOR_TEMPLATES`, `IN_PLACE` or an XHTML parser type, so none of the three paths was in use, but it is a sanitizer and was updated rather than assessed), Electron 42.11.18 (desktop build only), body-parser 2.4.0 (build tooling).
  - Upload, mail and sanitization suites re-run after the update: attachment-access, attachment-registration, s3-uploads, review, followers, event-attendance all pass.

### Database

- `waves.channel_position` (nullable) and table `user_list_order`. Additive; verified backup before upgrading as always.

### Verified

- Whole suite run file by file: 42 files, all pass.
- `tests/list-order.test.cjs` (9): moving within a section of one list; through a real server, the personal order (stored without plaintext ids, unreadable and repeated ids dropped, new waves unplaced), validation, Community order, channel order (member refused, new channels last, the rest keep their order), wave order in a channel (member refused, an unreadable private wave not placed, another channel's wave not placed, a moved wave unplaced), the low-bandwidth list matching the full one, and one person's order not reaching another. Fails on develop without the feature.
- In the running app on dev at 390 px: WAVES → Reorder → ▲ on the third uncategorised wave moved it up, and the order survived a reload; COMMUNITIES → Reorder moved a Community, a channel and a channel's wave, each saved; with an unread ping in a pinned channel wave, the open COMMUNITIES header, the Community, the channel and PINNED each show 1. No console errors.

## [2.120.1] - 2026-10-22

### Fixed

- **Settings → CRAWL BAR → LOCATION OVERRIDE ran off a phone screen.** The text box is `flex: 1`, but an input will not shrink below its default 20-character width unless told it may (`min-width: 0`), so at 390 px SAVE was cut off at the right edge and CLEAR, when shown, was off screen entirely. The box now shrinks and the buttons keep their size.

## [2.120.0] - 2026-10-22

### Added

- **The crawl can show temperatures in °C, or in both scales.** Settings → CRAWL BAR → TEMPERATURE: °F, °C, °C / °F or °F / °C. With both, the first is the one you chose to read by; asked for by someone getting used to Celsius before travelling while still wanting Fahrenheit alongside. The crawl only ever showed °F before, and that stays the default (`crawlBar.tempUnits`, `'F'` when unset). The weather providers are still asked for Fahrenheit; the server adds `tempC`, converted from the unrounded reading (WeatherAPI's own Celsius where it gives one), so the two figures agree to the degree. A reading cached from before the upgrade is converted on the client. Both preference routes validate the value and keep the existing choice when it is missing or unknown.

### Fixed

- `docs/API.md` described the `PUT /api/profile/crawl-preferences` response as a whole `preferences` object; it returns `{ success, crawlBar }`.

### Verified

- `tests/crawl-temperature.test.cjs` (6): the four formats and the fallbacks, and through a real server: each choice saved, unknown values (`'K'`, markup, a number, `null`) refused without losing the choice, another crawl setting leaves it alone, and the older route keeps and validates it too.

## [2.119.0] - 2026-10-20

Voice channels, Phase 3 (`docs/communities/03-voice-channels.md`): a camera limit, moving people between channels, stage channels, end-to-end encryption against LiveKit, and idle limits an admin can set. Also a fix for something already live: people removed from a voice channel could never rejoin it.

### Fixed

- **Someone removed from a voice channel could never come back.** livekit-server-sdk signs tokens with `nbf: 0` and no issue time, and LiveKit refuses a token dated before that person's removal from the room ("invalid token: revoked"). An undated token is older than every removal, so after a moderator's disconnect, the idle sweep or the access re-check, every later token for that person and channel was refused, for days. Found on dev, where a test account removed on 2026-10-16 was still refused on 2026-10-20; LiveKit's `/rtc/validate` refused the SDK's token and accepted the same claims re-signed with `nbf` = now. All LiveKit tokens (wave calls, broadcasts, voice) are now signed by `livekitJwt()`, dated now. Counterfactual test: with the voice route reverted to `at.toJwt()`, the token after a removal is refused.

### Added

- **One publish rule, applied live.** `voiceSourcesFor()` decides from capabilities, the stage and the camera limit what someone may publish. It is written into the token and re-applied to live connections with LiveKit's `UpdateParticipant` on every change that could affect it: a join or leave, a camera on or off, a role or override change, a stage change. LiveKit unpublishes whatever is no longer allowed, so none of it depends on the client. Losing `voice.speak` or `voice.video` now reaches a live connection; before, only `voice.connect` did.
- **Camera limit, 6 per channel** (`voiceCamerasPerChannel`). With six on, nobody else may start one. A seventh that slips in (published in the instant before the limit reached them) is taken down, latest first, and its owner gets `voice_notice` `video_full`. Screen shares are separate.
- **Stage channels.** A voice channel with `stage` set, chosen at creation (🎤 Stage) or switched in Community settings. Hosts, whoever holds `voice.moderate`, speak; everyone else listens and can raise a hand (✋). Hosts bring people up and send them back from the row menu. Speaker and hand flags live in the participant's LiveKit metadata, which only the server writes, so a server restart does not send speakers back to the audience.
- **Move to another voice channel** (MOVE TO… in the row menu). Needs `voice.moderate` in both channels, and the person must be allowed into the other one. Their app rejoins with its own token; if it has not left within 15 s, they are removed.
- **End-to-end encryption against LiveKit for voice channels.** Each client encrypts its media with a key from the join token (LiveKit's insertable-streams E2EE, worker bundled by Vite). The key is an HMAC of the room's LiveKit session id under a secret derived from `JWT_SECRET`, so it needs no storage, survives a restart, changes with each room session, and is never sent to LiveKit. The token route now creates the room first to learn its session id; a client that finds itself in a different session than its key rejoins. Browsers without the encoded-transform APIs are told they cannot join. Wave calls are unchanged.
- **Idle limits in Settings → ADMINISTRATION** (`voice` in instance config: `aloneMinutes`, `idleMinutes`, whole minutes 0–1440). The env variables are now only the defaults.
- `instance_config.voice` and `channels.stage` columns.

### Security

- **sanitize-html 2.18.1** (GHSA-x3q4-9hxx-gx8m, moderate: content inside a discarded tag such as `<noscript>` could end the discard early on an implied close and be rendered). It is the message sanitizer, so it was updated rather than assessed; Cortex's allow-list does not include `noscript`. Sanitization tests pass.
- **Client build tools:** `npm audit fix` for brace-expansion, fast-uri, http-cache-semantics and source-map-js, and an override to `global-agent` 4. Version 3 pulled in sprintf-js, which has no fixed release (GHSA-hp3w-g68c-fv3c, DoS); the Electron packager only calls its `bootstrap()` when downloading Electron through a proxy, and v4 still provides it. None of these ship to browsers. Both `npm audit` runs are clean again; CI's audit job failed on these advisories, published since v2.118.1.

### Changed

- **Idle is a property of the room.** It was per person: a muted listener was disconnected after an hour even while others talked. Now a room where nobody has had a live track for the limit is emptied, and listening is not idle.
- **Turning a camera off unpublishes it** (calls and voice channels). It used to mute it: the 📷 stayed in the channel list, and it would have held a place under the camera limit.
- **A raised hand is not refused in the first seconds after joining** on a node without the webhook: the server asks LiveKit before saying "join first".

### Verified

- `tests/voice-channels.test.cjs`: key per room session and never sent to LiveKit; camera limit (six keep their cameras, the seventh is refused and told, permission returns when one goes off); stage (audience token cannot publish, hand in metadata, only hosts bring people up, permission follows, stage off lets everyone speak); move (403/409/404/400 cases, `voice_move` pushed, removed after the grace period); idle per room; admin settings bounds; the rejoin fix with its counterfactual.
- Full suite 521/521 (run file by file). Two headless browsers at phone width on dev against LiveKit Cloud: LiveKit reports the camera track as encrypted (`encryption: 1`) and the other browser decodes it (1280×720); 🔒 shown in the open dock; camera off unpublished it; a move switched the other person's dock to the new channel in 1 s; on a stage the listener had no microphone and a ✋, the host saw the hand, BRING UP gave a microphone in about a second and TO AUDIENCE took it away. No page errors. Real phones not yet checked.

## [2.118.1] - 2026-10-19

Two fixes from first use of voice channels on farhold.

### Fixed

- **Switching a feature on now takes effect in open apps straight away.** The app read the instance's feature switches only when it started. An admin who turned on VOICE CHANNELS and then went to create a channel saw no Text/Voice choice, and everyone else's open app showed voice channels only after a restart.
  - Saving instance configuration now sends every connected app an `instance_config_changed` push. The push carries nothing; each app re-reads the public `GET /api/instance-config`, so no admin-only setting travels over it.
  - The app also re-reads the switches whenever its WebSocket reconnects, which catches a change made while a phone was asleep.
- **A voice channel is one row.** It folded like a text channel, and an empty room showed a "Nobody here" line beneath it, so every voice channel cost two rows. It no longer folds (no ▸/▾), and only the people in the room are listed under it. `CollapsibleSection` gained `collapsible={false}` for this.

### Verified

- `tests/voice-channels.test.cjs`: a member's open WebSocket receives exactly one `instance_config_changed` when the admin saves, none for a refused save, and the push holds no config. Full suite passes.

## [2.118.0] - 2026-10-16

Voice channels for Communities (Phases 1 and 2 of `docs/communities/03-voice-channels.md`). A voice channel is a Discord-style channel you drop into and leave, with voice, video and screen sharing, and anyone who can see the channel can see who is in it. As part of the work, wave call indicators and call status stopped polling LiveKit from every open client.

### Added

- **A `voice` channel type.** A voice channel holds no waves. It is a LiveKit room that always exists, named `vc-<channelId>`.
  - **Opt-in.** It is behind the instance feature `voiceChannels`, off by default, because people sit in voice channels and LiveKit bills every participant-minute.
  - **Fixed at creation.** A channel cannot be converted to or from voice, and starting or filing a wave in one is refused.
  - **Schema.** `channels.type` had a CHECK constraint SQLite cannot alter, so the table is rebuilt once, with foreign keys off for the swap. Filed waves and channel overrides keep their references. Violations already in the database do not block the boot; only new ones would, and they roll the rebuild back.
- **Five voice capabilities:** `voice.connect`, `speak`, `video`, `screen` and `moderate`.
  - **Defaults:** members get everything but `moderate`. Screen sharing for everyone was decided on 2026-10-16, and a Community can still take it away.
  - **Existing Communities** had them added to their built-in roles in the same one-time rebuild, so a capability a Community later removes is not put back on the next boot.
- **The token is the control.** `POST …/channels/:channelId/voice/token` writes the caller's capabilities into LiveKit's `canPublishSources`.
  - Someone without `voice.screen` gets a token that cannot share a screen, whatever the client shows.
  - LiveKit reads an empty source list as "anything", so someone allowed to publish nothing gets `canPublish: false`. A test pins that.
  - Tokens last 10 minutes, the room carries a 25-person `maxParticipants`, and the response tells the client to join muted.
- **Access is re-checked after joining.** A LiveKit token is checked only at join, so on its own a removed or banned member could sit in the room indefinitely.
  - **When:** after every successful write under `/api/communities` (a middleware, so no route can forget), on every webhook join, and on every tick. The tick also catches what no Community route sees: an unpaired home node, a deleted account, the feature switched off.
  - **Tests:** removal and ban are tested end to end. The **counterfactual** empties `recheckVoiceAccess()` and shows the removed member stays in the room.
  - **Deleting** a voice channel or a Community closes its rooms.
- **Presence.** `GET /api/communities/:id/voice` and the `voice_presence` WebSocket push go only to people who can see the channel, so a restricted channel's occupants stay as private as its name.
- **Moderation.** Server-mute a microphone, and disconnect, each needing `voice.moderate` and rank over the target, and audited.
- **Idle disconnect.** Someone is disconnected after 5 minutes alone in a voice room (`VOICE_ALONE_MINUTES`), or 60 with everything muted (`VOICE_IDLE_MINUTES`). Wave calls are untouched.
- **Encrypted offsite backups: `tools/offsite-backup.sh`.** Every backup a node took lived on that node, so a lost disk or a deleted VPS would have taken the backups with it. Since 2026-10-15 farhold and PMP share one VPS, so one provider problem would have taken both.
  - **What it sends:** a consistent snapshot of the live database, verified like a release backup (integrity check, `users` table present), plus `server/.env`, `ecosystem.config.cjs` and `firebase-service-account.json`. The `.env` is the point: it holds the field-encryption keys, and the database is unreadable without them. Uploads already live in B2 and are not included.
  - **Encrypted to a public key.** The archive is zstd-compressed and GPG-encrypted to a public key before it leaves the box; the node holds nothing that can decrypt it. Someone with only the bucket credentials gets ciphertext, and someone who takes over the node gets the live data but not the history.
  - **Verified, not just sent.** It exits non-zero unless the bucket reports the object at the size that was sent. It writes `~/.offsite-backup-last-ok` only on success. The config file holds the bucket key, so the script refuses to run if anyone but its owner can read it.
  - **Never deletes.** Retention is a lifecycle rule on the bucket (30 days), not the script.
  - **Live since 2026-10-16:** farhold to `farhold-backups` daily at 03:15 UTC, PMP to `pmp-backups` at 03:35 UTC. Each key is scoped to its own bucket. A restore was tested end to end: both first archives (4.0 MB and 309 KB) were downloaded from B2 and decrypted off the box. The databases passed `integrity_check` with live counts (13 users / 5,431 pings; 5 / 107), and the restored `.env` files hash-match the live ones.
  - `tests/offsite-backup.test.cjs` runs the real script against a fake S3 endpoint. Four tests:
    - a round trip decrypted with a key the node never had, with the `.env` absent from the ciphertext and the plaintext work directory removed;
    - a world-readable config is refused;
    - an unconfirmed upload fails and is not recorded as good;
    - a non-Cortex database is not sent.

- **Voice channels in the app (Phase 2).**
  - **In the wave list:** each voice channel shows 🔊 with the people in it underneath, even before you join. It has a JOIN button, and LEAVE once you're in. Tapping the name only folds the list, so a tap while scrolling cannot put you in a room.
  - **Joining reuses the docked call window.** It stays up while you move around the app. The minimised bar reads "🔊 Lounge • 2" and holds mute, deafen, camera and leave; opened, it adds screen sharing and the video tiles. Buttons appear only for what the server's token allows.
  - **Joining is muted.** The microphone is not even published until you unmute. The dock used to connect with `audio={true}` and mute a moment later, which is a moment of open mic in a room full of people.
  - **Deafen** silences everything you hear and mutes you. Unmuting undeafens.
  - **Moderators** (with `voice.moderate`, while in the channel) can tap someone's row to MUTE MIC or DISCONNECT. A server-side mute now shows as muted in that person's dock, instead of a live-looking microphone nobody can hear.
  - **Removed, disconnected or the channel deleted:** the dock closes and says so ("You were disconnected from the voice channel").
  - **Wave calls stay separate.** Opening a wave's call screen while you're in a voice channel offers to start that wave's call, and starting it moves you out of the voice channel. It no longer shows the voice room as if it were the wave's call, and no longer hides the dock, which would have dropped you from the room silently.
  - **Community settings** creates text or 🔊 voice channels; the voice option appears only when the node has voice channels on. Voice channels are left out of the "file this wave in…" menu.
- **The call dock fits a phone.**
  - **Minimised bar:** the label is one truncated line. A wrapping label had pushed the buttons off the edge at 390 px.
  - **Opened dock:** the five buttons wrap. They overflowed, and a centred row that overflows is clipped at both ends.
  - **The red buttons were never red.** `--accent-red` is not defined in any theme, so Leave and Muted had no colour. They now use `--accent-orange`, the theme's warning colour.

### Changed

- **`GET /api/waves/:waveId/call/status` answers from the roster too.** Every open wave polls it every 5 seconds, and each request called LiveKit's `ListRooms`. "Active" still covers the 30 seconds after someone asks for a token. That came from the room's creation time; it now comes from when the token was issued.
- **Wave call indicators are pushed, not polled.** Every open client asked `/api/waves/active-calls` every 10 seconds, and each request called LiveKit's `ListRooms` across the whole project, so ten people with the app open meant a LiveKit API call every second.
  - **Now:** LiveKit's signed webhooks (`/api/livekit/webhook`) feed a server-side roster (`server/lib/voice-roster.js`), and clients follow the `call_presence` WebSocket event.
  - **Fallback:** a reconcile asks LiveKit every 10 seconds, once per node, when no webhook has arrived recently. It also serves nodes with no webhook configured.
  - **Measured against LiveKit Cloud from dev** (no webhook): a headless browser joined a wave call in 0.7 s. The roster listed it, and pushed it, on the next reconcile, and dropped it within one reconcile of leaving. The poll was 15 s then and was cut to 10 s so this is no slower than before.
  - **`participants` now holds real user ids.** The old route read a field LiveKit's `Room` does not have, so it was always empty.
- **A node ignores voice rooms that aren't its own.** dev and farhold share a LiveKit project, and `ListRooms` covers the whole project. Without this rule, each node's access check would have disconnected the other's users. A test covers it.

### Verified

- `tests/voice-channels.test.cjs`, 20 tests, runs against a fake LiveKit and webhooks signed with the real SDK. It covers:
  - the migration;
  - token grants;
  - channel overrides;
  - restricted channels;
  - forged webhooks;
  - presence targeting;
  - moderation rank;
  - removal, ban and the counterfactual;
  - the room limit;
  - channel deletion;
  - idle and alone sweeps, leaving wave calls and other nodes' rooms alone;
  - the feature switch.
- Passed three times in parallel under load. Full suite and schema check pass.
- The migration ran on dev's database: 28 built-in roles gained voice.
- **Phase 2, in real browsers against LiveKit Cloud from dev** (no webhook, so presence comes from the 10 s reconcile). Two people at 390 px, each in an isolated browser context of a headless Chrome with fake camera and microphone:
  - mal joined in 1 s, muted: the server saw no published microphone.
  - The other person saw mal listed after 5–12 s, joined and unmuted, and the server saw their microphone within 7–8 s.
  - mal's MUTE MIC showed as muted in their dock within 1 s. DISCONNECT closed their dock with the toast within 1 s.
  - LEAVE emptied the roster within 6 s.
  - A voice channel created through Community settings worked, and the camera published in 4 s.
  - Starting a wave call from inside a voice channel moved mal to the wave call within 1 s.
  - No page exceptions.
- **Still needs a real phone:** background audio in the Android app, and screen sharing, which headless Chrome cannot do.

## [2.117.2] - 2026-10-15

Encrypted waves open about three times faster. An encrypted private chat on farhold was slow to open on a phone, and the cause was not the number of messages: the first page was already capped at 50, and the server answered in about 13 ms. The time went on fetching the wave's key 50 times and on a response that carried every message six times.

### Fixed

- **The wave key was fetched once per message.** Every encrypted ping carries the key version it was encrypted under. With an empty cache, each of the page's 50 pings, decrypted in parallel, fetched `/keys/all` and unwrapped the key itself.
  - **Measured on farhold:** nginx logs showed 50 simultaneous `/keys/all` requests per open of the chat, and 100 or 150 on some opens, going back to at least 2 October. Over HTTP/1.1 a browser sends six at a time, so on a phone that is several round trips before anything shows.
  - **Now one request is shared.** Concurrent callers wait on the same fetch, and each key version is unwrapped once. A ping encrypted under the current key uses the already-cached current key. `getWaveKey` is shared the same way, so a missing key also asks for redistribution once, not once per ping.
  - **Sign-out still clears keys.** A generation counter stops key work that was already in flight from writing a key back into a cache that sign-out, rotation or invalidation had just cleared. The previous code had the same race without the guard.
- **Each ping was decrypted twice.** The flat list and the tree were decrypted separately, and the tree one node at a time. Each ping is now decrypted once, and the tree takes its text from the flat result. A tree node not in the flat list is still decrypted, never shown as ciphertext.
- **The wave response carried each ping six times.** `GET /api/waves/:id` returned the tree and the flat list under the `pings`, `droplets` and `messages` names. It now sends `messages` (the tree) and `all_messages` (the flat list) once each: the names every shipped client reads and `docs/API.md` documents. The small scalar aliases stay. On farhold the chat's 50-ping page was 377 KB for 34 KB of content.
- **"Load older" could skip a ping.** Older pages are cut by `created_at`, and a stable sort left same-millisecond pings oldest-first, so the one just older than the page boundary sorted ahead of it and was skipped. Ties now keep the exact reverse of the first page's order. This is rare in normal chat, but not for bots, imports or federation bursts.

### Changed

- **nginx compresses wave and message reads.** `landing/nginx.conf` gains a `location` for `/api/waves`, `/api/waves/<id>` and `/api/waves/<id>/messages|pings` with gzip on; nginx otherwise compresses only `text/html`. Nothing else under `/api` is compressed: responses carrying session tokens or keys stay uncompressed so their size can't leak them (BREACH). See `docs/DEPLOYMENT.md` § 8.

### Verified

- **Headlessly in the running dev app,** opening a 32-ping encrypted wave as `mal`, old build against new:

  | | Before | After |
  |---|---|---|
  | `/keys/all` requests on open (dev counts CORS preflights too) | 128 | 2 |
  | Wave response | 242 KB | 82 KB |
  | Time to render, throttled to 1.5 Mbps / 150 ms | 4.8–5.7 s | 1.7–1.9 s |
  | Pings shown as "Unable to decrypt" or ciphertext | 0 | 0 |

- **Not exercised in the browser:** "load older" in an encrypted wave, because dev has no encrypted wave with more than one page for an account whose password is known. It decrypts through the same function the first page now uses.
- **`tests/wave-payload.test.cjs`** (new, 4 tests): one copy of each ping, the low-bandwidth shape, "load older", and same-millisecond pings at a page boundary. Against the old `server.js`, the shape and tie tests fail.

## [2.117.1] - 2026-10-15

Collapsed list sections now show their unread count, plus the uploads copy tool used to move farhold and PMP to their new server.

### Fixed

- **Unread counts vanished when COMMUNITIES or WAVES was collapsed.** Folding either top-level section hid its rows, and the unread badges went with them, so a folded section looked quiet however much was waiting in it. The inner groups (each community, channel, category and PINNED) already carried a total; the two top-level headings did not.
  - **The heading now shows the section's total while collapsed,** in the same pill as the group badges. Open, it shows nothing, because the rows show their own.
  - **Same split as the list.** A wave filed in one of your community channels counts under COMMUNITIES unless it is pinned (PINNED sits in the waves section); everything else counts under WAVES. Each wave contributes the same number its row badge shows.
  - **Verified headlessly** in the running app at 390 px and 1280 px, with `/api/waves` responses altered in the browser to give one community wave 3 unread and two of the user's own waves 2 and 4. COMMUNITIES showed 3 and WAVES showed 6 only while collapsed, matching the 9 on the WAVES tab, with no horizontal overflow.

### Added

- **`tools/copy-uploads-to-s3.mjs`** copies a node's local uploads into its S3 bucket under the same keys, so a node that switched to S3 can move to a new server without its `uploads` directory.
  - **Dry run by default;** `--apply` copies.
  - **Checks each copy** against the file's MD5.
  - **Safe to re-run:** files already in the bucket are skipped.
  - **Never deletes from disk.**
  - **Unservable names:** files the bucket route wouldn't serve are skipped and listed.
  - **Used on farhold** (185 files, 105.5 MB, no mismatches), on dev (86 files, 81 MB) and on PMP (12 files, 39.7 MB). Both farhold and PMP then moved to a new server with no uploads directory at all.
  - **Verified on dev:** with an existing private picture's disk copy moved aside, Cortex served it from B2 as `image/webp`, byte-for-byte, and refused it without a session.

## [2.117.0] - 2026-10-14

Uploads can live in a private S3-compatible bucket (Backblaze B2 on dev), served through Cortex behind the same wave check as files on disk. This is the first step towards moving video encoding off the VPS. **No database migration. No new app build.**

### Added

- **Private-bucket storage for uploads.** With `STORAGE_PROVIDER=s3`:
  - **Same URLs as local storage.** Every URL handed out is a Cortex URL, `/uploads/<key>` or `/api/media/<file>`, never the bucket's. A file not on disk is streamed from the bucket by `storage.stream()`, which runs only after the access check. Before, S3 mode returned bucket links: with a private bucket they failed, and with a public one they skipped the v2.104.0 check entirely. So a node could not move to B2 without either breaking its files or publishing them.
  - **Streaming.** One byte range is honoured, so players can seek. `If-None-Match` gives a 304. `Cache-Control: private, no-cache`, so the check runs on every view and no shared cache keeps a private wave's file.
  - **Content type.** Cortex decides the type from the extension, never from the type stored with the object, which came from the uploader's browser. An HTML upload is still served as an inert download.
  - **Switching storage on an existing node.** Files already on disk keep being served from disk, and links in existing messages don't change.
  - **Direct uploads.** `/api/uploads/presign` now binds the file to its wave before the browser uploads, and returns a Cortex URL. No client uses it today.
  - **Uploads no longer set `ACL: public-read`.**
  - **`S3_PUBLIC_URL` is no longer used.**

### Fixed

- **Deleting from B2 only hid the file.** B2 keeps every version of an object unless a lifecycle rule says otherwise, and a plain S3 `DeleteObject` adds a "hide" marker. Deleted attachments and **deleted broadcast recordings** stayed in the bucket, billed, and readable by anyone with the bucket's keys. `server/lib/s3-delete.js` deletes every version of exactly that key. Uploads and recordings both use it. On a provider that cannot list versions, it falls back to a plain delete.
  - **Measured.** A read-only count of PMP's recordings bucket found **2 deleted recordings still stored (3.8 MB)**. This release does not remove them; that is a separate, deliberate step.
  - **Checked on real B2.** On dev, the hidden test files were removed, and an upload followed by deleting its wave left the bucket empty about 2 s later.
- **Deleting two waves in quick succession left the second wave's files for up to 10 minutes.** The sweep ignored a request that arrived while it was running. It now runs again when it finishes.
- **A failed file delete was marked done.** `storage.delete()` swallowed errors, so the sweep marked a file removed even when the bucket had refused the delete, and it was never retried. `delete()` now returns `false` when the file may still exist, and the sweep leaves that file queued.

### Verified

On dev against the real `cortex-dev` B2 bucket (private, key limited to that bucket):

- an upload to a private wave landed in the bucket and not on disk;
- the uploader got the exact bytes as `image/png`;
- a throwaway account outside the wave got 404, no session got 401, and the bucket's own link got 401;
- a voice message seeked (206, `bytes 0-99/3000`) for the uploader and was refused to the outsider;
- deleting the waves removed the files from B2, with no hidden copy left.

The throwaway account was deleted afterwards.

### Tests

`tests/s3-uploads.test.cjs` (new) runs Cortex against an in-process bucket that is versioned the way B2 is:

- URLs and storage, member/outsider/no-session access, Range, 304, HTML served inert, public waves, files from before the switch, missing files and traversal, and voice messages;
- **counterfactuals:**
  - without the wave check, an outsider gets the S3 file;
  - with the old sweep, a wave deleted mid-sweep keeps its file, and a refused delete is never retried;
  - with a plain delete, a hidden version is left behind.

486/486 tests pass.

## [2.116.2] - 2026-10-14

**Security fix. No schema change; a start-up repair binds existing recordings. No new app build.**

### Security

- **Recorded video and voice messages in private waves were playable by any account on the node.** Two gaps combined:
  - **`/api/media` checked only that the caller was signed in.** Recordings are served from there on nodes that store files locally (farhold and PMP both do), so the v2.104.0 rule that a wave's files are served only to people who can read that wave never applied to them.
  - **The video upload never recorded its wave.** The video branch of `/api/uploads/media` converts the file with ffmpeg and returned without calling `bindUploadToWave`. The audio branch has bound since v2.104.0. With no binding, the same file under `/uploads/media/` was also treated as a public legacy file, readable with no session at all.
  - File names are the uploader's id plus a millisecond timestamp, so a URL had to be known rather than guessed. Even so, a private wave's recordings were not behind the gate they were supposed to be behind.
- **Fixes:**
  - `/api/media` now applies the same check as `/uploads`. The check moved into one function, `attachmentRefusal()`, which both routes call so they cannot drift.
  - Video uploads are bound to their wave, and fail closed like every other upload: if the binding can't be written, the file is deleted and the upload refused.
  - Profile videos name no wave and stay public, as before.
- **Existing recordings are repaired at start-up.**
  - A recording's URL is stored in `pings.media_url` in the clear, even in encrypted waves, so the server knows which wave each one belongs to.
  - At every boot, local recordings with no binding are bound to their ping's wave. This includes voice messages from before v2.104.0.
  - Only files named for the ping's own author are bound. A ping can carry any `media_url`, and binding somebody else's profile video into a private wave would hide it from everyone outside it.
  - The repair is silent once there is nothing left to bind, which is the expected state from now on (the v2.105.1 pattern).
  - A read-only count before release: **prod has 17 recordings to bind** (12 video, 5 voice; 10 in non-public waves). None were skipped. PMP has none.
- **Not covered:** a recording whose ping was deleted while its wave survived has no record of its wave, so it stays as it was (any signed-in account, by URL). Recordings stored in S3 are served by the bucket, not by Cortex. Neither production node uses S3 for uploads.

### Tests

`tests/media-access.test.cjs` (new, 7 tests), each with a counterfactual against a copy of the server with that part of the fix removed:

- a voice message plays for members and is refused to an outsider; without the `/api/media` check the outsider gets it;
- a video message is gated under both `/api/media` and `/uploads/media`; without the binding it is public under `/uploads` with no session;
- a profile video stays public;
- recordings planted before the server's first boot are bound by the repair, and a file not named for the ping's author is left alone; without the repair they stay open.

The video tests need ffmpeg and skip without it. The CI runner may not have it; the voice and repair tests cover the gate either way.

`tests/attachment-access.test.cjs`: the counterfactuals that strip the gate now look for it inside `attachmentRefusal()`.

## [2.116.1] - 2026-10-13

**No database migration. No new app build.**

### Fixed

- **User management: a selected user's actions now open directly under that user.** They were drawn after the whole search results list, so choosing the top user of several meant scrolling past every other result to reach RESET PASSWORD, BAN and the rest. The confirmation steps ("Reset password for @…?") open there too. The actions block is unchanged; it is rendered after the selected row instead of after the list.

### Verified

Driven headlessly on dev at 390 px with a search returning five users:

- tapping the top user put its actions 4 px under the row, ahead of the second user;
- a confirmation opened in the same place, and CANCEL returned to the actions;
- tapping the user again closed them;
- no account was changed, no console errors, no sideways scroll.

466/466 tests pass.

## [2.116.0] - 2026-10-13

The admin tools get the v2.115.0 treatment: everything collapses, there are no category icons, and they sit in two logical places. **No database migration. No new app build.**

### Changed

- **ADMIN PANEL is replaced by two Settings categories:**
  - **MODERATION** (moderators and admins): user management, reports, appeals, activity log.
  - **ADMINISTRATION** (admins only), in this order: instance defaults, federation, invitations, handle requests, public portal, events calendar, crawl bar config, system alerts, alert subscriptions, bots & webhooks, support tickets, privacy & encryption.
  - Who can see what is unchanged.
  - The single panel would have put each tool's own sections four boxes deep, too narrow for forms on a phone. Two categories keep tools at the same depth as everything else in Settings.
- **Every tool now uses `CollapsibleSection`.** Thirteen of the fifteen drew their own header and SHOW/HIDE button by hand, each in its own colour. The conversion replaced only the header and the `{isOpen && …}` wrapper. A whitespace-blind diff of each file shows nothing else changed.
  - Appeals keeps its pending count as a badge.
  - Activity log's 7-day summary moves from the header into the section, because it was too long for a phone header.
- **Groups inside tools collapse too**, one open at a time:
  - **Instance defaults:** appearance defaults, notification defaults, features, branding, terminology, timezone, sessions & security. They had ▸ markers that looked clickable but weren't.
  - **Federation:** status & identity, cover traffic, request docking, incoming docking requests (when there are any) and allied ports.
  - **Invitations:** new invitation; issued, with a count badge.
  - **Bots & webhooks:** wave posting tokens, with a count badge.
- **Titles are plain:** FEDERATION rather than "THE VERSE", REPORTS rather than "REPORTS DASHBOARD", APPEALS rather than "MODERATION APPEALS".
- **No category icons:** the title icons 📊 🚨 🎫 ◇ 🤖 🌐 🔐, the Privacy dashboard's 📧 👥 🔔 🚀 📇 📡, the 🤖 on each bot, 🔑 on posting tokens, 📋 on copy buttons (the icon-only one now reads COPY), 📈 🌡️ ◆ in crawl bar config, the 🔒 after encrypted waves (now "(encrypted)"), and the ↻ on refresh buttons.
  - **Kept**, because they carry meaning: the alert priority icons 🚨 ⚠️ 🎉 (they are what an alert shows in the crawl bar), warning ⚠️, ✓/✗ results and ✕ buttons.
- **`CollapsibleSection`:** its SHOW/HIDE button no longer wraps onto two lines when a long title shares the row, which happened at the third level on a phone.
- **Docs:** CLAUDE.md, README, DEPLOYMENT.md and `.env.example` now say *Settings → ADMINISTRATION → …* instead of *ADMIN → …*.

### Verified

Driven headlessly on dev as an admin, at 390 px and 1280 px:

- every category, every admin tool and every group inside a tool was opened in turn;
- all render, with no console errors and no sideways scroll;
- screenshots of Instance defaults → Features and Federation → Status & identity at 390 px read cleanly.

The moderator-only view (MODERATION without ADMINISTRATION) uses the same `canAccess` checks as before, but was not driven as a moderator account. 466/466 tests pass.

## [2.115.0] - 2026-10-13

Settings reorganised: every category and sub-category collapses, related settings sit together, no category icons, and SIGN OUT in the Profile header. The admin panel is unchanged. **No database migration. No new app build.**

### Changed

- **The order of Settings is now:**
  - **PROFILE**, with CHANGE HANDLE as a sub-category;
  - **NOTIFICATIONS**: IN-APP, PUSH and EMAIL;
  - **APPEARANCE**, formerly Display preferences: THEME, TEXT & LAYOUT, EFFECTS and the ping options;
  - **CRAWL BAR**, **VIDEO FEED**;
  - **MEDIA SERVERS**: JELLYFIN / EMBY and PLEX;
  - **SECURITY**: password, two-factor, E2EE recovery key and active sessions;
  - **PRIVACY & SAFETY**: blocked and muted users (moved out of Security) and MY REPORTS;
  - **ACCOUNT**: EXPORT MY DATA and DELETE ACCOUNT;
  - then the admin panel and ABOUT.
- **Everything collapses.** Notifications, My Reports and Account Management were hand-rolled or fixed panels; they are now `CollapsibleSection`s like the rest. One category is open at a time, and one sub-category within it. Opening another category closes the sub-category too.
- **Profile starts open**, and its header carries **SIGN OUT** whether it is open or closed. It replaces the SESSION panel at the bottom. `CollapsibleSection` gained a `headerAction` slot for it.
- **No category icons.** 🔒 Security, 📺 Media servers, the notification-type glyphs, 📲/✉️/📅, 📈/🌡️ in the crawl bar, ⊘/🔇 on blocked and muted, 🔑/🔐 on the MFA and recovery headings, and 📦/⚠️ on the account headings are gone.
  - On/off buttons all read ▣ ENABLED / ▢ DISABLED. Some showed 🎄, 🔔 or ✉️.
  - Warning callouts keep ⚠️, and status ticks keep ✓, because those carry meaning.
  - The admin panel was left as it is, by request.
- The heading is SETTINGS, not PROFILE SETTINGS. Inside Notifications, the master switch is labelled ALL NOTIFICATIONS.
- The Jellyfin, Plex and My Reports panels take a `hideTitle` prop, so they don't repeat the sub-category's title.

### Fixed

- **Blocked and muted users always showed as empty.** The lists loaded only when a `showBlockedMuted` flag was set, and nothing ever set it. They now load when the sub-category opens.
- The hint under "Suppress while viewing" showed its template code: ``Don`t show ${T.wave} activity…``.

### Verified

Driven headlessly on dev at 390 px and 1280 px. Every category and every sub-category was opened in turn: all render, with no console errors and no sideways scroll. Opening BLOCKED & MUTED USERS now requests `/users/blocked` and `/users/muted`. The v2.114.1 encryption run was repeated with the new SIGN OUT button. It still leaves no `farhold_e2ee_*` entries, and signing back in still unlocks by itself.

## [2.114.1] - 2026-10-13

Two encryption fixes, both in `client/e2ee-context.jsx`. **No database migration. No new app build.**

### Fixed

- **Coming back from the node's About page asked for the encryption passphrase again** (reported on Android: About this node, then swipe back). The same happened coming back from watching a broadcast, the broadcast studio or a recording.
  - **Cause:** those are full-page routes outside the app shell, so the encryption gate unmounts and re-checks on return. The re-check could only restore a key from storage once per page load. After that it asked the server whether encryption was set up, and treated "yes" as "ask for the passphrase", although the key was still unlocked in memory.
  - **Fix:** the re-check keeps a key that is already unlocked.

### Security

- **Signing out from Settings left the encryption key on the device.** Only the logout button on the unlock screen cleared it. Settings → LOGOUT, a revoked session and an expired session all left:
  - the unlocked private key in memory, until the page was closed;
  - the remembered copy in `localStorage`, stored next to the session key that decrypts it, until it expired (by default, when the 90-day session would have ended).
- **Fix:** the encryption layer now clears both whenever the sign-in token goes away, whatever the route. The token is read from storage at start-up, so an app that starts signed out also clears any key that an earlier sign-out left behind.
- **This was a precondition for the fix above.** Keeping an in-memory key is only safe if signing out always removes it. Otherwise the next account to sign in on the same page would have been handed the previous person's key.

### Verified

Driven headlessly on dev at phone size. On the 2.114.0 build, the run showed both bugs: back from `/about` showed the unlock prompt, and all five `farhold_e2ee_persistent_*` entries survived Settings → LOGOUT. On this build:

- back from `/about` stays unlocked;
- reopening the app still restores the remembered key without asking;
- signing out leaves no `farhold_e2ee_*` entries;
- signing back in is unlocked by the login password with no prompt.

466/466 tests pass.

## [2.114.0] - 2026-10-12

An About section under Settings that reports the installed app's version as well as the web app's and the server's. **No database migration. No new app build needed.**

### Added

- **Settings → ABOUT** (`client/src/components/settings/AboutPanel.jsx`). It shows:
  - **Web app:** the screens' version. The Android and desktop apps load these from the server, so this always matches the server, whatever app is installed.
  - **App:** the installed shell's version and build number. Android and iOS ask `@capacitor/app`'s `App.getInfo()` through `window.Capacitor.Plugins.App` (never an import, which stubs `window.Capacitor` in browsers); desktop asks the existing `electronAPI.getAppVersion()`. Shows "Web browser" in a browser. This is the only place that tells you whether someone is still on an old APK.
  - **Server:** version and node name from `/api/server/info`.
  - Links to this node's `/about` page (in-app navigation), the Cortex website (farhold.com), the GitHub repository and its release notes.
  - **COPY FOR SUPPORT:** the versions and the user agent, for pasting into a support request.
- When the installed app and the web app differ, a line explains why, so a mismatch isn't mistaken for a failed update.

### Changed

- **The version is no longer in the header or the desktop footer.** It lives in Settings → About.

### Verified

- `App.getInfo` is compiled into the released v2.113.0 APK (`com/capacitorjs/plugins/app/AppPlugin` in `classes.dex`, `@capacitor/app` in `capacitor.plugins.json`). So this works in the app already installed, with a server deploy and no new build.
- Driven headlessly at 390 px wide in three modes: a browser, an Android stand-in (an `App.getInfo` stub) and a desktop stand-in (an `electronAPI` stub). Each shows the right rows with no sideways scroll, and the node link opens `/about`. The real Android app's reading of `App.getInfo`, and external links opening in the system browser, still need checking on a phone.

## [2.113.3] - 2026-10-11

A security fix and dependency advisories found while bringing the documentation up to date, and the documentation pass itself. **Database migration:** one new table (`attachment_tombstones`) and one trigger. **New app builds:** Capacitor's own advisory needs a new APK.

### Security
- **Deleting a private wave made its attachments public.**
  - **The bug:** deleting a wave cascades to its `attachments` rows, but the files stay in storage. `/uploads` reads a file with no row as a pre-v2.104.0 upload and serves it publicly.
  - **Reproduced on dev:** a file in a private wave answered 401 without credentials, and 200 to anyone once the wave was deleted.
  - **The fix:** a trigger now writes a tombstone for every bound attachment whose row is deleted, by whichever path (wave delete, thread clean-up, account deletion). `/uploads` refuses tombstoned paths, and a sweep (straight after a wave delete, then every 10 minutes) removes the files.
  - **Tombstones are kept after the sweep,** because `storage.delete` cannot report failure. The refusal must not depend on the file actually being gone.
  - **Never acted on "a file with no row":** that also describes every legitimate legacy upload, the same reasoning as `recording_deletions`.
- **No real exposure found.** A read-only scan of every node, counting message-folder files uploaded since v2.104.0 that have no attachment row, found **none** on production, PMP, QA or port1. The only one anywhere was the dev probe, now removed. So the bug existed, but no wave with attachments had been deleted yet.
- **Dependency advisories, all fixed within existing version ranges** (lockfiles only, `npm audit fix` without `--force`). The CI dependency-audit job had been failing on every run since at least 2026-10-05, unnoticed because merges use `--admin`.
  - **Server:** `proxy-addr` 2.0.8 (critical, IP spoofing via IPv4-mapped IPv6), `nodemailer` 10.1.0, `sharp` 0.35.5, `@grpc/grpc-js`, `@fastify/busboy`, `source-map-js` (high), and `multer` 2.4.0 (moderate).
  - **Client:** `@capacitor/android` and `@capacitor/ios` 8.5.3 (critical: remote content loadable at the app origin through the internal proxy path), `brace-expansion` (high), `proxy-addr` and `dompurify` 3.4.16.
  - **Both** now report 0 vulnerabilities.
- **The Capacitor fix is native, so it needs the new APK.** The v2.113.0 app was built on 8.1.0.

### Documentation
- **CLAUDE.md** brought from v2.86.0 to now.
  - **Corrected two false claims:** that there is no CI (there has been since v2.89.0), and that the LiveKit variables are missing from `.env.example` (they're there).
  - **Added:** restarting `cortex-web`, draft-first releases and the never-delete rule, the backup script, the external release checks, the attachment model, entity-encoded text, Communities, broadcasts, lazy loading and `serve.mjs`, and the native plugin rule.
- **README** brought current through v2.113.
  - **Added:** Communities, broadcasts and recording, attachments, reactions and emoticons, staff roles, announcement waves, attendance, followers, and machine-readable public pages.
  - **Fixed:** the demo account list (three accounts that were never seeded), the email providers, and the crawl-bar keys, which now only seed the admin settings.
  - **Corrected the claim that E2EE covers attachments.**
- **docs/DEPLOYMENT.md**
  - It started the client with `pm2 serve --spa`, which drops page metadata, the no-JavaScript fallback and real asset 404s. Production runs `serve.mjs`.
  - Its update steps restarted only `cortex-api`.
  - **Added:** broadcast and recording setup, and the external release checks.
- **docs/API.md:** the file, media and presign uploads, `waveId` binding, `/api/attachments/session|bind`, inline-served types, deleted-wave behaviour, the broadcast client pages and `?orientation=`.
- **docs/PRIVACY.md** corrected and extended.
  - **Corrected:** it said *all* messages are end-to-end encrypted. Encryption is per wave.
  - **New section:** attachments, broadcasts and recordings are not end-to-end encrypted.
  - **Added:** email followers, retention, LiveKit and S3 as third parties, and the attachment cookie.
  - **Known gap, stated plainly:** deleting an account does not yet delete its profile picture and video files. Added to the roadmap.
- **docs/BUILD-NATIVE.md:** the app loads the live server, so web changes need a deploy, not an APK. Added our native plugins and how to reach them, version codes, draft-first and immutable releases, and checking an APK's version and certificate.
- **OUTSTANDING-FEATURES.md** brought current, with the open near-term items. `docs/BACKLOG.md` is marked superseded.

### Verified
- 466/466 tests pass. The new attachment test has a counterfactual: with the fix stripped from a copy of the server, the deleted wave's file is served (200) and stays on disk.
- On dev, the probe went from 401 to 404 after deletion, and the file was removed.
- After the upgrades:
  - an image upload through the new sharp (1600×900 PNG to a 1200×675 WebP);
  - the inline players and the Go Live orientation flow re-checked in the real app;
  - the Android app compiles against Capacitor 8.5.3;
  - the client builds;
  - both audits are clean.

## [2.113.2] - 2026-10-11

### Changed
- **Attached audio and video show the player only, not the player plus a download card.** The player's own ⋮ menu downloads the file. Jared confirmed this in the Android app with an MP4, which corrects my v2.112.0 assumption that the app's player had no download. The card's filename and size remain as a small caption under the player.
- **Files that can't play keep the full download card as before.** These are FLAC/AAC, PDFs, archives and so on; the pass only matches playable extensions.
- **Trade-off, accepted:** iPhone/iPad Safari's player has no download option, and neither does Firefox's audio player, so those readers can play but not save a playable attachment.

### Verified
- On dev, in the real app at phone size: a wave with `tone.mp3` and `clip.mp4` shows 2 players, 0 media cards, and the captions `tone.mp3 · 71.1 KB` and `clip.mp4 · 93.4 KB`, with no errors.

## [2.113.1] - 2026-10-10

Tested on PMP: zoom worked well, but the orientation needs to be set **before** the broadcast starts. In v2.113.0 the studio went live the moment it opened, so the only rotate button was mid-broadcast. Turning there changes the picture's shape for every viewer and in the recording.

### Added
- **Orientation in the Go Live dialog:** LANDSCAPE (the default), PORTRAIT or AS HELD. The screen turns as you tap START BROADCAST, so the studio opens already turned. The browser only allows full screen, which turning needs, from inside the tap itself. Shown only on devices that can be turned.

### Changed
- **The studio waits for the screen to finish turning before starting the camera** (up to 1.5 s), so the first frames, and the recording that opens on them, are already the right shape. It locks the chosen orientation again on arrival, so a phone that was already sideways is held there.
- **Go Live now opens the studio without reloading the page.** A reload leaves full screen, and in a browser that also drops the orientation lock.

### Verified
- Drove the real app on dev in headless Chrome at a phone size (390×844): Go Live → LANDSCAPE → START BROADCAST.
- The order of events was: orientation lock, full screen, lock again in the studio, then the camera.
- No page reload (same document), the URL carried `?orientation=landscape`, no errors, and 464/464 tests pass.
- Desktop headless Chrome refuses the actual turn (`NotSupportedError`; it has no screen to turn). The turn itself still needs checking on a phone.
- No native change: the v2.113.0 Android app picks this up from the server.

## [2.113.0] - 2026-10-10

Reported from a phone: when streaming with the phone held sideways, the Android app wouldn't rotate and the camera couldn't zoom.

### Added

- **Rotate button in the broadcast studio** (▭ LANDSCAPE / ▯ PORTRAIT). It turns the screen even when the phone's auto-rotate is off.
  - In the Android app it uses a new native plugin, `CortexOrientation` (`OrientationPlugin.java`, registered in `MainActivity`). A WebView can't lock orientation itself, and nothing in the app ever asked for landscape, so it followed the system setting. The plugin uses the *sensor* landscape and portrait modes, so landscape still follows which way up the phone is held. **This part needs the v2.113.0 APK.** An older installed app falls back to the browser route.
  - In a browser it uses the Screen Orientation API, going full screen first because Chrome only allows locking orientation in full screen.
  - Leaving the studio, or ending the broadcast, hands rotation back to the phone.
- **Studio layout for a phone held sideways:** the controls move to a 250 px column on the right, so the camera preview keeps the full height instead of sitting above a tall control panel.
- **Camera zoom in the studio:** a zoom slider over the preview (🔍 1.0×–max), plus **pinch on the preview**, as in a camera app. It drives the camera's own zoom (`applyConstraints({ advanced: [{ zoom }] })`). The camera is opened with `zoom: true`, which is how Chrome is asked for zoom control. The slider appears only where the camera reports a zoom range, and is read again after *Flip*.
- **Viewers:** full screen in the Android app now turns to landscape through the same plugin. Leaving full screen by gesture or Back lets the phone turn freely again.

### Verified

- In headless Chrome on dev, with a live broadcast and a phone-sized window:
  - **Portrait (390×844):** controls along the bottom, and a "▭ LANDSCAPE" button.
  - **Sideways (844×390):** layout switches to a row, with a 250 px control column and a 594×356 preview; the button reads "▯ PORTRAIT".
  - **Zoom**, against a simulated camera reporting 1–5× (the fake test camera has no zoom):
    - the slider appeared, and setting it to 3 asked the camera for 3.0×;
    - pinching out stepped 3 → 3.6 → 4.2 → 5 and stopped at the maximum;
    - pinching in halved it to 2.5.
  - **Rotate:** the page went full screen and locked to landscape, with no errors.
  - With the real fake camera, the slider correctly stays hidden.
- The Android project compiles with the plugin (`compileReleaseJavaWithJavac`).
- **Not verified on a real phone:** the native rotation and real camera zoom. No Android emulator is available here. Zoom support depends on the phone's camera and on Chrome/WebView exposing it.
- 464/464 tests.

## [2.112.1] - 2026-10-08

Same code as 2.112.0, re-versioned so the app builds could be published.

### Release

- **App builds are back:** Android (APK, and AAB for the Play Store), Windows, and Linux (AppImage x64/arm64, .deb, .rpm). These are the first since v2.81.4. The apps load the live site at runtime, so they were already running current features; these bring the installed version and app shell up to date. The APK is signed with the same key as v2.81.4, and its build number (2112001) is higher, so it installs as an upgrade. macOS builds need a Mac and aren't included.
- **Why there's no 2.112.0 release page:** v2.112.0 was published as a server-only release. This repository has immutable releases, so binaries can't be added to a published one. The recorded workaround was to delete it, recreate it as a draft, upload, and publish. The last step failed: GitHub refuses to publish any release on a tag that once had an immutable release, even after deletion (`HTTP 422: tag_name was used by an immutable release`). The v2.112.0 tag still exists, but its release page is gone, so the v2.112.0 announcement link no longer works. `client-build-cortex.sh` no longer suggests that workaround; a published version that needs binaries gets a new patch number instead.

## [2.112.0] - 2026-10-08

### Added

- **Attached audio and video play in the conversation.** An MP3 or MP4 sent as a file used to be just a download card. Now a player appears above the card: an audio player for `.mp3`, `.m4a`, `.wav`, `.ogg`, `.oga`, `.opus`, and a video player for `.mp4`, `.webm`, `.m4v`, `.mov`. Both have play, seek and volume, and the video player has full screen. The card stays underneath for saving the file.
  - **Display-time only, in `MessageWithEmbeds`.** Stored messages are unchanged, so every attachment already sent gets a player too, in encrypted waves as well (the server never sees those messages). No server change was needed: these extensions were already on the server's renderable list, so they're served with their real type and support partial requests, which the player needs to seek. The wave-membership check on `/uploads` applies to every request the player makes.
  - Formats are limited to ones browsers play *and* the server serves inline. Anything else (`.mkv`, `.avi`, `.flac`, `.aac`) is sent as a forced download and could never play, so it keeps just the card.
  - `playsinline` is now allowed through the client sanitizer, so an attached video plays inside the message on an iPhone instead of jumping to full screen.
- Files are still limited to 25 MB, so long videos won't fit as attachments.

### Verified

On dev, in a private wave behind the attachment access check, I sent a 6 s MP3 and a 6 s 640×360 MP4 through the real composer in headless Chrome. Both loaded with the right duration, played, and seeked to 4 s. The server answered every request with `206` and the right type (`audio/mpeg`, `video/mp4`), and the download card stayed below each player. 464/464 tests.

## [2.111.0] - 2026-10-08

### Added

- **An uploading screen, with progress.** On a slow connection a picture, file or recording used to sit behind nothing more than a disabled button, with no sign it was moving. People refreshed, and the refresh silently threw the upload away. Every upload — pictures, files, voice and video recordings, profile pictures, profile videos — now shows a screen with:
  - the file name, a progress bar, the percentage, KB/MB sent of the total, and the time left (estimated from the speed so far, after a couple of seconds);
  - **"Keep this page open. Refreshing, closing or leaving it will cancel the upload."**;
  - **Cancel**, and **Keep browsing**, which shrinks it to a small pill at the top ("UPLOADING 59%") that reopens the screen when tapped. Only leaving the page cancels an upload; browsing doesn't;
  - once every byte has gone, "Uploaded — the server is finishing up…", because videos are transcoded before the server answers.
  - It appears only after 600 ms, so a quick upload on a good connection doesn't flash it.
- **Leaving mid-upload now asks first.** While anything is uploading, refreshing, closing the tab or navigating away brings up the browser's "Leave site?" prompt. The in-app "update available → reload" button asks too. The guard is removed as soon as nothing is uploading.
- **The access token is refreshed before a long upload rather than failing at the end of it.** If the token expires within five minutes it is rotated first, and a `TOKEN_EXPIRED` answer is retried once. Before this, an upload slower than the rest of an hour-long token was refused after sending every byte.

All nine upload call sites now go through one module, `client/src/utils/uploads.js`. It uses `XMLHttpRequest`, since `fetch` cannot report upload progress.

- **A finished upload goes back to the message box it came from**, wherever the person is when it finishes. The app reuses one wave view for every wave, so inserting into "the composer" put a picture into whichever wave happened to be open. Its members couldn't even load it, because the file is bound to the wave it was uploaded for. If no wave was open, the picture was simply lost. Each upload now names its target — the wave plus the message box: the wave's own, a thread's, or a focused message's — and waits until that box is on screen. If a thread panel has since closed, the wave's main box takes it.
  - Finishing while you're in another wave shows **"✓ photo.jpg finished uploading. It is waiting in the message box of *Wave name* — open it to send."** On returning, it's in the box with "Picture finished uploading — it's in the message box, ready to send".
  - The first version of this delivered the picture into a composer the wave view then threw away: it shows a spinner while a wave loads, and then mounts a fresh composer. A host now refuses a delivery until its own wave has loaded, and the upload is offered again shortly.

### Fixed

- **Pictures uploaded from the focus view or a thread panel were never bound to their wave.** These two upload paths didn't send the wave ID, so the v2.104.0 wave-membership gate on `/uploads` had nothing to bind them to. A file nobody can attribute to a wave stays public, as legacy files do. They now send it, like the main wave view always has.

### Verified

On dev, driving the real app in headless Chrome with upload speed throttled to 64 KB/s, using a 987 KB picture:
- Nothing appeared at 300 ms. At 3 s the screen showed 19% with "~13 s left", and at 7 s 45% with "~9 s left".
- A refresh brought up the browser's leave-page prompt. Declining it left the upload running at 55%.
- *Keep browsing* shrank it to an "UPLOADING 59%" pill, and the pill reopened the screen.
- **Browsing mid-upload:** an upload was started in *Test Public Wave*. *Keep browsing* was pressed, then the list, then *Test mptc wave* was opened (pill at 38%). When the upload finished, that wave's message box stayed empty and the notice named *Test Public Wave*. Reopening *Test Public Wave* showed the picture's link in its box, with the "ready to send" message. The first run of this test found the composer bug described above.
- The upload finished, and the picture's link was in the message box.
- *Cancel* closed the screen with no error message and left the message box empty.
- With nothing uploading, a refresh gave no prompt.
- 464/464 tests.

### Fixed — tooling

- **`tools/backup-release-db.sh` could back up the wrong file and still say "verified".** It took the first `data/*.db` in alphabetical order. Dev and QA both carry a stale, unused `data/cortex.db`, which sorts before the live `farhold.db`, so on those two boxes the release backups were copies of that file. On QA, the "v2.109.0 backup" was its January `cortex.db`; on dev it was an empty file that still printed "verified". farhold, PMP and port1 have only `farhold.db` and were never affected. The script now backs up `data/farhold.db` — the file the server opens — or `DB_FILE` if set. It also **fails if the snapshot has no `users` table**, since a clean integrity check on an empty or foreign file proves nothing. The v2.110.0 backups for dev and QA were taken by hand from `farhold.db` and verified (dev 8 users / 612 pings; QA 11 users / 390 pings).

## [2.110.0] - 2026-10-06

Live broadcasts can now be **recorded**. LiveKit Egress writes each recording straight into an S3-compatible bucket (Backblaze B2 in production), and members of the wave watch it afterwards from a recording page. **Database migration:** seven new columns on `broadcasts`, one new table and one trigger — take the verified backup first.

### Added

- **Record a broadcast.** *Go live* has a **Record it** box, ticked by default, wherever the server has storage configured; where it doesn't, the box is not offered and nothing else changes.
  - Recording starts when the studio's camera is actually publishing, not when the broadcast is created, so the file doesn't open on several seconds of black while the performer gets ready. Reopening the studio after a dropped connection leaves a running recording alone. Starting is atomic, so a retry or a second tab cannot start two recordings.
  - The studio shows **● REC** while recording. If recording wasn't ticked, or failed to start, a *Start recording* / *Retry* button appears.
  - **Ending the broadcast stops the recording first**, then closes the room, so the file ends where the performer pressed End. A sweep notices when LiveKit has finished writing the file, about 5 s later on the live test, and then **posts "🎬 Recording of … is ready to watch" with a link to the wave**.
  - **`/recording/:id`** plays it with the browser's own controls (seek, full screen, picture-in-picture), with a duration and, for the performer or wave staff, *Delete recording*. While the file is still being finished, the page says so and checks again by itself.
- New settings `RECORDING_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY` and `_SECRET_KEY`. Recording is offered only when all five are set *and* LiveKit is configured. Files are stored at `<node name>/broadcasts/<id>.mp4`, so several nodes can share one bucket.

### Design notes

- **Room composite, not participant egress.** A participant egress follows one connection and ends when it drops, so a performer whose phone hopped from wifi to mobile data mid-show would lose the rest of the recording. A room composite records the room for as long as it exists, and only the performer can publish into a broadcast room, so it records exactly the show. Viewers are hidden and never appear in it.
- **The bucket stays private; viewing goes through Cortex.** `GET /api/broadcasts/:id/recording` checks wave membership and returns a four-hour stream URL. A `<video>` element cannot send an Authorization header, so that URL carries its own token. The token deliberately has no `userId` claim, so it can never pass as a login (tested). `GET /api/recordings/:id/stream` checks the token *and* wave membership again on **every request**, so someone removed from the wave loses a link they already hold (tested). It also proxies single byte ranges so the player can seek, and the storage keys never reach a browser.
- **The server writes the "ready" ping in plaintext even in an encrypted wave**, like an event card, because it has no wave key. It contains only the broadcast title and a link, both of which the server already holds.
- **Deleting a wave deletes its recordings' files too, without guessing.** The broadcast rows cascade away, but files in the bucket can't. A trigger on `broadcasts` queues the file key of any row deleted for any reason into `recording_deletions`, and a ten-minute sweep deletes exactly those files. A first draft instead deleted files with no matching row; that was rejected because a wiped or restored database would then erase every recording on the node — the same "rows existing ≠ rows readable" lesson as v2.105.5.

### Verified

- **Against real LiveKit Cloud and the real B2 bucket, from PMP:** headless Chrome published a fake camera and microphone into a throwaway room; Cortex's recorder started a room-composite egress, stopped it after about 30 s, and settled it as **27.5 s, 3,996,214 bytes, `video/mp4`, `Content-Disposition: inline`**. A range read returned a valid `ftyp` header, and the test file was then deleted. An earlier attempt with nobody in the room ended "Start signal not received" — a room composite waits for a publisher — which is why recording starts from the studio after publishing.
- `tests/broadcast-recording.test.cjs` (13 cases) runs the server against a local fake of LiveKit's Twirp API and of path-style S3. It covers:
  - capability reporting, and that asking to record doesn't start anything before the camera is up;
  - who may start a recording, and that starting twice gives one egress, with the key in this node's prefix;
  - stop on end, then settle, then the ping posted to the wave;
  - full and ranged streaming;
  - the stream token refused as a login, refused for another recording, and refused when a session token is used in its place;
  - outsiders refused, and a removed member's held link going dead;
  - deletion from the bucket;
  - the trigger queuing the key when the wave is deleted.
- Dev, which has no bucket: `GET /api/broadcast-capabilities` → `{"recording":false}`.
- 464/464 tests.

## [2.109.0] - 2026-10-06

*(This entry was added in v2.110.0; the release itself shipped without one.)*

Stream a performance to a wave, full screen. **Database migration:** new `broadcasts` table.

### Added

- **Go live** from a wave's ⋮ menu: give it a title, optionally attach one of the wave's events, and optionally open a public link. Members are notified (`broadcast_started`, with push), and the wave shows a **● LIVE — Watch** bar.
- **One performer, many hidden viewers**, in a LiveKit room of the broadcast's own (`broadcast-<id>`), never the wave's call room. The performer holds the only publishing token; viewers get subscribe-only, `hidden` tokens, so they appear in no participant list and can't be seen or heard. The issued tokens' grants *are* the access control, and the tests decode them.
- **The studio (`/broadcast/:id`):** camera preview, mic and camera switches, front/back camera, a live viewer count, the public link, and End broadcast. **Music mode** is on by default: browsers tune microphones for speech (echo cancellation, noise suppression, automatic gain), and those treat sustained notes and applause as noise. It turns them off and publishes high-quality stereo. Closing the page doesn't end the broadcast, so a dropped connection is recoverable.
- **Watching (`/watch/:id`, public `/live/:token`):** the real Fullscreen API on the whole player, falling back to the `<video>` element on iOS Safari, with landscape lock on phones, tap for sound and fading controls.
- **Public link:** no account needed. It can be withdrawn at any time; re-opening it mints a *new* link; it dies with the broadcast; it requires the Public Portal; and it is rate-limited per address. Each broadcast has a viewer cap (`BROADCAST_VIEWER_CAP`, default 100), because LiveKit bills per participant-minute and a leaked link must not run up an unbounded bill. Event pages show **Watch live now** while it is open.
- **Off by default.** This is an opt-in instance feature (`broadcasts`), because it costs money per viewer and adds a public surface. LiveKit loads on demand.

### Verified

- 11 server tests; end to end on dev with real LiveKit in two browsers (publish, guest watches, sound, true full screen, audience count, end → link 404). 451/451 tests.

## [2.108.0] - 2026-10-05

Closes the last three open items in the Communities security register — **002**, **016** and **021** — leaving only the deliberate and informational entries (020, 022, 023). **Database migration:** one new table and four new columns; take the verified backup first.

### Security

- **[SECURITY] CORTEX-COMM-002 — a cross-port sign-in now finishes in the browser that started it, with the code issued for it.** Two gaps remained after the v2.103.2 and v2.105.3 fixes:
  - *Login fixation.* Nothing tied a pending sign-in to a browser. An attacker could start a sign-in on a guest node, approve it at their own home node with their own account, and send the resulting callback link to a victim, whose browser completed it and was signed in **as the attacker** — so whatever the victim then wrote went into the attacker's account. Initiate now sets a random secret in an HttpOnly, SameSite=Strict cookie scoped to `/api/cross-port` and stores only its SHA-256; completing the sign-in requires the same browser to present it.
  - *Code injection.* The home node never checked that a code belonged to the request being completed, so a code approved for one sign-in could finish another. The guest now sends the request id and nonce with the exchange, and the home node refuses — without spending the code — unless they match.
  - *Deny was an open redirect.* `/api/cross-port/deny` built its redirect from a browser-supplied `callbackUrl`, the shape fixed for approve in v2.103.2; and the approval page fell back to the link's own `callback` parameter. Both now use only the peer's registered address.
  - **Every node must run this version for cross-port sign-in between them**: an older guest does not send the request binding, and a newer home node refuses without it. A sign-in pending during the upgrade (five-minute lifetime) is refused, not grandfathered.
- **[SECURITY] CORTEX-COMM-016 — a Community change and its audit record commit together.** All 30 mutation sites ran the change and the audit insert as separate statements, so an audit failure (a full disk, a locked database) left the change standing with no record of who made it. Each now runs both in one SQLite transaction. Invite redemption is atomic end to end: a failure after claiming the invite used to spend a single-use link and leave the person outside.

### Added

- **Handing a Community over (CORTEX-COMM-021).** An owner had no way to transfer: `community.transfer` existed and nothing used it, the owner role cannot be granted at your own rank, and the last owner may not leave — their only exit was deleting their account, which suspends the Community.
  - An owner **offers** ownership to an active member in good standing (step-up required); the member **accepts or declines**. Ownership carries obligations, so it is never pushed onto anyone. One offer at a time, lapsing after seven days; the giver or another owner can withdraw it.
  - Acceptance re-checks everything and, in one transaction, makes the recipient an owner and the giver an admin, who can then leave. Every step is audited and both people are notified.
  - *Hand over* sits beside each member in Community settings, with the pending offer and a *Withdraw* button; the recipient gets a floating card with *Accept*, *Decline* and *Later*.
- **Step-up for people from other servers (CORTEX-COMM-021).** Step-up compares a password, and a cross-port account has none on the guest node — so a remote member could never pass it, and everything behind it (offering or deleting a Community they own) was out of reach. They now confirm at their **home node**: the same handshake as sign-in, run for a different purpose. The home node re-checks the password and says so in the signed exchange, and only then does the guest issue the ordinary short-lived step-up proof. Refused if the password check is missing or stale, if the request's purpose was stripped on the way, if another session tries to collect it, or if anyone tries to use a step-up request to sign in.
  - The proof normally lives in memory only; for this one flow it crosses the return reload through `sessionStorage` (this tab, read once and deleted at once).

### Fixed

- **A picture sent with a caption didn't show in an encrypted wave — it appeared as a bare `/uploads/…` path.** Reported on production. The server never sees an encrypted message, so the client embeds uploaded images itself after decrypting and rendering markdown. Since v2.64.0 markdown has rendered line breaks as `<br>` *before* that pass, and the composer puts an upload on its own line after any caption already typed; the image pattern refused a path preceded by `>` (to stay out of tags), so every captioned picture was left as text. A picture sent on its own still worked, which is why it looked intermittent. The production log shows the signature: the picture uploaded and bound at 18:53, never requested as an image by any device, and someone opening the bare path by hand two minutes later (`//uploads/…` → 404).
  - The pass is now `embedUploadedImages()` (`client/src/utils/embed.js`): a path is embedded at the start, after whitespace, or right after a tag, and never inside an attribute, a longer path, a URL or a word. The old pattern also matched a path *inside* a full URL, which this closes too.
  - `tests/e2ee-image-embed.test.cjs` runs the real `renderMarkdown` and then the pass: captioned pictures, the shapes that already worked, the cases that must be left alone, idempotence. The captioned cases fail against the old pattern. Verified in a real browser on dev: caption typed, picture uploaded, sent in an encrypted wave — it renders and loads.
  - Existing captioned pictures are fixed retroactively: the stored message never changed, only how it is displayed.

### Fixed — found driving the cross-port flow in real browsers

These predate this release; together they meant **a new person could not get from a cross-port sign-in to a working session at all**.

- **The home server's sign-in page rejected every correct password** with "Invalid handle or password". It checked `login()` for `{ user }`, which it has never returned (`{ success }`), so anyone not already signed in at home had to reload to continue. Two-step accounts now get an explicit message instead of the same false error.
- **A new cross-port account was stuck on a blank screen forever.** Encryption setup derives keys from the login password, and a cross-port account has none on the guest node, so it fell into a branch the code itself marked "shouldn't get here" — a bare spinner (the spinner ignores its message). The setup dialog meant for this case was imported and never rendered, and had itself lost its passphrase field while still demanding an 8-character passphrase. It is now shown whenever setup has no password to work from: an account from another server chooses a passphrase (twice); a local account re-enters its login password, which is what later unlocks check against. It stays open through the recovery-key step.
- **A cross-port session ended after an hour.** The callback page stored the access token and dropped the refresh token that has made these sessions renewable since v2.100.0.
- **`/api/auth/me` omitted `isCrossPort` / `homeNode`**, so the app forgot an account was remote as soon as it re-read the profile — which is how it chooses between asking for a password and confirming at the home node.

Verified end to end in two real browsers across dev (guest) and QA (home): sign-in via the home server; encryption setup for a brand-new remote account (two passphrase fields, recovery key, into the app, refresh token stored); *Hand over* → step-up dialog offering "Confirm at qa.farhold.com" → QA asks for the password, refuses a wrong one and lets the person retry → back on dev with no second prompt → offer pending → the recipient's card → *Accept* → recipient owner, giver admin.

### Verified

- 016: a test faults the audit insert per action; an update, a role creation, an invite redemption and a leave each roll back, with a success control — all four fail against the pre-fix server.
- 002: six new cases (wrong request, missing request, another browser, another browser's cookie, the right browser, deny's redirect) — all fail against the pre-fix server. The two-node federation test now keeps a cookie jar per node, like a browser, and its real handshakes pass.
- 021: twelve end-to-end transfer cases, and a real two-node step-up exercising every refusal above before succeeding and deleting the member's own Community.
- 436/436 tests.

## [2.107.2] - 2026-10-05

### Security

Four findings from a Codex security audit (`docs/SECURITY-AUDIT-STATE.md`, now committed with a resolution section). All re-verified against current code before fixing; every regression test below was run against the pre-fix code and failed there.

- **[SECURITY] R-01 — conflicting channel role overrides could undo a deny (Medium).** A member holding two roles — one denying `channel.view` (or an action), one allowing it — got whichever answer the role order happened to produce: overrides were applied role by role, so the lower-priority allow, processed last, restored what the higher-priority role denied, including admission to a restricted channel. Reverse the roles and the same member got nothing. Overrides from all roles are now pooled and applied allows-first, denies-last: **a deny always wins**, independent of order, as the model has always described it. Wave content was never exposed by this — waves keep their own authorization.
- **[SECURITY] R-02 — a failed attachment binding left a private wave's file public (Medium).** Two halves. The server caught a failed binding write and reported the upload successful, leaving the file readable by anyone with the URL; it now deletes the file and fails the upload, for a named private wave and for an upload still awaiting its wave (which otherwise had no ownership row, so it could never be bound later). The client marked a file as filed *before* asking and never read the answer, so a 429 from the rate limiter or a 500 was taken as success and never retried; it now remembers a file only after a final answer and retries 401, 408, 429, 5xx and network errors.
- **R-03 — a database error inside the community permission check caused a 500 (Low).** `effectiveCapabilities` returned a decision object instead of an empty `Set` on error. It never granted anything, but two `server.js` callers spread or `.has()` the result and threw. It now returns an empty `Set`.
- **R-04 — reserved handles (Low).** Anyone could register `admin`, `support` or `root` — no privileges, but it reads as staff to everyone else. Eighteen handles are now reserved (exact, case-insensitive; `admiral` and `helpful` remain ordinary): refused at signup, at handle-change request, and at approval, with no administrator override. No existing account on either production node used one.

## [2.107.1] - 2026-10-05

### Changed

- **A connection that goes silent while the app is open is noticed in ~20 seconds instead of ~40.** The client heartbeat now pings every 10 s instead of 30 s; the 10 s pong deadline is unchanged, so a slow link is no likelier to be dropped by mistake.
  - Cost, worked out from the actual frames: `{"type":"ping"}` and `{"type":"pong"}` are 15 bytes each, and with WebSocket framing, a TLS record, TCP/IP headers and acknowledgements an exchange is ~0.3 KB on the wire. 30 s → 10 s is ~35 → ~105 KB per hour **while the app is open** (10 s vs 15 s alone is ~35 KB an hour); a backgrounded webview's timers are throttled. The less visible cost is the phone's radio, which stays powered for a few seconds after each send, but with the screen on that is minor beside the display.
  - Measured with the same test rig, a link silent for 45 s: detected in **34.5 s** at the 30 s interval, **14.6 s** at 10 s; the ping posted during the outage appeared 3.3 s after the link returned.

## [2.107.0] - 2026-10-05

### Fixed

- **Text containing `&`, quotes or `<` showed its HTML escapes.** PMP's events page read "Hard Transitions **&amp;** Timing". The server sanitizes plain-text input on the way in (`sanitizeInput`), which strips tags *and* entity-encodes, and that encoded form is what every API returns. React escapes text itself, so it displayed the entities literally. The stored form is right for the HTML places this text ends up, so it stays; the fix is to decode wherever the text leaves for something that isn't HTML.
  - **In the app:** a `plainText()` helper (`client/src/utils/plainText.js`) at every place event, reminder and alert text renders — calendar list, grid and detail, the timeline event card, the wave's upcoming-events bar, reminders, the public events pages, the crawl bar, alert details, admin lists — plus notification titles, bodies and previews. `LinkedText` decodes before finding links, which also fixes ticket links: `?a=1&amp;b=2` was a different URL from the one the organiser pasted.
  - **The edit form** starts from the decoded text. It showed `&amp;` in the box, which invited people to "fix" it.
  - **Email:** subjects and plain-text bodies are decoded, so the RSVP confirmation, follow confirmation, reminder and follower-digest emails no longer say "&amp;". `escapeHtml()` in the email service now decodes and then escapes exactly once; it had been escaping already-escaped values into `&amp;amp;`. Verification codes and admin-typed temporary passwords use a separate raw escaper and are never decoded.
  - **Push notifications:** titles and bodies are decoded at the single send point.
  - Real data affected at release: PMP's event title, two descriptions, a crawl-bar alert and a queued digest item; farhold's one event location and three notification previews.
  - Decoding is one pass and only ever feeds React text, input values, plain-text email and push — never `dangerouslySetInnerHTML`. Message bodies are HTML and do not go through it. Client and server copies are tested against the same cases, including that `decode(sanitizeInput(x))` returns exactly what a person typed (`tests/plain-text.test.cjs`).

### Changed

- **Communities appear immediately.** The COMMUNITIES section waited for three round trips in a row — instance config, `/communities/mine`, then each community's channels — before drawing anything. The channel list is now kept per user beside the wave list (same rules: shown however old, cleared on logout), and a partial answer from the network never replaces a complete one. Verified on dev with the network cut off entirely: the section drew both communities and their channels from the device.
- **Instance feature flags are remembered per node**, so everything gated on them (communities, crawl bar, calendar) starts without waiting for `/instance-config`. The network copy replaces them as soon as it arrives, and the server enforces every flag regardless.
- **Screens other than the wave list load when first opened:** Settings (with the theme editor and the Plex/Jellyfin managers), People and crews, Calendar, the video feed, the community panel, the watch-party player, and the new-wave, profile, wave-settings, media-recorder, camera, Plex-browser and GIF-picker modals, plus the login screen (which a returning user never sees). A small `lazyComponent()` helper gives each its own loading boundary, and modals that are always mounted fetch nothing until they open. The service worker precaches every chunk, so after the first launch opening one is a cache read.
  - The public `/events` and `/portal` pages deliberately stay in the main bundle: the server puts a readable copy of them inside `#root` for readers without JavaScript, and a lazy page would replace that with a placeholder while its chunk loaded (v2.105.11).
  - **Main bundle: 0.90 MB → 0.57 MB raw, 172 KB → 125 KB brotli** — down from 1.63 MB / 330 KB before v2.106.0. A cold launch now downloads 164 KB, against 476 KB two releases ago.
  - Verified on dev: no screen chunk loads at start-up; Calendar, People and Settings each fetch theirs when opened; no errors.

## [2.106.0] - 2026-10-05

Starting the app on a congested mobile network. Reported from the Android app on a busy cell on 2026-10-04: the production log shows that launch's start-up requests spread over about **20 seconds** on cellular, against **2 seconds** for the same requests on wifi a few minutes later.

Measured on dev through a throttling proxy (every byte, including service-worker and WebSocket traffic, shaped to a fixed RTT and a shared bandwidth cap), returning user, median of three launches:

| Link | First paint (before → after) | Wave list (before → after) |
|---|---|---|
| 2000 ms RTT, 300 kbit/s | 6.8 s → **2.2 s** | 11.9 s → **2.9 s** |
| 800 ms RTT, 1 Mbit/s | 2.8 s → **2.2 s** | 4.8 s → **2.9 s** |
| No network at all | blank until the request fails | wave list from cache in **3.3 s** |

What a launch has to download when nothing is cached (first install, or the first launch after a deploy) fell from **476 KB to 211 KB** brotli: the main bundle went from 1.63 MB to 0.90 MB raw (330 KB → 172 KB brotli), and LiveKit (106 KB) is no longer preloaded.

HTTP/1.1 against HTTP/2 was also measured, because production nginx serves HTTP/1.1: no difference on this model (4.66 s vs 4.76 s to the wave list at 800 ms RTT). The start-up path is a chain, not a fan-out, so connection parallelism was not the bottleneck.

### Changed

- **The Android app now uses the service worker, so it has a cached copy of itself.** Registration was skipped in native apps on the belief that Capacitor could not run one, so the app had **no cached shell at all**: every launch waited on the network for `index.html` before it could paint anything. Some phones had a worker anyway, left over from before that guard existed, which is why the problem was uneven between devices — production's log shows one phone fetching `/sw.js` and two that never did. Capacitor injects its bridge at document start on current WebViews, so a page served from the cache still gets native push and the back button. Electron is unchanged.
- **A navigation now waits at most 2 seconds for the network, then boots the cached shell.** v2.63.1 made the shell network-first with no limit, to stop stale shells that pointed at bundles a deploy had deleted. That fixed the stale shell, but meant a *slow* network, as opposed to a failed one, held the app on a blank screen for as long as the request took. The rule that keeps v2.63.1 fixed: a cached shell is only **served** when every bundle it references is in the same cache, and only **stored** once those bundles have been fetched and validated, so a cached shell always boots however old it is. The network response is still collected in the background, so the next launch is current, and the existing update banner appears when the server is newer.
- **Returning users render immediately from their cached session.** The start-up identity check, and the token rotation behind it, could hold the loading screen for up to 25 seconds before showing waves the device already had. It still runs, in the background: every request still carries the token and is refused if the session is gone, and a 401 still signs out.
- **The wave list is shown from the device's saved copy on every launch, however old it is.** It used to be shown only once the app had decided the connection was slow, which on a congested cell it usually had not.
- **LiveKit loads with the call UI, not with the app.** It was preloaded on every launch (~130 KB compressed, three times the size of React) ahead of the text people opened the app for. Dead call components in `CortexApp.jsx` imported it and pinned it to the entry bundle; `CallModal` / `DockedCallWindow` are now lazy.
- **hls.js loads when a Plex/Jellyfin stream starts.** It was **38%** of the main bundle — more than the whole wave UI — downloaded and parsed on every launch for a feature most sessions never touch. A failed load now says so instead of leaving a black video.
- **Admin panels load when the admin section is opened.** All 16 were imported up front by Settings, about a tenth of the bundle, fetched by every user though only staff can see them. `CortexApp.jsx` had `React.lazy` versions of some of them that were never used.
- **`CortexApp.jsx` is down from ~3,000 lines to 61.** Everything but the service-worker registration and the root component was a stale second copy of something extracted to `src/` long ago — RichEmbed, the crawl bar, the notification bell, the GIF picker, the install prompt, the call UI — unreachable from the export. Tree-shaking already kept most of it out of the bundle (LiveKit's import was the exception); the risk was a fix landing in the dead copy and changing nothing, the same drift trap as the three message-processing copies.
- **New calls are held back while the connection is congested.** The wave menu shows *Call (slow connection)* and explains why instead of opening. A call already in progress is never cut off. This uses measured evidence only — round-trip time, the cached-shell boot, being offline, a 2G link — not Chrome's downlink estimate, which read 1.55 Mb/s on an unthrottled desktop connection against the 1.5 threshold and withheld calls there in testing. Verified both ways: offered at 50 ms RTT, held back at 2000 ms; and on a healthy link opening a call fetches `CallModal` and LiveKit on demand and renders *Start a call*.
- **Slow-connection detection actually works on Android.** It measured real latency only when the Network Information API was missing, and Android always has it — on a congested cell the API kept reporting `4g` while requests took seconds. The measured round-trip now counts everywhere, as does the service worker having had to boot from cache. The hook is also one shared monitor; every `useAPI()` caller used to run its own copy.
- **The loading screen offers a way out after 20 seconds:** *Retry*, and *Reset app cache*, which clears the service worker and its caches but never the login or the encryption unlock. The native app had no other escape short of clearing its storage.
- The service worker's install no longer forces revalidation of hashed bundles. They are immutable and the page usually fetched them moments earlier, so the browser cache may supply them; `no-cache` cost a round trip per file on exactly the connections where an install is slowest. The shell and manifest still revalidate.
- The update banner's *Refresh* is now a plain reload. It used to wipe every service-worker cache first, from the era when the worker served a stale shell; it would now delete exactly the fallback a congested connection boots from.

### Verified unchanged

- **WebSocket recovery**, tested before and after through the same proxy: a link that goes silent for 45 s is detected by the heartbeat in ~35 s (30 s interval plus 10 s pong deadline) and the ping posted during the outage appears **0.6 s** after the link returns; a hard drop of every connection recovers and shows the missed ping in **3.7 s**; 120 s at 2.5 s RTT and 150 kbit/s with a competing download produced **no** false reconnects and delivered a new ping in 11.7 s. Missed pings are re-fetched on reconnect.

### Fixed

- **[SECURITY] The cached wave list was not per-user.** The service worker cached `/api/waves` by URL alone for 30 seconds, and the app's own IndexedDB copy was keyed `list` — neither knew whose list it was, and logout cleared neither. On a shared browser, the next person to sign in could be shown the previous account's wave titles until the network answered. The service-worker cache is retired, the IndexedDB copy is keyed by user id, and every path that ends a session clears it. Old unkeyed entries are deleted on first run, and a response that lands after logout is refused rather than writing the list back. Verified in the running app: the store held `<userId>:list` while signed in and was empty after *Logout*.
- **`fetchAPI` was rebuilt whenever the slow-connection flag flipped**, which re-ran every data-loading effect in the app — about twenty requests, fired at exactly the moment the network got worse.

## [2.105.11] - 2026-09-29

### Fixed

- **The public-page fallback was invisible to the readers it was written for.** v2.105.8 put it in a `<noscript>` block. A headless browser with scripting **enabled** never renders `<noscript>` content — so an automated reader fetching the page with a real engine, and snapshotting it before the bundle finished booting, captured the loading splash and nothing else. Which is exactly what one reported.
  - The content now sits **inside `<div id="root">`**, where the loading splash already lives. React replaces that container's children when it mounts, so the fallback is a fallback by construction: machines and scriptless readers keep it, everyone else gets the real application.
  - The region is delimited by explicit `<!-- server-fallback:start -->` / `:end` markers in `index.html` rather than matched against the loader's markup, which a build step is free to reshape. With no fallback to inject — any private route — the shell is left exactly as built.
  - `buildNoscript` is renamed `buildFallbackContent`, because it no longer builds a `<noscript>` block and a name that says otherwise misleads whoever reads it next.

### Notes

- **Verified in real Chrome, not by reading the code**: navigating to `/events` and `/waves` on a running node, waiting for the bundle, then inspecting the live DOM. On both routes React replaces the injected content — `#root` ends with a single child, the fallback element is gone, and a user sees the real page. That was the regression worth checking: a fallback React failed to replace would strand every visitor on a static snapshot.
- Both test fixtures built their own minimal `index.html` without the markers, so they were updated to mirror the real shell. A fixture that differs from production in the one structural detail under test proves nothing.
- This is the third defect in this sequence found by looking at what a consumer actually receives rather than at the source — after the double-escaped `&` and the `robots.txt` that forbade its own recommendations.

## [2.105.10] - 2026-09-29

### Fixed

- **`robots.txt` forbade the endpoints it recommended.** v2.105.9 shipped a comment block telling machines to use `/api/public/events` and `/api/public/events/calendar.ics`, three lines below `Disallow: /api/`. A crawler that honours robots.txt would have obeyed the directive and ignored the advice — which makes the whole point of that release unreachable to exactly the readers it was for. `Allow: /api/public/` is now present, and being more specific it wins over the blanket rule (RFC 9309 §2.2.2) while everything else under `/api/` stays closed.

### Notes

- Caught by reading the file as a crawler would rather than as its author — the same way the double-escaping in v2.105.7 was found. Both were cases of shipping something, looking at the actual output, and finding it contradicted itself.

## [2.105.9] - 2026-09-29

### Added

- **`GET /api/public/events/calendar.ics` — every published event in one subscribable feed.** Per-production feeds already existed at `/api/public/events/:slug/calendar.ics`; what was missing was the single URL an audience member subscribes to once, and the one an automated reader asks for. No `Content-Disposition`, so a calendar application opens it rather than a browser filing it in Downloads — the per-event and per-slug routes keep theirs, because those are one-off downloads. Registered before `/api/public/events/:slug`, which would otherwise match this path with `slug="calendar.ics"`.

### Fixed

- **`robots.txt` was malformed.** It was shipped in v2.105.7 with a blank line after the `Allow:` lines, and a blank line terminates a record (RFC 9309) — so every `Disallow:` after it formed an orphaned group with no `User-agent:`. It is now one record with the comments after it, where a blank line is harmless. A parser that cannot read robots.txt may decline to fetch a site at all, so this was worth correcting even though `/events` was explicitly allowed either way.
  - The comment block now lists all three machine-readable endpoints — JSON events, the iCalendar feed, and the portal index — rather than only the first.

### Notes

- Two things were caught before shipping rather than after, both by checking shapes instead of trusting them:
  - The aggregate feed originally passed `rows.map(publicEvent)` to `buildICS`. `publicEvent()` renames `eventDate`/`eventTime`/`eventEndTime` to `date`/`time`/`endTime` for the JSON API, while `buildICS` reads the former — so the feed would have emitted VEVENTs with undefined dates: a calendar that parses and means nothing. The per-slug route passes raw rows for exactly this reason, and now so does this one.
  - Verified against a real seeded event rather than an empty instance, including that the output is CRLF-delimited as RFC 5545 requires and that every VEVENT carries `UID`, `DTSTART` and `SUMMARY`. An earlier CRLF check reported a false negative because Python's text mode translates newlines on read.
- **The reported `DisabledError` is not on this side.** Every OpenAI fetcher user agent — `GPTBot`, `ChatGPT-User`, `OAI-SearchBot` — receives `200` with the full 40 KB page, and the TLS chain verifies with return code 0. Nothing in nginx or the application distinguishes them. The endpoints above are the reliable route for a reader that cannot fetch the page.

## [2.105.8] - 2026-09-29

### Added

- **The public pages are now readable without JavaScript.** v2.105.7 fixed what machines could read *about* these pages; this fixes what they can read *of* them. The body was a single empty div, so a crawler, an agent, a text browser or anyone with scripting off saw a page whose entire content was `ESTABLISHING SIGNAL…`. For a private application that is unremarkable. For the two pages a company publishes so its audience can read them, it meant the audience could not.
  - `/events` lists real events — date, time, location, description — each linked to its own page. `/events/:slug` narrows to one published page. `/events/:slug/:eventId` shows that event on its own. `/portal` lists the published pages.
  - **Still not server-side rendering.** React renders the real page into `#root` and never sees this block, which lives in `<noscript>` so a scripted browser cannot show it twice. Crawlers and agents parse the source and find it regardless, which is the point.
  - **Private routes render nothing.** Their content is not ours to put in a page anyone can fetch.
  - **"Could not find out" is never rendered as "there are none".** An unreachable API produces an honest message and a pointer to `/api/public/events`; an empty list says there are no events. Only one of those is true at a time, and the tests keep them apart.
  - Capped at 50 events per page, with a line saying so, because a node with hundreds should not bloat every request.

### Fixed

- **Text from the API was being escaped twice.** Cortex sanitizes on input, so the API returns `Hard Transitions &amp; Timing` for an event actually called `Hard Transitions & Timing`. Escaping that again produced `&amp;amp;`, which readers saw as a literal `&amp;` — in the page title from v2.105.7 as well as in the new body content. Text is now decoded and then escaped exactly once, which renders both already-escaped and raw input correctly while still neutralising markup: `<img src=x onerror=…>` remains inert, and numeric entities like `Caf&#233;` read as `Café`. Found by looking at the rendered output on a real node rather than at the code.

### Notes

- Checked before building: the service worker is network-first for navigations and caches per request URL, so per-route HTML cannot leak between routes; and the client captures `document.title` at load, so the composed title survives hydration.
- Two test assertions of mine were wrong and the code was right — an asserted weekday that was off by a day, and a malformed regex. Worth recording because both would have looked like implementation bugs at a glance.

## [2.105.7] - 2026-09-29

### Added

- **Public pages now describe themselves.** `index.html` is built once and serves every route on every node — the same `dist` ships to each instance, which is what makes a single build reusable — so it could never name a route or an instance. Every page of every node carried the title *"CORTEX - Secure Wave Communications"* and a description about Google Wave, including the public pages a theatre company shares with its audience. Paste an events link into a chat and it unfurled as a generic platform page.
  - The `<head>` is now composed per request by `client/serve.mjs`, from what the server already knows: `/events` becomes *"Events — Potter-McKean Players"*, `/portal` the instance name, and `/events/:slug/:eventId` names the event with its date, time and location. Open Graph, Twitter card and canonical tags come along, so link previews work.
  - **This is not server-side rendering**, and the tests say so explicitly: the body is still an empty div and the page still needs JavaScript to show anything. It fixes what machines read, not what a person sees with scripting off.
  - It degrades rather than inventing detail. No branding, an unreachable API, or an event that cannot be found all produce something accurate and plain — a wrong preview is worse than a generic one. Event titles and locations are escaped, with a test that attribute-breaking input cannot get through.
  - Private routes are marked `noindex, nofollow` and say nothing beyond the instance name. Their titles are not the place to start describing pages that are not public.

- **`robots.txt`**, which did not exist — it 404'd, so crawlers had no guidance and no signal about which pages are meant to be public. Generated rather than shipped as a file, because the answer depends on the instance: a node with the public portal switched off has nothing to allow. It also points machines at `/api/public/events`, which needs no authentication and returns the data the page renders.

### Fixed

- **A correction to v2.105.6.** That release claimed two independent protections against the trailing-slash 404, and one of them was inert: `express-static-gzip` reads `options.index`, never `options.serveStatic.index`, so the `index: false` was silently ignored and the fix was carried entirely by the `req.originalUrl` change. It is now at the level the library actually reads — which also fixes the reason `/` alone kept the built-in title, since the static middleware was answering it before the fallback could compose anything.

### Notes

- The remaining reason an automated reader cannot read these pages is unchanged and is the large one: the content is client-rendered, so the HTML body carries no events. `/api/public/events` remains the answer for anything without a JavaScript runtime. Real server-side rendering or a prerendered snapshot for these two routes is a separate piece of work.

## [2.105.6] - 2026-09-29

### Fixed

- **A route with a trailing slash no longer 404s.** `/events/` and `/portal/` — both public pages, reachable by anyone with the link — returned `Not found`, while `/events` and `/portal` worked. The client router accepts either form (its pattern ends `\/?$`), so the server and the client disagreed about the same URL.
  - `serve-static` looks for a directory index and **rewrites `req.path`** before handing on, so `/events/` arrived at the SPA fallback as `/events/index.html`. The fallback's guard — which 404s anything whose last segment contains a dot — then rejected it as a missing asset.
  - That guard is not the bug and is deliberately kept. It exists because of v2.60.3: answering a missing `/assets/*.js` with `200 index.html` let the service worker cache HTML as if it were the bundle, permanently bricking clients whose shell still referenced a previous build's hashed filenames.
  - Fixed in two independent ways, because the guard protects against a client-bricking failure and one layer of protection for that is not enough. The directory-index lookup is switched off, so nothing rewrites the path; and the guard now reads `req.originalUrl`, which Express sets once and no middleware may alter. Either alone would fix it.
  - Nothing is lost by disabling the index lookup: `/` still resolves, through the fallback, which serves the same file with the same no-cache headers. There is now exactly one place that decides "this is a route, serve the shell".

### Notes

- `client/serve.mjs` had no tests. It now has six, covering both halves of a requirement that pulls in two directions — unknown *routes* must serve the shell, missing *assets* must not. With the bug restored, four fail and the two that pass are the asset-guard cases, correctly unaffected.
- Verified that pre-compressed negotiation, cache headers on hashed assets, and the no-cache header on the shell are all byte-identical to before, by comparing against the untouched server still running alongside.
- **Two related findings from the same investigation are NOT fixed here**, because they are larger and worth deciding on separately. Neither is a bug in the sense this was:
  - The public pages are client-rendered, so an agent or crawler without JavaScript receives a shell whose entire visible text is `CORTEX — ESTABLISHING SIGNAL…`. Events load afterwards from `/api/public/events`, which is unauthenticated and returns them correctly — so the data is reachable, the *page* is not.
  - The `<title>` and `<meta name="description">` are the generic Cortex ones on every route, so link previews and metadata-only readers see nothing about the instance or the event, even though `/api/instance-config` knows the branding.

## [Unreleased]

### Fixed

- **`prune-backups.sh` matches any node label, not a list of known ones.** It was matching explicit prefixes — `farhold-pre-*`, `db-pre-*`, `pmp-pre-*` — which became wrong the moment `backup-release-db.sh` started deriving its label from `hostname -s`. farhold's hostname is `cortex`, so its first automated backup landed as `cortex-pre-2.105.6-…db` and **the pruner could not see it**: retention would have silently stopped applying to exactly the files the pair was written for, and the disk would have refilled with nobody the wiser. Matching is now on the `<label>-pre-<version>-<timestamp>.db` structure. The label is for humans; retention must not depend on it. `env-pre-*.bak` and any name without `-pre-`/`-post-` remain untouched, which the existing tests still assert.

### Added

- **`tools/backup-release-db.sh`** — one writer for pre-release database backups, replacing an inline `node -e` typed fresh each release. Writes to a single canonical `$HOME/backups`, names snapshots consistently, refuses when the disk lacks room (a backup that fills the disk takes the live database with it), and **verifies what it wrote** — exiting non-zero if the snapshot is missing, empty, or fails `integrity_check`, so `backup && deploy` genuinely gates the deploy. "A backup exists" and "a backup is readable" are different claims. It also cleans up the WAL sidecars that verifying a snapshot creates, rather than leaving litter for the pruner to classify as orphaned journals.
  - The three-directory sprawl this consolidates — `~/db-backups`, `~/backups`, `~/cortex-backups`, three naming schemes — is what hand-rolling the rule produced over time. It is also how a release once shipped with no backup at all: nested shell quoting swallowed the variables and the failure printed nothing.

- **`tools/prune-backups.sh`** — retention for pre-release database backups. The standing rule that no migrating release ships without a verified backup meant every release left another ~30 MB snapshot behind, and nothing ever removed them. By 2026-09-25 the production node held ~1.3 GB of snapshots of the same database across three directories with three naming schemes, filled its 8.7 GB disk, and a release backup failed `SQLITE_FULL` with 18 MB free. The deploy aborting was correct; a node that cannot write is not.
  - Keeps the newest N snapshots per directory (default 4), and fewer client bundles since those rebuild from git in seconds.
  - **Dry run by default.** A script that deletes backups should not do so because somebody typed its name; `--apply` is required.
  - It will not empty a directory, will not touch a filename it does not recognise, and never touches `env-pre-*.bak` — kilobytes, and the hardest thing in there to reconstruct.
  - Orders by modification time rather than filename: two timestamp formats are in circulation (`20260909T170959` and `20260923-125241`) and mtime is not ambiguous between them.
  - Default retention is 6 per directory. It was 4 while three directories existed by accident; consolidating to one would have quietly cut retention from 12 to 4, so the default moved rather than the depth changing behind anyone's back. The cron line passes `--keep` explicitly, because the depth is a policy decision and belongs where an operator can read it.
  - Documented in `docs/DEPLOYMENT.md` § 9 with a weekly cron line.
  - Tooling only — no version bump, following the precedent set by the v8 heap-limit build fix.

## [2.105.5] - 2026-09-25

### Fixed

- **A field-encryption key that no longer fits is now reported instead of read as an empty database.** The three field-level caches — wave participation, crew membership, push subscriptions — each loaded the same way: if the encrypted table holds rows, read from it; otherwise fall back to the plaintext table the migration was meant to replace. The unexamined assumption is that rows *existing* means rows being *readable*. Rotate `WAVE_PARTICIPATION_KEY`, or restore a database onto a host whose `.env` holds different keys, and every row fails to decrypt while the loader prints a cheerful `✅ Loaded 0 encrypted waves`.
  - This is what happened bringing up the third federation node: 40 unreadable participation rows, an empty cache, **nobody able to see their waves**, and a hundred nondescript `console.error` lines as the only evidence. Not a security hole — the cache denies rather than permits — but a silent total outage, which is harder to diagnose than a loud one.
  - A decrypt pass is now counted. Zero successes against a non-empty table means the key is wrong, and says so in an unmissable banner naming the variable to look at, what most likely caused it, and how to resolve it. A partial failure warns with the affected ids.
  - **The node stays usable**, recovering from the plaintext table. That is safe here and it was checked rather than assumed: `addParticipant` writes both stores and `removeParticipant` deletes from both, so plaintext is current rather than a stale snapshot — verified against both production nodes, which retain the full mapping alongside the encrypted rows. A fallback to a stale table could have resurrected removed participants, and would have been the wrong fix.
  - **Crew membership already recovered from plaintext but did so silently**, which is why a rotated key never broke crews the way it broke participation. It now reports. A self-healing failure is still a failure worth knowing about.
  - **Push subscriptions** get the same treatment, and are the most silent of the three: a wrong key there means nobody receives a notification, and there is nothing for a user to notice except an absence.
  - The repair path the banner recommends — the admin re-encrypt endpoint, which reads plaintext and upserts under the current key — was tested end to end rather than assumed: warn, stay up, repair, and the next boot reads from the encrypted store with nothing left to complain about.

### Notes

- A healthy node stays silent. There is a test for that specifically: a warning that fires when nothing is wrong trains people to ignore the one that matters.
- **Worth a separate look:** on both production nodes the plaintext `wave_participants` table retains the complete `(wave_id, user_id)` mapping in the clear alongside the encrypted blob — 153 rows against 43 encrypted on one of them. The encrypted store is what the cache reads, but it is not concealing anything the plaintext table does not already expose, so the at-rest protection for *this* table is weaker than it appears. The plaintext row is needed for its metadata columns, so this is a design question rather than a quick fix, and no behaviour was changed here on the strength of it.

## [2.105.4] - 2026-09-25

### Fixed

Both found while bringing up a third federation node, and both affect anyone doing the same.

- **`SEED_DEMO_DATA=true` produced a node with no working admin.** `getUserRole` reads the `role` column first and only falls back to the legacy `is_admin` flag when role is empty — and `role` defaults to `'user'`, which is not empty. The demo seed set `is_admin = 1` and never set `role`, so the demo "admin" was refused by every admin route: a freshly seeded node had nobody who could configure federation, set instance config, or open the admin UI. The one-off migration that backfills `role` from `is_admin` runs *before* seeding, so it never covered these rows. The seed now sets both.

- **The demo seed threw partway through and left the node half-populated.** `wave-3` referenced `crew_id: 'group-crew'` — a name left behind by the v2.0.0 group→crew rename that has never existed as a row. The foreign key refused it, `seedDemoData` threw on that line, and everything after was skipped: two more waves, every wave participant, and every demo ping. A freshly seeded node came up with 5 users, 2 waves and no conversation at all, which is a poor first impression of a chat application. A full seed now produces 5 users, 1 crew, 5 waves, 9 participants and 5 pings, with zero foreign-key violations.

### Notes

- `CLAUDE.md` listed eight demo accounts; there have only ever been five in `seedDemoData`. Corrected rather than the code changed — the three phantom names were documentation, not a missing feature.
- The seed failure was silent because the throw is caught upstream and the server starts anyway. That is the right call for a *demo* seed — a bad fixture should not stop a node booting — but it is why this went unnoticed for months.

## [2.105.3] - 2026-09-24

### Security

Two small, contained findings taken together because both are the same idea: a check that trusted something it did not have to.

- **A cross-port approval code is redeemable only by the peer it was issued to (CORTEX-COMM-002, the exchange half).** `/api/federation/cross-port/exchange` validated the code against the `guestNode` in the request **body** — a value the caller writes — while the authenticated peer sat unused in `req.federationNode`. A paired but hostile peer holding a code issued for an honest guest could redeem it by simply naming that guest: it would receive the identity assertion, and burn the single-use code so the honest guest's own exchange failed. The same shape as CORTEX-COMM-001, which is why it is worth a release of its own: the signature said one thing, the body said another, and the body was believed.
  - The record is now compared against the signing peer. The body must still agree — redundant on purpose, so a caller that drifts fails loudly rather than being quietly ignored.
  - **A refusal does not spend the code.** Burning it on a rejected attempt would have turned the fix into the denial of service it was meant to prevent.
  - This does **not** close 002 entirely. Pending requests are still not bound to the initiating browser, and the exchange still does not check the stored `request_id`/`nonce`. That remainder is a PKCE-shaped redesign of the flow, not a patch, and is best done against a three-node lab.

- **Remote identity and role scope are exact (CORTEX-COMM-024).** Two latent hazards with no reachable path today — which is the reason to close them now rather than after something reaches them.
  - `resolveActor` matched remote handles with `LIKE 'handle%'`, so `alice` also matched `alice_admin`. Cross-port auth manufactures precisely that collision: a remote handle clashing with a local account is stored suffixed with the home node's first label. There are only ever two legitimate local spellings of a remote address, so both are now matched exactly and nothing else is. A wildcard resolving one person to another is the worst outcome available to a function whose whole job is deciding who someone is.
  - **Role grants are now scoped to their Community on both sides.** The foreign keys check that a membership and a role each exist, never that they belong together, so a role from one Community attached to a membership in another would have had its capabilities unioned into the wrong answer. `grantCommunityRole` refuses to create such a row, and `getMemberRoles`/`getMemberRolesBulk` refuse to read one back — the writes because the invalid state is better never held, the reads because live nodes may already hold it.

### Notes

- The counterfactual run puts both defects back: 6 of 11 cases fail, and the 5 that pass are the controls — an honest guest redeeming normally, both legitimate handle spellings resolving, and a handle from an unrelated node not resolving.
- Still open from the audit: the 002 remainder above, **021** (ownership transfer — the only finding where a user can become genuinely stuck: a sole owner can neither transfer, appoint, nor leave, and a remote owner can never step up because their stub has no password to compare), and the informational 020/022/023. The last of those is worth a note: `multer@2.3.0` is inside the range of GHSA-3pph-fpjx-jg34, but the advisory covers `diskStorage` only and every upload here uses `memoryStorage`, so it is not reachable — bump it on the next dependency pass to keep it that way.

## [2.105.2] - 2026-09-23

### Security

Two halves of the same question: what does withdrawing someone's authority actually reach? Both regression suites were confirmed to fail with their fix disabled while the controls keep passing.

- **A revoked session no longer keeps its realtime feed (S-4).** A WebSocket was authorised once, at the `auth` handshake, and never asked again. The heartbeat checked whether a connection was *alive*, not whether it was still *allowed*, and nothing closed a socket when its session was revoked. So "sign out my other devices" left those devices streaming; a password change after a compromise left the intruder's socket reading every new message as it arrived; refresh-token reuse detection killed the token family and the replayed session kept receiving. CORTEX-COMM-008 closed the handshake in v2.103.2 so a revoked token could not *open* a socket — it did not touch sockets already established, which is the half that matters once someone is already inside.
  - **Immediately**, at every revocation site. `disconnectUser` closes all of a person's sockets; `disconnectRevokedSessions` closes only those whose remembered token no longer validates — because sockets are grouped per user, and "sign out my *other* devices" must not sign you out of the one in your hand.
  - **And on a 60-second sweep**, re-asking each established socket the two questions its handshake asked. That is the net under the first, and it exists because of the lesson from v2.105.1: a hand-maintained list of "everywhere authority is withdrawn" falls behind. A path nobody remembered to wire up is now closed within a minute rather than never.
  - The three moderation routes that had always done this by hand now use the shared helper, so there is one implementation rather than four.

- **Unpairing a federation peer now means something everywhere (S-1).** Standing was checked inside the Communities evaluator from v2.97.0, and on both refresh paths from v2.100.0 and v2.103.1 — but not at authentication. A remote member's *current* access token kept working for ordinary reads and posts until it expired: up to an hour by default, and up to a day where an admin had raised `accessTokenMinutes`. An operator's decision to unpair was honoured by one feature and ignored by the rest of the application until a timer ran out.
  - Checked now on every request, for cross-port rows only, by one indexed read of the peer row. No network call: whether a peer is *paired* is local knowledge, and it should not wait on the peer to answer.
  - **Two invariants preserved, both covered by the two-node test.** Unreachability is still not unpairing — a node that is down, rebooting or slow changes nothing, because the check reads the peer's recorded *status* and never its reachability. And it is still reversible: re-activating a pairing restores standing, with a fresh sign-in but nothing to rebuild.

### Notes

- **Unpairing keeps their data.** Jared's decision: memberships, wave participation and the pings they wrote all remain, so re-pairing restores everything without anyone being re-invited. Unpairing is a change to a relationship between two nodes, not a judgement about a person — and removing participation would delete conversation history that local users are part of, irreversibly, as a side effect of an action operators reach for precisely because it is safe. If a node's traces ever need removing, that should be its own explicit action.
- **This revises an assertion from v2.97.0, deliberately.** That test said a remote member whose node was suspended kept her session with an empty capability list. It was right for the behaviour of the time, when the gate lived in one feature; now that standing is checked at the front door the honest answer is 401. It does not contradict the v2.105.0 decision to let her still *see* a Community she was in — that was about not hiding something she already knew about. Being signed out is not being kept in the dark.
- The 60-second sweep interval is overridable by environment variable so the test suite need not wait a real minute for it. Every deployment uses the default.
- A fixture flaw worth recording: the password-change case changed a shared account's password and restored it at the end, so when it failed on the counterfactual run it left every later test unable to log in — four failures that looked like findings. It has its own account now. A test that alters shared state is a test that lies to you about its neighbours.

## [2.105.1] - 2026-09-23

### Security

- **Deleting an account now actually deletes it (S-3).** Found while verifying the v2.105.0 deploy rather than by the audit: the post-deploy `foreign_key_check` on the production node returned two violations, both E2EE key rows belonging to a user id that no longer existed.
  - `deleteUserAccount` ran with `PRAGMA foreign_keys = OFF` so its manual cleanup could proceed in whatever order it liked. That made **every `ON DELETE CASCADE` in the schema advisory**: the cleanup list had to name each table by hand, it was written once and never revisited, and by v2.105.0 it was missing most of them. CORTEX-COMM-015 described this for the Community tables; it was general.
  - A test against a fully populated fixture confirmed what survived a deletion: the account's **encrypted E2EE private key**, its **recovery blob**, its stored **Plex credentials**, its known devices, its calendar feed token and its refresh tokens. The blobs are encrypted at rest with a passphrase-derived key so this was not an immediate compromise — it was a broken promise, and the most sensitive material the account had.
  - **Fixed by enforcing foreign keys**, not by adding four more tables to a list that had already been wrong three times. The four `ON DELETE NO ACTION` references that would otherwise block the delete — `wave_key_requests.granted_by`, `events.created_by`, `incoming_webhooks.created_by`, `portal_waves.added_by` — are now cleared explicitly. A reference nobody anticipates **fails the deletion loudly** instead of leaving residue nobody sees, which is the right way round for the code path that implements a privacy right: it should be incapable of quietly keeping things.
  - **`repairOrphanedUserReferences` clears what earlier deletions left**, at boot, idempotently, applying exactly what the database and the deletion routine between them would have done — CASCADE deletes, SET NULL nulls, NO ACTION reattributes to the deleted-user sentinel (or nulls where the column allows), RESTRICT is reported because a ban outliving its subject is a policy question rather than a repair. Measured before shipping: 2 orphaned rows on the production node, 1 on dev, none on QA or the second node.
  - Conversations are untouched. A wave someone created and a message they wrote survive them, reattributed — a deletion that took the conversation with it would pass every assertion above and be a catastrophe, so that is a test of its own.

### Notes

- **The test does not enumerate tables.** It walks `foreign_key_list` for every table in the schema and asserts that nothing anywhere still names the deleted user. A hand-written list of "all the places that reference a user" is a list that falls behind the schema, which is what went wrong three times; a table added next year is covered by this the day it is added.
- The one remaining place that disables foreign keys at runtime is the insert of a local reply to a *remote* ping, where `pings.parent_id` genuinely cannot be satisfied. It is scoped to a single statement and restored immediately — a deliberate exception, not the same class of problem.
- Also fixed: the relay assertion in the federation scoping suite counted every request the fake peer had seen rather than the ones for its own ping, so a straggler from an earlier case could fail it. A timing artefact that reads as a security regression is worse than no test.

## [2.105.0] - 2026-09-23

### Security

The remaining eight findings from the Communities audit — four Medium, four Low. That closes every finding except the CORTEX-COMM-002 remainder, which is a redesign of the cross-port code exchange rather than a fix, and the informational items. The new suite was re-run with each fix disabled: **13 of 19 cases fail without them, and the 6 that pass are the controls**, so it discriminates rather than refusing everything.

- **Deleting an account no longer strands its Communities (CORTEX-COMM-015, Medium).** `deleteUserAccount` runs with `PRAGMA foreign_keys = OFF` — the manual cleanup it performs would otherwise trip constraints in the order it happens to do things — and the Community tables were never added to that manual list. So every `ON DELETE CASCADE` and `SET NULL` the Community schema declares was a promise nobody kept: `PRAGMA foreign_key_check` reported violations in five tables, and a deleted owner left behind an active membership, an owner grant and a Community all pointing at a user row that no longer existed.
  - Deletion now does explicitly what the disabled foreign keys would have done, and the test asserts **zero** `foreign_key_check` violations afterwards rather than trusting the reasoning.
  - Plus the one thing a foreign key cannot express: a Community whose **last owner** deletes their account is **suspended**, reversibly, with an audit record. Auto-promoting the next member would hand real authority to somebody who never asked for it because a stranger closed their account, and in a system where every other grant is deliberate that is the wrong default. A Community that still has another owner carries on untouched.
  - A ban **on** the deleted account is dropped and the drop is recorded. A ban naming an id that belongs to nobody cannot match a returning person — they arrive with a new account and a new id — so keeping the row bought a broken foreign key and no protection. Bans that person *issued* survive with the attribution cleared.

- **A private Community no longer announces itself (CORTEX-COMM-014, Medium).** The detail route had been written to answer 404 rather than 403 so that a private Community's existence stayed unconfirmed. The capability-gated routes had not: they answered 403 for one you were not in and 404 for one that was not there. Walk ids, read the status codes, map the private Communities on the node.
  - One discovery decision — public, or an active member — is now made *before* deciding what to tell someone, and it is the same decision the detail route already used. A member who simply lacks a capability still gets 403; telling everyone 404 would hide the oracle by making the API useless to its own members.
  - **Waves no longer carry the id of a container their reader cannot see.** A wave filed into a private Community's channel exposed `communityId` to anyone invited into that single wave. Being in a wave is not being in the Community whose channel holds it.
  - **A channel's `waveCount` counts only waves its reader may actually open.** It reported every wave in the channel, so a member could watch private conversations they had no part in appear and disappear.
  - Declined, with reasons: the **slug collision 409** stays, because globally unique human-readable addresses and non-enumerability cannot both hold and a creation flow that cannot say "taken" is one nobody can complete — it is now documented as an accepted oracle. And **withdrawn home-node standing still leaves a Community visible** to the remote member who was in it five minutes ago; standing governs what you may do, not what you already know, and hiding it reads as "you were removed" rather than "your node's pairing was withdrawn".

- **A remote invitation confers only what was checked when it was issued (CORTEX-COMM-012, Medium).** Creation refuses to issue an invitation for an administrative role. Binding granted whatever that role had since **become** — so giving a harmless role `member.roles` a week later quietly turned every outstanding invitation for it into an administrative one. Bearer-invite redemption had always repeated the check; the remote path never did. The invitee is still admitted, as an ordinary member, and the Community's audit log records what was withheld.
  - Remote invitations also now **expire** (30 days by default). They bind an address, not a person, and a handle on someone else's node can be released and re-registered — an invitation that waits forever eventually points at whoever holds the name now. Existing rows stay open; retroactively expiring invitations people are waiting on would be its own outage.

- **Admission ceilings apply at every door (CORTEX-COMM-013, Medium).** The 10,000-member cap was enforced where staff add people and on open join, and omitted on the two paths that scale: redeeming a shared invite, and remote invitation binding during a cross-port login. A ceiling only some doors respect is not a ceiling.
  - **The member list is paged.** `memberPageSize` was defined from the start and never used, so a Community approaching its cap serialised every member on each open of the list — and called `getMemberRoles` once per person, 501 queries for a page of 500. One query now, and `total`/`hasMore` so a truncated page never passes for a complete one.
  - **WebSocket frames are bounded by `maxPayload`** rather than only checked after the whole message has been received and buffered.

- **A deleted channel leaves its waves in no container at all (CORTEX-COMM-019, Low).** The foreign key cleared `channel_id` and knew nothing about `community_id`, so waves kept claiming a Community with no channel to hold them — the code comment described a state the data never reached. Both columns are now cleared in one transaction. **Unfiling is also scoped to the channel it names**: filing rights in channel A let someone detach a wave sitting in channel B, and the audit record was written against A, pointing an investigation at the wrong Community.

- **Turning Communities off now actually freezes them (CORTEX-COMM-018, Low).** The feature gate covered `/api/communities` and `/api/admin/communities`; `/api/waves` could still file a wave into a channel, and a cross-port login still bound pending invitations. Disabling a feature is something an operator does during an incident, so it has to mean the state stops changing rather than that the front doors close. Logins still succeed and invitations stay pending for when it is switched back on.

- **Malformed input is refused rather than absorbed (CORTEX-COMM-017, Low).** `expiresAt` was stored as whatever arrived, which matters because the two readers disagree about how to read it — invites compare it as text, bans parse it as a date — so a non-canonical format could leave an invitation redeemable past its own expiry. It is now normalised to UTC ISO or refused, and an expiry already in the past is a refusal rather than a lifetime. `maxUses` silently became **unlimited** for anything that was not a positive integer, including `0` and `-1`, so a typo produced the least restrictive invite available. A malformed role permission list answered 200 having changed nothing, which is the wrong answer to a request an administrator believes has taken effect.

- **Security operations leave a record (CORTEX-COMM-016, Low).** Channel setting changes — including the visibility change that decides who can see a staff channel — and both kinds of invitation revocation wrote no Community audit entry at all, and a node admin closing someone else's Community appeared only in a general activity feed.

### Notes

- **Audit-record atomicity is deliberately deferred.** The finding is right that a handler which mutates and then logs can commit the first without the second. Fixing it properly means wrapping ~29 handlers in transactions; that is a mechanical change worth doing as one focused piece of work, not smuggled into a release that is already touching this much authorization code. The missing records — the part with actual consequences — are added here.
- Remaining: the CORTEX-COMM-002 remainder (binding the cross-port code to browser, audience and nonce), 021 (ownership transfer, part product decision), and the informational findings 020/022/023/024.

## [2.104.1] - 2026-09-23

### Security

Two inherited federation findings. Cortex has always used a peer's signature to establish **who** is speaking; it was letting that peer decide **what** it was speaking about. Both regression suites were confirmed to fail with their fixes removed, while the two control cases — a genuine member posting, and a wave's own origin editing and deleting its messages — keep passing, so the tests discriminate rather than simply refusing everything.

- **A paired node could post into waves it had never joined (CORTEX-COMM-006, High).** When no participant copy matched the sender, the handler accepted any local wave whose id the sender supplied, as long as that wave was one this node originates. Pairing is not membership: any allied node that learned a wave id — and ids travel in messages and logs — could post into that conversation. Because the origin relays, this node would then sign the injected message onward to every other member, turning one inbound request into authenticated outbound traffic to the whole wave.
  - The origin branch now requires the sender to appear in that wave's `wave_federation` list. The backfill endpoint has always consulted exactly this record before serving history; the live path simply never asked.
  - **Attribution is constrained to the sender's namespace when we are the origin.** `author.nodeName` was an unchecked claim, so a peer could sign a message and label it as someone on a third node — and have the origin relay that forgery under its own signature. The participant side is deliberately different: there the sender *is* the wave's origin, matched on `(origin_node, origin_wave_id)`, and relaying other members' messages is its job.
  - **A ping we already hold is not new**, so it is neither re-broadcast to local clients nor relayed. Repeating one message under fresh envelope ids defeated the inbox's idempotency check and bought free amplification.
  - A per-wave relay budget (120/minute, process-local) bounds what gets through anyway. It stops a runaway; membership is the actual control.

- **Remote edits and deletions were not scoped to a wave (CORTEX-COMM-007, High).** The handlers checked that the sender owned *some* wave here, then looked the target ping up by id across the entire database. One legitimate federated wave was therefore a foothold for rewriting or tombstoning any federated message cached on the node — another Community's, another peer's. Deletion was the worse of the two: it took no ownership predicate at all.
  - Edits and deletions must now name the wave the sender was authorized for, and the ping must live in it. `markRemotePingDeleted` takes the wave rather than trusting an id.
  - **The upsert refuses conflicting provenance.** `ON CONFLICT(id) DO UPDATE` rewrote content with no ownership test, so a fabricated ping bearing a known id overwrote the real one. It now declines to change a row whose wave or origin node differs. Ids were never secrets and were never meant to carry authority.
  - An edit no longer overwrites a ping's origin node with the sender's name. Provenance does not change when a message is edited, and writing it that way made every legitimate edit of a relayed ping look like a change of origin to the new guard.
  - The remote-user cache had the same shape: its fallback path updated a row by id alone, letting one peer rewrite another peer's cached user. It is now scoped to the node that owns the row.
  - **The legacy JSON store was patched too**, where the conflict path replaced the entire record including the author. Production runs SQLite, but a fix that only holds in one of two copies is not a fix.

### Notes

- Verified against live data before shipping: every origin-side remote-ping sender on both production nodes is already a recorded `wave_federation` member, and the 404 cached pings on the PMP node have consistent provenance with no id collisions — so neither guard rejects traffic that works today.
- Remaining audit findings: the 002 remainder (binding the cross-port code to browser and audience) and 012–019/021.

## [2.104.0] - 2026-09-23

### Security

- **Attachments are no longer public to anyone holding the URL (CORTEX-COMM-009, High).** Everything under `/uploads` was served to whoever asked. A file posted in a private wave had a permanent, unauthenticated, world-readable link: forward it, paste it, or lift it out of a browser cache and it kept working, for everyone, forever. This was inherited — it predates Communities — and it quietly undid wave privacy for every conversation with a picture in it.
  - A new `attachments` table maps a stored path to the wave it belongs to, and the `/uploads` handler checks **wave access on every request** rather than trusting that a path is hard to guess.
  - **Identity arrives in a short-lived cookie**, not a header. An `<img>` tag cannot send an `Authorization` header, and signed per-file URLs would have meant rewriting embedded `/uploads/` links in the three drifting copies of `detectAndEmbedMedia` — and re-signing them on every render. The cookie is HttpOnly, `SameSite=Strict`, scoped to `Path=/uploads`, and lasts 15 minutes. A forwarded URL is inert without it.
  - **Refusals are 404, not 403.** Confirming that a file exists is most of what the holder of a leaked URL wanted to learn.
  - **Encrypted waves are filed by the client.** The server cannot read those messages, so it cannot discover which wave an attachment belongs to; the client says, after decrypt. That is the awkward corner of this design and it is deliberate — the waves most deserving of protection are exactly the ones whose contents the server is not allowed to see.
  - **Only the uploader may file an attachment.** The obvious alternative — let any participant register any path — is a denial-of-service primitive: claim a stranger's avatar into a wave they are not in and it 404s for them. Binding *restricts* a file, so the right to bind follows ownership, not readership.
  - **Files belonging to no wave stay public.** Avatars, profile media and every upload made before this table existed. Those URLs have already travelled; withdrawing them would break images in existing conversations to close a gap that is already open.
  - **Public waves stay anonymously readable.** The public portal renders published waves to visitors with no account, and those pages are full of `/uploads` images. Gating them would have broken every portal page to protect content that was deliberately published.
  - One predicate decides access here, the same one that governs reading the wave itself. An earlier draft asked whether the viewer was a *participant*, which would have hidden a crew wave's own attachments from the crew — crew membership is not recorded as participation.
  - Verified live on the dev node as well as in tests: anonymous request 401, participant 200, signed-in non-participant 404, existing avatars and public-wave files 200. The regression test was confirmed to **fail with the gate removed** — the unpatched server serves the private file to an anonymous request, which is precisely the bug.

### Notes

- Client-side attachment *encryption* remains separate, larger work. This release stops the server handing files to strangers; it does not stop the server from being able to read them.
- Remaining audit findings: 006/007 (federation scoping), the 002 remainder (binding the cross-port code to browser and audience), and 012–019/021.

## [2.103.3] - 2026-09-23

### Security

- **Restricted channels now restrict (CORTEX-COMM-011).** `visibility: 'restricted'` and the `channel_permissions` table both shipped in Phase 1 and nothing ever read them, so a restricted channel restricted nothing: an ordinary member could list its name and description and create or file waves in it on their Community-wide capabilities alone. A schema that describes a control which does not exist is worse than not offering one.
  - A per-channel evaluator now decides. A restricted channel is **absent from the listing** for anyone not admitted — leaking the name and description of a staff channel is most of what such a channel exists to prevent — and refuses wave creation and filing.
  - **Admission, not enumeration.** Letting a role in means its members' ordinary Community capabilities govern what they do inside; otherwise every restricted channel would need each capability listed separately before it was usable at all, and the common case would be the awkward one. `deny` remains for taking a single thing away without shutting the door.
  - **Staff who manage channels keep access deliberately.** A restricted channel its own Community's administrators cannot see is a place to hide things from the people answerable for them.
  - New routes let a Community open a restricted channel to a role, list those grants, and revoke them. A restriction with no way to lift it is a locked door with the key thrown away — the table had no reachable way to write it. Nobody may grant into a channel a capability they do not hold themselves, the same rule that governs roles.
  - **This decides the channel, never the waves inside it.** A member who may now see a channel gets nothing from it they could not already read; wave privacy and participants remain the content authority.

### Notes

- The restricted-channel UI is not built yet, and the client still creates channels without a visibility field — so nothing in the interface currently offers a control the server does not enforce. The API is the surface that was lying, and it is the surface that was fixed.
- My own test and my own implementation disagreed about what "restricted" should mean — the test expected enumeration, the code did admission. The code was right; the test was rewritten and the intended semantics are now stated where the decision lives rather than left implicit.

## [2.103.2] - 2026-09-21

### Security

Three more audit findings, chosen for impact against effort rather than by severity label alone. All three regression tests were confirmed to **fail with their fix disabled**, so each catches its bug rather than passing for reasons of its own.

- **An uploaded file can no longer run in this origin (CORTEX-COMM-010, High).** Upload filters judge the mimetype the *client declares*, not the bytes, and `express.static` then served the file back with a type inferred from its extension. A file announced as an image but holding markup was stored XSS in the origin that holds everyone's session — which defeats every other control in the application, including the ones added the same day. That is why it went first despite findings with scarier names. Three layers now: `X-Content-Type-Options: nosniff`, a `default-src 'none'; sandbox` CSP so even a page served from there executes nothing, and anything outside the media allowlist sent as `application/octet-stream` with `Content-Disposition: attachment`. Genuine images and video are untouched, which the test asserts explicitly — a fix here that broke every avatar would be its own outage.
- **A revoked session can no longer open a socket (CORTEX-COMM-008, High).** The WebSocket `auth` handler verified the token's signature and the account's moderation status and stopped there. A token revoked by logout, password change, refresh-token reuse detection, or the cross-port standing checks added in v2.100.0 and v2.103.1 still opened a socket and kept receiving until the JWT expired on its own — up to an hour, and far longer for the legacy long-lived tokens still in circulation. Revocation the realtime layer ignores is not revocation; it just takes the slow door. The socket now calls the same `validateSession` the HTTP API does.
- **Approval codes go to the peer, not to a supplied URL (CORTEX-COMM-002, High — the redirect half).** `callbackUrl` arrived from the browser and was used as given, so an attacker could send someone an approval link naming a genuinely trusted node — making the page say the reassuring thing — while pointing the callback at themselves and collecting the code the victim had just approved. Checking that the *node* is trusted says nothing about where the code is being sent. The callback is now **derived** from the peer's registered base URL; a supplied one is ignored and logged. The field is no longer required, because demanding a value that is deliberately disregarded would only mislead whoever writes the next client.

**Not the whole of 002.** Binding the code to the initiating browser, the audience and a nonce is a redesign of the cross-port flow and stays open, tracked in `docs/communities/01-threat-model.md` §11.

### Notes

- A first attempt at 002 compared the supplied callback against the peer record and rejected mismatches. It broke every legitimate login in the two-node test: a node's registered base URL and the base URL it builds its own links from are not guaranteed to be byte-identical. Deriving the value avoids the comparison entirely and is the stronger fix anyway.
- **009 remains open deliberately.** Attachment authorization needs a decision between an ownership mapping and signed URLs before any code: the filesystem path carries no ownership, the URLs are already embedded in existing messages, the service worker caches them, and native clients fetch them directly. Rushing it would break image loading everywhere.

## [2.103.1] - 2026-09-21

### Security

An independent audit of v2.103.0 raised 1 Critical, 9 High, 5 Medium, 4 Low and 5 Informational findings. This release fixes the Critical and the three High findings that are Communities' own. The remainder — including five High findings inherited from wave federation, WebSocket authentication and uploads, which affect every wave on a node rather than only Communities — are recorded in `docs/communities/01-threat-model.md` §11 with their status, rather than left to be guessed at.

- **A peer could claim another peer's identities (CORTEX-COMM-001, Critical).** The cross-port session handler chose the peer from the request but took the principal's *namespace* from the answering peer's own claim. Because a cross-port identity is keyed on `(home_node, home_user_id)`, any active peer could answer the code exchange with a user id in another peer's namespace and be handed a session on that person's existing account — inheriting every Community role attached to it. The home-node standing check added in v2.100.0 offered no protection, because it reads the same field the attacker supplied: the control meant to protect remote membership was satisfied by the attacker's own assertion. A peer now speaks for its own users and nobody else's; a response naming a different home node is refused outright rather than reconciled, and pending remote invitations bind only within the authenticated namespace.
- **Every renewal path now asks the home node (CORTEX-COMM-003, High).** `/api/auth/token/refresh` was gated on home-node standing; `/api/auth/renew` mints a session too and was not. A person banned or deleted at home could simply renew there instead and keep their Community authority for as long as their peer stayed paired. A revocation control with a second door beside it is not a revocation control.
- **Role priority could be raised above the owner (CORTEX-COMM-004, High).** The guard judged a role's *current* priority and its proposed permissions, and never saw the proposed priority — so an admin could take a harmless role they already held, lift it over the owner, and use their existing admin powers to remove them. The escalation needed no capability nobody had granted; it needed a number the guard never looked at. The evaluator now judges the role it is about to become, and refuses a non-integer priority rather than coercing one.
- **Removal now revokes (CORTEX-COMM-005, High).** Role grants survived every exit, so a removed admin could rejoin a public Community through the ordinary join route and be an admin again. Removal that the removed person can undo is not removal. `removed` and `banned` revoke the grants and record what was taken in the audit log; `left` keeps them, because leaving is the member's own decision and returning to the rank you set down is reasonable. They were one code path and one behaviour before, which is how the unsafe half went unnoticed. A last-owner guard was added to removal and ban, so rank is no longer the only thing standing between an owner and being removed from their own Community.

### Changed

- Two tests that asserted the *old* removal behaviour have been rewritten. One of them, added in v2.94.0, explicitly blessed rejoining as a way to restore roles.
- An audit-log test that counted entries now asserts what the log contains instead. Counting broke the moment revocation began writing its own entries — the kind of brittleness that makes a real regression look like a suite needing its number nudged.

## [2.103.0] - 2026-09-21

### Added

- **COMMUNITIES and WAVES fold away too.** Both top-level sections are now collapsible, which makes every grouping in the list behave the same way — community, channel, category and now the two headings above them. Click the title to fold, and the chevron shows which way it is.
  - Collapse state is remembered per viewer, like the groups inside it. Which sections somebody folds is local to the browser they are sitting at, so an unreadable store simply means everything is open rather than an error.
  - The `+` and `⋮` beside a heading stop propagation: acting on a section never also folds it.

## [2.102.1] - 2026-09-21

### Fixed

- **The community panels were see-through, and it was not a design choice.** They used `--bg-secondary`, a variable declared in exactly **one** of the sixteen themes — so on every other theme it was unset and the panel had no background at all. Only the backdrop's dimming separated the text in front from the text behind, which is why it read as a deliberate transparency effect rather than a missing colour. They now use `--bg-elevated`, defined in all sixteen, and match the other modals: the same dim, the same solid surface, the same amber edge.

### Changed

- **One dismissal behaviour, shared by the modals that adopt it.** `useModalDismiss` now holds it in one place rather than each modal having its own opinion, and the three ways out are deliberately not equivalent: **Escape and the Close button always work; the backdrop only when there is nothing to lose.** The backdrop is the one people hit by accident, so it is the one with conditions.
- **The new-wave dialogue joins it.** Its `✕` becomes a labelled **Close** button, matching the community panel, and clicking away now closes it — but not while a title is typed, people are picked or a federated address is half-entered.
- **An open create form counts as work in progress**, even with nothing typed in it yet. Opening it is already an intention, and losing the form because the pointer landed an inch wide is the annoyance being fixed — not merely losing the characters.
- A refused backdrop click flashes the panel's edge. A dismissal that silently does nothing reads as a broken modal.
- **Clicking away still closes a community panel, but no longer by accident.** Two changes, both aimed at the misclick rather than the gesture:
  - The press must **start** on the backdrop as well as end there. Without that, selecting text inside the panel and releasing outside it counted as a backdrop click and threw the panel away mid-sentence.
  - **Work in progress is never discarded by a stray click.** With a half-typed community name, invite code or search in the box, a backdrop click flashes the panel's edge instead of closing it — the moment a misclick costs something is exactly the moment it must not.
  - **Escape closes**, ignoring unsaved input on purpose: pressing Escape is a choice, where clicking the backdrop is often an accident.

## [2.102.0] - 2026-09-21

### Changed

- **The wave list is split into two labelled sections: COMMUNITIES, then WAVES.** A single `WAVES` header used to sit above everything, so the communities you belong to appeared under a heading that did not describe them — the list read as though communities were a kind of wave.
  - Each header carries the same pair: **`+` creates, `⋮` manages.** Keeping creation out of the menu is what makes that readable at a glance; a menu whose first item is "New…" trains people to open it for everything, and then the menu is where creating lives after all.
  - **COMMUNITIES**: `+` opens the panel with the create form already showing; `⋮` offers Manage Communities, Browse Public (which searches as it opens) and Join With A Code (which focuses the code field). Each menu item lands on the thing it names rather than on a generic panel with the control somewhere in it.
  - **WAVES**: `+` opens the new-wave dialogue; `⋮` keeps Manage Categories, Ghost Protocol and Show Archived. The `⚙ Communities` entry is gone from here, because communities now have a header of their own.
  - When Communities is switched off for the instance, the COMMUNITIES header is not rendered at all; when it is on but you belong to none, the section says so rather than sitting empty.

## [2.101.0] - 2026-09-18

### Added

- **Three-dot menus on communities, channels and categories.** The gear on a community header is gone; every group now carries the same `⋮` affordance the wave rows have, so "there are actions here" looks identical everywhere. A community offers **New Channel**, **Invite People** and **Manage Community**; a channel offers **New Wave Here**, **Rename Channel** and **Manage Community**; a category offers **New Wave Here** and **Manage Categories**. Menu items that name a section open the community panel scrolled to it, so "Invite People" lands on the invites rather than the top of a long panel.
- **Starting a wave from a group header files it there.** From a channel the wave is created and filed in one request, so a failure cannot leave an orphan; from a category the label is applied immediately afterwards, since categories have no create-time route. The new-wave dialogue names where it is about to put it.

### Fixed

- **Community channels looked empty to anyone on a slow connection.** The client requests `minimal=true` in low-bandwidth mode, and that query never selected `community_id` or `channel_id` — so the shared mapper produced the keys with null values, and every channel reported nothing in it. Found only because headless Chrome reports a slow connection and so took the low-bandwidth path by default; no other test is ever slow. This is the fourth time a field has gone missing between the database and the screen in this project, and the first where the mapper was innocent and the query was at fault.

## [2.100.0] - 2026-09-18

### Security

- **Cross-port sessions renew, and a renewal cannot outlive the member's standing at home.** They were 24 hours and non-renewable, so somebody attending a community from another server re-ran the full approve-at-home redirect every day. That was reasonable conservatism when cross-port meant an occasional visit and the wrong shape once it is how a person attends every week.
  - The naive fix would have been a security regression: `POST /api/cross-port/session` hand-rolled its own 24-hour token (bypassing `issueAuthCredentials`, the same class of mistake as the v2.81.2 bug), and simply giving it a refresh token would have granted a **90-day sliding session** to someone their home node could ban the next day.
  - So the home node is **asked**. A new signed endpoint, `POST /api/federation/cross-port/verify`, answers whether it still vouches for an identity, and the refresh path consults it. A clear "no" revokes the whole token family immediately.
  - **Unreachable is not the same as unwelcome.** A peer that is merely down keeps its people working for a grace period of seven days, because otherwise a reboot would log out everyone who came from that node. An operator *suspending or unpairing* a node takes effect at once, because that is a deliberate act. Beyond the grace window, an unreachable node's members are asked to sign in again.
  - Verification is cached for an hour, so a refresh does not become a round trip to another server every time.

### Added

- **Channels can be renamed and deleted from the community panel.** The routes have existed since Phase 3 and nothing called them. Renaming leaves the address alone — the label moves, the slug does not — and deleting asks first, saying plainly that **the waves inside are not deleted**: they go back to being ordinary waves.

### Fixed

- **`rowToUser` never exposed a user's cross-port identity.** The columns have existed since v2.56.0, and the mapper carried none of them — so anything reading a user through the normal path could not tell a remote identity from a local one. The new session gate read `user.is_cross_port` as `undefined` and silently never fired; a two-node test caught it. This is the **third** time in this project that a mapper omission has made broken code look like working code, after the wave mappers in v2.94.0 and the capability list in v2.97.0.

## [2.99.2] - 2026-09-18

### Added

- **Communities, Phase 7 — hardening.** No new behaviour; this phase attacks what the previous six built. 10 tests, suite 237 → 247.
  - **A database that predates Communities upgrades cleanly**, verified twice over. In the suite by stripping the Communities schema from a populated database and booting again — asserting every table returns, both wave columns return, the later `ALTER` for `community_invites.role_id` runs as well as the `CREATE TABLE`s, and not one row is lost. And by hand against a **real dev backup taken before v2.94.0**: 7 users, 25 waves, 599 pings, all twelve tables created, every count identical afterwards. "It worked on a fresh install" proves nothing about an upgrade, and this codebase has been bitten before by a guarded `CREATE TABLE` that never gains its later columns.
  - **Migrations are idempotent** — they run at every boot, so a third boot must neither duplicate nor undo anything.
  - **Type confusion is refused, not coerced.** A name that is an object must not become `[object Object]`, and a permissions list that arrives as a string must not be read a character at a time into a role holding capabilities nobody chose.
  - **A nonsense `expectedStateVersion` refuses rather than being skipped**, the hazard being a garbage value that compares equal to nothing and quietly bypasses the check it was meant to fail.
  - **Hostile strings are stored as data.** SQL fragments, `<script>`, `onerror=` and traversal attempts are refused or stored inert, and the table the first one tried to drop is still there afterwards.
  - **A malformed body is a 4xx and the server keeps serving** — six shapes of broken JSON, then a successful request to prove it survived.
  - **An id from another table is not a way in.** A wave id in a community-shaped URL is refused, because opaque ids are not a control.
  - **Federation failure degrades the right way.** A home node going *down* does **not** revoke its remote members: standing is about the pairing, not reachability, so a reboot or a network blip must not quietly eject everyone who came from that node — only an operator suspending or unpairing it should, and that is a deliberate act. A new cross-port login against a dead node fails promptly rather than hanging.
  - **Listing many channels stays one request.** The channel listing counts waves per channel, which done naively is a query per channel: fine at three, not at two hundred.

## [2.99.1] - 2026-09-18

### Added

- **Search for people on this server and add them to a community directly.** The invite code works for anyone you can reach; this is for people who already have an account here, and it was the half that had no UI — `POST /api/communities/:id/members` has accepted a handle or user id since Phase 3, and nothing called it.
  - Debounced search against `/api/users/search`, with current members filtered out so the list never offers to add somebody who is already in. Two characters minimum, which is the server's rule rather than the screen's.
  - Gated on `member.invite`, like every other way of bringing someone in — an ordinary member cannot add people, which is asserted in the tests rather than merely hidden in the UI.
  - **Adding is not inviting.** It puts them in straight away rather than asking them, and the screen says so in place. An accept-or-decline flow would be better manners and is a larger piece of work — Cortex crews have one, communities do not.

## [2.99.0] - 2026-09-18

### Added

- **Communities, Phase 6 — the Communities UI.** A rail listing the Communities you belong to, the channels inside one, and the waves filed in a channel. Creating a Community, joining with an invite code, browsing public ones, creating channels, minting invite codes, inviting someone from another server by address, and seeing the member list with remote members marked by their home node.
  - **Opening a wave hands off to the ordinary wave view** rather than rendering a second, subtly different copy of it. A wave inside a channel is an ordinary wave.
  - **The channel's wave list shows only what the caller can already see.** Community membership does not grant access to the waves filed in a Community, so a fuller count would be a slow leak of a private wave's existence. The screen says as much, in place: *filing a wave here does not change who can read it.*
  - Controls render from the **capability list the server returned**, not from a role name — so a Community with custom roles gets a UI that matches what its people can actually do. Hiding a control remains a courtesy; the server refuses regardless.
  - An invite code is displayed once, with a note saying so, because only its hash is stored and there is no way to show it again.
  - **Starting a wave in a channel, and filing an existing one into it.** `POST /api/waves` accepts a `channelId` and creates-and-files in a **single request** — create-then-file is two, and a failure between them leaves an orphan wave nobody asked for and nobody can find. The two authorizations stay separate and both must pass. From the channel view you can also file one of your unfiled waves, or take one back out again.
  - Filing still changes only where a wave is **listed**: privacy is whatever was asked for, never inherited from the channel.

### Fixed

- **A public community could be found but not joined.** The only join route took an invite code, so "Public — anyone can find it" was a promise the server could not keep: discovery listed communities that nobody could then get into without someone minting them a token. `POST /api/communities/:id/join` now admits anyone to a **public** community and to an **unlisted** one — not being listed is the whole of what unlisted means, and a person holding the link was given it deliberately. Private stays invite-only and answers **404 rather than 403**, because 403 would confirm a community somebody was not meant to know about exists. A ban still refuses, an open door is not a way around one, and joining twice succeeds quietly rather than erroring on a second click.
- **The create form no longer remembers the last visibility you chose.** It kept the previous selection, so someone who made a public community and then made another got a second public one without the word ever being shown to them again. A privacy control should not have memory; it resets to private.
- **Browsing public communities came back.** The rebuilt panel dropped it, which left the person most in need of it — someone who belongs to nothing — with only "create one" and "paste a code".

### Changed

- **The sidebar nests: community → channels → waves, each level collapsible.** The community name was first rendered as a subtitle squeezed beside the channel name, and in a narrow sidebar the two truncated into each other and neither could be read. Nesting says the same thing legibly, and gives somewhere to fold away a whole community you are not using today. Collapse state is per viewer in `localStorage` — personal categories persist theirs on the category row, but which groups someone folds away is local to the browser they are sitting at, and failing to read it back should cost nothing.
- **Communities is not a tab.** The first cut made it a top-level destination that also listed the waves in each channel — so reading one conversation spanned two views: you picked a wave inside a channel and were thrown into a different tab to read it. Cortex had already solved this problem once, with wave categories, and a community channel is simply the *shared* version of a category. So channels now appear as groups in the wave list beside your own categories, `⋮ → move` offers channels alongside categories, and a wave in a channel opens where every other wave opens. Managing a community is a panel, reached from the ⚙ on a channel group or from the wave-list options menu.
  - The grouped list is now used whenever there are categories **or** channels. It was categories alone, which would have hidden every channel from anyone who had never made a category.

### Changed

- **Communities is an opt-in instance feature, and defaults OFF.** It joins `publicServerEvents` rather than the switched-on-unless-disabled group: it is a whole new social surface, and a node that upgrades must not wake up hosting one. Admins enable it under ADMIN → INSTANCE CONFIG. The gate is registered on the route prefix rather than per handler, so a route cannot be added that forgets it, and it refuses everyone including a node admin — a feature that is off is off, and an admin who wants it on has a switch.

### Notes

- **This UI was driven in a real browser**, unlike the first attempt, and doing so immediately found two things a build cannot: a menu entry wired to `onClick` where the renderer calls `item.action?.()`, which made the Communities entry **silently inert**; and `channels` never being passed from `WaveList` to the grouped list, so every channel loaded correctly and none of them rendered. Verified by driving it: the groups appear, a wave moves between UNCATEGORIZED and a channel from the row menu (badge 0 → 1, toast confirms), and opening a wave inside a channel keeps the channel list on screen rather than navigating anywhere.

## [2.98.0] - 2026-09-18

### Added

- **Communities, Phase 5 — abuse limits and node-admin controls.** `server/lib/communities/limits.js` holds every ceiling in one place, so "what are the limits" has one answer rather than several. Backend only; still no UI.
  - **Per-actor, per-Community mutation budget (D-2).** Distinct from the HTTP rate limiters on purpose: once a Community has participating nodes, one local action becomes N signed requests, so a member looping create/delete is a fan-out attack on peers rather than a noisy neighbour — and the limit that matters there is per actor per Community, not per IP. 60 changes a minute, with `Retry-After`. Reads are never charged, and being throttled in one Community does not affect another.
  - **Creation caps (D-1)** on channels, roles, members, live invites, pending remote invitations, and Communities owned per user. Refusals name the ceiling, so a caller can tell a limit from a malfunction. The per-user ownership cap is what makes "anyone may create a Community" safe on a shared node.
  - **Listing limits truncate; only creation limits refuse.** This is the lesson `BROADCAST_PING_LIMIT` was added to record — a very long wave once produced a federation request that receiving nodes rejected outright, losing the entire broadcast rather than most of it. Limits should degrade, not discard.
  - **Node-admin controls**: list, suspend, unsuspend and close a Community from *outside* it. Deliberately not modelled as "node admins implicitly hold every Community capability", which would quietly grant an admin the ability to read a Community's private business — a different power from being able to stop it. Suspension freezes a Community for its owner too and is fully reversible; closing one detaches its waves rather than destroying them. Both are audited inside the Community and in the node activity log.

### Fixed

- **An over-long optional field silently erased it.** `boundedString` collapsed "you sent nothing" and "you sent far too much" into the same `null` — correct for a required field, where both are a 400, and quietly wrong for an optional one: submitting a description past the limit stored `null`, so too much text *deleted* the description instead of being refused. Affected the Community description on create and update, the channel description on create and update, and the ban reason. Silent data loss is a worse outcome than the validation error it was standing in for.
- **Step-up re-authentication ran before the permission check** on the new admin routes, so someone who was not an admin at all was asked to confirm their password for an action they could never perform. Beyond being confusing, it implies the action exists and that proving themselves is all that stands between them and it. The role is now established first.

### Notes

- **F-2 and D-3 remain open and are not yet reachable.** No Community action produces a federated event — membership is local to the hosting node, `community_events` is written by nobody, and there is no snapshot endpoint for a peer to force a resync of. Both requirements are kept intact in the threat model for whenever Communities replicate. What exists today is the mutation budget, which bounds how fast such events could ever be produced.

## [2.97.0] - 2026-09-18

### Security

- **A remote member's standing is now re-checked, not assumed permanent.** Once cross-port auth created a local stub row, nothing ever asked again whether the node that vouched for that person still did — so suspending or unpairing a federation peer left its users' Community membership entirely intact. `authorize()` now refuses a cross-port actor whose home node is not an **active** peer. Suspension is reversible: re-activating the peer restores standing without anyone re-inviting members, and a local user has no home node to lose.
  - **Scoped deliberately, and the wider question is left open on purpose.** This gates Communities only. A cross-port user whose node has been unpaired keeps any existing session and any wave participation they already held, because revoking those is a node-wide authentication decision rather than one for the Communities evaluator to make by itself. Recorded as S-1 in the threat model: someone should decide what unpairing a node is meant to mean for sessions and waves, because today it means nothing.
- **A route was computing its own capability list.** Phase 3's rule is that no handler decides a permission inline; `GET /api/communities/:id` broke it for the listing case by calling `db.getMemberCapabilities` directly, which knows about roles and nothing about standing. It reported a remote member's full capabilities while every gated endpoint correctly refused them. The evaluator gained `effectiveCapabilities()` so that "what can they do" and "may they do this" cannot disagree. Found by the two-node test.

### Added

- **Communities, Phase 4 — remote membership.** Someone with an account on an allied node can now be invited to, and hold roles in, a Community here. No state replication: a Community still lives on exactly one node and its members come from many.
  - **Invitations are addressed to `handle@node`, before that person has any local row.** A remote person does not exist here until they cross-port in, so the invitation waits against the address and binds on their first arrival — that lifecycle, an invitation outliving the absence of the account it is for, is the substance of this phase. Matching uses the handle **at home**, not the local one, because cross-port auth suffixes handles on collision and matching the local form would miss exactly the people whose names clashed.
  - The target node must be an **active federation peer**; an arbitrary hostname would make the invitations table a free-text store keyed by attacker input. An address is no more entitled to confer an administrative role than a link is, and binding cannot overrule a ban imposed after the invitation was sent.
  - Binding is idempotent and cannot cost someone the login they have just completed: a failure there is logged, not raised.
  - Remote members are visibly remote in the member list, with their home node shown, so an operator can see whose user an account actually is.
- **A two-node integration test.** Two real servers are started, paired as federation peers with real keypairs, and the **actual** cross-port handshake is run — initiate, approve at home, signed server-to-server exchange, session — with nothing simulated but the browser redirect. It then suspends the home node and asserts the borrowed rights are withdrawn, restores it and asserts they come back. 11 tests; suite 194 → 208.

## [2.96.0] - 2026-09-18

### Added

- **Communities, Phase 3 — the API.** 29 routes covering create, discover, join, leave, members, roles, channels, invites, bans and the audit log. Backend only; no UI yet. Per implementation plan §1.2 this phase validates the domain model and is explicitly **not** a licence to shape the API around local-only actors — every handler builds an actor object and hands it to the one evaluator, so Phase 4 adds remote callers instead of rewriting these routes.
  - **No handler computes a permission inline.** `requireCommunityCapability()` calls `authorize()` or the decision does not happen. Where holding a capability is not sufficient — removing a member, granting a role, filing a wave — the handler additionally calls the matching named guard from Phase 2.
  - **Filing a wave requires authority over the wave, not merely over the channel.** A Community owner holding every capability still cannot file someone else's private wave into their own channel; the wave's own rules decide. Tested from both directions, including that the owner still cannot read a private wave sitting in their channel afterwards.
  - **Invites: I-1 and I-2.** Only a hash is stored, so a database read cannot yield a working invite, and the plaintext token is returned exactly once at creation — the listing endpoint returns neither the token nor its hash. Redemption claims a use through a single guarded `UPDATE`, so the database decides the race: six concurrent redemptions of a single-use invite produce exactly one member. An invite may never confer an administrative role, checked **by capability rather than by role name**, and re-checked at redemption in case the role was edited into something administrative after the link was sent.
  - **Enumeration (M-1).** A private Community answers 404 rather than 403 to a non-member, because 403 confirms it exists. "No such invite", "revoked", "expired" and "used up" all return one identical response, since distinct answers tell someone holding a guess how close they are.
  - **The last owner cannot leave**, and the check runs inside the transaction that would perform the write — checking first and writing afterwards is a race whose failure mode is a Community only a node admin can rescue.
  - Deleting a Community or a channel never deletes the waves inside; they fall back to uncontained, which is the normal state for the great majority of waves.
  - Bounded string lengths on every user-supplied field, strict slug shapes, and `apiLimiter` throughout; invite redemption is rate-limited as a credential endpoint, because it takes a secret and reports whether it was right.
  - Deleting a Community requires step-up re-authentication.

### Changed

- **The `member` role now holds `channel.move_wave`.** Members could create a wave in a channel but not file an existing one there, which protected nothing — filing is double-gated, so a member can only ever move a wave they already control, and the restriction merely pushed people towards re-creating conversations and losing the history. Found because an end-to-end test of the ordinary case failed.

### Fixed

- `community_invites` gained the `role_id` column it needed. Phase 1 shipped the table without one while Phase 2 shipped the rule policing *which* role an invite may confer, so the column was the missing half.

## [2.95.0] - 2026-09-18

### Added

- **Communities, Phase 2 — the authorization evaluator.** `server/lib/communities/authorize.js`: the single place that answers "may this actor do this here". Still no routes and no UI; this is the security boundary the rest of the project will be built on, so it ships and is tested on its own. 25 tests, one per threat-model finding it addresses.
  - **Actors may be remote from day one (threat model A-1).** An actor is `{ kind: 'user' }` or `{ kind: 'federated', handle, node, homeUserId }`. A federated actor resolves against the cross-port stub rows by `(home_node, home_user_id)` — **never by handle alone**, because handles collide across nodes and cross-port auth already suffixes them for that reason — and is denied outright when no local row exists. A well-signed envelope proves the peer *said* "Alice banned Bob"; it is not evidence that Alice held `member.ban` here. Holding a local row is still not membership, and membership is still not capability; each step is tested separately, including a peer claiming a purely local account.
  - **Privilege escalation is blocked by named functions, not by caller discipline (A-3).** `canGrantRole` enforces that **you cannot grant a capability you do not hold** and that the granted role sits strictly below your own priority. `canEditRole` blocks priority inversion — a moderator editing the admin role rewrites the powers of people above them without touching a membership — and refuses managed roles entirely. `canActOnMember` requires *strictly* greater priority, so two admins cannot remove each other. `canInviteConferRole` checks **capabilities rather than the role name**, so a custom role quietly holding `member.roles` is caught as readily as one called "admin". `wouldLeaveNoOwner` guards the last-owner case.
  - **Cross-Community IDOR is refused (A-4).** `authorize()` takes an optional resource and verifies it belongs to the Community in the request. A resource that does not exist is refused rather than ignored, so a bad id can never read as "no constraint given".
  - **Mutations may commit to a state version (A-2)** rather than being judged against wall-clock time, since timestamps are attacker-controlled and clocks disagree. Refusing on conflict is the V1 behaviour; guessing is not.
  - **Fails closed throughout:** unknown capability, missing or suspended Community, unresolvable actor, corrupt role data and thrown exceptions all deny. A ban outranks a role that was never revoked, and a suspended Community is frozen for its owner too.
  - **It cannot grant access to a wave, by construction.** Channel visibility gates discovery; wave privacy gates content. There is deliberately no `canReadWave`, no capability whose name could be mistaken for one, and a named `assertNeverGrantsWaveAccess` guard that a future refactor would have to delete on purpose. The test asserts that a Community owner holding every capability is still not a participant of a private wave filed in their own channel — if that ever changes, moving a wave into a Community becomes a mass disclosure.

### Fixed

- **A remote user with no avatar could not complete a cross-port login.** `users.avatar` is `NOT NULL DEFAULT '?'`, and a column default applies only when the column is *omitted* — passing an explicit `NULL` still violates the constraint. `upsertCrossPortUser` passed `avatar || null` on both its insert and its update path, so any home node whose exchange payload carried no avatar produced `500 Failed to create local user`, with the cause invisible from the response. `createUser` had always defended with `|| '?'`; this path now matches it. Found while building the Phase 2 remote-actor tests, which is exactly the case it breaks.

## [2.94.0] - 2026-09-18

### Added

- **Communities, Phase 1 — the domain model.** Tables, capability vocabulary and the data layer for a first-class Communities layer. Deliberately inert: no routes, no federation, no UI, and nothing in the running application reads any of it yet. The authorization evaluator is Phase 2 and anything user-facing is Phase 3+. The schema is the expensive part to change once there is data in it, which is why it goes first and alone.
  - **A channel is a container that holds waves, not a wave.** `Community → Channel → Wave → Ping`. A wave keeps its own participants, privacy and encryption keys and merely gains a `channel_id`, so moving one into or out of a Community changes nobody's access. The earlier design had the channel *be* the wave, which meant a four-person private wave joining a forty-member Community would have disclosed its whole history to thirty-six people at the moment it moved. Four tests guard that invariant directly.
  - **Both containers are nullable, permanently.** An uncontained wave is the normal case, not a migration backlog — all 44 waves across the two production nodes are uncontained today. Direct messages, crew waves and profile waves must stay that way: forcing a two-person conversation into a Community would hand that Community's staff a structural claim over it.
  - **Node-level channels use `community_id IS NULL`** rather than a literal "node Community" row, which would invite questions with no good answers (can you leave it, who owns it, does it federate). The uniqueness index is on `IFNULL(community_id, '~node~')` because in SQLite two NULLs are distinct in a UNIQUE constraint — without it a node could accumulate any number of channels slugged `general`.
  - **Roles hold capability sets, not ranks.** The instance ladder (admin > moderator > user) and the per-wave ladder both work by rank because their powers nest; Community powers do not — a Community may want someone who runs events but does not touch members. `priority` exists only to answer "may this member act on that one". Four built-in roles are seeded with every Community, and `owner` cannot be deleted or edited away, because a Community whose owner has revoked their own ability to manage it has no route back that does not involve a node admin.
  - **A removed member keeps their role rows and loses every power.** The grants survive so rejoining restores standing; reading them as live capabilities would make "removed" mean nothing.
  - **Bans use `ON DELETE RESTRICT`** — deleting a banned user fails loudly rather than quietly readmitting them. Foreign keys are enforced, so this is tested rather than asserted in a comment.
  - **Visibility is `public` / `unlisted` / `private`.** Unlisted is reachable by link and never listed. Included although the UI may offer two, because it costs nothing now and is unpleasant to retrofit once real Communities exist.
  - Corrupt data in a `permissions` blob reads as "holds nothing" rather than throwing — an exception inside an authorization check is an outage, an empty set merely denies.
  - **All three wave mappers carry the container ids.** This file has three and they drift, which CLAUDE.md records as a standing trap; a column no mapper exposes is a column no reader can see, and Phase 3 would otherwise have found channels that appear empty.

### Changed

- **The cross-port session limitation is no longer recorded as blocking production.** Cross-port sessions are 24 hours and non-renewable, so a remote member re-authenticates daily. That is a convenience cost, not a security gap: the behaviour **fails closed**, and the obvious fix is worse. `POST /api/cross-port/session` hand-rolls its own token instead of calling `issueAuthCredentials` — the same bypass class as the v2.81.2 bug — and routing it through with `supportsRefresh` is a one-line change that would grant a 90-day sliding session to someone their home node could ban tomorrow. A correct fix needs home-node revalidation on refresh, which is federation work and cannot bite before Phase 4.

## [2.93.1] - 2026-09-18

### Security

- **A federation signature must now cover the date and the request body.** The verifier rebuilt its signing string from the header list inside the sender's own `Signature` header, with no floor on what that list had to contain — so a peer could sign `(request-target)` alone and leave everything else outside the signature.
  - **No signed date meant no freshness check.** The 5-minute replay window received `new Date(undefined)`, computed `NaN`, and `NaN > 5` is false — so it passed. A captured request stayed replayable indefinitely, including one captured from a node that has since been suspended.
  - **No signed digest meant an unauthenticated body.** The digest header was still recomputed and compared, but a digest outside the signature can be rewritten alongside the body it describes, so the comparison proved nothing.
  - Forging a signature was never possible without the private key; the exposure was replay of genuine captured traffic, which is exactly what a freshness window exists to prevent.
  - `(request-target)`, `host` and `date` must now be signed, plus `digest` whenever the request carries a body; a body without a digest is refused, and an unparseable date is rejected explicitly rather than evaluating to `NaN`.
  - The same floor is applied to the **bootstrap pairing path**, which is the least trusted signature check in the system — the key arrives in the request itself, so all the signature proves is that the sender holds the matching private key.
  - **No legitimate Cortex traffic is affected.** Every node has always signed `(request-target) host date` plus `digest` when a body is present, so the requirement rejects nothing a Cortex node has ever produced.

Found during Communities Phase 0 reconnaissance (`docs/communities/01-threat-model.md`, finding F-1) and fixed on its own rather than inside that project, since it affects federation as it ships.

## [2.93.0] - 2026-09-17

### Added

- **Links in an event's description are now clickable.** A ticket link pasted into a description rendered as text to be retyped by hand — on a public page where the whole point is for someone to go and buy a ticket. They are now links, on the public event pages, in the in-app event detail, and on the event card in a wave.
  - Only explicit `http://` and `https://` addresses are linked. Bare domains are deliberately left alone, because matching them turns "Sat." and "e.g." into links and the cure is worse than the disease.
  - Trailing punctuation stays out of the link, so "tickets at https://example.com/show." links the address and leaves the full stop behind. Brackets are balanced rather than blindly trimmed, so a Wikipedia-style `..._(opera)` URL survives intact.
  - Links open in a new tab with `noopener`, and clicking one inside an event card no longer also opens the event behind it.

### Fixed

- **Line breaks in an event description no longer collapse inside the app.** The public pages have always preserved them; the in-app event detail did not, so the same description read as one run-on block.

### Technical

- The linkifier returns text/link *segments* and the component builds React elements from them, so no HTML string is ever generated and there is nothing for markup to be smuggled into. Only a string already matched against an `http(s)` pattern can become an `href`, which is what makes `javascript:` and `data:` unreachable rather than filtered.

## [2.92.2] - 2026-09-17

### Fixed

- **Following a second page before confirming sent no email, while the page said to check your inbox.** Reported from a real sign-up: two waves followed with one address, two "check your email" messages, one email. The subscription was recorded correctly and the single confirmation did cover both — but from the outside it looked broken.
  - A repeat sign-up from an unconfirmed address now **resends the same confirmation link**. Deliberately the same one rather than a fresh one: rotating it would quietly kill the link in the email they already have, which is worse than the problem being fixed. The existing per-address rate limit still applies.
  - The confirmation message no longer claims an email was sent when none was. It now reads "You're on the list. If this address isn't confirmed yet, check your email for the link" — true whether the address is new, already pending, or already confirmed, so it still gives nothing away about which.
- **The sign-up form no longer has to be retyped for each page followed.** The address and name are remembered in the browser and prefilled, and the box mentions that one confirmation covers everything you follow. Stored locally only — it never leaves the device, and the server still requires the address on every request.

## [2.92.1] - 2026-09-17

### Fixed

- **The portal had no way to be kept posted.** v2.92.0 added following to the public *events* pages and missed `/portal` entirely, which offered only "view in Cortex" or "sign in" — so a visitor who simply wanted to be told when something new was posted had nowhere to say so. The sign-up box now appears under each wave on the portal too.
- **A wave with events switched off could not be followed at all.** The follow endpoint reused the events-page gate, which requires `events_enabled` — so a portal wave used purely for announcements, which is exactly the thing someone standing on `/portal` wants to follow, returned a 404. Following now only requires that the wave is published to the portal and has a slug. The events pages themselves are unchanged and still refuse a wave with events off.
- The portal's payload now includes each wave's slug. Following is keyed on the slug, and without it the portal had nothing to offer a follow box *with*.

### Technical

- The sign-up box moved to `client/src/components/public/FollowBox.jsx` and is shared by both public views rather than copied into the second one.

## [2.92.0] - 2026-09-17

### Added

- **Anyone can follow a public event page by email, without creating an account.** A visitor to `/events/<slug>` can now ask to be kept up to date — an address, optionally a name, and how often they want to hear. No handle, no password, no session: deliberately not a half-built account, and no access to anything that was not already public.
  - **Ten events posted in one evening is one email, not ten.** Everything queues, and a sweep drains the queue into a single message. This holds for *every* frequency — "as things happen" means "in the next sweep, batched", so a burst of posts can never turn into a burst of mail.
  - Frequency is the follower's choice — **once a day by default**, with as-things-happen and once-a-week available, changeable later from a link in any email without logging in to anything.
  - **Double opt-in.** Signing up sends exactly one email, containing a confirmation link, and nothing else is ever sent until it is clicked. An unconfirmed address is not even queued, so confirming cannot release a backlog. Unconfirmed sign-ups are discarded after a week.
    - Guest RSVP has always recorded an address without proving ownership, which is defensible for a single event with a cancel link in every message. An open-ended subscription is not: mailing an unverified address indefinitely is how a sending domain's reputation dies, and how Cortex becomes a way to sign a stranger up for post.
  - **One identity per address, and one link that stops everything.** Ten RSVPs used to mean ten unrelated guest records with ten separate cancel links; they now hang off a single follower, so unsubscribing once genuinely ends it. The unsubscribe link is stable rather than rotated, because people unsubscribe from whichever email they still have, months later, and a dead unsubscribe link is how a sender earns complaints.
  - Addresses are encrypted at rest with a hash for lookup, matching how guest RSVP emails are already held. Unsubscribing **deletes** the record rather than flagging it — an address that asked to be forgotten should not sit in the table.
  - Every response from the sign-up endpoint is identical whether the address is new, already subscribed, or invalid, so the form cannot be used to test which addresses are on a company's list.

### Changed

- **Guest RSVP now confirms the address once.** The existing confirmation email carries the verification link, and event reminders wait until it is clicked. Records created before this release have no follower attached and are untouched, so nobody's existing reminders stop.

### Technical

- Reminders are deliberately **not** part of the digest. "Your event is in an hour" cannot wait for a daily batch, so per-event reminders stay on the immediate path and go only to people who actually RSVP'd.
- Followers are queued only for waves actually published to the portal, and encrypted content is never queued — a follower has no keys and no account.
- The queue holds one row per follower per item, so a digest is a query rather than a recomputation and an item can never be sent twice. A failed send leaves items queued to retry rather than silently swallowing the only notice someone gets.

## [2.91.0] - 2026-09-17

### Added

- **Changing an event now tells the people it affects.** Editing one previously broadcast the change over the live connection and did nothing else, so it reached only whoever happened to be connected and looking at that wave at that moment. Move a rehearsal from 7pm to 6pm and the people most affected — the ones who had already answered and stopped thinking about it — were told nothing at all. They found out next time they opened the event, if they did.
  - Notifications go to everyone with a **stake** in the event: invited to it, or having answered. Not everyone who can see the wave, and not the person making the edit.
  - In-app and push immediately; email follows the existing rule of reaching only people who are offline, since anyone looking at the app has already been told in it. Per-wave mutes still apply.
  - The message says what actually moved — "moved to 2026-10-03", "start time now 18:00", "now at Studio 2" — rather than a bare "an event changed".
  - **Only material changes count**: the date, start time, end time or location. Fixing a typo in the description interrupts nobody, because a notification people learn to ignore is worse than none.
  - The edit form has a **TELL PEOPLE WHO ARE GOING** checkbox, on by default exactly when something material moved, and off otherwise. Tick it to announce a change that would not normally qualify, or untick it to correct a mistake quietly.
  - A client that says nothing at all falls back to notifying when something material moved. The alternative default is silence, which is the behaviour being fixed.

## [2.90.1] - 2026-09-16

### Fixed

- **An event can now be edited from the wave it belongs to.** Opening an event from a wave gave you a read-only view: to correct a time you had to leave, go to the calendar, find the same event and open it again. The original note called the wave "a read/RSVP surface", which sounded reasonable until you were looking straight at an event with the wrong time on it. Edit and delete now appear there, exactly as they do in the calendar.
- **Wave staff can edit the events they already organise.** v2.90.0 let a wave's admins and moderators invite people, chase non-responders and take the register — but editing stayed creator-only, so they could run an event without being able to fix its start time. Editing and deleting now use the same check as organising it.
  - The edit and delete buttons follow the server's answer rather than guessing from the event's creator, so what is shown matches what will actually be accepted.
  - Deleting still asks for confirmation. An event is shared state, and removing one takes everyone else's answers with it.
  - Editing a server-wide event from inside a wave cannot silently re-scope it to that wave.

## [2.90.0] - 2026-09-16

### Security

- **The Git history has been audited for committed credentials — the last open item from the v2.86.0 review, whose §8 recorded that no such audit had ever been done.** Verdict: **no live credential has ever been committed.** Full method and findings in [docs/SECRET-AUDIT.md](docs/SECRET-AUDIT.md).
  - Coverage: 1,667 commits, 64 local branches, 107 remote-tracking refs, 160 tags and roughly 216,000 added lines, with zero origin heads missing locally. Every *added* line on every ref was examined, so a secret committed and later deleted is still caught.
  - **A VAPID keypair was committed to the README** in December 2025 as example output of the key-generation command. It is not a live key — the public half was compared by hash against all three environments and matches none of them, and it is already gone from the README at HEAD. **No rotation**, which matters: rotating VAPID invalidates every existing push subscription, so reflexively rotating would have broken push for everyone to fix a non-problem.
  - **A copy of the dev box's real `.env` exists as an unreachable object** — the `.env.bak-*` near-miss `.gitignore` already describes. It was staged and unstaged, never committed, and since Git only transfers objects reachable from commits it was **never pushed**. Exposure is limited to that machine's own `.git/objects`; clearable with `git gc --prune=now`.
- **The audit ships as a tool and a CI job rather than a one-off.** `tools/secret-scan.py` runs two passes: known credential formats, and bare env-style assignments with high-entropy values. The second pass is the one that matters here — Cortex's GIPHY, Klipy, Finnhub and OpenWeatherMap keys are plain alphanumerics with no prefix, so a scanner that only knew famous formats would have reported "all clear" while being blind to every key this project actually uses.
  - CI checks out with `fetch-depth: 0`, because a shallow clone would pass by not fetching the commits where a leak would live.
  - Accepted findings are fingerprinted in `tools/secret-scan-baseline.txt` by hash, never by value.

### Added

- **Events now track who was asked, not just who answered.** Cortex could record RSVPs but had no record of who had been *invited*, which meant the question every organiser actually has — **"who hasn't replied?"** — was unanswerable. That one gap is what this release closes; everything else here hangs off it.
  - **Invite people, or a whole crew.** Crew membership is resolved **at the moment of inviting**, not stored as a reference: someone who joins the crew next week was not invited to this rehearsal, and someone who leaves should not vanish from a register that already has their answer on it. Re-inviting the same crew adds only the people who are not already on the list.
  - **A roster showing GOING / MAYBE / NO / NO REPLY**, with the no-reply count highlighted because it is the only column that needs acting on.
  - **A nudge that reaches only the people who have not answered.** Deliberately not rate-limited by the reminder debounce — this is a person pressing a button about one specific event, not the automatic sweep — but still routed through the same notification gate, so a muted wave stays muted.
  - **A reply-by deadline.** After it passes, answers are refused with a clear message rather than silently accepted. Organisers stay exempt, because someone has to be able to fix a mistake.
  - **A cap on numbers with a waiting list.** Answering "going" to a full event records you as going **and waitlisted**, rather than refusing you — you said yes, you are simply queued. When someone gives up a place the earliest queued person is promoted **and told**; a silent promotion would be worse than no waiting list at all, because they would never learn they are now expected.
  - **An attendance register** — what happened, as opposed to what was said. Someone can answer "going" and not turn up, and that gap is the entire reason a register exists.
  - Organising an event is open to its creator, **staff of the wave it belongs to** (v2.88.0), or an instance moderator — so delegating a wave now delegates its events too.

### Changed

- **Answers are scoped to one occurrence instead of the whole series.** RSVP was keyed on `(event, user)`, so answering "going" to a weekly rehearsal marked you going for **every** rehearsal, forever. Invitations, answers and attendance are now all per occurrence — a concrete date, equal to the event's own date for anything non-recurring.
  - **This is a behaviour change to existing data.** The migration attaches every existing answer to its event's own date: the only occurrence a one-off has, and the anchor of a repeating one. A weekly series therefore keeps its answers on the first occurrence rather than continuing to apply them to every future date.
  - A date that is not a real occurrence of the event is refused, so an answer cannot be attached to a week that does not exist.
- Event cards in waves reference the series rather than a date, so they continue to act on the event's own date — unchanged behaviour, now explicit.

### Technical

- New `event_invites` and `event_attendance` tables; `events` gains `rsvp_deadline` and `capacity`; `event_rsvp` is rebuilt with `occurrence_date` and `waitlisted`, since SQLite cannot alter a UNIQUE constraint in place. The rebuild was verified against a copy of a real database before shipping.
- The roster query uses LEFT JOINs deliberately: the whole point is the people with no answer, and an inner join would hide exactly the rows worth chasing.
- `updateEvent` keeps its own explicit field map, separate from `createEvent` and `rowToEvent` — the third place an event field must be listed. Missing it meant the new fields could be set once and never edited, which is what a test caught.

## [2.89.0] - 2026-09-15

### Security

- **All outstanding dependency advisories are cleared.** The server, client and root trees now report zero vulnerabilities; eight moderate advisories were open before this release.
  - **Firebase Admin SDK upgraded 13.10.0 → 14.4.0**, which clears the Firestore, Cloud Storage, google-gax, gaxios, teeny-request and retry-request findings in one move. Worth correcting the v2.86.0 review here: it recorded that npm proposed "a Firebase *downgrade*". npm proposes an upgrade.
  - **`uuid` 10 → 11.1.1**, and a `uuid` override pins the transitive copies to the patched line. `@google-cloud/storage` is on its latest release and still requires `gaxios ^6`, which pins `uuid@9` — so there is no upstream fix to wait for, and the override is the fix. Both Cortex and gaxios call only `uuid.v4()`, while the advisory concerns `v3`/`v5`/`v6` when a `buf` is supplied, so neither was reachable in practice; the override removes the finding rather than the risk.
  - **The root `pm2` dependency is removed**, along with roughly 1,400 lines of lockfile. It was never required by anything in the repo, and the pm2 that actually runs is installed globally — both production nodes were already on a patched 7.0.3, so the "low PM2 advisory" described in the review was an unused copy sitting in the repo's own `node_modules`. The root manifest is now a test script and nothing else. (The dev box's global pm2 is 6.0.14 and does want updating; that is a host change, not a repo one.)
  - **CI's audit threshold drops from `high` to `moderate`** for the server tree, matching the client. The `high` setting existed for exactly one release to accommodate these findings.

### Changed

- **Migrated off the Firebase namespaced API.** firebase-admin 14 removes it entirely: `admin.credential`, `admin.apps` and `admin.messaging` no longer exist on the default export. Four call sites move to the modular entry points — `initializeApp`/`cert`/`getApps` from `firebase-admin/app` and `getMessaging` from `firebase-admin/messaging`.
  - This was a real break, not a formality. `admin.apps.length` guards both the FCM token-registration route and the push send path; against v14 it raises a `TypeError` on an undefined property, so registering a device would have returned a 500 instead of a clean 501, and push sends would have thrown. A test now pins that route to 501 when Firebase is unconfigured, so the readiness check must answer rather than throw.

## [2.88.0] - 2026-09-11

### Added

- **Per-wave and per-crew staff.** A wave can now have its own admins and moderators, entirely separate from the instance-wide Admin/Moderator/User ladder. Announcement waves were the reason: posting in one was restricted to the wave's creator and *instance* moderators, so delegating a single wave meant handing someone moderator powers over the whole node.
  - The ladder is **owner → admin → moderator**. The owner is the wave's creator and is never stored as a role; it is already a column on the wave.
    - **Admin** manages the wave: settings including the announcement flags, appointing moderators, invites, pinning, deleting any ping.
    - **Moderator** polices it: posting in an announcements-only wave, pinning, deleting pings. No settings, no appointments.
    - Only the **owner** deletes the wave or transfers it.
  - **The owner appoints admins; an admin appoints moderators only.** An admin who could mint other admins could entrench themselves against the owner, which is not what "help me run this wave" means.
  - **Crew roles carry into that crew's waves.** `crew_members` gains a `moderator` rung between admin and member, and a crew admin or moderator holds the same standing in waves the crew owns — so staff are appointed once in the crew rather than on every wave. The crew member button now cycles member → moderator → admin.
  - **Being appointed joins you to the wave.** Moderating something you cannot see is not a state worth supporting.
  - Inherited crew standing is **shown in the wave's staff list but not editable there** — it is changed in the crew. Trying to remove it returns a 409 that says so, rather than silently doing nothing.

### Changed

- Editing a wave's settings is no longer restricted to its creator; wave admins and instance moderators can too. Deleting a wave stays with the owner.
- **Wave staff can delete another person's ping.** Deletion was previously author-only with no moderator path whatsoever — not even an instance moderator could clear an abusive ping, which made "moderator" a title without the one power the word implies. The author, wave staff, crew-inherited staff and instance moderators can now remove a ping; everyone else still cannot. Applied to the legacy `/api/messages/:id` route in the same change, because legacy routes bypassing a new policy is precisely what the v2.86.0 review found for announcement posting and reactions.
- **A ping now records who removed it.** `pings.deleted_by` is set when someone other than the author deletes it, so a staff removal names its actor; NULL keeps its plain meaning of "the author removed their own", which is also every row written before this release. Deletion was author-only until now, so `deleted_at` was answer enough — with wave staff able to remove other people's pings, a soft-deleted row with no actor would be an unanswerable question, and moderation nobody can audit turns into an argument.
- **Pinning in an announcements-only wave is now staff-only.** Pinning is otherwise unchanged and stays open to anyone who can see the wave — the shared shelf is a participant feature. But in an announcement wave the pin banner is part of the publishing surface, so someone who may not post should not be able to promote a ping into it either.
- Crew ownership succession now runs **admin → moderator → anyone**, rather than admin → whoever happened to be first.

### Technical

- **Roles live in their own table, not a column on `wave_participants`.** Public and Verse-Wide waves have no participant rows at all — the exact trap `wave_mutes` hit in v2.84.0 — and announcement waves are very often public, so a column would have failed in the main case this feature exists for.
- **The role map is encrypted at rest**, one blob per wave under the existing `WAVE_PARTICIPATION_KEY`, falling back to plaintext with a warning exactly as participation does. `wave_participants_encrypted` exists so that a database dump cannot reveal social graphs; a plaintext `(wave_id, user_id, role)` table would have handed back the most interesting slice of it — the people who matter in each wave. A test asserts the role map does not appear in the database file in the clear.
- **Wave roles are deliberately not federated.** User IDs are node-local, so a moderator here is nobody on an allied port. Unlike the announcement flags in v2.83.1, which travel and treat the origin as authoritative, each port keeps its own staff for its own copy.
- `getWaveRole()` resolves owner, appointment and crew inheritance, highest wins. Instance moderators are deliberately *not* folded into it: it answers "what is this person to this wave", and callers that should honour instance rank say so explicitly, so "I was appointed here" stays distinguishable from "I outrank this node".
- New `tests/wave-roles.test.cjs` covers the authorization matrix against a live server — twelve cases, weighted toward what must be refused.

## [2.87.1] - 2026-09-11

### Fixed

- **A resumed phone could sit for minutes receiving nothing.** Reported against the version banner — a device left on v2.86.0 took a long time to be told a new version existed — but the banner was only the visible symptom. New pings, typing indicators and every other realtime event were equally late.
  - The server has always kept its side honest: it pings every 30 seconds and terminates any socket that fails to pong. The client sent pings and **threw the replies away** — the `pong` branch was literally `// Heartbeat response, ignore`. Nothing ever checked whether an answer came back.
  - That left the *half-open* socket undetected. When a phone suspends its webview — backgrounding, Doze, a wifi-to-cellular handover — the connection dies without a close frame. `readyState` stays `OPEN`, so every send appears to succeed while going nowhere, and `onclose` does not fire until the operating system's own TCP timeout expires. The three-second auto-reconnect was never broken; nothing was triggering it.
  - An unanswered ping is now treated as a dead socket: the connection is dropped and rebuilt. Worst-case detection falls from minutes to about 40 seconds.
  - **Resuming the app now probes immediately** rather than waiting for an interval the browser was throttling while backgrounded. `visibilitychange`, `focus` and `online` all trigger the check, so unlocking the phone reconnects at once instead of on the next tick.
  - Handlers are detached before a dead socket is discarded, so a late `onclose` arriving minutes later cannot tear down the replacement connection or queue a second reconnect.
  - `onerror` no longer leaves the heartbeat interval running — it did not always produce a close event, so each such reconnect leaked a timer.
  - Covered by `tests/ws-heartbeat.test.cjs`, which pins the contract the fix depends on: the server must keep answering `{type:'ping'}` with `{type:'pong'}`. If that ever regressed, every healthy client would now rebuild its connection on a timer.

## [2.87.0] - 2026-09-11

### Fixed

- **Tapping a ping squished it, and tapping again un-squished it.** Reported on Android and the mobile PWA: the first tap brought up the reactions, reply and ⋮ controls but narrowed the ping, and a second tap restored the layout while leaving the controls up.
  - Both halves were the same cause. v2.83.2 removed `padding-right: 90px` from `.cortex-msg-row:hover` because it narrowed the text column, re-wrapped the text and changed the row's height — but it left the **touch-side twin** of that rule behind as an inline style, `paddingRight: actionsRevealed ? '90px' : '12px'`, with a comment claiming desktop reserved the space via CSS. Nothing reserved it any more.
  - So the first tap set `actionsRevealed` and re-wrapped the text; the second tap cleared it, while a tap-stuck `:hover` kept the pill on screen. That is why tapping twice looked like it fixed the layout.
  - The padding is now constant. The pill is `position: absolute` over the row's top-right corner — the tail of the header line, normally empty — so it never needed reserved space on either input type.

### Added

- **Three more quick reactions: 💯, 🤣 and 😡.** Inserted next to their nearest relatives rather than appended, so the row still reads positive → funny → thoughtful → negative and the existing reactions keep their relative order.
  - The picker's mobile width goes from 200px to 260px. At fourteen reactions the old width showed about six, so the new ones would have sat off-screen behind a horizontal scroll nobody knew was there.

- **Typed emoticons become emoji.** `:)` sends as 🙂, `:D` as 😃, `;)` as 😉, along with `:(`, `:'(`, `>:(`, `:P`, `:O`, `:|`, `:/`, `xD`, `<3` and their `:-)`-style and `=)`-style variants.
  - Conversion happens on send and in the live preview, **before encryption**, so the stored ping holds the emoji itself. Nothing new runs on the server and it behaves identically in E2EE and plaintext waves.
  - An emoticon must be preceded by a space or the start of the message. That is what stops `https://example.com` becoming `https😕/example.com` — the `:/` there follows a letter. The boundary is expressed as a captured group rather than a lookbehind, which Safari only gained in 16.4.
  - **`:)` and `:shrug:` inside code are now left verbatim**, in fenced blocks and inline spans alike. Shortcodes were previously converted inside code too; on a platform where people paste code, that was wrong for both.
  - `B)` and `8)` are deliberately absent: `b)` is an outline marker, so "a) first b) second" would have sprouted sunglasses.
  - Covered by `tests/emoji-resolution.test.cjs` — 12 cases, weighted toward what must *not* convert, since this is the last point at which the text is readable.

## [2.86.0] - 2026-09-09

### Security

- Require item-specific, wave-scoped grants for shared Jellyfin and Plex media, and proxy playback through Cortex without exposing upstream credentials. Recheck authorization for media and HLS requests.
- Sanitize rendered message HTML, tighten message and watch-party authorization, validate Electron navigation and storage paths, and fail closed when requested database encryption is unavailable.
- Update dependencies to address confirmed security advisories.

### Fixed

- Correct broken references and notification helpers, regenerate compressed service-worker assets after injection, and prevent stale compressed HTML caching.

### Changed

- Remove confirmed Claude Code metadata and add regression tests and security review documentation.

### Documentation

- **Restored `CLAUDE.md`**, rewritten against the current tree rather than reverted. The deleted copy described a v2.58-era codebase — a single-file client, a version living in three places, no test suite — so reverting it would have reinstated stale guidance. It is the developer workflow and architecture guide, not a tool artifact.
- **The three LiveKit variables are now in `.env.example`.** The server has read `LIVEKIT_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` since voice/video shipped, but they had never been documented anywhere — so the only way to discover that calls need configuration was to grep the source. Documented alongside the constraint that each node needs its own LiveKit project, since the API secret mints room tokens.
- Documented the operational consequences of the v2.86.0 media proxy where an operator will actually meet them: streaming now consumes the Cortex server's own bandwidth rather than redirecting, and HLS session state is process-local, so a multi-worker deployment needs sticky routing for a playback session.
- `JWT_EXPIRES_IN` is marked as the legacy path it became in v2.75.0, pointing at the instance security policy that replaced it, and `SESSION_MAX_AGE_DAYS` now says it reaps session *rows* rather than setting how long a session stays valid.
- Corrected Tenor to GIPHY/Klipy in `README.md` and `docs/DEPLOYMENT.md` — Tenor was shut down by Google in 2026 and both still offered it as the default. Both now prefer Resend over SMTP, with the blocked-port-587 warning stated rather than implied.
- `README.md` brought current from v2.72.3: the v2.75.0 session model, fail-closed database encryption, scoped media sharing, and the crawl bar being admin-panel-configured since v2.80.0.
- `docs/API.md` carries an honest coverage note — roughly half of some 320 routes are undocumented, so `server/server.js` is authoritative when an endpoint is missing. Better to say so than to let the omission read as "this endpoint does not exist".
- `OUTSTANDING-FEATURES.md` completed table brought current through v2.86.0, and six superseded design/plan documents now carry a Historical banner instead of reading as current.

## [2.85.0] - 2026-09-09

### Changed

- **Emails are now plain and light instead of the Serenity terminal theme.** Every message — event reminders, mentions, replies, invites, password resets, verification codes, temporary passwords, new-device alerts, warnings and the admin test email — now uses system fonts and dark text on white, with one accent.
  - Dark HTML email does not survive contact with real mail clients: Outlook drops much of the styling, and Gmail and Apple Mail re-invert colours in dark mode, which is how amber on near-black becomes amber on white. Heavy inline styling on a dark ground also reads poorly to spam heuristics.
  - Monospace is kept only where it earns its place — verification codes and temporary passwords, which people read character by character and retype.
  - All ten templates now share one layout. Previously only three used the shared shell and the other seven carried their own copies of the same colours, so a change had to be made in ten places.

- **Emails are signed with the instance's name rather than a hardcoded "CORTEX".** A second node was sending mail headed with this project's name instead of its own. The name is read from instance branding at boot and refreshed whenever an admin saves the configuration.

### Fixed

- **The plain-text part of emails ran words together.** Tags were stripped without separators, so a table produced `WhenIn 1 hour` and paragraphs collapsed into one another. Block elements and table cells now produce line breaks and label separators, with cell separation applied only *between* cells so values no longer end in a stray colon.

## [2.84.2] - 2026-09-09

### Fixed

- **You could not create your first wave category.** The only entry point to the category manager was hidden until you already had a category — the menu item was gated on `categories.length > 0`, so with none there was nothing to click.
  - This is the root cause behind the missing ⋮ in v2.84.1: categories are per-user, the grouped wave-list layout was the only one with a row menu, and nobody without a category could reach that layout in the first place.
  - The item now always appears, reading **⚙ Create Category** when you have none and **⚙ Manage Categories** once you do. The manager itself already handled the empty case — it opens straight onto a create form.
  - Verified with the account's categories removed: the menu offered Create Category where it previously showed nothing, and the modal opened on its create form.

## [2.84.1] - 2026-09-09

### Fixed

- **The per-wave ⋮ menu never appeared for anyone without wave categories**, so Pin was unreachable and Mute — added the same day in v2.84.0 — was invisible to them.
  - The wave list has two entirely separate render paths: a categorised layout and a flat one. Only the categorised layout ever had the row menu.
  - Categories are **per-user** and only exist once someone creates one, so this was never about a particular server. It happened to show up on the second node because nobody there had created a category — that instance had **zero** — while the first node had four.
  - The menu is now one shared `WaveRowMenu` component used by both layouts, rather than a second copy that could drift.
  - Verified on the exact affected path by removing the test account's only category: the flat list went from **0** row menus to **13**, each offering Pin and Mute, with the mute call firing and no console errors.

## [2.84.0] - 2026-09-09

### Added

- **Per-wave mute.** A wave's ⋮ menu in the wave list now offers 🔕 MUTE NOTIFICATIONS, silencing that wave without hiding it. The wave stays in the list and still accrues unread counts — muting means "stop interrupting me", not "hide this".
  - Silences in-app notifications, push and email for that wave, for that person only.
  - **Calendar reminders are deliberately exempt.** Muting a chatty wave should not make someone miss a rehearsal; an event reminder is a commitment they opted into, not conversation.
  - Stored in its own `wave_mutes` table rather than as a column on `wave_participants`, because a wave you can *see* is not always one you are a participant *of*. Public and Verse-Wide waves are visible to everyone on the node with no participant row at all — and those are exactly the ones people want to silence.
  - Enforced in `shouldCreateNotification`, which every recipient decision in the notification fan-out already routes through, so a future notification type is covered without anyone remembering to add the check. `sendPushNotification` and `sendEmailNotificationIfOffline` carry the same guard as a backstop.
  - Unmuting skips the wave-access check on purpose: someone who has lost access to a wave must still be able to clear a stale mute rather than be stuck with it.

## [2.83.2] - 2026-09-09

### Fixed

- **Pings moved when you hovered or tapped them.** `.cortex-msg-row:hover` applied `padding-right: 90px`, which narrowed the text column, re-wrapped the text and changed the row's height — so the ping resized and shifted, along with everything below it.
  - Measured on a real ping: **118px tall while hovered, 93px when not** — a 25px jump, with the following ping moving by the same amount.
  - Worse on a phone, where a tap sticks `:hover`: the ping moved exactly as you reached for its reactions or ⋮ menu, which could put those controls under a different ping. This caused a reply to be moved onto the wrong ping.
  - The action pill is `position: absolute` over the row's top-right corner — the tail of the header line, normally empty — so it never needed reserved space. The padding rule is gone; the pill simply overlays while visible, the same approach Slack and Discord use.
  - Verified with the cursor parked off-row first, so "unhovered" was genuinely unhovered: **0px height change and 0px shift of the following ping**, with the pill confirmed visible so the test could not pass vacuously.

## [2.83.1] - 2026-09-09

### Fixed

- **Announcement settings did not travel with a federated wave.** A wave set to announcements-only on its origin arrived on an allied port accepting replies and reactions from anyone there, so the restriction had to be re-applied by hand on every port.
  - The broadcast payload carried only id, title, privacy, creator and creation date; the receiving node created the participant copy at the permissive defaults.
  - `post_policy`, `allow_replies` and `allow_reactions` now travel with the wave, on both the broadcast and the federated-invite path.
  - The origin is treated as **authoritative**: an existing participant copy is brought into line on every broadcast, so a re-broadcast repairs a wave that arrived before this fix, and tightening a wave on its origin cannot leave other ports permissive.
  - Changing the settings on an origin wave now **syncs to allied ports on save**, rather than only when the wave is re-broadcast.
  - **Both ends must be on v2.83.1** — the sending node has to include the settings and the receiving node has to apply them.

- A participant copy created from a **federated invite** also arrived at the permissive defaults; it now carries the origin's settings too.

## [2.83.0] - 2026-09-09

### Added

- **Re-broadcast a Verse-Wide wave to allied ports.** Wave settings now has a RE-BROADCAST TO ALLIED PORTS action for Verse-Wide waves, which re-sends the wave and its history to every currently-allied port.
  - Federation was push-only **and one-shot**: `wave_broadcast` was sent solely at the instant a wave's privacy became Verse-Wide, to whichever ports were allied at that moment. A port allied later never received waves promoted before it joined, and **nothing could fix it from either side** — a receiving node cannot request a wave (there is no discovery, join or subscribe path, by design), and toggling privacy on the origin does not re-send, because the send is gated on `federation_state` being `local` and `updateWavePrivacy` never resets it once it is `origin`.
  - Cortex Updates was exactly this case: promoted 2025-12-02, the second node allied 2026-08-06, so it was permanently invisible there.
  - Restricted to the wave creator or an instance admin. Refuses a participant copy, since re-broadcasting a wave that originates elsewhere would announce another node's wave under this one's name.
  - Idempotent — the receiver matches on origin node plus origin wave id and skips a wave it already holds, so pressing it twice is harmless.
  - Reports **per-port** outcome rather than a bare success, because whether the wave actually arrived is the entire point of pressing the button.

### Changed

- The promotion path and the new action now build their payload through one shared function, so the two cannot drift apart.
- A wave's federation relationship is recorded **only once the receiving port accepts it**. Previously it was recorded before sending, so the table claimed deliveries that had never happened.
- Broadcasts send at most the newest 1000 pings. A very long wave previously built a single enormous request that a receiving node would reject outright, losing the entire broadcast rather than most of it.

## [2.82.0] - 2026-09-09

### Added

- **Announcement waves.** Any wave can now restrict who posts in it and whether it takes interaction at all — the shape needed for an updates feed that shouldn't collect comments around each post.
  - Three new settings in wave settings: **who can post** (everyone, or only the wave owner and instance moderators/admins), **allow replies**, and **allow reactions**.
  - Modelled as three columns on `waves` rather than a fourth `privacy` value, deliberately. Privacy answers *who may see*; these answer *who may write*. Folding them together would make "crew-only announcement" inexpressible and force a new branch into every privacy check. As separate flags, an existing wave converts in place without touching its visibility.
  - Replies and reactions are **absolute when switched off** — staff included. An admin who needs to add something posts a new announcement or turns replies back on. A staff exemption was considered and rejected: it makes the wave behave differently depending on who is looking at it, which is the confusion the feature exists to remove.
  - Threading follows the replies switch, since a thread is a reply surface. *Un*threading stays allowed, so turning replies off cannot strand a wave with threads nobody can collapse.
  - Enforced server-side on every write path. The client hides the composer, the reply arrow and the reaction controls, but that is a courtesy — the server refuses regardless.
  - Defaults reproduce today's behaviour exactly, so every existing wave is unchanged by the migration.

- **Configurable terminology.** The Firefly vocabulary is now optional. An admin can switch the whole instance between **Firefly** (`wave` / `ping` / `crew`) and **Standard** (`message` / `comment` / `group`), or override any individual word.
  - Set under SETTINGS → ADMIN PANEL → INSTANCE DEFAULTS → TERMINOLOGY, with singular and plural per term and a live preview.
  - **Instance-wide, not per-user.** Two people in the same wave reading different nouns makes support and documentation impossible, and email has to pick one vocabulary regardless.
  - Only the singular and plural are stored; capitalised and upper-case forms are derived, so they cannot drift out of sync.
  - The resolved vocabulary ships on the public `/api/instance-config`, so the login screen and public pages use it too, and is cached in `localStorage` so the correct words paint on first load instead of flashing the default and swapping.
  - Firefly **flavour text is untouched** — taglines like "Find a crew, find a job, keep flying" are quotes, not nouns, and swapping words inside them produces nonsense. Voice and vocabulary are separate axes; only the vocabulary is configurable.

### Fixed

- **Logging in showed a blank page (introduced in v2.81.3).** The Android download handler added in v2.81.3 was wired up with `useEffect` placed *after* `AppContent`'s early returns. On the render where `user` flips from null to signed-in, the component mounted one more hook than the previous render — React error #310, which unmounts the whole tree and leaves a white screen.
  - Only the **login transition** was affected. Reloading recovered, because by then `user` was already set and the hook count was stable from the first render — which is why it went unnoticed through v2.81.3, v2.81.4 and v2.81.5.
  - Found while verifying an unrelated terminology change; confirmed pre-existing by reproducing it on a v2.81.5 build, so it is not a regression from this release.
  - The effect now runs above the early returns, where every other hook already lives.

- **[SECURITY] Emoji reactions had no authorization check at all.** `POST /api/pings/:id/react` looked a ping up by id and toggled the reaction, with no wave-access check anywhere in the path — not in the route, not in `togglePingReaction`. Any authenticated user could react to any ping in any wave, **including private waves they cannot see**, and the 200-versus-404 response confirmed whether a given ping id existed.
  - Found while adding the reactions switch, which needed the wave record the route had never loaded.
  - The route now resolves the ping's wave and checks access before touching anything. Verified: a non-participant reacting into a private wave now gets 403 where it previously succeeded.

## [2.81.5] - 2026-09-08

### Fixed

- **The ping ⋮ menu still opened underneath the wave header.** The flip-to-fit logic added in v2.62.0 measured the free space against the **viewport** (`rect.top` and `window.innerHeight`), but the menu is rendered inside the message scroller, which clips it. The wave header, the wave context bar and the compose bar all sit inside the viewport and outside that scroller, so the measurement counted space the menu could never use and chose a direction that was then cut off.
  - Measured on a 93-ping wave at a 500x717 viewport: the scroller occupied 199–524, but the old code opened the menu at **top = 66** — 133px of it hidden above the scroller, behind the header. It read 282px of room above the button when only 75px was real.
  - The v2.74.0 wave context bar made this worse by taking more height above the scroller, which is why it resurfaced after v2.62.0 appeared to fix it.
  - The menu now measures against the scrolling ancestor that actually clips it, so "space above" and "space below" mean space *inside the visible message area*.
  - It also caps its height to the room available on the chosen side and scrolls internally, so a menu that fits neither side is still fully reachable instead of disappearing behind the chrome.
  - Verified in the running client at both edges: menu 207–456 and 314–519 against a 199–524 band — fully visible in both cases, where the previous build was clipped at the top edge.

## [2.81.4] - 2026-09-08

### Fixed

- **The native apps had never had their version bumped, so a new build could not present itself as an upgrade.** Android sat at `versionCode 1` / `versionName "1.0"` and iOS at build `1` / `MARKETING_VERSION 1.0`, unchanged since the Capacitor apps were added in v2.31.0 — every release since then shipped a binary indistinguishable from the one before it.
  - This surfaced while preparing the first release to actually carry app binaries as assets. Until now every APK was built and sideloaded by hand, so the stale version was invisible.
  - Consequences it removes: Android had no upgrade semantics between builds and reported "1.0" in system settings; the Play Store and App Store Connect both **reject** an upload whose build number did not increase, which would have blocked the store submissions on the roadmap.
  - Both platforms now derive their version from the Cortex release — `versionName`/`MARKETING_VERSION` track the release string, and the build number uses `major * 10000 + minor * 100 + patch` (2.81.4 → `28104`), which is monotonic across future releases and readable at a glance.

- No server or client behaviour changes. This release exists to carry the corrected native build metadata and the first published app binaries; the fixes users will notice are those in v2.81.3, which the binaries include.

## [2.81.3] - 2026-09-08

### Fixed

- **Android users could be stranded on the loading screen, and force-closing did not help.** The start-up identity check added in v2.75.0 awaits a token refresh before rendering anything, and that request had **no timeout** — `fetch` has none by default. On a stalled connection (patchy mobile data, a captive portal) the promise never settled, so the app never left its loading state, and relaunching simply repeated it.
  - v2.81.2 is what made it visible: before it, most users had no refresh token, so start-up skipped the refresh entirely. Once far more sessions became rotating, far more clients reached the un-deadlined request.
  - The refresh now has a 12-second deadline. A timeout is treated as a network failure, **not** an ended session — the refresh token is kept and the next attempt retries, because signing someone out for being on a train would be worse than the bug.
  - A 20-second watchdog now guarantees the loading screen ends regardless. The specific cause is fixed, but the deeper fault was that one un-settled promise anywhere in start-up could withhold the whole UI; showing a cached session or the login screen always beats an endless spinner.

- **The Android app could not download attachments.** Tapping a PDF did nothing at all — no file, no error. An Android WebView ignores the HTML `download` attribute and has no download handling of its own, and Capacitor does not add any, so the tap went nowhere.
  - `MainActivity` now registers a `DownloadListener` that hands downloads to Android's `DownloadManager`, which saves to Downloads and shows the usual progress notification.
  - `DownloadManager` runs outside the app and cannot see the WebView's `Authorization` header, so an authenticated media URL would have returned 401. The media route already accepts `?token=`, and the web layer now appends the token at click time — only on the native shell, only for this instance's own media routes, and never written into stored message content.
  - **Requires a rebuilt Android app**, since the listener is native code. The web half ships with the server; the download itself only starts working once a new APK is installed.

## [2.81.2] - 2026-09-07

### Fixed

- **Most people never received the rotating session v2.75.0 introduced.** `issueAuthCredentials` — the function that grants a 90-day sliding session with a rotating refresh token — was wired into `/api/auth/login` and nowhere else. Every other path that completes an authentication kept minting a legacy long-lived JWT, and the client only announced rotation support on the plain login call.
  - Affected: **MFA verification**, registration, grace-period re-auth, and the password-based session refresh. Anyone with MFA enabled had *never once* held a rotating session.
  - The symptom reached users as an E2EE prompt. "Until my session expires" resolves the session's end from the refresh token, falling back to the JWT when there isn't one — so on a legacy session the E2EE cache expired with the 30-day token instead of following the 90-day session, and people were asked to unlock their keys again.
  - Measured before the fix: farhold had **8 live sessions and 0 rotating**; PMP had 7 and 2. Sessions created a week after v2.75.0 shipped still showed a 30-day span with no refresh token.
  - All four paths now issue the same credentials as a plain login, and the client announces support on each.
  - `/api/auth/refresh` (password-based extend) doubles as an **upgrade point**: it is where a legacy session lands as its token nears expiry, and the user has just proved their password, so it now converts them to a rotating session without a full logout.
  - Clients that do not announce support still receive the previous long-lived JWT, unchanged.
  - `/api/cross-port/session` is deliberately left alone: it mints a fixed 24-hour token for a *stub* user representing a federated identity from another node, which is not the same thing as a local login.

**Existing sessions are not converted retroactively.** They upgrade on the next sign-in, or when a session refresh prompts for a password.

## [2.81.1] - 2026-09-04

### Fixed

- **Only the first few RSS feeds appeared, however many were configured.** Three limits stacked up: at most 5 feeds were fetched, each contributed at most 5 headlines, and the combined list was then truncated to 15 — **in feed order**. So with seven feeds configured, the first three filled the cap and the remaining four contributed nothing at all. They looked broken while working perfectly. Reproduced before fixing: `1-BBC 5, 2-Slashdot 5, 3-Ars 5, 4-Playbill 0, 5-TheatreNews 0, 6-HN 0, 7-NPR 0`.
  - Headlines are now **interleaved round-robin** — one from each feed, then a second from each — so the cap trims every feed's tail evenly instead of dropping whole sources. Verified: the same seven feeds now give 5 each.
  - Feeds are fetched **concurrently** rather than one after another. The old limit of 5 was really protecting against stacked 5-second timeouts; with that gone the ceiling rises to 20, and exceeding it logs a warning instead of silently ignoring the extras.
  - The combined cap rises from 15 to 40, so more than three feeds can be shown at once. Eight distinct feeds now split it exactly evenly.
- **Changing crawl settings had no visible effect for up to three minutes.** Results are cached per section (news 3 min, weather 5 min, stocks 1 min) and saving the config did not invalidate them, so an admin would add a feed, see no change, and reasonably conclude it had not worked. Saving now clears the cached results for news, weather and stocks.

## [2.81.0] - 2026-09-04

### Added

- **TEST buttons for every API key and RSS feed**, in ADMIN → CRAWL BAR CONFIG. Moving the keys into the panel in v2.80.0 took the feedback away with them: a wrong key showed a confident `set ••••7252` while every request silently failed. Each probe hits the **same endpoint the real fetcher uses**, so a pass means the feature works rather than that some URL responded.
  - Keys report `✓ Responding normally`, or a reason worth acting on: `Key rejected (HTTP 401) — wrong key, wrong provider, or not activated yet`, `Rate limited (HTTP 429) — the key works but the quota is spent`, `Provider error (HTTP 5xx) — their side`.
  - Feeds report `✓ 5 item(s) read` along with the title the feed gives itself, or `Feed returned HTTP 404`, `Fetched, but no items could be read — is this an RSS or Atom feed?`, or a timeout.
  - Some providers answer `200` to a bad key (Finnhub returns an empty quote, MediaStack an error object), so the probe checks the body rather than trusting the status code.

### Fixed

- **RSS headlines ignored the name you gave the feed.** The source label came from the feed's own `<title>`, so Playbill's feed — which calls itself simply `News` — appeared beside `Theatre News RSS feed` and looked as though only one of two configured feeds was working. Both were. The configured name now wins, falling back to the feed's title.
- **The feed's title was matched from anywhere in the document**, so the first `<title>` found was the channel's only by luck of ordering; a feed whose first item preceded the channel title would have labelled every headline with a headline. It is now read from the text before the first item.
- The RSS parser is extracted into one function shared by the fetcher and the test button, so the two cannot drift.

## [2.80.0] - 2026-09-03

### Added

- **The crawl bar is now configured from the admin panel instead of `.env`.** RSS feeds, provider API keys, stock symbols, weather location, refresh intervals and per-section toggles all live in the database and are edited under ADMIN → CRAWL BAR CONFIG. No shell access, no restart.
  - **API keys are encrypted at rest** with AES-256-GCM, the same posture already used for emails, wave participation and push subscriptions — a database backup must not hand over billable third-party credentials. Requires `CRAWL_SECRET_KEY` (`openssl rand -hex 32`).
  - **Without that key the server refuses to store API keys at all** and keeps reading them from `.env`. Writing secrets in plaintext would silently remove the property the encryption exists to provide, so it declines instead of degrading, and says so at startup and in the panel.
  - **Keys never leave the server.** The panel receives only a masked hint (`••••95d8`), whether each key is set, and whether it comes from the database or is still being read from `.env` — the last one matters, because otherwise an admin cannot tell whether editing the field will change anything.
  - Key inputs are write-only: blank means "leave this one alone", never "clear it". Clearing is a separate explicit action. Updates are merged, so saving one key cannot wipe the others.
  - Settings resolve per request rather than at import, so an edit takes effect on the next fetch instead of the next restart.

### Fixed

- **RSS feeds configured in the admin panel did nothing.** `crawl_config.news_sources` was written by the admin API and read back by it, but `fetchNewsFromRSS()` only ever looked at the `NEWS_RSS_FEEDS` environment variable. Feeds "configured" through the API were silently ignored — a setting that existed, appeared to save, and had no effect. The fetcher now reads the stored sources, falling back to the environment variable.

### Migration

On first start after upgrading, existing `NEWS_RSS_FEEDS` and provider keys are copied into the database once and used from then on; the `.env` values become inert. Nothing goes dark on deploy. If `CRAWL_SECRET_KEY` is absent, feeds still migrate, keys are left in `.env`, and the startup log says exactly that rather than claiming a migration that did not happen.

Adds `crawl_config.provider_keys_blob` / `provider_keys_iv`.

## [2.79.0] - 2026-09-02

### Fixed

- **Event reminders fired hours early on any server whose clock is not the users' own.** Reported on the PMP node: emails saying "in 1 hour" arrived at 1pm and 2pm Eastern for evening rehearsals.
  - Events are stored as a plain date and a plain time with **no timezone** — "6:00 PM" means six in the evening where the event happens. Turning that into an actual instant requires a timezone, and `eventToMs` used `new Date('2026-09-02T18:00:00')`, which JavaScript interprets in the **server's** zone. Both production droplets run UTC, so a 6:00 PM Eastern rehearsal was read as 6:00 PM UTC — 2:00 PM Eastern — and every reminder fired exactly four hours early.
  - The two emails were not duplicates and the de-duplication was working correctly. They were two different rehearsals (6pm and 7pm), each getting its single, correct "1 hour" reminder four hours too soon. Confirmed against the sent-reminder log: `17:04Z 1hour → 18:00 event` and `18:04Z 1hour → 19:00 event`.
  - It was invisible in development because the dev box runs `America/New_York`, where server time and user time happen to agree.
- **"Today" rolled over at the wrong moment for the same reason.** `localDateString` used the server's zone, so on a UTC box the day changed at 8pm Eastern and evening events fell off the day they belonged to — affecting crawl-bar alerts and upcoming-event queries.

### Added

- **An instance timezone setting**, under INSTANCE DEFAULTS → TIMEZONE. Naive event times are interpreted in it. It accepts an IANA name, validated by asking `Intl` to use it, so an unknown zone is rejected rather than silently breaking every reminder on the instance. The panel shows the effective zone and the server's own clock alongside it, since the two differing is precisely the condition that caused this.
  - Unset, it falls back to `INSTANCE_TIMEZONE` and then the system zone — exactly the previous behaviour, so nothing changes for an instance whose server clock already matches its people.
  - Conversion is DST-aware: the zone's offset is sampled at the instant in question, with a second pass so times within an hour of a DST change resolve correctly.

### Not changed

`.ics` downloads and "Add to Google Calendar" links emit **floating** local times (`DTSTART:20260902T180000`, no `Z`), which calendar applications render in the viewer's own zone. A 6:00 PM event therefore shows as 6:00 PM. That was already right and was deliberately left alone.

## [2.78.1] - 2026-09-01

### Fixed

- **Pull-to-refresh in a wave showed its label but never actually refreshed.** Reported as cosmetic — "the functionality is there, you just don't see the words every time" — but the words were the visible half of a real failure.
  - The indicator's height was tied to `pullDistance` with `overflow: hidden`, so early in a pull the box was shorter than its own text and sliced the label in half. That was the visible symptom.
  - Underneath it, the gesture **disqualified itself the moment it rendered**. The at-edge condition was re-checked on every touch move, and showing the indicator adds its own 26px to the column — which pushes the list 26px off the bottom, so `atEdge()` went false on the very next move and the pulled distance froze about five pixels in. It never reached the 60px threshold, so the refresh never fired. Measured: `atBottom: 26`, opacity pinned at its floor, label stuck on `PULL UP TO REFRESH`.
  - The edge is now checked only when arming the gesture, never again mid-gesture; reversing the drag hands the touch back so the list scrolls normally. The indicator is a fixed height and fades in rather than growing, so it cannot clip its own text.
  - The wave list's pull-down had the same clipping bug and the same fix.

## [2.78.0] - 2026-09-01

### Fixed

- **The left-edge back-swipe quit the app on Android.** That strip is not ours to reserve — **Android's system back gesture owns both screen edges**. In the installed PWA the system took the gesture and navigated back out of Cortex entirely; in the Capacitor build it was swallowed too, with the back gesture's haptic tick as the only sign anything had happened. It was an iOS idiom applied to the wrong platform.
  - The edge swipe is **removed**. Android already has a back gesture and a back button that people know, so the fix is to make those mean "close this wave" rather than "quit". `useSystemBack` pushes one history entry when a wave opens and closes the wave when it is popped. iOS Safari's own edge swipe drives history too, so both platforms are served by one mechanism and no screen edge has to be reserved.

- **Scrolling the emoji reaction picker triggered a swipe on the ping underneath.** v2.77.0 claimed horizontal movement with `touch-action: pan-y` on the message row, and `touch-action` **intersects down the ancestor chain** — so it disabled horizontal panning for everything inside the row, the picker (`overflow-x: auto`) included, and then the swipe handler captured the movement the browser had just been forbidden from using. Code blocks and tables inside messages were affected the same way, unreported.
  - `useSwipeActions` no longer uses `touch-action` at all. A declarative property cannot express "claim horizontal movement, except where it starts somewhere that scrolls horizontally" — that is a per-gesture decision. Listeners are now attached natively with `{ passive: false }` and the gesture is **declined at touchstart** when it begins inside a horizontal scroller, a text field, or anything marked `data-no-swipe`.

### Changed

- **A wave now refreshes by pulling UP from the bottom**, not down from the top. A wave is newest-last and you are already sitting at its bottom, so the pull-down gesture required scrolling back through the entire history to reach it — unusable in a wave with thousands of messages. The wave list, which is top-anchored, keeps pull-down. `usePullToRefresh` takes an `edge: 'top' | 'bottom'` option and the indicator renders at the end the gesture belongs to.

## [2.77.0] - 2026-08-31

### Added

- **Touch gestures across the app.** Until now gestures existed only in the video feed, plus one back-swipe in the focus view — the surfaces people actually live in had none, so every action on a ping meant hitting the small ⋮ target.
  - **Swipe a ping right to reply, left to pin/unpin.** The row follows your finger, names the action as it goes, and says `RELEASE TO …` once you're past the trigger point.
  - **Long-press a ping** to open its action menu.
  - **Swipe in from the left edge** of a wave to return to the wave list.
  - **Pull down to refresh** the wave list or an open wave.
  - **Every gesture mirrors a control that already exists** — the ⋮ menu, the ← button, and automatic refresh all still work exactly as before. Nothing is gesture-only, nothing was removed, and none of it is reachable only by swiping. Motion is dropped under `prefers-reduced-motion`, and the swipe hint is `aria-hidden` because the actions behind it are already in the menu for keyboard and screen-reader users.

### Fixed

- **`usePullToRefresh` re-bound its touch listeners on every frame of a pull.** `pulling`, `pullDistance` and `refreshing` were all in the effect's dependency array, so the non-passive `touchmove` listener the gesture depends on was torn down and re-attached continuously. It happened to work in the video feed; it is not something to extend to two more surfaces. State the handlers need now lives in refs and the listeners bind once. The public API is unchanged.
- **Hooks keyed on `[ref]` bound to nothing and never retried.** A ref object's identity never changes, so such an effect runs exactly once — and `WaveView` renders a loading spinner first, so `ref.current` was still `null` at that moment. Both wave gestures failed silently because of it. The hooks now promote `ref.current` into state so the binding effect re-runs when the element actually mounts.

### Technical note

Nothing here calls `preventDefault` on `touchmove`. React 18 attaches that listener as **passive** at the root, so `preventDefault` inside a synthetic handler is a silent no-op — code relying on it would review as correct and fight the scroller on a real device. Horizontal gestures are claimed with `touch-action: pan-y` instead, plus an axis lock that commits a gesture to one direction for its whole life. Verified with real touch input: a straight vertical swipe scrolls, and so does one with 40px of horizontal drift.

## [2.76.1] - 2026-08-31

### Fixed

- **A correctly configured Resend install reported `EMAIL WILL NOT SEND`.** The startup probe reads `GET /domains`, which a **send-only** API key — the kind Resend recommends and the kind you should deploy — is not permitted to call. Resend reports that as **`401` with `name: 'restricted_api_key'`**, not the `403` the code anticipated, so it was indistinguishable from a rejected key. Both production nodes showed a loud false alarm while being perfectly set up. The probe now recognises a restricted key as authenticated and says plainly that domain verification cannot be checked with it.
- The success line claimed `SMTP connection verified` even when the provider was Resend, which talks HTTPS and no SMTP at all.

## [2.76.0] - 2026-08-31

### Added

- **Resend as an email provider, over HTTPS instead of SMTP.** `EMAIL_PROVIDER=resend` + `RESEND_API_KEY`. Every provider Cortex had — `smtp`, `sendgrid`, `mailgun` — relays over SMTP port 587, which cloud hosts block by default to limit spam; DigitalOcean blackholes it on the PMP droplet, so *all* mail from that node had been failing silently. Port 443 is never blocked, so this path works on any host with no support ticket and no migration.
  - Implemented as a transport duck-typed to the nodemailer surface `sendEmail()` already uses (`sendMail`, `verify`), so no call site changed and the send-timeout and startup-probe machinery applies to it unchanged.
  - Errors surface Resend's own wording — "API key is invalid", "domain is not verified" — rather than a flattened generic failure. Those two are the failures that actually happen, and both are unactionable without the text.
  - `EMAIL_FROM` must use a domain verified in Resend.

### Fixed

- **The startup warning no longer blames a firewall when the provider does not use one.** Suggesting a blocked SMTP port while running an HTTPS provider would send the next person chasing the wrong thing — which is how the PMP outage lasted as long as it did. The port-587 hint now appears only for SMTP-based providers.

## [2.75.1] - 2026-08-31

### Fixed

- **"Create invite" hung forever when outbound SMTP was blocked.** Reported on the PMP node. The invite route `await`s the email send, and no timeout was configured on any nodemailer transport — so against a *blackholed* port (a firewall DROP rather than a refusal, which is how DigitalOcean blocks outbound SMTP by default) the connect sat for minutes and the HTTP response never came. The invite row is written before the email is attempted, so retries silently piled up usable-looking invitations while the button spun.
  - All three transports (SMTP, SendGrid, Mailgun — all of which relay over port 587) now set `connectionTimeout` / `greetingTimeout` / `socketTimeout`.
  - `sendEmail()` additionally caps the whole send, because some stalls slip past nodemailer's own limits and this is awaited inside request handlers. It never throws and never blocks for long; callers branch on `success`. Verified against a blackholed host: returns in **10s** with `Connection timeout` instead of hanging.
  - The invite UI already surfaced both the link and the email error — it simply never received a response.

- **Email failures were completely silent until someone noticed a symptom.** `Email service enabled (SMTP: host:port)` only ever meant the configuration parsed, not that anything could be delivered, and the service is constructed lazily. PMP ran for weeks with *all* email quietly failing — notifications, calendar reminders, invitations — and nothing in the log said so. The server now probes the mail server once at startup, in the background, and logs either `✅ Email service reachable` or a loud `⚠️ EMAIL WILL NOT SEND` with the reason. Never awaited: boot does not depend on a third party being reachable.

## [2.75.0] - 2026-08-31

### Added

- **Sessions now last months instead of days, without weakening security.** Previously the JWT *was* the session: its lifetime had to trade off directly against how often people were forced to sign in, so a 30-day session meant 30 days of exposure if a token was stolen, and anyone who did not open the app inside the renewal window was logged out anyway. Access tokens and sessions are now separate things.
  - **Access tokens are short-lived (1 hour by default) and rotate automatically.** That hour — not a month — is now the window a stolen access token buys an attacker. Renewal is invisible; nobody is asked for anything.
  - **A rotating refresh token carries the session**, sliding forward every time it is used. Open Cortex at least once inside the idle window (90 days by default) and you are never asked to sign in again.
  - **Reuse detection is what makes that safe.** Each refresh token may be redeemed exactly once. Presenting one that has already been redeemed means two parties hold it — the real client and a thief — so the entire token family is revoked and both must sign in again. A stolen session cannot be used quietly; using it is what exposes it.
  - Other devices are not collateral damage: their access tokens are revoked too, but each recovers transparently through its own refresh token on the next request. Only the compromised device is signed out.
  - **"This session only" logins get no refresh token at all** — that credential is supposed to die with the browser, which is exactly what a months-long token must not do.

- **Step-up re-authentication for sensitive actions.** A months-long session is one an attacker can inherit from an unlocked laptop, so holding a session is now weaker evidence of being the account owner. Revoking sessions, assigning roles, and changing instance configuration require the password again, in the moment, and prove it with a short-lived token rather than session state (which would be lost on every rotation). Changing a password and deleting an account already required it.

- **New-device sign-in alerts.** When a session begins on a device the account has not been seen on before, the owner gets an email with the device, approximate location, and a link to review their sessions. Honest about its limits: the signal is the coarse user-agent, not a fingerprint, so it reliably catches a different browser or platform but will not flag an attacker using the same browser/OS combination. It is a tripwire, not a control — the controls are rotation, reuse detection, and step-up.

- **Changing your password now ends every other session immediately**, refresh tokens included, while keeping you signed in where you made the change. With sessions lasting months this is the one lever a user has to evict someone who already got in, so it has to actually evict them.

- **Operator-tunable session policy** under INSTANCE DEFAULTS → SESSIONS & SECURITY: idle window, optional absolute cap (unset by default), access-token lifetime, step-up duration, and whether new-device alerts are sent. Values are clamped to sane bounds rather than rejected, so a typo cannot lock an instance out, and the response reports what was stored rather than what was asked for. Editing it requires step-up — otherwise a stolen admin session could quietly extend its own lifetime.

### Fixed

- **Two places treated the access token's expiry as the session's end**, which would have re-locked things hourly once tokens started rotating — turning a feature meant to remove interruptions into a much worse one:
  - `storage.isSessionExpired()` read the JWT `exp` as "source of truth". It ran *before* the start-up refresh and destroyed the refresh token that would have recovered the session, so returning to the app after an hour dropped you at the login screen.
  - E2EE's "until my session expires" unlock read the same claim, and would have demanded the passphrase again every hour. Both now follow the session's real end.
- **The start-up identity check bypassed refresh entirely.** It used a raw `fetch` and treated any 401 as the end of the session — the single path that decides whether someone returning after a long gap sees their waves or a login form. It now rotates before giving up, with a timeout budget sized for the extra round-trips.
- **A 401 that meant "confirm your password" triggered a pointless token rotation**, churning auth state enough to knock E2EE back to locked and unmount the step-up prompt mid-flow. The client now reads the error code before deciding whether rotating could possibly help.

### Compatibility

Clients running an older bundle keep receiving the previous long-lived JWT — the server only issues short access tokens to clients that announce they can rotate. Existing sessions continue working until they expire on their own.

### Migration

Adds `refresh_tokens` and `known_devices` tables and an `instance_config.security` namespace. Applies automatically on server start. **Back up your database first.**

## [2.74.0] - 2026-08-30

### Added

- **Pinned pings.** Any participant can pin a ping in a wave, and every participant sees it — a shared shelf for the things a wave keeps coming back to, not a private bookmark. Pin and unpin live in a ping's ⋮ menu; pinned pings carry a `📌 PINNED` marker in the timeline and are listed in the wave's context bar.
- **Pinned pings and upcoming events moved out of the message scroller, into a always-visible bar under the wave header.** Both used to be strips rendered inside the scrolling message list, which put them above the *oldest loaded* ping — in a wave with thousands of messages you could never scroll far enough to see either one. Pins are for things you want to come back to, so being reachable only by scrolling to the very top defeated the point.
  - The bar is one compact line: a `📌 N pinned` chip, a `📅 N upcoming` chip, the next event inline (so the common case needs no click at all), and `+ event`. Clicking a chip opens that list; only one opens at a time, capped at ~38vh with its own scroll, so fifty pins cannot push the conversation off screen.
  - `WaveEventsBanner` and `WavePinsBanner` are replaced by a single `WaveContextBar`.

  - Clicking a pin jumps to the ping. Pins outlive the loaded message window, so if the target is not loaded, the wave reloads centred on it first rather than failing silently.
  - Anyone in the wave can unpin, including pins they did not create. That is the same symmetry the feature asks for; a 50-pin ceiling per wave keeps one participant from burying the banner.
  - End-to-end encrypted waves work: the banner decrypts previews client-side with the wave key. A locked wave shows `🔒 Encrypted ping` rather than ciphertext — the server never sees plaintext and never tries to.
  - Access is enforced server-side on all three endpoints (`POST`/`DELETE /api/pings/:id/pin`, `GET /api/waves/:id/pins`) with `canAccessWaveFromCache` — the same rule that governs posting a ping. Public waves are open to anyone signed in, crew waves go by crew membership, private waves by participation; anyone else gets 403, admins included. Changes broadcast over WebSocket as `ping_pinned`, so a pin lands for everyone in the wave without a refresh.
  - `wave_participants.pinned` — pinning a whole *wave* in the list — is a separate, per-user feature and is unaffected.

### Removed

- **Wave playback ("Playback" in the wave menu) is gone.** It never worked, in any version: `Message` gated visibility on `message._index <= playbackIndex`, but `_index` was only ever assigned to the message *tree* (`data.messages`), while what actually renders is the flat `all_messages` list. Every rendered ping therefore had `_index === undefined`, `undefined <= 0` is `false`, and pressing play blanked the entire wave permanently — reproduced on dev: 49 pings before play, 0 during, 0 after. Broken since rendering moved to the flat list in v1.11.0.
  - Removed `PlaybackControls.jsx`, the menu item, the playback state/timer/scroll effects, `handlePlaybackToggle` (which also loaded every ping in the wave into memory 100 at a time before starting), and the `_index` bookkeeping in three places — the last of which ran on every wave load purely to feed a feature that never functioned.
  - `GET /api/waves/:id/messages` stays: "Load older pings" still uses it.

### Changed

- **Collapse/Expand All Messages is one menu item instead of two.** It now reads `Collapse All Messages` when the wave's long pings are expanded and `Expand All Messages` when they are collapsed, so the label says what the click will do. The state is derived from the pings actually loaded rather than from the stored collapse map, which keeps entries for pings scrolled out of the window and would have labelled the button wrong. The item is hidden entirely in a wave with nothing long enough to collapse, rather than offering a no-op.

### Fixed

- **Composer controls did not line up.** The attach (⋮), format (Aa), pop-out (⛶) and SEND controls each sized themselves from their own glyph, so the row was five boxes of five different heights — 28 / 29 / 37 / 31px around a 36px textarea — bottom-aligned on a shelf with ragged tops. Every control now shares one height that also scales with the FONT SIZE preference.
  - The textarea sat 5px above the buttons even once the heights matched: a `textarea` is `inline-block` by default, so it rests on a text baseline and leaves descender space inside its wrapper. `display: block` removes it. All five controls now measure 36px with zero top spread.
- **Low-bandwidth mode never sent `event_id`.** The minimal ping query selected explicit columns and `event_id` was not among them, though the mapper read it — so event cards could not render for anyone on low-bandwidth mode since v2.72.0.

### Known issue (pre-existing, not introduced here)

- Pings orphaned to `system-deleted-user` when their author deletes their account are invisible in the wave timeline: `getPingsForWave` inner-joins `users`, so they are dropped despite the deletion flow deliberately keeping their content. Pinning follows the same rule for consistency (such a ping cannot be pinned), rather than offering a banner entry that jumps nowhere.

## [2.73.0] - 2026-08-24

### Added

- **The public portal and event pages have their own theme, chosen by the operator.** A new `PUBLIC PAGE THEME` setting under INSTANCE DEFAULTS → BRANDING picks from the sixteen shipped themes, and applies to every visitor of `/portal` and `/events*`. Members' own theme choices are untouched. Left unset, the pages use the default.
  - `publicTheme` is validated against the known theme ids rather than sanitised as free text, because it is written straight into a `data-theme` attribute — an injection attempt is rejected with the list of valid values.
  - The value is served by the already-public `/api/instance-config` and cached in `localStorage` under its own key, so only a visitor's very first view can show the default before the operator's theme lands.

### Fixed

- **Public pages leaked the visitor's private theme.** The boot script in `index.html` applies a stored theme before React loads, and it ran on *every* route — so anyone who had ever signed in on that browser saw the portal and event pages painted in their own preference, while a stranger saw the default. Two people opening the same shared event link got different colours, and neither the operator nor the visitor had asked for that. Public routes now read only the instance's own cached theme.

## [2.72.3] - 2026-08-24

### Documentation

- Version claims brought to v2.72.2 across README and `OUTSTANDING-FEATURES.md`, and `docs/API.md` now documents the `googleCalendarUrl` field added in v2.72.2, including that it is built from the occurrence in hand.
- Validated rather than assumed: every one of the **38 API paths the README claims** and the **36 endpoints `docs/API.md` documents under a heading** was checked to exist in `server/server.js`. All of them do — no phantom endpoints remain after the v2.72.1 audit, which had found two.
- `docs/PRIVACY.md` still reads "applies to Cortex v2.72.0+", which stays true for later versions; nothing privacy-relevant changed in v2.72.1 or v2.72.2.

**Known coverage gap:** the server exposes **319** `/api` routes and roughly **145** are not individually documented — overwhelmingly `/api/admin` (40), `/api/auth` variants (17), Jellyfin (13) and Plex (12) integrations, and E2EE internals (11). `docs/API.md` covers the core surface accurately; it does not claim to be exhaustive.

## [2.72.2] - 2026-08-24

### Added

- **"Add to Google Calendar" on the public event pages.** They offered an `.ics` download only, while the in-app event view has had a Google link for some time. The URL is built from the **occurrence being viewed**, so adding one week of a repeating event adds that week rather than the date the series is anchored on. The `.ics` button is now labelled "↓ .ics (Apple / Outlook)" to say what it is, matching the in-app wording.

### Fixed

- **Google Calendar links produced zero-length events in two common cases**, in-app as well as on the new public pages:
  - An **all-day** event sent `dates=20260825/20260825`. Google treats the end date as exclusive, so a single-day event needs the *next* day — it now sends `20260825/20260826`.
  - A **timed event with no end time** sent the same value for start and end, landing in the calendar as a point in time rather than an appointment. It now defaults to one hour.
- **An event running past midnight ended before it started.** Adding an hour to a 23:30 start produced `20260825T233000/20260825T003000`, and an event explicitly scheduled 23:00–01:00 had the same problem. The end date now rolls to the next day whenever the end time is at or before the start, across month and year boundaries.

## [2.72.1] - 2026-08-24

### Documentation

Full audit against the code. Three of the findings were factual errors rather than staleness:

- **README claimed daily recurrence, which does not exist.** The server accepts `weekly`, `biweekly`, `monthly`, `yearly` — so a reader following the README would have tried a daily event and received a 400. Bi-weekly was also missing from the list. Corrected.
- **README documented `GET`/`POST /api/waves/:id/events`. Neither route exists.** The real endpoints are `GET /api/events/wave/:waveId` and `POST /api/events`. Corrected, and the calendar section rewritten to match what the API actually exposes.
- **`landing/nginx.conf` pointed its `root` at a developer path** (`/home/jempson/development/cortex/landing`) that serves nothing in production. The real docroot is **`/var/www/farhold-landing/`**, owned by root — *not* the repo's `landing/` directory. Deploying Cortex updates `~/cortex/landing/` and leaves the live page untouched, so publishing the landing page is a deliberate copy step. The config now records both the real path and the command.

Beyond the errors:

- **`docs/PRIVACY.md` did not mention guest RSVP at all** — the only route by which Cortex stores data about someone who has no account. It now documents exactly what is kept when a member of the public RSVPs (name in plaintext, email encrypted with a hash for lookup, party size, hashed cancellation token), who can see it (names to wave members and moderators, addresses to moderators only, never on the public page), and how to remove it. It also now states plainly that **calendar events are stored in plaintext even in an end-to-end encrypted wave** — E2EE covers message content and never covered calendar entries.
- **`docs/API.md`** gained the endpoints added since v2.60.0: public event pages, calendar and events, instance configuration, and invitations, including the rate-limiting and 404-uniformity behaviour that makes them safe to expose.
- **README** brought from v2.57.2 to v2.72.0.
- **`OUTSTANDING-FEATURES.md`** and **`docs/BACKLOG.md`** completed tables extended from v2.47.2 / v2.28.1 to v2.72.0.
- The old "droplet"/"burst"/"group" references in `docs/API.md` were checked and **deliberately left**: they document backward-compatible aliases that still exist, with 20 live `/api/groups` routes.

### Changed

- **Landing page** gained an *Events & Calendar* card. The last eight releases were about events and the page did not mention them at all. This does **not** go live with the deploy — see the docroot note above; it needs `sudo cp ~/cortex/landing/index.html /var/www/farhold-landing/index.html` on the production VPS.

## [2.72.0] - 2026-08-24

### Added

- **Events now appear inside the wave they belong to.** Opening a wave from a reminder or a calendar entry used to show nothing about the event, so unless the title happened to explain itself you arrived with no idea what it was about. Three surfaces now cover it:
  - **An event card in the timeline.** Creating a wave event posts a card into the wave, so it is discussable in context, raises unread counts, reaches notifications, and stays in history and search. The card carries the date, time, location, a description excerpt, the attendee tally and **Going / Maybe / Can't inline** — one tap where it previously took four.
  - **An upcoming-events banner** at the top of the wave, listing the next few with `Today` / `Tomorrow` / weekday labels. Answers "what's coming?" without scrolling history.
  - **Create an event without leaving the wave** — `+ event` on the banner opens the form with the scope and wave already filled in, where the calendar makes you choose both from a list.
- The card **stores only the event id and renders live**, so editing or cancelling an event updates every card rather than leaving a message in the history that lies about it. A deleted event degrades the card to "This event has been cancelled or removed" — the ping's `event_id` is `ON DELETE SET NULL`, so the conversation underneath a cancelled event survives it.
- In an **end-to-end encrypted wave the card says so**: the server creates it and holds no wave key, so the card is plaintext. Event records were always stored in plaintext, so this exposes nothing new — but an encrypted wave should not imply otherwise, so the card carries "🔓 Event details are not end-to-end encrypted".

### Fixed

- `/api/events/wave/:waveId` returned every event ever attached to a wave, including past ones and unexpanded recurring series. It now takes `?upcoming=1`, which expands recurrences and returns only what is still to come — what a banner inside a wave actually wants.

## [2.71.0] - 2026-08-23

### Changed

- **In-app event reminders now escalate as the event approaches.** Every reminder used to arrive as the same small card in the top-right corner, which is easy to miss entirely when the event is fifteen minutes away.
  - A day or an hour out: the corner card, as before, now with a live countdown and actions.
  - Thirty or fifteen minutes out, or starting: a **centre-stage banner** — wider, orange, a pulsing glow, a CRT sweep line, the title at 1.25rem and a countdown ticking **every second** (`14m 03s`). Seconds only appear under ten minutes, where they mean something.
  - Both gained **Open wave** and **Dismiss**. The timer runs once per second only while something urgent is on screen, and every animation is dropped under `prefers-reduced-motion` in favour of a static shadow.

### Fixed

- **Crawl-bar alerts never appeared for events created later the same day.** `generateDailyAlerts()` only creates alerts for *today's* events but ran **once every 24 hours** — so anything added after that day's sweep had already missed its only chance, and never reached the ticker at all. It now sweeps every 15 minutes; every branch already checked for an existing alert first, so re-running costs nothing.
- **The alert sweep used the UTC date while building its alert window from the local one**, so the two disagreed every evening west of Greenwich — it would look for tomorrow's events while stamping the alert with today's window. Same bug class as the public event queries fixed in v2.68.0.
- **The reminder payload carried no `waveId`**, so a reminder had no way to offer a jump to its event. Fixed in the reminder job *and* in the separate on-login catch-up path, which builds its own payload and had the same omission.

## [2.70.0] - 2026-08-23

### Added

- **Guests who RSVP from a public event page now get reminder emails.** They had been getting nothing: the reminder job builds its recipient list from `getEventParticipants()`, which reads only the `users` table, so somebody who RSVP'd publicly — and handed over an address precisely so they could be told about the event — was never reminded. Guests now receive the 1-day and 1-hour reminders (the 30- and 15-minute ones would be inbox noise), each carrying a fresh cancellation link.
  - Tracked in a new `event_reminder_sent_guest` table. `event_reminder_sent` could not be reused: its `user_id` is a `NOT NULL` reference to `users`.
  - A failed send is left unmarked so the next pass retries, and if SMTP is not configured nothing is marked at all.
  - Cancellation tokens are rotated with each reminder, so the newest email always carries a working link. The alternative would be storing a token the server could replay itself.

### Fixed

- **An event created shortly before it started sent two reminders at once, one of them wrong.** Every reminder window whose threshold the event fell inside fired, so an event 50 minutes away matched both `1day` and `1hour` — and the 1-day message said the event was **"tomorrow"**. Only the tightest applicable window now fires; as time passes the tightest moves inward, so the 1h / 30m / 15m reminders each still arrive at their own moment. This affected member reminders too, and had done since v2.47.0 — it stayed hidden because member emails are additionally filtered by the offline gate.

### Changed

- **New events default to a sensible time.** The time fields started empty, which makes the browser's picker open at the current moment — and nobody schedules an event for right now, so the time always had to be changed by hand. A new event now starts at the **next half hour** with the end an hour later. Rounding *up* rather than to the literal nearest, since the nearest is often a few minutes in the past; crossing midnight moves the default date with it. Editing an existing event is untouched, so an all-day event does not silently acquire a start time.

## [2.69.2] - 2026-08-23

### Added

- **Every public event page links up to the whole-server index.** A wave's event list and each individual event now carry "See all events on this server →". Someone arriving on a shared link to one event previously had no way to discover that anything else was published.

### Fixed

- **Moving an event between scopes silently did nothing.** Editing a personal event to belong to a wave (or the reverse) reported "Event updated" and left it exactly where it was. The update route has an allow-list of editable fields, and `scope` / `waveId` were not on it — the client sent them, the server dropped them, everything else saved, and the 200 response made it look like it had worked.
  - Moving is permission-sensitive, so rather than adding the two fields to that list it now carries the same checks the create route applies: moderator or admin to move an event server-wide, participation in the target wave to move it into one, and a `waveId` is required when the scope is `wave`.
  - Leaving wave scope now **clears** `wave_id`, instead of leaving the event pointing at a wave it no longer belongs to.
  - Both waves are notified over the socket when an event moves between them — the one it left needs to drop it, the one it joined needs to show it. Previously only the original wave was told.

- **A server-wide event's back button led to a dead page.** It pointed at `/events/server`, which is not a page — `server` is a reserved slug, so the router looked for a wave with that slug and rendered "No event page found at this address." It now goes to the index. The button on a wave event also now names where it goes ("← Public Test events") rather than saying "All events", which is what the index link says.

### Security

- The public wave event query matched on `wave_id` alone, without checking scope. An event moved out of a wave while keeping a stale `wave_id` would have continued to appear on that wave's public page. It now requires `scope = 'wave'` as well.

## [2.69.1] - 2026-08-22

### Added

- **The event modal now says whether a wave's calendar is public.** A wave event opened in the calendar shows either its public address, or "This wave's events are not public" with the three steps to publish it (admins only — everyone else is told an admin can do it). Publishing needs a wave added to the portal, given a slug, and switched on, all inside a panel named for the *message* portal, with nothing in the calendar mentioning that publishing exists. Two events were created and their public pages came back empty for exactly this reason; the answer now appears where the question gets asked.

### Fixed

- **Guest RSVPs were rejected on wave events.** A regression in v2.69.0: normalising `getPublicEvent()` to camelCase left the public RSVP route still checking `event.rsvp_enabled`, which no longer exists — so it read `undefined` and answered **403 "RSVP is not open for this event"** for every wave event. Server-wide events were unaffected, which is why it survived the release checks. Anyone whose public page carried an RSVP form could not use it.
- **The in-app event modal showed member RSVPs only.** Guest RSVPs from the public page were invisible there, even though the counts beside them had included both since v2.69.0 — so the modal could say "1 going" while the public page said 2. It now lists both: members as `@handle`, guests by name with a `+n` for their party, and the summary line uses the combined counts.
  - Guest **names** are shown to anyone who can already see the attendee list (i.e. members of the wave); their **email addresses** remain visible only in the moderator-only attendee view.

## [2.69.0] - 2026-08-22

### Added

- **Recurring events are expanded on public pages.** A weekly event now appears on every date it actually falls, not just its anchor. Each occurrence links to its own dated page (`?date=YYYY-MM-DD`) so a specific week can be shared. The recurrence rules were **extracted from the in-app calendar and shared**, rather than reimplemented — the two cannot drift apart. A date that the rule does not generate returns 404, so a fabricated URL cannot mint a page for an occurrence that never existed.
- **Calendar downloads.** Every public event page has *Add to calendar* (`.ics`), which respects the occurrence date, and each wave's page has *Subscribe to this calendar* for the whole published series. Reuses the existing `buildICS()`.
- **Signed-in visitors RSVP as themselves.** A visitor who already has a session on the server sees "Signed in as …" with Going / Maybe / Can't instead of a name-and-email form, writing to the existing member RSVP table. Tapping the current choice withdraws it, and "RSVP as someone else instead" falls back to the guest form.
- **One attendee list covering members and guests.** Until now the two halves lived in different places — member RSVPs behind the event in the in-app calendar, guest RSVPs in the PUBLIC PORTAL admin panel — so nobody could see the whole list, and once the counts were combined the count could say 3 while neither list showed 3. The moderator attendee view (and its CSV) now returns both, tagged `member` or `guest`, deduplicated the same way the counts are. Members are identified by handle; their email address is not exposed there.
- **Member and guest RSVPs are counted together, without double-counting.** A person who RSVP'd as a guest and later signed in and RSVP'd as themselves is matched on their account email and counted once.

### Security

- **`GET /api/events/:id/rsvp` returned the full attendee list of *any* event to *any* authenticated user.** No scope or membership check — unlike `/api/events/:id` and `/api/events/:id/ics` immediately beside it, which both check. Any member could read who was attending a private wave's event, or someone's personal event, knowing only its id. Attendee lists now require wave participation (or ownership, for personal events).
- `POST /api/events/:id/rsvp` gained a matching check. It is deliberately *more* permissive than the read: a published public event accepts an RSVP from any signed-in user, which is the point of publishing it — but publishing exposes counts, never names.

## [2.68.0] - 2026-08-21

### Added

- **Public event pages.** A wave's calendar events can now be published at a public URL — `/events/<slug>` lists the upcoming events, `/events/<slug>/<eventId>` is a shareable page for one of them, and where an event has RSVP switched on, a member of the public can RSVP without a Cortex account. Modelled on wulfpak.events.
  - **Slugs.** Portal waves get an optional URL slug, set from the PUBLIC PORTAL admin panel. Slugs are normalised (`"News Updates!"` → `news-updates`), 2–48 characters, and checked against a reserved list so one can never shadow an app route (`about`, `portal`, `share`, `api`, `assets`, `reset-password`, …). A duplicate returns a clear 409 rather than a constraint error.
  - **Publishing is opt-in twice over**: the wave must be in the public portal *and* have `PUBLISH EVENTS` switched on. Both are admin-only. An unknown slug, a wave not in the portal, and a wave with events switched off all return the same 404, so the endpoint cannot be used to probe for waves.
  - **Guest RSVP** — name, email and party size, no account. Stored in a new `event_rsvp_guest` table, since `event_rsvp.user_id` is a `NOT NULL` reference to `users`. One RSVP per email per event: a repeat submission updates rather than duplicating, matched case-insensitively.
  - **Attendee list and CSV export** for moderators, in the PUBLIC PORTAL panel — the only place guest emails are ever returned.

- **`/events` — one page listing everything published across the instance**, grouped by day, each entry linking to its own page. Covers every portal wave that has publishing switched on, plus server-wide events when the operator opts in. This is also the answer to "I made an event and the page was empty": you can see what is actually published without knowing any slug.
  - **Server-wide events** get their own public pages at `/events/server/<eventId>`, with the same guest RSVP. `server` is a reserved slug so a wave can never claim that path.
  - Publishing them is behind a new **`PUBLIC SERVER EVENTS`** instance switch that **defaults off** — the first Cortex feature flag to do so. Every existing flag answers "on unless switched off", which is right for things members can already see; putting server-wide events on the open internet is a disclosure and must be a deliberate act, never something that appears on upgrade. `isFeatureEnabled` also fails *closed* for opt-in flags, so a config read error cannot publish them.

### Security

- Guest emails are **encrypted at rest** (AES-256-GCM, `EMAIL_ENCRYPTION_KEY`) with a SHA-256 hash stored alongside for lookup — the same shape the users table uses. The public endpoints return **counts only** and never a name or address.
- The RSVP endpoint is the only unauthenticated write besides registration, so it carries **two independent limits**: per IP (10 / 15 min) and per email hash (5 / hour). Neither alone is sufficient — one caps an attacker rotating emails, the other caps one rotating IPs.
- **Cancellation tokens are stored hashed**, never raw. The raw token goes out once in the confirmation email; a leaked database yields no working cancel links. A spent token and a forged one get the same response.
- Confirmation email is best-effort — an SMTP outage cannot fail an RSVP.
- Cancelling has its own, more generous limiter, so a spent RSVP budget can't lock a household behind one IP out of cancelling.

### Changed

- **`npm run build` is now atomic.** `vite build` empties its output directory before writing the new one, and the dev box serves `client/dist` straight out of the working copy — so for the ~14 seconds of a build the live site returned **404** for every route, and the service worker then fell back to a cached shell that could be several versions old. The build now stages into `dist.staging`, patches the service worker there, and swaps it into place with two renames. A failed build leaves the previous `dist` untouched instead of deleted. Verified by polling the live site throughout a build: 90/90 requests returned 200. (`build:inplace` is kept as an escape hatch.)

### Fixed

- **Events dated today stopped appearing partway through the evening.** The "upcoming" filter compared against the **UTC** date, while `event_date` is a plain `YYYY-MM-DD` in the organiser's own day. West of Greenwich, UTC rolls over during the evening — so an event at 8:55pm vanished from the public page at 8pm, exactly when someone would be looking for what is on tonight. It now compares against the server's local date.
- Legacy events stored with a bare `MM-DD` (annual events from before the `recurrence` field) are **excluded from public pages**. The calendar's own expander already skips them because the date will not parse; a public page has nowhere sensible to put one either.
- `getPortalWaves()` did not select the new `slug` / `events_enabled` columns, so the admin panel reported every wave as unpublished even when it was live. Found by reading the database directly after the UI disagreed with it.

## [2.67.6] - 2026-08-21

### Fixed

- **The unread count on the desktop WAVES button was sliced off at the top.** A regression from the v2.67.2/v2.67.3 header work: making the nav scroll horizontally so it could never push the notification bell off the edge meant setting `overflow-x: auto`, and an axis set to `visible` computes to `auto` when the other axis is not — so the row clipped vertically too, cutting through the badge sitting at `top: -6px`. The nav is now padded far enough to contain the badge and its glow, with the padding pulled back off the layout by a matching negative margin. Measured: 0px clipped.

- **On mobile, WAVES in the bottom bar did not return you to the wave list.** Leaving a view cleared open tabs, but tapping a wave sets `previewWaveId` and opens no tab — preview is the default navigation mode — so the wave survived the navigation and WAVES appeared to do nothing. The same held for PEOPLE and back: you landed on the wave you had been reading rather than the list. Mobile navigation now drops the previewed wave and any open thread panel as well as tabs.
  - Desktop is deliberately unchanged: it keeps tabs and the previewed wave across view switches, so PEOPLE then WAVES still returns you to what you were reading.

## [2.67.5] - 2026-08-20

### Changed

- **Every `AuthProvider` handler is now referentially stable, and the auth context value is memoised.** `login`, `completeMfaLogin`, `register`, `updateUser`, `getPendingPassword` and `clearPendingPassword` were plain functions rebuilt on every render, and the context value was an inline object literal — so every consumer of `useAuth()` re-rendered whenever `AuthProvider` did, and anything landing in an effect dependency array re-fired that effect. `logout` was fixed in v2.67.4 for exactly this reason; this finishes the job.
  - Five of the six needed only wrapping: they touch refs, setters and module-level helpers, nothing reactive.
  - `updateUser` merged against the `user` closure, which would have forced `user` into its dependency array and given it a new identity on every profile change. It now merges against the previous state in the updater instead. The `localStorage` write rides along inside the updater and is idempotent.
  - `refreshSession`, `reauth` and `autoRenewSession` keep `[token]` — they genuinely use it, and `token` is part of the context value anyway, so stabilising them would not change how often the value changes.

  Verified against the running app rather than by inspection: log in through the form, E2EE auto-unlock, change FONT SIZE to X-Large in SETTINGS and see it reach React state, `localStorage` and the applied root font size, restore it, then log out and confirm the token and user are cleared and the login form returns.

## [2.67.4] - 2026-08-20

### Fixed

- **A crawl bar that is switched off instance-wide no longer keeps asking for data.** On a node with the `crawlBar` feature disabled, `GET /api/crawl/all` answers 403 "This feature is disabled on this server" — and the client treated that permanent answer as a transient failure, logging an error and polling again. On the PMP node this filled the console with hundreds of identical 403s.
  - `CrawlBar` now latches on a feature-disabled 403: it stops polling for the rest of the session and renders nothing.
  - `MainApp` gates the crawl bar on `instanceFeatures.crawlBar`, the same way the video feed is gated, so on an instance with it switched off the component never mounts at all.
  - The flags arrive over the network, so for the first moment of the app's life every flag reads as "not disabled" — the crawl bar mounted and fired before the config landed, taking one 403 on the way. It now waits for the flags to load before it can fetch at all.
  - Measured on an instance with `crawlBar` switched off: **zero requests, zero 403s.** Previously the component stayed live and kept retrying.
  - Same race fixed for the **FEED** nav item, which appeared for a moment on an instance with the video feed switched off and then vanished.

- **`logout` was rebuilt on every `AuthProvider` render**, which gave `fetchAPI` a new identity (it is one of its dependencies) and re-fired the effects of every component with `fetchAPI` in its dependency array. It is now a `useCallback` reading the token through a ref — keying it on `token` directly would have reintroduced the same churn on every silent session renewal, which is what `useAPI`'s own `tokenRef` already guards against. All three of `fetchAPI`'s dependencies are now stable.

### Added

- Feature-gate 403s carry a machine-readable `code: 'FEATURE_DISABLED'` alongside the human-readable message, and `fetchAPI` now preserves `status`, `code` and `feature` on the Error it throws, so callers can branch on a code instead of pattern-matching prose. `CrawlBar` prefers the code and falls back to the message for federated nodes running older builds.

### Known

- Six `AuthProvider` handlers (`login`, `completeMfaLogin`, `register`, `updateUser`, `getPendingPassword`, `clearPendingPassword`) are still recreated per render, and the context value is an inline object literal, so every consumer re-renders whenever `AuthProvider` does. This no longer causes refetches now that `fetchAPI` is stable, but it is worth cleaning up separately.

## [2.67.3] - 2026-08-20

### Fixed

- **Nav items were clipped and unreachable in a very narrow desktop window.** v2.67.2 let the nav shrink and scroll so it could not push the bell off the edge, but it kept `justify-content: center` — and an overflowing flex row that is centered clips **both** ends, with the start sitting at negative scroll offset where no amount of scrolling can bring it back. At 600px with FONT SIZE X-Large that left `WAVES` clipped to 38 of its 63px and permanently unreachable, while the tail of `SETTINGS` stayed clickable.
  - The nav now switches to `justify-content: flex-start` as soon as the header is tight, so the first item is always the one you can see and reach.
  - Below **680** font-independent units the nav moves to its own full-width second line instead of competing with the logo and bell for the first one. At 600px with X-Large it needs 375 units and gets 413 — it fits outright, with no clipping and no scrolling. The header is two rows tall at those widths.
  - The horizontal scroll remains as a safety valve for anything narrower still, and now actually works, because the start of the row is reachable.

## [2.67.2] - 2026-08-20

### Fixed

- **The desktop header no longer overflows in a narrow window.** Every piece of it is rem-sized — the nav labels, the ENC/API/WS pips, the username — while the window is not, so the header needs **~945px at the default font and ~1229px at FONT SIZE X-Large**. Below that, the nav (`flex: 1`) could not shrink past its content and pushed the notification bell, search and username off the right edge with no way to reach them. This was most visible with a squished wave in desktop mode.
  - The header now sheds its least useful pieces as room runs out, measured in font-independent units (`window width ÷ font scale`) so the behaviour is identical at every FONT SIZE setting:
    - below **980**: the ENC/API/WS status pips are hidden (the footer carries the same readout) and the nav buttons tighten from `8px 16px` to `8px 10px` padding — fits in 779px.
    - below **800**: the username is hidden too (it is on the SETTINGS screen) — fits in 648px.
  - As a final safety valve the nav can shrink and scroll horizontally, so the bell and search are reachable at any width rather than being pushed off-screen.
  - A long display name is capped at `10rem` with an ellipsis so it cannot reintroduce the overflow on its own.

## [2.67.1] - 2026-08-20

### Fixed

- **Tablets held vertically no longer get the desktop layout.** The mobile layout was gated purely on `window.innerWidth < 600`, so a tablet in portrait (768–834 CSS px) took the desktop path: the 300px wave list stayed pinned open and the wave itself was squeezed into what was left. `useWindowSize` now also treats a **touch device in portrait between 600px and 1024px** as mobile, so portrait tablets get the same single-pane list-or-wave flow as phones, and rotating to landscape puts the sidebar back.
  - The rule is gated on a coarse pointer, so desktop and Electron windows keep the desktop layout no matter how narrow they are dragged — they still have Ctrl+B to collapse the sidebar.
  - `isTablet` / `isDesktop` were previously computed but never read by any component; they are now consistent with `isMobile` (a portrait tablet reports `isMobile`, not `isTablet`). New `isPhone` and `isPortraitTablet` flags are exposed for callers that need to tell the two apart.

- **The composer no longer crowds the text box out of existence.** The attach, format, pop-out and SEND buttons shared one row with the textarea, and their labels are rem-sized — so at **FONT SIZE: X-Large** they grew while the row did not, leaving a sliver of an input unless you opened the pop-out editor.
  - The input row is measured with a `ResizeObserver` and, below roughly **26rem**, drops the buttons onto their own line beneath a full-width textarea (SEND stays right-aligned). Because the threshold is in rem, it scales with the font preference — a larger font restacks sooner. Wide layouts are unchanged.
  - The textarea now **grows with its content** up to its max height instead of scrolling a one-line box.
  - Its min and max heights are in rem rather than px, so an X-Large font gets a proportionally taller box rather than the same 40px one.

## [2.67.0] - 2026-08-19

### Added

- **Account invitations.** Closing registration in v2.65.0 left no way for anyone to join — there was no invite system and no admin "create user" endpoint, so the switch could strand a server. Invitations are that missing way in.
  - **Single-use links**, created from a new **INVITATIONS** panel in the admin section. Optionally tied to an email address, with a note for your own reference and an expiry of 1 / 7 / 30 / 90 days (default 7).
  - **Send by email or copy the link** — emailing needs SMTP configured, and the panel says so plainly when it isn't rather than silently failing.
  - Invitations work whether registration is open or closed, so they're also just a convenient way to onboard someone.
  - **Role-granting invites**: an admin can issue an invitation that makes the redeemer a moderator or admin. Moderators can create ordinary invitations but cannot mint elevated ones.
  - The signup page reads `?invite=<token>`, validates it up front, and shows who invited you — so a spent or revoked link says so immediately instead of after the form is filled in.
  - `GET /api/invites/:token` (public, rate-limited), `POST|GET /api/admin/invites`, `DELETE /api/admin/invites/:id`.

### Security

- Only the **SHA-256 hash** of an invite token is stored. The raw token is returned exactly once, at creation, and cannot be recovered afterwards — a leaked database yields no usable invitations. Revoke and reissue is the only path if a link is lost.
- The invite is **consumed after the account exists**, not before, so a failed signup doesn't burn the link. Consumption is a conditional `UPDATE`, so two people racing the same link cannot both claim it.
- Validation responses are deliberately uniform: a token that never existed, one already used, one revoked and one expired all return the same message, revealing nothing to someone guessing tokens. The public endpoint is rate-limited.

### Fixed

- The **OPEN REGISTRATION** toggle's hint said "When off, only an admin can add users", which was false — no such capability existed. It now reads "When off, people can only join via an invitation link", which is true as of this release.

## [2.66.1] - 2026-08-19

### Added

- **Notification frequency is now settable as an instance default.** v2.66.0 accepted both frequency values in the API but never drew controls for them, so they were unreachable from the admin panel:
  - **PUSH FREQUENCY** (`pushDebounceMinutes`) — at most one push per user per window; None / 1 / 5 / 15 / 30 min.
  - **EMAIL AFTER OFFLINE FOR** (`email.offlineThresholdMinutes`) — how long a user must be offline before email notifications start; Immediately / 15 / 30 min / 1 hour.
  - Option values mirror the user-facing controls exactly, so an admin default and a user's own choice always mean the same thing.

### Fixed

- **`schema.sql` now matches the live schema, and stays that way.** It had drifted badly: **11 tables** (`custom_themes`, `portal_waves`, `instance_config`, `watch_parties`, `incoming_webhooks`, the Plex/Jellyfin and cross-port tables) and assorted columns existed *only* in `applySchemaUpdates()`, so a database built from `schema.sql` alone was incomplete. This is the root cause behind every fresh-install failure we've hit — `user_key_id` and `custom_themes` (v2.61.1) and `notifications.group_key` (v2.64.1), the last of which killed all notifications and 500'd the reaction/mention/reply routes on every fresh install since v2.0.0.
  - `schema.sql` is now generated from the schema a fully-migrated database actually has: 77 tables, 159 indexes, 3 triggers. Verified that `schema.sql` alone and `schema.sql` + every migration produce **identical** schemas (239 objects, zero differences), and that the migrations remain a no-op on top of it.
  - New `tools/generate-schema.mjs` regenerates and self-verifies. `--check` mode verifies without writing and exits non-zero when out of date, so it can gate CI.
  - Workflow going forward: put schema changes in `applySchemaUpdates()` so existing databases migrate, then regenerate `schema.sql` and commit both.

## [2.66.0] - 2026-08-19

### Added

- **Per-instance notification defaults.** Admins can now set the notification behaviour new users start with, in a new **NOTIFICATION DEFAULTS** block of the instance config panel. Servers that want notifications on out of the box (e.g. cortex.pottermckeanplayers.org) can have them; servers that don't, don't.
  - Covers the global on/off, sound, suppress-while-focused, and the per-type modes (mentions, replies, reactions, wave activity, thread events) with `always | app_closed | never`.
  - **Email defaults** too: whether email notifications start enabled, which types send, and the offline threshold. This is the one most worth setting per-instance — email notifications are opt-in and default to off in code, so on a server with SMTP configured they otherwise reach nobody until each user finds the setting.
  - Stored in a new `notification_defaults` namespace on `instance_config`, resolved through the same three layers as appearance preferences: code defaults ← instance defaults ← user overrides. `email` is deep-merged, so setting one email default never clears the others.

### Fixed

- **Saving any notification setting used to freeze all of them.** `updateNotificationPreferences` merged updates into a full copy of the defaults, so a user's first save stamped *every* key as an explicit choice — including the ones they'd never touched. Those users could then never pick up an instance default. Storage now records only what the user actually changed.
  - Same bug in the email branch of `PUT /api/notifications/preferences`, which seeded its merge from *resolved* values: changing one email setting silently froze the rest.
  - One-time migration removes notification keys still holding the built-in value, so existing users read as "never chose" for those. Anything genuinely changed is preserved.
- **A third drifted copy of the notification defaults.** The defaults existed in three places — twice in `server.js` and once inside `database-sqlite.js` — and had diverged: the database copy was missing `reactions` entirely, so that key silently vanished from any user's preferences on save. All three are now one constant behind `resolveNotificationPreferences()`.

## [2.65.1] - 2026-08-19

### Added

- **"↺ SERVER DEFAULT" reset control on personal settings.** Completes the instance-defaults feature from v2.65.0: the API accepted `null` to clear an override, but the settings screen had no way to send it. Available on all eight settings an admin can set a default for — theme, font size, wave list density, interface font, CRT scan lines, holiday effects, auto-focus pings and auto-collapse long messages.
  - The control only appears when you actually have an override to clear. If you're already following the server default there's nothing to reset, so nothing is shown.
  - Clearing falls back through the same chain the server resolves: your override → the admin's instance default → the built-in default.

### Changed

- Auth payloads and the preferences endpoint now return **`preferenceOverrides`** (the raw keys you explicitly set) alongside the resolved `preferences`. The client previously received only resolved values, so it could not distinguish "I chose this" from "I'm inheriting this" — which is exactly what the reset control needs to know. `false` remains a real override rather than a clear; only `null` clears.

## [2.65.0] - 2026-08-18

### Added

- **Server-wide instance settings.** Admins can now set defaults every user inherits, switch features off for the whole instance, and brand the login screen. New `instance_config` singleton table with three namespaces (`defaults`, `features`, `branding`), edited from a new **INSTANCE DEFAULTS** panel in the admin section.
  - **Preference defaults** — theme, font size, message font, wave density, CRT scan lines, holiday effects, auto-collapse and auto-focus. These are *defaults*, not policy: any user who has explicitly chosen keeps their choice.
  - **Feature switches** — video feed, crawl bar, calendar, public portal and open registration. Switching one off hides it in the UI **and** refuses the matching API calls (`403`), so it can't be re-enabled client-side. Closing registration always lets the very first account through, so a fresh instance can't lock out its own admin.
  - **Branding** — instance name and login tagline, served from a new public `GET /api/instance-config` (no auth) so they can render before login. That endpoint deliberately exposes only branding and feature flags.
  - New endpoints: `GET /api/instance-config` (public), `GET|PUT /api/admin/instance-config` (admin). Writes are whitelisted per key and type-checked; unknown keys are ignored rather than stored.
- **Preferences can be cleared.** `PUT /api/profile/preferences` now accepts `null` for a preference key, removing the override so the user follows the instance default again. Previously every value written was a permanent override with no way back.

### Changed

- **Three-layer preference resolution** — code defaults ← instance defaults ← user overrides, via a single `resolvePreferences()` helper. This replaces the hardcoded default objects that were duplicated across the schema, two DB methods and six API payloads, which had already drifted apart (`{theme:'firefly'}` in the database layer vs `{theme:'serenity'}` in `server.js`).
  - A user's stored preferences now hold **only keys they explicitly set**, so changing an instance default reaches existing users who never chose — not just new signups.
  - One-time migration clears `theme`/`fontSize` from existing rows where they still hold the old stamped values, so those users read as "never chose". Note `firefly` was never a real theme key — the client had been silently falling back to `serenity` — so nothing visually changes for them.
- **`PROFILE` is now `SETTINGS`.** The nav item and bottom-nav tab are relabelled, with profile editing as the first section inside. The screen was always ~90% settings (MFA, themes, notifications, fonts, density); the label was the only thing saying otherwise. Internal view key renamed `profile` → `settings`.
- The **Feed** tab is hidden from both navs when the video feed feature is disabled.

## [2.64.1] - 2026-08-18

### Fixed

- **Notifications were completely broken on fresh installs** (`SqliteError: table notifications has no column named group_key`). The v2.0.0 nomenclature overhaul (`12b7db5`) blanket-renamed group→crew in `schema.sql` and caught `notifications.group_key`, which is the notification *collapse key* and has nothing to do with crews — the server code has always used `group_key`. Because `applySchemaUpdates()` only creates the notifications table `if (!notificationsExists)`, DBs born from `schema.sql` got `crew_key`, skipped the migration block, and never gained `group_key`.
  - Impact: every `db.createNotification()` call threw, which happens *before* `sendPushNotification()` at all five call sites — so affected nodes had no in-app notifications, no push, and 500s on the reaction/mention/reply routes. Nodes upgraded from ≤v1.11.0 (e.g. cortex.farhold.com) were unaffected; fresh installs since v2.0.0 (e.g. cortex.pottermckeanplayers.org) were fully broken.
  - `schema.sql`: `crew_key` → `group_key`, and `idx_notifications_crew_key` → `idx_notifications_group_key`.
  - `database-sqlite.js`: added a guarded `ALTER TABLE notifications ADD COLUMN group_key TEXT` so existing broken DBs self-heal on restart — no manual SQL needed.
  - Audited both directions for siblings of this bug: `crew_key` was the only column in `schema.sql` unreferenced by server code, and `group_key` the only migration-block column missing from fresh installs. The `crews`/`crew_members`/`crew_id` rename was correctly applied to the code.

## [2.64.0] - 2026-08-06

### Added

- **Markdown formatting in messages, with a pop-out editor.** You can now format pings with markdown — **bold** (`**`), *italic* (`*`/`_`), ~~strikethrough~~ (`~~`), `inline code`, ```code blocks```, `#`/`##`/`###` headings, `-`/`1.` lists, and `>` blockquotes, plus `[label](url)` links (the existing `URL|label` still works too). Markdown is rendered **client-side at display time**, so the stored content stays the raw source (nice for editing) and the server sanitizer / allow-list is unchanged — no new HTML tags are accepted from the wire.
  - The composer stays a clean textarea you type markdown into. A new **format button** (`Aa`) toggles a formatting toolbar (off by default) whose buttons wrap the selection in markdown.
  - A new **pop-out** button (`⛶`) opens a large editor with a **live rendered preview** side-by-side — handy for longer posts.
  - Works in plaintext and E2EE waves (the renderer preserves existing embedded HTML like media/links, and escapes code-block contents). Code/preformatted blocks always stay monospace.

## [2.63.2] - 2026-08-05

### Added

- **Edit an existing federation identity name in the admin panel.** The federation admin panel could only *set* the node identity name when it was unconfigured — once configured it showed the name read-only, with no way to change it (the `POST /api/admin/federation/identity` endpoint existed but wasn't wired to any control for an already-configured node). Added an **EDIT** control that lets an admin change the identity hostname (keypair kept, no regeneration), with a warning that it breaks trust with existing partners and federation must be re-established.

## [2.63.1] - 2026-08-05

### Fixed

- **Stale app shell / 404 on the main bundle after a deploy.** The service worker served navigations **cache-first** (stale-while-revalidate): it returned the previously cached `index.html` instantly and only refreshed the cache in the background. After a deploy — which replaces the content-hashed bundles and deletes the old ones — that stale `index.html` pointed at a bundle that no longer existed, so the app 404'd on its main script and failed to boot until a manual reload (browser) or cache clear (native app, which can't just refresh). Navigation is now **network-first**: it always boots from the current shell when online (index.html is tiny and served `no-cache`), falling back to the cached shell only when offline. Hashed assets remain cache-first/immutable. The SW already used `skipWaiting` + `clients.claim`, so the fix takes over promptly.

## [2.63.0] - 2026-08-05

### Added

- **Interface font now applies to the whole UI, with a live preview.** The font preference (Settings → Display Preferences) previously affected only message text and the composer; it now applies across the entire interface — Terminal (default), Sans-Serif, Serif, or System. Implemented with an `--app-font` CSS variable plus a `data-app-font` root attribute that drives a whole-UI override rule (needed because ~600 inline `monospace` styles otherwise win). The terminal default leaves everything untouched, so existing users see no change, and **code/preformatted blocks always stay monospace**. The settings panel now shows a **live preview box** (sample sentence + glyphs) that updates as you hover/focus each option, so you can try a font before committing.
- **Federation catch-up / wave resync** (implements the former `// TODO`). Two endpoints repair a federated wave whose history synced only partially (or drifted during downtime) — previously the one-time wave broadcast was the only bulk transfer, so a failed sync needed direct DB surgery:
  - `POST /api/federation/wave-backfill` (origin, federation-authenticated) — serves a paginated page of a wave's ping history (newest-first, `before` cursor), only to nodes actually federated on that wave, sized to stay under the inbox body limit.
  - `POST /api/admin/federation/waves/:waveId/resync` (participant, admin) — pages the origin's backfill and re-caches the full history through the resilient/idempotent cache path.

## [2.62.1] - 2026-08-04

### Fixed

- **Federated waves could sync only partially and then go stale** (found on the Cortex Updates wave federated to a partner node — it stopped at 1/13/26). Three federation bugs:
  - **Wave-history broadcast aborted on the first bad author.** When a wave is federated, the receiver caches every existing ping's author. `cacheRemoteUser`'s upsert only resolved the `(node_name, handle)` unique constraint, so an author whose primary-key `id` was already cached under a different handle raised `UNIQUE constraint failed: remote_users.id` and threw — and the caching loop had no per-ping guard, so that one throw aborted the entire history sync (91 of 334 pings cached, rest lost). `cacheRemoteUser` now falls back to an update-by-id on that conflict, and the loop caches each ping in its own try/catch so a single bad record can't abort the sync.
  - **Bot pings never federated.** `POST /api/bot/ping` broadcast only to local WebSocket clients and skipped `sendPingToFederatedNodes`, so waves posted to exclusively by bots (release-announcement waves, etc.) never propagated new pings to participant nodes. It now federates like `POST /api/pings`.

## [2.62.0] - 2026-08-04

### Added

- **Labeled links in pings** — post a link with custom display text instead of a raw URL:
  - `https://farhold.com|cortex` → the word **cortex** links to farhold.com (single-word label).
  - `https://www.zeffy.com/…|Buy Tickets|` → **Buy Tickets** links to the campaign (multi-word label, closed with a trailing `|`).

  Works in both plaintext and end-to-end-encrypted waves. The transform lives in all three message-processing paths (`server.js`, `database-sqlite.js`, and the client `MessageWithEmbeds.jsx`) so it applies whether the server processes the message (plaintext waves) or the client renders it after decryption (E2EE waves). Bare URLs continue to auto-link, and — as part of this — bare URLs now also auto-link in E2EE waves on the client (previously they rendered as plain text). Labels exclude `<>"'|` and the URL scheme is restricted to http/https, so the syntax can't be used to inject markup; server output is still run through the HTML sanitizer.

- **Message font selection.** A new per-user `messageFont` preference (Settings → Display Preferences) sets the font for **message text and the composer** — **Terminal** (default, the classic monospace look), **Sans-Serif**, **Serif**, or **System**. Applied via a `--message-font` CSS variable scoped to ping content and the composer, so the terminal UI chrome is unchanged. Each option is a cross-platform font *stack* ending in a generic family (`monospace`/`sans-serif`/`serif`/`system-ui`), so it resolves natively on Linux/Windows/macOS with no bundled font files (keeps the strict self-only CSP intact). Code/preformatted blocks stay monospace regardless of the chosen font. Terminal is the default, so existing users see no change.

### Fixed

- **Ping ⋮ menu now flips to fit.** The three-dot actions menu was hardcoded to open upward, so on the first ping in a wave it appeared above the ping and was clipped under the wave header. It now measures available space when opened and dodges **down** near the top of the wave (little room above) and **up** near the bottom.
- **Verse-wide waves are now shareable like public waves.** The `/share/:pingId` preview page and `/api/share/:pingId` data endpoint gated content on `privacy === 'public'`, so a shared ping from a Verse-Wide (`crossServer`) wave showed "Join Cortex to view" instead of its content — even though Verse-Wide waves are federation-public. Both endpoints now treat `crossServer`/`cross-server` as public, with an encryption guard so E2EE content is never exposed (public waves are always plaintext, so their behavior is unchanged). The curated public portal already displayed Verse-Wide waves; this closes the matching gap in share links.

### Accessibility

First batch of WCAG improvements (more to follow):

- **Reduced motion (WCAG 2.3.3).** Added a global `@media (prefers-reduced-motion: reduce)` reset that neutralizes CSS animations/transitions (seasonal effects, spinners, pulses), and a matching guard in the crawl bar (Web Animations API) so the news/stock ticker no longer auto-scrolls when the OS "reduce motion" setting is on.
- **Status announcements (WCAG 4.1.3).** Toast notifications now render with `role="status"` and `aria-live` (`assertive` for errors, `polite` otherwise), so screen readers announce them.
- **Icon-button labels (WCAG 1.1.1/4.1.2).** Added `aria-label`s (and `aria-haspopup`/`aria-expanded` on the message ⋮ menu) to high-traffic icon-only controls — the message actions menu, composer action buttons, and the toast dismiss button.

## [2.61.1] - 2026-08-04

### Fixed

- **Fresh SQLite installs were broken** — `schema.sql` alone does not produce a complete, working database. Two problems, both surfaced while standing up a new federated node from an empty DB (existing dev/QA/prod DBs pre-dated all of this, so none ever hit it):
  - **Crash on boot** (`SqliteError: no such column: user_key_id`): `schema.sql` creates `idx_wave_encryption_keys_user_key` on `wave_encryption_keys(user_key_id)`, but that column was only added by a runtime `ALTER TABLE` migration. Added `user_key_id TEXT` to the `wave_encryption_keys` CREATE TABLE so the index is valid on fresh DBs.
  - **Missing tables at runtime** (`no such table: custom_themes`, and others): many tables/columns (`custom_themes`, `portal_waves`, …) exist *only* in `applySchemaUpdates()`, which `init()` previously ran for existing DBs only — never for fresh ones. `init()` now runs `applySchemaUpdates()` on fresh DBs too (after `schema.sql`), so a new install matches a fully-migrated one. The migrations are all guarded (`IF NOT EXISTS` / column-existence checks), so this is safe and idempotent; existing DBs are unaffected.

## [2.61.0] - 2026-08-04

### Added

- **Adjustable wave list density.** The wave list now has three row-size options — **Compact**, **Comfy**, and **Spacious** — selectable under Settings → Display Preferences (next to Font Size). Compact fits more waves on screen; Spacious gives larger, easier-to-tap rows. The setting is a per-user preference (`waveDensity`) stored server-side, so it follows you across devices. **Comfy** is the default and matches the previous look, so existing users see no change until they pick another option.
  - Client: new `WAVE_DENSITY` map in `constants.js` (row padding + title font size per tier), threaded `density` prop through `WaveList` → both render paths (categorized and uncategorized), and a segmented selector in `ProfileSettings`.
  - Server: `waveDensity` validated against `['compact','comfy','spacious']` in `PUT /api/profile/preferences` (mirrors the existing `fontSize` handling); unknown values are ignored.

## [2.60.5] - 2026-08-03

### Performance

- **Removed two more N+1 query patterns** (follow-up to v2.60.4):
  - **Notification fan-out** (`createPingNotifications`, runs on every ping posted): the `wave_activity` loop called `db.findUserById` once per wave participant to read notification preferences. Participant user records are now prefetched in a single query via the new `findUsersByIds(ids)` helper (returns a `Map<id, user>`, reusing `rowToUser` for identical semantics) and looked up from the map inside the loop.
  - **Admin LiveKit rooms** (`GET /api/admin/livekit/rooms`): enrichment called `db.getWave` once per active room. Now batch-loaded in one query via the new `getWavesByIds(ids)` helper.
  - Both helpers dedupe ids, tolerate missing/nullish ids, and return the same objects as their single-fetch counterparts. Behavior unchanged.

## [2.60.4] - 2026-08-03

### Performance

- **Eliminated N+1 queries in the two hottest read paths.** Opening a wave and loading the wave list each issued one query per row; both are now set-based.
  - **`getPingsForWave`** (every wave open) fired two `ping_read_by` queries per ping (`hasRead` + `readBy`). Read receipts for the whole wave are now loaded in a single `WHERE ping_id IN (...)` and grouped into a `Map<pingId, Set<userId>>`, so read state is O(1) per ping. A 200-ping wave drops from ~400 extra queries to 1.
  - **`getWavesForUser` / `getWavesForUserMinimal`** (every wave-list load) fired participants + unread-count + category-name (+2 plaintext-fallback metadata) queries per wave. Both are restructured into two passes: resolve metadata and apply the visibility filter, then batch participants, unread counts (`GROUP BY wave_id`), and category names across the surviving waves. ~5 queries/wave collapses to a small constant, and filtered-out waves no longer trigger any of that work.
  - Output shape and filtering semantics are unchanged in both the participation-cache and plaintext-fallback paths.

## [2.60.3] - 2026-07-14

### Fixed

- **Service-worker cache poisoning bricked clients after deploys** (root cause of the Android app freezing at the splash screen): `serve.mjs`'s SPA fallback answered **any** unmatched path with `200 index.html` — including requests for hashed bundles deleted by a deploy. A client whose cached shell still referenced the previous build would fetch the old bundle, receive HTML with a 200, and the service worker would cache that HTML *as the bundle*. The next cold start then booted entirely from the poisoned cache (zero network) and died on a JS parse error, leaving the app on the splash-colored background indefinitely. Three-layer fix:
  - **`serve.mjs`**: file-like paths (last segment has an extension) that miss now return **404**; only extensionless routes get the SPA fallback. Also `sw.js`/`manifest.json` are now `no-cache` (they were getting the 1-year immutable header, which can delay SW updates up to 24h).
  - **`sw.js` install**: pre-caching validates each asset individually (status + content-type) instead of `cache.addAll`, which happily cached the HTML fallback; a bad asset now aborts the install so the previous working SW stays active.
  - **`sw.js` runtime**: new `isHtmlForAsset` guard blocks caching HTML under asset URLs in every code path, and **self-heals** existing poisoned caches — a poisoned entry found on read is deleted and refetched. Also fixed the "hashed assets cache-first" pattern, which expected `name.hash.js` and never matched Vite's `name-Hash.js` output, so bundles were unintentionally taking the network-first path since the pattern was introduced.

## [2.60.2] - 2026-07-13

### Added

- **Clip preview in the picker**: the ▶ CLIP badge on clip cells is now a play button — tapping it plays the mp4 inline (with sound, since it's user-initiated) in place of the thumbnail, showing ⏹ STOP while playing. Playback auto-reverts when the clip ends, only one clip previews at a time, and switching tabs/searches stops it. Clicking the cell still posts the clip (the preview video is `pointer-events: none`, so it doesn't swallow the select click).

## [2.60.1] - 2026-07-13

### Fixed

- **Clips posted from the picker showed as a broken image**: all four composer insert paths (WaveView, FocusView, ThreadPanel, and the inline `/gif` popup in MessageComposer) wrapped the selected URL in an `<img>` tag before sending, so a clip's `.mp4` never reached the server as a bare URL and the v2.60.0 `<video>` embedding never fired. The four duplicated snippets are replaced by a shared `mediaEmbedHtml(url)` helper (`client/src/utils/embed.js`) that emits `<video controls playsinline preload="metadata">` for mp4/webm and the usual `<img>` otherwise.
- **Existing broken clip messages are rescued at render time**: `MessageWithEmbeds.jsx` now rewrites stored `<img src="….mp4|webm">` to `<video>`, so clips posted before this fix (or by old clients) play instead of showing a broken image.

## [2.60.0] - 2026-07-13

### Added

- **Klipy stickers and clips**: the GIF picker now has **GIFs / Stickers / Clips** tabs (Klipy-only — the tabs appear only when Klipy is configured; `GET /api/gifs/config` reports the available `types`). `GET /api/gifs/search` and `/api/gifs/trending` accept `type=gifs|stickers|clips` (validated against an allow-list since it becomes a Klipy URL path segment; default `gifs`, so existing clients are unaffected). Klipy clip responses have a different shape than GIFs/stickers (`file.mp4` is a flat URL string, no numeric id — slug only, dimensions in `file_meta`), normalized into the common GIF shape with `type: 'clip'` and the mp4 as the post URL. Clips show a ▶ CLIP badge in the picker grid; stickers and clips can be ★ favorited like GIFs (no schema change — clips are recognized by their `.mp4` URL).
- **Playable `<video>` embeds**: posted mp4/webm URLs (e.g. Klipy clips) now embed as `<video controls playsinline preload="metadata">` instead of a broken `<img>` (server `detectAndEmbedMedia`) or a bare link (the SQLite copy, which didn't handle video at all). The message sanitizer allow-list now permits `video` with a fixed attribute set (no autoplay), `http/https` sources only.

### Fixed

- **Klipy media didn't render in E2EE waves**: the client-side embed pass in `MessageWithEmbeds.jsx` (used for decrypted E2EE content, which skips server-side embedding) never got the Klipy CDN hosts when Klipy was added in v2.58.x, so Klipy GIFs posted in encrypted waves rendered as plain-text URLs. Klipy hosts are now in the client img pass, and a new client video pass converts mp4/webm CDN URLs to `<video>` (running before the img pass so clips don't get wrapped as images).
- **SQLite `detectAndEmbedMedia` drift**: the duplicated copy in `database-sqlite.js` (the one actually used in production) was missing the Klipy CDN hosts and the numbered GIPHY/Tenor subdomains (`media1.giphy.com` etc.) that the `server.js` copy already had; the host lists are realigned.

## [2.59.3] - 2026-07-09

### Fixed

- **`/gif` now works in the thread/focus reply inputs**: typing `/gif` in a thread did nothing because the inline GIF popup was clipped by the panel's `overflow:hidden` ancestors. In those compact composers, `/gif` now opens the full-screen GIF picker (which those inputs already had wired to their GIF button) instead of the clipped inline popup.

### Changed

- **GIF picker lists favorites first**: opening the GIF modal now shows your saved GIFs first (falling back to trending if you have none), and the inline `/gif` popup (main composer) lists favorites first, then trending.

## [2.59.2] - 2026-07-09

### Changed

- **Server/static-server bind host is now configurable via `HOST`**: both `server.js` (API + WebSocket) and the client's `serve.mjs` now honor a `HOST` env var, defaulting to `0.0.0.0` (unchanged behavior — a reverse proxy on another host can still reach them, as dev/QA require). Deployments where nginx runs on the same box (e.g. the production VPS) can set `HOST=127.0.0.1` to keep ports 3000/3001 off all external interfaces as defense-in-depth, without a local code patch that gets reverted on each deploy.

## [2.59.1] - 2026-07-09

### Fixed

- **"Refresh" (update available) button didn't actually update**: the button called `window.location.reload()`, but the service worker served the stale cached app shell, so users had to Ctrl+Shift+R to get the new build. The button now clears the SW caches first (via the existing `CLEAR_ALL_CACHES` message, with a safety timeout) and then reloads, so it fetches the fresh version.
- **Service worker cache name is now version-aware**: `CACHE_NAME`/`API_CACHE_NAME` were hardcoded at `cortex-v2.57.2` and never changed between releases, so the SW's `activate` cleanup never purged the old cache and stale-while-revalidate kept serving the previous build. `scripts/inject-sw-assets.mjs` now rewrites the cache names to the current app version at build time, so each release gets a fresh cache and old ones are purged automatically.

## [2.59.0] - 2026-07-08

### Added

- **Favorite GIFs**: Users can now save GIFs and reuse them quickly. A ★ toggle sits on every GIF in the picker, and a new **Favorites** tab shows saved GIFs (newest first). Favorites are **per-user and server-synced** (new `gif_favorites` table), so they follow you across devices, and are **provider-agnostic** — GIPHY and Klipy GIFs live side by side. New endpoints `GET/POST/DELETE /api/gifs/favorites` (auth-required; add is rate-limited and validates that `url`/`preview` are https; capped at 500 per user). Toggling is optimistic with revert-on-error.

## [2.58.1] - 2026-07-08

### Fixed

- **Klipy GIF search/trending returned no results**: the response normalizer read `item.files.gif`, but Klipy nests media as `item.file.<hd|md|sm|xs>.<gif|webp|mp4>` (singular `file`, size-tiered), so every URL resolved empty and was filtered out. Rewrote the normalizer to pick the largest gif tier for the post URL and a small tier for the grid preview, and corrected the media-embed allow-list to the real Klipy CDN host (`static.klipy.com`).

## [2.58.0] - 2026-07-08

### Added

- **Klipy GIF provider (Tenor replacement)**: Added [Klipy](https://klipy.com/developers) as a first-class GIF search provider alongside GIPHY. Google shut down the Tenor API in 2026, so Klipy — a near drop-in built by ex-Tenor engineers — is the go-forward second source. Set `KLIPY_API_KEY` and choose `GIF_PROVIDER=klipy` (Klipy only) or `GIF_PROVIDER=both` (GIPHY + Klipy, interleaved). New server helpers `searchKlipy`/`trendingKlipy` proxy `/api/gifs/search` and `/api/gifs/trending`, normalizing Klipy's page-based responses into Cortex's common GIF shape and mapping the endpoint's offset pagination onto Klipy's `page`/`per_page`. Klipy CDN hosts were added to the message media-embed allow-list so posted Klipy GIFs render inline. The GIF picker attribution footer now credits Klipy.

### Changed

- **`GIF_PROVIDER=both` now means GIPHY + Klipy** (previously GIPHY + Tenor). Standalone `GIF_PROVIDER=tenor` still works for backward compatibility, but the Tenor API is deprecated and being retired by Google. The Klipy API key is passed as a URL path segment and is never logged.

## [2.57.2] - 2026-06-28

### Changed

- **Instant loading screen (no more black screen on slow connections)**: The app HTML now paints a lightweight, theme-aware loading screen (the CORTEX wordmark with a progress shimmer) immediately, baked directly into `index.html` so it requires zero JavaScript or network round-trips. Previously `#root` was empty until the ~280 KB (brotli) main bundle finished downloading and React mounted — on a low-bandwidth LTE connection that meant 5+ seconds of black screen, which was losing users. React replaces the loader automatically on mount, so on fast connections it's barely a flash. This also benefits the native Android/iOS apps and the PWA, which don't run the service worker.
- **Stale-while-revalidate app shell for instant returning-user loads**: The service worker now serves the cached app shell (`index.html`) immediately for navigation requests and refreshes it in the background, instead of blocking on a network-first fetch. Combined with the existing cache-first handling of hashed JS/CSS, a returning user's app boots from cache with no network round-trips, then quietly updates. First-ever visits still wait for the network. Service worker cache bumped to `cortex-v2.57.2`.

## [2.57.1] - 2026-06-26

### Fixed

- **Can't react to a newly arrived message until clicking another first**: The hover action pill (which holds the react button) was revealed only by a JS `mouseenter` handler. When a new ping arrived and the wave auto-scrolled it under a stationary cursor, `mouseenter` never fired — so the pill stayed hidden and the message couldn't be reacted to until the pointer moved (e.g. by clicking the message above and back). The pill is now driven by CSS `:hover`, which the browser re-evaluates on scroll, fixing it on web and the Electron desktop app.
- **No way to reveal message actions on touch (Android/iOS)**: Touch devices have no hover, so the pill previously relied on fragile "sticky-hover" emulation — the reason a tap on a neighboring message was needed first. Touch devices are now detected explicitly (`ontouchstart` / `maxTouchPoints`, covering tablets that the width-based `isMobile` check missed), and a single tap deterministically reveals the action pill for that message (only one open at a time, dismissed by tapping elsewhere). Taps that open a thread are unaffected.

## [2.57.0] - 2026-06-25

### Changed

- **Public Portal message order**: Portal waves now list newest messages at the top (reverse of how a wave reads inside the Cortex app). The "Load earlier messages" button moved to the bottom of the list to match.

### Fixed

- **E2EE forced re-unlock after browser restart**: On first login, choosing a long session (e.g. 30 days) no longer dropped the encryption keys when the browser closed. The session-cache helper closed over a stale `token` (the E2EE provider mounts on the login screen with `token = null`), so the `"Until my session expires"` option always computed a zero lifetime and silently fell back to `sessionStorage`, which clears on browser close. The helper now reads the live token via a ref, so the persistent cache honors the chosen session length.
- **E2EE expiry now tracks session extension**: When the session is silently renewed while the user stays active, the persistent E2EE cache expiry is extended to match (for the `"Until my session expires"` option), instead of expiring on its original, shorter schedule and forcing a mid-session unlock.

### UI

- **Wave list category headers**: Category, Pinned, and Uncategorized section headers in the wave list are slightly larger and easier to read, and now show a distinct colored unread badge (count, capped at `99+`) when the category contains unread waves — previously the unread total was buried in small muted text.

### Documentation

- Brought `README.md` and `docs/API.md` current to v2.57.0 (both were stamped 2.51.0). Added README feature entries for Email Notifications, Public Portal, Cross-Port Authentication, and per-category unread badges; added full **Public Portal** and **Cross-Port Authentication** endpoint sections to the API reference.

## [2.56.0] - 2026-06-18

### Added

#### Cross-Port Authentication

Users can now sign in to any trusted Cortex instance using their identity from another Cortex instance — no separate account needed on the guest server. Both servers must have federation enabled and must mutually trust each other (each listed as an active federation node on the other).

**User flow:**
1. On the guest Cortex, click "Sign in from another Cortex" on the login screen and enter your home server hostname (e.g. `cortex.example.com`)
2. You're redirected to your home server's approval page — sign in if needed, then approve or deny the request
3. Approving redirects back to the guest server, which creates a 24-hour local session using your home identity

**Security:**
- Server-to-server exchange uses existing federation RSA HTTP signatures — the guest server can only redeem an auth code if it's a trusted active federation node
- Auth codes are single-use, expire in 10 minutes, and are bound to the issuing server
- Cross-port users receive 24-hour non-renewable sessions (versus the standard 7-day renewable sessions for local accounts)
- Cross-port users cannot themselves grant cross-port access to other servers
- State/nonce validated end-to-end to prevent CSRF/replay attacks

**Database changes:**
- `users` table: `is_cross_port` flag, `home_node` (hostname of home server), `home_user_id` (UUID on home server)
- New `cross_port_requests` table — tracks pending/completed initiation requests with nonce, expiry, guest node
- New `cross_port_codes` table — single-use auth codes with 10-minute expiry, bound to issuing server

**Server endpoints (6 new):**
- `POST /api/cross-port/initiate` — Guest Server B: validates home server trust, creates a pending request, returns redirect URL for home server approval page
- `GET /api/cross-port/request-info` — Home Server A: returns trust status of the requesting guest server (called by approval page on load)
- `POST /api/cross-port/approve` (auth required) — Home Server A: user approves, creates single-use auth code, returns callback URL with code+state
- `POST /api/cross-port/deny` (auth required) — Home Server A: user denies, returns callback URL with error=denied
- `POST /api/federation/cross-port/exchange` (federation signed) — Home Server A: server-to-server code exchange, returns user identity
- `POST /api/cross-port/session` — Guest Server B: exchanges code for local stub user session, issues 24h JWT

**Client views (2 new):**
- `CrossPortAuthView` — approval screen rendered on Home Server A at `/cross-port-auth`; shows login form if user isn't signed in, then displays requesting server info and Approve/Deny buttons
- `CrossPortCallbackView` — callback handler on Guest Server B at `/cross-port/callback`; exchanges code for session and redirects to the main app

---

## [2.55.0] - 2026-06-17

### Added

#### Public Portal

Admins can now designate specific waves as publicly readable via a new Public Portal. Anyone with the link can read posts without a Cortex account — no login required.

**Standalone page** — `https://your-cortex/portal` lists all portal waves as tabs. Visitors can browse messages and click "Reply in Cortex" or "Open in Cortex →" to deep-link directly to the wave (prompts login/register if needed).

**Embed** — each wave has an embed snippet in the admin panel: a one-liner `<iframe>` with `?embed=1` that strips the header to just the message list, suitable for embedding in any web page.

**Admin controls** (Profile → Admin → Public Portal):
- Add any non-E2EE wave to the portal, with an optional display label that overrides the wave title
- Remove waves from the portal
- Edit labels per wave
- Copy the embed `<iframe>` snippet per wave with one click

**Security:**
- E2EE-encrypted waves are rejected server-side — the server can't decrypt them and they won't leak ciphertext
- Encrypted messages within otherwise-public waves render as `[Encrypted message — open Cortex to read]`
- Public endpoints (`/api/public/portal`) are covered by the existing API rate limiter
- All add/remove/update actions are admin-only and logged to the activity log

### Fixed

- **Admin role check**: All five portal admin endpoints were passing `req.user` (JWT payload, contains only `userId`/`handle`) directly to `requireRole()` instead of a DB-fetched user object. The role field lives in the database, not the token — fixed to call `db.findUserById(req.user.userId)` first, matching the pattern used by every other admin endpoint.
- **Admin panel format**: Public Portal section now matches all other admin sections — gradient background, teal border, `▶ SHOW / ▼ HIDE` toggle button, monospace all-caps labels.
- **Wave selection list**: The add-wave dropdown was fetching `/api/waves` (user's own waves only). Replaced with a new `/api/admin/portal/waves` endpoint that queries all non-E2EE server waves regardless of admin participation.
- **Wrong column names**: `waves` table has no `description` or `archived` columns. Queries now use `topic` (the actual column) and drop the `archived` filter.
- **Wrong table name**: `getPortalMessages()` referenced a `messages` table that doesn't exist — the correct table name throughout this codebase is `pings`.

---

## [2.54.0] - 2026-06-16

### Added

#### Email Notifications

Users can now receive email notifications when they're offline. All email delivery uses the existing `email-service.js` layer (SMTP / SendGrid / Mailgun — configured via environment variables).

**Notification types:**
- **@Mentions** — email when someone @mentions you and you've been offline past your threshold
- **Replies** — email when someone replies to your ping and you're offline
- **Calendar reminders** — email for the 1-day and 1-hour reminder windows on events you're participating in

**User controls** (Profile → Notifications → Email Notifications):
- Master enable/disable toggle (opt-in, off by default)
- Per-type toggles: Mentions, Replies, Calendar Reminders
- Offline threshold: Immediately / 15 min / 30 min / 1 hour — only emails if you've been offline longer than this

**Implementation details:**
- `sendEmailNotificationIfOffline(userId, type, data)` — shared helper that checks prefs, WS connection status, offline duration, decrypts email, then fires the appropriate template
- Three new email templates in `email-service.js`: `sendMentionEmail`, `sendReplyEmail`, `sendCalendarReminderEmail` — styled with the Firefly terminal aesthetic
- Email prefs stored as a nested `email` object in `notificationPreferences` on the user record
- `getAppBaseUrl()` helper derives the absolute URL (priority: `FEDERATION_NODE_NAME` → `ALLOWED_ORIGINS[0]` → `CLIENT_URL` → localhost) for use in email links
- Calendar reminder emails fire-and-forget inside `processEventReminders` for the `1day` and `1hour` windows only
- `[email-notif]` prefix logs at every gate — configured, enabled, per-type toggle, online/offline, threshold, email address — for observable debugging

### Fixed

- **Email link URL**: Email links pointed to `http://localhost:3000` when `ALLOWED_ORIGINS` was empty. `getAppBaseUrl()` now uses `FEDERATION_NODE_NAME` as its primary source (prepending `https://`), since every Cortex instance already sets this for federation. No new env var needed.
- **Profile email showing hash**: `updateUser` stored the SHA-256 email hash in the `email` column when `EMAIL_ENCRYPTION_KEY` is active — the profile page then displayed the raw hash. Fixed to store `null` (consistent with `createUser`), which tells `rowToUser` to return `null` for the email field until it's decrypted from the encrypted column.
- **E2EE content in email body**: Added a base64 ciphertext safety-net regex in `sendEmailNotificationIfOffline`. If a preview string looks like raw ciphertext (no whitespace, only base64 chars, length > 20) and `isEncrypted` wasn't already set, the flag is forced to `true` so the template shows `[Encrypted message — open Cortex to read]` instead of the ciphertext.
- **Email notification UI layout**: Toggle buttons for Mentions, Replies, and Calendar Reminders were rendered inline with the label. Restructured to label → button → description stacking, matching all other notification rows in Profile Settings.

---

## [2.53.3] - 2026-06-15

### Fixed

- **Calendar timezone bug**: The calendar was using `toISOString()` to determine today's date, which returns UTC. For users in EDT (UTC-4), this caused the wrong day to be highlighted as "today" after 8 PM local time, the "TODAY" button to jump to tomorrow, and the agenda view to drop today's remaining events. Fixed by computing the local date via `getFullYear()`/`getMonth()`/`getDate()` on the `Date` object, added as a shared `toLocalDateStr()` helper in `calendarUtils.js`.
- **Server reminder scheduler**: Same UTC bug in `database-sqlite.js` `getUpcomingTimedEvents()` — after 8 PM the SQL lower bound advanced to tomorrow, silently skipping reminder checks for any same-day events still in the future.

---


## [2.53.2] - 2026-06-12

### Fixed

- **Reaction picker on mobile**: Emoji row is now a single horizontally scrollable strip instead of wrapping and getting clipped. Swipe left/right to browse all reactions; emoji buttons are larger on mobile for easier tapping.
- **Quote jumps to original message**: Clicking the `↩ Name: text` parent quote above a reply now smoothly scrolls the message list to the original ping and briefly highlights it in amber so it's easy to spot.

---

## [2.53.1] - 2026-06-12

### Fixed

- **Wave header cleanup**: Removed participant/ping count stats line and the Wave Toolbar row (playback, collapse/expand toggle, mark all read). Playback and Mark All Read moved into the `⋮` menu; collapse/expand all were already there.

---

## [2.53.0] - 2026-06-12

### Added

#### Dense Discord-Style Chat UI
The main wave view has been overhauled to match the compact, grouped layout familiar from Discord and Slack.

**Message grouping**: Consecutive pings from the same author within a 5-minute window suppress the repeated avatar and name header. Only the first ping in a run shows the full header (avatar + display name + timestamp). Subsequent pings in the group show only a subtle hover timestamp in the left column, keeping the timeline clean.

**Flat chronological list**: WaveView switched from nested inline children to a flat `all_messages` list. Replies to non-threaded pings appear inline with a compact `↩ Name: quote…` parent reference above the content. Replies to threaded pings are excluded from the main timeline and only appear in the Thread Panel, preserving thread isolation.

**Hover action pill**: Message actions (react, reply, collapse, more) appear in an absolutely-positioned pill on hover rather than always taking up space in the layout.

**Read receipts inline**: The `✓N` read count is folded into the left-column hover timestamp for grouped messages, and shown inline in the header row for the first message in a group — no longer occupying its own line.

#### `/gif` Inline Search
Type `/gif` anywhere in the composer to open a live GIF picker above the textarea:
- Trending GIFs load immediately when `/gif` is typed
- Continue typing (e.g. `/gif cats`) to search with a 350ms debounce
- Click any GIF to replace the `/gif …` text with the embedded GIF HTML
- Press `Escape` to dismiss without selecting
- The GIF modal under `⋮` remains available as an alternative

#### Composer ⋮ Attach Menu
The `+` toolbar has been replaced with a single `⋮` button that opens a flat dropdown containing all attachment options: GIF (opens modal), Upload Image, Take Photo, Attach File, Record Audio, Record Video, Share Plex. The `⋮` and Send buttons now sit inline with the textarea in a single row — the separate button row below the input is gone.

#### WaveList ⋮ Menu
The four header buttons in the wave list (⚙ Manage Categories, 👻 Ghost Protocol, 📦 Show Archived, + New Wave) are consolidated into a single `⋮` dropdown. The button tints orange when Ghost Protocol is active so the mode remains visually apparent.

### Changed

- **Composer padding**: Outer wrapper reduced from `16px 20px` to `6px 10px`; overall input area is noticeably more compact
- **Placeholder text**: All composer instances now read `Shift+Enter for new line, @ to mention` — removed the "Type a ping…" prefix from MessageComposer, WaveView, and FocusView
- **Privacy icons**: Simplified to `●` (encrypted: private, crew, verse-wide) and `○` (public) for a cleaner wave list

### Fixed

- Thread reply count and thread entry link now work correctly in the flat list (previously lost because flat-list items have no `children` array)
- Thread Panel now applies message grouping (was showing a full avatar header on every reply)
- WaveList `⋮` button and privacy icon alignment corrected

---

## [2.52.1] - 2026-06-09

### Fixed

- **GIFs not rendering in E2EE waves**: When a user selected a GIF, its CDN URL (e.g. `https://media.tenor.com/…gif`) was appended to the composer as plain text. For non-encrypted waves, the server's `detectAndEmbedMedia` converts CDN URLs matching known GIF hosts into `<img>` tags before storage, so GIFs displayed correctly. Encrypted content bypasses that processing entirely — the server stores the raw ciphertext — so after client-side decryption the URL came back as plain text. The client-side embed detector (`detectEmbedUrls`) only recognises Tenor/GIPHY page URLs (e.g. `tenor.com/view/…`), not CDN media URLs, so the GIF was silently rendered as a plain-text URL. Fixed by wrapping the selected GIF URL in an `<img>` tag on the client before it is appended to the composer (and therefore before encryption). Non-E2EE waves are unaffected: `sanitizeMessage` preserves `<img>` tags with their `src` attributes, and `detectAndEmbedMedia` no longer finds a bare CDN URL to convert, so the stored HTML is equivalent to what was produced before. Changes: `WaveView.jsx`, `FocusView.jsx`, `ThreadPanel.jsx`.

---

## [2.51.0] - 2026-05-20

### Added

#### Incoming Webhooks (Discord-compatible)
Wave creators can now create incoming webhook URLs that accept posts from any service that supports Discord webhooks — GitHub, Grafana, Datadog, Uptime Kuma, and hundreds of other tools work out of the box with no code changes.

**How it works:**
- Each incoming webhook is a unique URL in the form `/api/webhooks/discord/{id}/{token}`
- The endpoint is fully Discord-compatible: services that POST `{ content, username, embeds }` to a Discord webhook URL will work identically when pointed at Cortex
- Discord `embeds` are converted to formatted HTML: title (optionally linked), description, fields, and footer are rendered inline in the ping
- The `username` field in the payload overrides the webhook's configured sender name for that message
- Pings appear with the webhook's name as the sender (backed by a hidden bot entry, same pattern as wave posting tokens)
- Up to 10 incoming webhooks per wave; each has its own URL so sources can be revoked individually

**Management UI:**
- INCOMING WEBHOOKS section in Wave Settings (wave creator only), below POSTING TOKENS
- Create: enter a name → the full URL is shown once (copy-and-dismiss, never stored in plaintext again)
- Delete: removes the webhook and its backing bot entry; any service still posting to the old URL gets a 401

**API endpoints:**
- `GET /api/webhooks/discord/:id/:token` — Discord-compatible info response (used by services to verify the webhook)
- `POST /api/webhooks/discord/:id/:token` — accept Discord-format payload; returns 204 No Content on success
- `GET /api/waves/:id/incoming-webhooks` — list webhooks for a wave (creator only)
- `POST /api/waves/:id/incoming-webhooks` — create webhook, returns `{ webhook, url }` (URL shown once)
- `DELETE /api/incoming-webhooks/:id` — delete webhook (creator or admin)

**Database:** New `incoming_webhooks` table (`id, token, wave_id, name, bot_id, created_by, created_at, last_used_at`) with cascade delete on wave removal. Migration runs automatically on server start.

---

## [2.50.1] - 2026-05-19

### Fixed

- **Images and file attachments not rendering in E2EE waves**: The server's `detectAndEmbedMedia` converts upload paths and `[file:...]` markers to embedded HTML before storing messages, but encrypted content bypasses this processing and is stored as ciphertext. After client-side decryption, the original plain-text URL (`/uploads/messages/...`) or file marker (`[file:name:size]/path`) was passed directly to `MessageWithEmbeds` with no further processing, causing images to appear as raw path text and files to appear as raw markers. Fixed by adding equivalent embed detection to `displayContent` in `MessageWithEmbeds.jsx`: bare `/uploads/messages/` image paths are converted to `<img>` thumbnails, and raw `[file:...]` markers are converted to styled download cards. The existing absolutize step then prefixes them with `BASE_URL` as normal.

---

## [2.50.0] - 2026-05-15

### Added

#### "This session only" login option
A new **This session only** option in the SESSION DURATION dropdown lets users log in from a shared device without leaving a persistent token behind. When selected:

- The JWT is stored in `sessionStorage` instead of `localStorage` — it is automatically cleared when the tab or browser closes
- The server is sent a 24-hour TTL (same as the previous default)
- The user's saved duration preference is not updated, so their next login on their own device defaults to 7 days as usual

The default session duration has been changed from 24 hours to **7 days** to reduce friction for users on personal devices.

Session-only state is preserved through the full auth lifecycle: silent renewal (`/auth/renew`), session refresh (`/auth/refresh`), and grace-period re-auth (`/auth/reauth`) all check `storage.isSessionOnly()` and continue storing tokens in `sessionStorage`. MFA logins also carry the session-only choice through the challenge flow via `pendingSessionOnlyRef`.

### Fixed

- **Session-only stale user state**: after a session-only login, closing and reopening the browser would show a broken app state (amber circle, no errors) instead of the login screen. The JWT was correctly cleared from `sessionStorage` on close, but `setUser()` always writes to `localStorage` — so the user object survived. On next open: `token = null`, `user = stale data` → the app rendered the authenticated shell without a valid session. Fixed by clearing stale user/session data from `localStorage` in `AuthProvider`'s init `useEffect` when no token is present.

#### E2EE "Until my session expires" unlock duration
The E2EE passphrase unlock modal now defaults to **Until my session expires**, which reads the JWT expiry claim and sets a matching `localStorage` TTL. E2EE stays unlocked across app restarts and page reloads for as long as the login session is valid — no re-entry needed unless the session actually expires. When the session expires and the user logs in again, E2EE re-locks automatically.

---

## [2.49.0] - 2026-05-14

### Changed

#### Electron — web redirect instead of bundled assets
Electron now loads the configured server URL (`https://cortex.farhold.com` by default, or a custom URL saved in `~/.config/Cortex/server-url.txt`) directly in the BrowserWindow, the same way any browser would. Previously the app bundled the React assets and served them via `electron-serve` under an `app://` protocol, requiring a new installer for every UI change and causing media and link handling issues.

- External links (`target="_blank"`, `window.open()`) now open in the OS default browser via `shell.openExternal()` instead of inside the Electron WebView
- YouTube, TikTok, and other embedded media now play correctly
- UI updates are live on next app launch without reinstalling — same behaviour as the mobile app
- CORS bridging (`onBeforeSendHeaders` / `onHeadersReceived` hacks for `app://-`) removed
- `electron-serve` dependency removed
- `?server=` query parameter approach removed; server URL resolution now uses `window.location.origin` directly

#### Capacitor — `server.url` made explicit
`capacitor.config.ts` now explicitly sets `server.url: 'https://cortex.farhold.com'`, making the web-redirect behaviour intentional and documented. Previously this was implicit (relying on a setting baked into older APK builds). Fresh builds now consistently load from the live server.

#### `constants.js` — simplified server URL resolution
Removed the Electron `?server=` query-param special case. Both Electron and Capacitor now load the server URL directly, so `window.location.origin` is the authoritative source. The `localStorage` override is retained for web users on self-hosted instances.

---

## [2.48.1] - 2026-05-13

### Fixed

- **E2EE message edit bug**: editing a message in an encrypted wave showed `[unable to decrypt]` after save. The edit path was sending plaintext to the server while the database retained the `encrypted = 1` flag with a stale nonce, making the stored ciphertext unreadable. Fix spans three layers: the client re-encrypts the edited content before sending (`encryptPing`), the server accepts `encrypted`, `nonce`, and `keyVersion` fields on `PUT /api/pings/:id`, and the database skips `sanitizeMessage`/`detectAndEmbedMedia` for ciphertext payloads.

- **Emoji autocomplete closing-colon bug**: typing a full `:shortcode:` with a closing colon and pressing Enter inserted the wrong (default) emoji instead of the intended one. The closing colon was matching the partial-shortcode pattern with an empty search string, resetting the picker to index 0. Fix: the onChange handler now checks for a completed `/:name:$/` pattern before the partial pattern. Known shortcodes are auto-inserted inline immediately on the closing colon; unknown shortcodes close the picker silently.

---

## [2.48.0] - 2026-05-12

### Added

#### Inline Emoji Autocomplete (`:shortcode:`)
Typing `:` followed by letters in the message composer opens an autocomplete picker filtered by emoji name. Arrow keys navigate the list (with auto-scroll to keep the highlighted item visible), Enter or Tab inserts the emoji character, and Escape dismisses. Clicking a row also works. Selecting an option inserts the actual Unicode character so it renders correctly everywhere including push notifications.

Any `:shortcode:` patterns left in the message are resolved to Unicode on send as a fallback for fast typists.

826 emoji are included across all major categories: smileys & emotion, people & body, hearts, animals & nature, food & drink, activities & sports, travel & places, objects, symbols, and weather. Aliases are supported (`:+1:` → 👍, `:-1:` → 👎, `:shrug:` → 🤷, `:facepalm:` → 🤦, `:lol:` → 😆, `:boba:` → 🧋, etc.). Search ranks prefix matches above substring matches.

#### Support Ticket Submission from Login Screen
Users who cannot log in can submit a support ticket directly from the login screen without an account. A **Having trouble?** collapsible toggle consolidates Forgot password, Clear all data, and Report an issue into a single section, keeping the login page clean.

The ticket form captures an optional handle (`@handle`) and/or email alongside the issue description. Tickets are stored in a new `support_tickets` SQLite table, rate-limited to 5 per hour per IP.

If `SUPPORT_POSTING_TOKEN` (preferred) or `SUPPORT_BOT_KEY` is set alongside `SUPPORT_WAVE_ID`, a bot notification is posted to the configured wave. Wave participants receive a `wave_activity` notification.

#### Support Tickets Admin Panel
A new **Support Tickets** section in Profile Settings → Admin lists all submitted tickets, filterable by open / resolved / all. Admins can resolve or reopen individual tickets; resolved tickets show the resolver's handle and timestamp.

New endpoints:
- `POST /api/support/ticket` — public, unauthenticated, rate-limited (5/hr)
- `GET /api/admin/support/tickets?status=open|resolved|all` — admin only
- `PATCH /api/admin/support/tickets/:id/resolve` — admin only
- `PATCH /api/admin/support/tickets/:id/reopen` — admin only

### Changed

- **Bot API key prefix** renamed from `fh_bot_` → `bot_` for new keys. Existing `fh_bot_` and `cx_bot_` keys continue to work without changes.
- Support wave notifications now prefer `SUPPORT_POSTING_TOKEN` (wave-scoped posting token, no bot setup required) over `SUPPORT_BOT_KEY`. Both are still supported.

### Fixed

- Support ticket wave notification was not calling `createPingNotifications`, so wave participants received no notification when a ticket arrived.
- `support_tickets` DB migration used `this.tableExists()` which does not exist — changed to the standard `sqlite_master` query pattern used by all other migrations.
- Support ticket bot post used `authorId: null`, violating the `NOT NULL` constraint on `pings.author_id`.

---

## [2.47.11] - 2026-04-30

### Added

#### Support Ticket Submission from Login Screen
Users who cannot log in can now submit a support ticket directly from the login screen without needing an account. A "Still having trouble? Report an issue" link appears below the "Clear all data" button; clicking it expands an inline form with an optional email field and a required message field.

Tickets are submitted to the public `POST /api/support/ticket` endpoint (rate-limited to 5 per hour per IP). If `SUPPORT_WAVE_ID` is set in the server environment, a bot notification is posted to that wave with the ticket ID, email (if provided), and message content. Tickets are stored in the new `support_tickets` SQLite table.

#### Support Tickets Admin Panel
A new **Support Tickets** panel in the admin section of Profile Settings lists all submitted tickets filterable by status (open / resolved / all). Admins can resolve or reopen individual tickets. Resolved tickets display the resolver's handle and resolution timestamp.

- `POST /api/support/ticket` — public, unauthenticated, rate-limited (5/hr)
- `GET /api/admin/support/tickets?status=open|resolved|all` — admin only
- `PATCH /api/admin/support/tickets/:id/resolve` — admin only
- `PATCH /api/admin/support/tickets/:id/reopen` — admin only

---

## [2.47.10] - 2026-05-07

### Added

#### In-App Notification Bell Decrypts Encrypted Message Previews
The notification bell now shows the actual decrypted message content for notifications from E2EE-encrypted waves, rather than the "Encrypted message — open Cortex to read" sentinel.

When the bell is opened, any notification with an encrypted preview fetches the ping via the new `GET /api/pings/:id` endpoint and decrypts it client-side using `e2ee.decryptPing` (the same path used to render messages in the wave view). The decrypted text is cached in component state for the session. If the wave key is not available (e.g. key redistribution hasn't completed), the fallback sentinel is shown.

Push notifications remain obfuscated — the server has no decryption keys and sends "Encrypted message in [Wave] — tap to read" for OS-level notifications.

### Fixed

- `decryptedPreviews` state was defined in `NotificationBell` but referenced inside the separate `NotificationDropdown` child component without being passed as a prop, causing a `ReferenceError` crash when the bell was opened
- The decrypt effect was using `res.ok` / `res.json()` patterns from raw `fetch()` against `fetchAPI`, which already returns parsed JSON and throws on errors — `!res.ok` always evaluated to `true` (undefined is falsy), silently aborting every decryption attempt

---

## [2.47.9] - 2026-05-07

### Fixed

#### @everyone Notifications Now Delivered
`@everyone` in a message was already rendered client-side as a broadcast mention, but the server's `createPingNotifications` function only looked up individual handles via `findUserByMention` — `everyone` resolved to nothing and no notifications were sent.

Fixed by handling `@everyone` as a special case before the per-handle loop: when detected, all wave participants (excluding the author) receive a `direct_mention` notification with title "X mentioned everyone in Y". Individual `@handle` mentions in the same message still work and are skipped if the user was already notified via `@everyone`.

The client-side mention autocomplete now shows `@everyone` as a pinned first option (with a distinct amber `@` avatar and "notify all participants" subtitle) whenever the picker is open or the search matches "everyone".

#### Encrypted Notification Text Improved
The push notification body for messages from encrypted waves previously showed only `in Wave Title` or `from Author` — vague and easy to mistake for a system message. All three notification types now read:
- `direct_mention` / `reply`: `Encrypted message in [Wave] — tap to read`
- `wave_activity`: `Encrypted message from [Author] — tap to read`

The in-app notification bell sentinel text changed from the raw `[E2E encrypted]` tag to the friendlier `Encrypted message — open Cortex to read`, still rendered in teal monospace.

---

## [2.47.8] - 2026-05-05

### Fixed

#### Encrypted Wave Notifications No Longer Expose Ciphertext
Notifications from E2EE-encrypted waves previously stored the raw ciphertext blob as the notification preview, making the in-app notification bell show an unreadable base64 string (e.g. `"eyJpdiI6IjF0c3pHV1d..."`).

The server now detects whether a ping is encrypted (`ping.encrypted || ping.nonce`) at the top of `createPingNotifications` and substitutes `[E2E encrypted]` as the preview for all notification types (direct_mention, reply, wave_activity). This value is stored in the notifications table and broadcast over WebSocket.

The notification bell renders the sentinel value in teal monospace (`[E2E encrypted]`) rather than quoting it like a message excerpt, making it clear the content exists but requires opening Cortex to read.

Push notification bodies were already correct (they omitted the preview for encrypted pings); this fix closes the gap for in-app notifications.

#### macOS Window Not Movable
The Electron desktop app on macOS could not be dragged to move the window. The `titleBarStyle: 'hiddenInset'` option was configured but no `-webkit-app-region: drag` CSS was ever wired up, leaving no drag handle.

Fixed by:
- Making the app header the primary drag zone (`-webkit-app-region: drag`) with left padding (`88px`) to clear the inset traffic lights
- Marking the nav buttons div and right-side controls div as `no-drag` to keep all interactive elements clickable
- Adding a flex-grow spacer at the end of the tab bar as a secondary drag zone
- Setting `trafficLightPosition: { x: 16, y: 14 }` in `BrowserWindow` options so traffic lights sit centered in the header

---

## [2.47.7] - 2026-04-30

### Added

#### Full Wave Encryption Migration
Wave creators can now encrypt an entire wave — all historical messages and all future messages — in one operation from Wave Settings.

Previously, "Enable Encryption" only set up the wave key and encrypted new messages going forward. Existing plaintext messages remained readable as ciphertext was never written for them.

The updated flow:
1. Wave creator opens Wave Settings → Encryption → Enable Encryption (E2EE)
2. After confirmation, the client generates a wave key and distributes it to all participants who have E2EE configured (same as before)
3. The client then iterates all existing unencrypted messages in batches of 50, encrypting each with the wave key and writing the ciphertext back to the server via `POST /api/waves/:id/encrypt-pings`
4. A live progress indicator shows "Encrypting messages... X / Total" with a progress bar while batches run
5. The modal is locked (close, cancel, and save buttons disabled) during the operation to prevent accidental interruption
6. On completion the wave reloads fully encrypted

The button label, icon, and subtext update in real time: ⏳ "Setting up encryption keys..." during key distribution, then ⏳ "Encrypting messages... N / Total" during the batch loop. If an error occurs mid-migration the error is shown and the user can retry.

The server-side batch infrastructure (`GET /api/waves/:id/unencrypted-pings`, `POST /api/waves/:id/encrypt-pings`, `encryptLegacyWaveBatch` in the E2EE context) was already in place from v2.47.4; this release wires it into the UI.

---

## [2.47.6] - 2026-04-29

### Fixed

#### Wave Key Redistribution — Multiple Reliability Fixes
Several issues preventing reliable automatic wave key redistribution after an E2EE key reset.

**`wave_key_request` broadcast used wrong type (actual root cause):** The `POST /api/waves/:id/key-request` endpoint called `db.getWaveParticipants()` which returns objects `{id, name, avatar, ...}`, but iterated them as raw user ID strings. `broadcastToUser(participantObject)` called `clients.has(object)` which never matched any string key in the clients map, so the `wave_key_request` WebSocket event was silently dropped for every live granter. The on-login catch-up (`auth_success`) sends directly via `ws.send()` bypassing this path — which is why a browser refresh always worked. Fixed by extracting `participant.id` in the loop.

**Stale closure in WS handler:** `handleWSMessage` in MainApp captured `e2ee` via closure at creation time, so `e2ee.isUnlocked` could be stale when key-related WS events arrived. Fixed by updating `e2eeRef.current = e2ee` synchronously during render (not via `useEffect`) so the WS handler always reads current E2EE state.

**`grantWaveKey` only checked in-memory cache:** If the granting participant hadn't visited the encrypted wave in the current session, the wave key wasn't in cache and the grant was silently abandoned. Fixed by calling `getWaveKey(waveId)` (which fetches from the server if not cached) instead of only checking the in-memory map.

**`decryptPing` never triggered redistribution:** When rendering encrypted messages, `decryptPing` went through the versioned `/keys/all` path and never called `getWaveKey`, so a 404 (no key for user) never fired `requestWaveKey`. Fixed by falling through to `getWaveKey` when the versioned fetch returns no matching key.

**`invalidateWaveKey` left versioned cache entries:** Only the plain `waveId` cache key was cleared on `wave_key_granted`, leaving `${waveId}:${keyVersion}` entries stale. Fixed to clear all entries for the wave.

**On-login catch-up for both sides:** Server now replays missed events in both directions on WS authentication — pending `wave_key_request` events to granters who were offline, and `wave_key_granted` events to requesters who may have missed the original notification.

**`wave_key_granted` always triggers reload:** Previously only reloaded the wave if the user was currently viewing it. Now always increments the reload trigger so the wave re-decrypts as soon as it's displayed.

---

## [2.47.5] - 2026-04-29

### Added

#### Wave Encryption Controls
Two new ways to enable E2EE at the wave and server level, completing the path back to fully encrypted content.

**Wave-level — Enable Encryption in Wave Settings:**
The "Encryption" section in Wave Settings now shows an **Enable Encryption** button for unencrypted waves (wave creator only, E2EE must be unlocked). Clicking it generates a wave key, distributes it to all current participants who have E2EE set up, and marks the wave as encrypted. New messages in the wave are encrypted immediately. Participants without E2EE set up will receive the key automatically via the redistribution system (v2.47.4) once they set up their encryption. The existing "Decrypt Wave" button is unchanged — it's shown in the same section when the wave is already encrypted.

**Server-level — `FORCE_WAVE_ENCRYPTION` env var:**
When `FORCE_WAVE_ENCRYPTION=true` is set on the server, all new waves are created encrypted. The flag is broadcast to clients via the `auth_success` WebSocket payload (`forceWaveEncryption: true`). Clients that have E2EE unlocked automatically generate and send key distribution when creating a wave. Clients without E2EE unlocked create the wave encrypted but without keys — the redistribution system delivers keys once E2EE is set up.

---

## [2.47.4] - 2026-04-29

### Added

#### Wave Key Redistribution
Users who reset their E2EE keys (e.g. via the new self-service reset in v2.47.3) previously lost access to all encrypted wave content permanently. Wave key redistribution solves this: when a participant can't decrypt a wave, the app silently requests a copy of the wave key from other participants, who re-encrypt it using the requester's new public key.

**How it works:**
- When `getWaveKey` returns a 404 (encrypted wave, no key for this user), it automatically fires `POST /api/waves/:id/key-request`. This creates a `wave_key_requests` record and broadcasts a `wave_key_request` WebSocket event to all other wave participants.
- Any participant who is online and has the wave key cached receives the event and silently calls `POST /api/waves/:id/key-grant` with the re-encrypted wave key — no user interaction required.
- The server stores the new key for the requester and sends a `wave_key_granted` WebSocket event back to them.
- On `wave_key_granted`, the client invalidates the wave key cache and reloads the wave, making previously unreadable content visible again.

**New database table:** `wave_key_requests` — tracks pending redistribution requests with requester's public key and grant status.

**New endpoints:**
- `POST /api/waves/:id/key-request` — create or refresh a key request (requester must be a wave participant with E2EE set up but no wave key)
- `POST /api/waves/:id/key-grant` — fulfill a pending request (granter must be a different wave participant)

---

## [2.47.3] - 2026-04-29

### Fixed

#### E2EE Lockout After Password Reset
Users who reset their login password via email were permanently stuck at an "Unlock Encryption" screen because their E2EE private key is encrypted with their old password. The previous UX asked them to enter their old (forgotten) password or a recovery key — a dead end for most users.

**New behavior:** When auto-unlock fails because the login password doesn't match the E2EE passphrase, users now see a simple "Encryption Locked" screen with two options:
- **Reset Encryption Keys** — wipes their E2EE keys server-side, logs them out, and re-establishes fresh E2EE on next login using their current password. Warning shown: "Some content may be temporarily unreadable."
- **Log Out** — returns to the login screen where they can also use the password reset flow.

The old complex "enter your previous password / recovery key" modal is now only shown for page refreshes and PWA reopens where the user simply needs to re-enter their current passphrase.

**New endpoint:** `POST /api/e2ee/keys/reset` (authenticated, self-service) — deletes the user's own `user_encryption_keys`, `user_recovery_keys`, and `wave_encryption_keys` rows. No admin role required. Complements the existing admin-only `POST /api/admin/users/:id/reset-encryption`.

---

## [2.47.2] - 2026-04-15

### Fixed

#### Bot Posts Not Notifying Bot Owner
The bot owner was never receiving wave activity notifications from their own bot's posts. `createPingNotifications` uses `req.bot.owner_user_id` as the author ID (required for the FK constraint in the notifications table), and the author-exclusion check (`participant.id === author.id`) was silently dropping the owner from all notification paths — mentions, replies, and wave activity. Since the bot owner is not truly the author, bot posts now skip the author-exclusion check so all wave participants (including the owner) receive notifications normally.

#### Bot/Webhook Details Blank Screen in Admin Panel
Clicking "Details" on any bot in the Admin Panel rendered a blank screen with `Uncaught ReferenceError: BotDetailsModal is not defined`. `BotDetailsModal` was extracted to its own file (`src/components/admin/BotDetailsModal.jsx`) but `BotsAdminPanel.jsx` was never updated to import it — only a stale unused lazy import remained in `CortexApp.jsx`. Fixed by adding the import directly in `BotsAdminPanel.jsx` and removing the dead import from `CortexApp.jsx`.

#### Electron: Uploaded Images and Media Not Displayed
Images embedded in messages (`/uploads/messages/…`), file attachment links (`/uploads/files/…`), and audio/video messages (`/api/media/…`) failed to load in the Electron app with `ERR_FILE_NOT_FOUND`. The server stores relative URL paths in the database; web browsers resolve these against the current origin (the server), but Electron serves the React bundle from `app://` so relative paths resolved to the local filesystem. Fixed in `MessageWithEmbeds.jsx` by rewriting `src` and `href` attributes that start with `/uploads/` or `/api/media/` to absolute URLs using `BASE_URL` before injecting HTML. Fixed in `Message.jsx` by passing audio/video `media_url` through a `resolveMediaUrl` helper that prepends `BASE_URL` to any relative path. Avatar images were already handled correctly in `SimpleComponents.jsx`.

#### Wave Posting Tokens Not Visible in Admin Panel
Admins had no visibility into wave posting tokens — they could only be seen and managed by the wave creator in wave settings. Added a "Wave Posting Tokens" section to the Bots & Webhooks admin panel showing all tokens server-wide with: token name, which wave it posts to, owner handle, creation date, and last-used date. Admins can now revoke any token. Added server endpoints `GET /api/admin/posting-tokens` and `DELETE /api/admin/posting-tokens/:id` (admin-only). Note: tokens are locked to their wave server-side — the posting endpoint uses `tokenRow.wave_id` from the database and ignores any wave override in the request body.

#### Bot List Now Shows Wave Names
The bot list in the admin panel previously showed only a numeric wave count (`Waves: 2`). The `getAllBots` query now joins the waves table and returns `wave_titles` via `GROUP_CONCAT`, so the bot list shows the actual wave names.

#### GlowText Not Defined in Admin Components
`BotDetailsModal.jsx` and `AdminReportsPanel.jsx` used `GlowText` without importing it, causing `Uncaught ReferenceError: GlowText is not defined` when those panels rendered. Both files already imported from `SimpleComponents.jsx` — `GlowText` was simply missing from the destructure.

---

## [2.47.1] - 2026-04-15

### Fixed

#### Bot Posts Not Generating Notifications
Wave participants received no in-app or push notifications when a bot posted via either posting method:

- **`POST /api/bot/ping`** (system bot API key): `createPingNotifications` was never called. The endpoint broadcast the message via WebSocket so connected clients saw it in real time, but no notification records were created and no push notifications fired for mentions, replies, or wave activity.
- **`POST /api/post/:token`** (wave posting tokens): `createPingNotifications` was already called correctly, but the `new_ping` WebSocket broadcast was missing — only the legacy `new_droplet` and `new_message` event names were sent.

Both endpoints now behave consistently with regular user messages: full notification pipeline (in-app, push, mentions, replies, wave activity) fires on every bot post.

---

## [2.47.0] - 2026-04-13

### Added

#### Calendar (v2.47.0)
Full calendar feature with event scheduling, reminders, and external calendar integration.

**Events**
- Personal, wave-scoped, and server-wide events (server scope requires moderator+)
- Categories: General, Birthday, Holiday, Community — each with a distinct color
- Optional start/end times, location, description
- Recurring events: Weekly, Bi-weekly, Monthly, Yearly — expanded dynamically from anchor date
- Recurrence end date: required for weekly/bi-weekly/monthly; optional for yearly (indefinite if omitted, capped at 2 years in range queries)
- iCal RRULE includes `UNTIL=` when end date is set; Google Calendar URL pre-fills correctly
- RSVP support: Going / Maybe / Decline with attendee list

**Calendar Views**
- Month grid (CSS grid, 7 columns) with colored dot indicators per event
- Day panel slides up when selecting a date in month view
- Agenda view: chronological list grouped by month with time, location, RSVP counts

**External Calendar Integration**
- `.ics` download (RFC 5545 iCal) per event — compatible with Apple Calendar and Outlook
- Google Calendar "Add to Calendar" URL per event
- Personal iCal webcal feed (`webcal://…/api/calendar/feed/<token>.ics`) — subscribable by any calendar app

**Reminders**
- Server-side reminder job checks every 5 minutes with ±2.5 min tolerance
- Windows: 1 day before, 1 hour before, 30 minutes before, 15 minutes before
- Sends push notifications and in-app WebSocket `calendar_reminder` events
- Idempotent: `event_reminder_sent` table with unique `(event_id, user_id, window)` prevents duplicates across restarts

**Navigation**
- Contacts and Crews tabs merged into a single "People" nav item (tabbed)
- Calendar added as 5th nav item in both desktop toolbar and mobile bottom nav
- Bottom nav badge for People = pending contact requests + pending crew invitations

**Database** (v2.47.0 migration)
- Extended `events` table with: `event_time`, `event_end_time`, `location`, `category`, `scope`, `wave_id`, `recurrence` (text), `recurrence_end_date`, `rsvp_enabled`
- New tables: `event_rsvp`, `event_reminder_sent`, `calendar_feed_tokens`

---

## [2.46.10] - 2026-04-10

### Fixed

#### Posting Token POST Always Returns 500
`POST /api/post/:token` always returned `{"error": "Failed to post message"}` regardless of token or content validity. The endpoint called `sanitizeContent(content)` which does not exist — only `sanitizeInput` and `sanitizeMessage` are defined in server.js. This threw a `ReferenceError` that was caught by the endpoint's try/catch and returned as a 500. Fixed by changing the call to `sanitizeMessage(content)`.

---

## [2.46.9] - 2026-04-09

### Added

#### Wave ID Visible in Posting Tokens Section
Wave creators can now see and copy their wave's ID directly from the Wave Settings → Posting Tokens section. The wave ID is required when making bot API calls (`POST /api/bot/ping` body: `{ waveId, content }`), but was previously only discoverable by inspecting network requests or the database. A compact row showing the full wave ID with a one-click Copy button now appears at the top of the Posting Tokens section, visible only to the wave creator.

---

## [2.46.8] - 2026-04-09

### Fixed

#### Wave Creator Token Permission Error
Wave creators were blocked from creating bot tokens on their own waves with the error "Only the wave creator can manage tokens". The server was checking `wave.created_by` (snake_case) but `db.getWave()` → `rowToWave()` returns camelCase properties — so the field was `wave.createdBy`. The comparison always evaluated to `undefined !== userId` → `true`, blocking all token creation regardless of who the creator was. Fixed by updating all server-side `wave.created_by` checks to `wave.createdBy` (7 occurrences: bot token GET/POST/DELETE, and E2EE enable/migrate endpoints).

#### Admin Panel Bots Black Screen
Clicking "Create Bot" in the Bots & Webhooks admin panel caused a black screen. `BotsAdminPanel.jsx` referenced `<GlowText>` in the create modal and the API key modal but did not import it from `SimpleComponents.jsx`, causing a React render error. Fixed by adding `GlowText` to the import.

---

## [2.46.7] - 2026-04-09

### Changed

- Removed `10m` test session duration from server `SESSION_DURATIONS`, login form, and session expiry modal — testing complete.

---

## [2.46.6] - 2026-04-09

### Fixed

#### UI Reset on Silent Token Renewal
After a successful silent renewal, the app briefly reset — the wave list re-fetched, the active wave reloaded, and any scroll position was lost. Two separate causes:

1. **`fetchAPI` instability** — `token` was in `fetchAPI`'s `useCallback` dep array. Every renewal created a new `fetchAPI` reference, which caused every component with `fetchAPI` in its `useEffect` deps to re-run its data-fetch effect, reloading all content.

2. **Redundant `/auth/me` call** — `setToken(newToken)` triggered `useEffect([token])` in `AuthProvider`, which called `/auth/me` and then `setUser()`. This was a wasted round-trip: the renewal response already contains fresh user data, which `autoRenewSession` had already applied via `setUser(data.user)`. The extra `setUser()` caused another context update, triggering a second wave of re-renders.

**Fix (`useAPI.js`):** `token` moved out of `fetchAPI`'s dep array. Instead a `tokenRef` (`useEffect` + `useRef`) tracks the latest token. `fetchAPI`'s reference is now stable across renewals. The stale-401 detection (v2.46.5) continues to work because `requestToken` is still captured from the ref at call time and compared against `storage.getToken()`.

**Fix (`AuthProvider.jsx`):** Added `tokenJustRenewedRef`. `autoRenewSession` sets the flag before calling `setToken`; `useEffect([token])` checks it on entry and exits early (skipping `/auth/me` and `setUser`) when the token change came from a renewal.

---

## [2.46.5] - 2026-04-09

### Fixed

#### Hard Logout on Stale 401 After Token Renewal
After a successful silent renewal, in-flight API requests that were sent with the old token (wave polling, WebSocket reconnects, etc.) could arrive at the server after the old token was revoked. These returned a 401 with `"Session revoked"` — not `TOKEN_EXPIRED` — so `useAPI.js` called `logout()` immediately, hard-logging the user out despite the client already holding a valid new token. This was the primary cause of users being logged out right after a successful silent renewal.

**Fix (`useAPI.js`):** At the start of each `fetchAPI` call the current token is captured as `requestToken`. On any 401 response, if `requestToken !== storage.getToken()`, the token was rotated during the request's flight — the 401 is stale and is dropped silently (the component receives the error but no logout is triggered). If the tokens match, the 401 is genuine and the existing handling applies (`TOKEN_EXPIRED` → grace period overlay, anything else → logout).

---

## [2.46.4] - 2026-04-09

### Fixed

#### Grace Period Disproportionate for Short Session Durations
The re-authentication grace period was hardcoded at 1 hour on both client and server. For short sessions (e.g. a 10-minute test token) this produced a grace period six times longer than the session itself, making the grace period meaningless as a security boundary. Conversely, in any scenario where the grace window was never triggered correctly (e.g. due to the jti collision bug), users were hard-logged-out with no overlay.

**Fix:** Grace period is now `min(1 hour, original session duration)`, derived from the token's `iat` and `exp` claims — available on both sides without any additional data. A 10-minute session gets a 10-minute grace period; 24h and longer sessions retain the 1-hour cap. Client (`AuthProvider.jsx`) and server (`reauth` endpoint) use the same formula, keeping them in sync.

---

## [2.46.3] - 2026-04-09

### Fixed

#### Instant Logout After Login When Session Duration Is Within the Warning Window
Logging in with a short session duration (such as the `2m` test duration) caused an immediate logout. The root cause was a collision between the new login token and the token produced by an auto-renewal that fired before the first second elapsed.

**Root cause:** The proportional warning window is capped at a minimum of 5 minutes. A 2-minute session is therefore immediately inside the warning window the moment it is issued, so `autoRenewSession` fires within milliseconds of login. `jwt.sign` timestamps at second precision — if the renewal request arrives within the same second as the login, the signed payload (`userId`, `handle`, `iat`, `exp`) is byte-for-byte identical, producing the same JWT string. The renewal endpoint revokes the old token and then issues the "new" token — which is the same string. The client's token is now revoked. Every subsequent API request returns 401, logging the user out immediately.

The same collision can occur between any two operations (two concurrent auto-renewals, login + renewal, etc.) that produce tokens within the same second.

**Fix (`server.js`):** Added a `jti: crypto.randomUUID()` claim to every `jwt.sign` call (registration, login, refresh, silent renewal, grace-period reauth, MFA completion). A random UUID in the payload guarantees a unique token string regardless of when within a second the token is issued, eliminating the collision entirely.

**Fix (`server.js` — renewal order):** The silent renewal endpoint previously revoked the old token before sending the response. If the network dropped after the server logged "silently renewed" but before the client received the new token, the client was left holding a revoked token — causing a hard logout on the next request or on startup. The revocation now happens after `res.json()` is called, so if the response is lost in transit the old token remains valid and the client can retry or enter the grace-period re-auth overlay instead of being hard-logged-out.

**Fix (`AuthProvider.jsx`):** Added `isAutoRenewingRef` (`useRef`) as a synchronous in-flight guard alongside the existing `isAutoRenewing` state. The state guard was async — multiple callers (expiry interval, `visibilitychange`, `focus`) could all pass before a state update propagated. The ref is checked and set synchronously before any async work, preventing concurrent renewal calls. `isAutoRenewing` state is retained for the UI (suppressing the expiry warning modal) but removed from `autoRenewSession`'s `useCallback` deps and the expiry effect's dependency array, preventing the interval and listeners from tearing down on every renewal cycle.

---

## [2.46.2] - 2026-04-09

### Fixed

#### Double Password Entry When E2EE Unlock Coincides with Grace-Period Session Expiry
If a user's session expired while they were away and their E2EE passphrase also needed re-entry (e.g. after a page reload or PWA reopen), they were prompted for their password twice in succession — once in the E2EE `PassphraseUnlockModal` and again immediately after in the `SessionExpiryModal`. The two passwords are almost always identical (the E2EE passphrase defaults to the login password), making the double prompt purely redundant friction.

**Fix (`E2EEAuthenticatedApp.jsx`):** When the `PassphraseUnlockModal` `onUnlock` callback completes successfully and `sessionExpired` is true, `reauth` is called concurrently with the same passphrase. If it succeeds, the grace-period re-auth is handled silently and `sessionExpired` is cleared before `SessionExpiryModal` ever renders. If it fails (passphrase differs from login password — an edge case), the `SessionExpiryModal` remains as the fallback with no change in behaviour.

---

## [2.46.1] - 2026-04-09

### Fixed

#### Electron Blank Screen with Spinner on Startup (Auth Check Timeout)
After extended use — particularly when the Electron app had been running for ~24 hours and a silent session renewal had occurred — the app could become stuck on a blank screen showing only a partial loading spinner with nothing in the console. Force-reloading the renderer did not resolve it; clearing app data was the only recovery.

**Root cause:** The `/auth/me` fetch in `AuthProvider.jsx` had no timeout and no `AbortController`. If the fetch hung indefinitely (no response, no rejection) — which can happen in Electron after sleep/wake cycles or a transient network stall — `loading` remained `true` permanently, rendering only `<LoadingSpinner />`. A hanging fetch never rejects, so no console warnings were produced, making the issue difficult to diagnose.

**Fix (`AuthProvider.jsx`):**
- Added a 10-second `AbortController` timeout to the startup `/auth/me` fetch.
- On timeout: logs a warning, retains cached session data (avoids a spurious logout on a slow/stale network), and sets `loading = false` so the app renders normally.
- Added a `useEffect` cleanup function that cancels the in-flight request if the token changes (e.g. mid-flight during auto-renew) or the component unmounts, preventing stale-closure races between concurrent auth checks.

---

## [2.46.0] - 2026-04-08

### Changed

#### Session UX — Auto-Renewal, Grace Period, and Proportional Warning Window
Three improvements that eliminate unexpected logouts for active users while preserving security for inactive sessions.

**Proportional warning window** (was hardcoded 5 minutes)
The session expiry modal now appears at 10% of the remaining session duration, capped between 5 minutes and 24 hours. A 24-hour session warns at ~2.4h; a 7-day session warns at ~16.8h; a 30-day session warns at 24h (cap). Implemented via `getWarningMs(token)` in `AuthProvider.jsx` using the JWT `iat`/`exp` claims; `getTokenIssuedAt()` added to `storage.js`.

**Silent auto-renewal for active users**
When a user is visible in the warning window, `AuthProvider` silently calls `POST /api/auth/renew` (new endpoint — no password required). If it succeeds, the token is swapped out in the background and no modal is shown. The warning modal appears only if the auto-renewal is not in progress. Renewal is rate-limited to one attempt per 5 minutes per client; the server preserves the original session duration (`exp - iat`).

**Grace period re-authentication** (was immediate logout)
When a session expires — whether detected locally or by a server `TOKEN_EXPIRED` response — the app now shows a "Session Expired" overlay instead of logging the user out. The user can enter their password and pick a new duration to continue exactly where they were. Powered by `POST /api/auth/reauth` (new endpoint), which accepts tokens expired within the last hour. If the grace window has also passed, a hard logout occurs with a clear message.

**`SessionExpiryModal` unified**
The single modal now handles both states: *expiring* (amber, countdown, extend) and *expired* (orange, no countdown, continue). Duration dropdown pre-fills from the user's last-used preference in both cases.

**Files changed:** `server/server.js` (+2 endpoints), `AuthProvider.jsx`, `SessionExpiryModal.jsx`, `E2EEAuthenticatedApp.jsx`, `storage.js`, `messages.js`

---

## [2.45.2] - 2026-04-07

### Fixed

#### Session Duration Preference Not Persisted After Logout
Users who selected a 7-day or 30-day session at login found the dropdown reset to "24 hours" on every subsequent login, causing unexpected daily logouts.

- **Root cause (v2.44.0 regression):** Before v2.44.0, `JWT_EXPIRES_IN=7d` in the server config overrode all session requests — everyone accidentally received 7-day tokens regardless of what the dropdown said. v2.44.0 correctly honoured the user's selection, but the login form always initialised with `'24h'` and `removeSessionStart()` cleared the stored duration on logout. Users who never changed the dropdown kept requesting 24-hour tokens.
- **Fix (`storage.js`):** `removeSessionStart()` no longer deletes `farhold_session_duration`. The value now persists across logouts as a user preference.
- **Fix (`LoginScreen.jsx`):** `sessionDuration` state initialises from `storage.getSessionDuration()` instead of the hardcoded `'24h'`. Returning users see their last-used duration pre-selected; first-time users still default to 24 hours.

---

## [2.45.1] - 2026-04-03

### Fixed

#### Easter Overlay Rendering on Linux
The Easter holiday overlay (`PastelOverlay.jsx`) used color emoji codepoints that are unavailable system-wide on Linux — rendered as Japanese symbol fallback glyphs in all browsers (Firefox, Chrome) and in the Electron app.

- **Root cause:** Color emoji require a dedicated emoji font (e.g. Noto Color Emoji) which is not present on all Linux systems. The overlay was using `0x1F95A` (egg), `0x1F98B` (butterfly), and `0x1F338` (cherry blossom) — all color emoji.
- **Fix:** Replaced all three with monochrome Unicode dingbats from the Zapf Dingbats block, which are covered by standard system fonts:
  - `egg` → ❀ `0x2740` white florette
  - `flower` → ✿ `0x273F` black florette
  - `butterfly` → ❋ `0x274B` heavy eight teardrop-spoked asterisk

---

## [2.45.0] - 2026-04-02

### Changed

#### Electron — Bundled Full App (no longer a remote wrapper)
The Electron desktop app previously loaded the entire UI from the remote server URL, making it functionally a Chromium window pointed at `https://cortex.farhold.com`. The built React bundle is now bundled with the installer and served locally via the `app://` protocol.

- `electron-builder.yml`: `dist/**/*` added to packaged files so the built client is included in every installer
- `electron/main.js`: Registers `app://` protocol via `electron-serve` at module level (before `app.whenReady()` — required by Electron's `protocol.registerSchemesAsPrivileged` timing); production now loads `app://-/?server=<url>` instead of `mainWindow.loadURL(serverUrl)`. The configured API server URL is passed as a query parameter so `constants.js` can read it synchronously.
- `electron/main.js`: Paired `onBeforeSendHeaders` + `onHeadersReceived` session hooks bridge CORS between `app://-` and the remote API server — outgoing `Origin: app://-` is swapped to the real server URL so OPTIONS preflight requests pass, then `Access-Control-Allow-Origin` in the response is swapped back to `app://-` so the browser's check passes.
- `electron/main.js`: `clear-cache-and-reload` IPC handler reloads `app://-/?server=<url>` (with fresh server param) instead of `reloadIgnoringCache()`.
- `LoginScreen.jsx`: Electron server-change now calls `electronAPI.clearCacheAndReload()` via IPC instead of `window.location.replace(url)`, keeping the window on `app://-`.
- `constants.js`: Reads `?server=` query param first (Electron), falls back to `localStorage` (web/Capacitor). No async IPC required.
- Migration path preserved: on first run after upgrade, `farhold_server_url` from `localStorage` is picked up and saved to the Electron config file, then a local reload is triggered with the corrected server param.

#### Capacitor — Tightened Navigation Whitelist
`allowNavigation` changed from `['*']` to `['cortex.farhold.com']`. The Capacitor apps have always served assets locally from `dist/`; the wildcard was a leftover from an earlier architecture.

### Infrastructure

#### Android Release Signing
`android/app/build.gradle` now reads signing credentials from `android/key.properties` (gitignored). Release builds are automatically signed with the production keystore, producing installable APKs without a manual `jarsigner` step. `key.properties` added to `android/.gitignore`.

---

## [2.44.1] - 2026-04-01

### Fixed

#### Suppress While Viewing Preference Not Respected
When a user set **Suppress While Viewing = Disabled**, push notification popups were still suppressed while the app was open and visible.

- **Root cause:** The service worker (`sw.js`) unconditionally skipped showing the push popup whenever any client window was visible (`visibilityState === 'visible'`), with no knowledge of the user's preference.
- **Fix:** `sendPushNotification` in `server.js` now looks up the recipient's `suppressWhileFocused` preference and includes it in the push payload. The service worker reads `data.suppressWhileFocused` and only suppresses the popup when suppression is enabled (default `true`) **and** the app is visible. Users with suppression disabled always receive the popup regardless of app visibility.
- SW cache version bumped to `v2.12.1` to force browser update.

#### Reaction Notification Preference Buttons Had No Effect
Clicking Always / App Closed / Never for reaction notifications in notification settings appeared to save but had no effect on subsequent notifications.

- **Root cause:** Two separate default preference objects existed in `server.js` (`DEFAULT_NOTIFICATION_PREFS` for the GET/PUT endpoints, `DEFAULT_NOTIF_PREFS` for `shouldCreateNotification`). The first was missing the `reactions` key entirely, and the PUT handler had no validation block for it, so reaction preference updates were silently discarded.
- **Fix:** Added `reactions: 'always'` to `DEFAULT_NOTIFICATION_PREFS` and added the `reactions` field to the PUT `/api/notifications/preferences` validation block.

#### Suppress While Viewing Not Clearing When App Is Minimized
Users who had Suppress While Viewing enabled were missing notifications when the app was minimized or backgrounded but still had a wave open.

- **Root cause:** `WaveView` sent a `viewing_wave` WebSocket message on mount/unmount but had no listener for the browser's `visibilitychange` event — so the server's viewing state was never cleared when the window was minimized.
- **Fix:** Added a `visibilitychange` event listener in `WaveView.jsx` that sends `viewing_wave: { waveId: null }` when `document.hidden` is true and restores the correct wave ID when the app becomes visible again.

---

## [2.44.0] - 2026-03-31

### Fixed

#### TDZ Crash on Every Wave (merge artifact)
Every wave load crashed with `ReferenceError: can't access lexical declaration before initialization` after merging v2.44.0 to develop/qa.

- **Root cause:** The GitHub 3-way merge of `feat/v2.44.0 → develop` (PR #365) produced a duplicate click-outside `useEffect` in `WaveView.jsx`. The original bad copy (placed before the `showModMenu` useState declaration) survived alongside the correctly-relocated one, leaving `showModMenu` in the temporal dead zone when its dependency array was evaluated by the minified production bundle.
- **Fix:** Removed the duplicate; only the `useEffect` placed after the `showModMenu` declaration remains (`WaveView.jsx`)

#### Message Menu Stays Open When Opening Another Message's Menu
Opening one message's ⋮ menu and then clicking another message's ⋮ button left both menus open simultaneously.

- **Root cause:** Each `Message` component has independent local state. `stopPropagation` on the second message's button blocked the first message's document-level click listener, so the first menu never knew to close.
- **Fix:** Dispatch a `cortex:message-menu-open` custom DOM event (detail = message ID) when any message menu or reaction picker opens. Every `Message` instance listens and closes its own menus when the signal comes from a different ID.

#### Message Menu Items Not Clickable
Clicking ⋮ opened the menu but menu items could not be clicked.

- **Root cause:** A `position: fixed; inset: 0; z-index: 99` overlay used for outside-click detection was creating a CSS stacking context (via ancestor `transform`/`will-change`) that painted above the menu items despite their higher z-index.
- **Fix:** Removed the overlay; `handleMessageClick` now closes any open menu when the user clicks the message container (outside the menu, which stops its own propagation).

#### Long Display Names Push Action Buttons Off Screen
A user with a long display name caused the inline reply/react/⋮ buttons to be pushed entirely off screen.

- Added `minWidth: 0` and `overflow: hidden` to the author info container in `Message.jsx`
- Added `overflow: hidden; text-overflow: ellipsis; white-space: nowrap` to the sender name span
- Added `flex-shrink: 0` to the actions container so it never gets compressed

#### Reaction Picker Vertical Column in Thread Panel / Narrow Views
The reaction picker rendered as a vertical column (one emoji per row) instead of a horizontal row.

- **Root cause:** `maxWidth: 220px` was narrower than the natural width of 11 emoji buttons (~330px), forcing each onto its own row via `flex-wrap`.
- **Fix:** Changed to `width: max-content` so the picker sizes to exactly one row; `flex-wrap` retained as a safety net for very narrow viewports.

#### Random Logout Despite "Keep Me Logged In"
Users were being logged out after 7 days regardless of selecting a 30-day session at login.

- **Root cause:** `JWT_EXPIRES_IN=7d` in `.env` was unconditionally overriding all user-selected durations in `getSessionDuration()` — a developer override that was never intended to affect production sessions
- **Fix:** `getSessionDuration()` now honours the user's requested duration first; `JWT_EXPIRES_IN` env var is now only the fallback default when no duration is specified

#### Dropdown Menus Not Dismissing on Outside Click
Three-dot menus (wave header, per-message actions, moderation) and the reaction picker stayed open indefinitely after clicking — multiple could be open simultaneously, only dismissed by navigating away or refreshing.

- Added `useEffect` click-outside handler in `WaveView.jsx` for wave header menu and participant moderation menu
- Added `useEffect` click-outside handler in `Message.jsx` for per-message action menu and reaction picker
- Added `stopPropagation` on moderation dropdown and reaction picker so clicks inside don't immediately close them via the handler

#### Members Panel Has No Close Control
The participants panel opened from the three-dot "Members" menu had no way to collapse it short of navigating away or refreshing.

- Added a ✕ close button in the participants panel header in `WaveView.jsx`

#### Mention Autocomplete Ignores Display Name
Typing `@` in the composer only matched users by handle; display name search silently failed.

- **Root cause:** `getWaveParticipants()` returns `name` (not `displayName` or `display_name`), but `getMentionableUsers()` in `MessageComposer.jsx` only checked `u.displayName || u.display_name` — `u.name` was never in the chain, so all participant display names fell through to handle-only matching
- **Fix:** Added `u.name` to the display name fallback chain in `getMentionableUsers()`

---

## [2.43.0] - 2026-03-26

### Added

#### Wave Posting Tokens
Self-service per-wave posting tokens allow wave creators to generate API keys scoped to a single wave, enabling bots and scripts to post messages without a user account or server admin involvement.

- New `wave_tokens` DB table: `id, wave_id, created_by, name, token_hash, bot_id, created_at, last_used_at`
- Each token gets a backing bot entry (`bot-token-{uuid}`) so posts render under the token's custom name with existing bot message styling (`[Bot] Name`)
- Backing bot is automatically deleted when the token is revoked
- **Endpoints:**
  - `GET /api/waves/:id/tokens` — list tokens with metadata (wave creator only)
  - `POST /api/waves/:id/tokens` — create token (max 10 per wave), returns plaintext once
  - `DELETE /api/waves/:id/tokens/:tokenId` — revoke token and its backing bot
  - `POST /api/post/:token` — post `{ content }` authenticated by token alone (no user session), rate-limited by `botLimiter`
- **UI** — "Posting Tokens" section in Wave Settings (creator only): token list with name/created/last-used, amber one-time reveal banner with Copy button, inline creation form, Revoke button per token

#### Wave Members Visible to All Participants
All wave participants can now see who else is in a wave — previously the participants panel was only reachable via Wave Settings (creator-gated).

- Added "Members (N)" entry to the three-dot wave menu in `WaveView.jsx`
- Visible to all participants, not gated by `waveData.can_edit`
- Clicking opens the existing participants panel (`setShowParticipants(true)`)

### Fixed

#### Push Notification Content Preview
Push notifications previously showed "New ping from @user" with no message content or wave context.

- `direct_mention` push: body is now `WaveName: preview text` (encrypted falls back to `in WaveName`)
- `reply` push: body is now `WaveName: preview text` (encrypted falls back to `in WaveName`)
- `wave_activity` push: body is now `DisplayName: preview text` (hidden waves stay generic; encrypted falls back to `from DisplayName`)

#### Privacy Badge Always Showing "Private"
The wave header privacy badge always displayed "Private" regardless of the wave's actual privacy level.

- **Root cause:** The tab system (v2.35.0) stored only `{ id, waveId, title }` — no `privacy` field. `selectedWave` was reconstructed missing `privacy`, so `PrivacyBadge` fell back to `PRIVACY_LEVELS.private`
- **Fix:** `MainApp.jsx` now stores `privacy` in the tab object at creation, includes it in `selectedWave` derivation, and syncs it on wave list updates

---

## [2.42.0] - 2026-03-18

### Added

#### Auto-Focus Message Composer
The message composer now automatically focuses when a wave opens, a thread opens, or a reply is initiated — desktop only (skipped on mobile/touch to avoid unwanted keyboard pop-up).

### Changed

#### Nomenclature Cleanup (droplet → ping, ripple → burst)
Completed a full rename across all layers of the codebase to align with the v2.0 terminology guide.

- **Phase 1** — Database layer: column/method renames, migration script
- **Phase 2** — Server core: `createDroplet`, `getDroplet`, etc. → `createMessage`, `getMessage`, etc.
- **Phase 3** — Client: all `droplet`/`ripple` references updated
- **Phase 4** — `ripple` → `burst` across server and client
- **Phase 5** — Migration tool updated
- Zero breaking changes to the public API; WebSocket event names kept for compatibility

---

## [2.41.0] - 2026-03-16

### Added

#### Reaction Notifications
- In-app and push notifications when someone reacts to your message
- Shows who reacted, which emoji, and in which wave
- New `reaction` notification type in notification bell (♡ icon, pink accent)
- Configurable in profile notification settings (always / app closed / never)
- Self-reactions and reaction removals do not trigger notifications
- Added `reactions: 'always'` to default notification preferences
- Added `reaction` to `shouldCreateNotification` preference key map

#### Scroll-to-Ping Navigation
- Added `?around=` query parameter to `GET /api/waves/:id`
- Loads 50 messages centered on a target ping instead of the most recent 50
- Notification clicks now correctly navigate to older messages behind the "load more" blocker
- Search result clicks now correctly navigate to older messages behind the "load more" blocker
- Infinite loop protection via `scrollToAroundAttemptedRef` (gives up if ping not found after one reload)

### Fixed

#### Notification Click Navigation
- Fixed notification clicks not scrolling to the target message
- Root cause: API returned `dropletId` field but client expected `pingId`
- Fixed service worker `navigate-to-wave` postMessage sending wrong field name (`dropletId` → `pingId`)

### Changed

#### Notification Nomenclature Cleanup
- `createNotification()` parameter and return field: `dropletId` → `pingId`
- `getNotifications()` return field: `dropletId` → `pingId`
- `getPendingNotifications()` return field: `dropletId` → `pingId`
- `markNotificationsReadByDroplet()` → `markNotificationsReadByPing()`
- `createDropletNotifications()` → `createPingNotifications()`
- Wave activity notification title: "New droplet in" → "New message in"

#### Holiday Date Adjustments
- Valentine's Day: trimmed from 4 days to 3 (Feb 13–15)
- St Patrick's Day: trimmed from 4 days to 3 (Mar 16–18)

## [2.36.0] - 2026-03-05

### Added

#### Wave Topics
- Waves can now have a topic (up to 300 characters) set by the wave creator
- Topic is displayed in the wave header (italic, below the title) and in the wave list
- Click-to-edit inline editing for wave creators; shows "+ Set topic" hint for empty topics
- Database migration adds `topic` column to waves table
- `PUT /api/waves/:id` accepts `topic` field alongside existing `title`

#### Unread Count Badges on Wave Tabs
- Non-active wave tabs now show an amber notification badge with unread count
- Badges use the existing `waveNotifications` state (same data as wave list badges)
- Only shown on inactive tabs; active tab (being viewed) never shows a badge

#### Pending Sent Crew Invitations
- New panel in Crews view showing all pending invitations sent by the current user
- Displays invited user avatar, name, crew name, and sent date
- Cancel button to revoke pending invitations
- Expandable list if more than 3 pending invitations
- New endpoint: `GET /api/groups/invitations/sent` (aliased to `/api/crews/invitations/sent`)

#### Shared MessageComposer Component
- Extracted reusable `MessageComposer` component from WaveView's inline composer
- Includes textarea with @mention picker, GIF/photo/file/media buttons, and send button
- Used in both WaveView (full toolbar) and FocusView (compact mode with @mentions)
- FocusView now has @mention support (previously only had bare textarea + emoji picker)
- Parent components handle encryption and uploads; MessageComposer returns plaintext

### Fixed

#### Display Preferences Theme Hint
- Moved theme hint text ("Click Customize to create themes...") into the theme selector description area
- Removed redundant hint div at the bottom of the Display Preferences section

#### Profile Waves Hidden from Wave List
- Profile waves no longer leak into the main wave list via the participation cache path
- Added `is_profile_wave` filter to the final SELECT queries in `getWavesForUser()` and `getWavesForUserMinimal()`
- Profile waves remain accessible from user profile pages

#### Push Auto-Resubscribe After Server Cleanup
- New endpoint: `GET /api/push/status` returns whether the server has active push subscriptions for the user
- On app startup, after the existing push setup, the client checks subscription health with the server
- If the server has no subscription (e.g., after DB cleanup), the client silently re-subscribes
- Prevents silent notification loss when subscriptions are cleaned up server-side

---

## [Unreleased]

### Changed

#### Notification Polling & Targeted Push

Push notification delivery has been rearchitected to fix unreliable delivery caused by per-user debouncing that silently dropped notifications within a 5-minute window.

- **Targeted push for mentions and replies** — `direct_mention` and `reply` notifications now send an immediate push notification to offline users (bypassing the debounce), while marking online users as delivered via WebSocket
- **No push for wave_activity** — General wave activity notifications no longer trigger push; they are caught by the new client-side polling routine instead
- **Notification polling sync** — New `NotificationSync` client utility polls `GET /api/notifications/pending` every 30 seconds, showing local browser `Notification()` popups for missed messages only when the tab is hidden
- **Visibility-aware suppression** — When the user switches back to the app tab, polling refreshes the notification bell and wave badges but does not show popup notifications
- **WebSocket reconnect awareness** — After a WebSocket reconnect, the sync polls after a 2-second delay to catch anything missed during the disconnect
- **Read-message cleanup** — `getPendingNotifications()` automatically marks notifications as read if the user already read the underlying message, preventing stale notifications from surfacing
- **Delivery tracking via `push_sent`** — The previously unused `push_sent` column on the `notifications` table is now the delivery-tracking flag: `1` means the notification was delivered (via WS, push, or polling)
- **Removed blanket push on droplet creation** — Droplet creation and legacy message endpoints now use `broadcastToWave()` (WebSocket only) instead of `broadcastToWaveWithPush()`, since push delivery is handled per-notification-type in `createDropletNotifications()`
- **Relaxed NotificationBell polling** — Self-polling interval increased from 60s to 120s since the sync routine now handles freshness; the `refreshTrigger` prop still forces immediate reloads

**New server methods:**
- `db.getPendingNotifications(userId)` — Cleans stale read notifications, returns pending undelivered notifications with actor/wave info (limit 50)
- `db.markNotificationsPushSent(notificationIds)` — Batch marks notification IDs as delivered

**New endpoint:**
- `GET /api/notifications/pending` — Returns and marks as delivered all pending notifications for the authenticated user

**New client file:**
- `client/src/utils/notification-sync.js` — `NotificationSync` class with 30s polling, visibility handling, WS reconnect hook, and local notification display

---

## [2.35.0] - 2026-02-27

### Added

#### macOS & iOS Build Targets Restored

- **macOS Electron build** — Restored `mac:` section in `electron-builder.yml` with DMG and ZIP targets for both x64 and arm64 architectures, hardened runtime, dark mode support, and code signing entitlements
- **macOS entitlements** — Added `electron/entitlements.mac.plist` with JIT, unsigned executable memory, and network client entitlements required for Electron on macOS
- **Build script** — Added `electron:build:mac` npm script for one-command macOS builds

#### Tabbed Waves

Users can now open multiple waves simultaneously as tabs, enabling quick switching between active conversations without navigating back to the list.

- **Tab bar** — Horizontal scrollable tab bar appears on desktop when tabs are open, with active tab highlighted in amber and close button on each tab
- **Background tabs** — Ctrl+click or middle-click a wave in the list to open it in a background tab without switching focus
- **Tab limit** — Maximum 10 simultaneous tabs; toast error shown when limit reached
- **Duplicate prevention** — Clicking an already-open wave switches to its existing tab instead of opening a duplicate
- **Tab close** — Close button (×) on each tab; closing active tab activates the adjacent tab
- **Wave deletion** — WebSocket handler auto-closes tabs when their wave is deleted or user is removed
- **Tab title sync** — Tab titles update automatically when wave data changes
- **Mobile behavior** — Tab bar hidden on mobile; back button closes the current tab (functionally identical to previous behavior)
- **Keyboard shortcuts** — Standard browser Ctrl+click / Cmd+click for background tabs

#### Collapsible Wave List Sidebar

The wave list sidebar on desktop can now be collapsed to maximize content space when focused on a conversation.

- **Toggle button** — A narrow clickable strip between the sidebar and content area with directional arrow indicator
- **Keyboard shortcut** — `Ctrl+B` (Windows/Linux) or `Cmd+B` (macOS) toggles the sidebar
- **Smooth animation** — Sidebar transitions between 300px and 0px over 300ms with CSS transitions
- **Mobile unaffected** — Collapse behavior is desktop-only; mobile layout remains unchanged
- **No persistence** — Sidebar resets to expanded on page reload (stateless for v1)

### Changed

- **Version bumped to 2.35.0** — Updated `server/package.json`, `client/package.json`, and `client/src/config/constants.js`
- **State architecture** — Replaced single `selectedWave` state with `openTabs` array and `activeTabId`; `selectedWave` derived for backward compatibility
- **ErrorBoundary key** — Uses `activeTab.id` instead of `selectedWave.id` for proper remounting on tab switch
- **WaveList sizing** — Removed hardcoded desktop width/minWidth/borderRight from WaveList root; parent wrapper now controls dimensions

---

## [2.33.1] - 2026-02-27

### Added

#### Right-Click Context Menus (Electron)

The Electron desktop app now has full right-click context menu support via `electron-context-menu`.

- **Copy/Cut/Paste/Select All** — Standard text editing actions in all text fields and content areas
- **Spell check suggestions** — Misspelled words show correction suggestions in the context menu (spellcheck explicitly enabled in webPreferences)
- **Image actions** — Right-click images to Save Image As, Copy Image, or Copy Image Address
- **Inspect Element** — Available in development mode only (hidden in production builds)
- **Look Up Selection** — macOS-only dictionary lookup for selected text
- **Search with Google** — Search selected text via Google

### Changed

- **Version bumped to 2.33.1** — Updated `server/package.json`, `client/package.json`, and `client/src/config/constants.js`

---

## [2.33.0] - 2026-02-26

### Added

#### General File Attachment Support

Users can now share PDFs, documents, ZIPs, spreadsheets, and other non-executable files in messages — not just images.

- **File upload endpoint** — New `POST /api/uploads/file` accepts any non-executable file up to 25MB; files stored in `uploads/files/` with sanitized filenames (`[a-zA-Z0-9._-]` only, truncated to 100 chars)
- **Executable blocklist** — Dangerous file types (`.exe`, `.bat`, `.cmd`, `.msi`, `.scr`, `.vbs`, `.ps1`, `.sh`, `.dll`, etc.) are rejected server-side with a clear error message
- **File marker protocol** — Client inserts `[file:FILENAME:SIZE]URL` marker into message text; server's `detectAndEmbedMedia` converts it into a styled `<a class="file-attachment">` tag with `data-filename`, `data-size`, and `download` attributes
- **Download cards** — `MessageWithEmbeds` transforms file-attachment anchors into visual cards with file-type icons (📕 PDF, 📊 spreadsheet, 📦 archive, 💻 code, etc.), filename with ellipsis overflow, formatted size, and download arrow
- **Attach button** — New 📎 button in the compose area alongside existing photo/GIF buttons; opens a file picker that accepts all file types
- **Universal drag-and-drop** — Compose area now accepts any file type via drag-and-drop (images still route through the existing image upload pipeline)
- **Collapsed message indicator** — File attachments trigger the content-collapse affordance with a 📎 icon in the collapsed preview
- **Storage directory** — `uploads/files/` directory auto-created on server and storage init

### Changed

- **Version bumped to 2.33.0** — Updated `server/package.json`, `client/package.json`, and `client/src/config/constants.js`

### Security

- Filename sanitized to `[a-zA-Z0-9._-]` on server before storage
- Executable blocklist prevents dangerous file types from being uploaded
- 25MB size limit on file uploads
- `download` attribute on `<a>` tags prompts download instead of navigation
- `sanitize-html` configured to allow only specific `<a>` attributes (`class`, `data-filename`, `data-size`, `download`)

---

## [2.32.0] - 2026-02-26

### Added

#### Notification Preference System

Complete overhaul of the notification system — preferences now persist, are honored across all delivery paths (in-app, browser, push), and support per-type granularity.

- **Notification preferences persistence** — Added `notification_preferences` column to users table with auto-migration for existing databases; new `updateNotificationPreferences()` database method replaces the broken no-op `saveUsers()` path
- **Per-type preference levels** — Each notification type (direct mentions, replies, wave activity, burst events) supports three levels: `always`, `app_closed` (only when tab is hidden), and `never`
- **Browser notification filtering** — Client-side browser notifications (`new Notification()`) now fire from the server-filtered `notification` WebSocket event instead of the generic `new_message` event, honoring all per-type preferences
- **Suppress while focused** — Browser notifications are suppressed when the user is actively viewing the notification's wave
- **Per-user push throttle** — Configurable push debounce per user (None / 1 min / 5 min / 15 min / 30 min), replacing the global server-side `PUSH_DEBOUNCE_MINUTES` setting
- **Push preference enforcement** — `broadcastToWaveWithPush()` now checks each user's notification preferences before sending push notifications
- **Notification bell "Mark all read"** — Now marks all wave messages as read in addition to notification items, clearing wave unread badges in one click via new `markAllWavesAsRead()` bulk database method
- **Notification bell "Clear all"** — New button dismisses all notification cards and marks everything as read; positioned away from the close button to prevent accidental clicks
- **Dismiss all notifications endpoint** — `DELETE /api/notifications` dismisses all notifications for the authenticated user

#### Push Notification Improvements

- **Push cleanup on logout** — Both client and server clean up push subscriptions when a user logs out, preventing stale subscriptions when switching users on the same browser
- **Clean-slate subscribe** — `subscribeToPush()` always clears any existing browser subscription before creating a new one, preventing conflicts from previous users
- **Silent auto-subscribe** — Auto-subscribe on page load uses `{ silent: true }` mode that skips aggressive recovery strategies (service worker reset, cache clearing, retries)
- **Opt-in push default** — `getPushEnabled()` now defaults to `false` instead of `true`; push notifications require explicit user opt-in
- **Brave browser detection** — Push subscription errors in Brave show specific guidance pointing to `brave://settings/privacy` → "Use Google Services for Push Messaging"
- **Persistent push error display** — Push subscription errors display as a persistent inline message with selectable text below the push button instead of a fleeting 4-second toast
- **Stale Expo token cleanup** — `sendPushNotification()` auto-detects and removes legacy Expo push tokens and invalid web push subscriptions (missing `auth`/`p256dh` keys)

### Changed

- **`rippleEvents` → `burstEvents`** — Renamed all server-side notification preference references from `rippleEvents` to `burstEvents` to align with v2.0.0 terminology
- **Version bumped to 2.32.0** — Updated `server/package.json`, `client/package.json`, and `client/src/config/constants.js`

### Removed

- **Expo push notifications** — Removed `expo-server-sdk` dependency, Expo import/singleton, `POST /api/push/register` and `POST /api/push/unregister` endpoints, and all Expo token classification/sending in `sendPushNotification()`

### Fixed

- **Notification preferences not persisting** — `saveUsers()` was a no-op in SQLite mode; preferences now persist via dedicated `updateNotificationPreferences()` method
- **Burst events preference not saving** — Client sent `burstEvents` but server expected `rippleEvents`; server updated to match client
- **Push notifications ignoring all preferences** — `broadcastToWaveWithPush()` sent push to all participants without any preference checks
- **Browser notifications ignoring per-type preferences** — Client created `new Notification()` from generic WebSocket `new_message` events with no preference awareness; now uses server-filtered `notification` events
- **React stale closure bug** — `handleWSMessage` useCallback captured initial `notifPrefs` (null) and never updated; fixed with `useRef` pattern that always reflects current state
- **Stale Expo tokens causing push errors** — Legacy Expo tokens fell into web push path after Expo removal, failing with missing `auth`/`p256dh` keys; now auto-detected and removed
- **Notification preferences not syncing to MainApp** — Added `onNotifPrefsChange` callback from ProfileSettings to MainApp
- **"Mark all read" not clearing wave badges** — Notification bell's mark-all-read only marked notification items as read; now also marks all wave messages as read via bulk `INSERT INTO ping_read_by`
- **Push subscription conflicts on user switch** — Stale push subscriptions from previous browser sessions caused failures; logout now cleans up subscriptions on both client and server

---

## [2.31.2] - 2026-02-23

### Fixed

- **Android push crash on Android 13+** — Added `POST_NOTIFICATIONS` permission to AndroidManifest.xml; Pixel 7 and other Android 13+ devices require this for FCM registration
- **Web push broken by @capacitor/core** — Changed to dynamic `import()` so @capacitor/core only loads inside Capacitor native shell; static import was creating a `window.Capacitor` stub on web browsers
- **Capacitor detection checks** — All `window.Capacitor` checks now use `.isNativePlatform` to distinguish real native bridge from web stub

## [2.31.1] - 2026-02-23

### Fixed

- **Capacitor plugin proxies crash** — `registerPlugin()` was called at ES module load time before the native bridge was injected into the WebView; now lazily initialized on first function call
- **Version mismatch banner hidden on Android** — Added `env(safe-area-inset-top)` padding so the refresh banner renders below the status bar and is tappable

## [2.31.0] - 2026-02-23

### Added

#### Capacitor Mobile Apps (Android + iOS)

Native Android and iOS mobile apps using Capacitor, following the same remote wrapper pattern as the Electron desktop app. The Capacitor WebView loads `https://cortex.farhold.com` — no bundled web assets.

- **Capacitor project setup** — `@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, `@capacitor/ios` with `capacitor.config.ts` pointing to remote server URL
- **Native push notifications** — FCM (Android) and APNs (iOS) via `@capacitor/push-notifications`; new `capacitor-push.js` client utility handles registration, token management, and notification tap-to-navigate
- **Firebase Admin SDK** — Server-side `firebase-admin` for sending FCM messages; `POST /api/push/fcm/register` and `/unregister` endpoints for token management
- **FCM sending in `sendPushNotification()`** — Three-way subscription classification (Expo / FCM / Web Push); FCM messages include Android notification channel, high priority, and APNs badge/sound config; stale tokens auto-cleaned on `registration-token-not-registered` errors
- **Android notification channel** — `cortex_messages` channel created in `MainActivity.onCreate()` with HIGH importance and Cortex green LED color
- **Capacitor Haptics** — `BottomNav` uses `@capacitor/haptics` for native Taptic Engine / vibration feedback, falling back to Web Vibration API
- **Smart push delegation** — `pwa.js` `subscribeToPush()` and `unsubscribeFromPush()` detect `window.Capacitor` and delegate to native push registration instead of web push
- **iOS push warning hidden in Capacitor** — ProfileSettings iOS web push limitation warning only shows for Safari web app, not Capacitor native
- **Splash screen + status bar** — `@capacitor/splash-screen` with `#050805` background, `@capacitor/status-bar` with dark style matching Firefly theme
- **Build scripts** — `cap:sync`, `cap:open:android`, `cap:open:ios`, `cap:run:android`, `cap:run:ios`, `cap:build:android`, `cap:build:android:aab`

### Changed

- **`.gitignore`** — Added Capacitor build outputs (`android/.gradle/`, `android/app/build/`, `ios/App/Pods/`), Firebase credentials, and platform-specific config files (`google-services.json`, `GoogleService-Info.plist`)
- **`.env.example`** — Added `FIREBASE_SERVICE_ACCOUNT_PATH` documentation with Firebase project setup instructions

## [2.30.1] - 2026-02-22

### Fixed

- **Registration fails with email encryption enabled** — `createUser()` set email to `null` when `EMAIL_ENCRYPTION_KEY` is configured, but production databases had `NOT NULL` + `UNIQUE` constraints on the email column from older schema versions
- **Auto-migration for legacy email constraints** — On startup, detects `NOT NULL` on the email column and recreates the users table with the correct schema; clears plaintext emails for users that already have encrypted email data
- **Email encryption on profile update** — `updateUser()` now properly hashes and encrypts the email when a user changes it (previously wrote plaintext to all email columns)
- **Crew creation membership cache** — `POST /api/groups` now calls `crewMembership.addMember()` after creating the group, so the creator can immediately access the crew via `GET /api/groups/:id`

## [2.30.0] - 2026-02-20

### Added

#### Electron Desktop App

Cortex is now available as a native desktop application for Windows and Linux. The app is a thin wrapper that loads the web UI directly from the server — it stays up-to-date automatically without needing app rebuilds for every release.

- **Remote wrapper architecture** — `electron-serve` loads a minimal redirect page that navigates to `https://cortex.farhold.com`; no Vite build bundled in the app
- **`electron/main.js`** — Main process with BrowserWindow, window state persistence (position/size saved to `userData`), `cortex://` deep link protocol registration, single-instance lock, native notification IPC, and auto-updater scaffolding via `electron-updater`
- **`electron/preload.cjs`** — Context bridge exposing `electronAPI` to renderer: `platform`, `showNotification()`, `getAppVersion()`, `onDeepLink()`, `onUpdateAvailable()`, `onUpdateDownloaded()`
- **Build targets** — Windows (nsis/x64+arm64), Linux (AppImage x64+arm64, deb x64, rpm x64); macOS users can use the PWA
- **`electron-builder.yml`** — Build configuration with GitHub Releases as auto-update provider
- **Electron npm scripts** — `electron:dev`, `electron:build`, `electron:build:win`, `electron:build:linux`
- **Security**: `nodeIntegration: false`, `contextIsolation: true`, `webSecurity: true`
- **Dev mode**: Loads `http://localhost:3000` (Vite dev server with HMR)
- **Frontend deps moved to devDependencies** — `react`, `react-dom`, `livekit-client`, `hls.js`, `@livekit/components-react` no longer bundled in Electron package

### Changed

#### Native App Prep

Pre-integration fixes to make the codebase ready for Electron and Capacitor wrappers without adding any new dependencies.

- **Replaced all `window.location.origin` references** with `BASE_URL` — `CallModal.jsx` (pop-out call URL), `BotDetailsModal.jsx` and `GroupsView.jsx` (webhook display URLs), `AppContent.jsx` (clear-cache redirect)
- **Guarded Service Worker registration** for native apps — `CortexApp.jsx` SW registration skipped when Capacitor or Electron detected; `pwa.js` push subscribe/unsubscribe/reset functions return early on native platforms
- **Hidden pop-out call button** on native apps — `CallModal.jsx` pop-out button only renders when `!isNativeApp`

### Fixed

- **Registration fails with email encryption enabled** — `createUser()` set email to `null` when `EMAIL_ENCRYPTION_KEY` is configured, but production databases with older schema have `NOT NULL` on the email column; now stores empty string for backward compatibility

## [2.30.0] - 2026-02-20

### Added

#### Configurable Server URL

The server URL is now configurable from the login screen, enabling Capacitor/Electron native app wrappers and connecting to any federated Cortex server.

- **Native app detection** — `isNativeApp` export detects Capacitor and Electron environments; defaults to `https://cortex.farhold.com` when running as a native app
- **localStorage-aware URL resolution** — `BASE_URL`, `API_URL`, and `WS_URL` in `constants.js` now read from `localStorage('farhold_server_url')` at module eval time; when no override is set, existing web auto-detect behavior is unchanged
- **"Change Server" UI on login screen** — expandable section between "About this server" and "Clear all data" links; shows current port hostname when a custom URL is set
- **Server connectivity test** — `CONNECT` button tests the target URL via `GET /api/server/info` with a 5-second timeout; warns if unreachable but allows connecting anyway
- **`RESET TO DEFAULT`** — clears the stored URL and returns to auto-detected server
- **Server URL helpers** in `storage.js` — `getServerUrl()`, `setServerUrl()`, `removeServerUrl()`
- **`SERVER` message block** in `messages.js` — all UI strings for the change server feature

### Fixed

- **Share URLs in native apps** — `WaveView` and `FocusView` now use `BASE_URL` instead of `window.location.origin` for share links, so they point to the actual server rather than `capacitor://localhost`
- **Server URL preserved across "Clear all data"** — both `LoginScreen` and `AppContent` `localStorage.clear()` calls now preserve `farhold_server_url`
- **`isProduction` for native apps** — Capacitor on iOS uses `localhost`, which previously triggered dev mode; now `isNativeApp || hostname !== 'localhost'`
- **Version mismatch banner only for upgrades** — `VersionMismatchBanner` now compares semver and only shows when the server version is newer than the client, preventing false "update available" prompts when connecting to a server running an older version

## [2.29.0] - 2026-02-20

### Added

#### Session Expiry Monitoring & Renewal

Proactive JWT session expiry detection with in-app renewal, eliminating silent 403 failures in PWA and long-running browser sessions.

**Server**
- `POST /api/auth/refresh` endpoint — accepts password + optional session duration, validates credentials, revokes old session, issues new JWT with fresh expiry
- `authenticateToken` middleware now differentiates expired vs invalid tokens: returns `401 { code: 'TOKEN_EXPIRED' }` for expired JWTs (previously returned generic 403)

**Client**
- `getTokenExpiry()` utility — decodes JWT `exp` claim from token payload (no signature verification needed)
- `isSessionExpired()` rewritten to use JWT `exp` claim as source of truth; removed PWA bypass that caused silent failures
- `AuthProvider` session monitoring — checks token expiry every 30 seconds and on `visibilitychange`/`focus` events (handles devices waking from sleep); triggers warning 5 minutes before expiry
- `SessionExpiryModal` component — password-based session renewal UI styled like E2EE unlock modal; shows countdown timer, session duration selector (24h/7d/30d), and extend/logout buttons
- `useAPI` handles `TOKEN_EXPIRED` response code — triggers renewal modal instead of immediate logout

### Fixed
- PWA users no longer experience silent session expiry — the `isPWA() return false` bypass in `isSessionExpired()` has been removed since server-side JWTs expire regardless of client type
- API calls returning 403 for expired tokens now correctly return 401, allowing proper client-side handling

---

## [2.28.1] - 2026-02-18

### Added
- **Privacy Policy** (`docs/PRIVACY.md`) — plain-language privacy policy documenting all protections from v2.17.0 through v2.28.0: E2EE, metadata encryption, federation cover traffic, data retention, operator visibility, self-hosting model, and account deletion
- **About Server page** — new Privacy section with bullet-point summary of key protections and link to full policy on GitHub
- **Nginx config** (`landing/nginx.conf`) — reference config for serving landing page at root domain and proxying app at subdomain, with HTTP→HTTPS redirect
- **Deployment guide** (`docs/DEPLOYMENT.md`) — hardened VPS deployment with LUKS disk encryption, SQLCipher database encryption, nginx/SSL, PM2, firewall, and automated GPG-encrypted backups

### Changed
- Marked final Privacy Hardening backlog item complete in `docs/BACKLOG.md`
- **Backlog** — replaced 323-line detailed backlog with clean summary table; all items complete
- **Outstanding Features** — updated completed features through v2.28.1, removed implemented items from roadmap (webhooks, voice/video, screen sharing, bot framework, moderator roles)
- **README** — updated through v2.28.1, fixed demo password, removed 220-line inline changelog, added missing features (privacy hardening, voice/video, media servers, Ghost Protocol, cover traffic, bots, RBAC), updated project structure for modular architecture
- **Landing page** — renamed Farhold to Cortex throughout, updated feature cards (added Voice & Video, Privacy Hardened), expanded privacy section with metadata/Ghost Protocol/Running Dark details, added privacy policy link

### Removed
- Completed version plan files (`docs/PLAN-v1.9.0.md`, `docs/PLAN-v1.10.0.md`, `docs/PLAN-v1.11.0.md`)
- Entire `docs/archive/` directory (11 obsolete v1.x plan files, release notes, and deployment guides)
- Legacy migration scripts (`migrate-v1.2-to-v1.3.js`, `migrate-v1.2-to-v1.3.1.js`, `server/migrate-v1.20-to-v2.0.js`)

---

## [2.28.0] - 2026-02-17

### Added

#### Running Dark — Federation Cover Traffic (Phase 5b Privacy Hardening)

Four complementary traffic analysis resistance mechanisms for federation communications. Even with encrypted participation data (v2.27.0), an observer monitoring network traffic between federated nodes can infer social graph information from traffic patterns. This version addresses timing, volume, frequency, and message size analysis.

**Protocol Version Negotiation**
- Federation identity endpoint (`GET /api/federation/identity`) now returns `protocolVersion: 2` and `capabilities: ['decoy', 'padding']`
- New `createFederationEnvelope(id, type, payload)` helper standardizes all outbound federation message construction with protocol version field
- All 11 federation envelope construction sites refactored to use the helper
- `protocol_version` column added to `federation_nodes` table (migration auto-applied)
- Protocol version captured during handshake and federation request acceptance
- V1 nodes ignore unknown JSON keys — fully backward-compatible

**Message Padding**
- All outbound federation inbox messages padded to fixed-size buckets: 1KB, 4KB, 16KB, 64KB, 256KB
- `padFederationPayload()` adds random Base64 padding in `_pad` field to reach next bucket size
- `stripPadding()` removes padding on receipt before processing
- Federation inbox body parser limit increased to 512KB to accommodate padded messages
- Makes all messages indistinguishable by size at the network level

**Queue Processor Jitter**
- Replaced fixed 30-second `setInterval` with self-rescheduling `setTimeout`
- Processing intervals randomized between 20-40 seconds
- Prevents timing analysis of queue processing patterns

**Decoy Cover Traffic**
- New `FEDERATION_DECOY_ENABLED`, `FEDERATION_DECOY_MIN_INTERVAL_S`, `FEDERATION_DECOY_MAX_INTERVAL_S` environment variables
- Per-node decoy scheduler sends padded `type: 'decoy'` messages at random intervals to V2 federation partners
- Decoy messages are silently discarded by the receiver (no content logging)
- Decoys use the same `/api/federation/inbox` endpoint as real messages — indistinguishable at the network level
- Only sent to V2 nodes (prevents unknown message type warnings on V1 nodes)
- Not queued in `federation_queue` table — ephemeral, not retried
- Decoy targets automatically refreshed on handshake success, node status change, and federation request acceptance

**Admin API**
- `GET /api/admin/federation/status` extended with `protocolVersion`, `v2NodeCount`, and `decoy` stats
- New `POST /api/admin/federation/decoy` endpoint for runtime enable/disable of cover traffic without server restart

**Client UI**
- New "COVER TRAFFIC" section in Federation Admin Panel with "RUNNING DARK" / "EXPOSED" status badge
- Stats display: active targets, decoys sent, last sent timestamp
- Toggle button: "RUN DARK" / "GO VISIBLE"
- Protocol version badges (V1/V2) next to each node in the allied ports list
- Federation Cover Traffic card in Privacy Dashboard showing protection status
- New message strings for all cover traffic UI elements

### Changed
- Federation queue processor now uses randomized 20-40s intervals instead of fixed 30s

---

## [2.27.0] - 2026-02-17

### Added

#### Plausible Deniability — Ghost Protocol (Phase 5 Privacy Hardening)

Two major privacy enhancements: cryptographic participation deniability eliminates plaintext social graph data from the database, and Ghost Protocol adds PIN-protected hidden waves.

#### Part 1: Cryptographic Participation Deniability

Eliminates plaintext `(wave_id, user_id)` tuples from the database so a raw database dump no longer reveals the social graph.

**Cache-Based Authorization (`canAccessWaveFromCache`)**
- Replaced all `db.canAccessWave()` calls (16 call sites) with `canAccessWaveFromCache()` that reads from the in-memory participation cache instead of querying the plaintext `wave_participants` table
- Handles all privacy levels: public, crew/group, cross-server/federated, and private (cache lookup)

**Encrypted Per-User Wave Metadata (`wave_user_metadata` table)**
- New table stores wave metadata (archived, pinned, hidden, lastRead, joinedAt, categoryId) as AES-256-GCM encrypted blobs
- Rows are keyed by HMAC-SHA256 of `waveId|userId` using `WAVE_PARTICIPATION_KEY` — no plaintext user or wave IDs in the table
- In-memory `waveUserMetadata` Map cache loaded on startup from encrypted participation data
- All metadata reads/writes go through the cache, with encrypted persistence to the new table

**Cache-Based Wave Listing**
- Rewrote `getWavesForUser()` and `getWavesForUserMinimal()` to use the participation cache instead of SQL JOINs on `wave_participants`
- Gets user's wave IDs from `participation.getUserWaves()`, fetches wave details via `WHERE w.id IN (...)`, applies metadata from the encrypted cache
- Supports three modes: normal (excludes archived AND hidden), archived-only, hidden-only
- Returns `is_hidden` field for client UI

**Blinded `user_id` in `wave_encryption_keys`**
- Replaced plaintext `user_id` with `user_key_id` = `HMAC-SHA256(userId, WAVE_PARTICIPATION_KEY)` in the `wave_encryption_keys` table
- Updated `createWaveEncryptionKey()` to accept and store `userKeyId`
- Server computes HMAC at lookup time — no plaintext user ID needed for E2EE key retrieval

**Category Assignments Folded into Encrypted Metadata**
- `category_id` now stored in the encrypted `wave_user_metadata` blob
- Eliminates the `wave_category_assignments` table as a source of `(user_id, wave_id)` leaks
- Category reads/writes go through the metadata cache

**Admin Migration Endpoints**
- `POST /api/admin/maintenance/migrate-wave-metadata` — copies existing `wave_participants` metadata into encrypted `wave_user_metadata` table
- `POST /api/admin/maintenance/migrate-wave-key-ids` — computes HMAC `user_key_id` for all existing `wave_encryption_keys` rows
- Plaintext `wave_participants` table kept during v2.27.0 for safety — removal planned for future version

#### Part 2: Hidden Waves — Ghost Protocol

PIN-protected "Go Dark" mode that truly hides waves, not just archives them.

**Server Endpoints**
- `POST /api/waves/:id/hide` — toggle wave hidden status (updates encrypted metadata)
- `POST /api/user/ghost-pin` — set/update Ghost Protocol PIN (SHA-256 hashed client-side before sending)
- `POST /api/user/ghost-verify` — verify PIN, grants 5-minute verification window tracked in-memory
- `GET /api/user/ghost-status` — check if user has a Ghost PIN set
- `GET /api/waves?hidden=true` — returns only hidden waves (requires ghost verification)

**Client UI**
- New `GhostProtocolModal` component — PIN entry/creation modal with SHA-256 client-side hashing, orange accent styling
- Ghost Protocol toggle button in `WaveList` header (ghost emoji icon)
- Header switches to "GHOST PROTOCOL" with orange accent when in ghost mode
- "Go Dark" / "Reveal Signal" menu items in `WaveView` wave settings menu (orange styled)
- Ghost mode state management in `MainApp` (showGhostProtocol, ghostMode, ghostHasPin)

**Push Notification Suppression**
- Hidden waves show generic push notification text: "New activity on the cortex" (no wave title or content)

**Firefly-Themed Messages**
- New `GHOST_PROTOCOL` export in `messages.js` with 15 themed strings
- "Gone dark. Can't find you in the black." / "Signal visible again" / "Wrong codes, try again"

### Changed

- `getWavesForUser()` and `getWavesForUserMinimal()` now accept `participation` parameter for cache-based lookups
- `createWaveEncryptionKey()` now accepts optional `userKeyId` parameter
- Archive endpoint now syncs metadata to encrypted `wave_user_metadata` table
- Pin/category/mark-read operations now sync to encrypted metadata cache
- `wave-participation-crypto.js` extended with metadata cache, HMAC helpers, encrypt/decrypt metadata, migration functions

### Database

**New Table: `wave_user_metadata`**
```sql
CREATE TABLE IF NOT EXISTS wave_user_metadata (
    lookup_key TEXT PRIMARY KEY,       -- HMAC-SHA256(waveId|userId, WAVE_PARTICIPATION_KEY)
    encrypted_data TEXT NOT NULL,      -- AES-256-GCM encrypted JSON
    iv TEXT NOT NULL,
    updated_at INTEGER DEFAULT (strftime('%s', 'now'))
);
```

**Modified Table: `wave_encryption_keys`**
- Added `user_key_id TEXT` column — HMAC-based blind identifier replacing plaintext `user_id`
- New index: `idx_wave_encryption_keys_user_key` on `user_key_id`

### Files Modified (11 files, +846 -113 lines)

| File | Changes |
|------|---------|
| `server/package.json` | Version → 2.27.0 |
| `client/package.json` | Version → 2.27.0 |
| `client/src/config/constants.js` | VERSION → 2.27.0 |
| `client/messages.js` | Add GHOST_PROTOCOL export (15 keys) |
| `server/lib/wave-participation-crypto.js` | Metadata cache, HMAC helpers, encrypt/decrypt, migration functions |
| `server/database-sqlite.js` | New table, column migration, rewritten wave listing, updated key methods |
| `server/server.js` | `canAccessWaveFromCache()`, Ghost Protocol endpoints, migration endpoints, push suppression |
| `server/schema.sql` | `wave_user_metadata` table, `user_key_id` index |
| `client/src/views/MainApp.jsx` | Ghost Protocol state, functions, modal render |
| `client/src/components/waves/WaveList.jsx` | Ghost Protocol button, ghost mode rendering |
| `client/src/components/waves/WaveView.jsx` | Go Dark / Reveal Signal menu items |
| `client/src/components/modals/GhostProtocolModal.jsx` | **NEW** — PIN entry/creation modal |

### What Was NOT Changed

- Plaintext `wave_participants` table kept during v2.27.0 as fallback — removal deferred
- No federation protocol changes — decoy traffic deferred to v2.28.0
- No changes to E2EE key exchange protocol — only storage blinding
- Ghost PIN never stored in plaintext — always SHA-256 hashed client-side

## [2.26.1] - 2026-02-17

### Added

#### Client Version Mismatch Detection

Lightweight mechanism to detect when a user's cached client build is older than the running server version and prompt them to refresh.

- Server includes `serverVersion` in WebSocket `auth_success` response
- Client `useWebSocket` hook exposes `serverVersion` state
- New `VersionMismatchBanner` component (fixed-position amber bar, z-index 9998) shows when client and server versions differ
- "REFRESH" button reloads the page; "✕" button dismisses the banner for the session
- Banner reappears on WebSocket reconnect if versions still differ
- New `VERSION_CHECK` message constant in `messages.js` with Firefly-themed copy
- No new endpoints, polling, or dependencies — piggybacks on existing WS auth flow

**Files changed:** `server/server.js`, `client/src/hooks/useWebSocket.js`, `client/src/components/ui/SimpleComponents.jsx`, `client/src/views/MainApp.jsx`, `client/messages.js`, plus version bumps in `server/package.json`, `client/package.json`, `client/src/config/constants.js`

## [2.26.0] - 2026-02-17

### Added

#### Federation Theming: The Verse

Completes Phase 4 of the nomenclature overhaul by replacing all generic federation terminology with Firefly-themed equivalents across the entire client UI.

**New `messages.js` Export — `FEDERATION` (~55 keys):**
- Panel headings & section labels (`"THE VERSE"`, `"Port Identity"`, `"Allied Ports"`)
- Status badges (`"VERSE CONNECTED"`, `"ENABLED"`, `"AWAITING RESPONSE"`)
- Buttons & actions (`"DOCK"`, `"REQUEST DOCKING"`, `"+ ADD PORT"`, `"ACCEPT"`, `"DECLINE"`)
- Form placeholders (`"farhold.example.com"`, `"Port name (e.g., other-farhold.com)"`)
- Help text (`"Send a docking request to another Cortex port. They will need to grant docking clearance."`)
- Empty states (`"No allied ports in the Verse"`, `"No alert subscriptions configured"`)
- Toast messages (`"Port identity configured"`, `"Docking successful"`, `"Docking request transmitted!"`)
- Traveler labels (`"ADD TRAVELERS"`, `"TRAVELERS"`, `"Traveler from {node}"`)
- Wave federation (`"BROADCAST TO THE VERSE"`, `"Verse-Wide (broadcast to allied ports)"`)
- Error messages (`"Failed to load Verse data"`, `"Docking failed"`, `"Failed to add port"`)

**Terminology Mapping:**

| Old Term | New Term | Used Where |
|----------|----------|------------|
| Federation | The Verse | Panel headings, section labels |
| Node / Trusted Node | Port / Allied Port | Node lists, buttons, labels |
| Handshake | Dock / Docking | Connection buttons, status |
| Federation Request | Docking Request | Request flow |
| Federated User | Traveler | User profiles, participant labels |
| Cross-Server | Verse-Wide | Privacy level badge |
| Server Identity | Port Identity | Config section |

### Changed

#### Privacy Level Update (constants.js)
- `crossServer.name`: `"Cross-Server"` → `"Verse-Wide"`
- `crossServer.desc`: `"Federated servers"` → `"Allied ports in the Verse"`

#### Existing Message Updates (messages.js)
- `NOTIFICATION.federationRequest`: `"Federation request from {node}"` → `"Docking request from {node}"`
- `CONFIRM_DIALOG.removeFederationNode`: `"Cut this node loose from the network?"` → `"Cut this port loose from the Verse?"`
- `CONFIRM_DIALOG.declineFederationRequest`: `"Decline this federation request?"` → `"Deny docking clearance for this request?"`

#### FederationAdminPanel.jsx (~41 replacements)
- Panel heading: `"FEDERATION"` → `"THE VERSE"`
- Section labels: `"Server Identity"` → `"Port Identity"`, `"Trusted Nodes"` → `"Allied Ports"`, `"Request Federation"` → `"Request Docking"`, `"Incoming Requests"` → `"Incoming Docking Requests"`
- Buttons: `"HANDSHAKE"` → `"DOCK"`, `"REQUEST FEDERATION"` → `"REQUEST DOCKING"`, `"+ ADD NODE"` → `"+ ADD PORT"`, `"ADD NODE"` → `"ADD PORT"`
- Stats: `"Trusted Nodes"` → `"Allied Ports"`, status/toast messages themed
- Empty state: `"No trusted nodes configured"` → `"No allied ports in the Verse"`

#### GroupsView.jsx (~48 replacements)
- Identical changes applied to duplicate FederationAdminPanel, AlertSubscriptionsPanel, and AlertsAdminPanel embedded in GroupsView
- Alert scope: `"Federated (broadcast to subscribers)"` → `"Verse-Wide (broadcast to allied ports)"`

#### AlertSubscriptionsPanel.jsx (~8 replacements)
- Label: `"FEDERATION NODE"` → `"ALLIED PORT"`, info text and empty states themed

#### AlertsAdminPanel.jsx (1 replacement)
- Scope option: `"Federated (broadcast to subscribers)"` → `"Verse-Wide (broadcast to allied ports)"`

#### InviteFederatedModal.jsx (~5 replacements)
- Title: `"FEDERATE WAVE"` → `"BROADCAST TO THE VERSE"`
- Label: `"ADD FEDERATED PARTICIPANTS"` → `"ADD TRAVELERS"`
- Hint: `"Format: @handle@server.com (user on another Cortex server)"` → themed

#### NewWaveModal.jsx (~3 replacements)
- Label: `"FEDERATED PARTICIPANTS"` → `"TRAVELERS"`
- Format hint themed to traveler metaphor

#### WaveSettingsModal.jsx (~3 replacements)
- Section label: `"FEDERATION"` → `"THE VERSE"`
- Button text: `"Federate this wave"` → `"Broadcast to the Verse"`, `"Manage federated participants"` → `"Manage travelers"`

#### UserProfileModal.jsx (1 replacement)
- `"Federated User from {node}"` → `"Traveler from {node}"`

#### AboutServerPage.jsx (~3 replacements)
- Badge: `"FEDERATION ENABLED"` → `"VERSE CONNECTED"`
- Section heading: `"Federated Servers (N)"` → `"Allied Ports (N)"`
- Empty state: `"No federation partners yet"` → `"No allied ports yet"`

### What Was NOT Changed
- API paths (`/admin/federation/*`), environment variable names (`FEDERATION_ENABLED`), JavaScript variable/prop/component names, CSS variables, `console.error` messages, database column values, `value="federated"` in select options

### Files Modified (13 component files + 2 docs)

| File | Changes |
|------|---------|
| `server/package.json` | Version bump |
| `client/package.json` | Version bump |
| `client/src/config/constants.js` | Version + PRIVACY_LEVELS |
| `client/messages.js` | Add FEDERATION export, update 3 existing |
| `client/src/components/admin/FederationAdminPanel.jsx` | ~41 replacements |
| `client/src/components/groups/GroupsView.jsx` | ~48 replacements |
| `client/src/components/admin/AlertSubscriptionsPanel.jsx` | ~8 replacements |
| `client/src/components/admin/AlertsAdminPanel.jsx` | 1 replacement |
| `client/src/components/waves/InviteFederatedModal.jsx` | ~5 replacements |
| `client/src/components/waves/NewWaveModal.jsx` | ~3 replacements |
| `client/src/components/waves/WaveSettingsModal.jsx` | ~3 replacements |
| `client/src/components/profile/UserProfileModal.jsx` | 1 replacement |
| `client/src/views/AboutServerPage.jsx` | ~3 replacements |

## [2.25.0] - 2026-02-17

### Added

#### UI Personality: Firefly Easter Eggs

Completes the Firefly personality across the entire client UI. Previously, only success/empty/loading states used themed messages — now error toasts, confirm dialogs, WebSocket notifications, profile labels, the error boundary, and the offline indicator all speak Firefly.

**New `messages.js` Exports:**
- `ERROR` — Themed fallback messages (`"Lost signal"`, `"Ship's grounded"`, `"Alliance interference"`, etc.)
- `NOTIFICATION` — WebSocket event messages with interpolation functions (`waveDeleted(title)`, `contactRequestReceived(name)`, `crewInviteReceived(inviter, crew)`, etc.)
- `CONFIRM_DIALOG` — Themed confirm dialog text for 17 actions (`"Disband this crew?"`, `"Show {name} the airlock?"`, `"Wipe local data?"`, etc.)
- `UI_LABELS` — Profile/Settings section labels (`"Ship's Manifest"`, `"Abandon Ship"`, `"DOWNLOAD SHIP'S MANIFEST"`)
- `ERROR_BOUNDARY` — Error boundary text (`"Gorram it! Something went sideways"`, `"Try to reboot"`, `"Diagnostic readout"`)
- `OFFLINE` — Offline indicator text (`"LOST SIGNAL — Running on reserve power"`)

### Fixed

- Added missing `pingSent` key to `SUCCESS` object (was referenced in FocusView but undefined)

### Changed

#### Error Toast Theming (~200+ toasts across 34 files)
- All `showToast('Failed to...', 'error')` calls now use `formatError()` which prepends `"Gorram it!"` prefix
- Server-provided `err.message` values are preserved as primary fallback — themed text is only the default
- Validation messages ("Please enter a title", "Passwords do not match") intentionally left unthemed

#### WebSocket Notification Theming (MainApp.jsx)
- 18 inline notification strings replaced with `NOTIFICATION.*` constants
- Examples: `"Wave was deleted"` → `"<title> has gone dark"`, `"sent you a contact request"` → `"{name} wants to join your crew"`

#### Confirm Dialog Theming (~28 dialogs across 15 files)
- All `confirm('plain text')` calls replaced with `CONFIRM_DIALOG.*` constants
- Examples: `"Delete this crew?"` → `"Disband this crew? There's no putting it back together."`, `"Remove {name} from this wave?"` → `"Show {name} the airlock?"`

#### Profile Labels (ProfileSettings.jsx)
- `"Export Your Data"` → `"Ship's Manifest"`
- `"DOWNLOAD MY DATA"` → `"DOWNLOAD SHIP'S MANIFEST"`
- `"EXPORTING..."` → `"PREPARING MANIFEST..."`
- `"Delete Account"` → `"Abandon Ship"`

#### ErrorBoundary (ErrorBoundary.jsx)
- `"Something went wrong"` → `"Gorram it! Something went sideways"`
- `"Try Again"` → `"Try to reboot"`
- `"Stack trace"` → `"Diagnostic readout"`

#### OfflineIndicator (SimpleComponents.jsx)
- `"OFFLINE - Some features unavailable"` → `"LOST SIGNAL — Running on reserve power"`

**Files Modified (37 total):**
- `client/messages.js` — Added 6 new exports, fixed `pingSent` bug
- `client/src/views/MainApp.jsx` — Notification + error toast theming
- `client/src/views/LoginScreen.jsx` — Confirm dialog theming
- `client/src/components/waves/WaveView.jsx` — Confirm + error toast theming
- `client/src/components/waves/WaveSettingsModal.jsx` — Confirm + error toast theming
- `client/src/components/waves/InviteToWaveModal.jsx` — Error toast theming
- `client/src/components/waves/InviteFederatedModal.jsx` — Error toast theming
- `client/src/components/waves/BurstModal.jsx` — Error toast theming
- `client/src/components/groups/GroupsView.jsx` — Confirm + error toast theming
- `client/src/components/groups/InviteToGroupModal.jsx` — Error toast theming
- `client/src/components/groups/GroupInvitationsPanel.jsx` — Error toast theming
- `client/src/components/profile/ProfileSettings.jsx` — UI labels + confirm + error toast theming
- `client/src/components/profile/UserProfileModal.jsx` — Error toast theming
- `client/src/components/focus/FocusView.jsx` — Confirm + error toast theming
- `client/src/components/contacts/ContactRequestsPanel.jsx` — Error toast theming
- `client/src/components/contacts/ContactsView.jsx` — Error toast theming
- `client/src/components/contacts/SentRequestsPanel.jsx` — Error toast theming
- `client/src/components/contacts/SendContactRequestModal.jsx` — Error toast theming
- `client/src/components/search/SearchModal.jsx` — Error toast theming
- `client/src/components/reports/ReportModal.jsx` — Error toast theming
- `client/src/components/reports/MyReportsPanel.jsx` — Error toast theming
- `client/src/components/settings/ThemeGallery.jsx` — Confirm + error toast theming
- `client/src/components/settings/ThemeEditor.jsx` — Error toast theming
- `client/src/components/media/JellyfinConnectionManager.jsx` — Confirm + error toast theming
- `client/src/components/media/PlexConnectionManager.jsx` — Confirm + error toast theming
- `client/src/components/categories/CategoryManagementModal.jsx` — Confirm + error toast theming
- `client/src/components/admin/FederationAdminPanel.jsx` — Confirm + error toast theming
- `client/src/components/admin/BotsAdminPanel.jsx` — Confirm + error toast theming
- `client/src/components/admin/BotDetailsModal.jsx` — Confirm + error toast theming
- `client/src/components/admin/AlertsAdminPanel.jsx` — Confirm + error toast theming
- `client/src/components/admin/AlertSubscriptionsPanel.jsx` — Confirm + error toast theming
- `client/src/components/admin/PrivacyDashboard.jsx` — Error toast theming
- `client/src/components/admin/AdminReportsPanel.jsx` — Error toast theming
- `client/src/components/admin/UserManagementPanel.jsx` — Error toast theming
- `client/src/components/admin/HandleRequestsList.jsx` — Error toast theming
- `client/src/components/admin/CrawlBarAdminPanel.jsx` — Error toast theming
- `client/src/components/admin/ActivityLogPanel.jsx` — Error toast theming
- `client/src/components/ui/ErrorBoundary.jsx` — Error boundary theming
- `client/src/components/ui/SimpleComponents.jsx` — Offline indicator theming

---

## [2.24.0] - 2026-02-16

### Added

#### Privacy Hardening Phase 4: Encrypted Crew Membership

Crew membership data is now encrypted at rest so database dumps cannot reveal group associations.

**Problem Solved:**
- Database breach no longer reveals which users belong to which crews
- Group associations cannot be reconstructed from database alone
- Completes the social graph protection initiative

**Architecture:**
- Same pattern as wave participation encryption (v2.21.0) and push subscription encryption (v2.22.0)
- Database stores encrypted member blobs per crew, keyed by crew ID
- Server maintains in-memory cache for runtime operations (O(1) lookups)
- Plaintext `crew_members` table kept for metadata (role, joined_at)
- All API endpoints use wrapper helpers that route through cache

**New Files:**
- `server/lib/crew-membership-crypto.js` - Encryption/decryption + cache management

**Database Changes:**
- New `crew_members_encrypted` table with `crew_id`, `member_blob`, `iv`, `updated_at`

**Environment Variable:**
```bash
CREW_MEMBERSHIP_KEY=<32-byte-hex>  # openssl rand -hex 32
```

**Admin Features:**
- Migration endpoint: `POST /api/admin/maintenance/migrate-crew-members`
- Privacy Dashboard updated with crew membership encryption status
- One-click migration from plaintext to encrypted storage

**How It Works:**
1. Server startup: Decrypt all blobs into in-memory cache
2. Runtime: All lookups use memory cache (fast O(1) access)
3. Writes: Update both cache and encrypted blob atomically
4. Without key: Falls back to plaintext storage (backward compatible)

**Files Modified:**
- `server/server.js` - Import crypto module, init cache, add wrapper helpers, migration endpoint, update privacy status
- `server/schema.sql` - Add `crew_members_encrypted` table
- `server/.env.example` - Document `CREW_MEMBERSHIP_KEY`
- `docs/BACKLOG.md` - Mark crew membership encryption complete

---

## [2.23.0] - 2026-02-16

### Added

#### Collapsible Messages

Allow users to collapse long messages to compact single-line previews for better mobile scrolling.

**Key Features:**
- Messages meeting any of these criteria show a collapse toggle button:
  - Text content > 3 lines (~150 characters)
  - Contains audio or video media
  - Contains embedded images (detected via `<img>` in content)
- Collapsed view shows:
  - First line of text (truncated to ~60 characters)
  - Media indicators: 🎵 (audio), 🎬 (video), 🖼️ (image)
  - Tap/click anywhere on collapsed view to expand
- Collapse button (◆/◀) in message header actions, separate from thread collapse (▼/▶)
- Wave menu options:
  - "Collapse All Messages" - collapse all collapsible messages in wave
  - "Expand All Messages" - expand all collapsed messages
- Settings option: "Auto-collapse Long Messages" in Display Preferences
  - When enabled, collapsible messages start collapsed on wave load
- Collapse state persisted to localStorage per wave

**Files Modified:**
- `client/src/components/waves/WaveView.jsx` - contentCollapsed state, toggle functions, wave menu options, auto-collapse effect
- `client/src/components/messages/Message.jsx` - isLongMessage detection, collapsed view, collapse button, getFirstLine helper
- `client/src/components/profile/ProfileSettings.jsx` - Auto-collapse preference toggle

---

## [Unreleased]

### Planned Features

#### Offline Media Drafts
Save media recordings locally when offline and automatically upload when back online.

**Proposed Implementation:**
- Use IndexedDB to persist recorded blobs and draft metadata (waveId, content, timestamp)
- Detect offline state via `navigator.onLine` or failed upload attempts
- Save to drafts with "Saved to Drafts" user feedback
- Add Drafts indicator/panel in UI to view, manage, and delete pending uploads
- Use Service Worker with Background Sync API for automatic upload on reconnect
- Show upload progress for queued drafts
- Handle E2EE waves with cached session keys
- Graceful handling of partial failures

**Files to create/modify:**
- `client/src/components/waves/WaveView.jsx` - Draft save logic, drafts UI
- `client/public/sw.js` - Background sync registration
- `client/src/utils/drafts.js` - NEW - IndexedDB storage layer for drafts
- `client/src/components/ui/DraftsPanel.jsx` - NEW - Draft management UI

## [2.22.0] - 2026-02-16

### Added

#### Privacy Hardening Phase 3: Encrypted Push Subscriptions

Push subscription data is now encrypted at rest so database dumps cannot correlate users to devices.

**Problem Solved:**
- Database breach no longer reveals which user has which push endpoint
- Device correlation across sessions is prevented
- Push endpoint fingerprinting is mitigated

**Architecture:**
- Same pattern as wave participation encryption (v2.21.0)
- Database stores encrypted subscription blobs per user, keyed by SHA-256 hash of user ID
- Server maintains in-memory cache for runtime operations
- All lookups use memory cache, writes update both cache and encrypted DB

**New Files:**
- `server/lib/push-subscription-crypto.js` - Encryption/decryption + cache management

**Database Changes:**
- New `push_subscriptions_encrypted` table with `user_hash`, `subscriptions_blob`, `iv`, `updated_at`

**Environment Variable:**
```bash
PUSH_SUBSCRIPTION_KEY=<32-byte-hex>  # openssl rand -hex 32
```

**Admin Features:**
- Migration endpoint: `POST /api/admin/maintenance/migrate-push-subscriptions`
- Privacy Dashboard updated with push subscription encryption status card
- One-click migration from plaintext to encrypted storage

**How It Works:**
1. Server startup: Decrypt all blobs into in-memory cache
2. Runtime: All lookups use memory cache (fast O(1) access)
3. Writes: Update memory cache AND encrypted blob in DB
4. Endpoint cleanup: Reverse lookup (endpoint → userId) in cache for expired subscription removal

### Changed

- Privacy Dashboard now shows push subscription encryption status with migrate button
- Cache stats section shows both wave participation and push subscription cache statistics

---

## [2.21.0] - 2026-02-13

### Added

#### Privacy Hardening Phase 2: Encrypted Wave Participation

Wave participation data is now encrypted at rest to protect social graphs from database breaches.

**Problem Solved:**
- Previously, the `wave_participants` table stored plaintext `user_id → wave_id` mappings
- A database breach could reveal who talks to whom, group associations, and communication patterns
- Goal: "Cannot determine who is in which wave from DB alone"

**Architecture:**
```
Database (at rest)          Server Runtime (in memory)
┌─────────────────────┐     ┌─────────────────────────┐
│ wave_participants   │     │ participantCache Map    │
│ ─────────────────── │     │ ─────────────────────── │
│ wave_id (encrypted) │ ──► │ waveId → Set<userId>    │
│ participant_blob    │     │ userId → Set<waveId>    │
│ (AES-256-GCM)       │     └─────────────────────────┘
└─────────────────────┘
```

**How It Works:**
1. **Storage:** Each wave has an encrypted `participant_blob` containing user IDs
2. **Server startup:** Decrypt all blobs into in-memory cache
3. **Runtime:** All lookups use memory cache (no DB queries for routing)
4. **Writes:** Update memory cache AND encrypted blob in DB
5. **Key management:** Server-side encryption key from `WAVE_PARTICIPATION_KEY` env var

**New Environment Variable:**
```bash
WAVE_PARTICIPATION_KEY=<32-byte-hex>  # openssl rand -hex 32
```

**Server Functionality Unchanged:**
- WebSocket message routing (`broadcastToWave()`)
- Push notifications
- Access control (`canAccessWave()`)
- Read receipts
- Federation

**Migration:**
1. Set `WAVE_PARTICIPATION_KEY` environment variable
2. Restart server (encrypted table auto-created)
3. Open Admin Panel → Privacy & Encryption → Click "MIGRATE" button
4. Or use API: `POST /api/admin/maintenance/migrate-wave-participants`

#### Privacy & Encryption Admin Dashboard

New admin panel showing encryption status for all data types with one-click migration:

| Data Type | Status | Action |
|-----------|--------|--------|
| Email addresses | 45/50 migrated | [Migrate 5] |
| Wave participation | 0/31 migrated | [Migrate All] |
| Contact lists | Client-side | — |

**Features:**
- Shows encryption key configuration status for each data type
- Displays migration progress (encrypted vs plaintext counts)
- One-click migrate buttons for pending data
- In-memory cache statistics
- Environment variable hints when keys not configured

**Files Changed:**
- `server/lib/wave-participation-crypto.js` - NEW - Encryption/decryption + cache management
- `server/database-sqlite.js` - New `wave_participants_encrypted` table schema
- `server/server.js` - Cache initialization, routing uses cache, admin endpoints
- `server/schema.sql` - New table definition
- `client/src/components/admin/PrivacyDashboard.jsx` - NEW - Admin UI for encryption status/migration
- `client/src/components/profile/ProfileSettings.jsx` - Added Privacy Dashboard to admin panel

---

## [2.19.0] - 2026-02-12

### Added

#### YouTube Playlist Embed Support

YouTube playlist URLs now embed inline instead of opening in a new window.

**Supported URL formats:**
- `youtube.com/watch?v=VIDEO&list=PLAYLIST` - Video with playlist context (shows playlist navigation)
- `youtube.com/playlist?list=PLAYLIST` - Playlist-only URL (starts from first video)

**Technical Details:**
- Updated URL regex patterns to capture playlist parameter
- New `isPlaylist` and `playlistId` properties on embed objects
- Playlist-only URLs use YouTube's `videoseries` embed format
- Video+playlist URLs include `list=` parameter in embed iframe

**Files Changed:**
- `client/src/utils/embed.js` - Updated patterns and embed URL generation
- `server/server.js` - Updated EMBED_PATTERNS and detectEmbedUrls()

---

## [2.18.0] - 2026-02-11

### Added

#### Privacy Hardening Phase 2: Encrypted Contacts

**Encrypted Contact Lists** - Contact lists are now encrypted client-side with the user's E2EE key. The server stores an encrypted blob it cannot read, protecting the user's social graph from database breaches.

**Technical Details:**
- New `encrypted_contacts` database table stores encrypted contact blob per user
- Contact encryption uses AES-256-GCM derived from user's ECDH keypair (self-derivation)
- New crypto functions: `encryptContactList()`, `decryptContactList()`, `deriveContactsKey()`
- E2EE context methods: `getEncryptedContacts()`, `saveEncryptedContacts()`, `migrateContactsToEncrypted()`
- Migration endpoint to check status: `GET /api/contacts/encrypted/status`

**API Endpoints:**
- `GET /api/contacts/encrypted` - Retrieve encrypted contacts blob
- `PUT /api/contacts/encrypted` - Save encrypted contacts blob (with optimistic locking)
- `GET /api/contacts/encrypted/status` - Check migration status

**Migration Path:**
- Existing plaintext contacts remain functional during transition
- Users with E2EE enabled can migrate their contacts via the client
- Both encrypted and plaintext contacts coexist for backward compatibility

**Files Changed:**
- `server/schema.sql` - Added `encrypted_contacts` table
- `server/database-sqlite.js` - Added encrypted contacts methods and migration
- `server/server.js` - Added encrypted contacts API endpoints
- `client/crypto.js` - Added contact list encryption/decryption functions
- `client/e2ee-context.jsx` - Added encrypted contacts management

---

## [2.17.1] - 2026-02-11

### Fixed

#### Email Migration Constraint Error
- Fixed NOT NULL constraint error when migrating existing databases
- Keep plaintext email during migration for backwards compatibility
- Hash and encrypted columns populated alongside existing plaintext
- Fixed null target_id in moderation log for bulk operations

---

## [2.17.0] - 2026-02-11

### Added

#### Privacy Hardening: Metadata Protection
Comprehensive privacy hardening to protect user metadata beyond E2EE message content.

**Email Protection:**
- SHA-256 hash for lookup (login, registration uniqueness)
- AES-256-GCM encryption for password reset recovery
- New users automatically get protected email storage
- Migration endpoint for existing users

**IP Anonymization:**
- IPs truncated to /24 subnet (IPv4) or /48 (IPv6)
- Applied to session tracking and activity logs
- Prevents precise location identification

**User-Agent Truncation:**
- Reduced to "Browser/OS" format only (e.g., "Chrome/Windows")
- Prevents device fingerprinting

**Timestamp Rounding:**
- Activity log timestamps rounded to 15-minute intervals
- Session timestamps rounded to 5-minute intervals
- Reduces timing analysis attack surface

**Retention Policies:**
- Activity logs auto-deleted after 30 days (configurable)
- Sessions enforced max age of 30 days (configurable)
- Cleanup job runs every 6 hours

**Admin Endpoints:**
- `POST /api/admin/maintenance/migrate-emails` - Migrate existing users
- `GET /api/admin/maintenance/privacy-status` - View protection stats

**Environment Variables:**
- `EMAIL_ENCRYPTION_KEY` - 32-byte hex key for AES-256
- `ACTIVITY_LOG_RETENTION_DAYS` - Default 30
- `SESSION_MAX_AGE_DAYS` - Default 30

### Technical

**Files Modified:**
- `server/schema.sql` - Added email_hash, email_encrypted, email_iv columns
- `server/database-sqlite.js` - Email hash/encrypt functions, migration methods
- `server/server.js` - Privacy utilities, anonymization, admin endpoints
- `server/.env.example` - Documented new environment variables

---

## [2.16.2] - 2026-02-11

### Fixed

#### FocusView Reference Error
- Fixed `ReferenceError: Ping is not defined` when using focus view to reply
- Changed `<Ping>` to `<Message>` component (refactoring artifact)

---

## [2.16.1] - 2026-02-11

### Fixed

#### Push Notification Navigation
- Push notifications now include `type` field to enable proper navigation on mobile
- Tapping a notification navigates to the correct wave and scrolls to the message
- Fixed notifications not being sent when user has WebSocket connection open

### Changed

#### Push Notification Behavior
- Push notifications now sent regardless of WebSocket connection status
- Previously only sent when user was offline (no WebSocket)
- Ensures mobile users always receive notifications even with web app open
- Added `PUSH_DEBOUNCE_MINUTES` environment variable (default: 5)

## [2.16.0] - 2026-02-10

### Added

#### Mobile App Support (React Native)
Full server-side support for the Cortex mobile app (cortex-mobile).

**Push Notifications (Expo):**
- `POST /api/push/register` - Register device for push notifications
- `DELETE /api/push/register` - Unregister push token
- Uses Expo Server SDK for cross-platform push (FCM for Android, APNs for iOS)
- Notifications for new messages, mentions, wave invites, contact requests
- Deep linking support (`cortex://wave/:id/message/:id`)

**Database:**
- New `expo_push_tokens` table for storing device tokens

**Dependencies:**
- Added `expo-server-sdk` v3.15.0 (compatible with Node 18)

#### Profile Wave Hiding
Profile waves (used for video feed standalone posts) are now hidden from the main wave list.

**Details:**
- Profile waves have `is_profile_wave = 1` flag
- Filtered from `getWavesForUser` and `getWavesForUserMinimal` queries
- Keeps wave list clean for normal conversations
- Profile waves still accessible via video feed

#### Plex Media Streaming Authorization
- Any authenticated user can now stream Plex media from embeds
- Previously required being a Plex server owner
- Uses query string token authentication for media URLs

### Technical

**Files Modified:**
- `server/server.js` - Push notification endpoints, profile wave filtering
- `server/database-sqlite.js` - expo_push_tokens table, profile wave filters
- `server/package.json` - Added expo-server-sdk dependency

**Documentation:**
- `docs/MOBILE-APP-STATUS.md` - Mobile app implementation status

## [2.15.6] - 2026-01-23

### Improved

#### Outgoing Webhook Links
Webhook messages now include clickable links back to Cortex.

- **Discord**: Wave title links to the message, author links to Cortex, footer includes Cortex icon
- **Slack**: Wave title links to the message, author links to Cortex, footer with Cortex branding
- **Teams**: "View in Cortex" action button added
- **Generic**: Added `url` fields for wave and message

## [2.15.5] - 2026-01-23

### Added

#### Outgoing Webhooks
Auto-forward wave messages to external services like Discord, Slack, and Microsoft Teams.

**Features:**
- Configure webhooks per wave (up to 5 per wave)
- Platform-specific formatting: Discord embeds, Slack attachments, Teams cards, or generic JSON
- Filter options: include/exclude bot messages, include/exclude encrypted messages
- Cooldown support to prevent flooding
- Test webhook functionality before saving
- Stats tracking: total sent, errors, last triggered

**API Endpoints:**
- `GET /api/waves/:waveId/webhooks` - List webhooks for a wave
- `POST /api/waves/:waveId/webhooks` - Create a webhook
- `PUT /api/webhooks/:webhookId` - Update a webhook
- `DELETE /api/webhooks/:webhookId` - Delete a webhook
- `POST /api/webhooks/:webhookId/test` - Send test message

**Discord Setup:**
1. In Discord: Server Settings → Integrations → Webhooks → New Webhook
2. Copy the webhook URL
3. In Cortex: Wave Settings → Webhooks → Add Webhook
4. Select "Discord" platform, paste URL, save

**Database:**
- New `wave_webhooks` table for storing webhook configurations

## [2.15.4] - 2026-01-23

### Added

#### New Quick Reactions
Added three new emoji reactions to the quick reaction picker:
- 🖕 Middle finger
- 😮 Surprised
- 🤦 Facepalm

## [2.15.3] - 2026-01-23

### Fixed

#### Wave Scroll Position Accuracy
Fixed scrolling not reaching the exact target message when opening waves or clicking notifications.

- **Root Cause**: Scroll position was calculated before lazy-loaded images and embeds finished loading, causing content height to change mid-scroll
- **Symptoms**: Opening a wave with unread messages would scroll "close but not quite" to the first unread; clicking a notification would land near but not at the target message
- **Fix**:
  1. Changed from `behavior: 'smooth'` to `behavior: 'instant'` for initial scroll to prevent animation interruption
  2. Added verification scrolls at 200ms and 500ms after initial scroll to correct for lazy-loaded content
  3. Use `requestAnimationFrame` for better timing with React render cycle
  4. Reduced retry delay from 200ms to 150ms for faster DOM detection

## [2.15.2] - 2026-01-23

### Fixed

#### Push Notification Flooding
Fixed push notifications flooding in all at once after a user has been offline for a period of time.

- **Root Cause**: Push notifications were sent for every message regardless of connection state, with no debouncing
- **Two-Part Fix**:
  1. **Offline-only**: Push notifications now only sent to users without an active WebSocket connection
  2. **Debouncing**: Only one push notification per user per 5-minute window (configurable via `PUSH_DEBOUNCE_MINUTES`)
- **Behavior**: First message while offline triggers a notification; subsequent messages in the debounce window are silent (user sees full unread count on app open)
- **Debounce Reset**: When user connects via WebSocket, debounce timer resets so they get a fresh notification on next offline period

**Configuration:**
```bash
# In .env - minutes between push notifications per user (default: 5)
PUSH_DEBOUNCE_MINUTES=5
```

## [2.15.1] - 2026-01-22

### Changed

#### Compact Mobile Input UI
Streamlined the message input action buttons for better mobile usability.

- **Combined Photo Button**: Merged "Upload Image" and "Take Photo" into a single 📷 button with dropdown
- **Action Overflow Menu**: Added ⋮ menu containing less-common actions (Record Audio, Record Video, Share Plex)
- **Primary Actions**: GIF and Photo buttons remain as primary quick-access actions
- **Fixed Send Button**: Prevented send button from wrapping to second row on narrow screens
- **Removed Jellyfin**: Disabled Jellyfin integration from WaveView (Plex is now the primary media server)

### Fixed

#### Audio Recording Upload
Fixed audio recordings failing to play with 404 errors.

- **Root Cause**: Storage module was saving audio files to `data/media/` but the serving endpoint looked in `uploads/media/`
- **Fix**: Aligned `storage.mediaDir` to use `uploads/media/` matching the server's `MEDIA_DIR` constant

## [2.15.0] - 2026-01-22

### Added

#### Plex Media Server Integration
Connect Plex servers to share content in waves, complementing the existing Jellyfin support.

**Features:**
- **OAuth Authentication**: Sign in with Plex account for automatic server discovery
  - Secure PIN-based OAuth flow via plex.tv
  - Server selection after authentication
  - Direct token entry as alternative for advanced users

- **Media Server Connections**: Manage Plex server connections in profile settings
  - Multiple server support
  - Connection testing
  - Encrypted token storage (same security as Jellyfin)

- **Media Browser**: Browse and share content from connected Plex servers
  - Library section navigation (Movies, TV Shows, Music, Photos)
  - Search functionality
  - Season/episode navigation for TV series
  - Thumbnail display via proxied requests

- **Plex Embeds**: Rich media cards in messages with Plex orange accent (#e5a00d)
  - Automatic metadata display (title, year, duration, type)
  - Poster thumbnails with fallback handling
  - Summary/description toggle

- **Video Streaming**: Full playback support in browser
  - Direct play for browser-compatible formats (MP4/M4V/MOV with H264)
  - HLS transcoding via hls.js for incompatible formats (MKV, HEVC, etc.)
  - Automatic format detection - no user configuration needed
  - Proxied streaming through Cortex to avoid CORS issues
  - Requires Plex server with transcoding enabled for non-MP4 files

**New Components:**
- `PlexConnectionManager.jsx` - Server connection settings with OAuth flow
- `PlexBrowserModal.jsx` - Media library browser
- `PlexEmbed.jsx` - Embedded media card with HLS video player

**New Dependencies:**
- `hls.js` - HLS video playback for transcoded Plex streams

**Server Endpoints:**
- `POST /api/plex/auth/pin` - Request OAuth PIN from plex.tv
- `GET /api/plex/auth/pin/:pinId` - Poll PIN status for auth completion
- `GET /api/plex/auth/servers` - List user's available Plex servers
- `GET/POST/DELETE /api/plex/connections` - Connection management
- `POST /api/plex/connections/:id/test` - Test connection
- `GET /api/plex/library/:connectionId` - Get library sections
- `GET /api/plex/items/:connectionId` - Browse/search items
- `GET /api/plex/item/:connectionId/:ratingKey` - Get item details
- `GET /api/plex/stream/:connectionId/:ratingKey` - Get stream info (direct URL or HLS)
- `GET /api/plex/video/:connectionId/:ratingKey` - Proxy direct video stream
- `GET /api/plex/thumbnail/:connectionId/:ratingKey` - Proxy thumbnail

**Database Schema:**
- `plex_connections` - User's Plex server connections
  - Stores encrypted access tokens
  - Tracks machine identifier for unique server identification
  - OAuth-sourced or direct token entry

**Embed URL Format:**
```
cortex://plex/{connectionId}/{ratingKey}?name={name}&type={type}&duration={ms}&summary={text}
```

**Configuration:**
```bash
RATE_LIMIT_PLEX_MAX=60          # Max Plex API requests per minute (default: 60)
```

---

## [2.14.0] - 2026-01-21

### Added

#### Jellyfin/Emby Media Server Integration
Connect personal media servers to share content in waves and host synchronized watch parties.

**Features:**
- **Media Server Connections**: Connect multiple Jellyfin/Emby servers via profile settings
  - Secure credential storage with encrypted API tokens
  - Test connection functionality
  - Default server selection for quick access

- **Media Browser**: Browse and share content from connected servers
  - Library navigation (Movies, TV Shows, Music, etc.)
  - Search functionality across all libraries
  - Season/episode navigation for TV series
  - Poster/backdrop image display
  - Add media to messages with embedded player cards

- **Jellyfin Embeds**: Rich media cards in messages
  - Automatic metadata display (title, year, runtime, rating)
  - Play button for direct streaming
  - Poster thumbnails with fallback handling

- **Watch Parties**: Synchronized viewing sessions (foundation)
  - Create watch parties from Jellyfin embeds
  - Real-time playback sync via WebSocket
  - Join/leave party functionality
  - Party banner in wave header
  - Participant list display

**New Components:**
- `JellyfinBrowserModal.jsx` - Media library browser
- `JellyfinEmbed.jsx` - Embedded media card for messages
- `JellyfinConnectionManager.jsx` - Server connection settings
- `WatchPartyPlayer.jsx` - Synchronized video player
- `WatchPartyBanner.jsx` - Active party indicator

**Server Endpoints:**
- `GET/POST/DELETE /api/jellyfin/connections` - Connection management
- `POST /api/jellyfin/connections/:id/test` - Test connection
- `GET /api/jellyfin/proxy/*` - Secure API proxy to Jellyfin
- `GET /api/jellyfin/stream/:connectionId/:itemId` - Media stream proxy
- `POST/GET /api/jellyfin/watch-parties` - Watch party management
- `POST /api/jellyfin/watch-parties/:id/join|leave|sync` - Party actions

**Database Schema:**
- `jellyfin_connections` - User's media server connections
- `watch_parties` - Active watch party sessions
- `watch_party_participants` - Party participant tracking

**Configuration:**
```bash
JELLYFIN_PROXY_ENABLED=true     # Enable/disable Jellyfin proxy feature
JELLYFIN_ALLOWED_HOSTS=*        # Comma-separated list of allowed Jellyfin hostnames
```

## [2.13.0] - 2026-01-21

### Added

#### S3-Compatible Object Storage Support
Optional S3-compatible storage backend for uploaded files, supporting MinIO, AWS S3, Backblaze B2, and Cloudflare R2.

**Features:**
- Storage abstraction layer (`server/storage.js`) supporting local filesystem or S3
- Automatic fallback to local storage if S3 credentials are missing
- Presigned URL endpoint (`POST /api/uploads/presign`) for direct browser-to-S3 uploads
- Support for large media files up to 5GB (configurable via `S3_MAX_FILE_SIZE_MB`)
- Public URL configuration for CDN integration (`S3_PUBLIC_URL`)

**Configuration:**
```bash
STORAGE_PROVIDER=s3              # 'local' (default) or 's3'
S3_ENDPOINT=http://localhost:9000
S3_BUCKET=cortex-media
S3_ACCESS_KEY=your-access-key
S3_SECRET_KEY=your-secret-key
S3_REGION=us-east-1
S3_PUBLIC_URL=https://cdn.example.com  # Optional CDN URL
S3_MAX_FILE_SIZE_MB=5000               # Default 5GB
```

**Updated Endpoints:**
- Avatar uploads now use storage abstraction
- Message image uploads now use storage abstraction
- Media (audio/video) uploads now use storage abstraction
- New presigned URL endpoint for large direct uploads

**Dependencies Added:**
- `@aws-sdk/client-s3` - AWS SDK S3 client
- `@aws-sdk/s3-request-presigner` - Presigned URL generation

## [2.12.0] - 2026-01-20

### Changed

#### Application Rename: Farhold → Cortex

Restored the application name from "Farhold" back to "Cortex" - the canonical communication network name from the Firefly universe.

**Rationale:**
- "Cortex" is the authentic Firefly terminology for the communication network
- As a federated application, instances will run on subdomains (e.g., `cortex.example.com`)
- Better alignment with the show's lore and aesthetic
- Production instance will be hosted at `cortex.farhold.com`

**File Renames:**
- `FarholdApp.jsx` → `CortexApp.jsx`

**Package Name Updates:**
- `farhold-client` → `cortex-client`
- `farhold-server` → `cortex-server`

**Branding Updates:**
- All user-facing "Farhold" text updated to "Cortex"
- PWA manifest and service worker updated
- Login screen, headers, and share prompts updated
- OG meta tags and Twitter cards updated
- Push notification titles updated

**Backwards Compatibility:**
- All `localStorage` keys remain prefixed with `farhold_` for seamless upgrades
- API endpoints unchanged (`/api/droplets`, `/api/pings`, etc.)
- Federation placeholder examples kept as documentation aids

## [2.11.2] - 2026-01-20

### Changed

#### Terminology Simplification: Ping → Message

Simplified terminology from "Ping" to "Message" for clarity and universality.

**Rationale:**
- "Message" is universally understood
- "Reply to a message" is natural language
- Still maintains tech/futuristic feel within Wave context
- "Burst" retained for breaking out to new waves

**File Renames:**
- `components/pings/` → `components/messages/`
- `Ping.jsx` → `Message.jsx`
- `PingWithEmbeds.jsx` → `MessageWithEmbeds.jsx`
- `PublicPingView.jsx` → `PublicMessageView.jsx`

**Variable Renames:**
- `scrollToPingId` → `scrollToMessageId`
- `autoFocusPings` → `autoFocusMessages`
- `decryptPings` → `decryptMessages`

**Note:** API endpoints for `/droplets` and `/pings` remain for backwards compatibility.

## [2.11.1] - 2026-01-20

### Changed

- Terminology refactoring: droplet→ping, ripple→burst (superseded by 2.11.2)
- Ping timestamps now display full date and time

## [2.11.0] - 2026-01-20

### Added

#### Custom Theme System

Create, save, and share custom color themes with a visual editor.

**Theme Editor:**
- Visual color pickers for all CSS variables organized by category:
  - Backgrounds (base, elevated, surface, hover, active)
  - Text (primary, secondary, dim, muted)
  - Borders (primary, secondary, subtle)
  - Accents (amber, teal, green, orange, purple)
  - Status (success, warning, error, info)
  - Glows (amber, teal, green)
- "Start From" dropdown to base new theme on any built-in theme
- Live preview panel showing how colors look together
- Import/export themes as JSON files
- Public/private toggle for sharing themes

**Theme Gallery:**
- Browse built-in Firefly-themed themes with visual previews
- Community themes section for public user-created themes
- Search and sort (newest, popular, name)
- Install/uninstall themes from other users
- One-click apply for any available theme

**Theme Persistence:**
- Custom themes saved to database (max 20 per user)
- Theme preference synced to server for cross-device persistence
- Themes persist across login/logout sessions
- LocalStorage cache for instant theme application on page load

**Settings Integration:**
- Custom themes appear in Display Preferences dropdown
- Grouped into "Built-in Themes" and "Custom Themes" sections
- "Customize" button opens full theme editor modal
- Theme description shown below dropdown

**Database Schema:**
```sql
CREATE TABLE custom_themes (
  id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  variables TEXT NOT NULL,   -- JSON object of CSS variable values
  is_public INTEGER DEFAULT 0,
  install_count INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE custom_theme_installs (
  user_id TEXT NOT NULL,
  theme_id TEXT NOT NULL,
  installed_at TEXT,
  PRIMARY KEY (user_id, theme_id)
);
```

**Files Added:**
- `client/src/components/settings/ThemeEditor.jsx` - Visual theme editor
- `client/src/components/settings/ThemeGallery.jsx` - Theme browsing and management
- `client/src/components/settings/ThemeCustomizationModal.jsx` - Modal wrapper
- `client/src/components/ui/ColorPicker.jsx` - Color input with swatch and hex
- `client/src/hooks/useTheme.js` - Theme application and persistence logic

**Files Modified:**
- `client/src/components/profile/ProfileSettings.jsx` - Theme dropdown with custom themes
- `client/src/views/MainApp.jsx` - Custom theme initialization on login
- `client/src/config/themes.js` - Added preview colors for built-in themes
- `server/server.js` - Theme CRUD endpoints with rate limiting
- `server/database-sqlite.js` - Theme database methods

### Fixed

- Fixed missing `LOADING` constant import in UserManagementPanel causing admin panel crash
- Fixed custom theme selection from Display Preferences dropdown not persisting - theme would flash briefly then revert to system theme because server validation only accepted built-in theme names

### Changed

#### Terminology Refactoring

Updated codebase to use consistent Firefly-inspired terminology:

**Terminology Changes:**
- "Droplet" → "Ping" (individual messages)
- "Ripple" → "Burst" (break-out thread to new wave)

**File Renames:**
- `components/droplets/` → `components/pings/`
- `Droplet.jsx` → `Ping.jsx`
- `DropletWithEmbeds.jsx` → `PingWithEmbeds.jsx`
- `RippledLinkCard.jsx` → `BurstLinkCard.jsx`
- `RippleModal.jsx` → `BurstModal.jsx`
- `PublicDropletView.jsx` → `PublicPingView.jsx`

**Variable/Prop Renames:**
- `scrollToDropletId` → `scrollToPingId`
- `autoFocusDroplets` → `autoFocusPings`
- `decryptDroplets` → `decryptPings`
- `rippleTarget` → `burstTarget`
- `onRipple` → `onBurst`

**Timestamp Format:**
- Ping timestamps now display full date and time (e.g., "1/20/26 2:30 PM") instead of just time

## [2.10.0] - 2026-01-19

### Added

#### Low-Bandwidth Mode

Automatically detects slow network connections and adapts data fetching to improve load times on poor connections.

**Network Detection:**
- Uses Network Information API when available (effectiveType, downlink, rtt)
- Falls back to latency measurement for browsers without API support
- Detects 2G, slow-2G, or high latency (>500ms) as "slow connection"

**Minimal API Mode:**
- `GET /api/waves?minimal=true` - Returns wave list without participant arrays (60-80% reduction)
- `GET /api/waves/:id/droplets?fields=minimal` - Returns droplets without reactions/readBy (30-50% reduction)

**Caching Layer:**
- IndexedDB cache for wave list with 7-day expiration
- Shows cached data immediately while fetching fresh data in background
- Service worker stale-while-revalidate for wave list API (30-second cache)

**Files Added:**
- `client/src/hooks/useNetworkStatus.js` - Network detection hook
- `client/src/utils/waveCache.js` - IndexedDB caching utilities
- `client/src/components/ui/Skeletons.jsx` - Loading placeholder components

**Files Modified:**
- `server/database-sqlite.js` - Added `getWavesForUserMinimal()`, `getDropletsForWaveMinimal()`
- `server/server.js` - Added minimal mode support to waves endpoints
- `client/src/hooks/useAPI.js` - Auto-adds minimal flags on slow connections
- `client/src/views/MainApp.jsx` - Cache-first loading strategy
- `client/public/sw.js` - API caching with stale-while-revalidate

#### Video Feed Recommendation Algorithm

Replaces pure random video ordering with interest-based scoring to show more relevant content.

**Scoring System:**
| Factor | Score |
|--------|-------|
| Own video | -100 (effectively excluded) |
| Unseen video | +100 |
| Already watched | -80 |
| Creator you've reacted to | +50 |
| Video from contact/friend | +30 |
| Video has conversations | +5 to +20 |
| Random discovery factor | +0 to +30 |

**View Tracking:**
- New endpoint: `POST /api/feed/videos/:id/view`
- Client marks videos as viewed after 2 seconds of watching
- Uses existing `ping_read_by` table (no schema changes needed)

**How It Works:**
1. Fetches 5x the requested videos as candidates
2. Scores each video based on user's engagement history
3. Sorts by score descending and returns top N
4. Random factor ensures discovery of new content/creators

**Files Modified:**
- `server/database-sqlite.js` - `getVideoFeedForUser()` rewritten with scoring algorithm
- `server/server.js` - Added `POST /api/feed/videos/:id/view` endpoint
- `client/src/components/feed/VideoFeedView.jsx` - Tracks views after 2 seconds

## [2.9.0] - 2026-01-17

### Added

#### Profile Waves for Video Posting

**Overview:**
Hidden "Profile Wave" for each user where standalone videos can be posted without belonging to a traditional wave. Replies to these videos automatically create burst waves for conversation, keeping the profile wave clean as a video gallery.

**Key Features:**
- **Auto-Created Profile Wave**: Each user has exactly one profile wave (auto-created on first video post)
- **Public Privacy**: Profile waves are visible to all users in the feed
- **Hidden from Wave List**: Users never see their profile wave as a traditional wave
- **Video-Only Content**: Profile waves only accept video pings (no text-only messages)
- **Auto-Burst Replies**: Replies to profile videos create new conversation waves automatically

**User Experience:**
1. User opens video feed, taps floating "+" button
2. Records/uploads video with optional caption
3. Video appears in their profile wave and the public feed
4. Other users can react or reply
5. Reply creates a burst wave linking back to original video

**API Endpoints:**
- `GET /api/profile/wave` - Get or create current user's profile wave
- `POST /api/profile/wave/videos` - Post a video to profile wave
- `GET /api/users/:handle/videos` - Get videos from a user's profile wave
- `POST /api/profile/videos/:id/reply` - Reply to a profile video (auto-burst)

**Client Components:**
- `ProfileVideoUpload.jsx` - Modal for recording/uploading profile videos
- Floating "+" button in VideoFeedView for quick video posting
- Comment/Reply button on video feed items
- Conversation badge showing reply count on videos with replies
- Slide-up reply input panel

**Database Changes:**
- Added `is_profile_wave` column to waves table
- Added `profile_owner_id` column to waves table
- Added unique index on profile_owner_id for fast lookup

**Files Modified:**
- `server/database-sqlite.js` - Migration, profile wave queries
- `server/server.js` - New API endpoints, auto-burst logic
- `server/schema.sql` - Updated schema for fresh installs
- `client/src/components/feed/VideoFeedView.jsx` - Post button, reply handling
- `client/src/components/feed/VideoFeedItem.jsx` - Reply button, conversation badge
- `client/src/components/feed/ProfileVideoUpload.jsx` - NEW - Video upload modal

## [2.8.0] - 2026-01-17

### Added

#### Random Video Feed (Discover Tab)

**Overview:**
TikTok/Instagram Reels-style vertical video feed allowing users to discover and browse video content from public waves and waves they participate in.

**Key Features:**
- **Discover Feed Tab**: New 5th tab in mobile BottomNav and desktop navigation
- **Vertical Video Scroll**: Full-screen vertical video display with CSS scroll-snap
- **Auto-Play/Pause**: Automatically plays current video, pauses others
- **Swipe Navigation**: Swipe up for next, swipe down for previous video
- **Keyboard Navigation**: Arrow keys and j/k for desktop
- **Random Shuffle**: Session-based random ordering refreshes each visit
- **Cursor Pagination**: Efficient loading with cursor-based pagination
- **Video Counter**: Shows current position in feed
- **Navigation Indicators**: Visual dots showing position in feed

**UI Elements:**
- Author info overlay (bottom-left): Avatar, name, handle
- Wave badge with title and privacy indicator
- Caption display
- Action buttons (right side): React, View Wave, Mute/Unmute
- Progress bar at bottom
- Duration badge (top-right)

**User Preferences:**
- "Show my videos in Discover feed" toggle (opt-out of appearing in others' feeds)
- "Autoplay videos" toggle
- Settings accessible in Profile > Video Feed section

**Security/Privacy:**
- Respects wave privacy levels (public + participant access only)
- Excludes encrypted videos (cannot play without wave context)
- Excludes videos from blocked users
- Respects user opt-out preference
- Rate limited: 60 requests/minute for feed browsing

**Implementation Files:**
- `client/src/hooks/useVerticalSwipe.js`: NEW - Vertical swipe gesture detection (~75 lines)
- `client/src/components/feed/VideoFeedItem.jsx`: NEW - Individual video display (~380 lines)
- `client/src/components/feed/VideoFeedView.jsx`: NEW - Feed container with pagination (~340 lines)
- `client/src/components/ui/BottomNav.jsx`: Added Feed tab
- `client/src/views/MainApp.jsx`: Integrated feed view
- `client/src/components/profile/ProfileSettings.jsx`: Added video feed preferences
- `server/server.js`: Added `/api/feed/videos` endpoint
- `server/database-sqlite.js`: Added `getVideoFeedForUser()` method and video feed index

**Database Changes:**
```sql
CREATE INDEX IF NOT EXISTS idx_pings_video_feed
ON pings(media_type, created_at DESC)
WHERE media_type = 'video' AND deleted = 0;
```

**API Endpoint:**
```
GET /api/feed/videos
Query params:
- limit (default: 10, max: 50)
- cursor (ping ID for pagination)
- seed (optional session seed for consistent random ordering)
```

## [2.7.3] - 2026-01-17

### Fixed
- Camera/video recording controls hidden on low resolution screens requiring zoom to see buttons
- Replaced browser Fullscreen API with fixed overlay approach for expanded mode
- Controls now use flex layout with `flexShrink: 0` to ensure they always remain visible
- Preview area uses `flex: 1` with `minHeight: 0` to shrink when needed on small screens
- Video timer now overlays on video preview instead of pushing controls off screen
- Video pings not displaying in breakout/burst waves (missing media fields in `getDropletsForBreakoutWave`)

### Changed
- Expand button icon now shows ⊡ when expanded (collapse) vs ⛶ when normal (expand)
- Video recording timer displays as overlay on video in both normal and expanded modes

## [2.7.2] - 2026-01-17

### Fixed
- Camera capture cropping vertical/portrait photos to horizontal (removed fixed 4:3 aspect ratio)
- Changed camera preview from `objectFit: cover` to `contain` to show full uncropped image

### Added
- Fullscreen mode for camera capture (tap viewfinder or ⛶ button)
- Fullscreen mode for video recording (tap preview or ⛶ button)

## [2.7.1] - 2026-01-16

### Fixed
- Video player center play button not responding to clicks (overlay rendering order)
- Missing Droplet import in FocusView causing crash when opening focus mode
- Vertical video recording on mobile hiding control buttons (limited preview height to 40vh)
- Media streaming endpoint using wrong JWT_SECRET variable causing 403 errors

### Changed
- Removed EMO button from WaveView (reactions on pings are sufficient)
- Added ☝️ pointing finger reaction to quick reactions list

## [2.7.0] - 2026-01-16

### Added

#### Media Pings - Voice and Video Messages

**Overview:**
Users can now record and send audio and video messages directly within waves. This adds a new dimension to conversations beyond text and images.

**Key Features:**
- **Voice Messages**: Record up to 5 minutes of audio with a single click
- **Video Messages**: Record up to 2 minutes of video with selfie camera
- **Recording Controls**: Start/stop, pause/resume, preview before sending
- **Custom Playback**: Styled audio/video players matching Farhold aesthetic
- **Playback Speed**: Audio player supports 0.75x, 1x, 1.25x, 1.5x, 2x speeds
- **Video Fullscreen**: Full-screen playback with auto-hiding controls
- **Seek Support**: HTTP Range requests for scrubbing through media
- **Duration Display**: Shows recording length during capture and playback
- **Device Selection**: Choose microphone and camera before recording via settings gear icon
- **Server-side Transcoding**: Videos are transcoded to MP4 (H.264) for cross-browser compatibility
- **Upload Status Indicator**: Shows "Uploading and transcoding video..." with spinner during processing

**Implementation Files:**
- `client/src/components/media/MediaRecorder.jsx`: NEW - Recording UI with preview and device selection (~450 lines)
- `client/src/components/media/AudioPlayer.jsx`: NEW - Custom audio player (~250 lines)
- `client/src/components/media/VideoPlayer.jsx`: NEW - Custom video player (~310 lines)
- `client/src/components/media/CameraCapture.jsx`: NEW - Camera capture for image upload (~400 lines)
- `client/src/components/droplets/Droplet.jsx`: Integrated media players into ping rendering
- `client/src/components/waves/WaveView.jsx`: Added AUD/VID/CAM buttons and upload handling with status indicator
- `server/server.js`: Added `/api/uploads/media` and `/api/media/:filename` endpoints with FFmpeg transcoding

**Server Dependencies:**
- `fluent-ffmpeg`: Node.js wrapper for FFmpeg
- FFmpeg must be installed on server (`sudo apt install ffmpeg`)

**Database Schema:**
```sql
ALTER TABLE pings ADD COLUMN media_type TEXT;       -- 'audio' or 'video'
ALTER TABLE pings ADD COLUMN media_url TEXT;        -- Server path to file
ALTER TABLE pings ADD COLUMN media_duration INTEGER; -- Duration in milliseconds
ALTER TABLE pings ADD COLUMN media_encrypted INTEGER DEFAULT 0;
```

**API Endpoints:**
- `POST /api/uploads/media`: Upload audio/video recording (auth required)
  - Accepts: audio/webm, audio/mp4, audio/ogg, audio/mpeg, audio/wav, video/webm, video/mp4, video/ogg
  - Size limits: 10MB audio, 50MB video
  - Video files are transcoded to MP4 (H.264 + AAC) for cross-browser compatibility
  - Returns: { url, type, duration, size }
- `GET /api/media/:filename`: Stream media file with Range support (auth required)

**User Flow:**
1. Click AUD or VID button in wave compose area
2. Optionally click gear icon to select microphone/camera
3. Grant microphone/camera permissions when prompted
4. Click "Start Recording" to begin
5. Use Pause/Resume as needed
6. Click "Stop" when finished
7. Preview the recording
8. Click "Send" to post or "Discard" to re-record
9. Status indicator shows progress during upload/transcoding

#### Camera Capture for Image Upload

**Overview:**
Take photos directly with your camera and upload them as images, in addition to selecting files from your device.

**Key Features:**
- **CAM Button**: New purple CAM button next to IMG button
- **Live Viewfinder**: See camera preview before capturing
- **Device Selection**: Choose which camera to use via settings
- **Preview & Retake**: Review photo before uploading, option to retake
- **Mobile Support**: Defaults to back camera on mobile devices

**Implementation Files:**
- `client/src/components/media/CameraCapture.jsx`: NEW - Camera capture UI component
- `client/src/components/waves/WaveView.jsx`: Added CAM button and integration

#### Screen Sharing in Voice/Video Calls

**Overview:**
Share your screen during LiveKit voice/video calls for presentations, demos, or collaboration.

**Key Features:**
- **Share Screen Button**: New button in both CallModal and DockedCallWindow
- **Browser Picker**: Uses native browser screen/window picker
- **Stop Sharing**: Toggle button to stop screen share
- **Error Handling**: Gracefully handles user cancellation or permission denial

**Implementation Files:**
- `client/src/services/VoiceCallService.js`: Added isScreenSharing state and setScreenSharing method
- `client/src/hooks/useVoiceCall.js`: Exposed setScreenSharing to React components
- `client/src/components/calls/CallModal.jsx`: Added screen share button and LiveKit sync
- `client/src/components/calls/DockedCallWindow.jsx`: Added screen share button and LiveKit sync

#### Pip-Boy Theme (Crossover)

**Overview:**
New "Pip-Boy" theme inspired by Vault-Tec terminals from Fallout. Classic green phosphor CRT aesthetic.

**Color Palette:**
- Background: Deep black-green (#0a0f0a)
- Primary text: Bright green (#20ff20)
- Accent: Orange (#ffa500, #ff6600)
- Glow effects: Green phosphor glow

**Implementation Files:**
- `client/index.html`: Added [data-theme="pipBoy"] CSS variables
- `client/src/config/themes.js`: Added pipBoy theme entry

## [2.6.1] - 2026-01-15

### Added

#### Dockable Call Window - Persistent Voice/Video Controls Across Navigation

**Overview:**
Floating, draggable call window that persists across all views, providing constant access to call controls without reopening modals. Built on top of the VoiceCallService singleton from v2.6.0.

**Key Features:**
- **Docked by Default**: All calls start in the floating dock window (no modal required)
- **Floating Window**: Draggable, resizable window with minimize/maximize states
- **Auto-Dock on Close**: Closing CallModal automatically docks the call instead of disconnecting
- **Navigation Persistence**: Stays visible when switching waves, contacts, profile
- **Position Memory**: Remembers window position in localStorage
- **Mobile Responsive**: Fixed bottom position on mobile (no dragging)
- **Snap-to-Edge**: Auto-snaps to screen edges within 20px
- **Video Tiles**: Full video grid in maximized state
- **Quick Controls**: Mute, camera, leave call accessible in both states

**Implementation Files:**
- `client/src/services/VoiceCallService.js`: Added dock state and methods (isDocked, dockMinimized, dockPosition, showDock(), hideDock(), toggleDockSize(), setDockPosition())
- `client/src/hooks/useDraggable.js`: NEW - Custom hook for drag-and-drop with boundary checking (~66 lines)
- `client/src/components/calls/DockedCallWindow.jsx`: NEW - Main dockable window component (~430 lines)
- `client/src/hooks/useVoiceCall.js`: Exposed dock methods and state to React components
- `client/src/views/MainApp.jsx`: Mounted DockedCallWindow with global voice call hook
- `client/src/components/waves/WaveView.jsx`: Added "Dock Call" button when in active call

**States:**
- **Minimized**: 80px bar with participant count, audio indicator, quick controls
- **Maximized**: 400x600px window with video tiles grid and full controls
- **Mobile**: Fixed bottom position, 60px minimized, 70vh maximized

**Architecture:**
```
VoiceCallService (singleton with dock state)
    ↓ subscribes
useVoiceCall (hook exposes dock methods)
    ↓ uses
DockedCallWindow (floating window)
    ↓ renders
LiveKitCallRoom (reused from CallModal)
```

**User Flow:**
1. Click "Voice/Video Call" from wave menu or "Join Call" indicator
2. CallModal opens briefly, click "Voice Call" or "Video Call" button
3. **Floating dock window appears immediately** - no need to manually dock
4. CallModal closes automatically, call stays in dock
5. Navigate to different waves/contacts/profile - window persists
6. Click minimize/maximize to toggle size
7. Drag to reposition (desktop only)
8. Position persists across page reloads
9. Click call indicator to reopen CallModal for full controls (dock remains)

**Testing:**
- ✅ Dock appears and persists across navigation
- ✅ Minimize/maximize toggle works
- ✅ Desktop drag-and-drop works smoothly
- ✅ Mobile shows fixed bottom position
- ✅ Position persists in localStorage
- ✅ Call controls work from dock
- ✅ Video tiles render in maximized state
- ✅ Snap-to-edge behavior works

### Fixed

- **Docked Call Disconnect**: Fixed issue where docking a call would immediately disconnect from LiveKit room. Problem was dual LiveKitRoom components (one in CallModal, one in DockedCallWindow) both trying to connect simultaneously. Solution: close CallModal when docking, hide dock when opening modal, and prevent CallModal from rendering LiveKitRoom when docked. Ensures only ONE LiveKitRoom instance is active at a time.

- **DockedCallWindow Rendering**: Fixed dock window not appearing after clicking "Dock Call" button. Previously required both `isDocked` and `connectionState === 'connected'`, but connection state could change rapidly. Now renders whenever `isDocked` is true, with the component handling disconnected/connecting states internally.

- **LiveKitRoom Connection in Minimized State**: Fixed issue where call wouldn't connect until user interacted with dock. LiveKitRoom now renders (hidden with `display: none`) even when dock is minimized, ensuring immediate connection on call start.

- **Stale Dock from Previous Calls**: Fixed issue where dock would remain visible after leaving a call, causing WebSocket errors when joining new calls. Solution: `leaveCall()` now automatically hides dock, and `startCall()` disconnects any existing call before starting a new one. Ensures clean state transitions between calls.

- **LiveKit Context Errors**: Fixed multiple LiveKit React hook errors ("No room provided", "No TrackRef") by properly structuring components within LiveKitRoom context and using `useTracks()` instead of `useParticipants()` for video tiles.

- **Call Indicator in Wrong Waves**: Fixed issue where call indicator badge and dock button appeared in all waves instead of just the wave where the call is active. Added check for `voiceCall.roomName === wave.id` to only show call controls in the correct wave.

- **Hiding Dock Disconnects Call**: Fixed issue where clicking X to hide the dock would disconnect from the LiveKit room. Solution: MainApp now renders DockedCallWindow whenever a call is active (not just when docked), and DockedCallWindow renders a hidden LiveKitRoom when `!isDocked`. This keeps the connection alive when the dock UI is hidden, allowing users to hide/show the dock without reconnecting.

- **Call Indicator Missing for Remote Users**: Fixed issue where users not in a call couldn't see the call indicator badge when viewing a wave with an active call. Problem was WaveView checked `voiceCall.roomName === wave.id`, but `roomName` is only set when the local client joins a call. Solution: Added `activeCallWaveId` to VoiceCallService to track which wave has an active call based on server status polling. Changed WaveView to check `activeCallWaveId` instead of `roomName` for showing the call indicator badge. Added useEffect in WaveView to poll call status every 5 seconds when viewing any wave, ensuring `activeCallWaveId` is updated for all users. Now Window 2 can see the 📞 indicator and participant count when viewing a wave with an active call, even if they haven't joined yet.

- **Contact Search Results Crash**: Fixed "Cannot read properties of undefined (reading 'displayName')" error when viewing contact search results. Issue was searchResults array could contain undefined or incomplete user objects. Solution: Added `.filter(user => user && user.id && user.displayName)` before mapping search results in ContactsView.jsx to skip malformed entries.

- **React Hooks Violation (Error #310)**: Fixed "Rendered more hooks than during the previous render" error that caused app crash when starting voice/video calls. Issue was in DockedCallWindow where hooks were defined after a conditional return statement, violating React's Rules of Hooks. Moved all `useCallback` hooks before the conditional return to ensure consistent hook count across all renders.

- **LiveKit Reconnection Storm**: Fixed issue where hundreds of "ConnectionError: Client initiated disconnect" errors would flood the console when starting a call. Problem was LiveKitRoom component remounting on every voiceCall state update (mute, camera, dock position, etc.), causing rapid connect/disconnect cycles. Solution: Added `key={token}` prop to LiveKitRoom so it only remounts when the token changes (i.e., when switching rooms), not on every state update. This provides stable connections while allowing the component to update props like `video={!voiceCall.isCameraOff}` without remounting.

- **Admin Panel Import Errors**: Fixed "UserManagementPanel is not defined" error in ProfileSettings.jsx. Admin panels were extracted to separate files in v2.6.0 refactoring but imports were never added. Added static imports for all 9 admin panels. Note: This defeats the lazy-loading optimization from v2.6.0, but ensures components work correctly. Future optimization: Use dynamic imports with React.lazy(). Also fixed "canAccess is not defined" error in UserManagementPanel.jsx and "useCallback is not defined" errors in GroupsView.jsx and AdminReportsPanel.jsx by adding missing React hook imports.

- **GroupInvitationsPanel**: Fixed null check for `invitedBy` field when displaying group invitations. Previously threw "can't access property 'displayName'" error when invitedBy was null/undefined. Now displays "Unknown" as fallback and conditionally renders Avatar.

- **Contact Requests Panel Crash**: Fixed "Cannot read properties of undefined (reading 'displayName')" error when viewing incoming contact requests. Issue was server returns `from_user` object but component referenced `req.from`. Also added defensive filtering to skip malformed request entries.

- **Sent Requests Panel Crash**: Added defensive filtering to SentRequestsPanel to prevent crashes from undefined or incomplete sent request objects. Filters out entries missing required fields (`id`, `to_user`, `displayName`/`handle`).

- **Contacts List Defensive Filtering**: Added defensive filtering to contacts list in ContactsView to prevent crashes from undefined or incomplete contact objects. Filters out entries missing required `id` and `name` fields.

- **Rate Limiting Enhancement**: Improved API rate limiting to differentiate between authenticated and unauthenticated users. Authenticated users now get 10x higher rate limit (3000 requests/min vs 300) and are rate-limited by user ID instead of IP address, preventing issues with shared IPs.

- **ERR_INSUFFICIENT_RESOURCES During Calls**: Fixed browser exhausting network connections during voice/video calls, causing `net::ERR_INSUFFICIENT_RESOURCES` errors. Issues were:
  1. **Duplicate call status polling** - WaveView.jsx had its own useEffect polling every 5 seconds in addition to the useVoiceCall hook's polling. Worse, the `voiceCall` dependency caused the interval to be recreated on every state update. Removed the duplicate polling since useVoiceCall already handles it.
  2. **Multiple LiveKitRoom instances** - DockedCallWindow was rendering LiveKitRoom in multiple code paths (hidden, minimized, maximized), causing repeated "already connected to room" messages and connection churn. Consolidated to a single LiveKitRoom instance that wraps the entire component.
  3. **Conflicting LiveKitRoom in CallModal** - When dock was hidden but call was active, both DockedCallWindow and CallModal could render LiveKitRoom simultaneously. Fixed by having DockedCallWindow return null when `!isDocked`, ensuring CallModal handles the connection in that state.

- **LiveKit "Already Connected" Spam**: Fixed repeated "already connected to room" console messages during calls. Issues were:
  1. **Race condition on call start** - Token was set before `isDocked`, causing both CallModal and DockedCallWindow to briefly render LiveKitRoom. Fixed by setting `isDocked = true` before setting the token.
  2. **Callback recreation causing reconnection** - LiveKitCallRoom callbacks had `voiceCall` in dependencies, causing them to recreate on every state update. Fixed by using refs for stable callbacks.
  3. **Missing key prop** - CallModal's LiveKitRoom was missing `key={token}` prop, causing unnecessary remounting.
  4. **AudioLevel re-render spam** - `setAudioLevel()` was called every 100ms even with same value, causing constant re-renders. Fixed by only notifying subscribers when value actually changes.

- **Call Indicator Not Showing for Non-Participants**: Fixed issue where users not in a call couldn't see the call indicator badge (📞) when viewing a wave with an active call. Root cause was `activeCallWaveId` was missing from the `useVoiceCall` hook's return value, so `voiceCall.activeCallWaveId` was always `undefined`, causing the condition `voiceCall.activeCallWaveId === wave.id` to always fail.

## [2.6.0] - 2026-01-14

### Changed

#### Major Architecture Refactoring - Modular Codebase & Persistent Voice Calls

**Overview:**
Comprehensive refactoring of the client codebase to address build warnings, security vulnerabilities, and enable persistent voice/video calls across navigation. Transformed the monolithic 20,685-line FarholdApp.jsx into a modular, maintainable architecture with code splitting and lazy loading.

**Key Achievements:**
- **File Size Reduction**: FarholdApp.jsx reduced by 85% (20,685 → 3,093 lines)
- **Bundle Optimization**: Main bundle reduced by 30% (1,037KB → 722KB)
- **Code Splitting**: 10 admin panels lazy-loaded on demand
- **Persistent Calls**: Voice/video calls survive navigation (v2.6.0 goal achieved ✅)
- **Security**: Fixed 3 npm audit vulnerabilities
- **Maintainability**: 47 files created across organized directories

**Implementation Details:**

### Phase 1: Security & Foundation (30 min)

**Server Security Fixes** (`server/package.json`):
- Fixed `jws` vulnerability (HIGH): Updated to v3.2.3+ (HMAC signature verification bypass)
- Fixed `qs` vulnerability (HIGH): Updated to v6.14.1+ (arrayLimit bypass DoS)
- Updated `nodemailer` to v7.0.12 (MODERATE): Fixed DoS vulnerabilities

**Constants Extraction** (`client/src/config/`):
- Created `constants.js`: VERSION, API_URL, PRIVACY_LEVELS, ROLE_HIERARCHY, THREAD_DEPTH_LIMIT, FONT_SIZES
- Created `themes.js`: 15 Firefly-themed color schemes

**Utilities Extraction** (`client/src/utils/`):
- Created `storage.js`: localStorage management, PWA detection
- Created `pwa.js`: App badge updates, push notifications
- Created `favicon.js`: Notification favicons, title updates
- Created `embed.js`: Rich embed detection for YouTube, Spotify, Twitter, TikTok, etc.

**Impact**: ~800 lines removed, foundation established for modular architecture

### Phase 2: Custom Hooks Extraction (45 min)

**Extracted Hooks** (`client/src/hooks/`):
- `useWindowSize.js`: Responsive breakpoints (isMobile, isTablet, isDesktop)
- `useSwipeGesture.js`: Touch gesture handling for mobile
- `usePullToRefresh.js`: Pull-to-refresh mobile gesture
- `useAPI.js`: API fetch wrapper (temporarily exports AuthContext)
- `useWebSocket.js`: WebSocket connection with auto-reconnect
- `useVoiceCall.js`: LiveKit voice call state management (~240 lines)

**Impact**: ~500 lines removed, hooks now reusable and testable

### Phase 3: VoiceCallService Singleton (60 min) - **Critical for Persistent Calls**

**Created Service Layer** (`client/src/services/VoiceCallService.js`):
- 315-line singleton managing LiveKit connections outside React lifecycle
- Implements subscriber pattern for React component state synchronization
- Manages device selection (mic, camera, speaker) with localStorage persistence
- Handles connection state, participants, audio/video controls
- Provides server API integration (token fetch, status polling)

**Refactored useVoiceCall Hook** (`client/src/hooks/useVoiceCall.js`):
- Reduced from 240 → 114 lines (52% reduction)
- Now thin wrapper around VoiceCallService
- Subscribes to service state changes
- Delegates all actions to service

**Architecture**:
```
VoiceCallService (singleton)
    ↓ manages
LiveKit Room (persistent)
    ↑ subscribes
useVoiceCall (React hook)
    ↑ uses
CallModal, WaveView (React components)
```

**Result**: Voice/video calls now persist when navigating between waves, contacts, profile, etc. The LiveKit Room lives in the service, not in React components, so unmounting WaveView won't disconnect the call.

**Impact**: +315 lines (service), -126 lines (hook), **persistent calls enabled ✅**

### Phase 4: Component Extraction with Lazy Loading (90 min)

**UI Components Extracted** (`client/src/components/ui/`):
- `ImageLightbox.jsx`: Full-screen image viewer
- `SimpleComponents.jsx`: ScanLines, GlowText, Avatar, PrivacyBadge, Toast, LoadingSpinner, OfflineIndicator, PullIndicator
- `BottomNav.jsx`: Mobile bottom navigation

**Admin Panels Extracted** (`client/src/components/admin/`) - **All Lazy Loaded**:
- `AdminReportsPanel.jsx` (341 lines): Reports management
- `UserManagementPanel.jsx` (363 lines): User administration
- `ActivityLogPanel.jsx` (266 lines): Activity logging
- `CrawlBarAdminPanel.jsx` (342 lines): News ticker configuration
- `AlertsAdminPanel.jsx` (482 lines): System alerts management
- `AlertSubscriptionsPanel.jsx` (386 lines): Alert subscriptions
- `FederationAdminPanel.jsx` (753 lines): Federation configuration
- `HandleRequestsList.jsx` (145 lines): Handle change requests
- `BotsAdminPanel.jsx` (566 lines): API bots management
- `BotDetailsModal.jsx` (365 lines): Bot configuration modal

**Lazy Loading Implementation**:
```javascript
const AdminReportsPanel = React.lazy(() => import('./src/components/admin/AdminReportsPanel.jsx'));
// ... 9 more lazy imports
```

**Code Splitting Results**:
```
HandleRequestsList:      3.34 KB (gzip: 1.28 KB)
ActivityLogPanel:        6.10 KB (gzip: 2.06 KB)
AdminReportsPanel:       8.04 KB (gzip: 2.31 KB)
UserManagementPanel:     8.08 KB (gzip: 2.29 KB)
BotDetailsModal:         8.19 KB (gzip: 2.30 KB)
AlertSubscriptionsPanel: 8.74 KB (gzip: 2.49 KB)
CrawlBarAdminPanel:      9.03 KB (gzip: 2.19 KB)
AlertsAdminPanel:       10.68 KB (gzip: 2.82 KB)
BotsAdminPanel:         11.22 KB (gzip: 2.96 KB)
FederationAdminPanel:   16.04 KB (gzip: 3.40 KB)
```

**Impact**: ~4,300 lines removed, admin panels load on-demand, main bundle reduced 7.7%

### Phase 5: Views Extraction & Thin Wrapper (60 min)

**Views Extracted** (`client/src/views/`):
- `AboutServerPage.jsx` (182 lines): Server information page
- `LoginScreen.jsx` (444 lines): Authentication UI with MFA support
- `ResetPasswordPage.jsx` (155 lines): Password reset flow
- `PublicDropletView.jsx` (264 lines): Public shared message view
- `AuthProvider.jsx` (160 lines): Authentication context provider
- `E2EEWrapper.jsx` (15 lines): E2EE initialization wrapper
- `AppContent.jsx` (151 lines): Main routing component
- `E2EEAuthenticatedApp.jsx` (156 lines): E2EE-aware app wrapper
- `MainApp.jsx` (1,259 lines): Main application orchestrator

**FarholdApp.jsx Transformation**:
```javascript
// Before: 20,685 lines of everything
// After: 3 lines
export default function FarholdApp() {
  return <E2EEWrapper />;
}
```

**Impact**: ~12,200 lines removed, FarholdApp.jsx now minimal entry point

### Final Results

**File Size**:
- FarholdApp.jsx: 20,685 → 3,093 lines (85% reduction)
- File size: 824KB → 103KB (87% reduction)

**Bundle Optimization**:
- Main bundle: 1,124KB → 722KB (402KB reduction, 36%)
- Admin chunks: 89KB across 10 lazy-loaded files
- Total bundle: Effectively 811KB (27% smaller)

**Build Performance**:
- Build time: ~7-8 seconds (consistent)
- Transform modules: 69 (up from 58, more granular)

**Architecture**:
```
client/
├── FarholdApp.jsx (3 lines)
├── src/
│   ├── config/ (2 files)
│   ├── utils/ (4 files)
│   ├── hooks/ (6 files)
│   ├── services/ (1 file)
│   ├── components/
│   │   ├── ui/ (3 files)
│   │   └── admin/ (10 files, lazy loaded)
│   └── views/ (9 files)
├── e2ee-context.jsx
├── e2ee-components.jsx
├── crypto.js
└── messages.js
```

**Total Files Created**: 47 modular files
**Total Lines Extracted**: ~17,500 lines

### Benefits

1. **Maintainability**: Code organized by feature, easier to find and modify
2. **Performance**: Lazy loading reduces initial bundle, faster startup
3. **Persistent Calls**: Voice/video calls survive navigation (v2.6.0 goal ✅)
4. **Security**: All npm audit vulnerabilities resolved
5. **Developer Experience**: Smaller files, clearer structure, better IDE performance
6. **Future**: Foundation for docked call UI in future release

### Breaking Changes

**None** - All functionality preserved, purely internal refactoring

### Migration Notes

No user action required. This is a transparent architectural improvement.

### Technical Notes

- VoiceCallService uses singleton pattern to outlive React component lifecycle
- React.lazy() with Suspense for admin panels reduces initial load
- Vite automatically code-splits lazy imports into separate chunks
- All exports use ES modules for tree-shaking
- Modular structure enables future optimizations (route-based splitting, etc.)

## [2.5.0] - 2026-01-13

### Changed

#### LiveKit Voice/Video Calling - Production WebRTC Infrastructure

**Overview:**
Complete replacement of custom WebSocket audio streaming (v2.3.0) with LiveKit Cloud integration for production-grade voice and video calling. This migration delivers significantly improved audio quality, lower latency, professional WebRTC SFU infrastructure, and adds video calling capabilities.

**Key Improvements:**
- **Better Audio Quality**: Opus codec with adaptive bitrate (24-48 kbps)
- **Lower Latency**: ~150-250ms (vs ~200-400ms WebSocket)
- **Professional Infrastructure**: LiveKit Cloud WebRTC SFU
- **Video Calling**: Added full video support with camera controls
- **Built-in Features**: Noise suppression, echo cancellation, automatic reconnection
- **Code Reduction**: -615 lines total (-290 server, -325 client)

**Breaking Changes:**
- Removed custom WebSocket audio streaming completely
- Calls now use LiveKit's standard encryption (not custom E2EE)
- No backward compatibility with v2.3.0 calls

**Technical Implementation:**

1. **Server Changes** (`server/server.js`):
   - Added LiveKit token endpoint: `POST /api/waves/:waveId/call/token` (lines 10973-11039)
   - Added call status endpoint: `GET /api/waves/:waveId/call/status` (lines 11121-11163)
   - Added admin room monitoring: `GET /api/admin/livekit/rooms` (lines 11041-11079)
   - Removed WebSocket call handlers: `call_start`, `call_join`, `call_leave`, `call_mute_toggle`, `call_audio`
   - Removed in-memory call state tracking (activeCalls Map)
   - Fixed BigInt conversion for room age calculation (line 11151)
   - Server now only generates JWT tokens for room access - no audio routing

2. **Server Dependencies** (`server/package.json`):
   - Added: `livekit-server-sdk@^2.8.0`

3. **Client Changes** (`client/FarholdApp.jsx`):
   - Replaced `useVoiceCall` hook with LiveKit integration (lines 2148-2385)
   - Added device enumeration and selection (microphone, camera, speakers)
   - Added separate "Voice Call" and "Video Call" start options
   - Added camera toggle controls (Start Video / Stop Video)
   - Added "Join Call" button for joining active calls as voice-only
   - Added pop-out window support for calls
   - Added device settings panel in call modal
   - Replaced custom audio components with LiveKit components:
     - `LiveKitRoom` for room connection
     - `RoomAudioRenderer` for automatic audio playback
     - `ParticipantTile` for video display
     - `useParticipants`, `useLocalParticipant`, `useTracks` hooks
   - Smart video grid layout based on participant count
   - React.memo optimization to prevent reconnection spam

4. **Client Dependencies** (`client/package.json`):
   - Added: `@livekit/components-react@^2.6.0`
   - Added: `livekit-client@^2.6.0`

5. **Environment Configuration** (`server/.env`):
   - Required: `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`
   - Server validates LiveKit credentials on startup

**User Experience:**
- **Starting Calls**: Users choose between "Voice Call" (audio only) or "Video Call" (audio + video)
- **Joining Calls**: When call is active, users see "Join Call" button (joins as voice, can enable video after)
- **Camera Control**: "Start Video" / "Stop Video" buttons toggle camera during call
- **Device Selection**: Settings panel to choose microphone, camera, and speaker
- **Call Status**: Real-time participant count and connection status
- **Loading States**: "Checking call status..." prevents race conditions when joining

**Bug Fixes:**
- Fixed camera toggle not working (React.memo prop comparison)
- Fixed voice calls acquiring camera on connection
- Fixed second participant seeing Voice/Video buttons instead of "Join Call"
- Fixed BigInt type conversion error in room age calculation
- Fixed Join Call button passing click event as parameter

**Performance:**
- Token generation: <100ms
- Connection time: <2 seconds
- Audio latency: 150-250ms end-to-end
- Bandwidth: 24-48 kbps per user (voice), +500-1500 kbps (video)

**Free Tier Limits:**
- LiveKit Cloud: 1000 participant-minutes/month
- Can migrate to self-hosted LiveKit using same API

## [2.3.0] - 2026-01-12

### Added

#### WebSocket Voice Calling - Real-Time Audio Communication (Phase 1)

**Overview:**
Implemented real-time voice calling within waves using WebSocket audio streaming. Wave participants can initiate and join voice calls with optional end-to-end encryption (E2EE), ephemeral audio (no storage), and voice-optimized 24kbps Opus codec. This is Phase 1 of the planned voice/video communication system.

**Key Features:**
- **Server-Routed Audio**: Audio streams through server WebSocket connections (not P2P WebRTC in Phase 1)
- **Opus Codec**: Browser-native, voice-optimized at 24kbps for efficient bandwidth usage
- **Low Latency**: ~200ms end-to-end latency with 100ms audio chunks
- **Optional E2EE**: Wave creators can enable audio encryption using existing wave keys
- **Ephemeral Calls**: No audio buffering or storage - real-time only
- **Call Controls**: Mute/unmute, join/leave, visual audio level indicator
- **Participant Management**: Any participant can start calls, multiple participants supported
- **Multi-Wave**: Support for simultaneous calls in different waves

**Technical Implementation:**

1. **Database Schema** (`server/database-sqlite.js` lines 1301-1311):
   - Added `audio_encryption_enabled` column to waves table
   - Migration v2.3.0 automatically applies on server start
   - No call persistence - calls are ephemeral (in-memory only)

2. **Server-Side Call Management** (`server/server.js` lines 13004-13105):
   - In-memory call state tracking using Map structure
   - Call state includes: callId, participants, mutedParticipants, audioEncrypted, timestamps
   - Helper functions: createCall, getActiveCall, addParticipant, removeParticipant, toggleMute
   - Automatic cleanup when users disconnect

3. **Server WebSocket Handlers** (`server/server.js` lines 13223-13398):
   - `call_start`: Initiate new voice call, validates participant permissions
   - `call_join`: Join existing call
   - `call_leave`: Leave call, auto-ends if last participant
   - `call_mute_toggle`: Toggle mute status, broadcasts to all participants
   - `call_audio`: Route audio chunks to other participants (max 10KB validation)
   - Server broadcasts call events to all wave participants via WebSocket

4. **Server API Endpoint** (`server/server.js` lines 10948-10981):
   - `GET /waves/:id/call`: Fetch active call info for a wave
   - Returns callId, participants, mute status, encryption status

5. **Client Voice Call Hook** (`client/FarholdApp.jsx` lines 2131-2392):
   - `useVoiceCall`: Complete audio system using MediaRecorder + AudioContext APIs
   - **Audio Capture**: navigator.mediaDevices.getUserMedia with echo cancellation, noise suppression, auto gain
   - **MediaRecorder**: Opus codec at 24kbps, 100ms timeslices for low latency
   - **Audio Level Monitoring**: Real-time FFT analysis for visual feedback
   - **Playback**: AudioContext.decodeAudioData for received frames
   - **Optional Encryption**: Integrates with E2EE context for encrypted waves
   - **Cleanup**: Proper resource cleanup on unmount (stops tracks, closes contexts)

6. **Voice Call UI Component** (`client/FarholdApp.jsx` lines 2394-2598):
   - `VoiceCallControls`: Three states with distinct UI
     - **No Call**: "Start Voice Call" button (shows 🔒 for encrypted waves)
     - **Call Active, Not Joined**: "Join Call" button with participant count
     - **In Call**: Mute/Unmute + Leave Call buttons, audio level indicator
   - Real-time participant count display
   - Visual audio level bar (green gradient based on mic input)
   - Firefly aesthetic with monospace fonts and amber/green accents

7. **WebSocket Event Handling** (`client/FarholdApp.jsx` lines 18284-18321, 7719-7796):
   - Main app dispatches custom events for call messages
   - WaveView listens via window.addEventListener('farhold-call-event')
   - Updates call state: call_started, call_participant_joined/left, call_ended
   - Handles call_audio: Routes to playAudioFrame for real-time playback
   - Mute status updates: Tracks mutedParticipants array

8. **E2EE Audio Encryption** (`client/e2ee-context.jsx` lines 566-640):
   - `encryptAudioChunk`: AES-256-GCM encryption of audio buffers
   - `decryptAudioChunk`: Decryption with nonce verification
   - Reuses existing wave keys from E2EE infrastructure
   - 12-byte random nonce per chunk for security
   - Base64 encoding for WebSocket transmission

9. **WaveView Integration** (`client/FarholdApp.jsx` lines 9556-9563):
   - VoiceCallControls rendered at top of wave messages container
   - Receives props: wave, callState, voiceCall, user, e2ee
   - Auto-shows/hides based on call state

**WebSocket Protocol:**

Messages sent between client and server:

**Client → Server:**
- `call_start`: { type, waveId, audioEncrypted }
- `call_join`: { type, waveId }
- `call_leave`: { type, waveId }
- `call_mute_toggle`: { type, waveId, muted }
- `call_audio`: { type, waveId, audioData (base64), timestamp }

**Server → Client:**
- `call_started`: { type, callId, waveId, startedBy, audioEncrypted, participants, timestamp }
- `call_participant_joined/left`: { type, callId, waveId, userId, participants }
- `call_ended`: { type, waveId, reason }
- `call_participant_muted`: { type, callId, waveId, userId, muted }
- `call_audio`: { type, callId, waveId, senderId, audioData, timestamp }
- `call_error`: { type, error }

**Security & Validation:**
- Participant authentication required for all call actions
- Server validates user is wave participant before allowing call operations
- Audio chunks limited to 10KB to prevent abuse
- Muted participants' audio not routed by server
- E2EE encryption optional per wave, uses existing wave keys
- No audio storage - ephemeral only

**Performance Characteristics:**
- **Bandwidth**: ~3KB/s per participant (24kbps Opus)
  - 5-user call: 15KB/s upload, 12KB/s download per user
  - 1-hour call: ~54MB per user
- **CPU**: <5% server overhead (just routing), <10% client (capture + E2EE + playback)
- **Latency**: 100-150ms typical (20ms capture + 10ms encode + 50-100ms network + 10ms decode + 10ms playback)

**Error Handling:**
- Microphone permission denied: User-friendly error with instructions
- Opus codec unavailable: Fallback to default codec with warning
- Network disconnect: Auto-cleanup, reconnecting UI
- E2EE key missing: Prevents encrypted call start, shows error
- Audio chunk validation: Server rejects oversized chunks
- Multiple tabs: Only one tab per user in call

**Browser Compatibility:**
- ✅ Chrome (desktop, Android) - Full Opus support
- ✅ Firefox (desktop, Android) - Full Opus support
- ✅ Safari (desktop, iOS) - Opus via webm container
- ✅ Edge - Full Opus support
- ⚠️ Mobile: Autoplay restrictions handled

**Future Phases:**
- **Phase 2**: Voice/video messages (asynchronous, stored files)
- **Phase 3**: WebRTC P2P video conferencing (multi-participant video, screen sharing)

**Files Changed:**
- `server/database-sqlite.js` (lines 1301-1311): Database migration for audio encryption toggle
- `server/server.js` (lines 13004-13398, 10948-10981): Call state management, WebSocket handlers, API endpoint
- `client/FarholdApp.jsx` (lines 2131-2598, 7711-7796, 9556-9563, 18284-18321): Voice call hook, UI component, WaveView integration, event handling
- `client/e2ee-context.jsx` (lines 566-640, 964-966): Audio encryption/decryption helpers

**Dependencies:**
- No new dependencies required
- Uses browser-native APIs: MediaRecorder, AudioContext, Web Crypto API
- Compatible with existing WebSocket infrastructure

**Testing Recommendations:**
1. Test basic unencrypted call between two users in same wave
2. Test encrypted call in E2EE-enabled wave
3. Test mute/unmute functionality and server routing
4. Test participant join/leave mid-call
5. Test disconnect cleanup (close browser tab during call)
6. Test audio quality and latency on 3G/4G/WiFi
7. Test multiple simultaneous calls in different waves
8. Test mobile browser microphone permissions

## [2.2.9] - 2026-01-12

### Changed

#### Firefly Character Theme Redesign - Complete Visual Overhaul

**Overview:**
Completely redesigned the application's color themes with Firefly-inspired character themes. Each main character from the TV show now has a dedicated theme that reflects their personality and role.

**Theme Redesign:**

**The Ship:**
- **Serenity** (formerly "Firefly") - The ship itself, classic green terminal aesthetic

**Main Characters:**
- **Mal's Browncoat** (new) - The Captain: dusty earth tones of rebellion
- **Zoe's Warrior** (formerly "Sage") - The Soldier: dark military green, strong and tactical
- **Wash's Sky** (formerly "Ocean Blue") - The Pilot: ocean blue, flying through clouds
- **Kaylee's Flowered Dress** (new) - The Mechanic: pink and peach like her fancy ball dress
- **Jayne's Knit Cap** (formerly "Burnt Umber") - The Mercenary: rust orange like his iconic knit cap (darkened per user feedback)
- **Inara's Silk** (new) - The Companion: deep purple and burgundy, elegant grace
- **Simon's Clinic** (new) - The Doctor: clean blues and whites, precise and sterile
- **River's Mind** (new) - The Psychic: dark ethereal purple, mysterious depths
- **Book's Wisdom** (formerly "Gray") - The Shepherd: calm grays, contemplative and peaceful

**The Opposition:**
- **Reaver Red** (formerly "Red") - The Nightmare: darker blood red, primal terror
- **Alliance White** (formerly "Light Mode") - The Empire: clinical bright, cold and oppressive

**Accessibility Themes (unchanged):**
- High Contrast
- AMOLED Black
- Black and White

**Color Improvements:**
- Darkened orange tones in Jayne's Knit Cap (user feedback: "burnt umber not dark enough")
- Darkened green tones in Zoe's Warrior (user feedback: "sage green not dark enough")
- Made Reaver Red darker and bloodier for better horror aesthetic
- Enhanced all character themes with cohesive color palettes

**Technical Details:**

1. **CSS Theme Definitions** (`client/index.html` lines 26-465):
   - Renamed existing theme selectors to Firefly names
   - Added 5 brand new character themes (Mal, Kaylee, Inara, River, Simon)
   - Each theme includes: backgrounds, text colors, borders, accents, status colors, glows, and overlays

2. **JavaScript Theme Configuration** (`client/FarholdApp.jsx` lines 69-137):
   - Updated THEMES object with new names and character descriptions
   - Organized themes by category: The Ship, Main Characters, The Opposition, Accessibility
   - Added descriptive text for each character theme

3. **Server-Side Validation** (`server/server.js` lines 5631-5638):
   - Updated validThemes array to include all new Firefly theme names
   - Organized by category for maintainability

**Impact:**
- ✅ 12 distinct Firefly character themes available
- ✅ Better color contrast and readability in darkened themes
- ✅ Consistent Firefly aesthetic throughout application
- ✅ All existing theme preferences automatically migrate to closest equivalent
- ✅ Accessibility themes remain unchanged

**Files Changed:**
- `client/index.html` (lines 26-465): Complete CSS theme redesign
- `client/FarholdApp.jsx` (lines 69-137): THEMES object with new names/descriptions
- `server/server.js` (lines 5631-5638): Server-side theme validation

## [2.2.8] - 2026-01-11

### Fixed

#### Session Duration Not Honored - Users Logged Out After 24h Regardless of Selection

**Problem:**
- Users selecting 30-day session duration were still being logged out after 24 hours
- Client-side had hardcoded 24-hour browser session timeout that overrode user's choice
- Particularly affected mobile/PWA users where PWA detection might fail
- Periodic session check (every 5 minutes) enforced 24h limit even with valid 30-day JWT

**Root Cause:**
- Client stored user's selected session duration but didn't use it for expiration checks
- Hardcoded `BROWSER_SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000` at line 243
- `isSessionExpired()` always checked against 24 hours, not user's selection
- Server correctly created JWTs with user-selected duration (24h/7d/30d)
- But client-side periodic check logged users out after 24h regardless

**Solution:**
Modified client to store and respect user's selected session duration:

1. **Store session duration** (`client/FarholdApp.jsx` lines 274-282):
```javascript
// Before
setSessionStart: () => localStorage.setItem('farhold_session_start', Date.now().toString()),

// After
setSessionStart: (duration = '24h') => {
  localStorage.setItem('farhold_session_start', Date.now().toString());
  localStorage.setItem('farhold_session_duration', duration);
},
getSessionDuration: () => localStorage.getItem('farhold_session_duration') || '24h',
```

2. **Use stored duration for expiration check** (`client/FarholdApp.jsx` lines 284-299):
```javascript
isSessionExpired: () => {
  // PWA sessions don't expire based on time
  if (isPWA()) return false;

  const sessionStart = storage.getSessionStart();
  if (!sessionStart) return false;

  // Use the user's selected session duration instead of hardcoded 24h
  const duration = storage.getSessionDuration();
  const durationMs = duration === '7d' ? 7 * 24 * 60 * 60 * 1000 :
                     duration === '30d' ? 30 * 24 * 60 * 60 * 1000 :
                     24 * 60 * 60 * 1000; // Default 24h

  const elapsed = Date.now() - sessionStart;
  return elapsed > durationMs;
},
```

3. **Pass duration during login/registration** (lines 18877, 18893, 18908):
```javascript
storage.setSessionStart(sessionDuration); // Store user's selected duration
```

**Server-Side Debugging:**
Added logging to track session duration selection (for debugging):
- Login: logs requested vs. used duration (line 4116)
- Registration: logs requested vs. used duration (line 4059)
- Success: logs session creation with duration (line 4167)

**Impact:**
- ✅ 30-day sessions now last full 30 days (not just 24 hours)
- ✅ 7-day sessions now last full 7 days
- ✅ Client-side timeout matches server-side JWT expiration
- ✅ Fixes premature logouts on mobile/PWA
- ✅ Users' session duration choice is now fully respected

**Files Changed:**
- `client/FarholdApp.jsx` (lines 241-299, 18877, 18893, 18908): Store and use session duration
- `server/server.js` (lines 4059, 4116, 4167): Add debug logging

## [2.2.7] - 2026-01-10

### Fixed

#### PWA Authentication Issue - Fix Spinning Wheel on Startup (`client/FarholdApp.jsx` line 18799)

**Problem:**
- PWA users experienced spinning wheel on app startup after tokens expired (24h default)
- Console errors: `GET /api/auth/me 403 (Forbidden)` and `Auth check failed, keeping cached session`
- Required daily PWA uninstall/reinstall to clear expired sessions
- 403 errors (expired token/session) were treated as "network errors" instead of auth failures
- Client kept expired token in localStorage instead of clearing it

**Root Cause:**
- PWA sessions configured to "never expire by time" (isPWA() check)
- But JWT tokens still expired server-side after 24h (or user-selected duration)
- When token expired, server returned 403 "Invalid or expired token"
- Client auth check only cleared session on 401, not 403
- Expired sessions remained cached, causing perpetual loading state

**Solution:**
Modified auth check to treat both 401 and 403 responses as session invalidation:

```javascript
// Before
if (res.status === 401) {
  storage.removeToken(); storage.removeUser(); storage.removeSessionStart();
  setToken(null); setUser(null);
}

// After
if (res.status === 401 || res.status === 403) {
  storage.removeToken(); storage.removeUser(); storage.removeSessionStart();
  setToken(null); setUser(null);
}
```

**Impact:**
- PWA no longer gets stuck on spinning wheel with expired tokens
- Users gracefully logged out when tokens expire (no more daily reinstalls)
- Session duration still respects user's login choice (24h, 7d, or 30d)
- Network errors (500, timeout) still preserve cached session for offline access

**Files Changed:**
- `client/FarholdApp.jsx` (line 18799): Changed 401 check to include 403

**Additional Changes:**
- Added missing CSS variables to blackAndWhite theme (`client/index.html` lines 144-156)
- Added blackAndWhite to server-side theme validation (`server/server.js` line 5629)

## [2.2.6] - 2026-01-08

### Fixed

#### Exclude Deleted Pings from Wave Ping Counts (`server/database-sqlite.js` line 3320)

**Problem:**
- Deleted pings (soft-deleted with `deleted = 1`) were still counting toward wave ping totals
- Wave list showed inflated ping counts that included `"[Droplet deleted]"` entries
- This created confusion as the visible ping count didn't match the actual active pings
- Unread counts already correctly excluded deleted pings, creating inconsistency

**Solution:**
Modified the wave list query to exclude deleted pings from the count:

```sql
-- Before
(SELECT COUNT(*) FROM pings WHERE wave_id = w.id) as ping_count

-- After
(SELECT COUNT(*) FROM pings WHERE wave_id = w.id AND deleted = 0) as ping_count
```

**Impact:**
- Wave ping counts now accurately reflect only active (non-deleted) pings
- Consistent with unread count logic (which already excluded deleted pings)
- Users see accurate ping totals in wave lists
- Deleted pings remain recoverable (soft delete unchanged)

**Files Changed:**
- `server/database-sqlite.js` (line 3320): Added `deleted = 0` filter to ping count subquery

## [2.2.5] - 2026-01-08

### Changed

#### UI Cleanup: Consolidated Actions into Three-Dot Menus
Major interface redesign that consolidates wave and ping action buttons into organized dropdown menus, significantly reducing visual clutter while maintaining full functionality.

**Problem:**
- Wave headers had 4+ individual buttons (Archive, Decrypt, Settings, Delete) cluttering the interface
- Each ping displayed 7-8 action buttons, creating visual overwhelm
- Mobile users faced cramped interfaces with small, crowded buttons
- Essential actions like Reply and React were mixed with less-frequent actions
- Privacy badge could get lost among multiple buttons

**Solution:**
Implemented clean three-dot menu (⋮) system inspired by modern mobile interfaces, organizing actions by frequency of use.

#### Wave Header Changes (`client/FarholdApp.jsx` lines 7094, 8357-8503)

**Before:**
```
[← Back] Wave Title | [📦] [🔓] [⚙] [DELETE] [Privacy Badge]
```

**After:**
```
[← Back] Wave Title | [⋮ Menu] [Privacy Badge]
```

**Implementation:**
- Added `showWaveMenu` state (line 7094) for dropdown visibility
- Three-dot button (⋮) positioned just left of privacy badge
- Privacy badge remains prominently visible (farthest right)
- Dropdown menu with consistent styling:
  - Background: `var(--bg-elevated)`
  - Border: `var(--border-primary)` with 4px radius
  - Shadow: `0 4px 12px rgba(0, 0, 0, 0.3)`
  - Min width: 180px
  - z-index: 1000 for proper layering

**Menu Structure:**
1. **📦 Archive Wave** / **📬 Restore from Archive**
   - Available to all participants
   - Dynamically shows Archive or Restore based on wave state
   - Color: `var(--text-primary)`

2. **🔓 Decrypt Wave** (conditionally shown if `wave.encrypted`)
   - Available to all participants (not just creator)
   - Fixes edge case where deleted creator prevented decryption
   - Color: `var(--accent-orange)`
   - Disabled state when `decryptingWave` is true

3. **⚙ Wave Settings** (creator only)
   - Border-top separator to visually group creator-only actions
   - Opens WaveSettingsModal
   - Color: `var(--accent-teal)`

4. **✕ Delete Wave** (creator only)
   - Destructive action clearly separated
   - Color: `var(--accent-orange)`

**Behavior:**
- Click outside closes menu (stopPropagation on menu items)
- Hover effects: `background: var(--bg-hover)`
- Menu auto-closes after action selection
- Maintains all previous functionality

#### Ping Actions Changes (`client/FarholdApp.jsx` lines 4436, 4552-4763)

**Before:**
```
[↵ Reply] [▶ Collapse] [⤢ Focus] [⤴ Share] [◈ Burst] [✏ Edit] [✕ Delete] [😀 React]
```
*8 buttons per ping, overwhelming especially in long threads*

**After:**
```
[↵ Reply] [▶ Collapse] [⋮ Menu] [😀 React]
```
*4 visible elements, cleaner and more focused*

**Implementation:**
- Added `showPingMenu` state (line 4436) for dropdown visibility
- Reorganized action buttons by usage frequency
- Three-dot menu contains less-frequent but important actions
- Maintains opacity transition (0.6 → 1.0 on hover) for all visible buttons

**Always Visible Actions:**
1. **↵ Reply** - Most common action, always accessible
   - At depth limit: Shows **⤢ Focus** instead
   - Color: `var(--text-dim)`

2. **▶/▼ Collapse/Expand** - Essential for thread navigation
   - Shows child count when collapsed (e.g., "▶12")
   - Color: `var(--accent-amber)`

3. **⋮ More Actions Menu** - Gateway to additional actions
   - Color: `var(--text-dim)`
   - Min width: 140px
   - Same styling as wave menu

4. **😀 React** - Quick emoji responses
   - Opens reaction picker with quick reactions
   - Color: `var(--text-dim)`

**Menu Structure:**
1. **⤢ Focus** (shown if `hasChildren && !isAtDepthLimit`)
   - Deep dive into thread
   - Color: `var(--text-primary)`

2. **⤴ Share** (shown if `wave.privacy === 'public'`)
   - Share public pings
   - Color: `var(--text-primary)`

3. **◈ Burst** (always shown)
   - Create new wave from this ping
   - Color: `var(--accent-teal)`

4. **✏ Edit** (author only)
   - Border-top separator for author actions
   - Color: `var(--accent-amber)`

5. **✕ Delete** (author only)
   - Destructive action clearly separated
   - Color: `var(--accent-orange)`

**Behavior:**
- Menu hidden when editing a ping (`!isEditing`)
- Click outside closes menu
- Hover effects consistent with wave menu
- Menu auto-closes after action selection
- stopPropagation prevents unintended ping clicks

#### Technical Details

**State Management:**
- `showWaveMenu: boolean` - Controls wave header dropdown
- `showPingMenu: boolean` - Controls per-ping dropdown (each Droplet has its own)

**Styling Consistency:**
- Both menus use identical styling patterns
- Hover effect: `background: transparent` → `background: var(--bg-hover)`
- Icon + label layout: `display: flex, gap: 8px`
- Touch-friendly padding: `8px 12px`
- Font size: `0.8rem` for menu items

**Mobile Optimization:**
- Three-dot button has larger touch target on mobile
- Menu items have `10px 14px` padding on mobile
- Full-width menu items easy to tap
- No need to precisely hit small icon buttons anymore

**Accessibility:**
- All actions remain keyboard accessible
- Clear visual hierarchy with icons and labels
- Color-coded by action type (teal=primary, amber=edit, orange=destructive)
- Hover states provide clear feedback

#### Benefits

**User Experience:**
- ✨ **Cleaner interface** - 70% reduction in visible buttons
- 📱 **Better mobile UX** - Larger touch targets, less cramping
- 🎯 **Improved focus** - Essential actions (Reply, React) remain visible
- 🔍 **Better discoverability** - Icons + labels in menu vs icon-only buttons
- ♿ **Maintained functionality** - All features still accessible, better organized

**Visual Hierarchy:**
- Privacy badge now stands out prominently
- Wave title has more breathing room
- Thread structure clearer without button clutter
- Actions organized by frequency and importance

**Consistency:**
- Matches patterns from wave list three-dot menu
- Consistent menu styling throughout app
- Predictable behavior across different contexts

**Technical:**
- Cleaner component structure
- Easier to add new actions without cluttering UI
- Better separation of concerns (common vs author-only actions)
- Improved mobile performance (fewer DOM elements)

#### Files Changed
- `client/FarholdApp.jsx`
  - Line 7094: Added `showWaveMenu` state
  - Lines 8357-8503: Wave header three-dot menu implementation
  - Line 4436: Added `showPingMenu` state
  - Lines 4552-4763: Ping actions three-dot menu implementation

## [2.2.3] - 2026-01-08

### Added

#### GIF Search Pagination with Tenor API v2 Support
Added "Load More" button to GIF picker modal allowing users to browse beyond the initial 20 results. Implemented proper token-based pagination for Tenor API v2.

**Problem:**
- Initial implementation used numeric offsets which work for GIPHY but not Tenor
- Tenor API v2 requires token-based pagination (`next` token from previous response)
- Users saw the same 20 GIFs repeatedly when clicking "Load More" with Tenor provider
- Trending GIFs would also repeat on initial modal open

**Solution:**
Implemented dual pagination strategy supporting both GIPHY (numeric offset) and Tenor (token-based):

**Server Changes** (`server/server.js`):
1. **Modified `searchTenor()` helper** (lines 6361-6398):
   - Changed signature from `searchTenor(query, limit, offset)` to `searchTenor(query, limit, pos)`
   - Now returns `{ gifs: [...], next: 'token' }` instead of just array
   - Uses Tenor's `pos` parameter for token-based pagination
   - Returns Tenor's `next` token for subsequent requests

2. **Modified `trendingTenor()` helper** (lines 6431-6472):
   - Same token-based pagination structure
   - Returns `{ gifs: [...], next: 'token' }`
   - Logs pagination tokens for debugging

3. **Updated `/api/gifs/search` endpoint** (lines 6490-6555):
   - Accepts new `pos` query parameter for Tenor pagination tokens
   - Returns `pagination.next` in response for client to use in next request
   - Maintains backward compatibility with GIPHY's offset-based pagination

4. **Updated `/api/gifs/trending` endpoint** (lines 6558-6617):
   - Same `pos` parameter and `pagination.next` response structure
   - Logs token values for debugging

**Client Changes** (`client/FarholdApp.jsx`):
1. **Added token tracking** (lines 1218-1219):
   - `offsetRef` for GIPHY numeric offsets
   - `nextTokenRef` for Tenor pagination tokens
   - Both reset when modal opens or new search starts

2. **Modified `loadTrending()`** (lines 1234-1276):
   - Builds URL with `pos` parameter when `nextTokenRef` has a value
   - Stores `data.pagination.next` token from response
   - Determines `hasMore` based on token presence or result count
   - Console logs show offset and token values for debugging

3. **Modified `searchGifs()`** (lines 1278-1326):
   - Same token-based pagination logic
   - Appends `pos` parameter to URL when available
   - Stores and uses Tenor tokens across "Load More" clicks

**How It Works:**
```
Initial Request (Tenor):
  → Client: /api/gifs/trending?limit=20
  → Server: calls Tenor API without pos
  → Tenor: returns 20 GIFs + next="CAIQAA"
  → Client: stores next="CAIQAA"

Load More Click:
  → Client: /api/gifs/trending?limit=20&pos=CAIQAA
  → Server: calls Tenor API with pos="CAIQAA"
  → Tenor: returns next 20 GIFs + next="CBAQAA"
  → Client: appends to existing GIFs, stores next="CBAQAA"

Continues until Tenor returns no next token...
```

**User Experience:**
- Initial load: 20 GIFs from Tenor/GIPHY
- Click "LOAD MORE GIFs": **Different** 20 GIFs appended below
- Works for both search results and trending GIFs
- Shows "Loading more..." text while fetching
- Button disappears when no more results available
- Mobile-friendly: Full-width button on mobile, auto-width on desktop
- Fixed: Trending GIFs now show fresh results when opening modal

**Technical Details:**
- Tenor tokens are opaque strings (e.g., "CAIQAA") managed server-side by Tenor
- GIPHY continues using numeric offsets (0, 20, 40, etc.)
- Both pagination methods coexist in same codebase
- When `provider='both'`, uses Tenor tokens since GIPHY supports both methods
- Console logging helps debug pagination state

**Files Changed:**
- `server/server.js` (lines 6358-6617):
  - Modified `searchTenor()` and `trendingTenor()` helpers
  - Updated `/api/gifs/search` and `/api/gifs/trending` endpoints
- `client/FarholdApp.jsx` (lines 1207-1520):
  - Added `nextTokenRef` for token tracking
  - Modified `loadTrending()` and `searchGifs()` with token support
  - Added "Load More" button UI

**Testing:**
- ✅ GIPHY pagination with numeric offsets
- ✅ Tenor pagination with next tokens
- ✅ Search results load more correctly
- ✅ Trending GIFs load more correctly
- ✅ Trending GIFs refresh on modal open
- ✅ Console logs show token progression

### Fixed

#### E2EE Key Distribution for New Participants
Fixed issue where adding participants to encrypted waves would fail silently, leaving new members unable to read messages.

**Problem Statement:**
- When adding participants to encrypted waves, key distribution could fail if:
  1. The person adding the participant hadn't loaded the wave recently (wave key not in cache)
  2. The new participant didn't have E2EE enabled
  3. Network issues during key distribution
- Failures were caught and shown as warnings, but participants were still added
- New participants would see encrypted gibberish instead of readable messages

**Root Cause:**
The `distributeKeyToParticipant()` function required the wave key to be in local cache:
```javascript
const waveKey = waveKeyCacheRef.current.get(waveId);
if (!waveKey) {
  throw new Error('Wave key not found in cache - reload the wave first');
}
```
If the user hadn't recently viewed the encrypted wave, the key wouldn't be cached.

**Solution (Option D - Automatic Key Refresh):**
Modified `InviteToWaveModal.handleInvite()` to:
1. **Pre-fetch wave key** before attempting to add any participants
2. **Block participant addition** if key fetch fails for encrypted waves
3. **Show clear error messages** for different failure scenarios
4. **Provide detailed warnings** when key distribution fails per-participant

**Implementation Details** (client/FarholdApp.jsx:6597-6671):

1. **Pre-fetch wave key** (lines 6608-6620):
```javascript
// If wave is encrypted, ensure we have the wave key cached
if (wave.encrypted && e2ee.isUnlocked) {
  try {
    console.log(`E2EE: Pre-fetching wave key for ${wave.id}...`);
    await e2ee.getWaveKey(wave.id);
    console.log(`E2EE: Wave key cached successfully`);
  } catch (keyErr) {
    console.error('E2EE: Failed to fetch wave key:', keyErr);
    setLoading(false);
    showToast('Cannot add participants: Failed to load encryption key...', 'error');
    return; // Block entire operation
  }
}
```

2. **Better error handling per participant** (lines 6638-6649):
- Distinguishes between different error types:
  - User doesn't have E2EE enabled: `"doesn't have encryption enabled"`
  - Wave key still not available: `"encryption key distribution failed"`
  - Other errors: Shows specific error message
- Collects warnings separately from fatal errors
- Still adds participant but shows clear warning about encryption failure

3. **Enhanced user feedback** (lines 6665-6667):
```javascript
if (e2eeWarnings.length > 0) {
  showToast(`⚠️ ${e2eeWarnings.join('; ')}`, 'warning');
}
```

**User Experience Improvements:**
- ✅ **Automatic**: No need to manually reload wave before adding participants
- ✅ **Clear errors**: If key fetch fails, shows: "Cannot add participants: Failed to load encryption key for this wave. Try reloading the wave first."
- ✅ **Specific warnings**: Tells user exactly why key distribution failed per participant:
  - "Alice doesn't have encryption enabled - they won't be able to read messages"
  - "Bob added but encryption key distribution failed - they won't be able to read messages"
- ✅ **Prevents confusion**: Users understand immediately when encryption will/won't work
- ✅ **Graceful degradation**: If one participant fails, others can still be added successfully

**Technical Details:**
- Uses existing `e2ee.getWaveKey()` which fetches from server if not cached
- Wave key remains cached after fetch for subsequent participants
- Logging helps debug E2EE issues: "E2EE: Pre-fetching wave key", "E2EE: Successfully distributed key to {user}"
- Error messages help users understand E2EE requirements

**Files Changed:**
- `client/FarholdApp.jsx` (lines 6597-6671):
  - Modified `InviteToWaveModal.handleInvite()` function
  - Added pre-fetch wave key logic
  - Enhanced error handling and user feedback
  - Added detailed E2EE warnings array

**Testing Scenarios:**
- ✅ Adding participant to encrypted wave (key in cache) → Success
- ✅ Adding participant to encrypted wave (key not in cache) → Auto-fetches, then succeeds
- ✅ Adding participant without E2EE enabled → Shows warning, participant added
- ✅ Network failure during key distribution → Shows specific error, participant still added
- ✅ Cannot fetch wave key at all → Blocks addition, shows error, no participants added

## [2.2.2] - 2026-01-07

### Fixed

#### Critical: Read/Unread Count Synchronization
Fixed critical issue where marking pings as read would update the database but not update the unread counts in the notification bell or wave list, forcing users to manually click each notification to clear counts.

**Problem Statement:**
- Clicking on a ping would mark messages as read in the database
- Unread counts in the notification bell and wave list would not update
- Users had to manually click each notification in the bell to force count updates
- The two tracking systems (notifications and ping reads) were out of sync

**Root Causes Identified:**
1. **Incomplete Event Broadcasting**: Server only broadcast `unread_count_update` event when notifications existed
2. **Race Conditions**: Client had overlapping `loadWaves()` API calls with no coordination
3. **Redundant Event Handlers**: Multiple event types all calling `loadWaves()` independently
4. **No Debouncing**: Rapid WebSocket events created "thundering herd" problem

**Server-Side Fixes** (`server/server.js`, `server/database-sqlite.js`):
- **Always broadcast `unread_count_update`** when marking pings read (line 12423)
  - Previously only broadcast when `notificationsMarked > 0`
  - Now broadcasts every time to ensure UI consistency
  - File: `server/server.js` (lines 12415-12426)

- **Enhanced wave read endpoint** (lines 11268-11278)
  - Marks all notifications for the wave via `markNotificationsReadByWave()`
  - Broadcasts both `unread_count_update` and `wave_read` events
  - Ensures complete synchronization between systems
  - File: `server/server.js` (lines 11268-11281)

- **Added `markNotificationsReadByWave()` database method** (lines 4872-4879)
  - Bulk marks all notifications for a specific wave as read
  - Complements existing per-ping notification marking
  - File: `server/database-sqlite.js` (lines 4871-4879)

**Client-Side Fixes** (`client/FarholdApp.jsx`):
- **Removed duplicate API calls** (lines 16974-16978)
  - `droplet_read` and `wave_read` events no longer call `loadWaves()` directly
  - Events now wait for `unread_count_update` which handles all refreshing
  - Eliminates race conditions from overlapping requests
  - Proper event chaining: `droplet_read` → `unread_count_update` → refresh

- **Added debouncing to `loadWaves()`** (lines 16892-16928)
  - Tracks if a load is already in progress using `useRef`
  - Queues subsequent calls with 300ms debounce if busy
  - Prevents thundering herd problem from multiple simultaneous events
  - Uses `loadWavesTimerRef` and `loadWavesInProgressRef` for coordination

**Event Flow (After Fix):**
```
User marks ping as read
    ↓
Server marks in database
    ↓
Server broadcasts: unread_count_update (ALWAYS)
    ↓
Server broadcasts: droplet_read (for UI consistency)
    ↓
Client receives unread_count_update
    ↓
Client refreshes: notification bell + wave list (with debouncing)
    ↓
UI fully synchronized ✓
```

**Testing:**
Confirmed working across all scenarios:
- ✅ Mark individual pings as read - counts update immediately
- ✅ Mark entire waves as read - counts update correctly
- ✅ Click notifications in bell - wave list updates properly
- ✅ Real-time synchronization across multiple browser tabs
- ✅ No race conditions or missed updates

**Technical Details:**
- Single source of truth: `unread_count_update` event handles all count refreshes
- Proper event chaining prevents duplicate work
- Debouncing prevents overlapping API calls
- Both notification and ping-unread systems update atomically

**Performance Improvements:**
- Reduced API call frequency through debouncing
- Eliminated redundant database queries
- Better WebSocket event coordination
- More predictable UI update behavior

**Files Changed:**
- `client/FarholdApp.jsx` - Debouncing and event handler improvements
- `client/package.json` - Version 2.2.2
- `server/server.js` - Event broadcasting fixes
- `server/database-sqlite.js` - Bulk notification marking method
- `server/package.json` - Version 2.2.2

## [2.2.1] - 2026-01-07

### Fixed

#### Wave Categories - Mobile Support and Critical Bug Fixes
Post-deployment fixes for wave categories feature introduced in v2.2.0.

**Mobile Support Improvements:**
- **Mobile "Manage Categories" Button**: Added settings button to mobile view with touch-friendly sizing (44px minimum)
  - Previously hidden with `!isMobile` condition
  - Now displays as "⚙" icon on mobile, full "⚙ MANAGE" text on desktop
  - File: `client/FarholdApp.jsx` (lines 4086-4103)

- **Mobile/PWA Wave Organization**: Implemented 3-dot menu (⋮) as alternative to drag-and-drop
  - HTML5 drag-and-drop doesn't work reliably on touch devices
  - Added menu button to each wave item with dropdown options:
    - Pin/unpin wave
    - Move to category (shows all available categories)
  - Click-outside handler to auto-close menu
  - File: `client/FarholdApp.jsx` (lines 3922-4027)

**UI/UX Improvements:**
- **Unread Badge Positioning**: Moved notification and unread count badges to the left of the menu button
  - Improves visual hierarchy and clarity
  - Badges now appear before the action button
  - File: `client/FarholdApp.jsx` (lines 3911-3920)

**Critical Bug Fixes:**
- **Category Reordering 400 Error**: Fixed Express route ordering issue preventing category reordering
  - **Root Cause**: The parameterized route `/api/wave-categories/:id` was defined before the literal route `/api/wave-categories/reorder`
  - Express matches routes sequentially, so `:id` was matching the string "reorder" before the specific handler could execute
  - **Solution**: Moved `/api/wave-categories/reorder` route definition to line 11382 (before `:id` route at line 11440)
  - Added comment: "MUST be before :id route to avoid matching 'reorder' as an id"
  - File: `server/server.js` (lines 11382-11423)

- **Activity Logging**: Added activity logging for category reorder operations
  - File: `server/server.js` (line 11416)

**Code Cleanup:**
- Removed extensive debug logging added during troubleshooting:
  - Removed request logging middleware
  - Removed body buffer verification
  - Removed JSON parsing error handlers
  - Cleaned up client-side debug console.log statements
  - Cleaned up database method debug logging
  - Files: `server/server.js`, `server/database-sqlite.js`, `client/FarholdApp.jsx`

**Testing:**
Confirmed working on:
- ✅ PWA mobile (iOS/Android)
- ✅ PWA desktop
- ✅ Desktop browser (Chrome, Firefox, Safari)
- ✅ Non-PWA mobile browsers

**Technical Details:**
- Express route matching is sequential - more specific routes must be defined before parameterized routes
- Touch devices don't support HTML5 drag-and-drop API reliably, requiring alternative UI patterns
- The 3-dot menu pattern provides consistent UX across all platforms

## [2.2.0] - 2026-01-07

### Added

#### Wave List Organization with Custom Categories
Complete wave organization system allowing users to create custom categories to organize their waves, with pinned waves, drag-and-drop functionality, collapsible groups, and group-level notifications.

**Features:**
- **Custom Categories**: Create user-defined categories (e.g., "Work", "Personal", "Projects") with custom names and colors
- **Pinned Waves**: Pin important waves to keep them always visible at the top of the list
- **Drag-and-Drop**: Move waves between categories using drag-and-drop (desktop) or long-press menu (mobile)
- **Collapsible Groups**: Collapse/expand categories to manage screen space, with state persisting across sessions
- **Group-Level Notifications**: See unread count badges at both wave and category level
- **Visual Organization**: Color-coded categories with wave counts and unread indicators
- **Per-User System**: Each user has their own category structure independent of other participants

**User Experience:**
```
┌─────────────────────────────────────┐
│ WAVES            [MANAGE] [📦] [+NEW]│
├─────────────────────────────────────┤
│ ⭐ PINNED (3)                    [▼] │
│   📌 Important Wave            (2)   │
│   📌 Quick Access              (1)   │
├─────────────────────────────────────┤
│ 💼 WORK (5)                      [▼] │
│   • Team Standup              (12)  │
│   • Project Alpha             (3)   │
├─────────────────────────────────────┤
│ 👥 PERSONAL (2)                  [▼] │
│   • Family Chat               (5)   │
├─────────────────────────────────────┤
│ 📂 UNCATEGORIZED (1)             [▼] │
│   • Random Wave               (0)   │
└─────────────────────────────────────┘
```

**Technical Implementation:**

**Database Schema** (`server/schema.sql`):
- **New Table: `wave_categories`** - Stores user-defined categories
  - Fields: id, user_id, name, color, sort_order, collapsed, created_at, updated_at
  - UNIQUE constraint on (user_id, name) prevents duplicate category names
  - Indexed on user_id and sort_order for fast lookups

- **New Table: `wave_category_assignments`** - Maps waves to categories per user
  - Fields: user_id, wave_id, category_id (nullable), assigned_at
  - PRIMARY KEY (user_id, wave_id) ensures one category per wave
  - category_id NULL represents uncategorized waves
  - Indexed on user_id, category_id, and wave_id

- **Enhanced: `wave_participants`** table
  - Added `pinned INTEGER DEFAULT 0` column for wave pinning
  - Indexed on (user_id, pinned) for fast pinned wave queries

**Database Methods** (`server/database-sqlite.js`):
- `getCategoriesForUser(userId)` - Fetch all categories with wave counts and unread counts
- `createCategory(userId, data)` - Create new category with validation
- `updateCategory(categoryId, userId, data)` - Update category name, color, or collapsed state
- `deleteCategory(categoryId, userId)` - Delete category with safety checks
- `reorderCategories(userId, categoryOrders)` - Bulk update category sort order
- `assignWaveToCategory(waveId, userId, categoryId)` - Assign wave to category
- `getWaveCategoryAssignment(waveId, userId)` - Get current category assignment
- `pinWaveForUser(waveId, userId, pinned)` - Pin/unpin wave for user
- Modified `getWavesForUser()` - Enhanced to JOIN category data and pinned status

**API Endpoints** (`server/server.js`):
- `GET /api/wave-categories` - List user's categories
- `POST /api/wave-categories` - Create new category
- `PUT /api/wave-categories/:id` - Update category (name, color, collapsed state)
- `DELETE /api/wave-categories/:id` - Delete category
- `PUT /api/wave-categories/reorder` - Reorder categories
- `PUT /api/waves/:waveId/category` - Assign wave to category
- `PUT /api/waves/:waveId/pin` - Pin/unpin wave

**WebSocket Events** (Real-time Updates):
- `category_created` - New category created
- `category_updated` - Category modified
- `category_deleted` - Category removed
- `categories_reordered` - Category order changed
- `wave_category_changed` - Wave moved between categories
- `wave_pinned_changed` - Wave pinned/unpinned

**Client Components** (`client/FarholdApp.jsx`):
- **WaveCategoryList** (lines 3822-4069) - Main category list component
  - Groups waves by category with pinned section
  - Renders collapsible sections for each category
  - Implements drag-and-drop handlers
  - Calculates group-level unread counts
  - Shows "Uncategorized" section for waves without category

- **CategoryManagementModal** (lines 5360-5595) - Category CRUD interface
  - Create new categories with name and color selection
  - Rename/delete existing categories
  - View wave counts and unread counts per category
  - Color picker with Farhold theme colors
  - Inline editing with Enter/Escape keyboard shortcuts

- **Enhanced WaveList** (lines 4071-4213) - Updated to use categories
  - Conditionally renders WaveCategoryList if categories exist
  - Falls back to flat list if no categories
  - Added "Manage Categories" button
  - Passes all category handlers to child components

- **State Management** (lines 16626-16627, 16751-16813) - Category state
  - `waveCategories` state for storing user's categories
  - `categoryManagementOpen` state for modal visibility
  - `loadCategories()` - Fetch categories from API
  - `handleCategoryToggle()` - Toggle collapse state with optimistic UI update
  - `handleWaveMove()` - Move wave between categories
  - `handleWavePin()` - Pin/unpin wave with immediate local state update

- **WebSocket Integration** (lines 16913-16922) - Real-time category updates
  - Handles all category-related WebSocket events
  - Automatically reloads categories and waves on changes
  - Maintains sync across multiple clients

**Migration** (`server/database-sqlite.js` lines 1207-1299):
- Automated migration runs on server startup via `applySchemaUpdates()`
- Creates all tables and indexes automatically
- Creates default "General" category for all existing users
- Backward compatible - runs safely on existing databases
- Idempotent - checks if tables exist before running

**How It Works:**
1. User creates categories via "Manage Categories" button
2. Waves can be dragged into categories or moved via API
3. Categories are rendered as collapsible sections with CollapsibleSection component
4. Pinned waves always appear at top regardless of category
5. Category collapsed state persists in database per user
6. Real-time WebSocket events keep all clients synchronized
7. Archive toggle works across all categories

**Design Decisions:**
- **Per-User Categories**: Each user organizes their wave list independently
- **One Category Per Wave**: Simplifies mental model and UI (no multi-assignment)
- **Pinned Section**: Always visible at top, spans all categories
- **Uncategorized Fallback**: Waves without category go to "Uncategorized" section
- **Server-Side State**: Collapsed state stored in database for cross-device persistence
- **Archive Compatibility**: Archive toggle applies across all categories
- **Federation Safe**: Category data is local-only, doesn't affect cross-server waves

**Files Modified:**
- `server/schema.sql` - Added wave_categories, wave_category_assignments tables, pinned column
- `server/database-sqlite.js` - Added 9 category methods, modified getWavesForUser (lines 3771-4003, 3222-3302)
- `server/server.js` - Added 7 API endpoints with WebSocket broadcasts (lines 11295-11576)
- `client/FarholdApp.jsx` - Added WaveCategoryList, CategoryManagementModal, state management
- `server/package.json` - Version 2.2.0
- `client/package.json` - Version 2.2.0

**Migration:**
- Automatic migration on server startup via `applySchemaUpdates()` method
- Checks if `wave_categories` table exists before running
- Zero downtime deployment
- Backward compatible with existing waves
- Default "General" category auto-created for all users
- Migration integrated in `database-sqlite.js` lines 1207-1299

## [2.1.1] - 2026-01-06

### Added

#### Breadcrumb Navigation for Burst Waves
One-level breadcrumb navigation that shows the parent wave when viewing a burst wave, making it easy to navigate back to context.

**Features:**
- **Clickable Parent Link**: Parent wave title displayed as clickable link above current wave title
- **One-Level Back**: Shows immediate parent only (burst of burst shows nearest parent, not full chain)
- **Access Controlled**: Breadcrumb only appears if user has permission to view parent wave
- **Visual Design**: Teal accent color with arrow (→) separator matching Farhold aesthetic
- **Smart Display**: Long titles truncated with ellipsis (max 200px), tooltip shows full title on hover
- **Responsive**: Works on mobile and desktop layouts

**User Experience:**
```
[← Back] [Parent Wave Title →]
         Current Burst Wave Title
         2 participants • 5 pings
```

**Technical Implementation:**
- **Server Enhancement** (`server/server.js`):
  - GET `/api/waves/:id` endpoint now includes `parent_wave` field for burst waves
  - Returns `{ id, title }` of parent wave if `wave.brokenOutFrom` exists
  - Access control enforced - only returns parent info if user can access it
  - Added lines 10746-10756, 10795

- **Client Component** (`client/FarholdApp.jsx`):
  - Breadcrumb UI added to WaveView header component
  - Positioned above wave title with smaller, muted styling
  - Uses existing `onNavigateToWave` callback for navigation
  - Conditional rendering based on `waveData.parent_wave` presence
  - Added lines 7341-7373

**How It Works:**
1. When loading a wave, server checks if `brokenOutFrom` exists
2. If yes, fetches parent wave and verifies user access
3. Returns parent wave ID and title in API response
4. Client displays breadcrumb link above wave title
5. Click navigates to parent using standard wave navigation

**Files Modified:**
- `server/server.js` - Enhanced `/api/waves/:id` endpoint with parent wave lookup
- `client/FarholdApp.jsx` - Added breadcrumb UI component to WaveView header

**Migration:**
- No database changes required (uses existing `broken_out_from` column)
- Backward compatible with all existing waves
- Zero downtime deployment

#### Production Bot Configuration
Added production bot integration settings to `.env.example` for automated release announcements from development to production environments.

**Environment Variables Added:**
```bash
# Production Bot Integration (v2.1.0)
FARHOLD_PROD_URL=https://app.farhold.com
FARHOLD_PROD_BOT_KEY=fh_bot_your-key-here
FARHOLD_PROD_UPDATES_WAVE_ID=your-wave-id-here
```

**Use Case:**
Enables development environments to post automated release announcements to production Farhold servers using bot API keys.

**Files Modified:**
- `server/.env.example` - Added production bot configuration section

### Fixed

#### Burst Waves from Crew Waves Not Appearing in Wave List
Fixed critical bug where burst waves created from crew/group waves weren't visible in the wave list for participants who weren't crew members.

**Problem:**
When a ping was burst out of a crew wave:
1. The new burst wave inherited `privacy='crew'` from the parent wave
2. The new burst wave inherited `crew_id` from the parent wave
3. Participants were added to `wave_participants` table
4. **But**: The wave list query only checks crew membership for crew waves, not `wave_participants`
5. **Result**: Non-crew participants couldn't see the burst wave in their wave list

**Root Cause:**
The `getWavesForUser()` query has this logic:
```sql
WHERE (
  w.privacy = 'public'
  OR (w.privacy = 'private' AND wp.user_id IS NOT NULL)
  OR ((w.privacy = 'crew' OR w.privacy = 'group') AND w.crew_id IN (...crew IDs...))
)
```

For crew waves, it checks crew membership via `crew_id`, not the `wave_participants` table. So burst waves with crew privacy weren't visible to non-crew participants even though they were explicitly added as participants.

**Solution:**
Burst waves are now **always created as private waves** with explicit participants, regardless of parent wave privacy. This makes conceptual sense - bursts are focused subset conversations, not crew-wide discussions.

**Code Change** (`server/database-sqlite.js:3542-3543`):
```javascript
// Before:
privacy: originalWave.privacy || 'private',  // Inherited crew privacy
crew_id: originalWave.groupId || null,       // Inherited crew ID

// After:
privacy: 'private', // Always private for burst waves (v2.1.1 fix)
crew_id: null,      // No crew_id - use explicit participants instead
```

**Impact:**
- ✅ Burst waves now appear in wave list for all invited participants
- ✅ Conceptually correct: bursts are participant-based, not crew-based
- ✅ Consistent behavior across all parent wave types (private, public, crew)
- ✅ No breaking changes to existing functionality
- ✅ Only affects newly created burst waves

**Migration:**
- No database migration required
- Existing burst waves retain their current privacy settings
- Only new burst waves use the updated logic

**Files Modified:**
- `server/database-sqlite.js` - Lines 3542-3543 in `breakoutDroplet()` method

### Technical Details

**API Response Enhancement:**
```javascript
// GET /api/waves/:id response now includes:
{
  ...wave,
  parent_wave: {
    id: "wave-abc123",
    title: "Original Wave Title"
  } // null if not a burst wave or user can't access parent
}
```

**Breadcrumb Component Styling:**
- Font size: 0.7rem (smaller than wave title)
- Color: `var(--text-dim)` for text, `var(--accent-teal)` for link
- Max width: 200px with ellipsis overflow
- Gap: 6px between elements
- Margin bottom: 4px from wave title

**Performance:**
- Single additional DB query per wave view (only if burst wave)
- Query uses existing index on `waves.id`
- Access control check uses existing `canAccessWave()` method
- Minimal impact on page load time

### Benefits

**User Experience:**
- Easier navigation between related waves
- Clear visual hierarchy of burst wave relationships
- One-click return to context without browser back button
- Better understanding of wave conversation flow

**Technical:**
- Backward compatible with existing waves
- No database migrations required
- Uses existing wave relationship data
- Clean separation of concerns (server/client)

---

## [2.1.0] - 2026-01-06

### Added

#### Bot/Webhook System
Comprehensive automated posting system allowing external services and scripts to post into Farhold waves with full E2EE support.

**Authentication:**
- **API Key System**: Static token-based authentication with `fh_bot_` prefix
- **256-bit Security**: API keys generated with `crypto.randomBytes(32)` (64 hex characters)
- **SHA-256 Hashing**: Keys hashed before storage, never stored in plaintext
- **One-Time Display**: API keys shown once at creation with copy-to-clipboard functionality
- **Bearer Token Format**: Standard `Authorization: Bearer fh_bot_...` header authentication

**Bot Management (Admin-Only):**
- **BotsAdminPanel Component**: Full admin UI for bot lifecycle management
- **Create Bot Modal**: Name, description, and optional webhook configuration
- **Bot Details Modal**: Manage bot information, permissions, and wave access
- **API Key Display Modal**: Secure one-time display of newly generated keys
- **Regenerate Keys**: Invalidate old keys and generate new ones
- **Status Management**: Activate, suspend, or delete bots
- **Statistics Display**: Track total pings, API calls, and wave access per bot

**Bot API Endpoints** (require bot authentication):
- `POST /api/bot/ping` - Create ping in wave (returns bot-formatted ping data)
- `GET /api/bot/waves` - List all accessible waves
- `GET /api/bot/waves/:id` - Get wave details with recent pings
- `GET /api/bot/waves/:id/key` - Get encrypted wave key for E2EE waves

**Admin Bot Management Endpoints** (require ADMIN role):
- `POST /api/admin/bots` - Create bot (returns API key once)
- `GET /api/admin/bots` - List all bots with stats
- `GET /api/admin/bots/:id` - Get bot details
- `PATCH /api/admin/bots/:id` - Update bot (name, description, status)
- `DELETE /api/admin/bots/:id` - Delete bot (cascade deletion)
- `POST /api/admin/bots/:id/regenerate` - Regenerate API key
- `POST /api/admin/bots/:id/permissions` - Grant wave access (can_post, can_read)
- `DELETE /api/admin/bots/:id/permissions/:waveId` - Revoke wave access

**Webhook Integration:**
- `POST /api/webhooks/:botId/:webhookSecret` - Receive external webhooks
- **Secret Validation**: Each bot has unique webhook secret for authentication
- **50KB Payload Limit**: Prevents abuse from oversized webhook payloads
- **Permission Enforcement**: Webhooks respect bot wave permissions
- **URL Display**: Webhook endpoint URL shown in bot details modal

**End-to-End Encryption Support:**
- **Bot Keypairs**: ECDH P-384 keypairs generated for each bot
- **Private Key Encryption**: Bot private keys encrypted with master bot key (`BOT_MASTER_KEY` env var)
- **Wave Key Distribution**: Bots receive encrypted wave keys via `bot_wave_keys` table
- **E2EE Posting**: Bots can post encrypted pings to encrypted waves
- **Key Version Support**: Multi-version key support for reading after rotation
- **Automatic Key Distribution**: Wave permissions automatically distribute encryption keys

**Security Features:**
- **Rate Limiting**: 300 requests/minute per bot (5x higher than user limit)
- **Content Sanitization**: All bot-posted content sanitized with `sanitizeMessage()`
- **Permission Checks**: Wave-level access control (can_post, can_read)
- **Activity Logging**: All bot operations logged to `activity_log` table
- **Status Validation**: Only active bots can use API (suspended/revoked bots blocked)
- **Webhook Secret**: Cryptographically secure webhook authentication
- **Admin-Only Management**: Only admins can create/modify/delete bots

**Bot Ping Format:**
Bot pings use special author format to distinguish from user pings:
```javascript
{
  authorId: "bot:{botId}",
  sender_name: "[Bot] {botName}",
  sender_handle: "{botName-slugified}",
  sender_avatar: "🤖",
  isBot: true,
  botId: "{botId}"
}
```

**Database Schema:**
Three new tables added:
- `bots` - Bot identity, API key hash, stats, E2EE keypair, webhook secret
- `bot_permissions` - Wave-level access control per bot
- `bot_wave_keys` - Encrypted wave keys for E2EE support

**Database Methods:**
- `createBot()` - Create new bot with API key hash
- `getBot()` - Get bot by ID
- `findBotByApiKeyHash()` - Find bot by hashed API key
- `getAllBots()` - List all bots
- `updateBot()` - Update bot metadata
- `deleteBot()` - Delete bot (cascade to permissions and keys)
- `regenerateBotApiKey()` - Regenerate API key hash
- `updateBotStats()` - Track API calls and ping counts
- `grantBotPermission()` - Grant wave access
- `revokeBotPermission()` - Revoke wave access
- `botCanAccessWave()` - Check bot permission
- `getBotPermissions()` - Get all bot permissions
- `getBotWaves()` - Get accessible waves for bot
- `createBotWaveKey()` - Store encrypted wave key
- `getBotWaveKey()` - Retrieve encrypted wave key

**Server Middleware:**
- `authenticateBotToken()` - JWT-style bot authentication middleware
- `botLimiter` - Rate limiter for bot endpoints (300 req/min)
- `hashToken()` - SHA-256 token hashing utility

**UI Components:**
- **BotsAdminPanel** (542 lines) - Main bot management interface
  - Bot list with stats display
  - Create bot modal with webhook toggle
  - API key display modal with copy button
  - Status management actions
  - Responsive mobile layout
- **BotDetailsModal** (309 lines) - Bot configuration interface
  - Bot information display
  - Webhook endpoint URL with copy button
  - Wave permissions list
  - Add/revoke wave permissions modal
  - Permission statistics
  - Mobile-optimized layout

**Admin UI Integration:**
- Bot management panel added to Profile Settings admin section
- Accessible via "Bots" toggle in admin panel
- Same collapsible pattern as other admin panels
- Restricted to admin role users only

**Example Usage:**
```bash
# Create Bot (Admin)
curl -X POST https://farhold.com/api/admin/bots \
  -H "Authorization: Bearer {admin-jwt}" \
  -H "Content-Type: application/json" \
  -d '{"name": "GitHub Bot", "description": "Posts commit notifications", "enableWebhook": true}'

# Post Ping (Bot)
curl -X POST https://farhold.com/api/bot/ping \
  -H "Authorization: Bearer fh_bot_abc123..." \
  -H "Content-Type: application/json" \
  -d '{"waveId": "wave-xyz", "content": "Build passed! ✅"}'

# Webhook (External)
curl -X POST https://farhold.com/api/webhooks/{botId}/{secret} \
  -H "Content-Type: application/json" \
  -d '{"waveId": "wave-xyz", "content": "Alert: Server down!"}'
```

### Technical Details

**Files Modified:**
- `server/schema.sql` - Added 3 new tables (bots, bot_permissions, bot_wave_keys)
- `server/database-sqlite.js` - Added bot migration and 15+ database methods
- `server/server.js` - Added bot middleware, admin endpoints, bot API, webhook receiver
- `client/FarholdApp.jsx` - Added BotsAdminPanel and BotDetailsModal components

**Migration:**
- Auto-migration on server startup via `applySchemaUpdates()`
- Creates tables if not exist (no manual migration required)
- Backward compatible with existing waves/pings

**Environment Variables:**
```bash
BOT_MASTER_KEY=your-secret-key  # Optional: For encrypting bot private keys
```

**Rate Limits:**
- Bot API endpoints: 300 requests/minute
- User API endpoints: 60 requests/minute (unchanged)

**Activity Logging:**
All bot operations logged with `bot:{botId}` as user_id:
- Bot creation/deletion
- API key regeneration
- Permission grants/revokes
- Ping creation
- Webhook posts

### Security Considerations

**What's Protected:**
- API keys never stored in plaintext (SHA-256 hashed)
- API keys displayed once at creation only
- Bot operations require active status (suspended bots blocked)
- Wave permissions enforced before all operations
- Content sanitized before storage and broadcast
- Webhook secrets cryptographically secure
- Rate limiting prevents abuse

**Best Practices:**
- Store API keys securely (environment variables, secrets managers)
- Regenerate keys if compromised
- Grant minimum necessary permissions per bot
- Monitor bot activity via activity log
- Suspend bots instead of deleting (preserves audit trail)
- Use webhooks only when necessary (API keys preferred)

### Known Limitations

**v2.1.0 Scope:**
- Bots are local-only (no federation support)
- Bots cannot create waves (permission flag exists for future)
- E2EE wave key distribution requires manual permission grant (auto-distribution coming in v2.1.1)
- No bot analytics dashboard (statistics shown in bot list only)
- No scheduled pings (cron-like feature planned for v2.2.0)

**Future Enhancements (v2.2.0+):**
- Bot wave creation permission
- Bot analytics dashboard
- Advanced webhook formats (Slack, Discord, GitHub)
- Bot command parsing (e.g., `/bot-name command`)
- Scheduled pings (cron-like)
- Federation bot support

---

## [2.0.5] - 2026-01-05

### Added

#### Configurable Session Expiration
Session duration is now configurable at login/registration to balance security and convenience.

**Security Enhancement:**
- **Default session duration reduced from 7 days to 24 hours** for improved security
- Sessions now have hard expiration times that cannot be bypassed, even if browser tabs remain open
- Prevents indefinite session persistence from forgotten open tabs

**User-Selectable Duration:**
- Users can choose session duration at login/register:
  - **24 hours** (recommended, default)
  - **7 days** (convenience)
  - **30 days** (maximum convenience)
- Selection preserved through MFA verification flow
- Session duration selector added to login and registration forms

**Session Management UI:**
- Active sessions now display expiration countdown ("Expires in 23h")
- New `formatExpirationDate()` helper formats future dates with time-remaining countdown
- Sessions show "Expired" if already past expiration time

**Technical Implementation:**
- Added `SESSION_DURATIONS` constant with allowed durations (24h, 7d, 30d)
- Added `getSessionDuration()` validation function on server
- Updated `/api/auth/login` endpoint to accept `sessionDuration` parameter
- Updated `/api/auth/register` endpoint to accept `sessionDuration` parameter
- Updated `/api/auth/mfa/verify` endpoint to use stored `sessionDuration` from challenge
- Fixed `/api/auth/sessions` endpoint to include `expiresAt` field in response
- Database migration adds `session_duration TEXT DEFAULT '24h'` to `mfa_challenges` table
- Updated `schema.sql` for fresh installations
- Existing sessions continue to work until their original expiration

**Files Changed:**
- `server/server.js` - Session duration validation and endpoint updates
- `server/database-sqlite.js` - Database migration and `createMfaChallenge()` update
- `server/schema.sql` - Schema update for new installations
- `server/.env.example` - Updated JWT_EXPIRES_IN default and documentation
- `client/FarholdApp.jsx` - Session duration selector UI and auth function updates

---

## [2.0.3] - 2026-01-04

### Added

#### Crawl Bar: Pause & Drag Interaction
Interactive crawl bar that allows users to pause and manually scroll through content.

**Features:**
- **Pause on hover/touch**: Animation pauses when user hovers (desktop) or touches (mobile)
- **Drag to scroll**: Click and drag left/right to manually scroll through content
  - Drag right → see earlier content (scroll backwards)
  - Drag left → see later content (scroll forwards)
  - Seamless wrapping at content boundaries
- **Auto-resume**: Animation resumes from current position after 3 seconds of no interaction
- **Visual indicators**:
  - Amber border glow when paused
  - Pause icon (⏸) displayed in corner when paused
  - Drag arrows (◀ ▶) shown while actively dragging
  - Cursor changes to grab/grabbing during interaction

**Technical:**
- Uses Web Animations API `currentTime` property for precise position control
- Pixel-to-time conversion for smooth drag-to-scroll mapping
- Global mouse event listeners for drag beyond component bounds
- Touch event support for mobile devices
- User-select disabled to prevent text selection during drag

---

## [2.0.2] - 2026-01-03

### Added

#### Firefly Easter Eggs (Phase 1)
Firefly-themed messages woven throughout the UI to reinforce brand identity. The Firefly aesthetic is always on as part of the core Farhold experience.

**Rotating Footer Taglines** (30-second interval)
- "Can't stop the signal"
- "Keep flying"
- "We're still flying, that's something"
- "You can't take the sky from me"
- "Find a crew, find a job, keep flying"
- "Privacy isn't a feature, it's a foundation"
- "The signal is strong"
- "Shiny"
- "I aim to misbehave"
- "We have done the impossible, and that makes us mighty"

**Success Messages** (toast notifications)
| Action | Message |
|--------|---------|
| Generic success | "Shiny!" |
| Ping sent | "Signal's away" |
| Wave created | "New signal on the cortex" |
| Wave updated | "Signal adjusted" |
| Wave deleted | "Signal terminated" |
| Wave archived | "Signal archived" |
| Wave restored | "Signal restored" |
| Link copied | "Coordinates locked" |
| Contact added | "New crew member aboard" |
| Contact removed | "Crew member departed" |
| Contact request sent | "Hail sent" |
| Contact request accepted | "Welcome aboard!" |
| Joined crew | "You're in the air" |
| Left crew | "You've jumped ship" |
| Crew created | "Crew assembled" |
| Crew deleted | "Crew disbanded" |
| Invitation sent | "Invitation transmitted" |
| Profile updated | "Ship's log updated" |
| Password changed | "New codes set" |
| Shared | "Signal boosted" |

**Empty State Messages**
| Context | Message |
|---------|---------|
| No waves | "Cortex is quiet" |
| No waves (with CTA) | "Cortex is quiet. Start a signal?" |
| No notifications | "Ain't heard a peep" |
| No pings | "Nothing but black out here" |
| No search results | "Nothing in the black matches that" |
| No contacts | "No crew yet" |
| No crews | "Flying solo" |
| No GIFs | "No captures found" |
| No users found | "No souls out here" |
| No alerts | "All quiet on the cortex" |
| No sessions | "No active docking bays" |

**Loading State Messages**
| Context | Message |
|---------|---------|
| Generic loading | "Spinning up..." |
| Searching | "Scanning the cortex..." |
| Sending | "Transmitting..." |
| Connecting | "Awaiting docking clearance..." |
| Encrypting | "Running encryption protocols..." |
| Uploading | "Uploading cargo..." |

**Confirmation Button Labels**
| Action | Button Text |
|--------|-------------|
| Delete | "Let's be bad guys" |
| Destructive confirm | "I aim to misbehave" |
| Cancel | "Belay that" |
| Leave | "Jump ship" |
| Confirm | "Do the job" |

**Error Prefix**
- Non-technical errors prefixed with "Gorram it!"

#### Technical
- **New `client/messages.js` Module**: Centralized Firefly-themed messages
  - `SUCCESS` - Success toast message constants
  - `ERROR_PREFIX` - Error message prefix ("Gorram it!")
  - `EMPTY` - Empty state message constants
  - `LOADING` - Loading state message constants
  - `CONFIRM` - Confirmation button label constants
  - `TAGLINES` - Footer tagline array
  - `getRandomTagline()` - Returns random tagline for footer rotation
  - `formatError(message)` - Wraps message with Firefly error prefix

### Changed
- Footer now displays rotating taglines instead of static wave/crew/contact counts
- ~25 UI locations updated to use themed messages from `messages.js`

---

## [2.0.1] - 2026-01-03

### Fixed

#### Search Navigation
- **Search now scrolls to correct ping**: Clicking a search result now navigates to the wave AND scrolls to the specific message with amber highlight animation
  - Added `setScrollToDropletId(result.id)` to `handleSearchResultClick`
  - Leverages existing WaveView scroll-to mechanism that was previously unused by search

#### Authentication & Session Handling
- **Crew waves no longer force logout**: Accessing a crew wave you don't have permission for now shows an error instead of logging you out
  - Changed `useAPI` hook to only call `logout()` on 401 (authentication failure), not 403 (authorization denied)
- **PWA sessions persist through network errors**: App no longer clears your session when `/auth/me` fails due to network issues
  - Only clears session on 401 (invalid/expired token)
  - Network errors and server errors now preserve cached session data
  - Prevents frustrating re-login prompts when server is temporarily unreachable

#### Mobile UI
- **Added search button to mobile header**: Mobile users can now access the search feature
  - Search 🔍 and notification 🔔 buttons added to right side of mobile header
  - Previously these were desktop-only

---

## [1.19.5] - 2025-12-26

### Added

#### Tenor GIF Support
- **Configurable GIF Provider**: Server-side configuration to use GIPHY, Tenor, or both
  - `GIF_PROVIDER` environment variable: `giphy`, `tenor`, or `both`
  - `TENOR_API_KEY` for Tenor API v2 integration
- **Dynamic Attribution**: GIF search modal shows "Powered by Tenor" or "Powered by GIPHY" based on active provider
- **Tenor API v2**: Full support for Tenor's search and featured/trending endpoints

#### TikTok Thumbnails
- **Video Previews**: TikTok links now display video thumbnails via oEmbed API
- **Rich Link Cards**: Styled cards show thumbnail, author name, and video title
- **Click to Open**: Cards link to TikTok in new tab (embed.js incompatible with React)

### Fixed

#### Critical: Unread Count Bug
- **Wave List Not Updating**: Fixed bug where unread counts were always 0 for users without blocked/muted users
  - Root cause: SQL `NOT IN (NULL)` returns NULL instead of TRUE, excluding all rows
  - Fix: Conditional SQL clauses only added when blocked/muted arrays have items
- **Immediate Updates**: Wave list now correctly refreshes after marking droplets as read

#### GIF Embedding
- **Tenor CDN URLs**: Fixed direct Tenor/GIPHY CDN URLs (media.tenor.com, i.giphy.com) being properly embedded as images
- **Tenor Short URLs**: Fixed tenor.com/xxx.gif URLs being incorrectly treated as images (they're redirect pages)
- **oEmbed Public Access**: Made `/api/embeds/oembed` endpoint public (no auth required) for embed previews
- **Trending GIFs**: Fixed GIF modal to always load fresh trending when opened (removed stale data check)

#### TikTok oEmbed
- **Field Normalization**: Fixed mismatch between server response fields (`thumbnail`, `author`) and client expectations (`thumbnail_url`, `author_name`)

### Configuration

New environment variables in `.env`:
```
TENOR_API_KEY=your-tenor-api-key
GIF_PROVIDER=tenor  # Options: giphy, tenor, both
```

---

## [1.19.4] - 2025-12-26

### Improved

#### E2EE Unlock Modal Text
- **Clearer password prompt**: On PWA reopen, now shows simple "Enter your password to unlock your encrypted messages" instead of confusing "Original Encryption Passphrase"
- **Migration notice only when needed**: The "Original Encryption Passphrase" message now only appears when auto-unlock actually fails due to password mismatch (for users who set up E2EE before password-based encryption)
- **Better labels**: Changed "Current Password" to just "Password" with placeholder "Enter your login password"
- Added `passwordMismatch` state to distinguish between failed unlock vs no pending password

---

## [1.19.3] - 2025-12-26

### Fixed

#### E2EE Unlock on PWA Reopen
- **Fixed stuck spinner on PWA reopen**: When reopening the PWA or refreshing the page, the app was stuck on "Preparing encryption..." spinner
  - Root cause: Auto-unlock logic only triggered when there was a pending password from login
  - On page refresh or PWA reopen, there's no pending password, so auto-unlock never triggered
  - Fix: If passphrase is needed but no pending password exists, immediately show the unlock modal
- Service worker version updated to v1.19.3

---

## [1.19.2] - 2025-12-26

### Fixed

#### PWA Caching Issue
- **Network-First for HTML**: Service worker now uses network-first strategy for HTML/navigation requests
  - Fixes spinning circle issue where stale cached HTML referenced non-existent JS bundles
  - PWA now always fetches fresh HTML on launch, with cache fallback only when offline
- **Cache-First for Hashed Assets**: JS/CSS files with content hashes still use cache-first (safe because immutable)
- **Emergency Recovery**: `?clear=1` URL parameter clears all localStorage, sessionStorage, IndexedDB, service workers, and caches

### Technical Details
- Service worker version updated to v1.19.2
- Navigation requests (`request.mode === 'navigate'`) always hit network first
- Hashed asset detection via regex: `/\.[a-f0-9]{8,}\.(js|css)$/i`

---

## [1.19.1] - 2025-12-26

### Added

#### Wave Participant Management
- **Invite Participants**: INVITE button in participant panel allows wave creators to add contacts
  - `POST /api/waves/:id/participants` endpoint
  - InviteToWaveModal component with contact search
  - E2EE key distribution for new participants via `distributeKeyToParticipant()`
- **Remove Participants**: Wave creators can remove participants with REMOVE button
  - `DELETE /api/waves/:id/participants/:userId` endpoint
  - Automatic wave key rotation when participant is removed
- **Leave Wave**: All participants can leave waves with LEAVE button
  - Uses same DELETE endpoint as removal
  - WebSocket events: `participant_added`, `participant_removed`, `added_to_wave`, `removed_from_wave`

#### Stale Data Recovery
- **Clear Data Button**: Login screen shows "Clear all data" button for recovery from broken cached state
- **Version Check**: Automatic data clearing when major version changes (e.g., 1.18.x → 1.19.x)
- **URL Parameter Recovery**: `?clear=1` clears all cached data on any page load
  - Clears: localStorage, sessionStorage, IndexedDB, service worker registrations, caches
  - Redirects to clean URL after clearing

### Database
- Added `removeWaveParticipant()` method to SQLite database class

---

## [1.19.0] - 2025-12-24

### Added

#### End-to-End Encryption (E2EE)
- **Always-On Encryption**: All new waves are encrypted by default when E2EE is enabled
- **User Key Management**: ECDH P-384 keypairs generated per user, protected by passphrase
- **Passphrase-Based Key Protection**: Private keys encrypted with PBKDF2-derived keys (600k iterations)
- **Recovery System**: Generated recovery keys for backup access (24-character Base32 format)
- **Per-Wave Keys**: Each wave has its own AES-256-GCM symmetric key
- **Key Distribution**: Wave keys encrypted for each participant using ECDH key exchange
- **Key Rotation**: Automatic key rotation when participants are removed from waves
- **Legacy Wave Support**: Unencrypted waves from before E2EE show "Legacy Wave" notice

#### E2EE Client Components
- **E2EE Setup Modal**: Two-step setup flow (passphrase → save recovery key)
- **Passphrase Unlock**: Login requires passphrase to decrypt private key
- **Recovery Flow**: Recover access using recovery key if main passphrase forgotten
- **E2EE Context Provider**: React context for encryption state and operations
- **Wave Key Cache**: LRU cache (100 keys) for decrypted wave keys

#### E2EE API Endpoints
- `GET /api/e2ee/status` - Check E2EE status for current user
- `POST /api/e2ee/keys/register` - Register user's encrypted keypair
- `GET /api/e2ee/keys/me` - Get own encrypted private key (for new device setup)
- `GET /api/e2ee/keys/user/:id` - Get another user's public key
- `POST /api/e2ee/recovery/setup` - Configure recovery key
- `GET /api/e2ee/recovery` - Get recovery data (encrypted key + salt)
- `GET /api/waves/:id/key` - Get encrypted wave key for current user
- `POST /api/waves/:id/key/rotate` - Rotate wave key (participant removal)
- `GET /api/waves/:id/keys/all` - Get all key versions for wave (key rotation)

#### Database Schema
- New tables: `user_encryption_keys`, `wave_encryption_keys`, `wave_key_metadata`, `user_recovery_keys`
- New fields on `droplets`: `encrypted`, `nonce`, `key_version`
- New field on `waves`: `encrypted`

#### Cryptographic Implementation
- **Web Crypto API**: Native browser cryptography (no external JS libraries)
- **ECDH P-384**: Asymmetric key exchange for user and wave key distribution
- **AES-256-GCM**: Authenticated encryption for droplet content and private key wrapping
- **PBKDF2-SHA256**: Password-based key derivation (600k iterations)
- **Random Nonces**: Unique 12-byte nonces for each encrypted droplet

### Security Notes

#### What E2EE Protects
- **Server Breach**: Server only stores ciphertext, never plaintext
- **Database Leak**: Encrypted content is meaningless without keys
- **MITM**: Content encrypted before transmission

#### What E2EE Does NOT Protect
- **Compromised Client Device**: Keys exist in memory during session
- **Malicious Client Code**: Could capture plaintext before encryption
- **Metadata**: Who talks to whom is still visible to server

### Technical Details

- Keys never leave client unencrypted (private keys wrapped before upload)
- Wave keys cached with LRU eviction (max 100 keys)
- Multi-version key support for reading old messages after rotation
- Encrypted droplets show "[Unable to decrypt]" on key mismatch
- Push notifications show "Encrypted message" for encrypted content
- Client-side search deferred (would require IndexedDB implementation)

---

## [1.18.1] - 2025-12-24

### Fixed

- **MFA Status Display**: Fixed MFA status showing "Not Set Up" when TOTP or Email MFA was actually enabled
  - Root cause: Property name mismatch between `getMfaSettings()` return value (camelCase) and endpoint check (snake_case)
  - `settings.totp_enabled` → `settings.totpEnabled`
  - `settings.email_mfa_enabled` → `settings.emailMfaEnabled`

### Security

- **Email MFA Disable Verification**: Disabling Email MFA now requires email verification code
  - Previously only required password (inconsistent with TOTP disable which requires TOTP code)
  - New two-step flow: enter password → receive email code → confirm disable
  - Prevents unauthorized MFA disable if password is compromised

### Improved

- **MFA Code Input Clarity**: Changed confusing "TOTP Code" placeholder to clear instructions
  - Added label: "Enter the 6-digit code from your authenticator app:"
  - Applies to TOTP disable and recovery code regeneration

## [1.18.0] - 2025-12-24

### Added

#### Session Management
- View all active sessions with device info, IP addresses, and timestamps
- Revoke individual sessions or logout all other devices at once
- Sessions automatically cleaned up when they expire
- Current session clearly marked in the session list

#### GDPR Compliance
- **Download My Data**: Export all personal data as JSON (profile, droplets, wave participation, contacts, and more)
- **Delete Account**: Permanently delete your account with proper data handling
  - Droplets preserved but attributed to "[Deleted User]"
  - Waves transferred to other participants
  - Empty waves and groups automatically cleaned up

### Security
- HSTS (HTTP Strict Transport Security) headers enabled
- Optional HTTPS enforcement via `ENFORCE_HTTPS=true`
- Stricter CORS defaults - `ALLOWED_ORIGINS` required in production
- Session tokens hashed before storage (never stored in plain text)

### Improved
- Logout now properly revokes session on the server
- Better error handling throughout security features
- Rate limiting on account management endpoints

## [1.15.0] - 2025-12-17

### Added

#### Crawl Bar - Live News Ticker
- **Crawl Bar Component**: Horizontal scrolling ticker displaying stocks, weather, and news
- **CSS Animation**: Smooth continuous scroll with configurable speeds (slow/normal/fast)
- **Pause on Interaction**: Ticker pauses on mouse hover or touch
- **Gradient Fade**: Visual fade effect at left/right edges
- **Theme Integration**: Full CSS variable support for all themes
- **Responsive Design**: Adapts height and font size for mobile devices

#### Stock Market Integration (Finnhub)
- **Real-time Quotes**: Current price, change amount, and percent change
- **Multiple Symbols**: Admin-configurable list of stock symbols
- **Visual Indicators**: Green/red arrows for positive/negative changes
- **60-Second Cache**: Respects Finnhub's rate limits (60 calls/min free tier)

#### Weather Integration (OpenWeatherMap)
- **Current Conditions**: Temperature, weather description, location name
- **Weather Alerts**: Severe weather alerts displayed with warning icons
- **IP Geolocation**: Automatic location detection via ip-api.com (free)
- **User Override**: Users can set custom location in preferences
- **Server Default**: Admin-configured fallback location
- **5-Minute Cache**: ~288 calls/day within free tier limits

#### News Integration (NewsAPI.org + GNews.io)
- **Breaking Headlines**: Top news stories from multiple sources
- **Dual Provider Support**: NewsAPI as primary, GNews as fallback
- **3-Minute Cache**: Balances freshness with rate limit compliance
- **Graceful Fallback**: Automatically switches to backup provider on failure

#### User Preferences
- **Enable/Disable Toggle**: Users can hide the crawl bar entirely
- **Section Toggles**: Choose which content types to display (Stocks/Weather/News)
- **Scroll Speed**: Slow (80s), Normal (50s), or Fast (30s) full-width scroll
- **Location Override**: Set custom location name for weather data
- **Preferences API**: `PUT /api/profile/crawl-preferences`

#### Admin Configuration
- **Server-wide Settings**: Global crawl bar configuration for all users
- **Stock Symbols**: Configure which stocks to display (comma-separated)
- **Default Location**: Fallback for IP geolocation failures
- **Feature Toggles**: Enable/disable stocks, weather, or news globally
- **Refresh Intervals**: Configure cache TTL for each data type
- **API Key Status**: Dashboard shows which APIs are configured
- **Admin Endpoints**: `GET/PUT /api/admin/crawl/config`

#### API Endpoints
- `GET /api/crawl/stocks` - Get stock quotes for configured symbols
- `GET /api/crawl/weather` - Get weather for user's location
- `GET /api/crawl/news` - Get news headlines
- `GET /api/crawl/all` - Combined endpoint (recommended for efficiency)
- `PUT /api/profile/crawl-preferences` - Update user crawl settings
- `GET /api/admin/crawl/config` - Get server crawl configuration (admin)
- `PUT /api/admin/crawl/config` - Update server crawl configuration (admin)

### Database
- Added `crawl_config` table - Server-wide crawl bar configuration (singleton)
- Added `crawl_cache` table - External API response caching with TTL

### Environment Variables
- `FINNHUB_API_KEY` - Finnhub API key for stock quotes
- `OPENWEATHERMAP_API_KEY` - OpenWeatherMap API key for weather data
- `NEWSAPI_KEY` - NewsAPI.org API key for news (primary)
- `GNEWS_API_KEY` - GNews.io API key for news (backup)
- `IPINFO_TOKEN` - IPinfo.io token for enhanced geolocation (optional)
- `RATE_LIMIT_CRAWL_MAX` - Crawl endpoint rate limit (default: 60/min)

### Dependencies
- No new dependencies required (uses native `fetch` for API calls)

### Notes
- Crawl bar only displays sections with configured API keys
- No API keys = crawl bar hidden completely (graceful degradation)
- NewsAPI.org free tier only works on localhost (use GNews for production)
- OpenWeatherMap keys take up to 2 hours to activate after creation
- IP geolocation uses ip-api.com (free, no key required, 45 req/min)

---

## [1.14.0] - 2025-12-17

### Added

#### Security Enhancements - Password Recovery
- **Email Service**: Configurable email delivery supporting SMTP, SendGrid, and Mailgun
- **Password Reset Flow**: Forgot password, token verification, and reset endpoints
- **Admin Password Reset**: Admins can reset user passwords with optional email notification
- **Force Logout**: Admin endpoint to force user logout
- **Account Lockout Persistence**: Failed login attempts now stored in database (survives restarts)

#### Password Reset Endpoints
- `POST /api/auth/forgot-password` - Request password reset (rate-limited)
- `GET /api/auth/reset-password/:token` - Verify reset token
- `POST /api/auth/reset-password` - Complete password reset
- `POST /api/auth/clear-password-change` - Clear forced password change flag

#### Admin Security Endpoints
- `POST /api/admin/users/:id/reset-password` - Admin reset user password
- `POST /api/admin/users/:id/force-logout` - Force user logout

#### Multi-Factor Authentication (MFA)
- **TOTP Support**: Setup authenticator apps (Google Authenticator, Authy, etc.) with QR code
- **Email MFA**: Email-based 6-digit verification codes as alternative to TOTP
- **Recovery Codes**: 10 one-time backup codes generated on MFA setup
- **MFA Challenge Flow**: Login returns challenge when MFA is enabled, requiring second factor

#### MFA Endpoints
- `GET /api/auth/mfa/status` - Get MFA status for current user
- `POST /api/auth/mfa/totp/setup` - Begin TOTP setup (returns QR code)
- `POST /api/auth/mfa/totp/verify` - Verify TOTP code and enable
- `POST /api/auth/mfa/totp/disable` - Disable TOTP (requires password + code)
- `POST /api/auth/mfa/email/enable` - Begin email MFA setup
- `POST /api/auth/mfa/email/verify-setup` - Verify email code and enable
- `POST /api/auth/mfa/email/disable` - Disable email MFA
- `POST /api/auth/mfa/recovery/regenerate` - Generate new recovery codes
- `POST /api/auth/mfa/send-email-code` - Send email code during login
- `POST /api/auth/mfa/verify` - Verify MFA during login

#### Client UI
- Forgot password link on login screen
- Password reset page with token validation
- Confirm password field for registration
- MFA challenge screen during login (TOTP, email, or recovery code)
- MFA setup panel in Profile Settings (Two-Factor Authentication section)
- QR code display for authenticator app setup
- Recovery codes display with copy-to-clipboard functionality

### Security
- JWT_SECRET now required in production (server exits if not set)
- CORS production warning when ALLOWED_ORIGINS not configured
- Avatar URL validation to prevent path traversal attacks

### Database
- Added `account_lockouts` table for persistent rate limiting
- Added `password_reset_tokens` table for secure token storage
- Added `require_password_change` flag to users table
- Added `user_mfa` table for MFA settings (TOTP secret, email MFA, recovery codes)
- Added `mfa_challenges` table for login challenge tracking
- Added `activity_log` table for security and content event tracking

#### Activity Tracking & Audit Log
- **Activity Log System**: Track security and content events for auditing
- **90-Day Retention**: Automatic cleanup of old activity log entries
- **Admin Activity Panel**: View and filter activity log in admin dashboard
- **Action Types Tracked**: Logins, failed logins, registrations, password changes, MFA events, admin actions, wave/droplet operations

#### Activity Log Endpoints
- `GET /api/admin/activity-log` - Get paginated activity log with filters
- `GET /api/admin/activity-stats` - Get activity statistics
- `GET /api/admin/activity-log/user/:userId` - Get activity for specific user

#### Encryption at Rest
- **SQLCipher Support**: Database encryption using SQLCipher (optional)
- **Environment Variables**: `DB_ENCRYPTION_KEY` to enable database encryption
- **Production Mode**: `REQUIRE_DB_ENCRYPTION=true` to enforce encryption in production
- **Backward Compatible**: Works with existing better-sqlite3 (encryption disabled)

### Dependencies
- Added `otplib` for TOTP generation/verification
- Added `qrcode` for QR code generation

---

## [1.13.0] - 2025-12-15

### Added

#### Server-to-Server Federation
- **Federation Architecture**: Multiple Cortex servers can now exchange waves and droplets
- **HTTP Signature Authentication**: RSA-SHA256 signed requests for secure server-to-server communication
- **Federated User Format**: Reference users on other servers with `@handle@server.com`
- **Origin-Authoritative Model**: Origin server is the source of truth for wave data
- **Manual Trust Model**: Admin-managed allowlist of trusted federation partners

#### Federation Endpoints
- `GET /api/federation/identity` - Public endpoint for server's public key
- `POST /api/federation/inbox` - Receive signed messages from other servers
- `GET /api/federation/users/:handle` - Get local user profile for remote servers
- `GET /api/users/resolve/:identifier` - Resolve local or federated users

#### Admin Federation Management
- `GET /api/admin/federation/status` - Get federation status and configuration
- `GET /api/admin/federation/nodes` - List trusted federation nodes
- `POST /api/admin/federation/nodes` - Add trusted node
- `DELETE /api/admin/federation/nodes/:id` - Remove trusted node
- `POST /api/admin/federation/nodes/:id/handshake` - Exchange public keys with node

#### Database Schema (New Tables)
- `server_identity` - Server's RSA keypair (singleton)
- `federation_nodes` - Trusted federation partners
- `remote_users` - Cached profiles from federated servers
- `remote_droplets` - Cached droplets from federated waves
- `wave_federation` - Wave-to-node relationships
- `federation_queue` - Outbound message queue with retry logic
- `federation_inbox_log` - Inbound message deduplication

#### Message Queue System
- Optimistic send with automatic queue fallback on failure
- Exponential backoff retries: 1min → 5min → 25min → 2hr → 10hr
- Background processor runs every 30 seconds
- Auto-cleanup of old messages after 7 days

#### Client Updates
- **FederationAdminPanel**: New admin panel in Profile Settings for managing federation
- Generate and view server identity
- Add/remove trusted nodes
- Initiate handshakes with remote servers
- View node status and connection health

### Changed

- Server startup banner now shows federation status
- Updated environment variables section with `FEDERATION_ENABLED` and `FEDERATION_NODE_NAME`

### Technical Details

- RSA-2048 keypair generation for server identity
- HTTP Signature draft-cavage-http-signatures-12 compatible
- Rate limiting: 500 requests/minute per federated node
- Idempotent inbox processing prevents duplicate message handling

---

## [1.12.1] - 2025-12-12

### Fixed

#### SQLite Media Embedding
- **GIF/Image Embedding**: Fixed media embedding not working in SQLite mode
- Added missing `sanitizeMessage()` and `detectAndEmbedMedia()` calls to SQLite database class
- GIPHY URLs now properly converted to embedded `<img>` tags in SQLite mode

---

## [1.12.0] - 2025-12-11

### Added

#### CSS Variable Theme System
- **Complete Theme Refactor**: All colors now use CSS custom properties
- **Theme Application**: `data-theme` attribute on `<html>` element
- **Flash Prevention**: Inline script applies theme before React loads
- **Theme Persistence**: Dedicated `cortex_theme` localStorage key

#### 5 Themes Available
- **Firefly** (default): Classic green terminal with enhanced mobile contrast
- **High Contrast**: Maximum readability with brighter text and borders
- **AMOLED Black**: True #000 background for OLED battery savings
- **Light Mode**: Light background for daytime use
- **Ocean Blue**: Blue-tinted dark alternative

### Fixed

#### Push Notifications
- **VAPID Key Change Detection**: Auto re-subscribe if server VAPID key changes
- **SQLite Constraint Migration**: Auto-migration for `push_subscriptions` UNIQUE constraint
- **Toggle State Management**: Proper React state for push notification toggle
- **Error Feedback**: Detailed failure messages in UI toast

#### Database
- **Preferences Persistence**: Fixed preferences not persisting in SQLite mode
- Added `updateUserPreferences()` method to SQLite class

### Technical Details

- CSS variable categories: Background, Text, Borders, Accents, Glows, Overlays
- Mobile readability: Droplet content uses `--text-primary` for maximum contrast
- Server validates themes against: firefly, highContrast, amoled, light, ocean

---

## [1.11.0] - 2025-12-11

### Added

#### Notification System
- **In-App Notifications**: Comprehensive notification system for all activity types
- **Notification Types**: @mentions, replies to your droplets, wave activity, ripples
- **Smart Routing**: Notifications suppressed when viewing source wave
- **Real-Time Updates**: WebSocket-powered instant notifications

#### Enhanced Wave List Badges
- **Color-Coded Indicators**: Visual distinction for notification types
- **Amber (@)**: Direct @mentions
- **Green (↩)**: Replies to your droplets
- **Purple (◈)**: Ripple activity
- **Orange**: General wave activity

#### Notification Preferences
- Per-type control in Profile Settings
- Options: Always, App Closed Only, Never
- "Suppress while focused" toggle

### Changed

#### API Deprecation
- Legacy `/api/messages/*` endpoints now return deprecation headers
- Migration guide added to docs/API.md
- Sunset date: March 1, 2026

#### Component Updates
- Internal terminology alignment (ThreadedMessage → Droplet)
- Auto-focus preference for Focus View on droplet click

### Fixed

- Notification badges now clear when droplets are read
- Push notification re-enable after disabling
- Droplet creation endpoint uses POST /droplets

---

## [1.10.0] - 2025-12-10

### Added

#### Droplets Architecture
- **Terminology Rename**: Messages → Droplets throughout codebase
- Database tables renamed: `messages` → `droplets`, `messages_fts` → `droplets_fts`
- API endpoints support both `/droplets` and `/messages` (backward compatibility)
- WebSocket events renamed with legacy aliases maintained

#### Focus View
- **Wave-Like Context**: View any droplet with replies as its own wave
- **Desktop Entry**: "⤢ FOCUS" button on droplets with children
- **Mobile Entry**: Tap droplet content area, swipe right to go back
- **Breadcrumb Navigation**: Clickable path items for navigation
- **Navigation Stack**: Push/pop model for nested focus levels

#### Threading Depth Limit
- 3-level inline limit in WaveView
- "FOCUS TO REPLY" button at depth limit
- Visual depth indicator banner
- Focus View allows unlimited depth

#### Ripple System
- **Spin Off Threads**: Create new waves from droplet trees
- **RippleModal**: Title input and participant selection
- **RippledLinkCard**: Visual "Rippled to wave..." link in original
- **Nested Ripples**: `breakout_chain` field tracks lineage
- **API Endpoint**: `POST /api/droplets/:id/ripple`

### Changed

#### Database Schema
- New fields: `droplets.broken_out_to`, `droplets.original_wave_id`
- New fields: `waves.root_droplet_id`, `waves.broken_out_from`, `waves.breakout_chain`
- Auto-migration for existing SQLite databases

---

## [1.9.0] - 2025-12-10

### Added

#### Message Threading Improvements
- **Collapse/Expand**: Thread collapse with localStorage persistence per wave
- **Bulk Actions**: "Collapse All" / "Expand All" buttons in wave toolbar
- **Jump to Parent**: "↑ Parent" button with highlight animation
- **Depth Indicator**: Visual indicator for deeply nested messages (depth > 3)
- **Thread Connectors**: Dashed lines showing reply hierarchy

#### Mobile Gesture Enhancements
- **useSwipeGesture Hook**: Swipe navigation support
- **usePullToRefresh Hook**: Pull-to-refresh with PullIndicator component
- **BottomNav Component**: 5-tab navigation (Waves, Contacts, Groups, Search, Profile)
- **Haptic Feedback**: 10ms vibration on navigation
- **Badge Indicators**: Unread counts and pending requests

#### Report System
- **Report Types**: Spam, harassment, inappropriate content, other
- **Rate Limiting**: 10 reports per hour per user
- **ReportModal**: Reason selection and details textarea
- **Admin Dashboard**: ReportsAdminPanel with tabs (Pending/Resolved/Dismissed)
- **Resolution Options**: Warning Issued, Content Removed, User Banned, No Action
- **MyReportsPanel**: Users can view their submitted reports
- **WebSocket Event**: `report_resolved` notifies reporters

#### Moderation Actions
- **Warning System**: `warnings` table with `createWarning()` method
- **Moderation Audit Log**: `moderation_log` table
- **Admin Endpoints**: Warn user, get warnings, get moderation log
- **WebSocket Event**: `warning_received` notifies warned users

#### API Documentation
- Comprehensive `docs/API.md` with 70+ endpoints documented
- WebSocket events documentation
- Rate limiting and error response formats
- curl examples for key endpoints

---

## [1.8.1] - 2025-12-09

### Fixed

#### Video Embeds
- **YouTube/Spotify/Vimeo Working**: Fixed embed detection to not skip video URLs in anchor tags (only skip image URLs)
- **TikTok Link Card**: Replaced TikTok oEmbed with styled link card (TikTok's embed.js incompatible with React, caused infinite re-renders)
- **Duplicate Image Embeds**: Fixed duplicate embeds by tracking already-embedded image URLs

#### Push Notifications
- **Unique Notification Tags**: Each message now has unique tag (`cortex-msg-{messageId}`) to prevent notification replacement
- **Visibility Filtering**: Push notifications only show when app is not in foreground (client-side `clients.matchAll()` check)
- **iOS Warning**: Added console warning about iOS push notification limitations in PWA

### Added

#### Version Display
- **Footer Version**: Added "v1.8.1" version indicator to application footer
- **Tighter Footer**: Reduced footer padding for cleaner appearance

### Technical Details

- TikTok styled link card with gradient background and platform branding
- Service worker visibility check using `clients.matchAll({ type: 'window', includeUncontrolled: true })`
- Push payload includes `messageId` for unique notification tags

---

## [1.8.0] - 2025-12-08

### Added

#### Scroll-to-Unread Navigation
- **Auto-Scroll on Wave Open**: When clicking into a wave, automatically scrolls to first unread message
- **Fallback to Bottom**: If all messages are read, scrolls to the most recent message at the bottom
- **Smooth Animation**: Uses `scrollIntoView({ behavior: 'smooth', block: 'start' })` for pleasant UX
- **One-Time Scroll**: Only triggers on initial wave load, not on WebSocket updates or refreshes

### Fixed

#### WaveView Crash Fix
- **Missing useMemo Import**: Fixed `ReferenceError: useMemo is not defined` that caused blank screen when clicking into waves
- **ErrorBoundary Added**: New error boundary component catches render errors and displays them gracefully instead of blank screen
- **Defensive Null Checks**: Added fallback defaults for `waveData.messages`, `all_messages`, and `participants`

### Changed

#### Header Cleanup
- **Removed Desktop Status**: API/WebSocket connection status removed from desktop header (now in footer only)

### Technical Details

#### Implementation
- `data-message-id` attribute added to message elements for scroll targeting
- `hasScrolledToUnreadRef` ref prevents duplicate scrolling
- 100ms setTimeout ensures DOM is ready before scroll calculation

---

## [1.6.1] - 2025-12-05

### Changed

#### Mobile Header Improvements
- **App Icon Logo** - Replaced "CORTEX" text with PWA app icon (32x32px) on mobile screens
- **Compact Layout** - Removed header wrapping, flex-centered navigation buttons
- **Reduced Padding** - Tighter spacing on mobile (8px vs 10px)
- **Smaller Nav Buttons** - Reduced font size and padding for better fit

#### Logout Button Relocated
- **Moved to Settings** - Logout button removed from header, added to Profile Settings
- **New SESSION Section** - Orange-bordered LOGOUT button at bottom of settings panel
- **Better UX** - Reduces accidental logouts, more discoverable location

#### Collapsible Wave Toolbar
- **Combined Toolbar** - Participants and Playback merged into single compact bar
- **Toggle Buttons** - "PARTICIPANTS (n)" and "PLAYBACK" buttons expand/collapse panels
- **Collapsed by Default** - Both panels start collapsed to save vertical space
- **Mark All Read** - Button remains visible in toolbar when unread messages exist

### Technical Details

#### Bundle Size
- **Gzipped**: 65.23 KB (slight increase from 65.03 KB)
- **Uncompressed**: 227.05 KB
- **Build Time**: ~617ms

### Migration Notes
- **No Migration Required** - Fully backward compatible
- **Service Worker** - Cache version updated to v1.6.1

---

## [1.6.0] - 2025-12-05

### Added

#### Progressive Web App (PWA) Support
Cortex is now a fully installable Progressive Web App that works on Android and iOS devices.

- **Web App Manifest** (`client/public/manifest.json`)
  - App name, description, and theme colors
  - Display mode: standalone (full-screen app experience)
  - Orientation: portrait-primary
  - App shortcuts for quick actions
  - Categories: communication, social

- **Service Worker** (`client/public/sw.js`)
  - Stale-while-revalidate caching strategy for static assets
  - Network-first for API calls (real-time data)
  - Automatic cache cleanup on version updates
  - Push notification handlers (ready for future use)
  - Notification click handling with deep linking

- **App Icons** (`client/public/icons/`)
  - 13 PNG icons for all device sizes (16px to 512px)
  - Maskable icons for Android adaptive icons (192px, 512px)
  - Favicon support (16px, 32px)
  - Icon generator script (`generate-icons.cjs`) for regeneration

- **InstallPrompt Component**
  - Custom "Install Cortex" banner
  - Appears after 2nd visit or 30 seconds
  - 7-day dismissal cooldown
  - Detects if already installed (standalone mode)
  - Handles `beforeinstallprompt` event

- **OfflineIndicator Component**
  - Orange banner when network connection lost
  - Real-time online/offline detection
  - Auto-hides when connection restored

- **iOS PWA Support**
  - `apple-mobile-web-app-capable` meta tag
  - `apple-mobile-web-app-status-bar-style` (black-translucent)
  - `apple-touch-icon` links for home screen icons

- **Service Worker Registration**
  - Automatic registration on page load
  - Hourly update checks
  - Update notification handling

#### Read Receipts Display
Visual UI for the per-message read tracking system (backend from v1.4.0).

- **Participant Read Status Bar**
  - Shows all wave participants in header
  - Green ✓ indicator for users who've read latest message
  - Gray ○ indicator for users with unread messages
  - Hover tooltip shows read/unread status

- **Per-Message Read Receipts**
  - Expandable "Seen by X people" section on each message
  - Lists all users who have read that specific message
  - Green badges with user names
  - Collapses by default to save space

- **Mark All Read Button**
  - One-click button to mark all unread messages as read
  - Appears only when unread messages exist
  - Shows success toast with count of messages marked
  - Real-time update of read status

### Changed

- **index.html** - Added PWA meta tags, manifest link, iOS support tags, favicon links
- **CortexApp.jsx** - Added service worker registration, InstallPrompt, OfflineIndicator components
- **Version** - Updated to 1.6.0 across all files

### Technical Details

#### Bundle Size
- **Gzipped**: 65.03 KB (slight increase from 63.57 KB due to PWA components)
- **Uncompressed**: 226.20 KB
- **Build Time**: ~646ms

#### PWA Compliance
- Passes Lighthouse PWA audit requirements
- Installable on Android Chrome, iOS Safari, Desktop Chrome/Edge
- Offline shell accessible when network unavailable
- Service worker registered and controlling page

#### Files Added
```
client/public/
├── manifest.json           # PWA manifest
├── sw.js                   # Service worker
└── icons/
    ├── favicon-16x16.png
    ├── favicon-32x32.png
    ├── icon-72x72.png
    ├── icon-96x96.png
    ├── icon-128x128.png
    ├── icon-144x144.png
    ├── icon-152x152.png
    ├── icon-180x180.png
    ├── icon-192x192.png
    ├── icon-384x384.png
    ├── icon-512x512.png
    ├── icon-maskable-192x192.png
    ├── icon-maskable-512x512.png
    └── generate-icons.cjs
```

### Migration Notes
- **No Migration Required** - Fully backward compatible
- **Service Worker** - Will register automatically on first visit
- **Icons** - Generated using canvas library, can be regenerated with `node generate-icons.cjs`

### Known Limitations
- **iOS Push Notifications** - Not supported (iOS PWA limitation)
- **iOS Background Sync** - Not supported (iOS PWA limitation)
- **HTTPS Required** - Service workers require HTTPS in production

---

## [1.5.0] - 2025-12-04

### Added

#### Typing Indicators
- **Real-time Typing Detection** - Shows "User is typing..." when users compose messages
- **Throttled WebSocket Events** - Sends typing events max once every 2 seconds to reduce bandwidth
- **Auto-Clear** - Typing indicators disappear after 5 seconds of inactivity
- **Multi-User Support** - Displays multiple typing users: "Alice, Bob are typing..."
- **Wave-Specific** - Only shows typing users in the currently viewed wave
- **Backend WebSocket Handler** - `user_typing` event broadcasts to other wave participants
- **Frontend State Management** - `typingUsers` state with automatic timeout cleanup

#### Message Reactions
- **Emoji Reactions** - Users can react to messages with emojis (👍 ❤️ 😂 🎉 🤔 👏)
- **Quick Reaction Picker** - Click emoji button to show picker overlay
- **Toggle Reactions** - Click same emoji again to remove your reaction
- **Reaction Counts** - Shows count and list of users who reacted
- **Real-time Updates** - WebSocket broadcasts `message_reacted` events
- **Backend API** - `POST /api/messages/:id/react` endpoint toggles reactions
- **Database Schema** - `reactions: { emoji: [userId, ...] }` structure
- **Persistent** - Reactions saved to messages.json file

#### Message Search
- **Full-Text Search** - Search across all accessible waves by message content
- **Security** - Only searches waves user has access to
- **Search Modal** - Overlay UI with search input and results list
- **Result Highlighting** - Search terms highlighted in yellow in results
- **Jump to Message** - Click result to navigate to wave and message
- **Result Metadata** - Shows wave name, author, date for each result
- **Backend Search Method** - `searchMessages(query, filters)` with case-insensitive matching
- **API Endpoint** - `GET /api/search?q=query` returns filtered results

#### Desktop Notifications
- **Browser Notifications** - Native desktop notifications for new messages
- **Permission Request** - Automatic permission request 2 seconds after login
- **Background Detection** - Shows notifications when tab is backgrounded
- **Different Wave Detection** - Shows notifications for messages in other waves
- **Click to Focus** - Clicking notification focuses browser tab and opens wave
- **Notification Grouping** - Groups notifications by wave using tag
- **Auto-Dismiss** - Notifications auto-close after browser default timeout
- **Smart Filtering** - No notifications for your own messages
- **No Backend Changes** - Pure frontend using browser Notification API

### Fixed

#### WebSocket Stability
- **Ref-Based Callback** - Uses `onMessageRef.current` to prevent reconnection on state changes
- **Auto-Reconnect** - Reconnects after 3 seconds if connection drops
- **Heartbeat Ping** - Sends ping every 30 seconds to keep connection alive
- **Intentional Close Tracking** - Prevents reconnect attempts when deliberately closed
- **Better Logging** - Enhanced console logging for connection state debugging

#### Scroll Position Issues
- **Race Condition Fix** - Only saves scroll position if not already pending restoration
- **requestAnimationFrame** - Uses RAF instead of setTimeout(0) for smoother restoration
- **User Actions Preserved** - Posting messages or adding reactions no longer jumps scroll
- **WebSocket Reload Guard** - Prevents scroll position overwrite during rapid reloads
- **Smart Scrolling** - Root messages scroll to bottom, replies preserve position

#### Thread Nesting on Mobile
- **Single-Source Indentation** - Removed double-counting of margins
- **Linear Indentation** - Each level adds exactly 12px (mobile) or 24px (desktop)
- **Removed Message Margin** - Eliminated `marginLeft` from message container
- **Consistent Children Margin** - Uses only children container for indentation
- **Better Deep Thread Support** - 10 levels = 120px (32% of 375px screen, vs 156px before)

#### Real-Time Message Updates
- **waveId Extraction** - Fixed extraction from nested WebSocket event data
- **Multiple Fallbacks** - Tries `data.waveId`, `data.data.wave_id`, `data.data.waveId`
- **Reload Trigger** - Properly triggers wave reload when current wave receives events
- **Viewer Updates** - Watchers now see new messages immediately in real-time

### Changed

#### Backend Updates (server/server.js)
- **WebSocket Handler Enhancement** - Added `user_typing` event handler (Lines 1679-1713)
- **Search Method** - Added `searchMessages(query, filters)` to Database class (Lines 984-1034)
- **Search Endpoint** - Added `GET /api/search` with permission filtering (Lines 1647-1675)
- **React Endpoint** - Message reaction endpoint already existed, no changes needed
- **Version Banner** - Updated to v1.5.0

#### Frontend Updates (CortexApp.jsx)
- **useWebSocket Rewrite** - Complete rewrite with ref-based callbacks (Lines 138-225)
- **SearchModal Component** - New component for search UI (Lines 917-1055)
- **Typing Indicator Display** - Shows below messages, above compose box (Lines 1486-1498)
- **Typing Detection** - handleTyping() function with throttling (Lines 1367-1378)
- **Desktop Notification Handler** - In handleWSMessage WebSocket handler (Lines 2631-2658)
- **Permission Request** - useEffect triggers 2s after mount (Lines 2717-2732)
- **Thread Indentation Fix** - Removed dual marginLeft (Line 530, 750)
- **Version Display** - Updated to v1.5.0

### Technical Details

#### Bundle Size
- **Gzipped**: 63.57 KB (increased from 61.60 KB in v1.4.0)
- **Uncompressed**: 220.30 KB
- **Build Time**: ~575-607ms (excellent)

#### Performance
- **No Breaking Changes** - All v1.4.x features remain fully functional
- **WebSocket Optimized** - Reduced reconnection frequency, added heartbeat
- **Throttled Events** - Typing events throttled to reduce bandwidth
- **Debounced Search** - 300ms debounce on search input
- **Result Limits** - Search capped at 100 results

#### Code Quality
- **Syntax Validated** - Both client and server pass all checks
- **Build Successful** - Vite builds without errors or warnings
- **Clean Implementation** - Follows existing patterns and style
- **Enhanced Logging** - Better debugging for WebSocket and scroll issues

### Developer Notes

#### Feature Implementation Order
1. Typing Indicators (3-4 hours)
2. Message Reactions (4-6 hours, already existed)
3. Message Search (8-12 hours)
4. Desktop Notifications (4-6 hours)
5. Bug Fixes (2-3 hours)

#### Git Commits
- Typing indicators implementation
- Real-time message updates fix
- Message search backend and frontend
- Desktop notifications Phase 1
- WebSocket stability fixes
- Scroll position race condition fix
- Thread nesting indentation fix
- Version updates

#### Testing Performed
- Multi-browser testing (Chrome, Firefox, Edge)
- Multi-user real-time testing
- Mobile responsive testing (< 768px)
- Deep thread nesting (10+ levels)
- WebSocket stability over extended sessions
- Desktop notification permissions and display
- Search with various queries and filters

### Migration Notes
- **No Migration Required** - Fully backward compatible
- **Automatic Reaction Init** - Old messages get empty reactions object on first access
- **No Schema Changes** - Reactions field already existed in message schema
- **No Data Loss** - All existing data works immediately

---

## [1.4.0] - 2025-12-04

### Added

#### Per-Message Read Tracking
- **readBy Array** - Each message now has a `readBy: [userId, ...]` array tracking which users have read it
- **Click-to-Read UI** - Messages must be explicitly clicked to mark as read
- **Visual Indicators** - Unread messages display with:
  - Amber left border (`#ffd23f`, 3px solid)
  - Subtle amber background (`#ffd23f10`)
  - Amber outer border (`1px solid #ffd23f`)
  - Pointer cursor for clickability
- **Hover Effects** - Unread messages brighten to `#ffd23f20` on hover
- **New API Endpoint** - `POST /api/messages/:id/read` for marking individual messages
- **Database Method** - `markMessageAsRead(messageId, userId)` adds user to readBy array
- **is_unread Flag** - `getMessagesForWave()` returns `is_unread` boolean per message
- **Auto-Initialize** - Message author automatically added to `readBy` on creation

#### Scroll Position Preservation
- **scrollPositionToRestore Ref** - New ref tracks scroll position during reloads
- **Restoration useEffect** - Automatically restores scroll after wave data updates
- **handleMessageClick** - Saves scroll position before marking message as read
- **Smart Reply Scrolling** - Conditional scrolling behavior:
  - Replies: Preserve current scroll position
  - Root messages: Scroll to bottom (shows new message)
- **Long Wave Support** - Prevents disruptive jumping in waves with 100+ messages

### Changed

#### Backend Updates
- **Unread Count Calculation** - Changed from timestamp-based (`lastRead`) to array-based filtering
  - Old: `m.created_at > participant.lastRead`
  - New: `!m.readBy.includes(userId)`
- **Message Schema** - Added `readBy: [authorId]` to new messages
- **getMessagesForWave()** - Now accepts `userId` parameter and returns `is_unread` flag
- **Backward Compatibility** - Old messages get `readBy` arrays initialized automatically:
  ```javascript
  if (!message.readBy) {
    message.readBy = [message.authorId];
  }
  ```

#### Frontend Updates
- **ThreadedMessage Component** - Enhanced with click-to-read functionality:
  - Added `onMessageClick` prop
  - Added `isUnread` state detection
  - Added click handler for unread messages
  - Added hover effects with inline event handlers
  - Passed `onMessageClick` to child messages recursively
- **WaveView Component** - Added scroll preservation logic:
  - New `scrollPositionToRestore` ref
  - New restoration useEffect hook
  - Updated `handleMessageClick()` with scroll save/restore
  - Updated `handleSendMessage()` with conditional scrolling
- **Visual Transitions** - All scroll restorations use `transition: 'all 0.2s ease'`

### Technical Details

#### Bundle Size
- **Gzip Size**: 61.60 KB (increased from 61.10 KB due to new features)
- **Total Build**: 213.43 KB uncompressed
- **Build Time**: ~587ms (excellent)

#### Performance
- **No Breaking Changes** - All v1.3.x features remain fully functional
- **Backward Compatible** - Old messages automatically get `readBy` arrays
- **Optimized Reloads** - Scroll position preserved prevents unnecessary reorientation
- **Smooth Transitions** - 0-delay setTimeout ensures DOM updates before scroll restoration

#### Code Quality
- **Syntax Validated** - Both client and server pass validation
- **Build Successful** - Vite build completes without errors or warnings
- **Clean Implementation** - Follows existing code patterns and style
- **Logging Enhanced** - Console logging for read tracking debugging

### Developer Notes

#### Frontend Changes (CortexApp.jsx)
- Line 441: Updated `ThreadedMessage` signature with `onMessageClick` prop
- Line 453: Added `isUnread` state detection
- Line 459-463: Added `handleMessageClick` function in component
- Line 467-488: Enhanced message container div with click handling and styling
- Line 692: Passed `onMessageClick` to recursive child messages
- Line 935: Added `scrollPositionToRestore` ref
- Line 942-952: Added scroll restoration useEffect
- Line 1068-1099: Updated `handleSendMessage()` with conditional scrolling
- Line 1179-1197: Added `handleMessageClick()` handler in WaveView
- Line 1283: Passed `onMessageClick` to ThreadedMessage

#### Backend Changes (server.js)
- Line 859: Added `readBy: [data.authorId]` to message creation
- Line 654-661: Updated unread count calculation to use `readBy` filtering
- Line 822-844: Updated `getMessagesForWave()` to accept `userId` and return `is_unread`
- Line 963-979: Added `markMessageAsRead()` database method
- Line 1580-1593: Added `POST /api/messages/:id/read` endpoint

#### Migration Notes
- No migration script needed - backward compatible
- Old messages auto-initialize `readBy` arrays on first access
- Existing `lastRead` timestamps remain in database but unused for unread counts

## [1.3.3] - 2025-12-04

### Added

#### Message Editing & Deletion UI
- **Edit Message Button** - ✏️ EDIT button appears on user's own messages
- **Inline Edit Form** - Textarea replaces message content when editing
- **Edit State Management** - `editingMessageId` and `editContent` state in WaveView
- **Keyboard Shortcuts** - Ctrl+Enter to save, Escape to cancel editing
- **Edit Handlers** - `handleStartEdit()`, `handleSaveEdit()`, `handleCancelEdit()` functions
- **Content Stripping** - HTML tags stripped for plain-text editing
- **Save/Cancel Buttons** - Styled action buttons with keyboard hint text
- **API Integration** - Uses existing `PUT /api/messages/:id` endpoint
- **Delete Message UI** - Delete button already existed, now complemented by edit functionality
- **Real-Time Updates** - WebSocket `message_edited` and `message_deleted` events handled
- **Auto-reload** - Wave data refreshes after edit/delete operations

#### Improved Wave UX
- **Wave Hover States** - Wave list items highlight on mouse hover
  - `onMouseEnter` handler sets background to `#1a2a1a`
  - `onMouseLeave` handler resets to transparent
  - 200ms CSS transition for smooth effect
- **GIF Eager Loading** - GIFs now load immediately instead of lazily
  - Server-side image tag transformation checks for `.gif` extension
  - Also checks for Giphy/Tenor hostnames
  - Sets `loading="eager"` for GIFs, `loading="lazy"` for other images
- **Better Click Feedback** - Enhanced visual feedback for clickable waves

#### Collapsible Playback Controls
- **Playback Toggle State** - New `showPlayback` boolean state (default: false)
- **Toggle Button** - "▶ SHOW" / "▼ HIDE" button in playback header
- **Playback Header Bar** - New wrapper div with "PLAYBACK MODE" label
- **Conditional Rendering** - PlaybackControls only rendered when `showPlayback` is true
- **Space Optimization** - Playback bar hidden by default to save vertical space
- **Session Persistence** - Toggle state persists during current session

#### Auto-Focus on Reply
- **Reply Focus useEffect** - New effect hook triggers on `replyingTo` state change
- **Automatic Focus** - Textarea automatically focused when reply is clicked
- **Cursor Positioning** - Cursor placed at end of existing text with `setSelectionRange()`
- **Smooth Timing** - 150ms setTimeout ensures UI transition completes before focus
- **Mobile Compatibility** - Works with existing mobile scroll-to-compose behavior

### Changed

#### Client-Side Updates
- **ThreadedMessage Component** - Extended with edit/cancel/save props and handlers
- **Message Content Rendering** - Now conditionally shows edit form or static content
- **Button Layout** - Edit and Delete buttons now grouped together for user's messages
- **WaveView State** - Added `editingMessageId` and `editContent` state variables
- **Message Prop Passing** - Edit-related props passed through recursive ThreadedMessage calls
- **Wave List Styling** - Added `transition: 'background 0.2s ease'` to wave items

#### Server-Side Updates
- **Image Transform Function** - Enhanced to detect GIFs and set eager loading
- **GIF Detection Logic** - Checks both file extension and hostname patterns
- **Sanitization Options** - Image loading attribute now dynamic based on content type

### Technical Details

#### Bundle Size
- **Gzip Size**: 61.10 KB (slight increase from 60.43 KB in v1.3.2 due to new features)
- **Total Build**: 211.74 KB uncompressed
- **Build Time**: ~580ms (excellent)

#### Performance
- **No Breaking Changes** - All v1.3.2 features remain fully functional
- **Backward Compatible** - Existing messages work without modification
- **WebSocket Efficiency** - Reuses existing event handling infrastructure

#### Code Quality
- **Syntax Validated** - Both client and server pass `--check` validation
- **Build Successful** - Vite build completes without errors or warnings
- **Clean Implementation** - Follows existing code patterns and style

### Developer Notes

#### Frontend Changes
- **CortexApp.jsx** Lines modified:
  - 829: Added `showPlayback`, `editingMessageId`, `editContent` state
  - 865-877: Added auto-focus useEffect for reply
  - 979-1009: Added edit handler functions
  - 441: Updated ThreadedMessage signature with edit props
  - 478-539: Added conditional edit form rendering
  - 555-570: Added EDIT button and restructured action buttons
  - 604-608, 1132-1137: Passed edit props to ThreadedMessage calls
  - 1048-1081: Added collapsible playback wrapper
  - 392-409: Added wave hover handlers and transition

#### Backend Changes
- **server.js** Lines modified:
  - 126-141: Enhanced img tag transform with GIF detection
  - Existing endpoints already supported editing (no backend changes needed)

## [1.3.2] - 2025-12-04

### Added

#### Rich Content & Media Support
- **Emoji Picker Component** - 16 common emojis in a popup picker with mobile-optimized 4-column grid layout
- **Media URL Input Panel** - Dedicated UI for inserting image and GIF URLs into messages
- **Auto-Detection of Media URLs** - Automatically embeds image URLs (jpg, jpeg, png, gif, webp) in messages
- **Multi-line Message Input** - Replaced single-line input with textarea supporting Shift+Enter for new lines
- **HTML Content Rendering** - Messages now render rich HTML content with embedded media
- **Server-side Media Processing** - `detectAndEmbedMedia()` function automatically converts URLs to `<img>` tags
- **Content Sanitization** - Strict HTML sanitization with `sanitize-html` library
  - Allowed tags: img, a, br, p, strong, em, code, pre
  - Security transforms for links (target="_blank", rel="noopener noreferrer")
  - Lazy loading for images
  - No data URIs allowed (HTTPS/HTTP only)

#### Wave Deletion
- **DELETE Wave API Endpoint** - `DELETE /api/waves/:id` for wave creators
- **Cascade Deletion** - Automatically removes wave, participants, messages, and message history
- **Authorization Check** - Only wave creators can delete their waves
- **Delete Confirmation Modal** - Client-side confirmation before deletion
- **WebSocket Notification** - `wave_deleted` event broadcast to all participants
- **Auto-redirect** - Users viewing deleted waves are automatically redirected to wave list

#### User Preferences & Customization
- **Theme Selection** - Three themes available:
  - Firefly (default) - Classic dark green terminal aesthetic
  - High Contrast - Maximum contrast for accessibility
  - Light Mode - Light background alternative
- **Font Size Control** - Four font sizes:
  - Small (0.9x scale)
  - Medium (1x scale, default)
  - Large (1.15x scale)
  - X-Large (1.3x scale)
- **Preferences API Endpoint** - `PUT /api/profile/preferences` to save user settings
- **Preferences Persistence** - Settings stored in user account and synced across devices
- **Theme Definitions** - THEMES and FONT_SIZES constants in client code
- **Preferences UI** - New section in ProfileSettings for theme and font size selection

#### Admin Panel
- **HandleRequestsList Component** - Dedicated UI for reviewing handle change requests
- **Admin Panel in ProfileSettings** - Visible only to administrators
- **Approve/Reject Actions** - Buttons for each pending request
- **Optional Rejection Reason** - Admins can provide feedback when rejecting
- **Real-time Updates** - WebSocket notifications for request reviews
- **Mobile-responsive Design** - Touch-friendly buttons with 44px minimum height

#### Mobile UX Improvements
- **Multiple Responsive Breakpoints**:
  - isMobile: < 600px (phone screens)
  - isTablet: 600-1024px (tablet screens)
  - isDesktop: ≥ 1024px (desktop screens)
- **Touch-friendly Interface** - 44px minimum touch targets throughout the app
- **Mobile-optimized Components**:
  - EmojiPicker with 4-column grid on mobile (vs 6-column on desktop)
  - Larger buttons and padding on mobile devices
  - Responsive font sizes and spacing
- **Browser Compatibility Enhancements**:
  - Font smoothing: `-webkit-font-smoothing: antialiased`
  - macOS font rendering: `-moz-osx-font-smoothing: grayscale`
  - Text rendering: `text-rendering: optimizeLegibility`
  - Safe area insets: `viewport-fit=cover` for notched devices
  - Custom scrollbar styling for consistent appearance
  - Maximum scale restrictions to prevent zoom issues

### Changed

#### Database Schema
- **User Model** - Added `preferences` field with default values:
  ```javascript
  preferences: {
    theme: 'firefly',
    fontSize: 'medium',
    colorMode: 'default'
  }
  ```

#### Message Input
- Changed from `<input>` to `<textarea>` for multi-line support
- Enter key sends message (default behavior)
- Shift+Enter creates new line
- Auto-resize functionality (up to 200px max height)
- Placeholder text includes instructions: "Type a message... (Shift+Enter for new line)"

#### Message Display
- Messages now render with `dangerouslySetInnerHTML` to support HTML content
- Added `whiteSpace: 'pre-wrap'` to preserve line breaks
- CSS styling for embedded media (max-width, max-height, borders)

#### Server-side Processing
- Enhanced `sanitizeMessage()` with strict HTML whitelist
- Added `detectAndEmbedMedia()` for URL-to-image conversion
- Updated `createMessage()` to process media URLs before storage

#### WebSocket Events
- Added `wave_deleted` event type to broadcast wave deletions

#### Responsive Design
- Updated breakpoint logic from single `isMobile` (<768px) to three-tier system
- Adjusted layouts for tablet-sized screens
- Improved spacing and typography across all screen sizes

### Fixed

- **Chrome Mobile Input Position** - Fixed message input field positioning on mobile Chrome
- **Font Rendering Consistency** - Improved font contrast and readability across browsers
- **Mobile Keyboard Handling** - Better viewport behavior when keyboard is open
- **Scrollbar Appearance** - Consistent custom scrollbar styling across browsers

### Security

- **HTML Sanitization** - Strict whitelist prevents XSS attacks in rich content
- **Media URL Validation** - Only HTTPS/HTTP protocols allowed, no data URIs
- **Authorization Checks** - Wave deletion restricted to creators only
- **Input Validation** - All preference values validated on server
- **Content Security** - All user-generated HTML sanitized before storage and display

### Technical Improvements

- **Code Organization** - Clear component structure for new features
- **Error Handling** - Comprehensive error handling for new API endpoints
- **State Management** - Proper state updates for preferences and media
- **Performance** - Lazy loading for images to improve page load times
- **Accessibility** - Minimum 44px touch targets for better mobile UX

### Documentation

- **CLAUDE.md Updated** - Comprehensive documentation of all v1.3.2 features
  - New "Wave Deletion" section
  - New "Media Embedding & Rich Content" section
  - New "User Preferences & Customization" section
  - New "Admin Panel" section
  - Updated "Responsive Design" section with new breakpoints
  - Updated "Security Practices" with media embedding security
  - Updated "Data Model" with preferences field
  - Added v1.3.2 to version history
  - Updated "Common Development Tasks" sections

- **README.md Updated** - User-facing documentation
  - Updated version number to v1.3.2
  - Added "What's New in v1.3.2" section with all features
  - Updated API endpoints table with new endpoints
  - Updated User Identity Model with preferences
  - Updated Security Features section
  - Updated WebSocket Events with wave_deleted
  - Updated Roadmap with completed items

### Known Limitations

- Theme system infrastructure in place but full CSS variable refactoring deferred to v1.3.3
- Light and High Contrast themes partially implemented (color definitions exist but not all components refactored)
- Media embedding only supports URLs (no file uploads yet, planned for v1.5)
- No image proxy for external URLs (images loaded directly from source)
- No GIF search integration (users must paste URLs)

### Breaking Changes

**None** - All changes are backwards compatible. Existing clients will continue to work with v1.3.2 server.

### Migration Notes

- **Database Migration** - Not required. Default preferences automatically added to users on first login.
- **Server Updates** - No breaking changes to existing API endpoints
- **Client Updates** - Recommended to update client for new features, but old clients remain functional

### Contributors

- Core Development Team
- Community Feedback & Testing

### Performance Metrics

- **Bundle Size**: 60.43 KB gzipped (12% of 500KB target, excellent)
- **Memory Usage**: ~235MB (healthy for production)
- **No Performance Regressions**: Smooth 60fps UI maintained across all features

---

## [1.3.1] - 2025-11-XX

### Fixed
- Minor bug fixes and improvements

---

## [1.3.0] - 2025-11-XX

### Added

#### UUID-Based Identity System
- Immutable user UUIDs for all references
- Changeable handles with admin approval system
- Handle history tracking with audit trail
- Old handle reservation for 90 days
- @mentions stored as UUIDs, rendered as current handles

#### User Account Management
- Profile settings for display name and avatar changes
- Password management with validation
- Handle change request system
- 30-day cooldown between handle changes

#### Wave Features
- Renamed "Threads" to "Waves" throughout platform
- Personal wave archiving (per-user, doesn't affect others)
- Archive/unarchive functionality
- Separate archived waves view

#### Admin Features
- Handle request review endpoints
- Approve/reject handle changes
- Admin authorization checks

### Changed
- Renamed all "thread" references to "wave"
- Renamed "username" to "handle"
- Updated data model to use UUIDs

### Migration
- `migrate-v1.2-to-v1.3.js` script provided
- Converts username → handle
- Converts threads → waves
- Adds UUID system

---

## [1.2.0] - Earlier

### Features
- Thread-based messaging
- Real-time WebSocket communication
- JWT authentication
- Privacy levels (private, group, cross-server, public)
- Message threading with replies
- Edit history tracking
- Playback mode
- Groups and contacts

---

For more details on upcoming features, see the [Roadmap](README.md#roadmap).
