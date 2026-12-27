'use strict';

// v2.185.1: replying to a ping from another server.
//
// pings.parent_id referenced pings(id), but a reply's parent may be a ping
// held in remote_pings. The insert switched foreign keys off around such a
// reply, which SQLite ignores inside a transaction, and since v2.183.0 every
// send commits in one (commitWithOutbox). So every reply to a ping from
// another server failed with "FOREIGN KEY constraint failed", on the wave's
// own server and on a copy (found in the owner's phone check of 2026-12-22).
//
// One real server (host.example) and fake, signed allies:
//   R1  on the wave's server, a reply to a traveller's ping is stored and sent
//   R2  on a copy, a reply to a ping from the wave's server is stored and sent
//   R3  a parent must be in the wave (or be its root ping): one in another
//       wave, or none, is refused 400 PARENT_NOT_IN_WAVE; a local one works.
//       The same for a bot's /api/bot/ping and its webhook (Codex r1)
//   M1  the migration rebuilds an older database's pings without the
//       reference: rows keep their rowids, search still finds them, nothing
//       that references a ping is lost, and a deleted parent still clears
//       its replies' parent_id
//   M2  the rebuild's own checks (Codex r1): a copy that would break a
//       reference, or leave the search index out of step with the rows, is
//       refused and the table left as it was
//   CF  with the reference left in place, R1 and R2 fail again; and with
//       the bot routes' checks removed, bots store replies to nothing

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const password = 'RemoteReply-1!';
const Database = require(path.join(root, 'server/node_modules/better-sqlite3'));

// The definition the fix removed, put back for the older database and the
// counterfactual.
const WITHOUT = '    wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,\n    parent_id TEXT,\n    author_id TEXT NOT NULL REFERENCES users(id),\n';
const WITH = '    wave_id TEXT NOT NULL REFERENCES waves(id) ON DELETE CASCADE,\n    parent_id TEXT REFERENCES pings(id) ON DELETE SET NULL,\n    author_id TEXT NOT NULL REFERENCES users(id),\n';
const MIGRATION = "if (this.db.prepare(`SELECT 1 FROM pragma_foreign_key_list('pings') WHERE \"from\" = 'parent_id'`).get()) {\n      this.rebuildPingsWithoutParentReference();";
function olderSchema(sql) {
  assert.equal(sql.split(WITHOUT).length, 2, 'fixture: pings.parent_id not found in schema.sql');
  const trigger = /CREATE TRIGGER IF NOT EXISTS pings_parent_set_null[\s\S]*?END;\n/;
  assert.ok(trigger.test(sql), 'fixture: the parent trigger not found in schema.sql');
  return sql.replace(WITHOUT, WITH).replace(trigger, '');
}

function signedRequest({ method, pathname, host, body, privateKey, nodeName }) {
  const bodyString = JSON.stringify(body);
  const digest = `SHA-256=${crypto.createHash('sha256').update(bodyString).digest('base64')}`;
  const date = new Date().toUTCString();
  const signingString = [`(request-target): ${method.toLowerCase()} ${pathname}`, `host: ${host}`, `date: ${date}`, `digest: ${digest}`].join('\n');
  const signature = crypto.createSign('RSA-SHA256').update(signingString).sign(privateKey, 'base64');
  return {
    headers: {
      'Content-Type': 'application/json', Date: date, Digest: digest,
      Signature: `keyId="https://${nodeName}/api/federation/identity#main-key",` +
                 `algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"`,
    },
    bodyString,
  };
}

const rsa = () => crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

/** Another server: records what it is sent, accepts what it is asked. */
async function fakePeer() {
  const got = [];
  const peer = { got };
  peer.srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let json = {};
      try { json = JSON.parse(body || '{}'); } catch { /* ignore */ }
      got.push({ path: req.url, body: json });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/federation/wave-invitations/answer') {
        return res.end(JSON.stringify({ ok: true, accepted: true, wave: { title: 'Theirs', audience: 'people' } }));
      }
      if (req.url === '/api/federation/wave-backfill') return res.end(JSON.stringify({ pings: [], hasMore: false }));
      res.end('{"success":true}');
    });
  });
  await new Promise(r => peer.srv.listen(0, '127.0.0.1', r));
  peer.base = `http://127.0.0.1:${peer.srv.address().port}`;
  peer.of = (type) => got.filter(m => m.body?.type === type).map(m => m.body.payload);
  return peer;
}

const BOT_CHECKS = [
  '    if (replyParentRefused(waveId, parentId)) return res.status(400).json(PARENT_NOT_IN_WAVE);\n\n    // The ping and its outbox rows commit together',
  '    if (replyParentRefused(waveId, replyTo)) return res.status(400).json(PARENT_NOT_IN_WAVE);\n',
];
async function run({ stripped = false, botsUnchecked = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remote-reply-'));
  const peer = await fakePeer();   // a wave's server, with bob in its wave
  const near = await fakePeer();   // zed's server, zed in alice's wave
  let child, output = '';
  try {
    const serverDir = path.join(temp, 'server');
    fs.mkdirSync(serverDir);
    for (const name of fs.readdirSync(path.join(root, 'server'))) {
      if (/\.(js|sql)$/.test(name) || name === 'package.json') fs.copyFileSync(path.join(root, 'server', name), path.join(serverDir, name));
    }
    fs.cpSync(path.join(root, 'server/lib'), path.join(serverDir, 'lib'), { recursive: true });
    fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(serverDir, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(serverDir, 'data'));
    if (stripped) {
      // The fix stripped: the reference stays, as in v2.185.0.
      const schema = path.join(serverDir, 'schema.sql');
      fs.writeFileSync(schema, olderSchema(fs.readFileSync(schema, 'utf8')));
      const dbFile = path.join(serverDir, 'database-sqlite.js');
      const src = fs.readFileSync(dbFile, 'utf8');
      assert.equal(src.split(MIGRATION).length, 2, 'counterfactual: the migration was not found');
      fs.writeFileSync(dbFile, src.replace(MIGRATION, 'if (false) {\n      this.rebuildPingsWithoutParentReference();'));
    }
    const f = path.join(serverDir, 'server.js');
    if (botsUnchecked) {
      // The bot routes as 21e6235 had them: no parent check.
      let src = fs.readFileSync(f, 'utf8');
      for (const check of BOT_CHECKS) {
        assert.equal(src.split(check).length, 2, 'counterfactual: a bot check was not found');
        src = src.replace(check, check.includes('outbox') ? '\n    // The ping and its outbox rows commit together' : '');
      }
      fs.writeFileSync(f, src);
    }
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + "\nserver.on('listening', () => console.log('REMOTE_REPLY_PORT=' + server.address().port));\n");

    const keys = { 'peer.example': rsa(), 'near.example': rsa() };
    const dbPath = path.join(serverDir, 'data/farhold.db');
    const { DatabaseSQLite } = await import(path.join(serverDir, 'database-sqlite.js'));
    const setup = new DatabaseSQLite({ dbPath });
    const hash = require(path.join(root, 'server/node_modules/bcryptjs')).hashSync(password, 4);
    for (const [id, handle] of [['u-alice', 'alice'], ['u-bob', 'bob'], ['u-boss', 'boss']]) {
      setup.createUser({ id, handle, email: `${handle}@example.test`, passwordHash: hash, displayName: handle });
    }
    setup.db.prepare("UPDATE users SET role = 'user'").run();
    setup.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'u-boss'").run();
    const ours = rsa();
    setup.setServerIdentity({ nodeName: 'host.example', publicKey: ours.publicKey, privateKey: ours.privateKey });
    const now = new Date().toISOString();
    for (const [node, base] of [['peer.example', peer.base], ['near.example', near.base]]) {
      setup.db.prepare(`INSERT INTO federation_nodes (id, node_name, base_url, public_key, status, created_at)
                        VALUES (?, ?, ?, ?, 'active', ?)`).run(`fed-${node}`, node, base, keys[node].publicKey, now);
    }
    const hasReference = !!setup.db.prepare(`SELECT 1 FROM pragma_foreign_key_list('pings') WHERE "from" = 'parent_id'`).get();
    setup.db.close();

    child = spawn(process.execPath, ['server.js'], {
      cwd: serverDir,
      env: {
        PATH: process.env.PATH, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0',
        USE_SQLITE: 'true', JWT_SECRET: 'isolated-remote-reply-key',
        FEDERATION_ENABLED: 'true', FEDERATION_NODE_NAME: 'host.example', SEED_DEMO_DATA: 'false',
        RATE_LIMIT_API_MAX: '10000', RATE_LIMIT_LOGIN_MAX: '100',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', b => { output += b; });
    child.stderr.on('data', b => { output += b; });
    const deadline = Date.now() + 20000;
    while (!/REMOTE_REPLY_PORT=(\d+)/.test(output)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error('startup failed: ' + output.slice(-4000));
      await new Promise(r => setTimeout(r, 50));
    }
    const host = `127.0.0.1:${output.match(/REMOTE_REPLY_PORT=(\d+)/)[1]}`;
    const base = `http://${host}`;
    const api = async (method, urlPath, { token, body } = {}) => {
      const res = await fetch(base + urlPath, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try { json = await res.json(); } catch { /* none */ }
      return { status: res.status, body: json };
    };
    const login = async (handle) => (await api('POST', '/api/auth/login', { body: { handle, password } })).body.token;
    const alice = await login('alice'), bob = await login('bob'), boss = await login('boss');
    const signed = async (from, pathname, body) => {
      const { headers, bodyString } = signedRequest({ method: 'POST', pathname, host, body, privateKey: keys[from].privateKey, nodeName: from });
      const res = await fetch(base + pathname, { method: 'POST', headers, body: bodyString });
      assert.notEqual(res.status, 401, 'signature rejected — the fixture is wrong');
      let json = null;
      try { json = await res.json(); } catch { /* none */ }
      return { status: res.status, body: json };
    };
    const send = (from, type, payload) => signed(from, '/api/federation/inbox', { id: `env-${crypto.randomUUID()}`, type, payload });
    const settle = () => new Promise(r => setTimeout(r, 800));
    const reply = (token, waveId, parentId, content) => api('POST', '/api/pings', { token, body: { wave_id: waveId, content, parent_id: parentId } });
    const sentParent = (srv, id) => srv.of('new_ping').find(p => p.ping?.id === id)?.ping?.parentId;
    const r = { hasReference };

    // ---- R1: alice's wave, with zed on near.example ----
    const w = (await api('POST', '/api/waves', { token: alice, body: { title: 'With zed', privacy: 'private', participants: ['@zed@near.example'] } })).body;
    await signed('near.example', '/api/federation/wave-invitations/answer', { originWaveId: w.id, handle: 'zed', accepted: true, user: { id: 'u-zed', displayName: 'Zed' } });
    await send('near.example', 'new_ping', { originWaveId: w.id, ping: { id: 'zed-1', content: 'hello from near', createdAt: new Date().toISOString() },
      author: { id: 'u-zed', handle: 'zed', displayName: 'Zed', nodeName: 'near.example' } });
    const r1 = await reply(alice, w.id, 'zed-1', 'hi zed');
    await settle();
    r.origin = { status: r1.status, parent: r1.body?.parentId ?? r1.body?.parent_id ?? null, sent: sentParent(near, r1.body?.id) ?? null };

    // ---- R2: bob in peer.example's wave ----
    await send('peer.example', 'wave_invite', { wave: { id: 'origin-r', title: 'Theirs' }, invitedUserHandle: 'bob', invitedBy: { id: 'u-carol', handle: 'carol', displayName: 'Carol' } });
    for (const i of ((await api('GET', '/api/wave-invitations', { token: bob })).body?.invitations || [])) {
      await api('POST', `/api/wave-invitations/${i.id}/accept`, { token: bob });
    }
    await settle();
    const copy = (() => { const d = new Database(dbPath, { readonly: true }); try { return d.prepare("SELECT id FROM waves WHERE origin_wave_id = 'origin-r'").get(); } finally { d.close(); } })();
    assert.ok(copy, 'fixture: no copy of peer.example\'s wave was made');
    await send('peer.example', 'new_ping', { originWaveId: 'origin-r', ping: { id: 'carol-1', content: 'hello from peer', createdAt: new Date().toISOString() },
      author: { id: 'u-carol', handle: 'carol', displayName: 'Carol', nodeName: 'peer.example' } });
    const r2 = await reply(bob, copy.id, 'carol-1', 'hi carol');
    await settle();
    r.copy = { status: r2.status, parent: r2.body?.parentId ?? r2.body?.parent_id ?? null, sent: sentParent(peer, r2.body?.id) ?? null };

    // ---- R3: what a parent may be ----
    const mine = (await api('POST', '/api/pings', { token: alice, body: { wave_id: w.id, content: 'mine' } })).body;
    const other = (await api('POST', '/api/waves', { token: alice, body: { title: 'Elsewhere', privacy: 'private' } })).body;
    const elsewhere = (await api('POST', '/api/pings', { token: alice, body: { wave_id: other.id, content: 'elsewhere' } })).body;
    r.parents = {
      local: (await reply(alice, w.id, mine.id, 'reply to mine')).status,
      otherWave: (await reply(alice, w.id, elsewhere.id, 'across waves')).body?.code ?? null,
      // carol-1 is in bob's copy, not in alice's wave
      otherWavesRemote: (await reply(alice, w.id, 'carol-1', 'across waves')).body?.code ?? null,
      none: (await reply(alice, w.id, 'ping-does-not-exist', 'to nothing')).body?.code ?? null,
    };

    // ---- R3, bots: /api/bot/ping and the webhook take a parent too ----
    const made = await api('POST', '/api/admin/bots', { token: boss, body: { name: 'Reply bot', description: 'test', enableWebhook: true } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const bot = made.body.bot;
    // Written to the store: since v2.185.5 an admin gives a bot only a wave they can read, and this is alice's.
    const store = new (require(path.join(root, 'server/node_modules/better-sqlite3')))(dbPath);
    store.prepare("INSERT INTO bot_permissions (id, bot_id, wave_id, can_post, can_read, granted_at, granted_by) VALUES ('perm-fixture', ?, ?, 1, 1, ?, 'u-alice')").run(bot.id, w.id, now);
    store.close();
    const botPing = (parentId) => api('POST', '/api/bot/ping', { token: bot.apiKey, body: { waveId: w.id, content: 'from the bot', parentId } });
    const hook = (parentId) => api('POST', `/api/webhooks/${bot.id}/${bot.webhookSecret}`, { body: { waveId: w.id, content: 'from the hook', parentId } });
    const outcome = (res) => res.status === 201 ? 201 : (res.body?.code ?? res.status);
    r.bots = {
      ping: { local: outcome(await botPing(mine.id)), remote: outcome(await botPing('zed-1')), otherWave: outcome(await botPing(elsewhere.id)), none: outcome(await botPing('ping-does-not-exist')) },
      webhook: { local: outcome(await hook(mine.id)), remote: outcome(await hook('zed-1')), otherWave: outcome(await hook(elsewhere.id)), none: outcome(await hook('ping-does-not-exist')) },
    };
    {
      const d = new Database(dbPath, { readonly: true });
      try {
        r.storedOrphans = d.prepare(`SELECT COUNT(*) AS n FROM pings p WHERE p.parent_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pings q WHERE q.id = p.parent_id)
          AND NOT EXISTS (SELECT 1 FROM remote_pings q WHERE q.id = p.parent_id)`).get().n;
      } finally { d.close(); }
    }
    return r;
  } finally {
    if (process.env.RR_DEBUG) console.log(output.slice(-3000));
    if (child) child.kill();
    peer.srv.close(); near.srv.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

test('[v2.185.1 R1-R3] replies to pings from other servers are stored and sent; a parent must be in the wave', async () => {
  const r = await run();
  assert.equal(r.hasReference, false, 'a new database has no reference on pings.parent_id');
  assert.deepEqual(r.origin, { status: 201, parent: 'zed-1', sent: 'zed-1' }, 'R1: the reply to zed\'s ping is stored and sent to near.example');
  assert.deepEqual(r.copy, { status: 201, parent: 'carol-1', sent: 'carol-1' }, 'R2: the reply in the copy is stored and sent to the wave\'s server');
  assert.deepEqual(r.parents, { local: 201, otherWave: 'PARENT_NOT_IN_WAVE', otherWavesRemote: 'PARENT_NOT_IN_WAVE', none: 'PARENT_NOT_IN_WAVE' }, 'R3');
  const asked = { local: 201, remote: 201, otherWave: 'PARENT_NOT_IN_WAVE', none: 'PARENT_NOT_IN_WAVE' };
  assert.deepEqual(r.bots, { ping: asked, webhook: asked }, 'R3: a bot\'s ping and its webhook check the parent too');
  assert.equal(r.storedOrphans, 0, 'R3: no ping was stored with a parent that does not exist');
});

test('[v2.185.1 CF] with the reference left on pings.parent_id, replies to pings from other servers fail again', async () => {
  const r = await run({ stripped: true });
  assert.equal(r.hasReference, true, 'counterfactual: the reference is in place');
  assert.equal(r.origin.status, 500, 'counterfactual R1: the reply to zed\'s ping fails');
  assert.equal(r.origin.sent, null, 'counterfactual R1: nothing is sent');
  assert.equal(r.copy.status, 500, 'counterfactual R2: the reply in the copy fails');
  assert.equal(r.copy.sent, null, 'counterfactual R2: nothing is sent');
});

// A database as v2.185.0 made it, with a gap in the rowids, replies, read
// receipts, and rows written while foreign keys were off: a reply to a
// parent that no longer exists, and a receipt for a ping that doesn't.
function olderDatabase(dbPath, { renamed = false } = {}) {
    const old = new Database(dbPath);
    old.pragma('journal_mode = WAL');
    old.pragma('foreign_keys = ON');
    old.exec(olderSchema(fs.readFileSync(path.join(root, 'server/schema.sql'), 'utf8')));
    const at = '2026-12-01T00:00:00.000Z';
    old.prepare(`INSERT INTO users (id, handle, email, password_hash, display_name, created_at) VALUES ('u-a', 'a', 'a@example.test', 'x', 'A', ?)`).run(at);
    for (const id of ['w-1', 'w-2']) old.prepare(`INSERT INTO waves (id, title, privacy, created_by, created_at, updated_at) VALUES (?, ?, 'private', 'u-a', ?, ?)`).run(id, id, at, at);
    const ping = old.prepare(`INSERT INTO pings (id, wave_id, parent_id, author_id, content, created_at) VALUES (?, ?, ?, 'u-a', ?, ?)`);
    ping.run('p-1', 'w-1', null, 'quartermaster ledger', at);
    ping.run('p-gap', 'w-1', null, 'removed later', at);
    ping.run('p-2', 'w-1', 'p-1', 'a reply', at);
    ping.run('p-3', 'w-2', null, 'serenity valley', at);
    ping.run('p-4', 'w-2', 'p-3', 'another reply', at);
    old.prepare("DELETE FROM pings WHERE id = 'p-gap'").run();   // a gap in the rowids
    old.prepare(`INSERT INTO ping_read_by (ping_id, user_id, read_at) VALUES ('p-1', 'u-a', ?), ('p-4', 'u-a', ?)`).run(at, at);
    old.pragma('foreign_keys = OFF');
    ping.run('p-orphan', 'w-1', 'p-missing', 'a reply to nothing', at);
    old.prepare(`INSERT INTO ping_read_by (ping_id, user_id, read_at) VALUES ('p-missing', 'u-a', ?)`).run(at);
    old.pragma('foreign_keys = ON');
    if (renamed) {
      // As farhold's and QA's: the table was once renamed, so SQLite writes
      // every reference to it with the name quoted.
      old.exec('ALTER TABLE pings RENAME TO droplets; ALTER TABLE droplets RENAME TO pings;');
      assert.match(old.prepare(`SELECT sql FROM sqlite_master WHERE name = 'pings'`).get().sql, /parent_id TEXT REFERENCES "pings"\(id\) ON DELETE SET NULL/, 'fixture: the reference is quoted');
    }
    assert.ok(old.prepare(`SELECT 1 FROM pragma_foreign_key_list('pings') WHERE "from" = 'parent_id'`).get(), 'fixture: the older database has the reference');
    assert.equal(old.prepare('PRAGMA foreign_key_check').all().length, 2, 'fixture: two violations already there');
    const rows = old.prepare('SELECT rowid, * FROM pings ORDER BY rowid').all();
    const definition = old.prepare(`SELECT sql FROM sqlite_master WHERE name = 'pings'`).get().sql;
    old.close();
    return { rows, definition };
}
const hasParentReference = (d) => d.prepare(`SELECT COUNT(*) AS n FROM pragma_foreign_key_list('pings') WHERE "from" = 'parent_id'`).get().n > 0;

test('[v2.185.1 CF-bots] without the check on the bot routes, a bot stores a reply to a ping that does not exist', async () => {
  const r = await run({ botsUnchecked: true });
  assert.equal(r.bots.ping.none, 201, 'counterfactual: /api/bot/ping takes a parent that does not exist');
  assert.equal(r.bots.webhook.none, 201, 'counterfactual: the webhook takes one too');
  assert.equal(r.storedOrphans, 2, 'counterfactual: both were stored');
});

test('[v2.185.1 M1] an older database is rebuilt without the reference, keeping every row and what refers to it', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remote-reply-mig-'));
  try {
    const dbPath = path.join(temp, 'farhold.db');
    const before = olderDatabase(dbPath).rows.map(({ rowid, id, parent_id }) => ({ rowid, id, parent_id }));
    const at = '2026-12-01T00:00:00.000Z';

    const { DatabaseSQLite } = await import('../server/database-sqlite.js');
    const db = new DatabaseSQLite({ dbPath });
    const d = db.db;
    assert.equal(hasParentReference(d), false, 'the reference is gone, although the database already held violations');
    assert.equal(d.pragma('foreign_keys', { simple: true }), 1, 'foreign keys are on again');
    assert.deepEqual(d.prepare('SELECT rowid, id, parent_id FROM pings ORDER BY rowid').all(), before, 'every ping kept, with its rowid and parent');
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM ping_read_by').get().n, 3, 'read receipts are not deleted by the rebuild');
    assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all().map(v => `${v.table}|${v.rowid}|${v.parent}`), ['ping_read_by|3|pings'], 'only the violation that was there before (the reply to nothing is no longer one)');
    assert.deepEqual(d.prepare("SELECT id FROM pings_fts WHERE pings_fts MATCH 'serenity'").all().map(x => x.id), ['p-3'], 'search still finds pings by rowid');
    d.exec("INSERT INTO pings_fts(pings_fts, rank) VALUES ('integrity-check', 1)");
    for (const name of ['idx_pings_parent', 'idx_pings_wave', 'pings_fts_insert', 'pings_fts_delete', 'pings_fts_update', 'pings_parent_set_null']) {
      assert.ok(d.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name), `${name} is there`);
    }
    // New pings still enter the search index; a deleted parent still clears its replies.
    d.prepare(`INSERT INTO pings (id, wave_id, parent_id, author_id, content, created_at) VALUES ('p-5', 'w-1', 'p-1', 'u-a', 'browncoats', ?)`).run(at);
    assert.deepEqual(d.prepare("SELECT id FROM pings_fts WHERE pings_fts MATCH 'browncoats'").all().map(x => x.id), ['p-5']);
    d.prepare("DELETE FROM pings WHERE id = 'p-1'").run();
    assert.deepEqual(d.prepare("SELECT id, parent_id FROM pings WHERE id IN ('p-2', 'p-5') ORDER BY id").all(), [{ id: 'p-2', parent_id: null }, { id: 'p-5', parent_id: null }], 'replies to a deleted parent lose the link, as ON DELETE SET NULL did');
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM ping_read_by WHERE ping_id = 'p-1'").get().n, 0, 'the deleted ping\'s receipt goes with it, as before');
    // A second start changes nothing.
    const again = new DatabaseSQLite({ dbPath });
    assert.deepEqual(again.db.prepare('SELECT rowid, id FROM pings ORDER BY rowid').all(), d.prepare('SELECT rowid, id FROM pings ORDER BY rowid').all());
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// The rebuild run from a copy of the server with one step broken on purpose,
// to show its checks catch it and leave the table as it was.
async function rebuildWith(temp, broken, older = {}) {
  const serverDir = path.join(temp, 'server');
  fs.mkdirSync(serverDir);
  for (const name of fs.readdirSync(path.join(root, 'server'))) {
    if (/\.(js|sql)$/.test(name) || name === 'package.json') fs.copyFileSync(path.join(root, 'server', name), path.join(serverDir, name));
  }
  fs.cpSync(path.join(root, 'server/lib'), path.join(serverDir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(serverDir, 'node_modules'), 'dir');
  const dbFile = path.join(serverDir, 'database-sqlite.js');
  let src = fs.readFileSync(dbFile, 'utf8');
  for (const [from, to] of broken) {
    assert.equal(src.split(from).length, 2, `fixture: not found once: ${from}`);
    src = src.replace(from, to);
  }
  fs.writeFileSync(dbFile, src);
  const dbPath = path.join(temp, 'farhold.db');
  const before = olderDatabase(dbPath, older);
  const said = [];
  const error = console.error;
  console.error = (...a) => { said.push(a.join(' ')); };
  let d;
  try {
    const { DatabaseSQLite } = await import(dbFile);
    d = new DatabaseSQLite({ dbPath }).db;
  } finally { console.error = error; }
  return { d, older: before, said: said.join('\n') };
}
const COPY = 'this.db.exec(`INSERT INTO pings_rebuilt (rowid, ${columns}) SELECT rowid, ${columns} FROM pings`);';
const SAME_ROWS = "if (after.n !== before.n || after.s !== before.s || after.m !== before.m) throw new Error('the copy does not have the same rows');";

test('[v2.185.1 M2] a rebuild that would break a reference, or leave search out of step, is refused and changes nothing', async () => {
  for (const [name, broken, why] of [
    // p-1 left out, and the row check switched off: p-1's read receipt
    // would then point at nothing.
    ['a lost row', [[COPY, COPY.replace('FROM pings`', "FROM pings WHERE id != 'p-1'`")], [SAME_ROWS, '']], /broke 1 reference/],
    // A ping's text changed in the copy: the index no longer matches it.
    ['changed text', [[COPY, COPY + "\n        this.db.exec(`UPDATE pings_rebuilt SET content = 'changed' WHERE id = 'p-3'`);"]], /search index no longer matches/],
  ]) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remote-reply-m2-'));
    try {
      const { d, older, said } = await rebuildWith(temp, broken);
      assert.match(said, why, `${name}: refused for the right reason`);
      assert.match(said, /pings not rebuilt \(v2\.185\.1\)/, `${name}: said so`);
      assert.equal(hasParentReference(d), true, `${name}: the table was left as it was`);
      assert.equal(d.prepare(`SELECT sql FROM sqlite_master WHERE name = 'pings'`).get().sql, older.definition, `${name}: the same definition`);
      assert.deepEqual(d.prepare('SELECT rowid, * FROM pings ORDER BY rowid').all(), older.rows, `${name}: the same rows`);
      assert.equal(d.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'pings_rebuilt'`).get().n, 0, `${name}: no half-made table`);
      assert.equal(d.pragma('foreign_keys', { simple: true }), 1, `${name}: foreign keys are on again`);
      d.exec("INSERT INTO pings_fts(pings_fts, rank) VALUES ('integrity-check', 1)");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
});

test('[v2.185.1 M2] a search index already out of step does not stop the rebuild, and is said', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remote-reply-m2-'));
  try {
    const dbPath = path.join(temp, 'farhold.db');
    olderDatabase(dbPath);
    const old = new Database(dbPath);
    // The index loses p-3 behind the table's back.
    const p3 = old.prepare("SELECT rowid, id, content FROM pings WHERE id = 'p-3'").get();
    old.prepare("INSERT INTO pings_fts(pings_fts, rowid, id, content) VALUES ('delete', ?, ?, ?)").run(p3.rowid, p3.id, p3.content);
    assert.throws(() => old.exec("INSERT INTO pings_fts(pings_fts, rank) VALUES ('integrity-check', 1)"), 'fixture: the index is out of step');
    old.close();
    const said = [];
    const warn = console.warn;
    console.warn = (...a) => { said.push(a.join(' ')); };
    let d;
    try {
      const { DatabaseSQLite } = await import('../server/database-sqlite.js');
      d = new DatabaseSQLite({ dbPath }).db;
    } finally { console.warn = warn; }
    assert.equal(hasParentReference(d), false, 'rebuilt');
    assert.match(said.join('\n'), /search index did not match pings before the rebuild/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('[v2.185.2 M3] a table that was once renamed (its reference written "pings", quoted) is rebuilt too', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remote-reply-m3-'));
  try {
    const dbPath = path.join(temp, 'farhold.db');
    const before = olderDatabase(dbPath, { renamed: true }).rows.map(({ rowid, id, parent_id }) => ({ rowid, id, parent_id }));
    const { DatabaseSQLite } = await import('../server/database-sqlite.js');
    const d = new DatabaseSQLite({ dbPath }).db;
    assert.equal(hasParentReference(d), false, 'the quoted reference is gone');
    assert.equal(d.pragma('foreign_keys', { simple: true }), 1);
    assert.deepEqual(d.prepare('SELECT rowid, id, parent_id FROM pings ORDER BY rowid').all(), before, 'every ping kept');
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM ping_read_by').get().n, 3, 'receipts kept');
    assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all().map(v => `${v.table}|${v.rowid}|${v.parent}`), ['ping_read_by|3|pings'], 'only the violation that was there before');
    d.exec("INSERT INTO pings_fts(pings_fts, rank) VALUES ('integrity-check', 1)");
    assert.deepEqual(d.prepare("SELECT id FROM pings_fts WHERE pings_fts MATCH 'serenity'").all().map(x => x.id), ['p-3']);
    d.prepare("DELETE FROM pings WHERE id = 'p-1'").run();
    assert.equal(d.prepare("SELECT parent_id FROM pings WHERE id = 'p-2'").get().parent_id, null, 'a deleted parent still clears its replies');
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM ping_read_by WHERE ping_id = 'p-1'").get().n, 0, 'and its receipts go with it');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('[v2.185.2 CF-M3] with v2.185.1\'s pattern (bare name only), a renamed table is refused and keeps the reference', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-remote-reply-m3cf-'));
  try {
    const { d, older, said } = await rebuildWith(temp, [['REFERENCES\\s+(?:pings|"pings")\\s*', 'REFERENCES\\s+pings\\s*']], { renamed: true });
    assert.match(said, /pings not rebuilt \(v2\.185\.1\): its definition is not the expected one/, 'refused, as on farhold and QA');
    assert.equal(hasParentReference(d), true, 'the reference stays');
    assert.equal(d.prepare(`SELECT sql FROM sqlite_master WHERE name = 'pings'`).get().sql, older.definition);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
