# 21 — DOMPurify 3.5.0: handoff

**For Codex's independent verification.** Implemented and tested locally by Claude. Not pushed, merged or deployed. QA still runs 2.179.1 with 3.4.18.

- **Branch:** `fix/dompurify-3.5.0`, from `develop` at `2a509e3`. Fix commit: `d50dac84d8ddb37ba9d29937f60620ce7a6583cb`.
- **Authorised:** only this upgrade, 3.4.18 to 3.5.0. No exemption, and no change to the dependency gate.

## The advisory, as published

GHSA-hrxw-jjj6-2g2j (CVE-2026-144292): high, published 2026-12-03, not withdrawn. npm `dompurify` below 3.5.0; first patched version 3.5.0. With `SAFE_FOR_TEMPLATES: true`, nested `<form>` elements let a template expression come back together when the sanitized output is parsed again.

**Cortex does not use the affected option.** DOMPurify is called in one place, `sanitizeMessageHtml()` in `client/src/utils/html.js`. It sets `USE_PROFILES`, `ADD_ATTR` and `FORBID_TAGS` (which forbids `form`), and nothing else. The server does not use DOMPurify.

## The change

`client/package.json` (range) and `client/package-lock.json` (range, version, address, integrity). The integrity equals the registry's for 3.5.0. No other package moved. The CHANGELOG has an entry. The app version is still 2.179.1: the release number is the owner's decision.

**3.5.1 also exists** (2026-12-02). It was not taken: the owner authorised 3.5.0, which is the patched version. I did not review 3.5.1.

**Behaviour changes in 3.5.0** concern `SAFE_FOR_TEMPLATES`, `CUSTOM_ELEMENT_HANDLING`, `IN_PLACE`, DOM-node input and `sanitize()` calls made from hooks. Cortex uses none of them; it passes a string.

## Verification (Node 24.12.0, npm from the same install)

| Check | Result |
|---|---|
| Full suite, `npm test` | 1164 of 1164, 0 skipped |
| Sanitizer, rendering, media, sign-out and audit-gate tests (7 files) | 172 of 172 |
| Differential, `21-dompurify-differential.mjs` | 20 inputs, raw and through the app's renderer: 40 of 40 byte-identical; no script, handler, `javascript:` address or forbidden element survived |
| The advisory's own proof, with the option switched on | live expression on 3.4.18, none on 3.5.0 |
| Client build, `npm run build` | Passed; `sw.js` stamped 2.179.1; 3.5.0 in the main bundle |
| `tools/audit-gate.mjs`, server and client | Clean at moderate and above (461 and 627 dependencies) |
| `tools/generate-schema.mjs --check` | Current |
| `tools/secret-scan.py` | No new findings |

To repeat the differential: `npm pack dompurify@3.4.18` and unpack it, then `node 21-dompurify-differential.mjs <repository root> <unpacked 3.4.18>`.

## Limits

- The differential runs in jsdom, not in a browser.
- `npm audit` without `--omit=dev` still lists advisories in build tools (tar, minimatch, electron-builder). They are not in what Cortex ships, and the gate does not judge them. Unchanged by this work.
