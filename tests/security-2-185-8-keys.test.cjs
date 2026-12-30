'use strict';

// v2.185.8: finding NEON-009 of the independent audit of 2026-12-24. What a
// device already knows of a person decides, not what the server leaves out.
//
// The real provider and encryption (bundled, under jsdom) against a real
// disposable server; one answer of the server's is replaced to stand for one
// that isn't honest. The harness is e2ee-account-recovery's.
//   - a wave key is accepted only from the key on record for who wrapped it;
//   - one that traces to nobody opens what was sealed with it, and seals nothing;
//   - a signed ping whose author's keys are left out is marked;
//   - a GM key always needs a signature.
// Counterfactuals put the old rule back and show it accepts them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { root, PASSWORD, T, sleep, swap, startServer, browser, person, asked, APP } = require('./lib/e2ee-app.cjs');

// ---------------------------------------------------------------------------
// The rules on their own

test('who wrapped a key is judged by what is on record first', async () => {
  const { wrapperIsTheirs: is, unprovenAuthorStatus: status } = await import('../client/src/utils/keyRecords.js');
  const records = { people: { zoe: { key: 'K2', previousKey: 'K1', identity: 'I1' }, moved: { key: 'K2', identity: 'I2', previousIdentity: 'I1' }, old: { key: 'K1' }, off: { key: 'K3', identity: 'I1', unsigned: true } } };
  const st = (identityKey, encryptionKey) => [{ identityKey, encryptionKey }];
  const ask = (personId, wrapperKey, statements = [], signed = false) => is({ records, personId, wrapperKey, statements, signed });
  // Known to have an identity.
  assert.equal(ask('zoe', 'K9', st('I1', 'K9')), true, 'signed by the identity on record');
  assert.equal(ask('zoe', 'K9', st('I9', 'K9')), false, 'signed by another');
  assert.equal(ask('moved', 'K9', st('I1', 'K9')), true, 'or by the one before it');
  assert.equal(ask('zoe', 'K9'), false, 'no statements, and not a key on record');
  assert.equal(ask('zoe', 'K2'), true, 'no statements, but a key on record');
  assert.equal(ask('zoe', 'K1'), true);
  assert.equal(ask('zoe', undefined), false);
  assert.equal(ask('off', 'K3'), false, 'a key noted as unsigned is no proof');
  // Not known to have one.
  assert.equal(ask('old', 'K9'), true, 'someone from before identities');
  assert.equal(ask('nobody', 'K9'), true);
  assert.equal(ask('nobody', 'K9', st('I9', 'K9')), true);
  assert.equal(ask('nobody', 'K9', st('I9', 'K8')), false, 'their statements name another key');
  // A signature required.
  assert.equal(ask('nobody', 'K9', [], true), false);
  assert.equal(ask('old', 'K1', [], true), false);
  assert.equal(ask('nobody', 'K9', st('I9', 'K9'), true), true);
  assert.equal(ask('zoe', 'K2', [], true), true, 'one on record was checked when it was noted');
  assert.equal(is({ records: null, personId: 'zoe', wrapperKey: 'K' }), true);
  assert.deepEqual(['zoe', 'old', 'nobody'].map(p => status(records, p)), ['unverifiable', 'unchecked', 'unchecked']);
});

// ---------------------------------------------------------------------------
// In the app

/** A wave of zoe's with wash in it, encrypted, with a ping of hers. wash's device has seen her keys if `met`. */
async function conversation(t, s, { met = true, identity = true } = {}) {
  const [zoe, wash] = await Promise.all([person(t, s, 'zoe', { identity }), person(t, s, 'wash')]);
  const z = await browser(t, s, 'zoe', PASSWORD); await z.until(APP);
  const { value: made, error } = await asked(z, e => e.createWaveWithEncryption([wash.id])); assert.ok(made, error);
  const w = await s.api('POST', '/waves', zoe.token, { title: 'Two of us', privacy: 'private', participants: [wash.id], encrypted: true, keyDistribution: made.keyDistribution, waveId: made.waveId, waveIdReservation: made.waveIdReservation });
  assert.ok(w.status < 300, JSON.stringify(w.body));
  const waveId = w.body.id;
  for (const i of (await s.api('GET', '/wave-invitations', wash.token)).body.invitations) await s.api('POST', `/wave-invitations/${i.id}/accept`, wash.token, {});
  const sealed = (await asked(z, e => e.encryptPing('hello wash', waveId))).value;
  await z.close();
  const first = await browser(t, s, 'wash', PASSWORD); await first.until(APP);
  if (met) assert.equal((await asked(first, e => e.lookUpKey(zoe.id))).value, zoe.publicKey);
  await first.act(() => sleep(200)); // the record is saved
  await first.close();
  const ping = { id: 'ping-1', seal: { format: sealed.format, authorId: zoe.id, pingId: 'ping-1' } };
  return { zoe, wash, waveId, sealed, ping, noStatements: (p) => (p === `/e2ee/keys/user/${zoe.id}/statements` ? { status: 200, body: { statements: [] } } : undefined) };
}
const readsPing = (b, v) => asked(b, e => e.decryptPing(v.sealed.ciphertext, v.sealed.nonce, v.waveId, v.sealed.keyVersion || 1, v.ping.seal));
const open = async (t, s, fault, patch = null) => { const b = await browser(t, s, 'wash', PASSWORD, { fault, patch }); await b.until(APP); return b; };

/** A wave key for wash made by a keypair that is nobody's, said to be from zoe. */
async function notHers(v, { format = 2, senderUserId = v.zoe.id, context = null } = {}) {
  const other = await v.wash.c.generateUserKeypair();
  const waveKey = await v.wash.c.generateWaveKey();
  const opts = format === 2 ? { format: 2, context: context || v.wash.c.waveKeyContext(v.waveId, 1, v.wash.c.personAddress(v.wash.id, v.node)) } : {};
  const w = await v.wash.c.encryptWaveKey(waveKey, v.wash.keyPair.publicKey, other.privateKey, opts);
  const publicKey = await v.wash.c.exportPublicKey(other.publicKey);
  return { waveKey, publicKey, wrapped: w, row: { encryptedWaveKey: `${w.encryptedKey}:${w.nonce}`, senderPublicKey: publicKey, keyVersion: 1, format, currentKeyVersion: 1, originWaveId: v.waveId, senderUserId, senderNode: null } };
}
const servesInstead = (v, row, more = () => undefined) => (p) => {
  if (p === `/waves/${v.waveId}/key`) return { status: 200, body: { encrypted: true, ...row } };
  if (p === `/waves/${v.waveId}/keys/all`) return { status: 200, body: { keys: [row], currentKeyVersion: 1, originWaveId: v.waveId } };
  return more(p);
};
const sealNode = async (s, v) => { v.node = (await s.api('GET', '/e2ee/status', v.wash.token)).body.nodeName; return v; };
const OLD_RULE = { name: 'accepts-when-left-out', file: /keyRecords\.js$/, apply: (src) => swap(src, "  const e = records?.people?.[personId];\n  const known = e?.identity ?", "  const e = records?.people?.[personId];\n  if (statements.length === 0) return true;\n  const known = e?.identity ?", 'old rule') };

test('a wave key not from the key on record is refused, though the server leaves out the statements', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v);
  const b = await open(t, s, servesInstead(v, key.row, v.noStatements));
  assert.match((await asked(b, e => e.getWaveKey(v.waveId))).error, /never signed/);
  assert.ok((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).error, 'so nothing is sealed with it');
  await b.close();
  // Hers is accepted from the same server: known already, it needs no statement.
  const honest = await open(t, s, v.noStatements);
  assert.ok((await asked(honest, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
  await honest.close();
  // And when the record itself can't be read, nothing is guessed.
  const blind = await open(t, s, servesInstead(v, key.row, (p) => (p === '/e2ee/key-records' ? { status: 503 } : v.noStatements(p))));
  assert.match((await asked(blind, e => e.getWaveKey(v.waveId))).error, /can't be checked just now/);
});
test('counterfactual: with the old rule that key is taken, and used', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v);
  const b = await open(t, s, servesInstead(v, key.row, v.noStatements), OLD_RULE);
  assert.ok((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
});

test('an old-format key that traces to nobody opens what it sealed, and seals nothing', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  for (const senderUserId of [null, v.zoe.id]) {
    const key = await notHers(v, { format: 1, senderUserId });
    const old = await v.wash.c.encryptPing('from long ago', key.waveKey);
    const b = await open(t, s, servesInstead(v, key.row, v.noStatements));
    assert.equal((await asked(b, e => e.decryptPing(old.ciphertext, old.nonce, v.waveId, 1, { format: 1, authorId: v.zoe.id }))).value, 'from long ago');
    assert.equal((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).code, 'KEY_UNPROVEN');
    assert.equal((await asked(b, e => e.encryptSheet('{}', v.waveId, 'sheet-1'))).code, 'KEY_UNPROVEN');
    await b.close();
  }
  // One zoe did wrap in the old format, by her key on record, seals as before.
  const waveKey = await v.wash.c.generateWaveKey();
  const w = await v.wash.c.encryptWaveKey(waveKey, v.wash.keyPair.publicKey, v.zoe.keyPair.privateKey);
  const row = { encryptedWaveKey: `${w.encryptedKey}:${w.nonce}`, senderPublicKey: v.zoe.publicKey, keyVersion: 1, format: 1, currentKeyVersion: 1, originWaveId: v.waveId, senderUserId: v.zoe.id, senderNode: null };
  const b = await open(t, s, servesInstead(v, row));
  assert.ok((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
});

/** Seals in each way with such a key, whose cache is cleared (a renewal) while it is being fetched. */
const whileFetching = async (t, patch = null) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v, { format: 1, senderUserId: null });
  const serve = servesInstead(v, key.row, v.noStatements);
  let b = null;
  b = await open(t, s, (p) => { if (b && p === `/waves/${v.waveId}/key`) b.e2ee().invalidateWaveKey(v.waveId); return serve(p); }, patch);
  const audio = await asked(b, e => e.encryptAudioChunk(new Uint8Array([1, 2, 3]).buffer, v.waveId));
  const older = await asked(b, e => e.encryptLegacyWaveBatch(v.waveId));
  const given = await asked(b, e => e.distributeKeyToParticipant(v.waveId, v.zoe.id));
  return { audio, older, given };
};
test('nor when the key kept is cleared while it is being fetched', T, async (t) => {
  const got = await whileFetching(t);
  assert.deepEqual([got.audio.code, got.older.code, got.given.code], ['KEY_UNPROVEN', 'KEY_UNPROVEN', 'KEY_UNPROVEN']);
});
test('counterfactual: asked only of the key that is kept, it is used', T, async (t) => {
  const got = await whileFetching(t, { name: 'asks-the-cache', file: /e2ee-context\.jsx$/, apply: (src) => swap(swap(src,
    'if (unprovenKeysRef.current.has(waveKey)) {', 'if (entry && unprovenKeysRef.current.has(entry.waveKey)) {', 'unproven'),
  '    if (entry?.waveKey !== waveKey) throw keyPending();\n    if (entry.current', '    if (entry?.current', 'dropped') });
  assert.ok(got.audio.value?.ciphertext, got.audio.error);
});

test('replacing your keys keeps it readable, and still traces it to nobody', T, async (t) => {
  const s = await startServer(t); const v = await sealNode(s, await conversation(t, s));
  const key = await notHers(v, { format: 1, senderUserId: null });
  s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_public_key = ?, format = 1, sender_user_id = NULL WHERE user_id = ?', key.row.encryptedWaveKey, key.publicKey, v.wash.id);
  assert.equal((await s.api('GET', `/waves/${v.waveId}/key`, v.wash.token)).body.senderUserId, null);
  assert.deepEqual((await s.api('GET', '/e2ee/rekey-needed', v.zoe.token)).body.waves, [{ id: v.waveId }], 'its owner is asked to renew it');
  const b = await open(t, s);
  const done = await asked(b, e => e.replaceKeys({ password: PASSWORD, recoveryKey: v.wash.recoveryKey }));
  assert.equal(done.value?.dropped, 0, done.error);
  const old = await v.wash.c.encryptPing('from long ago', key.waveKey);
  assert.equal((await asked(b, e => e.decryptPing(old.ciphertext, old.nonce, v.waveId, 1, { format: 1, authorId: v.zoe.id }))).value, 'from long ago');
  assert.equal((await asked(b, e => e.encryptPing('for zoe only', v.waveId))).code, 'KEY_UNPROVEN');
  await b.close();
  // Her device renews it, and then it seals again.
  const z = await browser(t, s, 'zoe', PASSWORD); await z.until(APP);
  await asked(z, e => e.runPendingRotations());
  assert.deepEqual((await s.api('GET', '/e2ee/rekey-needed', v.zoe.token)).body.waves, []);
  const again = await open(t, s);
  assert.ok((await asked(again, e => e.encryptPing('for zoe only', v.waveId))).value?.ciphertext);
});

test('an old-format key from the server\'s own rows is traced to whoever wrapped it', T, async (t) => {
  const s = await startServer(t); const v = await conversation(t, s);
  s.sql('UPDATE wave_encryption_keys SET format = 1, sender_user_id = NULL WHERE user_id = ?', v.wash.id);
  assert.equal((await s.api('GET', `/waves/${v.waveId}/key`, v.wash.token)).body.senderUserId, v.zoe.id);
  assert.equal((await s.api('GET', `/waves/${v.waveId}/keys/all`, v.wash.token)).body.keys[0].senderUserId, v.zoe.id);
  assert.deepEqual((await s.api('GET', '/e2ee/rekey-needed', v.zoe.token)).body.waves, []);
});

test('a signed ping says so when its author\'s keys are left out, for someone known here', T, async (t) => {
  const s = await startServer(t); const v = await conversation(t, s);
  assert.equal(v.sealed.format, 2, 'precondition: a signed ping');
  const usual = await open(t, s);
  assert.equal((await readsPing(usual, v)).value, 'hello wash');
  assert.equal(usual.e2ee().pingMark(v.ping), null);
  await usual.close();
  const b = await open(t, s, v.noStatements);
  assert.equal((await readsPing(b, v)).value, 'hello wash', 'still readable');
  assert.deepEqual({ ...b.e2ee().pingMark(v.ping) }, { mark: 'warn', reason: 'unverifiable' });
  const KEYS_TEXT = fs.readFileSync(path.join(root, 'client/messages.js'), 'utf8');
  assert.match(KEYS_TEXT, /unverifiable: \(name\)/, 'with words of its own');
});
test('and not for someone this device knows nothing of', T, async (t) => {
  const s = await startServer(t); const v = await conversation(t, s, { met: false });
  const b = await open(t, s, v.noStatements);
  assert.equal((await readsPing(b, v)).value, 'hello wash');
  assert.equal(b.e2ee().pingMark(v.ping), null);
});

const gmKeys = async (v, key, by) => ({ version: 1, gms: [v.zoe.id, v.wash.id], missing: [], needsRotation: false,
  mine: [{ version: 1, encryptedKey: key.encryptedKey, nonce: key.nonce, wrappedBy: v.zoe.id, wrapperPublicKey: by }] });
const gmContext = (v) => v.wash.c.gmKeyContext(v.waveId, 1, v.wash.c.personAddress(v.wash.id, v.node));
const servesGm = (v, body) => (p) => (p === `/waves/${v.waveId}/table/gm-keys` ? { status: 200, body } : v.noStatements(p));
test('a GM key needs a signature, whether or not its maker is known here', T, async (t) => {
  const s = await startServer(t);
  const v = await sealNode(s, await conversation(t, s, { met: false }));
  const key = await notHers(v, { context: gmContext(v) });
  const b = await open(t, s, servesGm(v, await gmKeys(v, key.wrapped, key.publicKey)));
  assert.equal((await asked(b, e => e.loadGmKeys(v.waveId))).value.keys.size, 0);
  assert.equal((await asked(b, e => e.encryptGmDoc('{}', v.waveId, 'doc-1', 'note'))).code, 'NO_GM_KEY');
  await b.close();
  // Hers, signed for.
  const hers = await v.zoe.c.encryptWaveKey(key.waveKey, v.wash.keyPair.publicKey, v.zoe.keyPair.privateKey, { format: 2, context: gmContext(v) });
  const body = await gmKeys(v, hers, v.zoe.publicKey);
  const good = await open(t, s, (p) => (p === `/waves/${v.waveId}/table/gm-keys` ? { status: 200, body } : undefined));
  assert.equal((await asked(good, e => e.loadGmKeys(v.waveId))).value.keys.size, 1);
});
test('counterfactual: with the old rule that GM key is taken', T, async (t) => {
  const s = await startServer(t);
  const v = await sealNode(s, await conversation(t, s, { met: false }));
  const key = await notHers(v, { context: gmContext(v) });
  const b = await open(t, s, servesGm(v, await gmKeys(v, key.wrapped, key.publicKey)), OLD_RULE);
  assert.equal((await asked(b, e => e.loadGmKeys(v.waveId))).value.keys.size, 1);
});
