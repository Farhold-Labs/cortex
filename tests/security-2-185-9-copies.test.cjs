'use strict';

// v2.185.9, finding NEON-013: a copy of another server's wave has its owner and
// staff there. `createdBy` on it is only whoever here accepted first, and gives
// them nothing. Run against a real server, then with the fix taken out.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { startServer, swap, T } = require('./lib/batch-2-185-9.cjs');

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
    token: await ask('POST', '/tokens', { name: 'Poster' }),
    webhook: await ask('POST', '/incoming-webhooks', { name: 'Hook' }),
    encrypt: await ask('POST', '/encrypt', { keyDistribution: [] }),
    remove: await ask('DELETE', '/participants/bob'),
    delete: await ask('DELETE', ''),
  };
};
const REFUSED = { settings: 'NOT_ORIGIN', add: 'NOT_ORIGIN', elsewhere: 'NOT_ORIGIN', role: 'NOT_ORIGIN', token: 403, webhook: 403, encrypt: 'ENCRYPT_ON_ORIGIN', remove: 'NOT_ORIGIN', delete: 'NOT_ORIGIN' };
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
