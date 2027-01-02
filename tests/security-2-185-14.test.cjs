'use strict';

// v2.185.14: what the review of v2.185.13 left over.
//   - F-04: an allied server can use the id of someone here for one of its own
//     people. Nothing of the one here is shown, blocked, muted or followed in
//     their place, or the other way round: by the server (against a real one),
//     and by the app (the real components, under jsdom);
//   - the two notes on alert times: one reading of the clock for the start and
//     the end, and no end past the 30 days where none was given.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { startServer, ally, swap, T, root } = require('./lib/batch-2-185-9.cjs');
const clientRequire = createRequire(path.join(root, 'client/package.json'));
const esbuild = clientRequire('esbuild');
const { JSDOM } = clientRequire('jsdom');

const at = (ms) => new Date(Date.now() + ms).toISOString();
const HOUR = 3600_000, DAY = 24 * HOUR;
const FED = { extra: { FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example' } };
const taken = (r) => { assert.equal(r.status, 200, r.text); return r.body.rejected !== true; };
const db$ = (...fns) => ({ 'database-sqlite.js': fns });
const srv$ = (...fns) => ({ 'server.js': fns });

// ---------------------------------------------------------------------------
// F-04, the server

/**
 * ann, bob, cat and adm are here. near.example has people with the ids bob and
 * cat too, who write in a wave ann has a copy of. bob and cat write in a wave
 * of ours.
 */
async function clash(t, patch = {}) {
  const near = ally('near.example');
  const s = await startServer(t, { ...FED, patch, seed: (db) => {
    near.add(db);
    db.createParticipantWave({ id: 'copy', title: 'Theirs', privacy: 'crossServer', federationAudience: 'everyone', createdBy: 'ann', originNode: 'near.example', originWaveId: 'w1' });
    const ours = db.createWave({ title: 'Ours', createdBy: 'ann', participants: ['bob', 'cat'], privacy: 'private' }).id;
    for (const p of ['bob', 'cat']) { db.addWaveParticipant(ours, p); db.createPing({ waveId: ours, authorId: p, content: `from ${p}` }); }
    return { ours };
  } });
  const send = (id, handle, displayName) => near.send(s, 'new_ping', { originWaveId: 'w1', author: { id, handle, displayName }, ping: { id: `p-${id}`, content: 'hello', createdAt: at(0) } });
  assert.ok(taken(await send('bob', 'bobby', 'Other Bob')));
  assert.ok(taken(await send('cat', 'kitty', 'Other Cat')));
  const ann = await s.login('ann');
  const call = (method, p, body) => s.api(method, p, { token: ann, body });
  const ok = async (method, p, body) => { const r = await call(method, p, body); assert.ok(r.status < 300, `${method} ${p}: ${r.status} ${r.text}`); return r.body; };
  const AT = '?node=near.example';
  return { s, near, ann, call, ok, AT,
    oursBy: async () => (await ok('GET', `/api/waves/${s.seeded.ours}`)).all_messages.map(p => p.author_id).sort(),
    name: async (p) => { const r = await call('GET', p); return r.status === 200 ? `${r.body.displayName}${r.body.isRemote ? `@${r.body.nodeName}` : ''}` : r.status; },
    listed: async (what, key) => (await ok('GET', `/api/users/${what}`))[`${what}Users`].map(u => `${u[key]}@${u.nodeName || 'here'}`).sort() };
}

test('[F-04] a profile is that of the person on the server asked for', T, async (t) => {
  const c = await clash(t);
  assert.equal(await c.name('/api/users/bob/profile'), 'bob');
  assert.equal(await c.name('/api/users/bob/profile?node=near.example'), 'Other Bob@near.example');
  assert.equal(await c.name('/api/users/bob/profile?node=Host.Example'), 'bob', 'ours, by name');
  assert.equal(await c.name('/api/users/bob/profile?node=far.example'), 404, 'never someone else');
  assert.equal(await c.name('/api/users/ann/profile?node=near.example'), 404);
  for (const bad of ['node=a&node=b', 'node[x]=1', `node=${'x'.repeat(300)}`]) assert.equal(await c.name(`/api/users/bob/profile?${bad}`), 400, bad);
  // What the app tells them apart by is in both forms of the wave.
  const wave = await c.ok('GET', '/api/waves/copy');
  const small = await c.ok('GET', '/api/waves/copy/pings?fields=minimal');
  for (const list of [wave.all_messages, wave.messages, small.pings]) assert.deepEqual(list.map(p => [p.author_id, p.isRemote, p.authorNode]), [['bob', true, 'near.example'], ['cat', true, 'near.example']]);
});
test('[F-04] counterfactual: it was the one here', T, async (t) => {
  const c = await clash(t, srv$(swap('const user = nodeName ? null : db.findUserById(req.params.id);', 'const user = db.findUserById(req.params.id);')));
  assert.equal(await c.name('/api/users/bob/profile?node=near.example'), 'bob');
});

/** ann blocks near.example's bob and mutes its cat. */
async function shutOut(t, patch) {
  const c = await clash(t, patch);
  await c.ok('POST', `/api/users/bob/block${c.AT}`);
  await c.ok('POST', `/api/users/cat/mute${c.AT}`);
  const out = { blocked: await c.listed('blocked', 'blockedUserId'), muted: await c.listed('muted', 'mutedUserId'), ours: await c.oursBy() };
  // Our bob may still ask ann to be a contact.
  const asked = await c.s.api('POST', '/api/contacts/request', { token: await c.s.login('bob'), body: { toUserId: 'ann' } });
  out.bobMayAsk = asked.status === 201;
  return { c, out };
}
const APART = { blocked: ['bob@near.example'], muted: ['cat@near.example'], ours: ['bob', 'cat'], bobMayAsk: true };
test('[F-04] blocking or muting them is not blocking or muting the one here', T, async (t) => {
  const { c, out } = await shutOut(t, {});
  assert.deepEqual(out, APART);
  // Both can be blocked, and each let go by itself.
  await c.ok('POST', '/api/users/bob/block');
  await c.ok('POST', '/api/users/cat/mute');
  assert.deepEqual(await c.oursBy(), []);
  await c.ok('DELETE', `/api/users/bob/block${c.AT}`);
  await c.ok('DELETE', `/api/users/cat/mute${c.AT}`);
  assert.deepEqual([await c.listed('blocked', 'blockedUserId'), await c.listed('muted', 'mutedUserId')], [['bob@here'], ['cat@here']]);
  await c.ok('POST', `/api/users/bob/block${c.AT}`);
  await c.ok('DELETE', '/api/users/bob/block');
  assert.deepEqual(await c.listed('blocked', 'blockedUserId'), ['bob@near.example'], 'without a server: the one here first');
  // Without a server and nobody here blocked, it is the other, as before.
  await c.ok('DELETE', '/api/users/bob/block');
  assert.deepEqual(await c.listed('blocked', 'blockedUserId'), []);
  assert.equal((await c.call('DELETE', `/api/users/bob/block${c.AT}`)).status, 404);
});
test('[F-04] one with your own id can be blocked and muted; you can\'t', T, async (t) => {
  const c = await clash(t);
  await c.near.send(c.s, 'user_profile', { user: { id: 'ann', handle: 'annie', displayName: 'Other Ann' } });
  for (const what of ['block', 'mute']) {
    assert.equal((await c.call('POST', `/api/users/ann/${what}`)).status, 400);
    assert.equal((await c.call('POST', `/api/users/ann/${what}?node=host.example`)).status, 400);
    await c.ok('POST', `/api/users/ann/${what}${c.AT}`);
  }
  assert.deepEqual(await c.listed('blocked', 'blockedUserId'), ['ann@near.example']);
});
test('[F-04] counterfactuals: the one here was blocked, or their messages hidden, or their request refused', T, async (t) => {
  const named = await shutOut(t, srv$(swap('db.blockUser(userId, targetUserId, nodeName)', 'db.blockUser(userId, targetUserId)'), swap('db.muteUser(userId, targetUserId, nodeName)', 'db.muteUser(userId, targetUserId)')));
  assert.deepEqual(named.out, { blocked: ['bob@here'], muted: ['cat@here'], ours: [], bobMayAsk: false });
  const hidden = await shutOut(t, db$(...['remote_blocks', 'remote_mutes'].map(x => swap(`        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = ${x}.remote_user_id)\n`, ''))));
  assert.deepEqual(hidden.out, { ...APART, ours: [] });
  const refused = await shutOut(t, db$(swap(`        (user_id = ? AND blocked_user_id = ?) OR (user_id = ? AND blocked_user_id = ?)
      LIMIT 1
    \`).get(userId, otherUserId, otherUserId, userId);`, `        (user_id = ? AND blocked_user_id = ?) OR (user_id = ? AND blocked_user_id = ?)
      UNION ALL SELECT 1 FROM remote_blocks WHERE user_id = ? AND remote_user_id = ?
      LIMIT 1
    \`).get(userId, otherUserId, otherUserId, userId, userId, otherUserId);`)));
  assert.deepEqual(refused.out, { ...APART, bobMayAsk: false });
});

/** Who of near.example may still invite ann: asked of its bob, after what `block` did. */
async function invited(t, block, patch = {}, inviter = { id: 'bob', handle: 'bobby' }) {
  const c = await clash(t, patch);
  await c.ok('POST', `/api/users/bob/block${block === 'theirs' ? c.AT : ''}`);
  assert.ok(taken(await c.near.send(c.s, 'wave_invite', { wave: { id: 'w9', title: 'Come' }, participants: [], invitedUserHandle: 'ann', invitedBy: inviter, memberCount: 1 })));
  return c.s.sql('SELECT COUNT(*) n FROM federated_wave_invitations')[0].n === 1;
}
test('[F-04] an invitation is refused for who sent it, not for who has their id here', T, async (t) => {
  assert.equal(await invited(t, 'theirs'), false);
  assert.equal(await invited(t, 'theirs', {}, { id: 'bob', handle: 'renamed' }), false, 'nor by another handle');
  assert.equal(await invited(t, 'ours'), true);
});
test('[F-04] counterfactual: a block of the one here refused it', T, async (t) => {
  assert.equal(await invited(t, 'ours', srv$(swap('if (db.hasBlockedRemote(invitedUser.id, sourceNode.nodeName, inviter.handle, inviter.id)) {', 'if (db.isBlocked(invitedUser.id, inviter.id)) {'))), false);
});

/** ann has our bob as a contact, then follows near.example's people. */
async function follow(t, patch) {
  const c = await clash(t, patch);
  await c.ok('POST', '/api/contacts', { handle: 'bob' });
  const contacts = async () => (await c.ok('GET', '/api/contacts')).map(x => `${x.name}@${x.nodeName || 'here'}`).sort();
  const before = await contacts();
  const r = await c.call('POST', '/api/contacts/follow', { userId: 'cat', nodeName: 'near.example' });
  return { c, contacts, out: { before, follow: r.status, after: await contacts() } };
}
test('[F-04] following them never makes a contact of the one here', T, async (t) => {
  const { c, contacts, out } = await follow(t, {});
  assert.deepEqual(out, { before: ['bob@here'], follow: 400, after: ['bob@here'] });
  assert.equal((await c.call('POST', '/api/contacts/follow', { userId: 'cat' })).status, 400);
  assert.equal((await c.call('DELETE', `/api/contacts/follow/bob${c.AT}`)).status, 400, 'nor ends one');
  // Anyone else is followed as before, with their server or without.
  await c.near.send(c.s, 'user_profile', { user: { id: 'near-nell', handle: 'nell', displayName: 'Nell' } });
  await c.ok('POST', '/api/contacts/follow', { userId: 'near-nell', nodeName: 'near.example' });
  assert.deepEqual(await contacts(), ['Nell@near.example', 'bob@here']);
  assert.equal((await c.call('DELETE', '/api/contacts/follow/near-nell?node=far.example')).status, 400);
  await c.ok('DELETE', `/api/contacts/follow/near-nell${c.AT}`);
  await c.ok('POST', '/api/contacts/follow', { userId: 'near-nell' });
  await c.ok('DELETE', '/api/contacts/follow/near-nell');
  assert.deepEqual(await contacts(), ['bob@here']);
  for (const body of [{ userId: { a: 1 } }, { userId: 'near-nell', nodeName: ['near.example'] }]) assert.equal((await c.call('POST', '/api/contacts/follow', body)).status, 400);
});
test('[F-04] counterfactual: it did, and a contact here was listed as theirs too', T, async (t) => {
  const { out } = await follow(t, { ...db$(swap(' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = c.contact_id)', '')),
    ...srv$(swap("if (typeof userId !== 'string' || db.findUserById(userId)) return null;", '')) });
  assert.deepEqual(out, { before: ['Other Bob@near.example', 'bob@here'], follow: 200, after: ['Other Bob@near.example', 'Other Cat@near.example', 'bob@here', 'cat@here'] });
});

// ---------------------------------------------------------------------------
// F-04, the app

test('[F-04] the app tells people apart by id and server', async () => {
  const p = await import('../client/src/utils/people.js');
  const here = { author_id: 'bob', isRemote: false }, there = { author_id: 'bob', isRemote: true, authorNode: 'near.example' };
  assert.deepEqual([p.isOwnPing(here, 'bob'), p.isOwnPing(there, 'bob'), p.isOwnPing(here, 'ann'), p.isOwnPing({}, undefined)], [true, false, false, false]);
  assert.deepEqual([p.sameAuthor(here, here), p.sameAuthor(here, there), p.sameAuthor(there, { ...there }), p.sameAuthor(there, { ...there, authorNode: 'far.example' })], [true, false, true, false]);
  const list = [{ blockedUserId: 'bob', nodeName: 'near.example' }, { blockedUserId: 'cat', nodeName: null }];
  const listed = (id, node) => p.inPeopleList(list, 'blockedUserId', id, node);
  assert.deepEqual([listed('bob'), listed('bob', 'near.example'), listed('cat'), listed('cat', 'near.example')], [false, true, true, false]);
  assert.equal(p.inPeopleList(undefined, 'id', 'bob'), false);
  assert.deepEqual([p.nodeQuery(null), p.nodeQuery('a b&c')], ['', '?node=a%20b%26c']);
});

test('[F-04] nowhere does the app compare a ping\'s author by id alone', () => {
  const dir = path.join(root, 'client/src');
  const found = [];
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    if (!/\.jsx?$/.test(f) || f.endsWith('utils/people.js')) continue;
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((line, i) => {
      if (/\bauthor_?[iI]d\s*[!=]==|[!=]==\s*[\w.?]*\bauthor_?[iI]d\b/.test(line)) found.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

/** The real Message and UserProfileModal, wired as MainApp does. `patch`: { file ending: [functions] }. */
async function bundle(patch = {}) {
  const entry = `
    import React, { useState, act } from 'react';
    import { createRoot } from 'react-dom/client';
    import Message from './components/messages/Message.jsx';
    import UserProfileModal from './components/profile/UserProfileModal.jsx';
    import { useAPI, AuthContext } from './hooks/useAPI.js';
    const noop = () => {};
    function Page({ pings, api, acted, blocked, people }) {
      const [who, setWho] = useState(null);
      return React.createElement(React.Fragment, null,
        ...pings.map(m => React.createElement('section', { key: m.id, id: m.id }, React.createElement(Message, {
          message: m, currentUserId: 'bob', currentUser: { id: 'bob', role: 'user' }, collapsed: {}, contentCollapsed: {}, participants: [], contacts: people,
          onReply: noop, onDelete: noop, onEdit: noop, onReact: noop, onStartMove: noop, onReport: noop, fetchAPI: api, wave: { id: 'w' },
          onShowProfile: (id, nodeName = null) => setWho({ id, nodeName }) }))),
        React.createElement(UserProfileModal, { isOpen: !!who, userId: who?.id, nodeName: who?.nodeName || null, currentUser: { id: 'bob' }, fetchAPI: api, showToast: noop,
          contacts: [{ id: 'cat', name: 'cat', nodeName: null, mutual: true }], blockedUsers: blocked, mutedUsers: [], onClose: noop,
          onBlock: (...a) => acted.push(['block', ...a]), onMute: (...a) => acted.push(['mute', ...a]), onFollow: (...a) => acted.push(['follow', ...a]) }));
    }
    window.__mount = (props) => act(async () => { createRoot(document.getElementById('root')).render(React.createElement(Page, props)); });
    window.__act = act;
    // The app's own way of asking the server, to see where a request goes.
    const Ask = ({ give }) => { give(useAPI().fetchAPI); return null; };
    window.__api = (give) => act(async () => { createRoot(document.createElement('div')).render(React.createElement(AuthContext.Provider, { value: { token: 't', logout: noop } }, React.createElement(Ask, { give }))); });
  `;
  const used = new Set();
  const out = await esbuild.build({
    stdin: { contents: entry, resolveDir: path.join(root, 'client/src'), loader: 'jsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"development"', 'import.meta.env': '{}' },
    plugins: [{ name: 'patch', setup(build) {
      build.onLoad({ filter: /\.jsx?$/ }, ({ path: file }) => {
        const key = Object.keys(patch).find(k => file.endsWith(k));
        if (!key) return undefined;
        used.add(key);
        return { contents: patch[key].reduce((s, fn) => fn(s), fs.readFileSync(file, 'utf8')), loader: 'jsx' };
      });
      // Not needed here, and heavy.
      build.onLoad({ filter: /(livekit-client|hls)[^/]*\.(m?js)$/ }, () => ({ contents: 'export default {};', loader: 'js' }));
    } }],
  });
  assert.equal(used.size, Object.keys(patch).length, 'counterfactual matched no file');
  return out.outputFiles[0].text;
}
test.after(() => esbuild.stop());

/** bob is signed in. His own ping, and one by near.example's person who has his id. */
async function look(t, patch, blocked = [], more = [], contacts = []) {
  const { window } = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://cortex.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => window.close());
  window.IS_REACT_ACT_ENVIRONMENT = true;
  window.setImmediate = setImmediate; window.clearImmediate = clearImmediate;
  window.MessageChannel = class { constructor() { const a = { onmessage: null, close() {} }, b = { onmessage: null, close() {} }; a.postMessage = (d) => setImmediate(() => b.onmessage?.({ data: d })); b.postMessage = (d) => setImmediate(() => a.onmessage?.({ data: d })); this.port1 = a; this.port2 = b; } };
  window.console.error = window.console.warn = window.console.log = () => {};
  window.eval(await bundle(patch));
  const asked = [], acted = [];
  const api = async (url) => {
    asked.push(url);
    if (url.includes('/videos')) return { videos: [] };
    const id = url.split('/')[2];
    return url.includes('node=') ? { id, handle: `${id}-there`, displayName: `Other ${id}`, isRemote: true, nodeName: 'near.example' } : { id, handle: id, displayName: id, isRemote: false };
  };
  const base = { content: 'hello', created_at: at(-1000), privacy: 'private', reactions: {}, readBy: [], children: [] };
  await window.__mount({ api, acted, blocked, people: contacts, pings: [
    { ...base, id: 'mine', author_id: 'bob', sender_name: 'bob', isRemote: false },
    { ...base, id: 'theirs', author_id: 'bob', sender_name: 'Other bob', isRemote: true, authorNode: 'near.example' },
    { ...base, id: 'kitty', author_id: 'cat', sender_name: 'Other cat', isRemote: true, authorNode: 'near.example' },
    ...more.map(m => ({ ...base, ...m })),
  ] });
  const doc = window.document;
  const press = (el) => window.__act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  const menu = async (id) => {
    await press(doc.querySelector(`#${id} [aria-label="Message actions"]`));
    const said = doc.getElementById(id).textContent;
    return ['Move', 'Edit', 'Delete', 'Report'].filter(w => said.includes(w));
  };
  const open = async (id, name) => {
    await press([...doc.querySelectorAll(`#${id} span`)].find(e => e.textContent.trim() === name));
    return { asked: asked.filter(u => u.includes('/profile')).at(-1), buttons: [...doc.querySelectorAll('button')].map(b => b.textContent.trim()).filter(x => /BLOCK|MUTE|FOLLOW|CALL|CONTACT/.test(x)) };
  };
  return { menu, open, acted, press, doc, asked, window };
}
test('[F-04] a message from another server is never yours to edit, and its name opens its author', T, async (t) => {
  const v = await look(t, {});
  assert.deepEqual(await v.menu('mine'), ['Move', 'Edit', 'Delete']);
  assert.deepEqual(await v.menu('theirs'), ['Report']);
  assert.deepEqual(await v.open('mine', 'bob'), { asked: '/users/bob/profile', buttons: [] });
  const other = ['◇ FOLLOW', 'BLOCK', 'MUTE'];
  assert.deepEqual(await v.open('theirs', 'Other bob'), { asked: '/users/bob/profile?node=near.example', buttons: other });
  // Nor is a contact of yours here followed, or called, in their place.
  assert.deepEqual(await v.open('kitty', 'Other cat'), { asked: '/users/cat/profile?node=near.example', buttons: other });
  for (const b of other) await v.press([...v.doc.querySelectorAll('button')].find(x => x.textContent.trim() === b));
  assert.deepEqual(v.acted.map(a => [...a]), ['follow', 'block', 'mute'].map(what => [what, 'cat', 'Other cat', 'near.example']));
});
test('[F-04] having blocked the one here isn\'t shown as having blocked the other', T, async (t) => {
  assert.ok((await (await look(t, {}, [{ blockedUserId: 'cat', nodeName: null }])).open('kitty', 'Other cat')).buttons.includes('BLOCK'));
  assert.ok(!(await (await look(t, {}, [{ blockedUserId: 'cat', nodeName: 'near.example' }])).open('kitty', 'Other cat')).buttons.includes('BLOCK'));
});
test('[F-04] counterfactual: it was offered as yours, and opened the one here', T, async (t) => {
  const v = await look(t, { 'utils/people.js': [swap('!ping.isRemote && ping.author_id', 'ping.author_id'), swap("(ping?.isRemote ? (ping.authorNode || ping.originNode || '?') : null)", '(null)')] });
  assert.deepEqual(await v.menu('theirs'), ['Move', 'Edit', 'Delete']);
  assert.equal((await v.open('theirs', 'Other bob')).asked, '/users/bob/profile');
});

// ---------------------------------------------------------------------------
// Review round 1: an id from another server is an id, and nothing else

const ODD = ['bob/profile?', 'bob/block#', '../contacts/cat#', 'bob" data-node="" data-x="', 'r-victim<x>', ' solo ', '..', '.', 'a\\b', 'a b', "a'b", 'a\nb', '%2e%2e', 'x'.repeat(101), 7, { a: 1 }];
/** What a server with odd ids gets to keep here: how many people, pings and questions. */
async function odd(t, patch = {}) {
  const c = await clash(t, patch);
  const author = { id: 'ned', handle: 'ned', displayName: 'Ned' };
  const ping = (over, by = author) => c.near.send(c.s, 'new_ping', { originWaveId: 'w1', author: by, ping: { id: 'p-x', content: 'x', createdAt: at(0), ...over } });
  let n = 0;
  const took = {};
  const count = async (what, r) => { r = await r; if (r.status !== 200) took.failed = (took.failed || 0) + 1; took[what] = (took[what] || 0) + (r.status === 200 && taken(r) ? 1 : 0); };
  for (const id of ODD) {
    n++;
    await count('author', ping({ id: `p-a${n}` }, { ...author, id, handle: `ned${n}` }));
    await count('profile', c.near.send(c.s, 'user_profile', { user: { id, handle: `pat${n}`, displayName: 'Pat' } }));
    await count('inviter', c.near.send(c.s, 'wave_invite', { wave: { id: `w-i${n}`, title: 'Q' }, invitedUserHandle: 'ann', invitedBy: { id, handle: `ivy${n}` } }));
    if (String(id).length === 101) continue; // a ping's may be longer
    await count('ping', ping({ id }));
    await count('parent', ping({ id: `p-r${n}`, parentId: id }));
  }
  const held = c.s.sql("SELECT id FROM remote_users WHERE handle LIKE 'ned%' OR handle LIKE 'pat%' OR handle LIKE 'ivy%'").length
    + c.s.sql("SELECT id FROM remote_pings WHERE id NOT IN ('p-bob', 'p-cat')").length;
  return { c, took, held, ping, author };
}
const NONE = { author: 0, profile: 0, inviter: 0, ping: 0, parent: 0 };
test('[R1 F-01] people and pings with an id that could be read as something else are refused', T, async (t) => {
  const { c, took, held, ping, author } = await odd(t);
  assert.deepEqual([took, held], [NONE, 0]);
  // Those that Cortex makes, and others like them, are taken.
  for (const [i, id] of ['user-3f2b8c1e-0000-4000-8000-000000000001', 'user-mal', 'u_1.b:c@d'].entries()) assert.ok(taken(await ping({ id: `ping-ok${i}`, parentId: i ? 'ping-ok0' : null }, { ...author, id, handle: `ok${i}` })), id);
  // In the history of a broadcast, only the odd ones are left out.
  const d = (id, by = 'ned', more = {}) => ({ id, content: 'x', createdAt: at(0), author: { id: by, handle: by.replace(/\W/g, ''), displayName: 'N', nodeName: 'near.example' }, ...more });
  assert.ok(taken(await c.near.send(c.s, 'wave_broadcast', { wave: { id: 'w9', title: 'All' }, participants: [{ id: 'eve/block#', handle: 'eve', nodeName: 'near.example' }, { id: 'eva', handle: 'eva', nodeName: 'near.example' }],
    pings: [d('b1'), d('../x'), d('b3', 'bob/block#'), d('b4', 'ned', { parentId: 'a?b' }), d('b5', 'ned', { parentId: 'b1' })] })));
  assert.deepEqual(c.s.sql("SELECT id FROM remote_pings WHERE origin_wave_id = 'w9' ORDER BY id").map(r => r.id), ['b1', 'b5']);
  assert.deepEqual(c.s.sql("SELECT id FROM remote_users WHERE handle LIKE 'ev%'").map(r => r.id), ['eva']);
});
test('[R1 F-01] counterfactual: they were kept', T, async (t) => {
  const { took } = await odd(t, srv$(swap('if (badId) reject(badId);', '')));
  assert.ok(took.author > 10 && took.ping > 10 && took.profile > 10 && took.inviter > 10 && took.parent > 10, JSON.stringify(took));
});
test('[R1 F-01, F-03] one kept from before is blocked, muted and let go as who they are', T, async (t) => {
  const c = await clash(t);
  const old = ['r-victim<x>', ' solo ', 'bob/block#', 'bob/profile?'];
  for (const [i, id] of ['r-victim', ...old].entries()) c.s.sql("INSERT INTO remote_users (id, node_name, handle, display_name, cached_at, updated_at) VALUES (?, 'near.example', ?, ?, ?, ?)", id, `h${i}`, `N${i}`, at(0), at(0));
  for (const [i, id] of old.entries()) {
    const p = `/api/users/${encodeURIComponent(id)}`;
    assert.equal(await c.name(`${p}/profile${c.AT}`), `N${i + 1}@near.example`, id);
    for (const [what, key] of [['block', 'blocked'], ['mute', 'muted']]) {
      await c.ok('POST', `${p}/${what}${c.AT}`);
      assert.deepEqual(await c.listed(key, `${key}UserId`), [`${id}@near.example`]);
      await c.ok('DELETE', `${p}/${what}${c.AT}`);
      assert.deepEqual(await c.listed(key, `${key}UserId`), []);
    }
    await c.ok('POST', '/api/contacts/follow', { userId: id, nodeName: 'near.example' });
    await c.ok('DELETE', `/api/contacts/follow/${encodeURIComponent(id)}${c.AT}`);
  }
  // This server, by name, is never another's person.
  assert.equal(await c.name('/api/users/r-victim/profile'), 'N0@near.example');
  assert.equal(await c.name('/api/users/r-victim/profile?node=host.example'), 404);
});
test('[R1 F-03] counterfactual: another was blocked in their place', T, async (t) => {
  const c = await clash(t, srv$((src) => src.replaceAll('const targetUserId = req.params.id;', 'const targetUserId = sanitizeInput(req.params.id);')));
  for (const id of ['r-victim', 'r-victim<x>']) c.s.sql("INSERT INTO remote_users (id, node_name, handle, cached_at, updated_at) VALUES (?, 'near.example', ?, ?, ?)", id, `h${id.length}`, at(0), at(0));
  await c.ok('POST', `/api/users/${encodeURIComponent('r-victim<x>')}/block${c.AT}`);
  assert.deepEqual(await c.listed('blocked', 'blockedUserId'), ['r-victim@near.example']);
});

// The app, for ids kept from before this release.
const INJECT = 'bob" data-node="" data-x="';
const NELL = { id: INJECT, handle: 'nell', displayName: 'Nell</span><span class="mention-link" data-user-id="bob">x', nodeName: 'near.example', isRemote: true };
const strange = { id: 'strange', author_id: 'bob/profile?', sender_name: 'Strange', isRemote: true, authorNode: 'near.example' };
const called = { id: 'called', content: 'hey @nell', author_id: 'zed', sender_name: 'Zed', isRemote: true, authorNode: 'near.example' };
/** Where the profile of a strange id, and a mention of one, lead. */
async function leads(t, patch = {}) {
  const v = await look(t, patch, [], [strange, called], [NELL]);
  const where = (u) => { const url = new v.window.URL(`/api${u}`, 'https://cortex.test'); return [decodeURIComponent(url.pathname), url.searchParams.get('node')]; };
  const name = where((await v.open('strange', 'Strange')).asked);
  const tags = [...v.doc.querySelectorAll('#called .mention-link')];
  await v.press(tags[0]);
  return { v, name, tags: tags.length, mention: where(v.asked.filter(u => u.includes('/profile')).at(-1)) };
}
test('[R1 F-01, F-02] the app asks about them, whatever their id or name', T, async (t) => {
  const { v, ...got } = await leads(t);
  assert.deepEqual(got, { name: ['/api/users/bob/profile?/profile', 'near.example'], tags: 1, mention: [`/api/users/${INJECT}/profile`, 'near.example'] });
  // And nothing it asks for can turn into a request for something else.
  const sent = []; let api;
  v.window.fetch = async (url) => { sent.push(url); return { ok: true, status: 200, json: async () => ({}) }; };
  await v.window.__api((f) => { api = f; });
  for (const bad of ['/users/../block', '/pings/./react', '/pings/%2E./react', '/pings/../users/bob/block#/react', '/users/a\\b/block', '/contacts/..']) await assert.rejects(api(bad), /Invalid request/, bad);
  assert.deepEqual(sent, []);
  await api('/search?q=../a#b'); await api('/pings/a..b/react'); await api(`/users/${encodeURIComponent('../x#')}/block`);
  assert.equal(sent.length, 3);
});
test('[R1 F-01, F-02] counterfactuals: they led to the one here', T, async (t) => {
  const raw = await leads(t, { 'profile/UserProfileModal.jsx': [swap('/users/${encodeURIComponent(userId)}/profile', '/users/${userId}/profile')] });
  assert.equal(raw.name[0], '/api/users/bob/profile');
  const attr = await leads(t, { 'messages/MessageWithEmbeds.jsx': [swap("encodeURIComponent(user?.id || '')", "(user?.id || '')"), swap("replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')", 'toString()')] });
  assert.deepEqual([attr.mention, attr.tags], [['/api/users/bob/profile', null], 2]);
});
test('[R1 F-01] no id of a person or a ping goes into a path as it is', () => {
  const dir = path.join(root, 'client/src'), found = [];
  for (const f of fs.readdirSync(dir, { recursive: true }).filter(f => /\.jsx?$/.test(f) && !f.startsWith('srd'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const [path] of src.matchAll(/`\/[a-z][^`\n]*/g)) {
      if (/\/(users|contacts|pings|members|participants|roles)\/\$\{(?!encodeURIComponent)/.test(path) && !/^`\/admin\/|\/roles\/\$\{(target|r|role)\.id\}/.test(path.replace(/members\/\$\{encodeURIComponent\([^)]*\)\}/, ''))) found.push(`${f}: ${path}`);
    }
  }
  assert.deepEqual(found, []);
});

// ---------------------------------------------------------------------------
// Alert times

const alerts = (s) => s.sql('SELECT origin_alert_id id, start_time, end_time FROM alerts WHERE origin_node IS NOT NULL');
/** near.example's alerts, on a server whose clock moves a millisecond at every reading. */
async function times(t, patch = []) {
  const near = ally('near.example');
  const s = await startServer(t, { ...FED,
    seed: (db) => { near.add(db); db.createAlertSubscription({ sourceNode: 'near.example', categories: ['system'], createdBy: 'adm' }); return {}; },
    patch: srv$(...patch, (src) => `${src}\n{ const real = Date.now.bind(Date); let n = 0; Date.now = () => real() + n++; }\n`) });
  const put = async (alertId, more) => taken(await near.send(s, 'alert_broadcast', { alertId, title: 'Water off', content: 'Until noon', priority: 'info', category: 'system', ...more }));
  const ahead = (id) => (Date.parse(alerts(s).find(a => a.id === id).end_time) - Date.now()) / DAY;
  return { s, near, put, ahead };
}
const PAST_IT = { startTime: '9999-01-01T00:00:00.000Z', endTime: '9999-12-31T00:00:00.000Z' };
test('[028] an alert wholly past the 30 days is refused, whatever the clock does meanwhile', T, async (t) => {
  const { s, put, ahead } = await times(t);
  assert.ok(!await put('far', PAST_IT));
  assert.ok(!await put('open', { startTime: PAST_IT.startTime }), 'nor put up for a day after them');
  // Without an end: a day, but not past the 30 days either.
  assert.ok(await put('late', { startTime: at(29.5 * DAY) }));
  assert.ok(ahead('late') > 29.9 && ahead('late') <= 30.01, `${ahead('late')}`);
  assert.ok(await put('soon', { startTime: at(2 * DAY) }));
  assert.ok(Math.abs(ahead('soon') - 3) < 0.01);
  assert.ok(await put('now', {}));
  assert.ok(Math.abs(ahead('now') - 1) < 0.01);
  assert.equal(alerts(s).length, 3);
});
test('[028] counterfactuals: the clock let one through, and a day was added to the 30', T, async (t) => {
  const ticking = await times(t, [swap('new Date(Math.min(at, now + ALERT_HORIZON_MS))', 'new Date(Math.min(at, Date.now() + ALERT_HORIZON_MS))')]);
  assert.ok(await ticking.put('far', PAST_IT));
  const day = await times(t, [swap('|| alertTime(new Date(Math.max(now, Date.parse(startTime)) + 24 * 60 * 60 * 1000).toISOString(), now);', '|| new Date(Math.max(now, Date.parse(startTime)) + 24 * 60 * 60 * 1000).toISOString();')]);
  assert.ok(await day.put('open', { startTime: PAST_IT.startTime }));
  assert.ok(day.ahead('open') > 30.9);
});
