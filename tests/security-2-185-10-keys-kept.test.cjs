'use strict';

// v2.185.10, round 2 of the review of finding NEON-024: what could still cost
// a good key when someone replaces their encryption keys. The real provider
// against a real server:
//   - a GM key shared by someone who replaced theirs since the page was opened;
//   - a connection lost half way, or a server that keeps something back: it
//     stops, nothing changes, and no key is left behind unasked;
//   - a wave key whose only holder has nobody to ask again stops it the same way.

const { describe, it: test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { T, PASSWORD, swap, startServer, browser, person, asked, APP } = require('./lib/e2ee-app.cjs');
const { SECRETS, table, replace } = require('./lib/gm-table.cjs');

// Side by side: each has its own server and spends most of its time waiting.
describe('good keys are kept', { concurrency: 3 }, () => {
/** Nothing of wash's changed, and wash still opens the document. */
async function untouched(v, who, before) {
  assert.deepEqual(v.s.keyRow(who.id), before);
  assert.equal((await v.read(await v.app(who.handle))).value, SECRETS);
}
test('one shared by a GM who replaced their keys since this page was opened is carried over', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s, { second: true });
  const b = await v.app('wash');
  assert.equal((await v.read(b)).value, SECRETS, 'precondition: zoe\'s first statement has been read');
  const z = await v.app('zoe');
  assert.equal((await replace(v, z)).value?.success, true); await z.close();
  const z2 = await v.app('zoe');
  assert.equal((await asked(z2, e => e.rotateGmKey(v.waveId))).value?.version, 2);
  const docId = `doc-${randomUUID()}`; const doc = await v.write(z2, v.zoe, docId);
  assert.deepEqual({ ...(await replace(v, b, v.wash)).value }, { success: true, dropped: 0, gmDropped: 0 }); await b.close();
  assert.equal((await v.read(await v.app('wash'), doc, docId)).value, SECRETS);
});
const OLD_LOOK = { name: 'reads-statements-once', file: /e2ee-context\.jsx$/, apply: (src) => swap(swap(src,
  "        const known = await loadStatements(userId).catch(() => null);\n        if (!known || (userId === me.userId && !known.size)) throw notNow('What your keys are checked against');", '', 'afresh'),
  '        const again = await loadStatements(row.senderUserId);\n        return verdict({ list: again, sure: true });', '        return false;', 'asked again') };
test('counterfactual: by the statements read before, it is not', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s, { second: true });
  const b = await v.app('wash', { patch: OLD_LOOK });
  assert.equal((await v.read(b)).value, SECRETS);
  const z = await v.app('zoe'); await replace(v, z); await z.close();
  assert.equal((await asked(await v.app('zoe'), e => e.rotateGmKey(v.waveId))).value?.version, 2);
  assert.equal((await replace(v, b, v.wash)).code, 'GM_KEYS_UNCHECKED');
});
test('a lost connection, or a server that keeps something back, costs nothing', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s, { second: true });
  const of = (who) => `/e2ee/keys/user/${who.id}/statements`;
  const tries = [
    ['connection lost while reading a GM\'s statements', v.wash, (p) => (p === of(v.zoe) ? 'network' : undefined), /can't be read just now/],
    ['connection lost while reading one\'s own', v.zoe, (p) => (p === of(v.zoe) ? 'network' : undefined), /can't be read just now/],
    ['one\'s own statements kept back', v.zoe, (p) => (p === of(v.zoe) ? { status: 200, body: { statements: [] } } : undefined), /can't be read just now/],
    ['refused as unknown', v.wash, (p) => (p === of(v.zoe) ? { status: 404 } : undefined), /can't be read just now/],
    ['the record of keys not read', v.wash, (p) => (p === '/e2ee/key-records' ? { status: 503 } : undefined), /can't be read just now/],
  ];
  // Side by side: each changes nothing, so none depends on another.
  await Promise.all(tries.map(async ([name, who, fault, error]) => {
    const before = s.keyRow(who.id);
    // From here on; the record is read once, so for that one from the start.
    const b = await v.app(who.handle, name.startsWith('the record') ? { fault } : {}); b.fault = fault;
    assert.match((await replace(v, b, who)).error || 'replaced', error, name);
    await b.close(); assert.deepEqual(s.keyRow(who.id), before, name);
  }));
  await untouched(v, v.wash, s.keyRow(v.wash.id));
  await untouched(v, v.zoe, s.keyRow(v.zoe.id));
});
test('a sole GM\'s key needs nothing asked about the wave', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s);
  const b = await v.app('zoe'); b.fault = (p) => (/\/keys\/all$/.test(p) ? 'network' : undefined);
  assert.deepEqual({ ...(await replace(v, b)).value }, { success: true, dropped: 0, gmDropped: 0 });
  await b.close(); assert.equal((await v.read(await v.app('zoe'))).value, SECRETS);
});
test('the only copy of a wave key isn\'t lost to a lost connection either', T, async (t) => {
  const s = await startServer(t); const zoe = await person(t, s, 'zoe'); const v = { s, zoe };
  let b = await browser(t, s, 'zoe', PASSWORD); await b.until(APP);
  const made = (await asked(b, e => e.createWaveWithEncryption([]))).value;
  const w = await s.api('POST', '/waves', zoe.token, { title: 'Mine', privacy: 'private', participants: [], encrypted: true, keyDistribution: made.keyDistribution, waveId: made.waveId, waveIdReservation: made.waveIdReservation });
  assert.ok(w.status < 300, JSON.stringify(w.body)); await b.close();
  const held = () => s.sql('SELECT encrypted_wave_key AS k FROM wave_encryption_keys WHERE user_id = ?', zoe.id).map(r => r.k); const before = held();
  assert.equal(before.length, 1);
  b = await browser(t, s, 'zoe', PASSWORD); await b.until(APP);
  b.fault = (p) => (/\/statements$/.test(p) ? 'network' : undefined);
  assert.match((await replace(v, b)).error, /can't be read just now/); assert.deepEqual(held(), before);
  b.fault = () => undefined;
  assert.deepEqual({ ...(await replace(v, b)).value }, { success: true, dropped: 0, gmDropped: 0 });
  assert.equal(held().length, 1); assert.notDeepEqual(held(), before);
});
});
