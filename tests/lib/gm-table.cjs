'use strict';

// A game table with a GM key and a GM-only note, for the v2.185.10 tests: the
// app's own encryption against a disposable server (tests/lib/e2ee-app.cjs).

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PASSWORD, browser, person, asked, APP } = require('./e2ee-app.cjs');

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
const replace = (v, b, who = v.zoe, more = {}) => asked(b, e => e.replaceKeys({ password: PASSWORD, recoveryKey: who.recoveryKey, ...more }));

module.exports = { SECRETS, table, replace };
