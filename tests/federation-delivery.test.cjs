'use strict';

// Delivery integrity between real servers (Batch 3A: CORTEX-FED-001, CORTEX-FED-002).
//
// Each scenario runs two or three real servers in the federation lab
// (tests/lib/federation-lab.cjs): an isolated network namespace, synthetic
// servers and people, links the test can break, faults inside the servers,
// and a clock the test moves. The scenarios observe only what the servers say
// and store, so the same file runs against an older release:
//
//   CORTEX_LAB_SERVER=<v2.182.0 checkout>/server node --test tests/federation-delivery.test.cjs
//
// Against v2.182.0 the scenarios marked [defect] fail, each for the reason
// its name gives; that is the reproduction. [defect, related] marks gaps the
// lab found beside the two findings (an ally that left the wave or was
// blocked still gets what waited; an ally that is down is retried per
// message). Counterfactuals and tests of new routes are skipped there.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const lab = require('./lib/federation-lab.cjs');

if (lab.isolate(__filename)) {
  const MIN = 60 * 1000;

  const pingOn = (L, node, content) => L.sql(node, 'SELECT id, content, deleted FROM remote_pings WHERE content LIKE ?', `%${content}%`);

  // Let the 300 ms queue run, after the clock moved.
  const tick = (L, ms = 1500) => L.sleep(ms);
  // Move the clock in steps, letting the queue run after each.
  async function passTime(L, minutes) {
    for (const m of minutes) { await L.advance(m * MIN); await tick(L); }
  }
  const post = async (L, node, who, waveId, content) => {
    const r = await L.api(node, 'POST', '/api/pings', { as: who, body: { wave_id: waveId, content } });
    assert.ok(r.status < 300, `posting on ${node} failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r;
  };

  test('lab: the servers run with no network but loopback', { timeout: 30000 }, async () => {
    assert.ok(lab.networkIsolated(), 'only lo');
    const net = require('node:net');
    const err = await new Promise((resolve) => {
      const s = net.connect({ host: '192.0.2.1', port: 80 });
      s.on('connect', () => { s.destroy(); resolve(null); });
      s.on('error', resolve);
      setTimeout(() => { s.destroy(); resolve({ code: 'TIMEOUT' }); }, 3000);
    });
    assert.ok(err && ['ENETUNREACH', 'EHOSTUNREACH'].includes(err.code), `outside address reachable: ${err?.code}`);
    assert.deepEqual(require('node:fs').readdirSync('/run'), [], 'host sockets under /run are hidden');
  });

  test('lab: a ping in a shared wave reaches the other server', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const sent = await post(L, 'a', 'alice', w.id, 'hello b');
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    await L.waitFor(() => pingOn(L, 'b', 'hello b').length === 1, 'the ping on b');
  });

  // ---------------------------------------------------------- FED-001

  test('[defect FED-001] a ping the receiver failed to apply is applied on the retry', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.fault('b', 'cacheRemotePing');
    await post(L, 'a', 'alice', w.id, 'fails once');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    await passTime(L, [6, 26, 126]);
    assert.equal(pingOn(L, 'b', 'fails once').length, 1, 'the retry must be applied, not answered "duplicate"');
  });

  test('[defect FED-001] a ping the receiver died applying is applied after it restarts', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.crashIn('b', 'cacheRemotePing');
    await post(L, 'a', 'alice', w.id, 'died applying');
    await L.waitExit('b');
    await L.start('b');
    await passTime(L, [6, 26, 126]);
    assert.equal(pingOn(L, 'b', 'died applying').length, 1, 'the retry after the restart must be applied');
  });

  test('an answer lost after the ping was applied: the retry is a duplicate and nothing doubles', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('ambiguous');
    await post(L, 'a', 'alice', w.id, 'answer lost');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    L.link('a', 'b').set('pass');
    await passTime(L, [6, 26]);
    const tries = L.link('a', 'b').inbox('new_ping');
    assert.ok(tries.length >= 2, 'the sender, not knowing, tried again');
    assert.equal(new Set(tries.map(e => e.id)).size, 1, 'the same envelope each time');
    assert.equal(pingOn(L, 'b', 'answer lost').length, 1, 'stored once');
    const settled = tries.length;
    await passTime(L, [126, 626]);
    assert.equal(L.link('a', 'b').inbox('new_ping').length, settled, 'and once answered, not sent again');
  });

  // ---------------------------------------------------------- FED-002

  test('[defect FED-002] a relay that fails is retried: the third server gets the ping', { timeout: 180000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b', 'c'], users: { a: ['alice'], b: ['bob'], c: ['carol'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['c', 'carol']] });
    L.link('a', 'c').set('down');
    await post(L, 'b', 'bob', w.copies.b, 'relayed later');
    await L.waitFor(() => L.link('a', 'c').inbox('new_ping').length >= 1, 'the relay attempt');
    L.link('a', 'c').set('pass');
    await passTime(L, [6, 26, 126]);
    assert.equal(pingOn(L, 'c', 'relayed later').length, 1, 'the relay must be queued and delivered');
  });

  test('[defect FED-002] a withdrawn invitation reaches a server that was briefly unreachable', { timeout: 180000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob', 'dan'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const inv = await L.api('a', 'POST', `/api/waves/${w.id}/invite-federated`, { as: 'alice', body: { participants: ['@dan@b.example'] } });
    assert.ok(inv.status < 300, JSON.stringify(inv.body));
    const dans = async () => (await L.api('b', 'GET', '/api/wave-invitations', { as: 'dan' })).body?.invitations || [];
    await L.waitFor(async () => (await dans()).length === 1, 'dan to be invited');
    const pending = ((await L.api('a', 'GET', `/api/waves/${w.id}`, { as: 'alice' })).body?.invited || []).find(i => i.remote);
    L.link('a', 'b').set('down');
    const wd = await L.api('a', 'DELETE', `/api/wave-invitations/${pending.invitationId}`, { as: 'alice' });
    assert.ok(wd.status < 300, JSON.stringify(wd.body));
    await L.sleep(1000);
    L.link('a', 'b').set('pass');
    await passTime(L, [6, 26, 126]);
    assert.equal((await dans()).length, 0, 'the withdrawal must be retried until it arrives');
  });

  test('[defect FED-002] a ping waits while its ally is suspended and is sent when it is restored', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const set = (status) => L.api('a', 'PUT', '/api/admin/federation/nodes/fed-b', { as: 'admin', stepUp: true, body: { status } });
    assert.equal((await set('suspended')).status, 200);
    await post(L, 'a', 'alice', w.id, 'while suspended');
    await passTime(L, [6, 26, 126, 626]);
    assert.equal(L.link('a', 'b').inbox('new_ping').length, 0, 'nothing is sent to a suspended ally');
    assert.equal((await set('active')).status, 200);
    await passTime(L, [1, 6]);
    assert.equal(pingOn(L, 'b', 'while suspended').length, 1, 'restored within 7 days, it gets what waited');
  });

  test('a message that waited more than 7 days for a suspended ally is not sent', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const set = (status) => L.api('a', 'PUT', '/api/admin/federation/nodes/fed-b', { as: 'admin', stepUp: true, body: { status } });
    await set('suspended');
    await post(L, 'a', 'alice', w.id, 'too old');
    await passTime(L, [8 * 24 * 60]);
    await set('active');
    await passTime(L, [1, 6, 60]);
    assert.equal(pingOn(L, 'b', 'too old').length, 0);
  });

  test('[defect FED-002] a refusal is not retried as if it were temporary', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('status:403');
    await post(L, 'a', 'alice', w.id, 'refused');
    await passTime(L, [6, 26, 126, 626, 3126]);
    assert.equal(L.link('a', 'b').inbox('new_ping').length, 1, 'a 403 is final: one try');
  });

  test('[defect FED-002] an ally unreachable for two days gets what it missed', { timeout: 180000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'long outage');
    await passTime(L, [6, 26, 126, 626, 1200, 1200]);
    L.link('a', 'b').set('pass');
    await passTime(L, [60, 60, 60]);
    assert.equal(pingOn(L, 'b', 'long outage').length, 1, 'retried for up to 7 days, not given up after about 13 hours');
  });

  test('[defect FED-002] a queued message is sent once at a time, however slow the ally', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'slow ally');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    const before = L.link('a', 'b').inbox('new_ping').length;
    L.link('a', 'b').set('slow:3000');
    await L.advance(6 * MIN);
    await L.sleep(6000);
    const sends = L.link('a', 'b').inbox('new_ping').length - before;
    assert.equal(sends, 1, `the queue sent the same message ${sends} times at once`);
    assert.equal(pingOn(L, 'b', 'slow ally').length, 1);
  });

  test('[defect FED-002] a message being sent when the sender dies is sent after it restarts', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('hang');
    await post(L, 'a', 'alice', w.id, 'sender died');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the send in flight');
    await L.kill('a');
    L.link('a', 'b').set('pass');
    await L.start('a');
    await passTime(L, [2, 6, 26]);
    assert.equal(pingOn(L, 'b', 'sender died').length, 1, 'the message must have been written down before it was sent');
  });

  test('a queued message survives the sender restarting', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'kept over restart');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    await L.restart('a');
    L.link('a', 'b').set('pass');
    await passTime(L, [6, 26]);
    assert.equal(pingOn(L, 'b', 'kept over restart').length, 1);
  });

  // ------------------------------------------- what waits, and for whom

  // Counterfactuals change the server under test by text, so they run only
  // against this tree, not against an older release.
  const cf = process.env.CORTEX_LAB_SERVER ? test.skip : test;
  const leave = (L, node, who, copyId) => L.api(node, 'DELETE', `/api/waves/${copyId}/participants/u-${who}-${node}`, { as: who });

  async function leftWhileUnreachable(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'after they left');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    const left = await leave(L, 'b', 'bob', w.copies.b);
    assert.ok(left.status < 300, JSON.stringify(left.body));
    await L.waitFor(() => L.sql('a', 'SELECT 1 FROM wave_federation WHERE wave_id = ? AND node_name = ?', w.id, 'b.example').length === 0, 'a to drop b from the wave');
    const before = L.link('a', 'b').inbox('new_ping').length;
    L.link('a', 'b').set('pass');
    await passTime(L, [6, 26, 126]);
    return { L, sentAfter: L.link('a', 'b').inbox('new_ping').length - before };
  }

  test('[defect, related] a message waiting for an ally that has left the wave is not sent', { timeout: 120000 }, async (t) => {
    const { L, sentAfter } = await leftWhileUnreachable(t);
    assert.equal(sentAfter, 0, 'checked against the wave at the time of sending');
    if (!process.env.CORTEX_LAB_SERVER) {
      const report = (await L.api('a', 'GET', '/api/admin/federation/queue', { as: 'admin' })).body;
      const row = report.outgoingProblems.find(p => p.messageType === 'new_ping');
      assert.equal(row?.status, 'cancelled');
      assert.match(row.lastError, /no longer in the wave/);
    }
  });

  cf('counterfactual: without the check at sending, the waiting message goes to an ally no longer in the wave', { timeout: 120000 }, async (t) => {
    const { sentAfter } = await leftWhileUnreachable(t, { patches: { a: [['  const stop = federationRowStopReason(row);', '  const stop = null;']] } });
    assert.ok(sentAfter >= 1, 'sent after they left');
  });

  test('[defect, related] what waited for a blocked ally is not sent if it is unblocked', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const set = (status) => L.api('a', 'PUT', '/api/admin/federation/nodes/fed-b', { as: 'admin', stepUp: true, body: { status } });
    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'before the block');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    assert.equal((await set('blocked')).status, 200);
    assert.equal((await set('active')).status, 200);
    L.link('a', 'b').set('pass');
    const before = L.link('a', 'b').inbox('new_ping').length;
    await passTime(L, [6, 26, 126]);
    assert.equal(L.link('a', 'b').inbox('new_ping').length - before, 0);
    assert.equal(pingOn(L, 'b', 'before the block').length, 0);
  });

  test('a signature the ally refuses (401) is retried within the window, then given up', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('status:401');
    await post(L, 'a', 'alice', w.id, 'key trouble');
    await L.sleep(3000);
    assert.ok(L.link('a', 'b').inbox('new_ping').length >= 2, 'kept and retried, not dropped (v2.147.0)');
    await passTime(L, [8 * 24 * 60]);
    await L.sleep(1500);
    const settled = L.link('a', 'b').inbox('new_ping').length;
    await L.sleep(3000);
    assert.equal(L.link('a', 'b').inbox('new_ping').length, settled, 'not retried past the window');
  });

  test('[defect, related] an ally that is down is probed, not flooded, and gets everything when it is back', { timeout: 180000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    for (let i = 0; i < 15; i++) await post(L, 'a', 'alice', w.id, `burst ${i} `);
    await passTime(L, [5, 5, 5, 5, 5, 5]);
    const tries = L.link('a', 'b').inbox('new_ping').length;
    assert.ok(tries <= 10, `${tries} tries for 15 messages in 30 minutes of outage`);
    L.link('a', 'b').set('pass');
    await passTime(L, [15, 15, 30]);
    await L.waitFor(() => L.sql('b', "SELECT COUNT(*) AS n FROM remote_pings WHERE content LIKE 'burst %'")[0].n === 15, 'all 15 on b', 20000);
  });

  cf('counterfactual: without the claim, overlapping sends deliver the same message several times', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, {
      nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] },
      // Runs may overlap, and a "claim" only reads the row, as v2.182.0 did.
      patches: { a: [['  if (!FEDERATION_ENABLED || federationQueueRunning) return;', '  if (!FEDERATION_ENABLED) return;']] },
      extra: { a: `
db.claimFederationMessage = (id) => {
  const r = db.db.prepare("SELECT * FROM federation_queue WHERE id = ? AND status = 'pending'").get(id);
  return r ? { id: r.id, targetNode: r.target_node, messageType: r.message_type, payload: JSON.parse(r.payload), attempts: r.attempts, createdAt: r.created_at, lastError: r.last_error } : null;
};
` },
    });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'no claim');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    const before = L.link('a', 'b').inbox('new_ping').length;
    L.link('a', 'b').set('slow:3000');
    await L.advance(6 * MIN);
    await L.sleep(6000);
    assert.ok(L.link('a', 'b').inbox('new_ping').length - before > 1, 'sent more than once');
  });

  cf('counterfactual: treating a refusal as temporary retries it', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, {
      nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] },
      patches: { a: [["  return 'refused';\n}", "  return 'temporary';\n}"]] },
    });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('status:403');
    await post(L, 'a', 'alice', w.id, 'refused');
    await passTime(L, [6, 26, 126, 626]);
    assert.ok(L.link('a', 'b').inbox('new_ping').length > 1);
  });

  async function resendAfterDelete(t, opts = {}) {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] }, ...opts });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('down');
    const sent = await post(L, 'a', 'alice', w.id, 'regretted');
    const pingId = sent.body?.id || sent.body?.ping?.id;
    assert.ok(pingId, JSON.stringify(sent.body));
    assert.ok((await L.api('a', 'DELETE', `/api/pings/${pingId}`, { as: 'alice' })).status < 300);
    await passTime(L, [8 * 24 * 60]);   // both the ping and its deletion run out of time
    L.link('a', 'b').set('pass');
    const report = (await L.api('a', 'GET', '/api/admin/federation/queue', { as: 'admin' })).body;
    const expired = report.outgoingProblems.find(p => p.messageType === 'new_ping' && p.status === 'expired');
    assert.ok(expired, 'the ping expired undelivered');
    assert.equal((await L.api('a', 'POST', `/api/admin/federation/queue/${expired.id}/retry`, { as: 'admin' })).status, 200);
    await L.sleep(2000);
    return L.sql('b', 'SELECT content FROM remote_pings WHERE id = ?', pingId).filter(r => /regretted/.test(r.content || ''));
  }

  (process.env.CORTEX_LAB_SERVER ? test.skip : test)('a ping deleted since it was written is not sent, even when an administrator sends it again', { timeout: 120000 }, async (t) => {
    assert.equal((await resendAfterDelete(t)).length, 0, 'its text never reaches b');
  });

  cf('counterfactual: without the check at sending, sending again brings a deleted ping back', { timeout: 120000 }, async (t) => {
    const rows = await resendAfterDelete(t, { patches: { a: [['  const stop = federationRowStopReason(row);', '  const stop = null;']] } });
    assert.equal(rows.length, 1, 'the deleted text arrives on b');
  });

  // --------------------------------- review of 3A (Codex, 2026-12-09)
  //
  // Five ways d518824 could still lose or misreport a message. Each test
  // fails against d518824's server (CORTEX_LAB_SERVER=<d518824>/server) for
  // the reason in its name, and passes on the correction.

  test('[review 3A] a broadcast whose history fails part-way is retried whole, not half-applied', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const made = await L.api('a', 'POST', '/api/waves', { as: 'alice', body: { title: 'Broadcast history', privacy: 'private' } });
    assert.ok(made.body?.id, JSON.stringify(made.body));
    await post(L, 'a', 'alice', made.body.id, 'history one');
    await post(L, 'a', 'alice', made.body.id, 'history two');
    L.fault('b', 'cacheRemotePing');   // the first history ping fails to store
    const r = await L.api('a', 'POST', `/api/waves/${made.body.id}/broadcast`, { as: 'admin', body: { everyone: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await L.waitFor(() => L.link('a', 'b').inbox('wave_broadcast').length >= 1, 'the first try');
    await passTime(L, [6, 26]);
    await L.waitFor(() => pingOn(L, 'b', 'history ').length === 2, 'both history pings on b', 10000);
  });

  test('[review 3A] a refusal whose answer was lost stays a refusal when the retry is a duplicate', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    // a believes b subscribed to its alerts; b has no such subscription, so
    // it refuses them for good.
    L.sql('a', "INSERT INTO alert_subscribers (id, subscriber_node, categories, created_at) VALUES ('lab-sub', 'b.example', '[\"system\"]', datetime('now'))");
    L.link('a', 'b').set('ambiguous');   // b records the refusal; a never hears it
    const now = Date.now();
    const made = await L.api('a', 'POST', '/api/admin/alerts', { as: 'admin', body: {
      title: 'Lab alert', content: 'refused there', priority: 'info', category: 'system', scope: 'federated',
      startTime: new Date(now - MIN).toISOString(), endTime: new Date(now + 60 * MIN).toISOString(),
    } });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    await L.waitFor(() => L.link('a', 'b').inbox('alert_broadcast').some(e => /^lost/.test(String(e.status))), 'the lost answer');
    L.link('a', 'b').set('pass');
    await passTime(L, [6]);
    await L.waitFor(() => L.link('a', 'b').inbox('alert_broadcast').length >= 2, 'the retry');
    await L.sleep(1000);
    const rows = L.sql('a', "SELECT status FROM federation_queue WHERE message_type = 'alert_broadcast'");
    assert.deepEqual(rows.map(r => r.status), ['rejected'], 'recorded as refused, not delivered');
  });

  test('[review 3A] an answer whose body stalls does not hold the queue', { timeout: 180000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b', 'c'], users: { a: ['alice'], b: ['bob'], c: ['carol'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob'], ['c', 'carol']] });
    // A first try reaches a link only after the post has answered: wait for
    // each, so no mode changes under one and nothing is in flight when the
    // clock moves.
    const tried = (to, ping) => L.link('a', to).inbox('new_ping').some(e => e.id?.includes(ping.body.id) && e.status !== null);
    L.link('a', 'b').set('down');
    const first = await post(L, 'a', 'alice', w.id, 'first for b');   // the oldest row, b's
    await L.waitFor(() => tried('b', first) && tried('c', first), 'the first tries of the first ping');
    assert.equal(pingOn(L, 'c', 'first for b').length, 1);
    L.link('a', 'c').set('down');
    const second = await post(L, 'a', 'alice', w.id, 'second for both');
    await L.waitFor(() => tried('c', second), 'the first try to c');
    await L.sleep(500);   // b's is held, not tried: b failed a moment ago
    L.link('a', 'b').set('stall');
    L.link('a', 'c').set('pass');
    await L.advance(6 * MIN);
    // The queue reaches b's row first; b's answer never finishes.
    await L.waitFor(() => pingOn(L, 'c', 'second for both').length === 1, 'c served despite b', 45000);
  });

  test('[review 3A] a 2xx that is not the inbox acknowledging is not taken as delivery', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.link('a', 'b').set('not-ack');
    await post(L, 'a', 'alice', w.id, 'behind a page');
    await L.waitFor(() => L.link('a', 'b').inbox('new_ping').length >= 1, 'the first try');
    await L.sleep(500);
    const row = L.sql('a', "SELECT status, last_error FROM federation_queue WHERE message_type = 'new_ping'")[0];
    assert.notEqual(row.status, 'delivered', 'a page is not an acknowledgement');
    assert.equal(/<|script|page in the way/.test(row.last_error || ''), false, `the stored reason is not the raw body: ${row.last_error}`);
    L.link('a', 'b').set('pass');
    await passTime(L, [6, 26]);
    await L.waitFor(() => pingOn(L, 'b', 'behind a page').length === 1, 'the ping on b', 10000);
  });

  test('[review 3A] a broadcast that waited is sent as the wave is now, not as it was', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const made = await L.api('a', 'POST', '/api/waves', { as: 'alice', body: { title: 'Waiting broadcast', privacy: 'private' } });
    assert.ok(made.body?.id, JSON.stringify(made.body));
    await post(L, 'a', 'alice', made.body.id, 'still here');
    const gone = await post(L, 'a', 'alice', made.body.id, 'deleted meanwhile');
    L.link('a', 'b').set('down');
    assert.equal((await L.api('a', 'POST', `/api/waves/${made.body.id}/broadcast`, { as: 'admin', body: { everyone: true } })).status, 200);
    await L.waitFor(() => L.link('a', 'b').inbox('wave_broadcast').length >= 1, 'the first try');
    // b is not yet one of the wave's servers, so the deletion is not sent to it.
    assert.ok((await L.api('a', 'DELETE', `/api/pings/${gone.body.id}`, { as: 'alice' })).status < 300);
    L.link('a', 'b').set('pass');
    await passTime(L, [6, 26]);
    await L.waitFor(() => pingOn(L, 'b', 'still here').length === 1, 'the wave on b', 10000);
    assert.equal(pingOn(L, 'b', 'deleted meanwhile').filter(r => !r.deleted).length, 0, 'the deleted ping does not arrive with it');
  });

  test('[review 3A] a ping and its outbox rows commit together: a crash between them loses nothing', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.crashIn('a', 'queueFederationMessage');
    await L.api('a', 'POST', '/api/pings', { as: 'alice', body: { wave_id: w.id, content: 'crash between' } }).catch(() => null);
    await L.waitExit('a');
    await L.start('a');
    await passTime(L, [6, 26]);
    const onA = L.sql('a', "SELECT id FROM pings WHERE content LIKE '%crash between%' AND deleted = 0").length;
    const onB = pingOn(L, 'b', 'crash between').length;
    // Either the ping never happened (and the poster saw it fail), or it reached b.
    assert.ok(onA === 0 || onB === 1, `on a: ${onA}, on b: ${onB} (committed here, never sent)`);
  });

  // ------------------------------------------- review 3A, round 2
  // An enqueue that fails inside a helper must reach the transaction, and a
  // promotion must queue for whoever the broadcast itself would.

  test('[review 3A r2] an invitation whose outbox row cannot be written is not kept without it', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const title = `Lab invite ${Date.now()}`;
    L.fault('a', 'queueFederationMessage');
    const made = await L.api('a', 'POST', '/api/waves', { as: 'alice', body: { title, privacy: 'private', participants: ['@bob@b.example'] } }).catch(() => null);
    const waveId = made?.body?.id || L.sql('a', 'SELECT id FROM waves WHERE title = ?', title)[0]?.id;
    assert.ok(waveId, 'the wave itself is made');
    await L.sleep(500);
    if (L.exited('a')) await L.start('a');
    await passTime(L, [6, 26]);
    const kept = L.sql('a', "SELECT id FROM remote_wave_invitations WHERE wave_id = ?", waveId).length;
    const onB = (await L.api('b', 'GET', '/api/wave-invitations', { as: 'bob' })).body?.invitations?.length || 0;
    // Either nobody was invited (and the answer says so), or bob's server has the question.
    assert.ok(kept === 0 || onB === 1, `kept on a: ${kept}, on b: ${onB} (a question nobody will ever be asked)`);
    if (kept === 0) assert.deepEqual(made?.body?.notInvited, ['@bob@b.example'], 'the answer says who was not invited');
  });

  test('[review 3A r2] a settings change whose broadcast row cannot be written rolls back', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    L.fault('a', 'queueFederationMessage');
    const r = await L.api('a', 'PUT', `/api/waves/${w.id}`, { as: 'alice', body: { pingTtl: 3600 } }).catch(() => null);
    await L.sleep(500);
    if (L.exited('a')) await L.start('a');
    await passTime(L, [6, 26]);
    const onA = L.sql('a', 'SELECT ping_ttl FROM waves WHERE id = ?', w.id)[0]?.ping_ttl ?? null;
    const onB = L.sql('b', 'SELECT ping_ttl FROM waves WHERE id = ?', w.copies.b)[0]?.ping_ttl ?? null;
    assert.equal(onA, onB, `timer on a: ${onA}, on b: ${onB} (changed here, never sent)`);
    if (onA === null) assert.equal(r?.status, 500, 'the change is refused, not left hanging');
  });

  test('[review 3A r2] a wave promoted while its only ally is suspended reaches it once restored', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const set = (status) => L.api('a', 'PUT', '/api/admin/federation/nodes/fed-b', { as: 'admin', stepUp: true, body: { status } });
    const title = `Lab promoted ${Date.now()}`;
    const made = await L.api('a', 'POST', '/api/waves', { as: 'admin', body: { title, privacy: 'private' } });
    assert.ok(made.body?.id, `wave not made: ${made.status}`);
    assert.equal((await set('suspended')).status, 200);
    const promoted = await L.api('a', 'PUT', `/api/waves/${made.body.id}`, { as: 'admin', body: { privacy: 'crossServer' } });
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    await passTime(L, [6, 26]);
    assert.equal(L.link('a', 'b').inbox('wave_broadcast').length, 0, 'nothing is sent to a suspended ally');
    assert.equal((await set('active')).status, 200);
    await passTime(L, [1, 6]);
    await L.waitFor(() => L.sql('b', 'SELECT id FROM waves WHERE title = ?', title).length === 1, 'the promoted wave on b, after the ally was restored');
  });

  test('[review 3A r3] leaving a copy whose notice cannot be written is refused, and the server stays up', { timeout: 120000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const bobId = L.sql('b', "SELECT id FROM users WHERE handle = 'bob'")[0].id;
    L.fault('b', 'queueFederationMessage');
    const r = await L.api('b', 'DELETE', `/api/waves/${w.copies.b}/participants/${bobId}`, { as: 'bob' }).catch(err => ({ status: null, error: err.message }));
    await L.sleep(500);
    assert.equal(L.exited('b'), false, 'b is still running');
    assert.equal(r.status, 500, `refused: ${JSON.stringify(r)}`);
    const stillIn = (await L.api('b', 'GET', `/api/waves/${w.copies.b}`, { as: 'bob' })).status;
    assert.equal(stillIn, 200, 'nothing half-done: bob is still in the copy, and can leave again');
  });

  // ------------------------------------------- what administrators see

  (process.env.CORTEX_LAB_SERVER ? test.skip : test)('administrators see what was refused or expired, and can send an expired one again', { timeout: 180000 }, async (t) => {
    const L = await lab.createLab(t, { nodes: ['a', 'b'], users: { a: ['alice'], b: ['bob'] } });
    const w = await L.sharedWave({ origin: 'a', owner: 'alice', people: [['b', 'bob']] });
    const report = async () => (await L.api('a', 'GET', '/api/admin/federation/queue', { as: 'admin' })).body;

    assert.equal((await L.api('a', 'GET', '/api/admin/federation/queue', { as: 'alice' })).status, 403, 'administrators only');

    L.link('a', 'b').set('status:403');
    await post(L, 'a', 'alice', w.id, 'refused one');
    await L.waitFor(async () => (await report()).outgoingProblems.some(p => p.status === 'rejected'), 'the refusal in the report');
    const refused = (await report()).outgoingProblems.find(p => p.status === 'rejected');
    assert.match(refused.lastError, /HTTP 403/);
    assert.equal(JSON.stringify(await report()).includes('refused one'), false, 'no message content in the report');
    assert.equal((await L.api('a', 'POST', `/api/admin/federation/queue/${refused.id}/retry`, { as: 'admin' })).status, 409, 'a refusal is not sent again');

    L.link('a', 'b').set('down');
    await post(L, 'a', 'alice', w.id, 'expired one');
    await passTime(L, [8 * 24 * 60]);
    const expired = await L.waitFor(async () => (await report()).outgoingProblems.find(p => p.status === 'expired'), 'the expiry in the report');
    assert.equal(pingOn(L, 'b', 'expired one').length, 0);
    L.link('a', 'b').set('pass');
    assert.equal((await L.api('a', 'POST', `/api/admin/federation/queue/${expired.id}/retry`, { as: 'alice' })).status, 403);
    assert.equal((await L.api('a', 'POST', `/api/admin/federation/queue/${expired.id}/retry`, { as: 'admin' })).status, 200);
    await L.waitFor(() => pingOn(L, 'b', 'expired one').length === 1, 'the resent message on b');
  });
}
