# Cortex Privacy Policy

> **DRAFT for review by a licensed attorney before use.** Written by Claude for Farhold Labs LLC, 2026-11-30. Bracketed items, such as [CONTACT EMAIL], must be filled in. Governing law: Pennsylvania (decided 2026-11-30). Nothing here is legal advice. See `docs/legal/README.md` for what is still open.

**Effective date:** [EFFECTIVE DATE]
**Version:** 1.0

This Privacy Policy explains how **Farhold Labs LLC** (**"Farhold Labs," "we," "us"**) collects, uses, shares and protects personal information when you use:
- the Cortex service we operate at **cortex.farhold.com** (the **"Service"**);
- the Cortex apps, including the Android app distributed through Google Play (the **"App"**).

It is part of our Terms of Service.

For a detailed, technical description of what the Cortex software stores and who can see it, see the Cortex technical privacy statement at https://github.com/Farhold-Labs/cortex/blob/master/docs/PRIVACY.md. If the two ever differ, this Policy governs the Service we operate.

**The short version:**
- **No ads, no trackers, no sale.** We do not sell your personal information, we do not share it for targeted advertising, we show no ads, and the Service contains no third-party analytics or tracking.
- **We can't read end-to-end encrypted content.** Messages and documents in end-to-end encrypted waves are encrypted on your device, and we cannot read them.
- **We can read everything else.** Content outside encrypted waves can be read by us as the operator, including files, which are never end-to-end encrypted.
- **You can export your data and delete your account at any time.**

---

## 1. Who Is Responsible

Farhold Labs LLC is the controller of personal information processed through the Service.

Contact: [CONTACT EMAIL], [MAILING ADDRESS].

Cortex is federated software that other people also run. **This Policy covers only the Service we operate.** If you use the App with another Cortex server, or exchange messages with people on another server, that server's operator decides how it handles your information. See Section 6.

## 2. Information We Collect

### 2.1 Information you give us

- **Account information.** You provide:
  - **Handle and display name.** These are public by design.
  - **Email address.** We store it encrypted, with a one-way hash for lookup; it is never stored in plain text.
  - **Password.** We store only a bcrypt hash of it; we never store the password itself.
  - **Optional profile information:** a profile picture, bio and profile media.
- **Content.** Messages ("pings"), reactions, files, images, voice and video messages, recordings, events, character sheets, maps, notes and anything else you post, upload or send. Encryption depends on where it is:
  - **In end-to-end encrypted waves:** message text, character sheets and table documents are encrypted on your device, and we store only ciphertext that we cannot read.
  - **Outside encrypted waves:** we can read the Content.
  - **Attachments** (files, images, audio and video) are **not** end-to-end encrypted in any wave.
- **Encryption keys.** Your public keys, and your private keys **only in encrypted form** (wrapped with keys derived from your password or recovery key, which we do not have).
- **Communications with us.** Reports, support requests and feedback.
- **Event responses.** If you respond to a public event without an account, we collect the name and email address you provide. The email is stored encrypted and used for confirmations and reminders.

### 2.2 Information collected automatically

- **Log and security information.** The following are collected for security, abuse prevention and to keep you signed in:
  - IP address;
  - user agent (browser or app and device type);
  - timestamps of sign-ins and account activity;
  - session records.

  Activity logs are deleted after **30 days**. Session records are kept while the session is active and cleaned up afterwards.
- **Push notification tokens.** If you allow notifications, we store the token or web-push subscription your device gives us, encrypted at rest, so we can deliver notifications.
- **Presence and call metadata.** For example, who is in a call or voice channel and when, so that others can see it.
- **Device storage.** The App and website store your session and preferences, cached data and encryption keys (encrypted) in your device's local storage. We use one first-party, short-lived, HttpOnly cookie to let your device load private attachments. **We use no advertising or analytics cookies or SDKs.**

### 2.3 Information we do not collect

We do not collect:
- your precise or approximate location;
- your phone's contact list, call log or SMS;
- advertising identifiers;
- health or financial information.

The App asks for the following permissions, and uses each only for the feature named:
- **Camera and microphone:** calls, voice and video messages, and photos.
- **Media and file access:** attachments.
- **Notifications:** alerts and incoming calls.

## 3. How We Use Information

We use personal information to:

1. **Provide the Service.** This includes creating and securing your account, delivering messages, notifications, calls and emails, storing and syncing your Content, and running the features you use.
2. **Keep it safe.** This includes:
   - detecting, investigating and preventing fraud, spam, abuse, security incidents and violations of our Terms and Child Safety Standards;
   - acting on reports;
   - alerting you to new sign-ins.
3. **Communicate with you.** This includes service, security and account messages and responses to your requests. We do not send marketing email unless you opt in.
4. **Maintain and improve the Service.** This includes debugging, keeping backups and planning capacity. We use the minimum information needed and no third-party analytics.
5. **Comply with law** and enforce our agreements, and protect the rights, property and safety of our users, the public and Farhold Labs.

**Legal bases (EEA/UK users).** We process personal information:
- to perform our contract with you (items 1 and 3);
- for our legitimate interests in operating a safe and reliable service (items 2 and 4), balanced against your rights;
- to comply with legal obligations (item 5);
- with your consent where we ask for it, for example notifications. You may withdraw consent at any time.

We do not use personal information for automated decisions that produce legal or similarly significant effects on you. We do not use your Content to train artificial intelligence models.

## 4. How We Share Information

**We do not sell personal information, and we do not share it for cross-context behavioral advertising.** We share it only as follows:

**4.1 With the people you communicate with.** Content you post is shown to the participants of the wave or space you post it in. Your handle, display name and profile are visible to other users. Public waves, public event pages and public profiles are visible to anyone, including people without an account.

**4.2 With allied servers (federation).** When you take part in a wave shared with people on another Cortex server, the following are sent to that server:
- your handle and display name;
- your profile picture;
- your Content in that wave (encrypted if the wave is);
- your public encryption keys.

That server's operator controls those copies. See Section 6.

**4.3 With service providers.** We use the following providers, each only to the extent needed to provide their service to us:

| Provider | Purpose | Information involved |
|---|---|---|
| Newfold Digital (Bluehost) and [STANDBY HOSTING PROVIDER] | Server hosting | All information stored on the Service |
| Backblaze (B2) | File storage | Uploaded files and attachments, profile pictures |
| LiveKit (LiveKit Cloud) | Voice and video calls, voice channels | Audio and video streams, participant identifiers. Voice channel audio is end-to-end encrypted; call and broadcast media are not. |
| Google (Firebase Cloud Messaging) | Push notifications to the Android app | Device tokens, notification content |
| Web push services (your browser's vendor) | Push notifications in browsers | Push subscription, encrypted notification content |
| Resend | Sending email | Your email address, email content |
| Klipy | GIF search | Your search terms. Not linked to your identity by us. |

**4.4 Services you choose to connect.** If you connect a Jellyfin or Plex media server, or share links, information is exchanged with those services as needed for the feature you use.

**4.5 For legal reasons.** We may disclose information if we believe in good faith it is reasonably necessary to:
- comply with law, regulation, legal process or an enforceable governmental request;
- enforce our Terms;
- detect, prevent or address fraud, security or technical issues;
- protect the rights, property or safety of our users, the public or Farhold Labs.

We will report apparent child sexual abuse material to NCMEC as required by law. Where lawful and appropriate, we will try to notify you of requests for your information. **We cannot disclose the contents of end-to-end encrypted Content, because we cannot read it.**

**4.6 Business transfers.** If Farhold Labs is involved in a merger, acquisition, financing, reorganization or sale of assets, information may be transferred as part of that transaction, subject to this Policy.

**4.7 With your consent** or at your direction.

## 5. Retention

- **Account information** is kept while your account exists.
- **Content** is kept until you delete it, its wave is deleted or your account is deleted. Exceptions:
  - Content shared with others may remain visible to them where the Service is designed that way.
  - Disappearing messages are erased at the time set.
- **Activity logs** are deleted after 30 days. Session records are cleaned up after the session ends.
- **Backups** of the database are kept for a limited time, currently up to [BACKUP RETENTION PERIOD], and then deleted. Deleted information can remain in a backup until that backup expires.
- **Legal holds.** We may keep information longer where required by law, to resolve disputes, to enforce our agreements or to preserve evidence of abuse.

**Deleting your account** erases:
- your profile, profile picture and profile media;
- your encryption keys;
- your memberships;
- your account data.

Messages you sent in conversations with others may remain visible to those participants as described in the Service.

## 6. Federation and Other Servers

Cortex lets independent servers exchange conversations. Copies of Content shared with people on another server are stored there, and are subject to that server's operator's own policies and security, which we do not control.

Disappearing messages are erased on allied servers at the time set, where they run a recent version. **Otherwise, deleting Content or your account here does not delete copies already held by another server,** and we cannot make another server delete them. Ask that server's operator.

## 7. Security

We use administrative, technical and physical safeguards designed to protect personal information. They include:
- encryption in transit (HTTPS/TLS);
- encryption at rest of email addresses, push subscriptions and several membership records (AES-256-GCM);
- bcrypt password hashing;
- optional end-to-end encryption, with key fingerprints you can verify;
- short-lived session tokens with reuse detection;
- new-device sign-in alerts;
- rate limiting;
- access controls;
- verified backups.

**No system is perfectly secure.** Despite our efforts, we cannot guarantee the security of information transmitted to or stored on the Service. Unauthorized access, hacking, data loss or other breaches may occur, including through vulnerabilities in software, devices or third-party providers. Your end-to-end encrypted Content is protected by keys we do not hold. All other information should be considered readable by anyone who gains unauthorized access to our systems.

**If a breach occurs** that affects your personal information, we will investigate and take steps to contain it. We will notify you, and any regulators, within the time and in the manner required by applicable law. We will use the email address on your account or a notice in the App.

## 8. Your Choices and Rights

**8.1 Everyone.** You can:
- **access and export your data:** Settings → Account → Export my data;
- **correct** your profile and account information;
- **delete your account** in the App (Settings → Account → Delete account) or as described at [ACCOUNT DELETION URL];
- **turn notifications off** in the App or in your device settings;
- **block, mute and report** other users.

To make a request we can't handle in the App, email [CONTACT EMAIL]. We will respond within the time required by law (generally 30 to 45 days), and may need to verify your identity first.

**8.2 Residents of US states with privacy laws** (including California, Colorado, Connecticut, Virginia, Utah, Texas, Oregon and others). Subject to the law where you live, you have the right to:
- know the categories and specific pieces of personal information we have collected about you;
- delete it;
- correct it;
- receive a portable copy;
- opt out of the sale or sharing of personal information and of targeted advertising. **We do not sell or share personal information, or use it for targeted advertising.**
- limit the use of sensitive personal information. We use account credentials only to provide the Service.
- not be discriminated against for exercising these rights.

You may use an authorized agent. If we deny your request, you may appeal by replying to our decision. If the appeal is denied, you may contact your state attorney general.

California notice at collection: the categories we collect are listed in Section 2, the purposes in Section 3, and the retention in Section 5. In the past 12 months we have disclosed the categories in Section 2 to the service providers in Section 4.3 for business purposes, and have not sold or shared personal information.

**8.3 EEA, UK and Swiss residents.** You have the right to access, rectify, erase, restrict and object to processing, and to data portability. You also have the right to withdraw consent at any time, and to lodge a complaint with your local data protection authority. Our servers and providers are located in the United States. Where we transfer personal information from the EEA, UK or Switzerland, we rely on appropriate safeguards such as the European Commission's Standard Contractual Clauses. Our EU/UK representative, if required: [EU/UK REPRESENTATIVE, IF APPOINTED].

## 9. Children

The Service is not directed to children under 13, and we do not knowingly collect personal information from children under 13. Users under 18 must have a parent's or guardian's consent. If you believe a child under 13 has given us personal information, contact [CONTACT EMAIL] and we will delete it. See also our Child Safety Standards at [CHILD SAFETY URL].

## 10. Changes to This Policy

We may update this Policy from time to time. If a change is material, we will notify you before it takes effect, by a notice in the App or by email. The "Effective date" above shows when it last changed.

## 11. Contact Us

Farhold Labs LLC
[MAILING ADDRESS]
Privacy questions and requests: [CONTACT EMAIL]
