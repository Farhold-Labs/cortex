'use strict';

// v2.185.15: what the review of v2.185.14 left over.
//   - F-04: messages from people blocked or muted on another server are hidden
//     in the main wave view (server full/minimal/paginated endpoints and
//     WaveView client filtering), scoped strictly to that server by id or
//     handle (surviving handle renames and address-only blocks);
//   - Round 2 note 1: leavesItsPath() refuses ASCII control characters (tab,
//     CR, LF, etc.) that WHATWG URL parsers strip before resolving dot segments;
//   - Round 2 note 2: POST /api/federation/wave-invitations/answer and inbox
//     key messages (sender.userId, userId) enforce isFederatedUserId().

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, ally, swap, swapAll, T, root } = require('./lib/batch-2-185-9.cjs');
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const esbuild = clientRequire('esbuild');
const { JSDOM } = clientRequire('jsdom');

const at = (ms) => new Date(Date.now() + ms).toISOString();
const FED = { extra: { FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example' } };
const taken = (r) => { assert.equal(r.status, 200, r.text); return r.body.rejected !== true; };
const db$ = (...fns) => ({ 'database-sqlite.js': fns });
const srv$ = (...fns) => ({ 'server.js': fns });

// ---------------------------------------------------------------------------
// F-04, the server: hiding pings from blocked/muted people on other servers

/**
 * Shared wave `copy` (origin near.example) holds pings from local bob & cat,
 * near.example's bob & cat (same ids!), and far.example's bob (relayed by
 * near.example with the same id AND handle as near.example's bob).
 */
async function setupWave(t, patch = {}) {
  const near = ally('near.example');
  const far = ally('far.example');
  const s = await startServer(t, {
    ...FED,
    patch,
    seed: (db) => {
      near.add(db);
      far.add(db);
      db.createParticipantWave({
        id: 'copy', title: 'Shared', privacy: 'crossServer',
        federationAudience: 'everyone', createdBy: 'ann',
        originNode: 'near.example', originWaveId: 'w1',
      });
      for (const p of ['bob', 'cat']) {
        db.addWaveParticipant('copy', p);
        db.createPing({ waveId: 'copy', authorId: p, content: `local from ${p}` });
      }
      return {};
    },
  });
  const send = (id, author, content) => near.send(s, 'new_ping', {
    originWaveId: 'w1', author, ping: { id, content, createdAt: at(0) },
  });
  assert.ok(taken(await send('p-near-bob', { id: 'bob', handle: 'bobby', displayName: 'Near Bob' }, 'from near bob')));
  assert.ok(taken(await send('p-near-cat', { id: 'cat', handle: 'kitty', displayName: 'Near Cat' }, 'from near cat')));
  assert.ok(taken(await send('p-far-bob', { id: 'bob', handle: 'bobby', displayName: 'Far Bob', nodeName: 'far.example' }, 'from far bob')));

  const ann = await s.login('ann');
  const bob = await s.login('bob');
  const ok = async (token, method, p, body) => {
    const r = await s.api(method, p, { token, body });
    assert.ok(r.status < 300, `${method} ${p}: ${r.status} ${r.text}`);
    return r.body;
  };
  const texts = (list) => list.map(m => m.content).sort();
  const seenBy = async (token) => {
    const full = await ok(token, 'GET', '/api/waves/copy');
    const metaMin = await ok(token, 'GET', '/api/waves/copy?minimal=true');
    const pingsFull = await ok(token, 'GET', '/api/waves/copy/pings');
    const pingsMin = await ok(token, 'GET', '/api/waves/copy/pings?fields=minimal');
    const msgs = await ok(token, 'GET', '/api/waves/copy/messages');
    const expected = texts(full.all_messages);
    assert.deepEqual(texts(pingsFull.pings), expected, '/pings matches /waves/:id');
    assert.deepEqual(texts(pingsMin.pings), expected, '/pings?fields=minimal matches /waves/:id');
    assert.deepEqual(texts(msgs.messages), expected, '/messages matches /waves/:id');
    assert.equal(full.total_messages, expected.length);
    assert.equal(metaMin.total_messages, expected.length);
    assert.equal(pingsMin.total, expected.length);
    return expected;
  };
  return { s, near, far, ann, bob, ok, seenBy, send };
}

test('[F-04] blocking or muting someone on another server hides their pings in the wave, scoped to that server', T, async (t) => {
  const w = await setupWave(t);
  const ALL = ['from far bob', 'from near bob', 'from near cat', 'local from bob', 'local from cat'];
  assert.deepEqual(await w.seenBy(w.ann), ALL);

  // ann blocks near.example's bob and mutes near.example's cat.
  await w.ok(w.ann, 'POST', '/api/users/bob/block?node=near.example');
  await w.ok(w.ann, 'POST', '/api/users/cat/mute?node=near.example');

  // Hidden for ann in full, minimal and paginated views; local bob/cat and far.example's bob stay visible.
  assert.deepEqual(await w.seenBy(w.ann), ['from far bob', 'local from bob', 'local from cat']);
  // Local bob (who did not block anyone) still sees all five.
  assert.deepEqual(await w.seenBy(w.bob), ALL);

  // Blocking local bob hides only local bob; unblocking near.example's bob restores only near.example's bob.
  await w.ok(w.ann, 'POST', '/api/users/bob/block');
  await w.ok(w.ann, 'DELETE', '/api/users/bob/block?node=near.example');
  assert.deepEqual(await w.seenBy(w.ann), ['from far bob', 'from near bob', 'local from cat']);

  // Unmuting near.example's cat and unblocking local bob restores everything.
  await w.ok(w.ann, 'DELETE', '/api/users/cat/mute?node=near.example');
  await w.ok(w.ann, 'DELETE', '/api/users/bob/block');
  assert.deepEqual(await w.seenBy(w.ann), ALL);
});

test('[F-04] a remote block survives a handle rename, and an address-only block hides by handle', T, async (t) => {
  const w = await setupWave(t);
  // 1. Block near.example's bob, then near.example renames their handle and posts again.
  await w.ok(w.ann, 'POST', '/api/users/bob/block?node=near.example');
  assert.ok(taken(await w.near.send(w.s, 'user_profile', { user: { id: 'bob', handle: 'bobby_renamed', displayName: 'Renamed Bob' } })));
  assert.ok(taken(await w.send('p-near-bob-2', { id: 'bob', handle: 'bobby_renamed', displayName: 'Renamed Bob' }, 'after rename')));
  const afterRename = await w.seenBy(w.ann);
  assert.ok(!afterRename.includes('from near bob') && !afterRename.includes('after rename'), 'still hidden by remote_user_id');

  // 2. Address-only block (Decline & Block on a wave_invite with no inviter id).
  assert.ok(taken(await w.near.send(w.s, 'wave_invite', {
    wave: { id: 'w-addr-only', title: 'Come' }, participants: [], invitedUserHandle: 'ann',
    invitedBy: { handle: 'ghost_inviter', displayName: 'Ghost' }, memberCount: 1,
  })));
  const invs = (await w.ok(w.ann, 'GET', '/api/wave-invitations')).invitations;
  const inv = invs.find(i => i.originNode === 'near.example');
  assert.ok(inv, 'invitation stored');
  await w.ok(w.ann, 'POST', `/api/wave-invitations/${inv.id}/decline`, { block: true });
  assert.equal(w.s.sql("SELECT remote_user_id FROM remote_blocks WHERE user_id = 'ann' AND handle = 'ghost_inviter'")[0].remote_user_id, null);

  // Ghost later posts with a mixed-case handle; another user on near.example posts too.
  assert.ok(taken(await w.send('p-ghost', { id: 'near-ghost-1', handle: 'Ghost_Inviter', displayName: 'Ghost' }, 'from ghost')));
  assert.ok(taken(await w.send('p-innocent', { id: 'near-innocent-1', handle: 'innocent', displayName: 'Innocent' }, 'from innocent')));
  const seen = await w.seenBy(w.ann);
  assert.ok(!seen.includes('from ghost'), 'address-only block hides ping by case-insensitive handle');
  assert.ok(seen.includes('from innocent'), 'unblocked user on same server stays visible');
});

test('[F-04] counterfactual (server): without filtering getRemotePingsForWave, blocked and muted remote pings stay visible', T, async (t) => {
  const w = await setupWave(t, db$(
    swapAll('const remotePings = this.getRemotePingsForWave(waveId, userId).map(rd => ({', 'const remotePings = this.getRemotePingsForWave(waveId).map(rd => ({'),
  ));
  await w.ok(w.ann, 'POST', '/api/users/bob/block?node=near.example');
  await w.ok(w.ann, 'POST', '/api/users/cat/mute?node=near.example');
  const full = await w.ok(w.ann, 'GET', '/api/waves/copy');
  const min = await w.ok(w.ann, 'GET', '/api/waves/copy/pings?fields=minimal');
  for (const list of [full.all_messages, min.pings]) {
    const texts = list.map(m => m.content);
    assert.ok(texts.includes('from near bob'), 'blocked remote ping leaked');
    assert.ok(texts.includes('from near cat'), 'muted remote ping leaked');
  }
});

// ---------------------------------------------------------------------------
// F-04, the app (WaveView) & Round 2 Note 1 (leavesItsPath)

async function bundleClient(patch = {}) {
  const entry = `
    import React, { act } from 'react';
    import { createRoot } from 'react-dom/client';
    import WaveView from './components/waves/WaveView.jsx';
    import { useAPI, AuthContext } from './hooks/useAPI.js';
    const noop = () => {};
    let rootEl = null;
    window.__mountWave = (props) => act(async () => {
      if (!rootEl) rootEl = createRoot(document.getElementById('root'));
      rootEl.render(React.createElement(WaveView, {
        wave: { id: 'w1', title: 'Shared', privacy: 'crossServer' },
        onBack: noop, showToast: noop, onWaveUpdate: noop, isMobile: false,
        currentUser: { id: 'ann', handle: 'ann', role: 'user', preferences: {} },
        groups: [], typingUsers: {}, reloadTrigger: 0, contacts: [],
        contactRequests: [], sentContactRequests: [], onRequestsChange: noop,
        onContactsChange: noop, onBlockUser: noop, onUnblockUser: noop,
        onMuteUser: noop, onUnmuteUser: noop, onBlockedMutedChange: noop,
        onShowProfile: noop, onFocusPing: noop, onNavigateToWave: noop,
        onOpenThread: noop, onStartMove: noop, onCompleteMove: noop,
        ...props,
      }));
    });
    const Ask = ({ give }) => { give(useAPI().fetchAPI); return null; };
    window.__api = (give) => act(async () => {
      createRoot(document.createElement('div')).render(
        React.createElement(AuthContext.Provider, { value: { token: 't', logout: noop } }, React.createElement(Ask, { give }))
      );
    });
    window.__act = act;
  `;
  const used = new Set();
  const out = await esbuild.build({
    stdin: { contents: entry, resolveDir: path.join(root, 'client/src'), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env': '{}' },
    plugins: [{
      name: 'patch-and-stub',
      setup(build) {
        build.onLoad({ filter: /\.jsx?$/ }, ({ path: file }) => {
          const key = Object.keys(patch).find(k => file.endsWith(k));
          if (!key) return undefined;
          used.add(key);
          return { contents: patch[key].reduce((s, fn) => fn(s), fs.readFileSync(file, 'utf8')), loader: 'jsx' };
        });
        // Stub heavy/non-relevant hooks & media libraries for jsdom mount
        build.onLoad({ filter: /(calls\/CallModal\.jsx|hls[^/]*\.m?js)$/ }, () => ({ contents: 'export default function Stub() { return null; }', loader: 'jsx' }));
        build.onLoad({ filter: /e2ee-context\.jsx$/ }, () => ({
          contents: `
            import React from 'react';
            const Ctx = React.createContext({});
            export default Ctx;
            export const useE2EE = () => ({ isE2EEEnabled: false, isUnlocked: false, pingMark: () => null, keyChanges: [], unreadableKeys: [] });
          `,
          loader: 'jsx',
        }));
        build.onLoad({ filter: /hooks\/useVoiceCall\.js$/ }, () => ({
          contents: `export const useVoiceCall = () => ({ connectionState: 'disconnected', participants: [] });`,
          loader: 'js',
        }));
      },
    }],
  });
  assert.equal(used.size, Object.keys(patch).length, 'counterfactual matched no file');
  return out.outputFiles[0].text;
}
test.after(() => esbuild.stop());

async function mountWave(t, patch = {}) {
  const { window } = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://cortex.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  window.IS_REACT_ACT_ENVIRONMENT = true;
  window.setImmediate = setImmediate; window.clearImmediate = clearImmediate;
  window.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  window.cancelAnimationFrame = clearTimeout;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.MessageChannel = class { constructor() { const a = { onmessage: null, close() {} }, b = { onmessage: null, close() {} }; a.postMessage = (d) => setImmediate(() => b.onmessage?.({ data: d })); b.postMessage = (d) => setImmediate(() => a.onmessage?.({ data: d })); this.port1 = a; this.port2 = b; } };
  window.console.error = window.console.warn = window.console.log = () => {};
  window.eval(await bundleClient(patch));

  const base = { created_at: at(-1000), privacy: 'crossServer', reactions: {}, readBy: [], children: [] };
  const wavePayload = {
    id: 'w1', title: 'Shared', privacy: 'crossServer', participants: [{ id: 'ann', name: 'ann' }, { id: 'bob', name: 'bob' }],
    travellers: [], messages: [],
    all_messages: [
      { ...base, id: 'p-local-bob', author_id: 'bob', sender_name: 'bob', content: 'LOCAL_BOB_MSG', isRemote: false },
      { ...base, id: 'p-near-bob', author_id: 'bob', sender_name: 'Near Bob', content: 'NEAR_BOB_MSG', isRemote: true, authorNode: 'near.example' },
      { ...base, id: 'p-near-cat', author_id: 'cat', sender_name: 'Near Cat', content: 'NEAR_CAT_MSG', isRemote: true, authorNode: 'near.example' },
      { ...base, id: 'p-far-bob', author_id: 'bob', sender_name: 'Far Bob', content: 'FAR_BOB_MSG', isRemote: true, authorNode: 'far.example' },
    ],
  };
  const fetchAPI = async (url) => {
    if (url.startsWith('/waves/w1')) return wavePayload;
    if (url.includes('/pins')) return { pins: [] };
    if (url.includes('/events')) return { events: [] };
    if (url.includes('/broadcast')) return { broadcast: null };
    return {};
  };
  const render = (blockedUsers, mutedUsers) => window.__mountWave({ fetchAPI, blockedUsers, mutedUsers });
  const visible = () => ['LOCAL_BOB_MSG', 'NEAR_BOB_MSG', 'NEAR_CAT_MSG', 'FAR_BOB_MSG'].filter(m => window.document.body.textContent.includes(m));
  return { window, render, visible };
}

test('[F-04] WaveView hides blocked and muted remote pings immediately without hiding local or third-server namesakes', T, async (t) => {
  const v = await mountWave(t);
  await v.render([], []);
  assert.deepEqual(v.visible(), ['LOCAL_BOB_MSG', 'NEAR_BOB_MSG', 'NEAR_CAT_MSG', 'FAR_BOB_MSG']);

  await v.render(
    [{ id: 'rb1', blockedUserId: 'bob', nodeName: 'near.example' }],
    [{ id: 'rm1', mutedUserId: 'cat', nodeName: 'near.example' }],
  );
  assert.deepEqual(v.visible(), ['LOCAL_BOB_MSG', 'FAR_BOB_MSG']);

  // Unblocking/unmuting restores them immediately.
  await v.render([], []);
  assert.deepEqual(v.visible(), ['LOCAL_BOB_MSG', 'NEAR_BOB_MSG', 'NEAR_CAT_MSG', 'FAR_BOB_MSG']);
});

test('[F-04] counterfactual (app): without WaveView filtering, blocked and muted remote pings stay on screen', T, async (t) => {
  const v = await mountWave(t, {
    'waves/WaveView.jsx': [swap(
      `  const allPings = React.useMemo(() => {
    const list = waveData?.all_messages || [];
    if (!blockedUsers?.length && !mutedUsers?.length) return list;
    return list.filter(m =>
      !inPeopleList(blockedUsers, 'blockedUserId', m.author_id, authorNodeOf(m))
      && !inPeopleList(mutedUsers, 'mutedUserId', m.author_id, authorNodeOf(m))
    );
  }, [waveData?.all_messages, blockedUsers, mutedUsers]);`,
      '  const allPings = waveData?.all_messages || [];',
    )],
  });
  await v.render(
    [{ id: 'rb1', blockedUserId: 'bob', nodeName: 'near.example' }],
    [{ id: 'rm1', mutedUserId: 'cat', nodeName: 'near.example' }],
  );
  assert.deepEqual(v.visible(), ['LOCAL_BOB_MSG', 'NEAR_BOB_MSG', 'NEAR_CAT_MSG', 'FAR_BOB_MSG']);
});

test('[R2 Note 1] leavesItsPath refuses ASCII control characters in paths, while keeping valid queries and encoded ids', T, async (t) => {
  const { leavesItsPath } = await import('../client/src/utils/people.js');
  const BAD = ['/users/.\t./bob/block', '/users/.\n./bob/block', '/users/.\r./bob/block', '/users/%2\te./bob/block', '/users/a\x00b/block', '/users/a\x7fb/block'];
  for (const ep of BAD) assert.equal(leavesItsPath(ep), true, JSON.stringify(ep));

  const v = await mountWave(t);
  const sent = []; let api;
  v.window.fetch = async (url) => { sent.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
  await v.window.__api((f) => { api = f; });
  for (const ep of BAD) await assert.rejects(api(ep), /Invalid request/, JSON.stringify(ep));
  assert.deepEqual(sent, []);

  for (const ok of ['/search?q=a\tb', '/pings/a..b/react', `/users/${encodeURIComponent('.\t.')}/block`]) {
    await api(ok);
  }
  assert.equal(sent.length, 3);
});

test('[R2 Note 1] counterfactual: tab in a dot segment slipped past leavesItsPath and left its path', T, async (t) => {
  const v = await mountWave(t, {
    'utils/people.js': [swap('/[#\\\\\\x00-\\x1f\\x7f]/', '/[#\\\\]/')],
  });
  const sent = []; let api;
  v.window.fetch = async (url) => { sent.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
  await v.window.__api((f) => { api = f; });
  await api('/users/.\t./bob/block');
  assert.equal(sent.length, 1);
  assert.equal(new v.window.URL(sent[0], 'https://cortex.test').pathname, '/api/bob/block');
});

// ---------------------------------------------------------------------------
// Round 2 Note 2: uniform isFederatedUserId() on auxiliary federation paths

function signedAlly(name = 'near.example') {
  const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const keys = pair();
  const post = async (s, urlPath, body) => {
    const digest = `SHA-256=${crypto.createHash('sha256').update(JSON.stringify(body)).digest('base64')}`;
    const date = new Date().toUTCString();
    const signature = crypto.sign('RSA-SHA256', Buffer.from(`(request-target): post ${urlPath}\nhost: ${s.host}\ndate: ${date}\ndigest: ${digest}`), keys.privateKey).toString('base64');
    return s.api('POST', urlPath, {
      body,
      headers: {
        Date: date, Digest: digest,
        Signature: `keyId="https://${name}/api/federation/identity#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"`,
      },
    });
  };
  return {
    add: (db) => {
      const ours = pair();
      db.setServerIdentity({ nodeName: 'host.example', publicKey: ours.publicKey, privateKey: ours.privateKey });
      db.db.prepare("INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at) VALUES (?, ?, 'http://127.0.0.1:9', ?, 'active', ?)")
        .run(`fed-${name}`, name, keys.publicKey, new Date().toISOString());
    },
    post,
    send: (s, type, payload) => post(s, '/api/federation/inbox', { id: `env-${crypto.randomUUID()}`, type, payload }),
  };
}

async function auxIdCheck(t, patch = {}) {
  const near = signedAlly('near.example');
  const s = await startServer(t, {
    ...FED,
    patch,
    seed: (db) => {
      near.add(db);
      const wave = db.createWave({ title: 'Ours', createdBy: 'ann', participants: ['bob'], privacy: 'private' });
      db.db.prepare("UPDATE waves SET federation_state = 'origin' WHERE id = ?").run(wave.id);
      db.createRemoteWaveInvitation({ waveId: wave.id, nodeName: 'near.example', handle: 'bobby', invitedBy: 'ann' });
      db.createRemoteWaveInvitation({ waveId: wave.id, nodeName: 'near.example', handle: 'carol', invitedBy: 'ann' });
      return { waveId: wave.id };
    },
  });
  const answer = (handle, user) => near.post(s, '/api/federation/wave-invitations/answer', {
    originWaveId: s.seeded.waveId, handle, accepted: true, ...(user !== undefined ? { user } : {}),
  });
  const oddIds = ['../evil#', 'bob/block#', 'a<x>', 'x'.repeat(101)];
  const answerStatuses = [];
  for (const id of oddIds) {
    answerStatuses.push((await answer('bobby', { id, displayName: 'Bobby' })).status);
  }
  const membersAfterOdd = s.sql('SELECT remote_user_id FROM wave_remote_members WHERE wave_id = ?', s.seeded.waveId).map(r => r.remote_user_id);

  // Inbox auxiliary userId / sender.userId fields
  const inboxAccepted = {};
  for (const [label, type, payload] of [
    ['e2ee_key_changed', 'e2ee_key_changed', { userId: '../evil#' }],
    ['wave_key_grant_userId', 'wave_key_grant', { originWaveId: 'w1', userId: '../evil#', keys: [], senderPublicKey: 'x' }],
    ['wave_key_grant_sender', 'wave_key_grant', { originWaveId: 'w1', userId: 'ann', keys: [], senderPublicKey: 'x', sender: { userId: 'bob/block#' } }],
    ['wave_key_grant_relay', 'wave_key_grant_relay', { originWaveId: s.seeded.waveId, requestId: 'r1', keys: [], senderPublicKey: 'x', sender: { userId: '../evil#' } }],
    ['wave_key_rotated_sender', 'wave_key_rotated', { originWaveId: 'w1', keyVersion: 2, keys: [], senderPublicKey: 'x', sender: { userId: 'a<x>' } }],
  ]) {
    inboxAccepted[label] = taken(await near.send(s, type, payload));
  }
  return { s, answer, answerStatuses, membersAfterOdd, inboxAccepted };
}

test('[R2 Note 2] wave-invitations/answer and inbox key messages enforce isFederatedUserId()', T, async (t) => {
  const r = await auxIdCheck(t);
  assert.deepEqual(r.answerStatuses, [400, 400, 400, 400]);
  assert.deepEqual(r.membersAfterOdd, []);
  assert.deepEqual(r.inboxAccepted, {
    e2ee_key_changed: false,
    wave_key_grant_userId: false,
    wave_key_grant_sender: false,
    wave_key_grant_relay: false,
    wave_key_rotated_sender: false,
  });

  // Legitimate acceptances (valid id, and omitted id for older servers) still work.
  assert.equal((await r.answer('bobby', { id: 'user-near-bobby', displayName: 'Bobby' })).status, 200);
  assert.equal((await r.answer('carol')).status, 200);
  assert.deepEqual(
    r.s.sql('SELECT handle, remote_user_id FROM wave_remote_members WHERE wave_id = ? ORDER BY handle', r.s.seeded.waveId),
    [{ handle: 'bobby', remote_user_id: 'user-near-bobby' }, { handle: 'carol', remote_user_id: null }],
  );
});

test('[R2 Note 2] counterfactual: odd ids entered wave_remote_members and passed the inbox gate', T, async (t) => {
  const r = await auxIdCheck(t, srv$(
    swap('if (who.id !== undefined && who.id !== null && who.id !== \'\' && !isFederatedUserId(who.id)) {\n    return res.status(400).json({ error: \'Invalid user id\' });\n  }', ''),
    swap('const whoId = isFederatedUserId(who.id) ? who.id : null;', 'const whoId = typeof who.id === \'string\' ? who.id.slice(0, 100) : null;'),
    swap(', payload?.sender?.userId, payload?.userId', ''),
  ));
  assert.equal(r.answerStatuses[0], 200);
  assert.deepEqual(r.membersAfterOdd, ['../evil#']);
  assert.equal(r.inboxAccepted.e2ee_key_changed, true);
});
