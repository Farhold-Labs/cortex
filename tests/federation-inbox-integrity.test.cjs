'use strict';

// The federation inbox acknowledges only what it applied (CORTEX-FED-001).
//
// A 2xx from /api/federation/inbox makes the sender stop retrying. Until
// this change the inbox wrote a row on arrival and answered any later copy of
// that id "duplicate", so a message whose handling failed was acknowledged on
// the retry and lost. Deduplication was by id alone, so one ally could
// suppress another's message by sending its id first.
//
// Every scenario runs against a disposable server with a throwaway database.
// The allies are fake: this test holds their private keys and signs real
// envelopes, which the server verifies as it would an ally's. Faults are
// added to the server copy only, never to the repository: a named database
// method throws once when a file of that name exists in the data directory.
// Each counterfactual removes one part of the fix from the copy, by text,
// and shows that its scenario then fails the way the finding described.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const SERVER_JS = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
const Sqlite = require(path.join(root, 'server/node_modules/better-sqlite3'));
const INBOX = '/api/federation/inbox';

function rsa() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}
const KEYS = { 'member.example': rsa(), 'other.example': rsa(), 'stranger.example': rsa(), host: rsa() };

function signed({ host, body, privateKey, nodeName }) {
  const bodyString = JSON.stringify(body);
  const digest = `SHA-256=${crypto.createHash('sha256').update(bodyString).digest('base64')}`;
  const date = new Date().toUTCString();
  const signer = crypto.createSign('RSA-SHA256');
  signer.update([`(request-target): post ${INBOX}`, `host: ${host}`, `date: ${date}`, `digest: ${digest}`].join('\n'));
  return {
    headers: {
      'Content-Type': 'application/json', Date: date, Digest: digest,
      Signature: `keyId="https://${nodeName}/api/federation/identity#main-key",algorithm="rsa-sha256",` +
        `headers="(request-target) host date digest",signature="${signer.sign(privateKey, 'base64')}"`,
    },
    bodyString,
  };
}

/** Replace one exact piece of the server copy, and fail loudly if it isn't there exactly once. */
function patch(source, [from, to]) {
  const n = source.split(from).length - 1;
  if (n !== 1) throw new Error(`patch target found ${n} times: ${from.slice(0, 80)}`);
  return source.replace(from, to);
}

// Test-only hooks, appended to the copy: faults, and a count of live updates
// actually sent (after any deferral), written where the test can read it.
const HOOKS = `
;(() => {
  const dataDir = path.join(process.cwd(), 'data');
  for (const m of ['cacheRemotePing', 'markWaveRekeyNeeded', 'finishFederationInbox', 'recordFederationInboxAttempt']) {
    const orig = db[m].bind(db);
    db[m] = (...a) => {
      const f = path.join(dataDir, 'fail-' + m);
      if (fs.existsSync(f)) { fs.unlinkSync(f); throw new Error('injected fault in ' + m); }
      return orig(...a);
    };
  }
  // Counted when it really goes out: a call held back for after the commit
  // is counted when it runs, and one that is never run is never counted.
  const real = broadcastToWave;
  broadcastToWave = (waveId, message, ex) => {
    const before = inboxEffects ? inboxEffects.length : -1;
    const r = real(waveId, message, ex);
    const heldBack = inboxEffects && inboxEffects.length > before;
    if (!heldBack) fs.appendFileSync(path.join(dataDir, 'effects.log'), JSON.stringify({ waveId, type: message.type }) + '\\n');
    return r;
  };
})();
server.on('listening', () => console.log('INBOX_PORT=' + server.address().port));
`;

async function startServer(t, { patches = [], extra = '', seed = null } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-inbox-'));
  const serverDir = path.join(temp, 'server');
  fs.mkdirSync(serverDir);
  for (const name of fs.readdirSync(path.join(root, 'server'))) {
    if (/\.(js|sql)$/.test(name) || name === 'package.json') fs.copyFileSync(path.join(root, 'server', name), path.join(serverDir, name));
  }
  fs.cpSync(path.join(root, 'server/lib'), path.join(serverDir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(serverDir, 'node_modules'), 'dir');
  const dataDir = path.join(serverDir, 'data');
  fs.mkdirSync(dataDir);
  let source = SERVER_JS;
  for (const p of patches) source = patch(source, p);
  fs.writeFileSync(path.join(serverDir, 'server.js'), source + HOOKS + extra);

  // A third ally that only records what it is sent, so relays are counted.
  const relayed = [];
  const relayServer = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; });
    req.on('end', () => { try { relayed.push(JSON.parse(b || '{}')); } catch { /* not ours */ } res.setHeader('Content-Type', 'application/json'); res.end('{"success":true}'); });
  });
  await new Promise(r => relayServer.listen(0, '127.0.0.1', r));

  const dbPath = path.join(dataDir, 'farhold.db');
  const { DatabaseSQLite } = await import(path.join(serverDir, 'database-sqlite.js'));
  const setup = new DatabaseSQLite({ dbPath });
  const hash = require(path.join(root, 'server/node_modules/bcryptjs')).hashSync('Review123!', 4);
  setup.createUser({ id: 'host-user', handle: 'host', email: 'host@example.test', passwordHash: hash, displayName: 'Host' });
  setup.setServerIdentity({ nodeName: 'host.example', publicKey: KEYS.host.publicKey, privateKey: KEYS.host.privateKey });
  const now = new Date().toISOString();
  const relayBase = `http://127.0.0.1:${relayServer.address().port}`;
  KEYS['relay.example'] = KEYS['relay.example'] || rsa();
  for (const node of ['member.example', 'other.example', 'stranger.example', 'relay.example']) {
    setup.db.prepare(`INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, protocol_version, created_at)
                      VALUES (?, ?, ?, ?, 'active', 4, ?)`)
      .run(`fed-${node}`, node, node === 'relay.example' ? relayBase : `https://${node}`, KEYS[node].publicKey, now);
  }
  // Our wave, encrypted, with member.example, other.example and relay.example
  // in it; someone from member.example is one of its people.
  const wave = setup.createWave({ title: 'Hosted here', createdBy: 'host-user', privacy: 'private' });
  setup.db.prepare("UPDATE waves SET federation_state = 'origin', encrypted = 1 WHERE id = ?").run(wave.id);
  for (const n of ['member.example', 'other.example', 'relay.example']) setup.addWaveFederationNode(wave.id, n);
  setup.addWaveRemoteMember(wave.id, { nodeName: 'member.example', handle: 'leaver' });
  // And a plain one, for pings: plain text into the encrypted one is refused.
  const plain = setup.createWave({ title: 'Plain here', createdBy: 'host-user', privacy: 'private' });
  setup.db.prepare("UPDATE waves SET federation_state = 'origin' WHERE id = ?").run(plain.id);
  for (const n of ['member.example', 'other.example', 'relay.example']) setup.addWaveFederationNode(plain.id, n);
  // pingBody()'s authors: one of its people on each (v2.185.8).
  for (const n of ['member.example', 'other.example']) setup.addWaveRemoteMember(plain.id, { nodeName: n, handle: 'them', remoteUserId: `${n}-1` });
  if (seed) seed(setup.db);
  setup.db.close();

  let output = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
      USE_SQLITE: 'true', JWT_SECRET: 'isolated-federation-inbox-key',
      FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example', SEED_DEMO_DATA: 'false',
      RATE_LIMIT_API_MAX: '10000', RATE_LIMIT_LOGIN_MAX: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { output += b; });
  child.stderr.on('data', b => { output += b; });
  t.after(() => { child.kill('SIGKILL'); relayServer.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const deadline = Date.now() + 20000;
  while (!/INBOX_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const host = `127.0.0.1:${output.match(/INBOX_PORT=(\d+)/)[1]}`;

  const send = async (nodeName, body) => {
    const { headers, bodyString } = signed({ host, body, privateKey: KEYS[nodeName].privateKey, nodeName });
    const res = await fetch(`http://${host}${INBOX}`, { method: 'POST', headers, body: bodyString });
    assert.notEqual(res.status, 401, 'signature refused: the fixture is wrong, not the server');
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const read = (sql, ...a) => { const d = new Sqlite(dbPath, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
  const fault = (m) => fs.writeFileSync(path.join(dataDir, 'fail-' + m), '');
  const effects = (type) => {
    const f = path.join(dataDir, 'effects.log');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(e => !type || e.type === type) : [];
  };
  const settle = async (cond, ms = 4000) => { const d = Date.now() + ms; while (!cond() && Date.now() < d) await new Promise(r => setTimeout(r, 25)); await new Promise(r => setTimeout(r, 300)); };
  return { send, read, fault, effects, relayed, settle, wave, plain, output: () => output };
}

const pingBody = (envelopeId, waveId, pingId, nodeName = 'member.example') => ({
  id: envelopeId, type: 'new_ping', protocolVersion: 4,
  payload: {
    ping: { id: pingId, authorId: `${nodeName}-1`, content: 'hello from an ally', createdAt: new Date().toISOString() },
    originWaveId: waveId,
    author: { id: `${nodeName}-1`, nodeName, handle: 'them', displayName: 'Them' },
  },
});
const leftBody = (envelopeId, waveId) => ({ id: envelopeId, type: 'wave_member_left', protocolVersion: 4, payload: { originWaveId: waveId, handle: 'leaver', remaining: 1 } });

// The fix, in pieces, for the counterfactuals.
const ACK_ON_SEEN = [
  ["    if (seen === 'processed' || seen === 'rejected') return res.json(inboxDuplicateAnswer(seen));",
   "    if (seen) return res.json({ success: true, duplicate: true });"],
];
const NO_TRANSACTION = [
  ['  return db.db?.transaction ? db.db.transaction(fn)() : fn();', '  return fn();'],
];
const NO_DEFERRAL = [
  ['  if (inboxEffects) { inboxEffects.push(fn); return true; }', ''],
];
const ID_ONLY_HOOK = `
db.federationInboxStatus = (from, id) => db.db.prepare('SELECT status FROM federation_inbox_receipts WHERE envelope_id = ?').get(id)?.status ?? null;
`;
const INJECT_AWAIT = [
  ['    db.recordFederationInboxAttempt({ sourceNode: from, id, messageType: type });',
   '    await new Promise(r => setTimeout(r, 400));\n    db.recordFederationInboxAttempt({ sourceNode: from, id, messageType: type });'],
];
const NO_INNER_GUARDS = [
  ["      if (now === 'processed' || now === 'rejected') return { duplicate: now };", ''],
];
// ... and without the receipt's own guard (it finishes only a waiting receipt).
const NO_FINISH_GUARD_HOOK = `
db.finishFederationInbox = (from, id, status, reason = null) => db.db.prepare(
  'UPDATE federation_inbox_receipts SET status = ?, processed_at = ?, last_error = ? WHERE source_node = ? AND envelope_id = ?'
).run(status, new Date().toISOString(), reason, from, id);
`;

// --- Scenario 1: a failure, then the sender's retry ------------------------

async function failThenRetry(t, opts) {
  const s = await startServer(t, opts);
  const env = `new_ping-${crypto.randomUUID()}`;
  s.fault('cacheRemotePing');
  const first = await s.send('member.example', pingBody(env, s.plain.id, 'p-retry'));
  const second = await s.send('member.example', pingBody(env, s.plain.id, 'p-retry'));
  await s.settle(() => s.relayed.length > 0);
  const third = await s.send('member.example', pingBody(env, s.plain.id, 'p-retry'));
  await s.settle(() => false, 300);
  return { s, first, second, third, rows: s.read('SELECT id FROM remote_pings WHERE id = ?', 'p-retry'),
    relays: s.relayed.filter(e => e?.payload?.ping?.id === 'p-retry').length };
}

test('a message whose handling failed is applied on the retry, once, and relayed once', { timeout: 60000 }, async (t) => {
  const r = await failThenRetry(t);
  assert.equal(r.first.status, 500, 'the failed try must not be acknowledged');
  assert.equal(r.second.status, 200);
  assert.equal(r.second.body.processed, true, 'the retry is applied, not called a duplicate');
  assert.equal(r.rows.length, 1, 'the ping is stored');
  assert.equal(r.relays, 1, 'relayed once, after the commit');
  assert.equal(r.third.body.duplicate, true, 'a copy after it was applied is a duplicate');
  const [rc] = r.s.read("SELECT status, attempts, last_error FROM federation_inbox_receipts WHERE source_node = 'member.example'");
  assert.equal(rc.status, 'processed');
  assert.equal(rc.attempts, 2, 'both tries are counted');
});

test('counterfactual: answering "duplicate" for a message only seen loses it', { timeout: 60000 }, async (t) => {
  const r = await failThenRetry(t, { patches: ACK_ON_SEEN });
  assert.equal(r.first.status, 500);
  assert.equal(r.second.body.duplicate, true, 'the retry is acknowledged as a duplicate');
  assert.equal(r.rows.length, 0, 'and the ping is never stored: the finding');
  assert.equal(r.relays, 0);
});

test('a failure is recorded where it can be seen, with why', { timeout: 60000 }, async (t) => {
  const s = await startServer(t);
  s.fault('cacheRemotePing');
  const env = `new_ping-${crypto.randomUUID()}`;
  assert.equal((await s.send('member.example', pingBody(env, s.plain.id, 'p-seen'))).status, 500);
  const [rc] = s.read('SELECT status, attempts, last_error FROM federation_inbox_receipts WHERE envelope_id = ?', env);
  assert.equal(rc.status, 'received', 'tried and not applied');
  assert.equal(rc.attempts, 1);
  assert.match(rc.last_error, /injected fault in cacheRemotePing/);
});

test('when the receipt itself cannot be written, the message is not acknowledged, and the retry is applied', { timeout: 60000 }, async (t) => {
  const s = await startServer(t);
  s.fault('recordFederationInboxAttempt');
  const env = `new_ping-${crypto.randomUUID()}`;
  const first = await s.send('member.example', pingBody(env, s.plain.id, 'p-receipt'));
  assert.equal(first.status, 500, 'answered, not left hanging, and not acknowledged');
  assert.equal(s.read("SELECT id FROM remote_pings WHERE id = 'p-receipt'").length, 0);
  assert.equal((await s.send('member.example', pingBody(env, s.plain.id, 'p-receipt'))).body.processed, true);
});

// --- Scenario 2: all of a message's writes, or none -----------------------

async function partialFailure(t, opts) {
  const s = await startServer(t, opts);
  const env = `wave_member_left-${crypto.randomUUID()}`;
  s.fault('markWaveRekeyNeeded');   // after the member row is removed
  const first = await s.send('member.example', leftBody(env, s.wave.id));
  const afterFirst = s.read('SELECT handle FROM wave_remote_members WHERE wave_id = ?', s.wave.id).length;
  const second = await s.send('member.example', leftBody(env, s.wave.id));
  await s.settle(() => s.effects('wave_updated').length > 0, 1500);
  return { s, first, second, afterFirst,
    members: s.read('SELECT handle FROM wave_remote_members WHERE wave_id = ?', s.wave.id).length,
    rekey: s.read('SELECT rekey_needed_at FROM wave_key_metadata WHERE wave_id = ?', s.wave.id)[0]?.rekey_needed_at || null,
    updates: s.effects('wave_updated').length };
}

test('someone leaving, when the first try fails partway: nothing stays from it, and the retry removes them and asks for a new key', { timeout: 60000 }, async (t) => {
  const r = await partialFailure(t);
  assert.equal(r.first.status, 500);
  assert.equal(r.afterFirst, 1, 'the removal made before the fault was rolled back');
  assert.equal(r.second.body.processed, true);
  assert.equal(r.members, 0, 'they are removed');
  assert.ok(r.rekey, 'and the wave is marked for a new key without them');
  assert.equal(r.updates, 1, 'one live update, from the applied try only');
});

test('counterfactual: without the transaction, the retry finds them gone and never asks for a new key', { timeout: 60000 }, async (t) => {
  const r = await partialFailure(t, { patches: NO_TRANSACTION });
  assert.equal(r.first.status, 500);
  assert.equal(r.afterFirst, 0, 'the first try left its removal behind');
  assert.equal(r.members, 0);
  assert.equal(r.rekey, null, 'the key they held is never renewed');
});

// --- Scenario 3: live updates and messages out only after the commit ---------

async function failAtCommit(t, opts) {
  const s = await startServer(t, opts);
  const env = `wave_member_left-${crypto.randomUUID()}`;
  s.fault('finishFederationInbox');  // the last step before the commit
  const first = await s.send('member.example', leftBody(env, s.wave.id));
  await s.settle(() => false, 400);
  const afterFirst = s.effects('wave_updated').length;
  const second = await s.send('member.example', leftBody(env, s.wave.id));
  await s.settle(() => s.effects('wave_updated').length > afterFirst, 1500);
  return { first, second, afterFirst, total: s.effects('wave_updated').length };
}

test('a try rolled back at the last step sends no live update; the applied retry sends one', { timeout: 60000 }, async (t) => {
  const r = await failAtCommit(t);
  assert.equal(r.first.status, 500);
  assert.equal(r.afterFirst, 0, 'nothing went out for writes that were rolled back');
  assert.equal(r.second.body.processed, true);
  assert.equal(r.total, 1);
});

test('counterfactual: without holding them back, a rolled-back try still notifies, and the retry notifies again', { timeout: 60000 }, async (t) => {
  const r = await failAtCommit(t, { patches: NO_DEFERRAL });
  assert.equal(r.afterFirst, 1, 'an update for a change that was rolled back');
  assert.equal(r.total, 2, 'and a second for the same change');
});

// --- Scenario 4: an id means something only with its sender -----------------

async function sameIdTwoAllies(t, extra) {
  const s = await startServer(t, { extra });
  const env = `new_ping-shared-${crypto.randomUUID()}`;
  const a = await s.send('member.example', pingBody(env, s.plain.id, 'p-from-member', 'member.example'));
  const b = await s.send('other.example', pingBody(env, s.plain.id, 'p-from-other', 'other.example'));
  return { a, b, stored: s.read("SELECT id FROM remote_pings WHERE id IN ('p-from-member', 'p-from-other') ORDER BY id").map(r => r.id) };
}

test('the same envelope id from two allies: each message is applied', { timeout: 60000 }, async (t) => {
  const r = await sameIdTwoAllies(t);
  assert.equal(r.a.body.processed, true);
  assert.equal(r.b.body.processed, true, "one ally's id does not stand for another's message");
  assert.deepEqual(r.stored, ['p-from-member', 'p-from-other']);
});

test('counterfactual: deduplicating by id alone lets one ally suppress another', { timeout: 60000 }, async (t) => {
  const r = await sameIdTwoAllies(t, ID_ONLY_HOOK);
  assert.equal(r.b.body.duplicate, true);
  assert.deepEqual(r.stored, ['p-from-member'], "other.example's message is lost");
});

// --- Scenario 5: refused for good, and recorded ----------------------------

test('a message that can never be applied is refused, recorded with why, and not tried again', { timeout: 60000 }, async (t) => {
  const s = await startServer(t);
  const env = `new_ping-${crypto.randomUUID()}`;
  // stranger.example is paired but not in the wave.
  const first = await s.send('stranger.example', pingBody(env, s.plain.id, 'p-stranger', 'stranger.example'));
  assert.equal(first.status, 200, 'acknowledged, so the sender stops');
  assert.equal(first.body.rejected, true);
  const [rc] = s.read('SELECT status, last_error FROM federation_inbox_receipts WHERE envelope_id = ?', env);
  assert.equal(rc.status, 'rejected');
  assert.equal(rc.last_error, 'sender has not joined this wave');
  assert.equal(s.read("SELECT id FROM remote_pings WHERE id = 'p-stranger'").length, 0);
  const again = await s.send('stranger.example', pingBody(env, s.plain.id, 'p-stranger', 'stranger.example'));
  assert.equal(again.body.duplicate, true);
  // Review of 3A: the duplicate repeats the refusal, so a sender whose first
  // answer was lost does not take it for delivery.
  assert.equal(again.body.rejected, true, 'the duplicate says it was refused');
});

// --- Scenario 6: two copies at once (owner direction: don't rely on no await) --

async function concurrent(t, patches, extra = '') {
  // Someone else there stays, so their server is still in the wave for the second (v2.185.8).
  const seed = (d) => d.prepare("INSERT INTO wave_remote_members (wave_id, node_name, handle, joined_at) SELECT id, 'member.example', 'stays', created_at FROM waves WHERE title = 'Hosted here'").run();
  const s = await startServer(t, { patches, extra, seed });
  const env = `wave_member_left-${crypto.randomUUID()}`;
  const [a, b] = await Promise.all([s.send('member.example', leftBody(env, s.wave.id)), s.send('member.example', leftBody(env, s.wave.id))]);
  await s.settle(() => s.effects('wave_updated').length > 1, 1500);
  return { statuses: [a.status, b.status].sort(), bodies: [a.body, b.body], updates: s.effects('wave_updated').length };
}

test('two copies arriving together, with an await between the check and the transaction: applied once', { timeout: 60000 }, async (t) => {
  const r = await concurrent(t, INJECT_AWAIT);
  assert.deepEqual(r.statuses, [200, 200]);
  assert.equal(r.bodies.filter(b => b.processed).length, 1, 'one is applied');
  assert.equal(r.bodies.filter(b => b.duplicate).length, 1, 'the other is a duplicate');
  assert.equal(r.updates, 1);
});

test('counterfactual: without the checks inside the transaction, both copies are applied', { timeout: 60000 }, async (t) => {
  const r = await concurrent(t, [...INJECT_AWAIT, ...NO_INNER_GUARDS], NO_FINISH_GUARD_HOOK);
  assert.equal(r.updates, 2, 'applied twice');
});

// --- The handler's shape -----------------------------------------------------

test('the inbox handler applies messages inside a synchronous transaction', () => {
  const start = SERVER_JS.indexOf('    outcome = inboxTransaction(() => {');
  const end = SERVER_JS.indexOf('      db.finishFederationInbox(from, id,', start);
  assert.ok(start > 0 && end > start, 'the transaction and its receipt are where this test expects');
  // better-sqlite3 would throw on a promise anyway; this names the rule.
  assert.doesNotMatch(SERVER_JS.slice(start, end), /\bawait\b/, 'no await inside the inbox transaction');
});

// --- Messages that arrived before the upgrade ----------------------------------

test('rows from before the upgrade: applied ones stay duplicates, failed ones are applied, and only for their own sender', { timeout: 60000 }, async (t) => {
  const at = new Date().toISOString();
  const s = await startServer(t, { seed: (d) => {
    const row = d.prepare("INSERT INTO federation_inbox_log (id, source_node, message_type, received_at, processed_at, status) VALUES (?, ?, 'new_ping', ?, ?, ?)");
    row.run('old-applied', 'member.example', at, at, 'processed');
    row.run('old-failed', 'member.example', at, null, 'received');
    row.run('old-elsewhere', 'other.example', at, at, 'processed');
  } });
  assert.match(s.output(), /1 earlier message\(s\) were received but never applied/, 'the earlier loss is reported at start');
  assert.equal((await s.send('member.example', pingBody('old-applied', s.plain.id, 'p-old-1'))).body.duplicate, true);
  assert.equal((await s.send('member.example', pingBody('old-failed', s.plain.id, 'p-old-2'))).body.processed, true, 'a retry of an earlier failure is applied');
  assert.equal((await s.send('member.example', pingBody('old-elsewhere', s.plain.id, 'p-old-3'))).body.processed, true, "another ally's earlier id doesn't count");
  assert.deepEqual(s.read("SELECT id FROM remote_pings WHERE id LIKE 'p-old-%' ORDER BY id").map(r => r.id), ['p-old-2', 'p-old-3']);
});
