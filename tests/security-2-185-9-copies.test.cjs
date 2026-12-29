'use strict';

// v2.185.9, finding NEON-013: a copy of another server's wave has its owner and
// staff there. `createdBy` on it is only whoever here accepted first, and gives
// them nothing. Run against a real server, then with the fix taken out.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { startServer, ally, swap, T } = require('./lib/batch-2-185-9.cjs');

const FEDERATED = { FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example' };

const TOKEN = 'a-posting-token-from-before';
/** A wave of near.example's with ann (who accepted first) and bob here, and one of ann's own. */
const seedCopy = ({ audience = 'people' } = {}) => (db) => {
  const copy = db.createWave({ title: 'Theirs', createdBy: 'ann', participants: ['bob', 'adm'], privacy: 'crossServer' }).id;
  db.db.prepare("UPDATE waves SET federation_state = 'participant', federation_audience = ?, origin_node = 'near.example', origin_wave_id = 'wave-there' WHERE id = ?").run(audience, copy);
  const own = db.createWave({ title: 'Ours', createdBy: 'ann', participants: ['bob', 'adm'], privacy: 'private' }).id;
  for (const id of ['cat', 'bob', 'adm']) { db.addContact?.('ann', id); db.addContact?.(id, 'ann'); }
  return { copy, own };
};
const row = (s, id) => s.sql('SELECT title, topic, privacy, crew_id, created_by, federation_state, post_policy FROM waves WHERE id = ?', id)[0];
const people = (s, id) => s.sql('SELECT user_id FROM wave_participants WHERE wave_id = ? ORDER BY user_id', id).map(r => r.user_id);

/** What each route answers for this person on this wave. Deleting is last. */
const attempt = async (s, token, wave) => {
  const ask = async (method, p, body) => { const r = await s.api(method, `/api/waves/${wave}${p}`, { token, body }); return r.body?.code || r.status; };
  return {
    settings: await ask('PUT', '', { title: 'Renamed', topic: 'New', postPolicy: 'staff' }),
    add: await ask('POST', '/participants', { userId: 'cat' }),
    elsewhere: await ask('POST', '/invite-federated', { participants: ['@zed@other.example'] }),
    role: await ask('PUT', '/roles/bob', { role: 'moderator' }),
    unrole: await ask('DELETE', '/roles/bob'),
    unroleFirst: await ask('DELETE', '/roles/ann'),
    token: await ask('POST', '/tokens', { name: 'Poster' }),
    webhook: await ask('POST', '/incoming-webhooks', { name: 'Hook' }),
    encrypt: await ask('POST', '/encrypt', { keyDistribution: [] }),
    remove: await ask('DELETE', '/participants/bob'),
    delete: await ask('DELETE', ''),
  };
};
const REFUSED = { settings: 'NOT_ORIGIN', add: 'NOT_ORIGIN', elsewhere: 'NOT_ORIGIN', role: 'NOT_ORIGIN', unrole: 'NOT_ORIGIN', unroleFirst: 'NOT_ORIGIN', token: 403, webhook: 403, encrypt: 'ENCRYPT_ON_ORIGIN', remove: 'NOT_ORIGIN', delete: 'NOT_ORIGIN' };
const NO_ROLE_RULE = swap('  if (isWaveCopy(wave)) return null;\n', '');
const NO_REFUSAL = swap('  if (!isWaveCopy(wave)) return false;\n', '  return false;\n');
const NO_JOIN_RULE = swap("  if (isWaveCopy(wave)) {\n    return { status: 409,", '  if (false) {\n    return { status: 409,');

test('[013] whoever accepted first can change nothing about another server\'s wave, nor can an admin here', T, async (t) => {
  const s = await startServer(t, { seed: seedCopy(), extra: FEDERATED });
  const before = [row(s, s.seeded.copy), people(s, s.seeded.copy)];
  assert.deepEqual(await attempt(s, await s.login('ann'), s.seeded.copy), REFUSED);
  assert.deepEqual(await attempt(s, await s.login('adm'), s.seeded.copy), REFUSED);
  assert.deepEqual([row(s, s.seeded.copy), people(s, s.seeded.copy)], before, 'and nothing changed');
  assert.equal(s.sql('SELECT COUNT(*) c FROM wave_invitations')[0].c, 0);
});

test('[013] counterfactual: taken for its owner, they rename it, invite into it and delete it for everyone', T, async (t) => {
  const s = await startServer(t, { seed: seedCopy(), patch: { 'server.js': [NO_ROLE_RULE, NO_REFUSAL, NO_JOIN_RULE] } });
  const token = await s.login('ann');
  assert.equal((await s.api('PUT', `/api/waves/${s.seeded.copy}`, { token, body: { title: 'Renamed' } })).status, 200);
  assert.equal(row(s, s.seeded.copy).title, 'Renamed');
  assert.ok([200, 202].includes((await s.api('POST', `/api/waves/${s.seeded.copy}/participants`, { token, body: { userId: 'cat' } })).status));
  assert.equal((await s.api('DELETE', `/api/waves/${s.seeded.copy}`, { token })).status, 200);
  assert.equal(row(s, s.seeded.copy), undefined);
});

test('[013] its people here are told nobody here runs it, can still write in it, and can leave it', T, async (t) => {
  const s = await startServer(t, { seed: seedCopy() });
  const { copy } = s.seeded;
  const token = await s.login('ann');
  const seen = await s.api('GET', `/api/waves/${copy}`, { token });
  assert.equal(seen.status, 200);
  assert.equal(seen.body.can_edit, false);
  assert.deepEqual((await s.api('GET', `/api/waves/${copy}/roles`, { token })).body, { staff: [], yourRole: null, canManage: false });
  assert.equal((await s.api('GET', `/api/waves/${copy}/roles`, { token: await s.login('adm') })).body.canManage, false);
  const said = await s.api('POST', '/api/pings', { token, body: { wave_id: copy, content: 'hello' } });
  assert.ok([200, 201].includes(said.status), said.text);
  assert.equal((await s.api('DELETE', `/api/waves/${copy}/participants/ann`, { token })).status, 200);
  assert.deepEqual(people(s, copy), ['adm', 'bob']);
  assert.equal((await s.api('GET', `/api/waves/${copy}`, { token: await s.login('bob') })).status, 200, 'the others still have it');
});

test('[013] someone who can\'t read it learns nothing more than that', T, async (t) => {
  const s = await startServer(t, { seed: seedCopy() });
  const r = await s.api('PUT', `/api/waves/${s.seeded.copy}`, { token: await s.login('cat'), body: { title: 'x' } });
  assert.equal(r.status, 403);
  assert.ok(!r.text.includes('near.example'));
});

test('[013] a wave of ours is run by its owner as before', T, async (t) => {
  const s = await startServer(t, { seed: seedCopy() });
  const token = await s.login('ann');
  const { own } = s.seeded;
  const got = await attempt(s, token, own);
  assert.equal(got.settings, 200);
  assert.ok([200, 202].includes(got.add), String(got.add));
  assert.equal(got.role, 200);
  assert.equal(got.token, 201);
  assert.equal(got.webhook, 201);
  assert.equal(got.delete, 200);
  assert.equal(row(s, own), undefined);
});

/** An invitation, a posting token and an incoming webhook made before this version. */
const leftovers = (db) => {
  const seeded = seedCopy()(db);
  const invitation = db.createWaveInvitation({ waveId: seeded.copy, invitedUserId: 'cat', invitedBy: 'ann' });
  const hook = db.createIncomingWebhook(seeded.copy, 'ann', 'Old hook');
  db.createWaveToken(seeded.copy, 'ann', 'Old token', crypto.createHash('sha256').update(TOKEN).digest('hex'));
  return { ...seeded, invitation: invitation.id, hook };
};
const useThem = async (s) => ({
  invitation: (await s.api('POST', `/api/wave-invitations/${s.seeded.invitation}/accept`, { token: await s.login('cat') })).status,
  hook: (await s.api('POST', `/api/webhooks/discord/${s.seeded.hook.id}/${s.seeded.hook.token}`, { body: { content: 'hello' } })).status,
  token: (await s.api('POST', `/api/post/${TOKEN}`, { body: { content: 'hello' } })).status,
  inWave: people(s, s.seeded.copy).includes('cat'),
});
test('[013] an invitation, webhook or posting token made here before this version no longer works on it', T, async (t) => {
  assert.deepEqual(await useThem(await startServer(t, { seed: leftovers })), { invitation: 409, hook: 401, token: 403, inWave: false });
});
test('[013] counterfactual: they do without the rule', T, async (t) => {
  const got = await useThem(await startServer(t, { seed: leftovers, patch: { 'server.js': [NO_JOIN_RULE, swap("    if (isWaveCopy(wave)) return res.status(401)", '    if (false) return res.status(401)'), swap("    if (isWaveCopy(wave)) return res.status(403).json({ error: 'Invalid token' });\n", '')] } }));
  assert.equal(got.invitation, 200);
  assert.equal(got.inWave, true);
  assert.ok(got.hook < 300 && got.token < 300, `${got.hook} ${got.token}`);
});

const publish = async (s) => {
  const token = await s.login('adm');
  const offered = (await s.api('GET', '/api/admin/portal/waves', { token })).body?.waves?.some(w => w.id === s.seeded.copy);
  return { offered, portal: (await s.api('POST', '/api/admin/portal', { token, body: { waveId: s.seeded.copy } })).status };
};
test('[013] another server\'s conversation is not published here; its broadcast can be', T, async (t) => {
  assert.deepEqual(await publish(await startServer(t, { seed: seedCopy() })), { offered: false, portal: 409 });
  assert.deepEqual(await publish(await startServer(t, { seed: seedCopy({ audience: 'everyone' }) })), { offered: true, portal: 200 });
});

// ------------------------------------------------- a broadcast that ends

/** near.example's broadcast, on the portal here, with a bot and a webhook. */
const published = (peer, hookUrl) => (db) => {
  peer.add(db);
  const seeded = seedCopy({ audience: 'everyone' })(db);
  db.addWaveToPortal(seeded.copy, null, 'adm');
  db.addWaveToPortal(seeded.own, null, 'adm');
  const bot = db.createBot({ name: 'Reader', description: '', ownerUserId: 'adm', apiKeyHash: crypto.createHash('sha256').update('bot_a-key').digest('hex'), webhookSecret: 'x' });
  db.grantBotPermission(bot.id, seeded.copy, 'adm');
  db.createWaveWebhook({ waveId: seeded.copy, name: 'Out', url: hookUrl, createdBy: 'adm' });
  return seeded;
};
/** What someone outside the wave gets of it here. */
const outside = async (s, heard, words) => {
  const said = await s.api('POST', '/api/pings', { token: await s.login('bob'), body: { wave_id: s.seeded.copy, content: words } });
  assert.ok([200, 201].includes(said.status), said.text);
  await new Promise(r => setTimeout(r, 400));
  const bot = { token: 'bot_a-key' };
  return {
    portal: (await s.api('GET', `/api/public/portal/${s.seeded.copy}/messages`)).status,
    listed: (await s.api('GET', '/api/public/portal')).body.waves.some(w => w.waveId === s.seeded.copy),
    webhook: heard.filter(b => b.includes(words)).length,
    botReads: (await s.api('GET', `/api/bot/waves/${s.seeded.copy}`, bot)).status,
    botLists: (await s.api('GET', '/api/bot/waves', bot)).body.waves.length,
    botPosts: (await s.api('POST', '/api/bot/ping', { ...bot, body: { waveId: s.seeded.copy, content: 'beep' } })).status < 300,
  };
};
const OPEN = { portal: 200, listed: true, webhook: 1, botReads: 200, botLists: 1, botPosts: true };
const broadcastServer = async (t, patch) => {
  const heard = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }).on('end', () => { heard.push(b); res.end('ok'); }); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  t.after(() => { hook.closeAllConnections(); hook.close(); });
  const peer = ally();
  const s = await startServer(t, { seed: published(peer, `http://127.0.0.1:${hook.address().port}/`), extra: FEDERATED, patch });
  const before = await outside(s, heard, 'said-before');
  const ended = await peer.send(s, 'wave_broadcast', { wave: { id: 'wave-there', title: 'Theirs' }, audience: 'people', participants: [], pings: [], ended: true });
  assert.equal(ended.status, 200, ended.text);
  assert.equal(s.sql('SELECT federation_audience a FROM waves WHERE id = ?', s.seeded.copy)[0].a, 'people');
  return { s, before, after: await outside(s, heard, 'said-after') };
};
test('[013] when its broadcast ends, a copy leaves the portal here, and its bots and webhooks stop', T, async (t) => {
  const { s, before, after } = await broadcastServer(t);
  assert.deepEqual(before, OPEN);
  assert.deepEqual(after, { portal: 404, listed: false, webhook: 0, botReads: 403, botLists: 0, botPosts: false });
  assert.equal((await s.api('GET', `/api/public/portal/${s.seeded.own}/messages`)).status, 200, 'a wave of ours stays');
});
const NEVER_KEPT = (src) => {
  assert.match(src, /^const KEPT_COPY = .*$/m, 'counterfactual no longer matches');
  return src.replace(/^const KEPT_COPY = .*$/m, "const KEPT_COPY = '0';");
};
test('[013] counterfactual: they all go on', T, async (t) => {
  assert.deepEqual((await broadcastServer(t, { 'database-sqlite.js': [NEVER_KEPT] })).after, OPEN);
});
test('[013] a conversation published before this version comes off the portal at the next start', T, async (t) => {
  const seed = (db) => { const seeded = seedCopy()(db); db.addWaveToPortal(seeded.copy, null, 'adm'); db.addWaveToPortal(seeded.own, null, 'adm'); return seeded; };
  const s = await startServer(t, { seed });
  assert.deepEqual(s.sql('SELECT wave_id FROM portal_waves').map(r => r.wave_id), [s.seeded.own]);
});

// ------------------------------------------------- taking encryption off

const SEALED = 'c2VhbGVk';
/** Sealed waves: near.example's copy, ann's own, and cat's, with a ping each; and a plain ping of cat's. */
const sealedWaves = (more = () => {}) => (db) => {
  const seeded = seedCopy()(db);
  seeded.other = db.createWave({ title: 'Cats', createdBy: 'cat', participants: [], privacy: 'private' }).id;
  const ping = (waveId, authorId, encrypted = true) => db.createPing({ waveId, authorId, content: encrypted ? SEALED : 'plain', ...(encrypted ? { encrypted: true, nonce: 'bm9uY2U=', keyVersion: 2, format: 2 } : {}) }).id;
  seeded.pings = { copy: ping(seeded.copy, 'ann'), own: [ping(seeded.own, 'ann'), ping(seeded.own, 'bob')], other: ping(seeded.other, 'cat'), plain: ping(seeded.other, 'cat', false) };
  for (const id of [seeded.copy, seeded.own, seeded.other]) {
    db.db.prepare('UPDATE waves SET encrypted = 1 WHERE id = ?').run(id);
    db.createWaveKeyMetadata(id);
    db.setWaveKeyVersion(id, 2);
    for (const v of [1, 2]) for (const u of ['ann', 'bob']) db.createWaveEncryptionKey(id, u, 'a2V5', 'cHVi', v);
  }
  more(db, seeded);
  return seeded;
};
const state = (s, id) => ({
  encrypted: s.sql('SELECT encrypted e FROM waves WHERE id = ?', id)[0].e,
  keys: s.sql('SELECT COUNT(*) c FROM wave_encryption_keys WHERE wave_id = ?', id)[0].c,
  pings: s.sql('SELECT content, encrypted, nonce, format FROM pings WHERE wave_id = ? ORDER BY rowid', id),
});
const decrypt = async (s, who, wave, pings) => { const r = await s.api('POST', `/api/waves/${wave}/decrypt`, { token: await s.login(who), body: { pings } }); return r.body?.code || r.status; };
const textFor = (ids, content = 'opened') => ids.map(id => ({ id, content }));

test('[013] only its owner, on its own server, takes a wave\'s encryption off', T, async (t) => {
  const s = await startServer(t, { seed: sealedWaves() });
  const { copy, own, other, pings } = s.seeded;
  const before = [copy, own, other].map(id => state(s, id));
  for (const who of ['ann', 'bob', 'adm']) assert.equal(await decrypt(s, who, copy, textFor([pings.copy])), 'NOT_ORIGIN', who);
  assert.equal(await decrypt(s, 'cat', copy, textFor([pings.copy])), 403);
  assert.equal(await decrypt(s, 'bob', own, textFor(pings.own)), 403, 'someone in it');
  assert.equal(await decrypt(s, 'adm', own, textFor(pings.own)), 403, 'an admin in it');
  assert.deepEqual([copy, own, other].map(id => state(s, id)), before);
});

test('[013] taking it off opens that wave\'s sealed pings and no others, cleaned, and it can be sealed again', T, async (t) => {
  const s = await startServer(t, { seed: sealedWaves() });
  const { own, other, pings } = s.seeded;
  const before = state(s, other);
  const said = [{ id: pings.own[0], content: 'one <h1>two</h1>' }, { id: pings.own[1], content: 'three' }, { id: pings.other, content: 'no' }, { id: pings.plain, content: 'no' }, null, { id: 7 }];
  assert.equal(await decrypt(s, 'ann', own, said), 200);
  const plain = (content) => ({ content, encrypted: 0, nonce: null, format: 1 });
  assert.deepEqual(state(s, own), { encrypted: 0, keys: 0, pings: [plain('one two'), plain('three')] });
  assert.deepEqual(state(s, other), before, 'another wave is as it was');
  const again = await s.api('POST', `/api/waves/${own}/encrypt`, { token: await s.login('ann'), body: { keyDistribution: [{ userId: 'ann', encryptedWaveKey: 'bmV3', senderPublicKey: 'cHVi' }] } });
  assert.equal(again.status, 200, again.text);
  assert.equal(s.sql('SELECT current_key_version v FROM wave_key_metadata WHERE wave_id = ?', own)[0].v, 1, 'with the version its new keys have');
});

test('[013] nothing changes when something sealed would be lost, or people elsewhere hold it', T, async (t) => {
  const cases = {
    DECRYPT_INCOMPLETE: [(p) => textFor(p.own.slice(0, 1)), () => {}],
    sheet: [(p) => textFor(p.own), (db, seeded) => db.db.prepare("INSERT INTO character_sheets (id, wave_id, owner_id, system, visibility, version, data, encrypted, nonce, key_version, created_at, updated_at) VALUES ('sh', ?, 'ann', 'x', 'table', 1, 'c2VhbGVk', 1, 'bg==', 2, '2026-01-01', '2026-01-01')").run(seeded.own)],
    DECRYPT_SHARED: [(p) => textFor(p.own), (db, seeded) => { ally().add(db); db.addWaveFederationNode(seeded.own, 'near.example'); }],
  };
  await Promise.all(Object.entries(cases).map(async ([want, [say, more]]) => {
    const s = await startServer(t, { seed: sealedWaves(more) });
    const before = state(s, s.seeded.own);
    assert.equal(await decrypt(s, 'ann', s.seeded.own, say(s.seeded.pings)), want === 'sheet' ? 'DECRYPT_INCOMPLETE' : want, want);
    assert.deepEqual(state(s, s.seeded.own), before, want);
  }));
});

test('[013] counterfactual: without the checks, a member takes it off on a copy', T, async (t) => {
  const s = await startServer(t, { seed: sealedWaves(), patch: { 'server.js': [
    swap("  if (refuseOnCopy(wave, req.user.userId, 'Only its own server can change its encryption.', res)) return;\n", ''),
    swap("  if (!isWaveOwner(wave, req.user.userId)) {\n    return res.status(403).json({ error: `Only the owner of the ${T_WAVE()} can remove", "  if (false) {\n    return res.status(403).json({ error: `Only the owner of the ${T_WAVE()} can remove"),
  ] } });
  assert.equal(await decrypt(s, 'bob', s.seeded.copy, textFor([s.seeded.pings.copy])), 200);
  assert.deepEqual([state(s, s.seeded.copy).encrypted, state(s, s.seeded.copy).keys], [0, 0]);
});

// The app's half: every page is read, and one ping it can't open stops it.
const remove = async ({ count, cannotOpen = null }) => {
  const { removeWaveEncryption } = await import('../client/src/utils/removeWaveEncryption.js');
  const all = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, content: `s${i}`, nonce: 'n', encrypted: true, keyVersion: 1 }));
  let sent = null;
  const fetchAPI = async (url, options) => {
    if (options?.method === 'POST') { sent = options.body.pings; return {}; }
    const q = new URL(url, 'http://x').searchParams;
    const end = q.get('before') ? all.findIndex(p => p.id === q.get('before')) : all.length;
    const start = Math.max(0, end - Number(q.get('limit')));
    return { pings: all.slice(start, end), hasMore: start > 0 };
  };
  const e2ee = { getWaveKey: async () => 'k', decryptPing: async (content) => { if (content === cannotOpen) throw new Error('no'); return content.replace('s', 't'); } };
  let error = null;
  await removeWaveEncryption({ waveId: 'w', fetchAPI, e2ee }).catch(e => { error = e.message; });
  return { sent, error };
};
test('[013] the app opens the whole wave before asking, and stops at a ping it can\'t open', async () => {
  const { sent } = await remove({ count: 250 });
  assert.deepEqual([sent.length, new Set(sent.map(p => p.id)).size, sent.every(p => p.content.startsWith('t'))], [250, 250, true]);
  assert.equal((await remove({ count: 0 })).sent.length, 0);
  const stopped = await remove({ count: 250, cannotOpen: 's3' });
  assert.equal(stopped.sent, null);
  assert.match(stopped.error, /Nothing was changed/);
});
