// v2.180.0 — managing Communities is a page laid out like Settings, not a
// popup. These pin the shape, since the popup was easy to keep by accident,
// and the phone back-stack fix that came with it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const panel = read('client/src/components/communities/CommunityPanel.jsx');
const settings = read('client/src/components/communities/CommunitySettingsPanel.jsx');
const main = read('client/src/views/MainApp.jsx');

test('the manager is a page: no overlay, no backdrop dismiss, a way back', () => {
  assert.doesNotMatch(panel, /useModalDismiss|backdropProps|position: 'fixed'/);
  assert.match(panel, /overflowY: 'auto'/);
  assert.match(panel, /onClick=\{onClose\}[^>]*>← BACK</);
});

test('its sections are Settings-sized, not the popup\'s dense ones', () => {
  assert.doesNotMatch(settings, /dense: true/);
  assert.doesNotMatch(panel.slice(panel.indexOf('title="YOUR COMMUNITIES"')), /^\s*dense\s*$/m);
});

test('MainApp shows it as a view in the main area, and back returns', () => {
  const inMain = main.slice(main.indexOf('<main'), main.indexOf('</main>'));
  assert.match(inMain, /activeView === 'community' && communityPanelFor && \(\s*<CommunityPanel/);
  assert.equal((main.match(/<CommunityPanel\b/g) || []).length, 1, 'mounted once, inside main');
  assert.match(main, /useSystemBack\(activeView === 'community' && !!communityPanelFor, closeCommunityPage/);
  assert.match(main, /onManageCommunity=\{\(channel, focus\) => openCommunityPage\(channel\.communityId, focus\)\}/);
});

test("on a phone, a Community's panel keeps its back entry under the page", () => {
  assert.match(main, /activeView !== 'waves' && activeView !== 'community'\)\) setPanelBackArmed\(false\)/);
});
