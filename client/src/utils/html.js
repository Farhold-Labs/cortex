import DOMPurify from 'dompurify';

// The text of a message's HTML, for a one-line preview or the edit box
// (v2.185.3 [SECURITY]). Parsed in a document of its own, which loads and runs
// nothing. Setting innerHTML does both, even on an element never put in the
// page, and a decrypted message has not been through the server's sanitizer.
export function messageText(html, { imageMark = '' } = {}) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${html}`, 'text/html');
  if (imageMark) doc.querySelectorAll('img').forEach(img => img.replaceWith(doc.createTextNode(imageMark)));
  return doc.body.textContent || '';
}

// Sanitize after markdown, mentions, and attachment expansion. Encrypted
// messages and composer previews never pass through the server sanitizer.
export function sanitizeMessageHtml(html) {
  return DOMPurify.sanitize(html || '', {
    USE_PROFILES: { html: true },
    // playsinline: without it iOS takes an attached video full screen on play.
    ADD_ATTR: ['target', 'playsinline'],
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
  });
}
