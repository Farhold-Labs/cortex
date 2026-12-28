'use strict';

// State consistency between real servers (Batch 3B).
//
// Each scenario runs two or three real servers in the federation lab
// (tests/lib/federation-lab.cjs). The scenarios observe only what the servers
// say and store, so the same file runs against an older release:
//
//   CORTEX_LAB_SERVER=<v2.183.0 checkout>/server node --test tests/federation-consistency.test.cjs
//
// Against v2.183.0 the scenarios marked [3B Sn] fail, each for the reason its
// name gives; that is the reproduction. [3B guard] scenarios check that a new
// path refuses what it must, and pass on both.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const lab = require('./lib/federation-lab.cjs');

if (lab.isolate(__filename)) {
  const MIN = 60 * 1000;

  // Test plumbing appended to a server's copy: lets the test make that server
  // send a signed message, or announce a wave's servers, as it would itself.
  const LAB_IPC = `
;process.on('message', (m) => {
  try {
    if (m && m.labSend) {
      const { to, type, payload } = m.labSend;
      sendFederation(to, type, createFederationEnvelope('lab-' + uuidv4(), type, payload));
    }
    if (m && m.labAnnounce) announceWaveServers(m.labAnnounce);
  } catch (e) { console.error('lab ipc: ' + e.message); }
});
`;

  const remote = (L, node, id) => L.sql(node, 'SELECT content, deleted FROM remote_pings WHERE id = ?', id)[0] || null;
  const tick = (L, ms = 1500) => L.sleep(ms);
  async function passTime(L, minutes) {
    for (const m of minutes) { await L.advance(m * MIN); await tick(L); }
  }
  // A send can fail at the connection (the lab's links close idle sockets at
  // once); the queue then retries it after 5 minutes, as designed. Waits for
  // something to arrive allow that one retry: a server that never sends it
  // still fails them.
  async function arrive(L, fn, what) {
    try { return await L.waitFor(fn, what, 15000); } catch { /* a retry may be due */ }
    await passTime(L, [6]);
    return L.waitFor(fn, what, 20000);
  }
  const post = async (L, node, who, waveId, content) => {
    const r = await L.api(node, 'POST', '/api/pings', { as: who, body: { wave_id: waveId, content } });
    assert.ok(r.status < 300 && r.body?.id, `posting on ${node} failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.id;
  };
  const edit = async (L, node, who, pingId, content) => {
    const r = await L.api(node, 'PUT', `/api/pings/${pingId}`, { as: who, body: { content } });
    assert.equal(r.status, 200, `editing on ${node} failed: ${JSON.stringify(r.body)}`);
  };
  const del = async (L, node, who, pingId) => {
    const r = await L.api(node, 'DELETE', `/api/pings/${pingId}`, { as: who });
    assert.equal(r.status, 200, `deleting on ${node} failed: ${JSON.stringify(r.body)}`);
  };
  // The request now on its way through a link (logged on arrival at the link).
  const arrived = (L, from, to, type, n) => L.waitFor(() => L.link(from, to).inbox(type).length >= n, `${type} #${n} at the ${from}->${to} link`);
  const answered = (L, from, to, type, n) => L.waitFor(() => {
    const e = L.link(from, to).inbox(type)[n - 1];
    return e && e.status !== null;
  }, `the answer to ${type} #${n} on ${from}->${to}`);

  async function inviteAndAccept(L, { origin, owner, waveId, title, node, handle }) {
    const before = (await L.api(node, 'GET', '/api/wave-invitations', { as: handle })).body?.invitations?.length || 0;
    const r = await L.api(origin, 'POST', `/api/waves/${waveId}/invite-federated`, { as: owner, body: { participants: [`@${handle}@${node}.example`] } });
    assert.ok(r.status < 300, `invite failed: ${r.status} ${JSON.stringify(r.body)}`);
    const inv = await L.waitFor(async () => {
      const list = (await L.api(node, 'GET', '/api/wave-invitations', { as: handle })).body?.invitations || [];
      // Invitations name the wave by title (as in sharedWave), not by its id there.
      return list.length > before && list.find(i => (i.wave?.title || i.waveTitle || i.title) === title);
    }, `${handle}@${node} to be invited`);
    const acc = await L.api(node, 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: handle });
    assert.ok(acc.status < 300, `${handle}@${node} could not accept: ${acc.status} ${JSON.stringify(acc.body)}`);
  }

  const cf = process.env.CORTEX_LAB_SERVER ? test.skip : test;
  const three = (t, opts = {}) => lab.createLab(t, { nodes: ['a', 'b', 'c'], users: { a: ['alice'], b: ['bob'], c: ['carol'] }, ...opts });
  const sharedThree = (L) => L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['c', 'carol']] });

  // ------------------------------------------------- S1, S2: travellers' edits and deletes

  test('[3B S1] a traveller\'s edit on their own server reaches the wave\'s server and the other copies', { timeout: 180000 }, async (t) => {
    const L = await three(t);
    const w = await sharedThree(L);
    const id = await post(L, 'b', 'bob', w.copies.b, 'bob first words');
    await arrive(L, () => remote(L, 'a', id) && remote(L, 'c', id), 'bob\'s ping on a and c');
    await edit(L, 'b', 'bob', id, 'bob better words');
    await arrive(L, () => remote(L, 'a', id)?.content.includes('better') && remote(L, 'c', id)?.content.includes('better'),
      'the edit on the wave\'s server and the other copy');
  });

  test('[3B S2] a traveller\'s delete on their own server reaches the wave\'s server and the other copies', { timeout: 180000 }, async (t) => {
    const L = await three(t);
    const w = await sharedThree(L);
    const id = await post(L, 'b', 'bob', w.copies.b, 'bob regrets this');
    await arrive(L, () => remote(L, 'a', id) && remote(L, 'c', id), 'bob\'s ping on a and c');
    await del(L, 'b', 'bob', id);
    await arrive(L, () => remote(L, 'a', id)?.deleted === 1 && remote(L, 'c', id)?.deleted === 1,
      'the delete on the wave\'s server and the other copy');
  });

  async function foreignEdits(t, opts = {}) {
    const L = await three(t, { ...opts, extra: { c: LAB_IPC } });
    const w = await sharedThree(L);
    const bobs = await post(L, 'b', 'bob', w.copies.b, 'bob owns this');
    const alices = await post(L, 'a', 'alice', w.id, 'alice owns this');
    await arrive(L, () => remote(L, 'a', bobs) && remote(L, 'c', alices), 'both pings around');
    const n = L.link('c', 'a').inbox().length;
    for (const [type, payload] of [
      ['ping_edited', { pingId: bobs, originWaveId: w.id, content: 'c rewrote bob', editedAt: new Date(Date.now() + 60000).toISOString(), version: 99 }],
      ['ping_edited', { pingId: alices, originWaveId: w.id, content: 'c rewrote alice', editedAt: new Date(Date.now() + 60000).toISOString(), version: 99 }],
      ['ping_deleted', { pingId: bobs, originWaveId: w.id }],
      ['ping_deleted', { pingId: alices, originWaveId: w.id }],
    ]) L.nodes.c.child.send({ labSend: { to: 'a.example', type, payload } });
    await L.waitFor(() => L.link('c', 'a').inbox().slice(n).filter(e => e.status !== null).length >= 4, 'c\'s four messages answered');
    await tick(L);
    const mine = L.sql('a', 'SELECT content, deleted FROM pings WHERE id = ?', alices)[0];
    const hasTombs = L.sql('a', 'SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?', 'federated_ping_tombstones')[0].n > 0;
    return {
      bob: remote(L, 'a', bobs), alice: mine,
      receipts: L.sql('a', "SELECT status FROM federation_inbox_receipts WHERE source_node = 'c.example' AND envelope_id LIKE 'lab-%'"),
      tombstones: hasTombs ? L.sql('a', 'SELECT COUNT(*) AS n FROM federated_ping_tombstones')[0].n : 0,
    };
  }
  test('[3B guard] a server can edit or delete only its own people\'s pings on the wave\'s server', { timeout: 180000 }, async (t) => {
    const r = await foreignEdits(t);
    assert.ok(r.bob.content.includes('owns') && r.bob.deleted === 0, `bob's ping changed by c: ${JSON.stringify(r.bob)}`);
    assert.ok(r.alice.content.includes('owns') && r.alice.deleted === 0, `alice's ping changed by c: ${JSON.stringify(r.alice)}`);
    assert.equal(r.receipts.length, 4);
    assert.ok(r.receipts.every(x => x.status === 'rejected'), JSON.stringify(r.receipts));
    assert.equal(r.tombstones, 0, 'no tombstone from a refused delete');
  });
  cf('[3B guard] counterfactual: without the author check, another server rewrites a traveller\'s ping', { timeout: 180000 }, async (t) => {
    const r = await foreignEdits(t, { patches: { a: [["  if (ping.authorNode !== sourceNode.nodeName) return 'not a ping of the sender\\'s people';\n", '']] } });
    assert.ok(r.bob.content.includes('c rewrote bob') || r.bob.deleted === 1, JSON.stringify(r.bob));
  });

  test('[3B guard] a suspended server\'s edit is not applied', { timeout: 180000 }, async (t) => {
    const L = await three(t);
    const w = await sharedThree(L);
    const id = await post(L, 'b', 'bob', w.copies.b, 'bob before suspension');
    await arrive(L, () => remote(L, 'a', id), 'bob\'s ping on a');
    const s = await L.api('a', 'PUT', '/api/admin/federation/nodes/fed-b', { as: 'admin', stepUp: true, body: { status: 'suspended' } });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    await edit(L, 'b', 'bob', id, 'bob while suspended');
    await passTime(L, [6]);
    assert.ok(remote(L, 'a', id).content.includes('before'), 'unchanged on a');
    assert.ok(L.link('b', 'a').inbox('ping_edited').every(e => e.status !== 200), 'never accepted');
  });

  // ------------------------------------------------- S3, S4: before the ping

  const two = (t, opts = {}) => lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] }, ...opts });

  async function deleteBeforePing(t, opts) {
    const L = await two(t, opts);
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const n = L.link('a', 'b').inbox('new_ping').length;
    L.link('a', 'b').set('slow:4000');
    const id = await post(L, 'a', 'alice', w.id, 'said in haste');
    await arrived(L, 'a', 'b', 'new_ping', n + 1);
    L.link('a', 'b').set('pass');
    await del(L, 'a', 'alice', id);
    await answered(L, 'a', 'b', 'ping_deleted', 1);
    await answered(L, 'a', 'b', 'new_ping', n + 1);
    await passTime(L, [6, 26]);
    return remote(L, 'b', id);
  }
  test('[3B S3] a delete that arrives before its ping leaves the ping deleted', { timeout: 180000 }, async (t) => {
    const row = await deleteBeforePing(t);
    assert.ok(!row || row.deleted === 1, `the deleted ping is shown on b: ${JSON.stringify(row)}`);
  });
  cf('[3B S3] counterfactual: without the tombstone, the ping comes back', { timeout: 180000 }, async (t) => {
    const row = await deleteBeforePing(t, { patches: { b: [['db.addPingTombstone(deleteLocalWave.id, deletePingId, sourceNode.nodeName);', 'void 0;']] } });
    assert.equal(row?.deleted, 0, JSON.stringify(row));
  });

  async function editBeforePing(t, opts) {
    const L = await two(t, opts);
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const n = L.link('a', 'b').inbox('new_ping').length;
    L.link('a', 'b').set('slow:4000');
    const id = await post(L, 'a', 'alice', w.id, 'first draft');
    await arrived(L, 'a', 'b', 'new_ping', n + 1);
    L.link('a', 'b').set('pass');
    await edit(L, 'a', 'alice', id, 'second draft');
    await answered(L, 'a', 'b', 'ping_edited', 1);
    const first = L.link('a', 'b').inbox('ping_edited')[0].status;
    await answered(L, 'a', 'b', 'new_ping', n + 1);
    await passTime(L, [6, 16, 26]);
    return { first, row: remote(L, 'b', id) };
  }
  test('[3B S4] an edit that arrives before its ping is applied once the ping is there', { timeout: 180000 }, async (t) => {
    const { first, row } = await editBeforePing(t);
    assert.ok(row?.content.includes('second'), `b shows: ${JSON.stringify(row)}`);
    assert.equal(first, 409, 'the early edit is answered "not yet"');
  });
  cf('[3B S4] counterfactual: acknowledging the early edit loses it', { timeout: 180000 }, async (t) => {
    const { row } = await editBeforePing(t, { patches: { b: [["throw new FederationNotYet('the ping is not here yet');", 'break;']] } });
    assert.ok(row?.content.includes('first'), JSON.stringify(row));
  });

  // ------------------------------------------------- S5: versions decide

  async function olderEditLast(t, opts) {
    const L = await two(t, opts);
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const id = await post(L, 'a', 'alice', w.id, 'version one');
    await arrive(L, () => remote(L, 'b', id), 'the ping on b');
    L.link('a', 'b').set('slow:4000');
    await edit(L, 'a', 'alice', id, 'version two');
    await arrived(L, 'a', 'b', 'ping_edited', 1);
    L.link('a', 'b').set('pass');
    await edit(L, 'a', 'alice', id, 'version three');
    await answered(L, 'a', 'b', 'ping_edited', 2);
    await answered(L, 'a', 'b', 'ping_edited', 1);
    await tick(L);
    return remote(L, 'b', id).content;
  }
  test('[3B S5] an older edit arriving after a newer one does not replace it', { timeout: 180000 }, async (t) => {
    const content = await olderEditLast(t);
    assert.ok(content.includes('three'), `b shows: ${content}`);
  });
  cf('[3B S5] counterfactual: without the version rule, the older edit wins', { timeout: 180000 }, async (t) => {
    const content = await olderEditLast(t, { filePatches: { b: { 'database-sqlite.js': [[
      '&& (held.deleted || !remotePingIsNewer(held, { version: ver, editedAt }))) {', '&& held.deleted) {']] } } });
    assert.ok(content.includes('two'), content);
  });

  // ------------------------------------------------- S6: removed stays removed

  // Since v2.185.8 only someone listed is heard, and nobody is listed by
  // posting, which refuses these too. Out of the way, to test the removal record.
  const ANYONE_POSTS = [
    ['if (isOriginServer && !remoteAuthorListed(', 'if (false && isOriginServer && !remoteAuthorListed('],
    ["            && (localWave.federationAudience === 'everyone' || db.getWaveRemoteMember(localWave.id, sourceNode.nodeName, author.handle))) {", '            ) {'],
  ];

  async function lateRemovedPost(t, opts) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    await L.waitFor(() => L.sql('a', 'SELECT handle FROM wave_remote_members WHERE wave_id = ?', w.id).length === 2, 'both listed on a');
    L.link('b', 'a').set('down');
    await post(L, 'b', 'bob', w.copies.b, 'bob, late');
    await arrived(L, 'b', 'a', 'new_ping', 1);
    const r = await L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(L.sql('a', 'SELECT handle FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob').length, 0, 'removed');
    L.link('b', 'a').set('pass');
    await passTime(L, [6, 16, 26]);
    await L.waitFor(() => L.link('b', 'a').inbox('new_ping').some(e => e.status === 200), 'the late post delivered and answered');
    return {
      L, w,
      listed: L.sql('a', 'SELECT handle FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob').length > 0,
      shown: L.sql('a', "SELECT id FROM remote_pings WHERE content LIKE '%bob, late%' AND deleted = 0").length > 0,
    };
  }
  test('[3B S6] a post that arrives after its author was removed does not put them back', { timeout: 240000 }, async (t) => {
    const { L, w, listed, shown } = await lateRemovedPost(t);
    assert.equal(listed, false, 'bob was put back in the wave by his own late post');
    assert.equal(shown, false, 'the late post is shown');
    // Invited again and accepted, he is back, and his posts arrive.
    await inviteAndAccept(L, { origin: 'a', owner: 'alice', waveId: w.id, title: w.title, node: 'b', handle: 'bob' });
    await L.waitFor(() => L.sql('a', 'SELECT handle FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob').length === 1, 'bob listed again');
    const copy = L.sql('b', 'SELECT id FROM waves WHERE title = ?', w.title)[0].id;
    const id = await post(L, 'b', 'bob', copy, 'bob, welcome back');
    await arrive(L, () => remote(L, 'a', id), 'his new post on a');
  });
  cf('[3B S6] counterfactual: without the removal record, the late post puts him back', { timeout: 240000 }, async (t) => {
    const { listed } = await lateRemovedPost(t, { patches: { a: [[
      'if (isOriginServer && db.isWaveRemoteMemberRemoved(',
      'if (false && isOriginServer && db.isWaveRemoteMemberRemoved('], ...ANYONE_POSTS] } });
    assert.equal(listed, true);
  });

  // ------------------------------------------------- S7: a late "left"

  async function lateLeft(t, opts) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    // b's "bob left" fails on a once, and is retried later.
    L.fault('a', 'removeWaveRemoteMember');
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.ok(left.status < 300, JSON.stringify(left.body));
    await answered(L, 'b', 'a', 'wave_member_left', 1);
    // Meanwhile bea is invited and accepts.
    await inviteAndAccept(L, { origin: 'a', owner: 'alice', waveId: w.id, title: w.title, node: 'b', handle: 'bea' });
    await L.waitFor(() => L.sql('a', 'SELECT handle FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bea').length === 1, 'bea listed');
    await passTime(L, [6, 16, 26]);
    await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'the late report applied');
    return L.sql('a', 'SELECT node_name FROM wave_federation WHERE wave_id = ?', w.id).map(r => r.node_name);
  }
  test('[3B S7] a late report that the last person left does not drop a server someone else joined from', { timeout: 240000 }, async (t) => {
    const servers = await lateLeft(t);
    assert.ok(servers.includes('b.example'), `b dropped from the wave while bea is in it: ${JSON.stringify(servers)}`);
  });
  cf('[3B S7] counterfactual: trusting "nobody left" drops the server', { timeout: 240000 }, async (t) => {
    const servers = await lateLeft(t, { patches: { a: [['  if (db.listWaveRemoteMembers(wave.id).some(m => m.node_name === nodeName)) return;\n', '']] } });
    assert.ok(!servers.includes('b.example'), JSON.stringify(servers));
  });

  // ------------------------------------------------- S8: wave_servers order

  async function lateServerList(t, opts = {}) {
    const L = await three(t, { ...opts, extra: { a: LAB_IPC } });
    const w = await sharedThree(L);
    for (const [n, id] of [['a', w.id], ['b', w.copies.b], ['c', w.copies.c]]) L.sql(n, 'UPDATE waves SET encrypted = 1 WHERE id = ?', id);
    // The list with c, failing on b once.
    L.fault('b', 'setFederatedWaveServers');
    const k = L.link('a', 'b').inbox('wave_servers').length;
    L.nodes.a.child.send({ labAnnounce: w.id });
    await answered(L, 'a', 'b', 'wave_servers', k + 1);
    // carol leaves: c is out of the wave; the list without c reaches b.
    const left = await L.api('c', 'DELETE', `/api/waves/${w.copies.c}/participants/u-carol-c`, { as: 'carol' });
    assert.ok(left.status < 300, JSON.stringify(left.body));
    await L.waitFor(() => !L.sql('a', 'SELECT node_name FROM wave_federation WHERE wave_id = ?', w.id).some(r => r.node_name === 'c.example'), 'c out on a');
    // The failure held b's other messages for a while (3A); a minute lets the
    // newer list go, while the older one waits for its 5-minute retry.
    await passTime(L, [1]);
    await L.waitFor(() => {
      const s = L.sql('b', 'SELECT node_name FROM federated_wave_servers WHERE wave_id = ?', w.copies.b).map(r => r.node_name);
      return s.length > 0 && !s.includes('c.example');
    }, 'the newer list on b');
    // The older list is retried, and arrives last.
    await passTime(L, [6, 16, 26]);
    await L.waitFor(() => L.link('a', 'b').inbox('wave_servers').slice(k).filter(e => e.status === 200).length >= 2, 'the older list retried');
    return L.sql('b', 'SELECT node_name FROM federated_wave_servers WHERE wave_id = ?', w.copies.b).map(r => r.node_name);
  }
  test('[3B S8] an older list of a wave\'s servers arriving late does not replace a newer one', { timeout: 240000 }, async (t) => {
    const s = await lateServerList(t);
    assert.ok(!s.includes('c.example'), `b counts c in the wave again: ${JSON.stringify(s)}`);
  });
  cf('[3B S8] counterfactual: without the numbers, the late list puts c back', { timeout: 240000 }, async (t) => {
    const s = await lateServerList(t, { filePatches: { b: { 'database-sqlite.js': [['      if (!this.takeWaveServersSeq(waveId, seq)) return false;\n', '']] } } });
    assert.ok(s.includes('c.example'), JSON.stringify(s));
  });
  // ------------------------------------------------- review 3B (2026-12-11)

  // Finding 1: an early delete counts only from a server that may delete the
  // ping. c's delete of bob's ping, before bob's ping reaches a, must not
  // keep bob's ping from a and the other copies, nor settle bob's own edit
  // that also comes first.
  async function foreignEarlyDelete(t, opts = {}) {
    const L = await three(t, { ...opts, extra: { c: LAB_IPC } });
    const w = await sharedThree(L);
    L.fault('a', 'cacheRemotePing'); // bob's ping fails on a once: retried in 5 minutes
    const id = await post(L, 'b', 'bob', w.copies.b, 'bob, on his way');
    await answered(L, 'b', 'a', 'new_ping', 1);
    L.nodes.c.child.send({ labSend: { to: 'a.example', type: 'ping_deleted', payload: { pingId: id, originWaveId: w.id } } });
    await L.waitFor(() => L.link('c', 'a').inbox('ping_deleted').some(e => e.status !== null), 'c\'s early delete answered');
    await edit(L, 'b', 'bob', id, 'bob, arrived');
    await passTime(L, [1]);
    await answered(L, 'b', 'a', 'ping_edited', 1);
    const bEdit = L.link('b', 'a').inbox('ping_edited')[0].status;
    assert.equal(remote(L, 'a', id), null, 'the ping had not arrived yet');
    await passTime(L, [6, 6, 16]);
    await arrive(L, () => remote(L, 'a', id), 'bob\'s ping on a');
    await tick(L);
    return { L, id, bEdit, onA: remote(L, 'a', id) };
  }
  test('[3B review] another server\'s early delete does not keep a traveller\'s ping away', { timeout: 300000 }, async (t) => {
    const { L, id, bEdit, onA } = await foreignEarlyDelete(t);
    assert.equal(bEdit, 409, 'bob\'s early edit waits ("not yet"), not settled by c\'s tombstone');
    assert.equal(onA.deleted, 0, `bob's ping arrived deleted on a: ${JSON.stringify(onA)}`);
    await arrive(L, () => remote(L, 'a', id)?.content.includes('arrived'), 'bob\'s edit applied on a');
    await arrive(L, () => remote(L, 'c', id)?.content.includes('arrived'), 'bob\'s ping and edit on c');
  });
  cf('[3B review] counterfactual: a tombstone from any server keeps the ping away', { timeout: 300000 }, async (t) => {
    const { onA } = await foreignEarlyDelete(t, { filePatches: { a: { 'database-sqlite.js': [[
      'AND ((w.origin_node IS NOT NULL AND t.sender_node = w.origin_node) OR t.sender_node = ?)', 'AND (? IS NOT NULL)']] } } });
    assert.equal(onA.deleted, 1, JSON.stringify(onA));
  });

  // Finding 2: removal holds for an author the post can't name, or names
  // under another handle.
  async function removedUnnamed(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, extra: { b: LAB_IPC }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const r = await L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const at = new Date().toISOString();
    // Unnamed (no handle, no server: the ping's own authorId), no author at
    // all, and bob's id under another handle.
    for (const [pid, author] of [
      ['lab-noname-1', { id: 'u-bob-b' }],
      ['lab-noauthor-1', null],
      ['lab-rename-1', { id: 'u-bob-b', handle: 'bobby', nodeName: 'b.example' }],
    ]) L.nodes.b.child.send({ labSend: { to: 'a.example', type: 'new_ping', payload: { ping: { id: pid, authorId: 'u-bob-b', content: `as ${pid}`, createdAt: at }, originWaveId: w.id, author } } });
    await L.waitFor(() => L.link('b', 'a').inbox('new_ping').filter(e => e.status !== null).length >= 3, 'all three answered');
    await tick(L);
    return {
      stored: L.sql('a', "SELECT id FROM remote_pings WHERE id IN ('lab-noname-1', 'lab-noauthor-1', 'lab-rename-1') AND deleted = 0").map(x => x.id),
      receipts: L.sql('a', "SELECT status, last_error FROM federation_inbox_receipts WHERE source_node = 'b.example' AND envelope_id LIKE 'lab-%'"),
    };
  }
  test('[3B review] a removed traveller is not back by a post without a handle, or under another', { timeout: 240000 }, async (t) => {
    const { stored, receipts } = await removedUnnamed(t);
    assert.deepEqual(stored, [], 'a post by someone removed was taken');
    assert.equal(receipts.length, 3);
    assert.ok(receipts.every(x => x.status === 'rejected'), JSON.stringify(receipts));
  });
  cf('[3B review] counterfactual: by handle alone, the unnamed and renamed posts are taken', { timeout: 240000 }, async (t) => {
    const { stored } = await removedUnnamed(t, {
      patches: { a: [["if (isOriginServer && (typeof author?.handle !== 'string'", "if (false && isOriginServer && (typeof author?.handle !== 'string'"], ANYONE_POSTS[0]] },
      filePatches: { a: { 'database-sqlite.js': [['AND (handle = ? OR (remote_user_id IS NOT NULL AND remote_user_id = ?))`)\n      .get(', 'AND (handle = ? OR ? IS NULL)`)\n      .get(']] } },
    });
    // Without an author at all the old code fails (and retries) rather than
    // storing it; the two that name bob badly are taken.
    assert.deepEqual([...stored].sort(), ['lab-noname-1', 'lab-rename-1'], JSON.stringify(stored));
  });

  // On the wave's server: a leave ends the membership listed only if it was
  // made before the leave, by number (review 3B round 11).
  const LEAVE_CHECK = 'if (member?.membership_id && !(through && member.membership_number <= through)) {';

  // Finding 3: a leave from an earlier membership, arriving after the person
  // was removed, invited again and accepted, leaves the new one alone.
  async function staleLeave(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const first = member()?.membership_id;
    // bob leaves; the notice fails on a once, and is retried in 5 minutes.
    L.fault('a', 'getWaveRemoteMember');
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.ok(left.status < 300, JSON.stringify(left.body));
    await answered(L, 'b', 'a', 'wave_member_left', 1);
    assert.ok(member(), 'still listed: the leave has not been taken yet');
    // Meanwhile the owner removes him, invites him again, and he accepts.
    const r = await L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await inviteAndAccept(L, { origin: 'a', owner: 'alice', waveId: w.id, title: w.title, node: 'b', handle: 'bob' });
    const second = member()?.membership_id;
    assert.ok(first && second && first !== second, `two memberships: ${first} ${second}`);
    // The old leave arrives last.
    await passTime(L, [6, 16, 26]);
    await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'the old leave taken');
    await tick(L);
    return {
      listed: !!member(),
      removed: L.sql('a', 'SELECT 1 FROM wave_remote_member_removals WHERE wave_id = ? AND handle = ?', w.id, 'bob').length > 0,
    };
  }
  test('[3B review] a late leave from an earlier membership does not end the new one', { timeout: 300000 }, async (t) => {
    const { listed, removed } = await staleLeave(t);
    assert.equal(listed, true, 'bob removed by his own old leave');
    assert.equal(removed, false, 'a removal recorded for a membership that stands');
  });
  cf('[3B review] counterfactual: without the membership number, the old leave ends the new membership', { timeout: 300000 }, async (t) => {
    const { listed } = await staleLeave(t, { patches: { a: [[LEAVE_CHECK, 'if (false) {']] } });
    assert.equal(listed, false);
  });

  // Round 2: across the upgrade. A leave queued by a server before 3B has no
  // membership id; arriving after the person accepted again through the
  // upgraded server, it must not end that numbered membership. A leave from
  // a server that never sends ids still ends one it made.
  async function unnumberedLeave(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, extra: { b: LAB_IPC }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    assert.ok(member()?.membership_id, 'an upgraded server\'s acceptance is numbered');
    // The leave as a v2.183.0 server queued it: { originWaveId, handle, remaining }.
    L.nodes.b.child.send({ labSend: { to: 'a.example', type: 'wave_member_left', payload: { originWaveId: w.id, handle: 'bob', remaining: 1 } } });
    await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'the old leave taken');
    await tick(L);
    return {
      listed: !!member(),
      removed: L.sql('a', 'SELECT 1 FROM wave_remote_member_removals WHERE wave_id = ? AND handle = ?', w.id, 'bob').length > 0,
    };
  }
  test('[3B review r2] a leave queued before the upgrade does not end a membership accepted after it', { timeout: 240000 }, async (t) => {
    const { listed, removed } = await unnumberedLeave(t);
    assert.equal(listed, true, 'bob removed by a leave without an id');
    assert.equal(removed, false);
  });
  cf('[3B review r2] counterfactual: taking a leave without an id as legacy ends the new membership', { timeout: 240000 }, async (t) => {
    const { listed } = await unnumberedLeave(t, { patches: { a: [[LEAVE_CHECK,
      'if (member?.membership_id && through && !(member.membership_number <= through)) {']] } });
    assert.equal(listed, false);
  });

  // b as a server before 3B: its acceptances name no membership and no
  // invitation, and its leaves carry no number.
  const OLD_COPY = { b: [
    ['        ...(idSent ? { membershipId: idSent, membershipNumber: numberSent } : {}),\n', ''],
    ['        ...(invitationId ? { invitationId } : {}) });', '        });'],
    ['remaining, ...(isMembershipNumber(membershipsThrough) ? { membershipsThrough } : {}) });', 'remaining });'],
  ] };
  async function oldPeerLeave(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts,
      patches: { ...OLD_COPY, ...(opts.patches || {}) } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const numbered = !!member()?.membership_id;
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.ok(left.status < 300, JSON.stringify(left.body));
    await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'the leave taken');
    await tick(L);
    return { numbered, listed: !!member() };
  }
  test('[3B review r2] a server that sends no membership ids still ends its people\'s memberships by leaving', { timeout: 240000 }, async (t) => {
    const { numbered, listed } = await oldPeerLeave(t);
    assert.equal(numbered, false, 'not numbered for a server that won\'t send the id back');
    assert.equal(listed, false, 'bob\'s leave from an older server was not taken');
  });
  cf('[3B review r2] counterfactual: numbering every acceptance strands an older server\'s leaves', { timeout: 240000 }, async (t) => {
    const { listed } = await oldPeerLeave(t, { patches: { a: [
      ['req.body.accepted === true && isMembershipNumber(req.body.membershipNumber) ? req.body.membershipNumber : null;',
        'req.body.accepted === true ? (isMembershipNumber(req.body.membershipNumber) ? req.body.membershipNumber : Date.now()) : null;'],
      ['membershipNumber && isMembershipIdShape(req.body.membershipId) ? req.body.membershipId : null;', 'membershipNumber ? (isMembershipIdShape(req.body.membershipId) ? req.body.membershipId : uuidv4()) : null;']] } });
    assert.equal(listed, true);
  });

  // Round 3: an acceptance the copy answers on its own (an invitation for
  // someone already in the copy, here after the wave's server lost track of
  // him). Since round 4 the copy names it before it answers; since round 11
  // with a number made there, so his later leave, "up to now", ends it.
  const LEAVE_THROUGH = 'tellOriginMemberLeft(wave, me?.handle, left, through);';
  // Round 12: a leave that falls short of the membership a lists is answered
  // with its number, and b leaves again above it. Counterfactuals of a short
  // leave turn that off, or it would make up for what they break.
  const FLOOR_NOTICE = 'if (through && isMembershipNumber(member.membership_number) && through < member.membership_number) tellCopyMembershipFloor(';
  // What b knows a took: the number of an answer that came back.
  const LEAVE_ACCEPTED = 'tellOriginMemberLeft(wave, me?.handle, left, db.federatedMembershipState(wave.originNode, wave.originWaveId, userId).accepted_number);';
  async function autoAccepted(t, opts = {}, { link = null, beforeLeave = null, offList = false } = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id, membership_number FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const made = () => L.sql('b', 'SELECT last_number FROM federated_membership_state WHERE origin_wave_id = ? AND user_id = ?', w.id, 'u-bob-b')[0]?.last_number || 0;
    const before = member()?.membership_id;
    // The two servers disagree: a no longer lists bob; b still has him.
    L.sql('a', 'DELETE FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob');
    // Round 5: further, a has dropped b from the wave (as after removing
    // everyone of b, whose notice b hasn't had).
    if (offList) {
      L.sql('a', 'DELETE FROM wave_remote_members WHERE wave_id = ? AND node_name = ?', w.id, 'b.example');
      L.sql('a', 'DELETE FROM wave_federation WHERE wave_id = ? AND node_name = ?', w.id, 'b.example');
    }
    // Only the answer to this invitation (the setup accepted two before).
    const allAnswers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const earlier = allAnswers().length;
    const answers = () => allAnswers().slice(earlier);
    if (link) L.link('b', 'a').set(link);
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    let now = null;
    let keptIt = null;
    if (beforeLeave) {
      await beforeLeave(L, answers);
    } else {
      // b answers on its own: he is already in its copy.
      await L.waitFor(() => member()?.membership_id && member().membership_id !== before, 'bob listed again on a, with a new id');
      now = member().membership_number;
      keptIt = made() >= now;
      L.link('b', 'a').set('pass');
    }
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.ok(left.status < 300, JSON.stringify(left.body));
    await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'his leave taken');
    // Every answer on its way has arrived.
    await L.waitFor(() => answers().length && answers().every(e => e.status !== null), 'the answers settled', 20000);
    await tick(L);
    return { L, w, now, keptIt, answers: answers().map(e => e.status), listed: !!member(),
      bInWave: L.sql('a', 'SELECT 1 FROM wave_federation WHERE wave_id = ? AND node_name = ?', w.id, 'b.example').length > 0 };
  }
  test('[3B review r3] a membership accepted on its own by the copy ends when the person leaves', { timeout: 240000 }, async (t) => {
    const { keptIt, listed } = await autoAccepted(t);
    assert.equal(keptIt, true, 'b did not count the number it sent');
    assert.equal(listed, false, 'bob is still listed on a after leaving');
  });
  cf('[3B review r3] counterfactual: a leave that carries no number strands the membership', { timeout: 240000 }, async (t) => {
    const { listed } = await autoAccepted(t, { patches: { b: [[LEAVE_THROUGH, 'tellOriginMemberLeft(wave, me?.handle, left, null);']] } });
    assert.equal(listed, true, 'the leave was taken although it carried no number');
  });

  // Round 4: the wave's server commits the acceptance, and its answer is
  // lost on the way back. b kept the id before asking, so bob's leave still
  // names it.
  test('[3B review r4] an automatic acceptance whose answer is lost still ends when the person leaves', { timeout: 240000 }, async (t) => {
    const { keptIt, listed, answers } = await autoAccepted(t, {}, { link: 'ambiguous' });
    assert.ok(answers.every(s => String(s).startsWith('lost(')), `the answer was lost: ${JSON.stringify(answers)}`);
    assert.equal(keptIt, true);
    assert.equal(listed, false, 'bob is still listed on a after leaving');
  });
  cf('[3B review r4] counterfactual: a leave up to what b knows was accepted misses the one whose answer was lost', { timeout: 240000 }, async (t) => {
    const { listed, answers } = await autoAccepted(t, { patches: { b: [[LEAVE_THROUGH, LEAVE_ACCEPTED]], a: [[FLOOR_NOTICE, 'if (false) tellCopyMembershipFloor(']] } }, { link: 'ambiguous' });
    assert.ok(answers.every(s => String(s).startsWith('lost(')), JSON.stringify(answers));
    assert.equal(listed, true);
  });

  // Round 4: bob leaves while b's automatic acceptance is still on its way,
  // and his leave reaches a first. The acceptance it preceded arrives after
  // and lists nobody.
  const leaveFirst = (L, answers) => L.waitFor(() => answers().length && answers().every(e => e.status === null), 'b\'s answer on its way')
    .then(() => L.link('b', 'a').set('pass'));
  test('[3B review r4] a leave that overtakes the acceptance it followed is not undone by it', { timeout: 240000 }, async (t) => {
    const { L, w, listed, answers } = await autoAccepted(t, {}, { link: 'slow:8000', beforeLeave: leaveFirst });
    assert.deepEqual(answers, [404], 'the late acceptance was answered as used up');
    assert.equal(listed, false, 'the late acceptance listed bob again after his leave');
    assert.equal(L.sql('a', 'SELECT 1 FROM remote_wave_invitations WHERE wave_id = ?', w.id).length, 0, 'the invitation was used up');
  });
  cf('[3B review r4] counterfactual: without the ended ids, the late acceptance lists him again', { timeout: 240000 }, async (t) => {
    const { listed, answers } = await autoAccepted(t, { patches: { a: [[
      "    if (membershipId && membershipNumber <= db.waveRemoteMembershipFloor(wave.id, sourceNode.nodeName, handle)) return 'ended';\n", '']] } },
    { link: 'slow:8000', beforeLeave: leaveFirst });
    assert.deepEqual(answers, [200]);
    assert.equal(listed, true);
  });

  // Round 5: the same, from a server a has already dropped from the wave.
  // Its leave still ends the acceptance it overtook.
  test('[3B review r5] a leave from a server off the wave\'s list still ends the acceptance it overtook', { timeout: 240000 }, async (t) => {
    const { listed, answers, bInWave } = await autoAccepted(t, {}, { link: 'slow:8000', beforeLeave: leaveFirst, offList: true });
    assert.deepEqual(answers, [404], 'the late acceptance was answered as used up');
    assert.equal(listed, false, 'the late acceptance listed bob again after his leave');
    assert.equal(bInWave, false, 'b was put back in the wave');
  });
  cf('[3B review r5] counterfactual: refusing that leave outright lets the acceptance bring him back', { timeout: 240000 }, async (t) => {
    const { listed, answers, bInWave } = await autoAccepted(t, { patches: { a: [[
      'if (through && db.findRemoteWaveInvitation(ours.id, sourceNode.nodeName, handle)) {', 'if (false) {']] } },
    { link: 'slow:8000', beforeLeave: leaveFirst, offList: true });
    assert.deepEqual(answers, [200]);
    assert.equal(listed, true);
    assert.equal(bInWave, true);
  });

  // Round 5: an acceptance answers only the invitation it was for. bob
  // accepts; while his answer is on its way alice withdraws that invitation
  // and asks him again. The late answer must not use up the new one.
  async function replacedInvitation(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const pending = () => L.sql('a', 'SELECT id FROM remote_wave_invitations WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0]?.id || null;
    const asked = () => L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    const bobsInvitation = async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0];
    assert.ok((await asked()).status < 300);
    const inv = await L.waitFor(bobsInvitation, 'bob invited');
    const first = pending();
    const allAnswers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const earlier = allAnswers().length;
    L.link('b', 'a').set('slow:8000');
    const accepting = L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    await L.waitFor(() => allAnswers().length > earlier, 'bob\'s answer on its way');
    L.link('b', 'a').set('pass');
    const w1 = await L.api('a', 'DELETE', `/api/wave-invitations/${first}`, { as: 'alice' });
    assert.equal(w1.status, 200, JSON.stringify(w1.body));
    assert.ok((await asked()).status < 300);
    const second = pending();
    assert.ok(second && second !== first, `a new invitation: ${first} ${second}`);
    await L.waitFor(() => L.sql('b', 'SELECT 1 FROM federated_wave_invitations WHERE origin_invitation_id = ?', second).length, 'b holding the new invitation');
    const late = await accepting;
    await tick(L);
    const out = { late: late.status, listed: !!member(), stillPending: pending() === second };
    // The new invitation is bob's to answer, and accepting it works.
    if (out.stillPending) {
      const again = await bobsInvitation();
      const acc = await L.api('b', 'POST', `/api/wave-invitations/${again.id}/accept`, { as: 'bob' });
      out.newAccepted = acc.status;
      out.listedAfter = !!member();
    }
    return out;
  }
  test('[3B review r5] a late acceptance does not answer the invitation that replaced it', { timeout: 240000 }, async (t) => {
    const x = await replacedInvitation(t);
    assert.equal(x.late, 410, JSON.stringify(x));
    assert.equal(x.listed, false, 'bob listed by an answer to the withdrawn invitation');
    assert.equal(x.stillPending, true, 'the new invitation was used up');
    assert.equal(x.newAccepted, 200, JSON.stringify(x));
    assert.equal(x.listedAfter, true);
  });
  cf('[3B review r5] counterfactual: matched by person alone, the late answer takes the new invitation', { timeout: 240000 }, async (t) => {
    const x = await replacedInvitation(t, { patches: { a: [[
      'if (!invitationId) return db.findRemoteWaveInvitation(', 'if (true) return db.findRemoteWaveInvitation(']] } });
    assert.equal(x.late, 200, JSON.stringify(x));
    assert.equal(x.listed, true);
    assert.equal(x.stillPending, false);
  });

  // Round 6: an older invitation delivered late. alice asks bob, withdraws
  // it and asks again; then the first one arrives once more (a retry the
  // outbox held). b must keep the new question, which bob can accept. And a
  // withdrawal that arrives before its invitation keeps it from being put.
  const ADMIT_LINE = 'if (!db.admitFederatedInvitation(sourceNode.nodeName, String(wave.id).slice(0, 200), invitedUser.id, invitationId, invitationSeq)) {';
  async function lateInvitation(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea', 'cy'] }, extra: { a: LAB_IPC }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const pending = () => L.sql('a', 'SELECT id, seq FROM remote_wave_invitations WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const held = () => L.sql('b', "SELECT origin_invitation_id FROM federated_wave_invitations WHERE invited_user_id = 'u-bob-b'").map(r => r.origin_invitation_id);
    const asked = () => L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    const invite = (invitationId, invitationSeq) => ({ to: 'b.example', type: 'wave_invite', payload: {
      wave: { id: w.id, title: w.title }, participants: [], invitedUserHandle: 'bob',
      invitedBy: { id: 'u-alice-a', handle: 'alice' }, invitationId, invitationSeq } });
    const sent = () => L.link('a', 'b').inbox().filter(e => e.status === 200).length;
    const deliver = async (msg) => {
      const before = sent();
      L.nodes.a.child.send({ labSend: msg });
      await L.waitFor(() => sent() > before, `${msg.type} delivered`);
      await tick(L);
    };
    assert.ok((await asked()).status < 300);
    await L.waitFor(() => held().length === 1, 'bob invited');
    const first = pending();
    assert.ok(first?.seq > 0, `numbered: ${JSON.stringify(first)}`);
    const w1 = await L.api('a', 'DELETE', `/api/wave-invitations/${first.id}`, { as: 'alice' });
    assert.equal(w1.status, 200, JSON.stringify(w1.body));
    await L.waitFor(() => held().length === 0, 'the withdrawal taken');
    assert.ok((await asked()).status < 300);
    const second = pending();
    assert.ok(second && second.id !== first.id && second.seq > first.seq, JSON.stringify({ first, second }));
    await L.waitFor(() => held().includes(second.id), 'b holding the new invitation');
    // The first invitation, once more.
    await deliver(invite(first.id, first.seq));
    const heldAfterLate = held();
    const bobs = ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || []);
    const acc = bobs[0] ? await L.api('b', 'POST', `/api/wave-invitations/${bobs[0].id}/accept`, { as: 'bob' }) : null;
    await tick(L);
    const out = { heldAfterLate, accepted: acc?.status ?? null, listed: !!member(), pendingAfter: pending()?.id || null,
      heldAfter: held(), second: second.id, first: first.id };
    // A withdrawal ahead of its invitation (cy is not in the wave, so would be asked).
    const ahead = `rinv-lab-ahead-${Date.now()}`;
    await deliver({ to: 'b.example', type: 'wave_invite_withdrawn', payload: { originWaveId: w.id, handle: 'cy', invitationId: ahead, invitationSeq: second.seq + 5 } });
    await deliver({ to: 'b.example', type: 'wave_invite', payload: { ...invite(ahead, second.seq + 5).payload, invitedUserHandle: 'cy' } });
    out.cyAsked = L.sql('b', "SELECT 1 FROM federated_wave_invitations WHERE invited_user_id = 'u-cy-b'").length > 0;
    return out;
  }
  test('[3B review r6] an older invitation delivered late does not replace the one that followed it', { timeout: 240000 }, async (t) => {
    const x = await lateInvitation(t);
    assert.deepEqual(x.heldAfterLate, [x.second], `b swapped in the late invitation: ${JSON.stringify(x)}`);
    assert.equal(x.accepted, 200, JSON.stringify(x));
    assert.equal(x.listed, true, 'bob not listed after accepting the current invitation');
    assert.equal(x.pendingAfter, null, 'the new invitation is still pending on a');
    assert.deepEqual(x.heldAfter, []);
    assert.equal(x.cyAsked, false, 'an invitation withdrawn before it arrived was put to cy');
  });
  cf('[3B review r6] counterfactual: without the numbers, the late invitation replaces the new one and strands it', { timeout: 240000 }, async (t) => {
    const x = await lateInvitation(t, { patches: { b: [[ADMIT_LINE, 'if (false) {']] } });
    assert.deepEqual(x.heldAfterLate, [x.first], JSON.stringify(x));
    assert.equal(x.accepted, 410, JSON.stringify(x));
    assert.equal(x.listed, false);
    assert.equal(x.pendingAfter, x.second, 'the new invitation was answered');
    assert.deepEqual(x.heldAfter, [], 'b dropped its only question while a still asks');
    assert.equal(x.cyAsked, true);
  });

  // Round 6: an acceptance whose successful answer is held. a commits it;
  // meanwhile alice removes bob and asks him again, and b takes both. The
  // late answer must neither put bob in b's copy nor drop the new question.
  const REMOVED_CHECK = 'if (membership && membership.number <= db.federatedMembershipState(originNode.nodeName, invitation.origin_wave_id, user.id).removed_through) {';
  const KEEP_RENEWED = 'if (held && (held.origin_invitation_id || null) === sentInvitationId) db.deleteFederatedWaveInvitation(invitation.id);';
  async function lateSuccess(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const pending = () => L.sql('a', 'SELECT id FROM remote_wave_invitations WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0]?.id || null;
    const held = () => L.sql('b', "SELECT origin_invitation_id FROM federated_wave_invitations WHERE invited_user_id = 'u-bob-b'").map(r => r.origin_invitation_id);
    const asked = () => L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    const bobsInvitation = async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0];
    assert.ok((await asked()).status < 300);
    const inv = await L.waitFor(bobsInvitation, 'bob invited');
    const first = pending();
    const allAnswers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const earlier = allAnswers().length;
    L.link('b', 'a').set('late:10000');
    const accepting = L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    await L.waitFor(() => allAnswers().length > earlier && allAnswers().at(-1).status === 200, 'a committed bob\'s acceptance');
    L.link('b', 'a').set('pass');
    assert.ok(member()?.membership_id, 'bob listed on a');
    // Meanwhile: removed, and asked again.
    const r = await L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok((await asked()).status < 300);
    const second = pending();
    assert.ok(second && second !== first, `a new invitation: ${first} ${second}`);
    await L.waitFor(() => held().includes(second), 'b holding the new invitation');
    const answeredEarly = allAnswers().at(-1).answeredAt;
    const late = await accepting;
    await tick(L);
    const bobsWaves = ((await L.api('b', 'GET', '/api/waves', { as: 'bob' })).body || []);
    const list = Array.isArray(bobsWaves) ? bobsWaves : (bobsWaves.waves || []);
    const out = { answeredEarly, late: late.status, code: late.body?.code, bobInCopy: list.some(x => x.id === w.copies.b),
      heldAfter: held(), second, pendingOnA: pending(), listed: !!member() };
    if (out.heldAfter.includes(second)) {
      const again = await bobsInvitation();
      const acc = await L.api('b', 'POST', `/api/wave-invitations/${again.id}/accept`, { as: 'bob' });
      out.newAccepted = acc.status;
      out.listedAfter = !!member();
      const after = ((await L.api('b', 'GET', '/api/waves', { as: 'bob' })).body || []);
      out.bobInCopyAfter = (Array.isArray(after) ? after : (after.waves || [])).some(x => x.id === w.copies.b);
    }
    return out;
  }
  test('[3B review r6] an acceptance answered after its membership was removed changes nothing, and keeps the new invitation', { timeout: 240000 }, async (t) => {
    const x = await lateSuccess(t);
    assert.equal(x.answeredEarly, null, 'the answer was not held until after the removal and new invitation');
    assert.equal(x.late, 410, JSON.stringify(x));
    assert.equal(x.bobInCopy, false, 'the late answer put bob in b\'s copy after a removed him');
    assert.deepEqual(x.heldAfter, [x.second], 'the late answer dropped the new invitation');
    assert.equal(x.pendingOnA, x.second);
    assert.equal(x.listed, false);
    assert.equal(x.newAccepted, 200, JSON.stringify(x));
    assert.equal(x.listedAfter, true);
    assert.equal(x.bobInCopyAfter, true);
  });
  cf('[3B review r6] counterfactual: without the removal record, the late answer puts him in the copy', { timeout: 240000 }, async (t) => {
    const x = await lateSuccess(t, { patches: { b: [[REMOVED_CHECK, 'if (false) {']] } });
    assert.equal(x.late, 200, JSON.stringify(x));
    assert.equal(x.bobInCopy, true, 'bob in b\'s copy while a does not list him');
    assert.equal(x.listed, false);
  });
  cf('[3B review r6] counterfactual: dropping the answered row by its local id drops the new invitation', { timeout: 240000 }, async (t) => {
    const x = await lateSuccess(t, { patches: { b: [[KEEP_RENEWED, 'db.deleteFederatedWaveInvitation(invitation.id);']] } });
    assert.equal(x.late, 410, JSON.stringify(x));
    assert.deepEqual(x.heldAfter, [], 'the new invitation survived');
    assert.equal(x.pendingOnA, x.second, 'a still asks, and b no longer holds the question');
  });

  const inBobsWaves = async (L, copyId) => {
    const body = (await L.api('b', 'GET', '/api/waves', { as: 'bob' })).body || [];
    return (Array.isArray(body) ? body : (body.waves || [])).some(x => x.id === copyId);
  };

  // Round 7: bob is the first on b to accept, so b has no copy until the
  // answer arrives. a commits, alice removes him before the held answer
  // reaches b, and b must end that membership although no copy exists.
  const NO_COPY_LINE = "  if (!copy && !named) return { status: 404, body: { error: 'No such wave here', code: 'NO_COPY' } };";
  const RECORD_NAMED = "  if (named) {\n    db.raiseFederatedMembershipState(sourceNode.nodeName, originWaveId, user.id, 'last_number', named);";
  const LEARN_NAMED = "    db.raiseFederatedMembershipState(sourceNode.nodeName, originWaveId, user.id, 'last_number', named);\n";
  async function firstAcceptanceRemoved(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const copy = () => L.sql('b', "SELECT id FROM waves WHERE origin_node = 'a.example' AND origin_wave_id = ?", w.id)[0]?.id || null;
    const r0 = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r0.status < 300, JSON.stringify(r0.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob invited');
    const allAnswers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const earlier = allAnswers().length;
    L.link('b', 'a').set('late:10000');
    const accepting = L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    await L.waitFor(() => allAnswers().length > earlier && allAnswers().at(-1).status === 200, 'a committed bob\'s acceptance');
    L.link('b', 'a').set('pass');
    assert.ok(member()?.membership_id, 'bob listed on a');
    assert.equal(copy(), null, 'no copy on b yet');
    const removal = await L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    const answeredEarly = allAnswers().at(-1).answeredAt;
    const late = await accepting;
    await tick(L);
    const c = copy();
    return { answeredEarly, removal: removal.status, late: late.status, code: late.body?.code, copy: !!c,
      bobInCopy: c ? await inBobsWaves(L, c) : false, listed: !!member(),
      bInWave: L.sql('a', 'SELECT 1 FROM wave_federation WHERE wave_id = ? AND node_name = ?', w.id, 'b.example').length > 0 };
  }
  test('[3B review r7] removing the first on a server to accept, before its answer arrives, ends that membership there', { timeout: 240000 }, async (t) => {
    const x = await firstAcceptanceRemoved(t);
    assert.equal(x.answeredEarly, null, 'the answer was not held past the removal');
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.late, 410, JSON.stringify(x));
    assert.equal(x.copy, false, 'the late answer made a copy on b');
    assert.equal(x.listed, false);
    assert.equal(x.bInWave, false, 'b still one of the wave\'s servers with nobody there');
  });
  cf('[3B review r7] counterfactual: without a copy the removal is not recorded there, and the late answer brings him in', { timeout: 240000 }, async (t) => {
    // As in round 6: recorded only where a copy exists, and refused without one.
    const x = await firstAcceptanceRemoved(t, { patches: { b: [
      [RECORD_NAMED, RECORD_NAMED.replace('if (named)', 'if (named && copy)')],
      [NO_COPY_LINE, NO_COPY_LINE.replace('!copy && !named', '!copy')]] } });
    assert.equal(x.removal, 200, JSON.stringify(x)); // his server's refusal no longer stops it (v2.185.8)
    assert.equal(x.late, 200, JSON.stringify(x));
    assert.equal(x.bobInCopy, true);
  });

  // Round 7: a removal naming bob's membership crosses a newer acceptance
  // of his (b answers a new invitation on its own: he is in its copy). The
  // newer membership stays on both servers, and alice is told to try again.
  const SUPERSEDED_LINE = 'if (named && (state.accepted_number > named';
  const ORIGIN_SUPERSEDED = '  if (answer?.body?.superseded === true) return changed();\n';
  const ORIGIN_NAMED = '    if (member && membershipNumber && member.membership_number !== membershipNumber\n'
    + '        && !(isMembershipNumber(member.membership_number) && member.membership_number <= endedThrough)) return false;\n';
  async function crossedRemoval(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const first = member()?.membership_id;
    assert.ok(first);
    const removals = () => L.link('a', 'b').log.filter(e => e.path === '/api/federation/wave-members/remove');
    L.link('a', 'b').set('slow:8000');
    const removing = L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    await L.waitFor(() => removals().length === 1, 'the removal on its way');
    L.link('a', 'b').set('pass');
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    await L.waitFor(() => member()?.membership_id && member().membership_id !== first, 'b\'s new acceptance committed on a');
    const second = member().membership_id;
    assert.equal(removals()[0].status, null, 'the removal arrived before the new acceptance committed');
    const removal = await removing;
    await tick(L);
    return { removal: removal.status, code: removal.body?.code, listed: member()?.membership_id || null, second,
      bobInCopy: await inBobsWaves(L, w.copies.b) };
  }
  test('[3B review r7] a removal crossing a newer acceptance leaves the newer membership on both servers', { timeout: 240000 }, async (t) => {
    const x = await crossedRemoval(t);
    assert.equal(x.removal, 409, JSON.stringify(x));
    assert.equal(x.code, 'MEMBERSHIP_CHANGED');
    assert.equal(x.listed, x.second, 'the newer membership was removed on a');
    assert.equal(x.bobInCopy, true, 'bob was taken out of b\'s copy');
  });
  // Since round 11, b's answer ends every membership up to now, so without
  // the check both servers lose the newer one.
  cf('[3B review r7] counterfactual: removed by handle on b, both servers lose the newer membership', { timeout: 240000 }, async (t) => {
    const x = await crossedRemoval(t, { patches: { b: [[SUPERSEDED_LINE, 'if (named && (false']] } });
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.listed, null, 'a kept the newer membership');
    assert.equal(x.bobInCopy, false, 'b kept him');
  });
  cf('[3B review r7] counterfactual: removed by handle on a, the servers disagree', { timeout: 240000 }, async (t) => {
    const x = await crossedRemoval(t, { patches: { a: [[ORIGIN_SUPERSEDED, ''], [ORIGIN_NAMED, '']] } });
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.listed, null, 'a kept him');
    assert.equal(x.bobInCopy, true, 'b kept him while a removed him');
  });

  // Round 8: the removal reaches b and takes bob out, but its answer is
  // held. Meanwhile alice asks him again, he accepts, and a commits that.
  // The old answer must not end the newer membership on a while b keeps it.
  async function heldRemovalAnswer(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const first = member()?.membership_id;
    assert.ok(first);
    const removals = () => L.link('a', 'b').log.filter(e => e.path === '/api/federation/wave-members/remove');
    L.link('a', 'b').set('late:12000');
    const removing = L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
    await L.waitFor(() => removals().length === 1 && removals()[0].status === 200, 'b applied the removal');
    L.link('a', 'b').set('pass');
    const outOfCopy = !(await inBobsWaves(L, w.copies.b));
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob asked again');
    const acc = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
    await L.waitFor(() => member()?.membership_id && member().membership_id !== first, 'b\'s new acceptance committed on a');
    const second = member().membership_id;
    const answeredEarly = removals()[0].answeredAt;
    const removal = await removing;
    await tick(L);
    return { outOfCopy, answeredEarly, removal: removal.status, code: removal.body?.code, listed: member()?.membership_id || null, second,
      bobInCopy: await inBobsWaves(L, w.copies.b) };
  }
  test('[3B review r8] a removal answered after a newer acceptance committed leaves the newer membership on both servers', { timeout: 240000 }, async (t) => {
    const x = await heldRemovalAnswer(t);
    assert.equal(x.outOfCopy, true, 'b had not taken bob out before the answer');
    assert.equal(x.answeredEarly, null, 'the removal\'s answer was not held past the new acceptance');
    assert.equal(x.removal, 409, JSON.stringify(x));
    assert.equal(x.code, 'MEMBERSHIP_CHANGED');
    assert.equal(x.listed, x.second, 'the newer membership was removed on a');
    assert.equal(x.bobInCopy, true, 'bob not in b\'s copy');
  });
  cf('[3B review r8] counterfactual: trusting any removed answer, a ends the newer membership while b keeps it', { timeout: 240000 }, async (t) => {
    const x = await heldRemovalAnswer(t, { patches: { a: [[ORIGIN_NAMED,
      "    if (member && membershipNumber && member.membership_number !== membershipNumber && answer.body?.removed !== true) return false;\n"]] } });
    assert.equal(x.answeredEarly, null);
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.listed, null, 'a kept the newer membership');
    assert.equal(x.bobInCopy, true, 'b dropped him as well');
  });

  // Round 9: the removal naming bob's membership is on its way while he
  // leaves on b, is asked again and accepts. Round 10: b then restarts, so
  // nothing held in memory tells the old removal apart; round 11: b's record
  // of the highest number a accepted does. It must leave the newer
  // membership alone, as a does.
  async function removalAfterLeave(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const first = member()?.membership_id;
    assert.ok(first);
    const removals = () => L.link('a', 'b').log.filter(e => e.path === '/api/federation/wave-members/remove');
    // Held 13 s: under a's own 15 s limit on the request. The lab's API
    // client also stops at 15 s, so this call allows longer.
    L.link('a', 'b').set('slow:13000');
    const token = await L.token('a', 'alice');
    const removing = fetch(L.nodes.a.base() + `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000),
    }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
    await L.waitFor(() => removals().length === 1, 'the removal on its way');
    L.link('a', 'b').set('pass');
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.equal(left.status, 200, JSON.stringify(left.body));
    await L.waitFor(() => !member(), 'a took bob\'s leave');
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob asked again');
    const acc = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
    await L.waitFor(() => member()?.membership_id && member().membership_id !== first, 'b\'s new acceptance committed on a');
    const second = member().membership_id;
    await L.restart('b');
    const arrivedEarly = removals()[0].status;
    const removal = await removing;
    await tick(L);
    return { arrivedEarly, removal: removal.status, code: removal.body?.code, listed: member()?.membership_id || null, second,
      bobInCopy: await inBobsWaves(L, w.copies.b) };
  }
  test('[3B review r9] a removal naming a membership ended by a leave leaves the newer one on both servers, across a restart', { timeout: 240000 }, async (t) => {
    const x = await removalAfterLeave(t);
    assert.equal(x.arrivedEarly, null, 'the removal arrived before b restarted');
    assert.equal(x.removal, 409, JSON.stringify(x));
    assert.equal(x.code, 'MEMBERSHIP_CHANGED');
    assert.equal(x.listed, x.second, 'the newer membership was removed on a');
    assert.equal(x.bobInCopy, true, 'bob was taken out of b\'s copy');
  });
  cf('[3B review r9] counterfactual: without the record of what a accepted, the old removal ends the newer membership on both', { timeout: 240000 }, async (t) => {
    const x = await removalAfterLeave(t, { patches: { b: [[SUPERSEDED_LINE, 'if (named && (false']] } });
    assert.equal(x.arrivedEarly, null);
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.listed, null, 'a kept the newer membership');
    assert.equal(x.bobInCopy, false, 'b kept him');
  });

  // Rounds 10 and 11: after bob's current membership, b made a later
  // acceptance attempt for him that a never took (its answer failed). Under
  // lists of ids, enough of those pushed his current id out of the newest 20
  // b kept; then neither alice's removal nor his own leave reached it. With
  // numbers nothing is pruned: the removal goes through on both servers, and
  // his leave ends the membership on a, which renews the wave's key.
  async function afterFailedAttempt(t, how, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id, membership_number FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const made = () => L.sql('b', "SELECT last_number FROM federated_membership_state WHERE origin_wave_id = ? AND user_id = 'u-bob-b'", w.id)[0]?.last_number || 0;
    const first = member()?.membership_number;
    assert.ok(first, 'bob\'s membership is numbered');
    // a lost track of bob and asks him again; b answers on its own (he is in
    // its copy), and the answer fails there.
    const answers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const earlier = answers().length;
    const listedBefore = L.sql('a', 'SELECT * FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0];
    L.sql('a', 'DELETE FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob');
    L.link('b', 'a').set('status:500');
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    await L.waitFor(() => answers().length > earlier && answers().at(-1).status !== null, 'b\'s answer refused');
    L.link('b', 'a').set('pass');
    // a still lists the membership it took (as if it had never lost track).
    L.sql('a', 'DELETE FROM remote_wave_invitations WHERE wave_id = ? AND handle = ?', w.id, 'bob');
    L.sql('a', `INSERT INTO wave_remote_members (${Object.keys(listedBefore).join(', ')}) VALUES (${Object.keys(listedBefore).map(() => '?').join(', ')})`,
      ...Object.values(listedBefore));
    L.sql('a', 'UPDATE waves SET encrypted = 1 WHERE id = ?', w.id);
    const out = { first, attempt: answers().at(-1).status, laterMade: made() > first, listedFirst: member()?.membership_number === first };
    if (how === 'remove') {
      const remove = () => L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
      const removal = await remove();
      out.removal = removal.status;
      out.code = removal.body?.code;
      out.again = removal.status === 409 ? (await remove()).status : null;
    } else {
      const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
      assert.equal(left.status, 200, JSON.stringify(left.body));
      await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'his leave taken');
    }
    await tick(L);
    out.listed = member()?.membership_number || null;
    out.bobInCopy = await inBobsWaves(L, w.copies.b);
    out.rekey = !!L.sql('a', 'SELECT rekey_needed_at FROM wave_key_metadata WHERE wave_id = ?', w.id)[0]?.rekey_needed_at;
    return out;
  }
  const assertSetUp = (x) => {
    assert.equal(x.attempt, 500, JSON.stringify(x));
    assert.equal(x.laterMade, true, 'b made no later number');
    assert.equal(x.listedFirst, true, 'a lists the membership it took');
  };
  test('[3B review r10] after a later attempt that never committed, removing someone goes through on both servers', { timeout: 240000 }, async (t) => {
    const x = await afterFailedAttempt(t, 'remove');
    assertSetUp(x);
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.listed, null, 'a still lists bob');
    assert.equal(x.bobInCopy, false, 'bob still in b\'s copy');
  });
  cf('[3B review r10] counterfactual: counting a later attempt as a newer membership strands the removal', { timeout: 240000 }, async (t) => {
    const x = await afterFailedAttempt(t, 'remove', { patches: { b: [[SUPERSEDED_LINE, 'if (named && (state.last_number > named']] } });
    assertSetUp(x);
    assert.equal(x.removal, 409, JSON.stringify(x));
    assert.equal(x.again, 409, 'trying again did not help');
    assert.equal(x.listed, x.first);
    assert.equal(x.bobInCopy, true);
  });
  test('[3B review r11] after a later attempt that never committed, leaving ends the membership on a and renews the key', { timeout: 240000 }, async (t) => {
    const x = await afterFailedAttempt(t, 'leave');
    assertSetUp(x);
    assert.equal(x.bobInCopy, false);
    assert.equal(x.listed, null, 'a still lists bob after his leave');
    assert.equal(x.rekey, true, 'the wave\'s key was not marked for renewal');
  });
  cf('[3B review r11] counterfactual: a leave that ends only the membership numbered as it is leaves a listing him', { timeout: 240000 }, async (t) => {
    const x = await afterFailedAttempt(t, 'leave', { patches: { a: [[LEAVE_CHECK,
      'if (member?.membership_id && !(through && member.membership_number === through)) {']] } });
    assertSetUp(x);
    assert.equal(x.bobInCopy, false);
    assert.equal(x.listed, x.first, 'a took the leave');
    assert.equal(x.rekey, false);
  });

  // Round 4: an acceptance made by hand whose answer is lost. a committed
  // it; asking again with the same id is answered as before, so b makes
  // the copy and bob's later leave ends the membership.
  async function lostManualAnswer(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob invited');
    L.link('b', 'a').set('ambiguous');
    const first = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    L.link('b', 'a').set('pass');
    const listedAfterFirst = !!member()?.membership_id;
    const second = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    const inCopy = (await L.api('b', 'GET', `/api/waves/${w.copies.b}`, { as: 'bob' })).status === 200;
    let listedAfterLeave = null;
    if (inCopy) {
      const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
      assert.ok(left.status < 300, JSON.stringify(left.body));
      await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'his leave taken');
      await tick(L);
      listedAfterLeave = !!member();
    }
    return { first: first.status, second: second.status, listedAfterFirst, inCopy, listedAfterLeave, listedNow: !!member() };
  }
  test('[3B review r4] an acceptance by hand whose answer is lost can be made again, and ends by leaving', { timeout: 240000 }, async (t) => {
    const x = await lostManualAnswer(t);
    assert.equal(x.first, 502, JSON.stringify(x));
    assert.equal(x.listedAfterFirst, true, 'a had committed the first acceptance');
    assert.equal(x.second, 200, JSON.stringify(x));
    assert.equal(x.inCopy, true, 'bob is in b\'s copy');
    assert.equal(x.listedAfterLeave, false, 'bob is still listed on a after leaving');
  });
  cf('[3B review r4] counterfactual: answering only a pending invitation strands the committed one', { timeout: 240000 }, async (t) => {
    const x = await lostManualAnswer(t, { patches: { a: [[
      "    if (wave && wave.federationState === 'origin' && membershipId\n", "    if (false && wave && wave.federationState === 'origin' && membershipId\n"]] } });
    assert.equal(x.second, 410, JSON.stringify(x));
    assert.equal(x.inCopy, false);
    assert.equal(x.listedNow, true, 'listed on a, with no copy on b to leave');
  });

  // Finding 4: the history a broadcast carries has the version held.
  async function broadcastVersion(t, opts = {}) {
    const L = await two(t, opts);
    const made = await L.api('a', 'POST', '/api/waves', { as: 'admin', body: { title: 'Versioned broadcast', privacy: 'private' } });
    assert.ok(made.body?.id, JSON.stringify(made.body));
    const id = await post(L, 'a', 'admin', made.body.id, 'draft one');
    await edit(L, 'a', 'admin', id, 'draft two');
    await edit(L, 'a', 'admin', id, 'draft three');
    const v = L.sql('a', 'SELECT version FROM pings WHERE id = ?', id)[0].version;
    assert.ok(v >= 3, `version on a: ${v}`);
    const r = await L.api('a', 'POST', `/api/waves/${made.body.id}/broadcast`, { as: 'admin', body: { everyone: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await arrive(L, () => remote(L, 'b', id), 'the broadcast\'s history on b');
    return { v, held: L.sql('b', 'SELECT version, content FROM remote_pings WHERE id = ?', id)[0] };
  }
  test('[3B review] a broadcast\'s history carries each ping\'s version', { timeout: 180000 }, async (t) => {
    const { v, held } = await broadcastVersion(t);
    assert.equal(held.version, v, JSON.stringify(held));
    assert.ok(held.content.includes('three'));
  });
  cf('[3B review] counterfactual: without it, the copy holds no version', { timeout: 180000 }, async (t) => {
    const { held } = await broadcastVersion(t, { patches: { a: [[
      '...(() => { const v = d.isRemote ? d.remoteVersion : d.version; return Number.isInteger(v) ? { version: v } : {}; })(),', '']] } });
    assert.equal(held.version, null, JSON.stringify(held));
  });

  // Finding 5: accepting an invitation keeps a list of servers and its number
  // together: if the list can't be stored, neither is the number.
  async function acceptListFails(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.sql('a', 'UPDATE waves SET encrypted = 1 WHERE id = ?', w.id);
    L.fault('b', 'setFederatedWaveServers');
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bea@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bea' })).body?.invitations || [])[0], 'bea invited');
    const acc = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bea' });
    assert.ok(acc.status >= 500, `the fault fired on accepting: ${acc.status} ${JSON.stringify(acc.body)}`);
    return {
      seq: L.sql('b', 'SELECT seq FROM wave_servers_order WHERE wave_id = ?', w.copies.b)[0]?.seq ?? null,
      servers: L.sql('b', 'SELECT node_name FROM federated_wave_servers WHERE wave_id = ?', w.copies.b).length,
    };
  }
  test('[3B review] a list of servers that fails to store on accepting leaves no number behind', { timeout: 180000 }, async (t) => {
    const { seq, servers } = await acceptListFails(t);
    assert.ok(seq === null || servers > 0, `number ${seq} kept with no list`);
  });
  cf('[3B review] counterfactual: number first, list after, the number outlives the failed list', { timeout: 180000 }, async (t) => {
    const { seq, servers } = await acceptListFails(t, { filePatches: { b: { 'database-sqlite.js': [[
      '    return this.db.transaction(() => {\n      if (!this.takeWaveServersSeq(waveId, seq)) return false;',
      '    return (() => {\n      if (!this.takeWaveServersSeq(waveId, seq)) return false;']] } } });
    assert.ok(seq !== null && servers === 0, `seq ${seq} servers ${servers}`);
  });

  // ------------------------------------------------- review round 12

  // A leave fences acceptance answers still on their way. bob accepts by
  // hand; a takes it and its answer is held. He asks again, which a answers
  // at once as the same acceptance, so he is in b's copy; then he leaves,
  // and a takes the leave. The first answer then arrives on b.
  const LEAVE_FENCE = "      db.raiseFederatedMembershipState(wave.originNode, wave.originWaveId, userId, 'removed_through', through);\n";
  async function lateAnswerAfterLeave(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const answers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob invited');
    L.link('b', 'a').set('late:12000');
    const firstP = L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    const held = await L.waitFor(() => answers().find(e => e.status === 200 && e.answeredAt === null), 'a took the first acceptance, its answer held');
    L.link('b', 'a').set('pass');
    const second = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    const inAfterSecond = await inBobsWaves(L, w.copies.b);
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.equal(left.status, 200, JSON.stringify(left.body));
    await L.waitFor(() => L.link('b', 'a').inbox('wave_member_left').some(e => e.status === 200), 'his leave taken');
    const leftBeforeFirst = held.answeredAt === null;
    const first = await firstP;
    await tick(L);
    return { second: second.status, inAfterSecond, leftBeforeFirst, first: first.status, firstCode: first.body?.code,
      listed: !!member(), bobInCopy: await inBobsWaves(L, w.copies.b) };
  }
  test('[3B review r12] an acceptance answered after the person left does not put them back', { timeout: 240000 }, async (t) => {
    const x = await lateAnswerAfterLeave(t);
    assert.equal(x.second, 200, JSON.stringify(x));
    assert.equal(x.inAfterSecond, true, 'the second request did not join bob');
    assert.equal(x.leftBeforeFirst, true, 'the first answer arrived before the leave');
    assert.equal(x.first, 410, JSON.stringify(x));
    assert.equal(x.listed, false, 'a still lists bob after his leave');
    assert.equal(x.bobInCopy, false, 'the late answer put bob back in b\'s copy');
  });
  cf('[3B review r12] counterfactual: a leave that doesn\'t fence late answers lets one put him back on b alone', { timeout: 240000 }, async (t) => {
    const x = await lateAnswerAfterLeave(t, { patches: { b: [[LEAVE_FENCE, '']] } });
    assert.equal(x.inAfterSecond, true, JSON.stringify(x));
    assert.equal(x.leftBeforeFirst, true);
    assert.equal(x.first, 200, JSON.stringify(x));
    assert.equal(x.listed, false);
    assert.equal(x.bobInCopy, true, 'b kept him out');
  });

  // b's numbers fall behind a's: b made bob's membership while its clock
  // was ten days fast; since then its database was restored from before
  // that, and its clock put right. a holds that number (listed, or ended
  // by a leave); b's next numbers are below it until b learns it.
  const FLOOR_ANSWER = 'if (idSent && isMembershipNumber(body?.membershipFloor)) {';
  async function behindAfterRestore(t, how, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_number FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const made = () => L.sql('b', "SELECT last_number FROM federated_membership_state WHERE origin_wave_id = ? AND user_id = 'u-bob-b'", w.id)[0]?.last_number || 0;
    const leaves = () => L.link('b', 'a').inbox('wave_member_left').filter(e => e.status === 200).length;
    const first = member()?.membership_number;
    assert.ok(first, 'bob\'s membership is numbered');
    const ahead = first + 10 * 24 * 60 * MIN;
    const out = { behind: made() < ahead };
    if (how === 'accept') {
      // a no longer lists bob, and a leave from b's fast days ended his
      // memberships up to `ahead`. alice asks him twice; b answers on its own.
      L.sql('a', 'DELETE FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob');
      L.sql('a', 'INSERT INTO wave_remote_membership_ended (wave_id, node_name, handle, ended_through, updated_at) VALUES (?, ?, ?, ?, ?)',
        w.id, 'b.example', 'bob', ahead, new Date().toISOString());
      const answers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
      out.answers = [];
      for (let i = 0; i < 2; i++) {
        const earlier = answers().length;
        const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
        assert.ok(r.status < 300, JSON.stringify(r.body));
        await L.waitFor(() => answers().length > earlier && answers().at(-1).status !== null, `b's answer ${i + 1}`);
        out.answers.push(answers().at(-1).status);
        await tick(L);
      }
    } else {
      L.sql('a', 'UPDATE wave_remote_members SET membership_number = ? WHERE wave_id = ? AND handle = ?', ahead, w.id, 'bob');
      L.sql('a', 'UPDATE waves SET encrypted = 1 WHERE id = ?', w.id);
      if (how === 'remove') {
        const removal = await L.api('a', 'DELETE', `/api/waves/${w.id}/travellers/${encodeURIComponent('bob@b.example')}`, { as: 'alice' });
        out.removal = removal.status;
        out.listedAfterRemoval = member()?.membership_number || null;
        out.inCopyAfterRemoval = await inBobsWaves(L, w.copies.b);
        // alice asks him back, and he accepts by hand.
        const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
        assert.ok(r.status < 300, JSON.stringify(r.body));
        const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob invited again');
        const acc = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
        out.again = acc.status;
      } else {
        const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
        assert.equal(left.status, 200, JSON.stringify(left.body));
        await L.waitFor(() => leaves() >= 1, 'his leave taken');
        if (opts.expectAgain) await L.waitFor(() => leaves() >= 2, 'his leave sent again');
        else { await tick(L); await tick(L); }
        out.leaves = leaves();
        out.floor = L.link('a', 'b').inbox('wave_membership_floor').map(e => e.status);
      }
      await tick(L);
      out.rekey = !!L.sql('a', 'SELECT rekey_needed_at FROM wave_key_metadata WHERE wave_id = ?', w.id)[0]?.rekey_needed_at;
    }
    out.listed = member()?.membership_number || null;
    out.ahead = ahead;
    out.learned = made() >= ahead;
    out.bobInCopy = await inBobsWaves(L, w.copies.b);
    return out;
  }
  test('[3B review r12] a restored copy whose numbers are behind still ends the membership by leaving, and the key is renewed', { timeout: 240000 }, async (t) => {
    const x = await behindAfterRestore(t, 'leave', { expectAgain: true });
    assert.equal(x.behind, true, JSON.stringify(x));
    assert.deepEqual(x.floor, [200], 'a told b the number it holds');
    assert.equal(x.leaves, 2, JSON.stringify(x));
    assert.equal(x.learned, true, 'b did not count on from a\'s number');
    assert.equal(x.bobInCopy, false);
    assert.equal(x.listed, null, 'a still lists bob after his leave');
    assert.equal(x.rekey, true, 'the wave\'s key was not marked for renewal');
  });
  cf('[3B review r12] counterfactual: without the number from a, the leave falls short and a keeps listing him', { timeout: 240000 }, async (t) => {
    const x = await behindAfterRestore(t, 'leave', { patches: { a: [[FLOOR_NOTICE, 'if (false) tellCopyMembershipFloor(']] } });
    assert.equal(x.behind, true);
    assert.equal(x.leaves, 1, JSON.stringify(x));
    assert.equal(x.bobInCopy, false);
    assert.equal(x.listed, x.ahead, 'a took the short leave');
    assert.equal(x.rekey, false);
  });
  // Removing him names the number a lists, so it goes through either way;
  // b learns it, and his next acceptance is numbered above it.
  test('[3B review r12] a restored copy whose numbers are behind is removed from on both servers, and he can be asked back', { timeout: 240000 }, async (t) => {
    const x = await behindAfterRestore(t, 'remove');
    assert.equal(x.behind, true, JSON.stringify(x));
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.listedAfterRemoval, null);
    assert.equal(x.inCopyAfterRemoval, false);
    assert.equal(x.learned, true);
    assert.equal(x.again, 200, JSON.stringify(x));
    assert.ok(x.listed > x.ahead, JSON.stringify(x));
    assert.equal(x.bobInCopy, true, 'accepting again did not put bob in b\'s copy');
  });
  cf('[3B review r12] counterfactual: a copy that doesn\'t learn the named number refuses his next acceptance after a lists it', { timeout: 240000 }, async (t) => {
    const x = await behindAfterRestore(t, 'remove', { patches: { b: [[LEARN_NAMED, '']] } });
    assert.equal(x.removal, 200, JSON.stringify(x));
    assert.equal(x.again, 410, JSON.stringify(x));
    assert.ok(x.listed && x.listed < x.ahead, JSON.stringify(x));
    assert.equal(x.bobInCopy, false, 'b took him');
  });
  test('[3B review r12] an acceptance numbered below what a holds is refused once, and the next is numbered above it', { timeout: 240000 }, async (t) => {
    const x = await behindAfterRestore(t, 'accept');
    assert.equal(x.behind, true, JSON.stringify(x));
    assert.deepEqual(x.answers, [404, 200], JSON.stringify(x));
    assert.equal(x.learned, true);
    assert.ok(x.listed > x.ahead, JSON.stringify(x));
  });
  cf('[3B review r12] counterfactual: a copy that doesn\'t learn a\'s number is refused every time', { timeout: 240000 }, async (t) => {
    const x = await behindAfterRestore(t, 'accept', { patches: { b: [[FLOOR_ANSWER, 'if (false) {']] } });
    assert.deepEqual(x.answers, [404, 404], JSON.stringify(x));
    assert.equal(x.listed, null);
  });

  // ------------------------------------------------- review round 13

  // A floor that arrives while an acceptance is on its way is kept until
  // settled. b's numbers are behind (as in round 12); bob leaves, and a's
  // answer, the floor, is slowed. Meanwhile b holds an invitation for him
  // (put there directly: a still lists him, so alice can't ask), and he
  // accepts; the request hangs at the link, so it is on its way when the
  // floor arrives, and then fails without reaching a.
  const SETTLE_AFTER_ATTEMPT = '      if (!membershipsSending.has(scope)) settleMembershipFloorSafely(originNode.nodeName, originWaveId, user.id);\n';
  async function floorDuringAttempt(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_number FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const leaves = () => L.link('b', 'a').inbox('wave_member_left').filter(e => e.status === 200).length;
    const floors = () => L.link('a', 'b').inbox('wave_membership_floor').filter(e => e.status === 200).length;
    const answers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const ahead = member().membership_number + 10 * 24 * 60 * MIN;
    L.sql('a', 'UPDATE wave_remote_members SET membership_number = ? WHERE wave_id = ? AND handle = ?', ahead, w.id, 'bob');
    L.sql('a', 'UPDATE waves SET encrypted = 1 WHERE id = ?', w.id);
    L.link('a', 'b').set('slow:6000');
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.equal(left.status, 200, JSON.stringify(left.body));
    await L.waitFor(() => leaves() >= 1, 'his leave taken');
    const now = Date.now();
    L.sql('b', `INSERT INTO federated_wave_invitations (id, invited_user_id, origin_node, origin_wave_id, wave_title, inviter, member_count, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, 'finv-lab-r13', 'u-bob-b', 'a.example', w.id, 'Shared', JSON.stringify({ handle: 'alice' }), 2,
      new Date(now).toISOString(), new Date(now + 7 * 24 * 60 * MIN).toISOString());
    const earlier = answers().length;
    L.link('b', 'a').set('hang');
    // b gives up on the hung request after 15 s, as the lab's own call to b
    // may too: the request's end is read from b's state, not the call.
    const acceptP = L.api('b', 'POST', '/api/wave-invitations/finv-lab-r13/accept', { as: 'bob' })
      .catch(() => ({ status: 'gave up' }));
    await L.waitFor(() => answers().length > earlier, 'his acceptance on its way');
    L.link('b', 'a').set('pass');
    await L.waitFor(() => floors() >= 1, 'the floor arrived');
    const floorWhileSending = answers().at(-1).status === 'hung';
    const acc = await acceptP;
    await L.sleep(3000);   // b's own 15 s on the hung request
    if (opts.expectAgain) await L.waitFor(() => leaves() >= 2, 'his leave sent again');
    else { await tick(L); await tick(L); }
    await tick(L);
    return { floorWhileSending, accept: acc.status, leaves: leaves(), listed: member()?.membership_number || null, ahead,
      pending: L.sql('b', "SELECT floor_pending FROM federated_membership_state WHERE origin_wave_id = ? AND user_id = 'u-bob-b'", w.id)[0]?.floor_pending,
      rekey: !!L.sql('a', 'SELECT rekey_needed_at FROM wave_key_metadata WHERE wave_id = ?', w.id)[0]?.rekey_needed_at,
      bobInCopy: await inBobsWaves(L, w.copies.b) };
  }
  test('[3B review r13] a floor that arrives during an acceptance that then fails still ends the membership, and the key is renewed', { timeout: 240000 }, async (t) => {
    const x = await floorDuringAttempt(t, { expectAgain: true });
    assert.equal(x.floorWhileSending, true, JSON.stringify(x));
    assert.ok(x.accept === 502 || x.accept === 'gave up', JSON.stringify(x));
    assert.equal(x.leaves, 2, JSON.stringify(x));
    assert.equal(x.pending, 0, 'the floor is still pending on b');
    assert.equal(x.bobInCopy, false);
    assert.equal(x.listed, null, 'a still lists bob');
    assert.equal(x.rekey, true, 'the wave\'s key was not marked for renewal');
  });
  cf('[3B review r13] counterfactual: a floor put off and not settled when the attempt ends leaves a listing him', { timeout: 240000 }, async (t) => {
    const x = await floorDuringAttempt(t, { patches: { b: [[SETTLE_AFTER_ATTEMPT, '']] } });
    assert.equal(x.floorWhileSending, true, JSON.stringify(x));
    assert.ok(x.accept === 502 || x.accept === 'gave up', JSON.stringify(x));
    assert.equal(x.leaves, 1, JSON.stringify(x));
    assert.equal(x.listed, x.ahead, 'a took a leave');
    assert.equal(x.rekey, false);
  });

  // No number left: b's numbers for bob in that wave reached the highest
  // (only a wave's server naming it, in its own wave, can do that). His
  // acceptance is refused on b, not sent without a number.
  const NO_NUMBER_LEFT = '    if (n > MEMBERSHIP_NUMBER_MAX) return null;\n';
  const NOT_SENT = 'if (!isMembershipNumber(numberSent)) {';
  const ORIGIN_BAD_NUMBER = 'if (req.body.accepted === true && req.body.membershipNumber != null && !isMembershipNumber(req.body.membershipNumber)) {';
  async function numbersUsedUp(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_id, membership_number FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const answers = () => L.link('b', 'a').log.filter(e => e.path === '/api/federation/wave-invitations/answer');
    const r = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@bob@b.example'] } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const inv = await L.waitFor(async () => ((await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations || [])[0], 'bob invited');
    L.sql('b', `INSERT INTO federated_membership_state (origin_node, origin_wave_id, user_id, last_number, updated_at) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (origin_node, origin_wave_id, user_id) DO UPDATE SET last_number = excluded.last_number`,
      'a.example', w.id, 'u-bob-b', 2 ** 52, new Date().toISOString());
    const earlier = answers().length;
    const acc = await L.api('b', 'POST', `/api/wave-invitations/${inv.id}/accept`, { as: 'bob' });
    await tick(L);
    return { accept: acc.status, code: acc.body?.code, sent: answers().length - earlier, listed: member() };
  }
  test('[3B review r13] with no membership number left, an acceptance is refused on the person\'s server and not sent', { timeout: 180000 }, async (t) => {
    const x = await numbersUsedUp(t);
    assert.equal(x.accept, 409, JSON.stringify(x));
    assert.equal(x.code, 'MEMBERSHIP_NUMBERS_EXHAUSTED');
    assert.equal(x.sent, 0, 'an acceptance was sent');
    assert.equal(x.listed, null);
  });
  cf('[3B review r13] counterfactual: without the limit, the acceptance goes out with a number past it and a lists him unnumbered', { timeout: 180000 }, async (t) => {
    const x = await numbersUsedUp(t, {
      patches: { b: [[NOT_SENT, 'if (false) {']], a: [[ORIGIN_BAD_NUMBER, 'if (false) {']] },
      filePatches: { b: { 'database-sqlite.js': [[NO_NUMBER_LEFT, '']] } } });
    assert.equal(x.accept, 200, JSON.stringify(x));
    assert.equal(x.sent, 1);
    assert.ok(x.listed, 'a does not list him');
    assert.equal(x.listed.membership_number, null, JSON.stringify(x));
    assert.equal(x.listed.membership_id, null);
  });

  // Review 3B round 14. After a restore b is behind and bob's leave falls
  // short; a answers with its number, the floor. An invitation on b holding
  // that number puts the leave off (a lost answer, which accepting again
  // completes). Two ways that held the floor for good, or dropped it:
  // - 'expired': the invitation has expired, but its row is still there
  //   (only other invitation operations delete expired rows);
  // - 'blocked': the invitation goes while b can't write to a (blocked), and
  //   a is allowed again later.
  // b sweeps every 1.5 s here.
  const LIVE_INVITATION = '                                AND expires_at > ?`)';
  const QUEUE_FIRST = "  if (!FEDERATION_ENABLED || !federationMayQueue(db.getFederationNodeByName(originNode))) return 'waiting';\n";
  const KEEP_UNQUEUED = "    throw new Error('its leave could not be queued; the floor is kept');\n";
  async function heldFloor(t, how, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'bea'] },
      env: { MEMBERSHIP_FLOOR_SWEEP_MS: '1500' }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['b', 'bea']] });
    const member = () => L.sql('a', 'SELECT membership_number FROM wave_remote_members WHERE wave_id = ? AND handle = ?', w.id, 'bob')[0] || null;
    const leaves = () => L.link('b', 'a').inbox('wave_member_left').filter(e => e.status === 200).length;
    const floors = () => L.link('a', 'b').inbox('wave_membership_floor').filter(e => e.status === 200).length;
    const pending = () => L.sql('b', "SELECT floor_pending FROM federated_membership_state WHERE origin_wave_id = ? AND user_id = 'u-bob-b'", w.id)[0]?.floor_pending;
    const ahead = member().membership_number + 10 * 24 * 60 * MIN;
    L.sql('a', 'UPDATE wave_remote_members SET membership_number = ? WHERE wave_id = ? AND handle = ?', ahead, w.id, 'bob');
    L.sql('a', 'UPDATE waves SET encrypted = 1 WHERE id = ?', w.id);
    const now = Date.now();
    L.sql('b', `INSERT INTO federated_wave_invitations (id, invited_user_id, origin_node, origin_wave_id, wave_title, inviter, member_count,
                  created_at, expires_at, membership_id, membership_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'finv-lab-r14', 'u-bob-b', 'a.example', w.id, 'Shared', JSON.stringify({ handle: 'alice' }), 2,
      new Date(now - 8 * 24 * 60 * MIN).toISOString(),
      new Date(how === 'expired' ? now - MIN : now + 7 * 24 * 60 * MIN).toISOString(), 'm-lab-r14', ahead);
    const left = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/u-bob-b`, { as: 'bob' });
    assert.equal(left.status, 200, JSON.stringify(left.body));
    await L.waitFor(() => leaves() >= 1 && floors() >= 1, 'his leave taken, and the floor back');
    const out = { ahead };
    if (how === 'blocked') {
      out.putOff = pending() === ahead && leaves() === 1;
      L.sql('b', "UPDATE federation_nodes SET status = 'blocked' WHERE node_name = 'a.example'");
      L.sql('b', "DELETE FROM federated_wave_invitations WHERE id = 'finv-lab-r14'");
      await L.sleep(5000);   // three sweeps
      out.pendingWhileBlocked = pending();
      out.leavesWhileBlocked = leaves();
      L.sql('b', "UPDATE federation_nodes SET status = 'active' WHERE node_name = 'a.example'");
    }
    if (opts.expectAgain) await L.waitFor(() => leaves() >= 2, 'his leave sent again');
    else await L.sleep(5000);
    await tick(L);
    return { ...out, leaves: leaves(), pending: pending(), listed: member()?.membership_number || null,
      rekey: !!L.sql('a', 'SELECT rekey_needed_at FROM wave_key_metadata WHERE wave_id = ?', w.id)[0]?.rekey_needed_at,
      bobInCopy: await inBobsWaves(L, w.copies.b) };
  }
  test('[3B review r14] an expired invitation holding the number does not put the leave off, and the key is renewed', { timeout: 240000 }, async (t) => {
    const x = await heldFloor(t, 'expired', { expectAgain: true });
    assert.equal(x.leaves, 2, JSON.stringify(x));
    assert.equal(x.pending, 0, 'the floor is still pending on b');
    assert.equal(x.bobInCopy, false);
    assert.equal(x.listed, null, 'a still lists bob');
    assert.equal(x.rekey, true, 'the wave\'s key was not marked for renewal');
  });
  cf('[3B review r14] counterfactual: an expired invitation counted as open puts the leave off on every sweep, and a keeps listing him', { timeout: 240000 }, async (t) => {
    const x = await heldFloor(t, 'expired', { filePatches: { b: { 'database-sqlite.js': [[LIVE_INVITATION, '                                AND ? IS NOT NULL`)']] } } });
    assert.equal(x.leaves, 1, JSON.stringify(x));
    assert.equal(x.pending, x.ahead, 'the floor was settled');
    assert.equal(x.listed, x.ahead, 'a took a leave');
    assert.equal(x.rekey, false);
  });
  test('[3B review r14] a floor that comes due while a is blocked is kept, and the leave goes once a is allowed again', { timeout: 240000 }, async (t) => {
    const x = await heldFloor(t, 'blocked', { expectAgain: true });
    assert.equal(x.putOff, true, JSON.stringify(x));
    assert.equal(x.pendingWhileBlocked, x.ahead, 'the floor was dropped while a was blocked');
    assert.equal(x.leavesWhileBlocked, 1, JSON.stringify(x));
    assert.equal(x.leaves, 2, JSON.stringify(x));
    assert.equal(x.pending, 0, 'the floor is still pending on b');
    assert.equal(x.listed, null, 'a still lists bob');
    assert.equal(x.rekey, true, 'the wave\'s key was not marked for renewal');
  });
  cf('[3B review r14] counterfactual: a floor cleared without its leave queued is lost, and a keeps listing him', { timeout: 240000 }, async (t) => {
    const x = await heldFloor(t, 'blocked', { patches: { b: [[QUEUE_FIRST, ''], [KEEP_UNQUEUED, '']] } });
    assert.equal(x.putOff, true, JSON.stringify(x));
    assert.equal(x.pendingWhileBlocked, 0, JSON.stringify(x));
    assert.equal(x.leaves, 1, JSON.stringify(x));
    assert.equal(x.listed, x.ahead, 'a took a leave');
    assert.equal(x.rekey, false);
  });
}
