# Legal documents and publishing to Google Play

Drafted 2026-11-30 for **Farhold Labs LLC**, which operates cortex.farhold.com and will publish the Android app.

| Document | What it is | Public URL it needs |
|---|---|---|
| [TERMS-OF-SERVICE.md](TERMS-OF-SERVICE.md) | Terms of Service and the app's End User License Agreement in one document: licence, acceptable use, DMCA, disclaimers, liability cap, indemnity, arbitration | `https://cortex.farhold.com/terms` |
| [PRIVACY-POLICY.md](PRIVACY-POLICY.md) | The legal privacy policy for the farhold service. It covers GDPR and the US state laws, and names the service providers. | `https://cortex.farhold.com/privacy` (**required by Play**) |
| [CHILD-SAFETY-STANDARDS.md](CHILD-SAFETY-STANDARDS.md) | Child sexual abuse and exploitation standards (**required by Play** for social and communication apps) | `https://cortex.farhold.com/child-safety` |
| `../PRIVACY.md` | The technical "what the software stores" statement. It stays as it is; the policy links to it. | GitHub |

**These are drafts written by Claude, not by a lawyer.** Have a licensed attorney in your state review them before they go live. That review is a few hundred dollars, and it's the step that actually decides whether the disclaimers hold up.

## What actually protects you if data leaks

The documents help, but they are the weakest of these layers. In order of how much they matter:

1. **The LLC, kept separate.** Farhold Labs LLC, not you, signs everything:
   - the Play developer account;
   - the hosting and provider accounts (Bluehost, Backblaze, LiveKit, Firebase, Resend, Klipy);
   - the Terms.

   Keep a business bank account and don't mix money. If you mix personal and LLC affairs, a court can "pierce the veil" and reach you personally.
2. **Cyber liability insurance** for the LLC. It pays for breach response, notification costs, forensics and legal defence, which is the real cost of a leak. Ask a broker about a small-tech policy (often $500 to $1,500 a year).
3. **Collecting less, and encrypting more.** Cortex is already strong here: emails are encrypted, there are no analytics, and encrypted waves can't be read even by you. Data you never had can't leak. The Privacy Policy says exactly this, and it's a real defence.
4. **A breach-response plan.** Every US state has a breach-notification law, and GDPR gives 72 hours. No document waives that. Write down who to call, how to notify users (email and an in-app notice) and where the backups are. See the open items below.
5. **The Terms.** They help in three ways:
   - the disclaimer, the $100 liability cap and the indemnity;
   - arbitration with a class-action waiver, which stops a class action, the expensive scenario after a breach;
   - binding users with a **clickwrap**: a box they tick at signup, recorded with the version and time. A link in a footer ("browsewrap") is often not enforceable.

   They can't exclude liability for gross negligence, or the statutory rights of consumers in some states and in the EU.

## Placeholders to fill in

Search the three documents for `[`.

| Placeholder | What to put | Notes |
|---|---|---|
| `[COUNTY]` | The Pennsylvania county for venue | Usually where you live, or where the LLC's registered office is. **Governing law is Pennsylvania** (decided 2026-11-30), and the Terms call Farhold Labs LLC a Pennsylvania LLC: confirm it was formed there. If it was formed in another state, say so in Section 1. |
| `[MAILING ADDRESS]` | A business address | A registered-agent or virtual mailbox address keeps your home address out of public view; Play also shows it for paid apps. |
| `[CONTACT EMAIL]`, `[SECURITY EMAIL]`, `[CHILD SAFETY EMAIL]`, `[DMCA EMAIL]` | Role addresses, e.g. `legal@`, `security@`, `safety@`, `dmca@farhold.com` | They can all go to one inbox, but use role addresses rather than a personal one. |
| `[DMCA AGENT NAME]` | You or the LLC | **Register the agent with the US Copyright Office** (https://dmca.copyright.gov, $6, renew every 3 years). Without registration the DMCA safe harbor doesn't protect you from user uploads. |
| `[CHILD SAFETY CONTACT NAME]` | A named person | Play asks for a designated point of contact. |
| `[STANDBY HOSTING PROVIDER]` | Who hosts 201.79.38.210 | |
| `[BACKUP RETENTION PERIOD]` | How long database backups are kept | Release backups pile up in `~/backups` on the box. Pick a period (e.g. 90 days) and prune to it, so the policy is true. |
| `[EU/UK REPRESENTATIVE, IF APPOINTED]` | Delete the sentence unless you target the EU or UK | Ask the attorney. |
| `[EFFECTIVE DATE]`, `[PRIVACY POLICY URL]`, `[ACCOUNT DELETION URL]`, `[CHILD SAFETY URL]` | Fill in at publication | |

## Steps to Google Play

### 1. The business

- [ ] Get a **D-U-N-S number** for Farhold Labs LLC. It's free from Dun & Bradstreet and can take up to 30 days, so start now. An organization account needs one.
- [ ] Create a **Google Play developer account** as an **Organization** in the LLC's name. It costs $25 once.
  - Verification asks for the D-U-N-S number, a website (farhold.com) and a phone number.
  - Organization accounts skip the rule that new personal accounts must run a closed test with 12 testers for 14 days first.
  - The developer name shown on Play is the company's, not yours.
- [ ] Attorney review of the three documents. Fill in the placeholders.
- [ ] Register the DMCA agent.
- [ ] Get cyber liability insurance quotes.
- [ ] Write a one-page breach-response plan. *(Claude can draft this.)*

### 2. Code changes before publishing (Claude can build these)

- [ ] **Serve the documents** at `/terms`, `/privacy` and `/child-safety`, readable without JavaScript like `/events`.
  - They must be **per instance**: PMP is a different operator, and self-hosters have their own. An admin sets the documents (or links to them) in instance settings, and farhold's are these.
- [ ] **Clickwrap at signup:** "I agree to the Terms of Service and Privacy Policy, and I am at least 13".
  - The server refuses a signup without it.
  - It records the accepted version and time on the account.
- [ ] **Re-acceptance:** existing users are asked once, on their next sign-in, when the Terms version changes. Their accepting is recorded.
- [ ] **Links** in the login screen, Settings → About and the app's About page.
- [ ] **A public account-deletion page** at `/delete-account`. **Play requires a web link** where people can ask for deletion without installing the app. It says how to delete in the app, and offers a sign-in to delete from the web.
- [ ] **Remove the unused storage permissions:** `READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`, `READ_MEDIA_AUDIO` and `READ_EXTERNAL_STORAGE`.
  - Nothing in the app uses them. Uploads go through the system file picker, which needs no permission.
  - Play's photo and video permissions policy rejects apps that request them without broad need.
  - *Test on a real phone:* attach a photo, a video and a file, and take a photo with the camera.
- [ ] The age requirement in the signup screen copy.

### 3. Building

- [ ] Create the **upload keystore** (`docs/BUILD-NATIVE.md`) and keep it and its password backed up outside the repo. Enrol in **Play App Signing**, so Google holds the app signing key and a lost upload key can be replaced.
- [ ] Build the AAB (`npm run cap:build:android:aab`). Target SDK 36 already meets Play's requirement.
- [ ] Decide the store name. "Cortex" alone collides with existing apps. Consider "Cortex by Farhold" or "Farhold Cortex".

### 4. Play Console: App content (all required before review)

- [ ] **Privacy policy URL:** `https://cortex.farhold.com/privacy`.
- [ ] **App access:** reviewers need a working sign-in.
  - Create a **review account** on farhold, with an encryption recovery key set up.
  - Give its handle and password with instructions.
  - Keep it in a wave with sample content.
- [ ] **Ads:** No.
- [ ] **Content rating (IARC questionnaire).** Expect **Teen**:
  - users interact and share content: yes;
  - user-generated content is moderated, with reporting and blocking: yes.
- [ ] **Target audience:** 13 and over. Do not select under-13 groups, or the Families policy applies.
- [ ] **Data safety form.** From the Privacy Policy:
  - **Collected:** name (display name, handle), email, user IDs, messages, photos and videos, audio files, files and docs, app interactions (sessions), device or other IDs (push tokens).
  - **Shared:** none; transfers to service providers don't count as sharing.
  - **Encrypted in transit:** yes.
  - **Users can request deletion:** yes, with the web URL from step 2.
  - **Optional versus required:** email and handle are required, the rest optional.
  - **Purposes:** app functionality, account management, security and fraud prevention. Not advertising, not analytics.
- [ ] **Account deletion:** in-app path (Settings → Account → Delete account) and the web URL.
- [ ] **Child safety standards:** the `/child-safety` URL and the named contact.
- [ ] **Full-screen intent:** declare as a **calling app** (incoming calls ring over the lock screen; `docs/BUILD-NATIVE.md`).
- [ ] **Foreground service types** (`microphone`, `camera`): declare for ongoing calls, with a short video showing a call continuing in the background.
- [ ] **Government apps, financial features, health:** No.
- [ ] **News app:** No.

### 5. Store listing

- [ ] Short description (80 characters) and full description (4,000).
- [ ] Icon (512×512), feature graphic (1024×500), and at least 2 phone screenshots (Claude can capture these headlessly at phone size).
- [ ] Category: **Communication**. Contact email: the support role address.

### 6. Release

- [ ] Upload the AAB to **Internal testing** first, and install it from Play on your Pixel 7.
- [ ] Check sign-in, push, a call (ringing with the app closed), uploads and the camera.
- [ ] Promote to **Production**, probably as a staged rollout (10%, then 100%).
- [ ] The first review can take up to 7 days. Rejections usually come from:
  - the permissions declarations;
  - the reviewer being unable to sign in;
  - data safety answers that don't match the app.

## Other things for the attorney

- **Pennsylvania specifics.**
  - Pennsylvania's Breach of Personal Information Notification Act (73 P.S. § 2301 et seq., amended in 2024) sets when and how residents, and sometimes the Attorney General, must be told of a breach. The breach-response plan should follow it, and the laws of other users' states where they differ.
  - Ask whether the arbitration and class-action waiver, the one-year limit on claims and the $100 cap hold up under Pennsylvania consumer law (the Unfair Trade Practices and Consumer Protection Law).

- **Encryption export rules.** The app uses standard encryption (AES, ECDH, ECDSA) through the platform. That's usually "mass market" under US export rules (5D992.c), which may call for a one-time self-classification report to BIS. Google Play doesn't ask; the attorney can confirm.
- **Federation.** Content sent to other operators' servers is outside your control. The Terms (Section 6) and Privacy Policy (Sections 4.2 and 6) disclaim it.
- **PMP.** cortex.pottermckeanplayers.org is run by a different organization. It needs its own terms and policy, or a written agreement if Farhold Labs runs it for them.
