'use strict';

// v2.185.10: finding NEON-024 of the independent audit of 2026-12-24. GM keys
// were left out when someone replaced their encryption keys, so a table's only
// GM could never open their GM documents again. The real provider against a
// real server:
//   - replacing your keys keeps every GM key you could use;
//   - an app that doesn't send them is refused, and nothing changes;
//   - a check that can't be made stops it, and nothing changes;
//   - starting over (a reset) lets another GM share the key again, and a sole
//     GM make a new one, under a number of its own.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { T, PASSWORD, swap, startServer, browser, person, asked, APP } = require('./lib/e2ee-app.cjs');

const SECRETS = JSON.stringify({ title: 'The duke did it' });

/** zoe's table with a GM note of hers; wash is a GM too if `second`, and has the key. */
async function table(t, s, { second = false } = {}) {
  const zoe = await person(t, s, 'zoe'); const wash = second ? await person(t, s, 'wash') : null;
  // zoe signed up first, so she runs this server; tables are off until someone who does says otherwise.
  const proof = (await s.api('POST', '/auth/step-up', zoe.token, { password: PASSWORD })).body.stepUpToken;
  assert.equal((await s.api('PUT', '/admin/instance-config', zoe.token, { features: { ttrpg: true } }, { 'X-Step-Up-Token': proof })).status, 200);
  const w = await s.api('POST', '/waves', zoe.token, { title: 'Table', privacy: 'private', participants: wash ? [wash.id] : [] });
  assert.ok(w.status < 300, JSON.stringify(w.body)); const waveId = w.body.id;
  if (wash) for (const i of (await s.api('GET', '/wave-invitations', wash.token)).body.invitations) await s.api('POST', `/wave-invitations/${i.id}/accept`, wash.token, {});
  const made = await s.api('PUT', `/waves/${waveId}/table`, zoe.token, { system: 'dnd5e-2024', defaultVisibility: 'public', gms: wash ? [zoe.id, wash.id] : [zoe.id] });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const v = { s, zoe, wash, waveId, docId: `doc-${randomUUID()}` };
  v.app = async (who, options = {}) => { const b = await browser(t, s, who, PASSWORD, options); await b.until(APP); return b; };
  v.status = async (who) => (await s.api('GET', `/waves/${waveId}/table/gm-keys`, who.token)).body;
  v.write = async (b, who, docId) => {
    const sealed = await asked(b, e => e.encryptGmDoc(SECRETS, waveId, docId, 'note')); assert.ok(sealed.value, sealed.error);
    const r = await s.api('POST', `/waves/${waveId}/table-docs`, who.token, { id: docId, kind: 'note', audience: 'gm', encrypted: true, keyScope: 'gm', ...sealed.value });
    assert.ok(r.status < 300, JSON.stringify(r.body)); return sealed.value;
  };
  v.read = (b, d = v.doc, id = v.docId) => asked(b, e => e.decryptGmDoc(d.data, d.nonce, waveId, id, 'note', d.keyVersion));
  const z = await v.app('zoe');
  assert.equal((await asked(z, e => e.rotateGmKey(waveId))).value?.version, 1);
  v.doc = await v.write(z, zoe, v.docId);
  await z.close();
  return v;
}
const replace = (v, b, who = v.zoe) => asked(b, e => e.replaceKeys({ password: PASSWORD, recoveryKey: who.recoveryKey }));
const LEAVES_OUT = { name: 'leaves-out-gm-keys', file: /e2ee-context\.jsx$/, apply: (src) => swap(src, 'waveKeys, gmKeys, keyRecords,', 'waveKeys, keyRecords,', 'gm keys') };

test('a sole GM who replaces their keys still opens their GM documents', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s);
  let b = await v.app('zoe');
  for (let i = 0; i < 2; i++) {
    const done = await replace(v, b);
    assert.deepEqual({ ...done.value }, { success: true, dropped: 0, gmDropped: 0 }, done.error);
    await b.close(); b = await v.app('zoe'); // another device, with only what the server has
    assert.equal((await v.read(b)).value, SECRETS, `after ${i + 1}`);
  }
  await v.write(b, v.zoe, `doc-${randomUUID()}`);
});
test('an app that leaves them out changes nothing', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s); const before = s.keyRow(v.zoe.id);
  const old = await v.app('zoe', { patch: LEAVES_OUT });
  assert.equal((await replace(v, old)).code, 'GM_KEYS_CHANGED');
  await old.close();
  assert.deepEqual(s.keyRow(v.zoe.id), before);
  assert.equal((await v.read(await v.app('zoe'))).value, SECRETS);
});
test('counterfactual: they were left out, and lost', T, async (t) => {
  const s = await startServer(t, (src) => swap(src, "fail('GM_KEYS_CHANGED')", 'void 0', 'refusal')); const v = await table(t, s);
  const old = await v.app('zoe', { patch: LEAVES_OUT });
  assert.equal((await replace(v, old)).value?.success, true); await old.close();
  assert.equal((await v.read(await v.app('zoe'))).code, 'NO_GM_KEY');
});

test('one from another GM is carried over, and a check that can\'t be made stops it', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s, { second: true });
  assert.deepEqual((await v.status(v.wash)).missing, []);
  const before = s.keyRow(v.wash.id);
  const down = await v.app('wash', { fault: (p) => (p === `/e2ee/keys/user/${v.zoe.id}/statements` ? { status: 503 } : undefined) });
  assert.match((await replace(v, down, v.wash)).error, /can't be checked just now/); await down.close();
  assert.deepEqual(s.keyRow(v.wash.id), before);
  const b = await v.app('wash');
  assert.equal((await replace(v, b, v.wash)).value?.gmDropped, 0); await b.close();
  assert.equal((await v.read(await v.app('wash'))).value, SECRETS);
  // One nobody signed for can't be used, so it isn't carried over as if it were good.
  s.sql('UPDATE table_gm_keys SET wrapper_public_key = ? WHERE user_id = ?', v.zoe.publicKey.replace(/.$/, 'A'), v.wash.id);
  s.sql('UPDATE table_gm_keys SET wrapped_by = ? WHERE user_id = ?', v.zoe.id, v.wash.id);
  const c = await v.app('wash');
  assert.equal((await replace(v, c, v.wash)).value?.gmDropped, 1);
  assert.deepEqual((await v.status(v.zoe)).missing, [v.wash.id], 'and zoe is offered to share it again');
});

/** Keys wiped, and new ones made, as the app does after "start over". */
async function startOver(v, who) {
  assert.equal((await v.s.api('POST', '/e2ee/keys/reset', who.token)).status, 200);
}
test('after a reset another GM can share it again', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s, { second: true });
  await startOver(v, v.wash);
  const st = await v.status(v.zoe);
  assert.deepEqual([st.version, st.missing, st.lost], [1, [v.wash.id], false]);
});
test('counterfactual: the old copy stayed, and stood in the way', T, async (t) => {
  const s = await startServer(t, (src) => swap(src, "    this.db.prepare('DELETE FROM table_gm_keys WHERE user_id = ?').run(userId);\n", '', 'reset')); const v = await table(t, s, { second: true });
  await startOver(v, v.wash);
  assert.deepEqual((await v.status(v.zoe)).missing, []);
});
test('after a reset a sole GM isn\'t kept waiting: the next key has the next number', T, async (t) => {
  const s = await startServer(t); const v = await table(t, s);
  assert.equal((await v.status(v.zoe)).lost, false);
  await startOver(v, v.zoe);
  const st = await v.status(v.zoe);
  assert.deepEqual([st.version, st.mine, st.lost], [1, [], true], 'version 1 is still what the old documents are sealed with');
  const wrapped = [{ userId: v.zoe.id, encryptedKey: Buffer.alloc(48, 1).toString('base64'), nonce: Buffer.alloc(12, 1).toString('base64') }];
  const make = (version) => s.api('POST', `/waves/${v.waveId}/table/gm-keys`, v.zoe.token, { version, keys: wrapped });
  assert.equal((await make(1)).status, 409, 'its number isn\'t used again');
  // With the new keys their app makes.
  const c = v.zoe.c; const k = await c.setupUserE2EE(PASSWORD);
  assert.equal((await s.api('POST', '/e2ee/keys/register', v.zoe.token, { publicKey: k.publicKey, encryptedPrivateKey: k.encryptedPrivateKey, salt: k.salt })).status, 200);
  assert.equal((await make(2)).status, 201);
  assert.equal((await v.status(v.zoe)).lost, false);
});
test('the table panel makes the next key when nobody here has it', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../client/src/components/ttrpg/TablePanel.jsx'), 'utf8');
  assert.match(src, /if \(s\.version === 0 \|\| s\.lost \|\|/);
});
