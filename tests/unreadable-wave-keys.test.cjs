'use strict';

// v2.185.12: a copy of a wave key that its holder's device can't open is
// replaced without anything being lost (docs/federated-e2ee/03-unreadable-keys.md;
// F-02 of the review of v2.185.11, the other half of finding NEON-030).
//
// Until now a key was never written over and never asked for again, so one bad
// copy locked its holder out of that version for good. The first half is the
// app's own encryption against a real server; the second, the server's rules
// asked directly. Between servers: tests/e2ee-key-relay.test.cjs.

const { describe, it: test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { T, PASSWORD, sleep, swap, startServer, browser, person, asked, APP } = require('./lib/e2ee-app.cjs');

const b64 = (n) => randomBytes(n).toString('base64');
const wrapped = () => `${b64(48)}:${b64(12)}`;
const CLIENT = /e2ee-context\.jsx$/;

/** An encrypted wave of zoe's with wash and kay in it, holding its key, and a ping of hers. */
async function wave(t, s) {
  const [zoe, wash, kay] = [await person(t, s, 'zoe'), await person(t, s, 'wash'), await person(t, s, 'kay')];
  const v = { s, zoe, wash, kay };
  v.app = async (who, options = {}) => { const b = await browser(t, s, who.handle, PASSWORD, options); await b.until(APP); return b; };
  const z = await v.app(zoe);
  const made = (await asked(z, e => e.createWaveWithEncryption([wash.id, kay.id]))).value;
  const w = await s.api('POST', '/waves', zoe.token, { title: 'Ours', privacy: 'private', participants: [wash.id, kay.id], encrypted: true, keyDistribution: made.keyDistribution, waveId: made.waveId, waveIdReservation: made.waveIdReservation });
  assert.ok(w.status < 300, JSON.stringify(w.body)); v.waveId = w.body.id;
  for (const p of [wash, kay]) for (const i of (await s.api('GET', '/wave-invitations', p.token)).body.invitations) await s.api('POST', `/wave-invitations/${i.id}/accept`, p.token, {});
  v.say = async (b, who, text) => {
    const c = (await asked(b, e => e.encryptPing(text, v.waveId))); assert.ok(c.value, c.error);
    const r = await s.api('POST', '/pings', who.token, { wave_id: v.waveId, content: c.value.ciphertext, encrypted: true, nonce: c.value.nonce, keyVersion: c.value.keyVersion, format: c.value.format });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    return { ...c.value, authorId: who.id };
  };
  v.ping = await v.say(z, zoe, 'hello all'); await z.close();
  v.read = (b, p = v.ping) => asked(b, e => e.decryptPing(p.ciphertext, p.nonce, v.waveId, p.keyVersion, { format: p.format, authorId: p.authorId, pingId: null }));
  v.rows = (who) => s.sql('SELECT key_version AS v, encrypted_wave_key AS k, sender_user_id AS by, reported_at IS NOT NULL AS reported FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ? ORDER BY key_version', v.waveId, who.id);
  v.others = (who) => s.sql('SELECT state, encrypted_wave_key AS k, sender_user_id AS by FROM wave_key_offers WHERE user_id = ? ORDER BY state, created_at', who.id);
  v.requests = () => s.sql('SELECT requester_id AS who, status FROM wave_key_requests WHERE wave_id = ?', v.waveId);
  /** A copy that is nobody's key, in place of theirs. */
  v.spoil = (who, by = v.kay) => { const k = wrapped(); s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_user_id = ?, sender_public_key = ? WHERE wave_id = ? AND user_id = ?', k, by.id, by.publicKey, v.waveId, who.id); return k; };
  v.until = async (b, fn, what) => { const end = Date.now() + 15000; while (!(await fn())) { assert.ok(Date.now() < end, `waited for ${what}; calls: ${b.calls.slice(-12).join(', ')}`); await b.act(() => sleep(60)); } };
  /** Their device finds it, reports it and asks. */
  v.notices = async (b, who = wash) => {
    assert.match((await v.read(b)).error, /can't be opened/);
    await v.until(b, () => v.requests().some(r => r.who === who.id && r.status === 'pending'), 'the request');
    assert.equal(b.e2ee().hasUnreadableKey(v.waveId), true, 'the wave says so');
  };
  /** A member's device answers what is open. */
  v.answers = async (who, options) => {
    const b = await v.app(who, options);
    await v.until(b, () => b.calls.some(c => c.startsWith('/e2ee/key-requests ')), 'the list of requests');
    await b.act(() => b.e2ee().runPendingRotations()); await b.close();
  };
  /** wave_key_granted, as MainApp takes it. */
  v.looksAgain = (b) => b.act(async () => b.e2ee().invalidateWaveKey(v.waveId));
  return v;
}

describe('in the app', { concurrency: 3 }, () => {
test('a copy that won\'t open is replaced by one that does, and is kept', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  const bad = v.spoil(v.wash);
  const b = await v.app(v.wash);
  await v.notices(b);
  assert.equal((await asked(b, e => e.encryptPing('hi', v.waveId))).code, 'KEY_PENDING', 'nothing is sealed meanwhile');
  assert.deepEqual(v.rows(v.wash).map(r => [r.k === bad, r.reported]), [[true, 1]], 'still there');
  // Read again and again, it asks once.
  for (let i = 0; i < 4; i++) await v.read(b);
  await b.act(() => sleep(600));
  assert.equal(b.calls.filter(c => c.startsWith(`/waves/${v.waveId}/key/unreadable`)).length, 1);
  assert.equal(b.calls.filter(c => c.startsWith(`/waves/${v.waveId}/key-request`)).length, 1);

  await v.answers(v.zoe);
  assert.deepEqual(v.rows(v.wash).map(r => r.k === bad), [true], 'an answer changes nothing by itself');
  assert.deepEqual(v.others(v.wash).map(o => [o.state, o.by]), [['offered', v.zoe.id]]);
  await v.looksAgain(b);
  assert.equal((await v.read(b)).value, 'hello all');
  assert.equal(b.e2ee().hasUnreadableKey(v.waveId), false);
  assert.deepEqual(v.rows(v.wash).map(r => [r.k === bad, r.by, r.reported]), [[false, v.zoe.id, 0]]);
  assert.deepEqual(v.others(v.wash).map(o => [o.state, o.k === bad]), [['kept', true]], 'the old copy is kept');
  assert.deepEqual(v.requests().map(r => r.status), ['granted']);
  const said = await v.say(b, v.wash, 'hi zoe');
  await b.close();
  const z = await v.app(v.zoe);
  assert.equal((await v.read(z, said)).value, 'hi zoe', 'and what is sealed with it is read by the others');
});

test('a wrong key is not taken for a good one, and the giver\'s own ping is no proof', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  v.spoil(v.wash);
  const b = await v.app(v.wash);
  await v.notices(b);
  await wrongKeyFromKay(v);
  await v.looksAgain(b);
  assert.match((await v.read(b)).error, /can't be opened/);
  assert.equal(v.rows(v.wash)[0].reported, 1);
  // zoe started the wave. Her own ping and kay's rubbish are all there is to
  // try hers on; it counts, because she could give everyone a new key anyway.
  const may = async () => Object.fromEntries((await s.api('GET', `/waves/${v.waveId}/key-offers`, v.wash.token)).body.offers.map(o => [o.senderUserId, o.giverMayRenew]));
  await v.answers(v.zoe);
  assert.deepEqual(await may(), { [v.kay.id]: false, [v.zoe.id]: true });
  await v.looksAgain(b);
  assert.equal((await v.read(b)).value, 'hello all');
  assert.equal(v.rows(v.wash)[0].by, v.zoe.id);
});
const NO_PROOF = { name: 'takes-any-key', file: CLIENT, apply: (src) => swap(src, "        if (!(await opensWhatWasSealed(waveId, waveKey, samples[keyVersion], offer))) { await setAside('tried'); continue; }\n", '', 'tried on pings') };
test('counterfactual: not tried on a ping, the wrong key is taken', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  v.spoil(v.wash);
  const b = await v.app(v.wash, { patch: NO_PROOF });
  await v.notices(b);
  await wrongKeyFromKay(v);
  await v.looksAgain(b); await v.read(b);
  assert.equal(v.rows(v.wash)[0].by, v.kay.id);
});

// Room for one offer instead of five: kay's fills it.
const ROOM_FOR_ONE = (src) => swap(src, 'const MAX_KEY_OFFERS = 5;', 'const MAX_KEY_OFFERS = 1;', 'room');
const crowdedOut = async (t, patch) => {
  const s = await startServer(t, ROOM_FOR_ONE); const v = await wave(t, s);
  v.spoil(v.wash);
  const b = await v.app(v.wash, { patch });
  await v.notices(b); await wrongKeyFromKay(v);
  const asked = () => b.calls.filter(c => c.startsWith(`/waves/${v.waveId}/key-request`)).length;
  const before = asked();
  await v.looksAgain(b); await v.read(b); await b.act(() => sleep(600));
  const again = asked() - before;
  await v.looksAgain(b); await v.read(b); await b.act(() => sleep(600));
  const more = asked() - before - again;
  await v.answers(v.zoe); await v.looksAgain(b);
  return { value: (await v.read(b)).value, again, more };
};
test('wrong keys don\'t keep a good one out, and the others are asked again, once', T, async (t) => {
  assert.deepEqual(await crowdedOut(t), { value: 'hello all', again: 1, more: 0 });
});
const LEFT_WAITING = { name: 'says-nothing', file: CLIENT, apply: (src) => swap(src, "{ await setAside('tried'); continue; }", 'continue;', 'set aside') };
test('counterfactual: with nothing said of it, the wrong key keeps its place', T, async (t) => {
  assert.deepEqual(await crowdedOut(t, LEFT_WAITING), { value: undefined, again: 0, more: 0 });
});

/**
 * kay's wrong key failed on zoe's ping. Then every ping is gone, and once kay
 * can't be checked (review round 2, R2-01).
 */
const triedThenUnsure = async (t, patchDb, patch) => {
  const s = await startServer(t, patchDb); const v = await wave(t, s);
  v.spoil(v.wash);
  const look = async (fault) => {
    const b = await v.app(v.wash, { patch, fault });
    const opens = !!(await asked(b, e => e.getWaveKey(v.waveId))).value;
    await b.act(() => sleep(300)); await b.close();
    return [opens, v.others(v.wash)[0]?.state, v.rows(v.wash)[0].reported];
  };
  const b = await v.app(v.wash, { patch }); await v.notices(b); await b.close();
  await wrongKeyFromKay(v);
  const looks = [await look()];
  s.sql("UPDATE pings SET deleted = 1, content = '' WHERE wave_id = ?", v.waveId);
  looks.push(await look());
  looks.push(await look((p) => (p === '/e2ee/key-records' ? { status: 500, body: {} } : undefined)));
  looks.push(await look());
  return looks;
};
const STILL_WRONG = [false, 'tried', 1];
test('a key that failed on the pings stays wrong when they are gone and its sender can\'t be checked', T, async (t) => {
  assert.deepEqual(await triedThenUnsure(t), [STILL_WRONG, STILL_WRONG, STILL_WRONG, STILL_WRONG]);
});
const FORGETS_DB = (src) => swap(src, "      if (offer.state === 'tried' && state === 'unchecked') return false;\n", '', 'stays tried');
const FORGETS = { name: 'forgets-it-failed', file: CLIENT, apply: (src) => swap(src, "(offer.state === later || offer.state === 'tried')", 'offer.state === later', 'known wrong') };
test('counterfactual: were that forgotten, the wrong key is taken', T, async (t) => {
  const looks = await triedThenUnsure(t, FORGETS_DB, FORGETS);
  assert.deepEqual(looks.slice(0, 3), [STILL_WRONG, STILL_WRONG, [false, 'unchecked', 1]]);
  assert.deepEqual([looks[3][0], looks[3][2]], [true, 0]);
});

const justReplaced = async (t, patch) => {
  const s = await startServer(t); const v = await wave(t, s);
  const b = await v.app(v.wash, { patch });
  assert.equal((await v.read(b)).value, 'hello all'); // zoe's statements are remembered
  const z = await v.app(v.zoe);
  assert.equal((await asked(z, e => e.replaceKeys({ password: PASSWORD, recoveryKey: v.zoe.recoveryKey }))).value?.success, true);
  assert.equal((await asked(z, e => e.rotateWaveKey(v.waveId))).error, undefined);
  const said = await v.say(z, v.zoe, 'with new keys'); await z.close();
  await v.looksAgain(b);
  const read = await v.read(b, said); await b.act(() => sleep(600));
  return { value: read.value, reported: v.rows(v.wash).map(r => r.reported) };
};
test('a key from someone who has just replaced theirs is a good one', T, async (t) => {
  assert.deepEqual(await justReplaced(t), { value: 'with new keys', reported: [0, 0] });
});
// As it was: with what was read before, and never read again within ten seconds (here, a minute).
const FROM_OLD_ONES = { name: 'judges-by-old-ones', file: CLIENT, apply: (src) => swap(src,
  "        if (!row.senderNode && (statementsReadRef.current.get(row.senderUserId) || 0) >= started) return verdict({ list: statements, sure: true });",
  "        if (!row.senderNode && Date.now() - (statementsReadRef.current.get(row.senderUserId) || 0) < 60000) return verdict({ list: statements, sure: true });", 'read since') };
test('counterfactual: judged by statements read before, it is reported', T, async (t) => {
  assert.deepEqual(await justReplaced(t, FROM_OLD_ONES), { value: undefined, reported: [0, 1] });
});

/** wash's keys are from zoe, now said to be on another server; `now` is what that server answers when asked afresh. */
const elsewhere = async (t, now, patch) => {
  const s = await startServer(t); const v = await wave(t, s);
  const statements = async () => (await s.api('GET', `/e2ee/keys/user/${v.zoe.id}/statements`, v.wash.token)).body.statements;
  const old = await statements();
  const z = await v.app(v.zoe);
  assert.equal((await asked(z, e => e.replaceKeys({ password: PASSWORD, recoveryKey: v.zoe.recoveryKey }))).value?.success, true);
  assert.equal((await asked(z, e => e.rotateWaveKey(v.waveId))).error, undefined); await z.close();
  const all = await statements(); assert.deepEqual([old.length, all.length], [1, 2]);
  s.sql("UPDATE wave_encryption_keys SET sender_node = 'ally.example' WHERE user_id = ?", v.wash.id);
  const answer = (statements, confirmed) => ({ status: 200, body: { nodeName: 'ally.example', userId: v.zoe.id, publicKey: 'x', statements, sealNodeName: null, confirmed } });
  const b = await v.app(v.wash, { patch, fault: (p, n, opts, full) => {
    if (p !== '/e2ee/keys/remote') return undefined;
    return full.includes('fresh=1') ? answer(...now(old, all)) : answer(old, false);
  } });
  const key = await asked(b, e => e.getWaveKey(v.waveId)); await b.act(() => sleep(600));
  return { opens: !!key.value, reported: v.rows(v.wash)[1].reported };
};
test('nor is someone elsewhere judged by what was remembered of them', T, async (t) => {
  const [replaced, down, forged] = await Promise.all([
    elsewhere(t, (old, all) => [all, true]), elsewhere(t, (old) => [old, false]), elsewhere(t, (old) => [old, true])]);
  assert.deepEqual(replaced, { opens: true, reported: 0 }, 'asked again, their server names the new key');
  assert.deepEqual(down, { opens: false, reported: 0 }, 'it didn\'t answer: not known');
  assert.deepEqual(forged, { opens: false, reported: 1 }, 'it answered, and never signed it');
});
const REMEMBERED = { name: 'judges-by-remembered', file: CLIENT, apply: (src) => swap(src,
  'if (row.senderNode) return verdict(await remoteStatementsNow(row.senderUserId, row.senderNode));', 'if (row.senderNode) return verdict({ list: statements, sure: true });', 'asked now') };
test('counterfactual: by what was remembered, their good key is reported', T, async (t) => {
  assert.deepEqual(await elsewhere(t, (old, all) => [all, true], REMEMBERED), { opens: false, reported: 1 });
});

test('rubbish offered first is refused, and the next one is still taken', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  v.spoil(v.wash);
  const b = await v.app(v.wash);
  await v.notices(b);
  const [{ requestId }] = (await s.api('GET', '/e2ee/key-requests', v.kay.token)).body.requests;
  const give = (who) => s.api('POST', `/waves/${v.waveId}/key-grant`, who.token, { requestId, senderPublicKey: who.publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: wrapped(), format: 2 }] });
  assert.equal((await give(v.kay)).body.stored, 1);
  await v.looksAgain(b);
  assert.match((await v.read(b)).error, /can't be opened/);
  assert.deepEqual(v.others(v.wash).map(o => [o.state, o.by]), [['refused', v.kay.id]]);
  assert.equal((await give(v.kay)).body.stored, 0, 'not straight away again');
  assert.equal(v.requests()[0].status, 'pending');
  await v.answers(v.zoe);
  await v.looksAgain(b);
  assert.equal((await v.read(b)).value, 'hello all');
});

test('a copy wrapped with a key its sender never signed is replaced too', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  // Bound and in order, but by a keypair that isn't zoe's.
  const other = await v.wash.c.generateUserKeypair(); const node = (await s.api('GET', '/e2ee/status', v.wash.token)).body.nodeName;
  const k = await v.wash.c.encryptWaveKey(await v.wash.c.generateWaveKey(), v.wash.keyPair.publicKey, other.privateKey, { format: 2, context: v.wash.c.waveKeyContext(v.waveId, 1, v.wash.c.personAddress(v.wash.id, node)) });
  s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_public_key = ? WHERE wave_id = ? AND user_id = ?', `${k.encryptedKey}:${k.nonce}`, await v.wash.c.exportPublicKey(other.publicKey), v.waveId, v.wash.id);
  // While her statements can't be had it proves nothing, and nothing is reported.
  const away = await v.app(v.wash, { fault: (p) => (p === `/e2ee/keys/user/${v.zoe.id}/statements` ? 'network' : undefined) });
  assert.ok((await v.read(away)).error); await away.act(() => sleep(600));
  assert.equal(v.rows(v.wash)[0].reported, 0); await away.close();
  const b = await v.app(v.wash);
  await v.notices(b);
  await v.answers(v.kay);
  await v.looksAgain(b);
  assert.equal((await v.read(b)).value, 'hello all');
});

const AS_BEFORE = { name: 'never-asks-again', file: CLIENT, apply: (src) => swap(src, '      if (!isBadCopy(err)) throw err;\n      console.warn', '      throw err;\n      console.warn', 'sees to it') };
test('counterfactual: without it, the copy stays and is never asked for', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  const bad = v.spoil(v.wash);
  const b = await v.app(v.wash, { patch: AS_BEFORE });
  assert.ok((await v.read(b)).error); await b.act(() => sleep(800));
  assert.deepEqual(v.requests(), []);
  assert.deepEqual((await s.api('POST', `/waves/${v.waveId}/key-request`, v.wash.token)).status, 400, 'and asked for by hand, it is refused');
  await v.answers(v.zoe); await v.looksAgain(b);
  assert.ok((await v.read(b)).error);
  assert.equal(v.rows(v.wash)[0].k, bad);
});

test('a lost answer costs nothing, and a report taken back leaves the key in place', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  const good = v.rows(v.wash)[0].k; const row = s.sql('SELECT sender_user_id AS by, sender_public_key AS key FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ?', v.waveId, v.wash.id)[0];
  v.spoil(v.wash);
  const b = await v.app(v.wash);
  // The report doesn't arrive: said again the next time.
  b.fault = (p) => (/key\/unreadable$/.test(p) ? 'network' : undefined);
  assert.ok((await v.read(b)).error); assert.equal(v.rows(v.wash)[0].reported, 0);
  b.fault = () => undefined;
  await v.notices(b); await v.answers(v.zoe);
  // The offers can't be fetched: looked up again, not taken for none.
  b.fault = (p) => (/key-offers$/.test(p) ? 'network' : undefined);
  await v.looksAgain(b); assert.ok((await v.read(b)).error);
  // Taken, but the device never hears so.
  b.fault = async (p, n, opts) => { if (!/key-offers\/./.test(p)) return undefined; await s.api('POST', p, v.wash.token, JSON.parse(opts.body)); return 'network'; };
  assert.equal((await v.read(b)).value, 'hello all');
  b.fault = () => undefined; await v.looksAgain(b);
  assert.equal((await v.read(b)).value, 'hello all');
  assert.equal(v.others(v.wash).length, 1); assert.equal(v.rows(v.wash).length, 1);
  // Reported by mistake: it opens, so the report goes.
  s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ?, sender_user_id = ?, sender_public_key = ?, reported_at = ? WHERE wave_id = ? AND user_id = ?', good, row.by, row.key, new Date().toISOString(), v.waveId, v.wash.id);
  await v.looksAgain(b);
  assert.equal((await v.read(b)).value, 'hello all');
  await v.until(b, () => !v.rows(v.wash)[0].reported, 'the report taken back');
  assert.equal(v.rows(v.wash)[0].k, good);
});

test('one bad copy of the giver\'s doesn\'t keep back the good ones', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  await twoVersions(v);
  // zoe can't open version 1; wash lacks both.
  s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ? WHERE wave_id = ? AND user_id = ? AND key_version = 1', wrapped(), v.waveId, v.zoe.id);
  s.sql('DELETE FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ?', v.waveId, v.wash.id);
  assert.deepEqual((await s.api('POST', `/waves/${v.waveId}/key-request`, v.wash.token)).body.versions, [1, 2]);
  await v.answers(v.zoe);
  assert.deepEqual(v.rows(v.wash).map(r => r.v), [2]);
});
const ALL_OR_NONE = { name: 'one-bad-stops-all', file: CLIENT, apply: (src) => swap(src, 'await getVersionedWaveKey(waveId, keyVersion).catch(() => null);', 'await getVersionedWaveKey(waveId, keyVersion);', 'each on its own') };
test('counterfactual: together, one bad copy keeps back them all', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  await twoVersions(v);
  s.sql('UPDATE wave_encryption_keys SET encrypted_wave_key = ? WHERE wave_id = ? AND user_id = ? AND key_version = 1', wrapped(), v.waveId, v.zoe.id);
  s.sql('DELETE FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ?', v.waveId, v.wash.id);
  await s.api('POST', `/waves/${v.waveId}/key-request`, v.wash.token);
  // Her report doesn't arrive: with version 1 reported, she'd be asked for 2 alone the next time.
  await v.answers(v.zoe, { patch: ALL_OR_NONE, fault: (p) => (/key\/unreadable$/.test(p) ? 'network' : undefined) });
  assert.deepEqual(v.rows(v.wash), []);
});

test('replacing one\'s keys meanwhile throws away no copy that has just come', T, async (t) => {
  const s = await startServer(t); const v = await wave(t, s);
  v.spoil(v.wash);
  const b = await v.app(v.wash);
  await v.notices(b); await v.answers(v.zoe);
  // Another device of wash's takes the good copy after this one read its keys.
  const other = await v.app(v.wash);
  b.fault = async (p) => { if (p === '/e2ee/keys/replace') { b.fault = () => undefined; assert.equal((await v.read(other)).value, 'hello all'); } return undefined; };
  const replace = () => asked(b, e => e.replaceKeys({ password: PASSWORD, recoveryKey: v.wash.recoveryKey }));
  const before = await replace();
  assert.equal(before.value, undefined, 'refused, not done with the good copy dropped');
  assert.equal(v.rows(v.wash)[0].by, v.zoe.id);
  await other.close();
  assert.deepEqual({ ...(await replace()).value }, { success: true, dropped: 0, gmDropped: 0 });
  assert.equal((await v.read(b)).value, 'hello all');
  assert.deepEqual(v.others(v.wash), [], 'copies for the old keypair are gone with it');
});
});

/** kay, who holds the key, wraps another one in all due form, and says something with it. */
async function wrongKeyFromKay(v) {
  const { c } = v.kay; const node = (await v.s.api('GET', '/e2ee/status', v.kay.token)).body.nodeName;
  const wrong = await c.generateWaveKey();
  const k = await c.encryptWaveKey(wrong, v.wash.keyPair.publicKey, v.kay.keyPair.privateKey, { format: 2, context: c.waveKeyContext(v.waveId, 1, c.personAddress(v.wash.id, node)) });
  const said = await c.encryptPing('trust me', wrong);
  assert.ok((await v.s.api('POST', '/pings', v.kay.token, { wave_id: v.waveId, content: said.ciphertext, encrypted: true, nonce: said.nonce, keyVersion: 1, format: 1 })).status < 300);
  const [{ requestId }] = (await v.s.api('GET', '/e2ee/key-requests', v.kay.token)).body.requests;
  assert.equal((await v.s.api('POST', `/waves/${v.waveId}/key-grant`, v.kay.token, { requestId, senderPublicKey: v.kay.publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: `${k.encryptedKey}:${k.nonce}`, format: 2 }] })).body.stored, 1);
}
async function twoVersions(v) {
  const z = await v.app(v.zoe);
  assert.equal((await asked(z, e => e.rotateWaveKey(v.waveId))).error, undefined); await z.close();
  assert.deepEqual(v.rows(v.wash).map(r => r.v), [1, 2]);
}

// ---------------------------------------------------------------------------
// The server's rules, asked directly

/** ann's encrypted wave with bea, cat and dan, all given its key. */
async function plain(t, { patchDb, patchServer } = {}) {
  const s = await startServer(t, patchDb, patchServer); const v = { s };
  for (const h of ['ann', 'bea', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal']) {
    const r = await s.api('POST', '/auth/register', null, { handle: h, email: `${h}@example.test`, password: PASSWORD });
    v[h] = { id: r.body.user.id, token: r.body.token, publicKey: b64(120) };
    assert.ok((await s.api('POST', '/e2ee/keys/register', v[h].token, { publicKey: v[h].publicKey, encryptedPrivateKey: b64(200), salt: b64(16) })).status < 300);
  }
  const members = ['bea', 'cat', 'dan', 'eve', 'fay', 'gus'];
  const w = await s.api('POST', '/waves', v.ann.token, { title: 'Sealed', privacy: 'private', participants: members.map(m => v[m].id), encrypted: true,
    keyDistribution: ['ann', ...members].map(m => ({ userId: m === 'ann' ? null : v[m].id, encryptedWaveKey: wrapped(), senderPublicKey: v.ann.publicKey, format: 2 })) });
  assert.equal(w.status, 201, JSON.stringify(w.body)); v.waveId = w.body.id;
  for (const m of members) for (const i of (await s.api('GET', '/wave-invitations', v[m].token)).body.invitations) await s.api('POST', `/wave-invitations/${i.id}/accept`, v[m].token, {});
  v.row = (who) => s.sql('SELECT encrypted_wave_key AS k, reported_at AS at, created_at AS made FROM wave_encryption_keys WHERE wave_id = ? AND user_id = ?', v.waveId, v[who].id)[0];
  v.report = (who, more = {}) => s.api('POST', `/waves/${v.waveId}/key/unreadable`, v[who].token, { publicKey: v[who].publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: v.row(who).k }], ...more });
  v.ask = (who) => s.api('POST', `/waves/${v.waveId}/key-request`, v[who].token);
  v.give = (from, requestId, more = {}) => s.api('POST', `/waves/${v.waveId}/key-grant`, v[from].token, { requestId, senderPublicKey: v[from].publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: wrapped(), format: 2, ...more }] });
  v.offers = async (who) => (await s.api('GET', `/waves/${v.waveId}/key-offers`, v[who].token)).body?.offers;
  v.answer = (who, id, accept, later) => s.api('POST', `/waves/${v.waveId}/key-offers/${id}`, v[who].token, { accept, later });
  v.pending = async (who) => (await s.api('GET', '/e2ee/key-requests', v[who].token)).body.requests.map(r => r.versions);
  return v;
}

describe('the server', { concurrency: 3 }, () => {
test('only the copy named, by the keypair in use, for oneself', T, async (t) => {
  const v = await plain(t); const { s } = v;
  assert.equal((await v.report('bea', { publicKey: b64(120) })).body.code, 'KEYS_CHANGED', 'a device with an older keypair opens none of them');
  assert.equal((await v.report('bea', { publicKey: undefined })).status, 409);
  assert.equal((await v.report('bea', { keys: [{ keyVersion: 1, encryptedWaveKey: wrapped() }] })).body.reported, 0, 'replaced since');
  assert.equal((await v.report('bea', { keys: [{ keyVersion: 1, encryptedWaveKey: 'x' }] })).status, 400);
  assert.equal(v.row('bea').at, null);
  assert.equal((await s.api('POST', `/waves/${v.waveId}/key/unreadable`, v.hal.token, { publicKey: v.hal.publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: v.row('bea').k }] })).status, 403, 'not in the wave');
  assert.equal((await s.api('GET', `/waves/${v.waveId}/key-offers`, v.hal.token)).status, 403);
  assert.equal((await s.api('POST', `/waves/${v.waveId}/key/unreadable`, v.cat.token, { publicKey: v.cat.publicKey, keys: [{ keyVersion: 1, encryptedWaveKey: v.row('bea').k }] })).body.reported, 0, 'someone else\'s copy');
  assert.equal(v.row('bea').at, null);
  assert.equal((await v.report('bea')).body.reported, 1);
  const { body } = await s.api('GET', `/waves/${v.waveId}/keys/all`, v.bea.token);
  assert.deepEqual(body.keys.map(k => k.reported), [true]);
});

test('nothing is put beside a key that wasn\'t reported', T, async (t) => {
  const v = await plain(t);
  // cat lacks nothing; bea has reported hers, and a request of cat's is open from before.
  assert.equal((await v.ask('cat')).status, 400);
  v.s.sql("INSERT INTO wave_key_requests (id, wave_id, requester_id, requester_public_key, status, created_at) VALUES ('r-cat', ?, ?, 'x', 'pending', ?)", v.waveId, v.cat.id, new Date().toISOString());
  assert.equal((await v.give('ann', 'r-cat')).body.stored, 0);
  assert.deepEqual(await v.offers('cat'), []);
  await v.report('bea'); const { requestId, versions } = (await v.ask('bea')).body; assert.deepEqual(versions, [1]);
  assert.equal((await v.give('ann', requestId, { format: 1 })).body.stored, 0, 'nor one that isn\'t bound to them');
  assert.equal((await v.s.api('POST', `/waves/${v.waveId}/key/distribute`, v.ann.token, { userId: v.bea.id, encryptedWaveKey: wrapped(), senderPublicKey: v.ann.publicKey, format: 2 })).body.code, 'KEY_EXISTS');
});

test('one offer each, five at most, and only the holder answers', T, async (t) => {
  const v = await plain(t); const bad = v.row('bea');
  await v.report('bea'); const { requestId } = (await v.ask('bea')).body;
  assert.deepEqual(await v.pending('ann'), [[1]]);
  assert.equal((await v.give('ann', requestId)).body.stored, 1);
  assert.equal((await v.give('ann', requestId)).body.stored, 0, 'one each');
  assert.deepEqual(await v.pending('ann'), [], 'and not asked of them again');
  for (const m of ['cat', 'dan', 'eve', 'fay']) assert.equal((await v.give(m, requestId)).body.stored, 1);
  assert.equal((await v.give('gus', requestId)).body.stored, 0, 'five at most');
  const offers = await v.offers('bea'); assert.equal(offers.length, 5);
  assert.deepEqual(await v.offers('cat'), []);
  assert.equal((await v.answer('cat', offers[0].id, true)).body.code, 'OFFER_GONE', 'not cat\'s to take');
  assert.equal((await v.answer('cat', offers[0].id, false)).body.first, false, 'nor to refuse');
  assert.equal((await v.answer('bea', offers[0].id, false)).body.first, true);
  assert.equal((await v.answer('bea', offers[0].id, true)).status, 404, 'refused is refused');
  assert.equal((await v.give('gus', requestId)).body.stored, 1, 'which makes room');
  assert.equal(v.row('bea').k, bad.k);
  assert.equal((await v.answer('bea', offers[1].id, true)).status, 200);
  assert.deepEqual([v.row('bea').k, v.row('bea').at, v.row('bea').made], [offers[1].encryptedWaveKey, null, bad.made], 'in place, and as old as it was');
  assert.equal((await v.answer('bea', offers[1].id, true)).status, 200, 'said twice is fine');
  assert.equal(v.row('bea').k, offers[1].encryptedWaveKey);
  assert.equal((await v.answer('bea', offers[2].id, true)).status, 404, 'the rest are gone');
  assert.deepEqual(v.s.sql('SELECT state, encrypted_wave_key AS k FROM wave_key_offers').map(o => [o.state, o.k]), [['kept', bad.k]]);
  assert.deepEqual(v.s.sql('SELECT status FROM wave_key_requests').map(r => r.status), ['granted']);
});

test('those looked at in vain make room, stay to be tried again, and end as refused', T, async (t) => {
  const v = await plain(t, { patchDb: (src) => swap(src, 'const MAX_SET_ASIDE_OFFERS = 20;', 'const MAX_SET_ASIDE_OFFERS = 2;', 'set aside') });
  await v.report('bea'); const { requestId } = (await v.ask('bea')).body;
  const states = async () => (await v.offers('bea')).map(o => o.state).sort();
  for (const m of ['cat', 'dan', 'eve', 'fay', 'gus']) assert.equal((await v.give(m, requestId)).body.stored, 1);
  assert.equal((await v.give('ann', requestId)).body.stored, 0, 'full');
  const [one, two, three] = await v.offers('bea');
  assert.equal((await v.answer('bea', one.id, false, 'later')).status, 400);
  assert.equal((await v.answer('cat', one.id, false, 'tried')).body.first, false, 'not cat\'s to say');
  assert.equal((await v.answer('bea', one.id, false, 'unchecked')).body.first, true);
  assert.equal((await v.answer('bea', one.id, false, 'tried')).body.first, false, 'the others are asked once for each');
  assert.equal((await v.give('ann', requestId)).body.stored, 1, 'and it holds no place');
  assert.equal((await v.give('cat', requestId)).body.stored, 0, 'its giver waits a day all the same');
  assert.deepEqual(await states(), ['offered', 'offered', 'offered', 'offered', 'offered', 'tried']);
  await sleep(5); await v.answer('bea', two.id, false, 'tried'); await sleep(5); await v.answer('bea', three.id, false, 'tried');
  assert.deepEqual(await states(), ['offered', 'offered', 'offered', 'tried', 'tried'], 'the oldest set aside is refused');
  assert.equal((await v.answer('bea', two.id, true)).status, 200, 'one set aside can still turn out right');
  assert.equal(v.row('bea').k, two.encryptedWaveKey);
});

test('one found wrong stays so, its first look counts, and new ones come first', T, async (t) => {
  const v = await plain(t); await v.report('bea'); const { requestId } = (await v.ask('bea')).body;
  await v.give('cat', requestId); const [{ id }] = await v.offers('bea');
  const now = () => v.s.sql('SELECT state, changed_at AS at FROM wave_key_offers WHERE id = ?', id)[0];
  await v.answer('bea', id, false, 'unchecked'); const { at } = now(); await sleep(5);
  await v.answer('bea', id, false, 'tried');
  assert.deepEqual({ ...now() }, { state: 'tried', at });
  assert.equal((await v.answer('bea', id, false, 'unchecked')).body.first, false);
  assert.deepEqual({ ...now() }, { state: 'tried', at });
  await sleep(5); await v.give('dan', requestId);
  assert.deepEqual((await v.offers('bea')).map(o => o.senderUserId), [v.dan.id, v.cat.id]);
  await v.answer('bea', id, false);
  assert.deepEqual({ ...now() }, { state: 'refused', at });
});

test('an ally is asked afresh so often, and no more when many are asked about', async () => {
  const { createFreshAsks } = await import('../server/lib/fresh-asks.js');
  const may = createFreshAsks({ perMinute: 3, most: 5 });
  assert.deepEqual([may('n', 'a', 'me', 0), may('n', 'a', 'you', 9999), may('n', 'a', 'you', 10000)], [true, false, true]);
  assert.deepEqual([may('n', 'b', 'me', 10001), may('n', 'c', 'me', 10002), may('n', 'd', 'me', 10003)], [true, true, false], 'three a minute');
  assert.equal(may('m', 'd', 'me', 10003), true, 'of each ally');
  assert.equal(may('n', 'd', 'me', 60000), true, 'and again a minute later');
  const full = createFreshAsks({ perMinute: 100, most: 5 });
  for (let i = 0; i < 5; i++) assert.equal(full('n', `x${i}`, 'me', 1000 + i), true);
  assert.equal(full('n', 'x5', 'me', 1010), false, 'full');
  assert.equal(full('n', 'x0', 'me', 1011), false, 'and the waits still hold');
  assert.equal(full('n', 'x5', 'me', 11000), true, 'room once one is over');
});

test('refused, the same person may offer again after a day', T, async (t) => {
  const v = await plain(t); await v.report('bea'); const { requestId } = (await v.ask('bea')).body;
  await v.give('ann', requestId); await v.answer('bea', (await v.offers('bea'))[0].id, false);
  assert.equal((await v.give('ann', requestId)).body.stored, 0);
  v.s.sql('UPDATE wave_key_offers SET changed_at = ?', new Date(Date.now() - 25 * 3600 * 1000).toISOString());
  assert.deepEqual(await v.pending('ann'), [[1]]);
  assert.equal((await v.give('ann', requestId)).body.stored, 1);
});

const leaves = async (v) => {
  await v.report('bea');
  assert.ok((await v.s.api('DELETE', `/waves/${v.waveId}/participants/${v.bea.id}`, v.ann.token)).status < 300);
  return (await v.s.api('GET', '/e2ee/rekey-needed', v.ann.token)).body.waves.length;
};
test('someone removed after reporting their key still had it: the wave is renewed', T, async (t) => {
  const v = await plain(t);
  await v.report('cat');
  assert.equal((await v.give('cat', (await v.ask('bea')).body.requestId || 'none')).status, 404);
  assert.equal(await leaves(v), 1);
  assert.equal((await v.report('bea')).status, 403, 'and they can do no more here');
  assert.equal((await v.s.api('GET', `/waves/${v.waveId}/key-offers`, v.bea.token)).status, 403);
});
test('counterfactual: were a report believed there, it would not be', T, async (t) => {
  const v = await plain(t, { patchDb: (src) => swap(src, "SELECT DISTINCT user_id FROM wave_encryption_keys WHERE wave_id = ? AND key_version = ?'", "SELECT DISTINCT user_id FROM wave_encryption_keys WHERE wave_id = ? AND key_version = ? AND reported_at IS NULL'", 'holders') });
  assert.equal(await leaves(v), 0);
});

test('whoever can\'t open theirs isn\'t asked to give it, nor counted as able to', T, async (t) => {
  const v = await plain(t);
  await v.report('bea'); await v.report('cat');
  const { requestId } = (await v.ask('bea')).body;
  assert.deepEqual(await v.pending('cat'), []);
  assert.equal((await v.give('cat', requestId)).body.stored, 0);
  assert.equal((await v.s.api('POST', `/waves/${v.waveId}/key/distribute`, v.cat.token, { userId: v.dan.id, encryptedWaveKey: wrapped(), senderPublicKey: v.cat.publicKey, format: 2 })).body.code, 'KEY_NOT_HELD');
  assert.deepEqual(await v.pending('dan'), [[1]]);
});

const hidden = async (v) => {
  const pin = createHash('sha256').update('4711').digest('hex');
  await v.report('bea'); await v.give('ann', (await v.ask('bea')).body.requestId);
  assert.equal((await v.s.api('POST', '/user/ghost-pin', v.bea.token, { pinHash: pin })).status, 200);
  assert.equal((await v.s.api('POST', `/waves/${v.waveId}/hide`, v.bea.token, { hidden: true })).status, 200);
  const status = (await v.s.api('GET', `/waves/${v.waveId}/key-offers`, v.bea.token)).status;
  await v.s.api('POST', '/user/ghost-verify', v.bea.token, { pinHash: pin });
  return [status, (await v.s.api('GET', `/waves/${v.waveId}/key-offers`, v.bea.token)).status];
};
test('the pings to try it on ask for a hidden wave\'s PIN', T, async (t) => {
  assert.deepEqual(await hidden(await plain(t)), [403, 200]);
});
test('counterfactual: counted among the key routes, they would not', T, async (t) => {
  const v = await plain(t, { patchServer: (src) => swap(src, '(?:keys?|key-request|', '(?:keys?|key-offers|key-request|', 'key routes') });
  assert.deepEqual(await hidden(v), [200, 200]);
});

test('no expired or deleted ping is handed out to try it on', T, async (t) => {
  const v = await plain(t);
  const say = async (who, content) => (await v.s.api('POST', '/pings', v[who].token, { wave_id: v.waveId, content, encrypted: true, nonce: b64(12), keyVersion: 1, format: 1 }));
  const said = {}; for (const who of ['ann', 'cat', 'dan']) { const r = await say(who, b64(40)); assert.ok(r.status < 300, JSON.stringify(r.body)); said[who] = r.body.id || r.body.ping?.id; }
  v.s.sql('UPDATE pings SET expires_at = ? WHERE author_id = ?', new Date(Date.now() - 1000).toISOString(), v.cat.id);
  v.s.sql('UPDATE pings SET deleted = 1 WHERE author_id = ?', v.dan.id);
  await v.report('bea'); await v.give('ann', (await v.ask('bea')).body.requestId);
  const { samples } = (await v.s.api('GET', `/waves/${v.waveId}/key-offers`, v.bea.token)).body;
  assert.deepEqual(samples['1'].map(p => p.authorId), [v.ann.id]);
});

test('starting over with new keys clears what was offered', T, async (t) => {
  const v = await plain(t); await v.report('bea'); await v.give('ann', (await v.ask('bea')).body.requestId);
  assert.equal((await v.offers('bea')).length, 1);
  const r = await v.s.api('POST', '/e2ee/keys/reset', v.bea.token, {}); assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(v.s.sql('SELECT COUNT(*) AS n FROM wave_key_offers')[0].n, 0);
});
});

test('a database from before v2.185.12 is brought up to date, keys untouched, once', async (t) => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-upgrade-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const dbPath = path.join(dir, 'farhold.db');
  const first = new DatabaseSQLite({ dbPath });
  first.createUser({ id: 'u1', handle: 'ann', email: 'ann@example.test', passwordHash: 'x', displayName: 'ann' });
  const wave = first.createWave({ title: 'Old', privacy: 'private', createdBy: 'u1', encrypted: true, participants: [] });
  first.db.exec('DROP TABLE wave_key_offers; ALTER TABLE wave_encryption_keys DROP COLUMN reported_at; ALTER TABLE remote_wave_key_requests DROP COLUMN given;');
  first.db.prepare("INSERT INTO wave_encryption_keys (id, wave_id, user_id, encrypted_wave_key, sender_public_key, key_version, created_at) VALUES ('k1', ?, 'u1', 'copy:nonce', 'pk', 1, '2026-01-01')").run(wave.id);
  first.db.close();
  for (let i = 0; i < 2; i++) {
    const d = new DatabaseSQLite({ dbPath });
    const row = d.db.prepare("SELECT encrypted_wave_key AS k, reported_at AS at FROM wave_encryption_keys WHERE id = 'k1'").get();
    assert.deepEqual({ ...row }, { k: 'copy:nonce', at: null });
    assert.equal(d.db.prepare('SELECT COUNT(*) AS n FROM wave_key_offers').get().n, 0);
    assert.ok(d.db.prepare('PRAGMA table_info(remote_wave_key_requests)').all().some(c => c.name === 'given'));
    d.db.close();
  }
});
