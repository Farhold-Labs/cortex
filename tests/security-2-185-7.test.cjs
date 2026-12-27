'use strict';

// v2.185.7: findings NEON-011, 015 and 019 of the independent audit of
// 2026-12-24, and the public event lookup.
//   011  giving a Community role takes ranking above the person, and no channel
//        rule shuts an owner out
//   015  what is said in a wave is told only to people who can read it now, and
//        a hidden wave stays hidden in pushes and emails
//   019  guesses at a password are counted per account, whatever the request
//        calls itself
//
// Each check runs against a real server, then against a copy with that fix
// taken out, where it must come out the other way.

process.env.EMAIL_ENCRYPTION_KEY = 'b'.repeat(64); // addresses are only kept encrypted

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const serverRequire = createRequire(path.join(root, 'server/package.json'));
const Sqlite = serverRequire('better-sqlite3');
const VAPID = serverRequire('web-push').generateVAPIDKeys();
const PASSWORD = 'Audit-Fixes-2!';
const T = { timeout: 60000, skip: process.platform === 'win32' && 'needs a POSIX environment' };
const now = () => new Date().toISOString();

/** Replace exactly one occurrence, or say the counterfactual is out of date. */
const swap = (find, put) => (src) => {
  assert.equal(src.split(find).length, 2, `counterfactual no longer matches: ${find.slice(0, 80)}`);
  return src.replace(find, () => put);
};

async function startServer(t, { patch = [], patchDb = [], patchAuthz = [], seed, env = {} } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21857-'));
  let child = null;
  t.after(() => { if (child && child.exitCode === null) child.kill('SIGKILL'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); });
  const dir = path.join(temp, 'server');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const n of fs.readdirSync(path.join(root, 'server'))) if (/\.(js|sql)$/.test(n) || n === 'package.json') fs.copyFileSync(path.join(root, 'server', n), path.join(dir, n));
  fs.cpSync(path.join(root, 'server/lib'), path.join(dir, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(root, 'server/node_modules'), path.join(dir, 'node_modules'), 'dir');
  const rewrite = (name, fns, extra = '') => { const f = path.join(dir, name); fs.writeFileSync(f, fns.reduce((s, fn) => fn(s), fs.readFileSync(f, 'utf8')) + extra); };
  rewrite('server.js', patch, `
server.on('listening', () => console.log('T21857_PORT=' + server.address().port));
// What would leave the server, printed instead of sent.
webpush.sendNotification = async (sub, payload) => { const { title, body } = JSON.parse(payload); console.log('T21857_OUT=' + JSON.stringify({ via: 'push', to: sub.endpoint.split('/').pop(), text: title + ' | ' + body })); };
Object.assign(getEmailService(), { isConfigured: () => true, sendEmail: async (m) => { console.log('T21857_OUT=' + JSON.stringify({ via: 'email', to: m.to.split('@')[0], text: m.subject + ' | ' + m.html })); return { success: true }; } });
`);
  rewrite('database-sqlite.js', patchDb);
  rewrite('lib/communities/authorize.js', patchAuthz);

  const dbPath = path.join(dir, 'data/farhold.db');
  const { DatabaseSQLite } = await import('../server/database-sqlite.js');
  const db = new DatabaseSQLite({ dbPath });
  const hash = serverRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const id of ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'staff', 'chief']) db.createUser({ id, handle: id, email: `${id}@example.test`, passwordHash: hash, displayName: id });
  db.db.prepare("UPDATE users SET role = 'user', is_admin = 0").run();
  db.db.prepare("UPDATE users SET role = 'moderator' WHERE id = 'staff'").run();
  db.db.prepare("UPDATE users SET role = 'admin', is_admin = 1 WHERE id = 'chief'").run();
  db.updateInstanceConfig({ features: { communities: true, ttrpg: true, broadcasts: true, publicPortal: true } });
  const seeded = seed?.(db);
  db.db.close();

  let output = '';
  child = spawn(process.execPath, ['server.js'], {
    cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: temp, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', USE_SQLITE: 'true', SEED_DEMO_DATA: 'false',
      JWT_SECRET: 'isolated-2-185-7-signing-key-000000000000', FEDERATION_ENABLED: 'false', RATE_LIMIT_LOGIN_MAX: '1000', RATE_LIMIT_API_MAX: '10000',
      WAVE_PARTICIPATION_KEY: 'a'.repeat(64), EMAIL_ENCRYPTION_KEY: 'b'.repeat(64),
      VAPID_PUBLIC_KEY: VAPID.publicKey, VAPID_PRIVATE_KEY: VAPID.privateKey,
      LIVEKIT_URL: 'ws://127.0.0.1:9', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's'.repeat(32), ...env,
    },
  });
  child.stdout.on('data', b => { output += b; }); child.stderr.on('data', b => { output += b; });
  const until = Date.now() + 25000;
  while (!/T21857_PORT=(\d+)/.test(output)) {
    if (child.exitCode !== null || Date.now() > until) throw new Error('startup failed: ' + output.slice(-3000));
    await new Promise(r => setTimeout(r, 50));
  }
  const base = `http://127.0.0.1:${output.match(/T21857_PORT=(\d+)/)[1]}`;
  const api = async (method, p, { token, body, from } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(from ? { 'X-Forwarded-For': from } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text };
  };
  const sql = (q, ...args) => { const d = new Sqlite(dbPath); try { return d.prepare(q)[/^\s*select/i.test(q) ? 'all' : 'run'](...args); } finally { d.close(); } };
  return {
    api, sql, seeded, base,
    sent: () => [...output.matchAll(/T21857_OUT=(.*)/g)].map(m => JSON.parse(m[1])),
    login: async (handle) => (await api('POST', '/api/auth/login', { body: { handle, password: PASSWORD } })).body.token,
  };
}

/** Today, or some days from now, as the server writes it. */
const day = (n = 0) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${r.text}`); return r.body; };
const signIn = async (s, ...ids) => Object.fromEntries(await Promise.all(ids.map(async id => [id, await s.login(id)])));


/** ann's Community. bob starts a public wave in its channel, and cat and dan write in it. */
async function guild(s, tk) {
  const community = ok(await s.api('POST', '/api/communities', { token: tk.ann, body: { name: 'Guild' } })).community.id;
  for (const id of ['bob', 'cat', 'dan']) ok(await s.api('POST', `/api/communities/${community}/members`, { token: tk.ann, body: { userId: id, handle: id } }));
  const channel = ok(await s.api('POST', `/api/communities/${community}/channels`, { token: tk.ann, body: { name: 'general' } })).channel.id;
  const made = ok(await s.api('POST', '/api/waves', { token: tk.bob, body: { title: 'Secret plans', privacy: 'public', channelId: channel } }));
  return { community, channel, wave: made.id || made.wave.id };
}
const say = async (s, token, wave, content, parentId) => { const p = ok(await s.api('POST', '/api/pings', { token, body: { wave_id: wave, content, ...(parentId ? { parent_id: parentId } : {}) } })); return p.id || p.ping?.id; };

// ---------------------------------------------------------- 015 who is told

/** Someone who gets every push and email there is, at once. */
async function listen(s, token, id) {
  ok(await s.api('PUT', '/api/notifications/preferences', { token, body: { enabled: true, directMentions: 'always', replies: 'always', reactions: 'always', waveActivity: 'always', pushDebounceMinutes: 0, email: { enabled: true, mentions: true, replies: true, offlineThresholdMinutes: 0 } } }));
  ok(await s.api('POST', '/api/push/subscribe', { token, body: { subscription: { endpoint: `https://push.example.test/${id}`, keys: { p256dh: 'x', auth: 'y' } } } }));
}
const KINDS = ['reply', 'direct_mention', 'reaction', 'wave_activity'];
/** bob answers, names, reacts to and writes near what each of them wrote; what each was told. */
async function everyKind(s, tk, wave, theirs) {
  const from = s.sent().length;
  s.sql('DELETE FROM notifications');
  for (const id of Object.keys(theirs)) {
    await say(s, tk.bob, wave, 'the vault code', theirs[id]);
    await say(s, tk.bob, wave, `@${id} the vault code`);
    ok(await s.api('POST', `/api/pings/${theirs[id]}/react`, { token: tk.bob, body: { emoji: '🔥' } }));
  }
  await say(s, tk.bob, wave, '@everyone the vault code');
  await say(s, tk.bob, wave, 'the vault code');
  await new Promise(r => setTimeout(r, 400)); // pushes and emails go on their own
  const out = s.sent().slice(from);
  return Object.fromEntries(Object.keys(theirs).map(id => [id, {
    kinds: [...new Set(s.sql('SELECT type FROM notifications WHERE user_id = ?', id).map(r => r.type))].sort(),
    push: out.filter(o => o.to === id && o.via === 'push').map(o => o.text),
    email: out.filter(o => o.to === id && o.via === 'email').map(o => o.text),
  }]));
}
const NOTHING = { kinds: [], push: [], email: [] };

const GONE = {
  'banned from the Community': async (s, tk) => {
    const g = await guild(s, tk);
    const theirs = { cat: await say(s, tk.cat, g.wave, 'hello'), dan: await say(s, tk.dan, g.wave, 'hello') };
    ok(await s.api('POST', `/api/communities/${g.community}/bans`, { token: tk.ann, body: { userId: 'cat' } }));
    return { wave: g.wave, theirs };
  },
  'removed from a private wave': async (s, tk) => {
    const theirs = { cat: await say(s, tk.cat, s.seeded, 'hello'), dan: await say(s, tk.dan, s.seeded, 'hello') };
    ok(await s.api('DELETE', `/api/waves/${s.seeded}/participants/cat`, { token: tk.bob }));
    return { wave: s.seeded, theirs };
  },
  'whose account was disabled': async (s, tk) => {
    const theirs = { cat: await say(s, tk.cat, s.seeded, 'hello'), dan: await say(s, tk.dan, s.seeded, 'hello') };
    s.sql("UPDATE users SET account_status = 'disabled' WHERE id = 'cat'");
    return { wave: s.seeded, theirs };
  },
};
const privateWave = (db) => db.createWave({ title: 'Secret plans', createdBy: 'bob', participants: ['cat', 'dan'] }).id;

const listeners = async (s) => { const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan'); await listen(s, tk.cat, 'cat'); await listen(s, tk.dan, 'dan'); return tk; };
for (const [who, leave] of Object.entries(GONE)) {
  test(`[015] someone ${who} is told nothing more of what is said there`, T, async (t) => {
    const s = await startServer(t, { seed: privateWave });
    const tk = await listeners(s);
    const { wave, theirs } = await leave(s, tk);
    const { cat, dan } = await everyKind(s, tk, wave, theirs);
    assert.deepEqual(cat, NOTHING);
    assert.deepEqual(dan.kinds, [...KINDS].sort(), 'the others lose nothing');
    assert.ok(dan.push.some(x => /vault code/.test(x)) && dan.email.length >= 2);
  });
}

const GATE = "  if (waveId && notificationType !== 'event_reminder' && !canAccessWaveFromCache(waveId, userId)) return false;\n";
const STANDING = "if (!user || (user.accountStatus || 'active') !== 'active') return false;";
test('[015] counterfactual: unasked, replies and reactions reach them, with what was said', T, async (t) => {
  const s = await startServer(t, { seed: privateWave, patch: [swap(GATE, ''), swap(STANDING, 'if (!user) return false;')] });
  const tk = await listeners(s);
  for (const who of ['banned from the Community', 'removed from a private wave']) {
    const { wave, theirs } = await GONE[who](s, tk);
    const { cat } = await everyKind(s, tk, wave, theirs);
    assert.deepEqual(cat.kinds, ['reaction', 'reply'], who);
    assert.match(cat.push.join('\n'), /Secret plans: the vault code/);
    assert.match(cat.email.join('\n'), /the vault code/);
  }
});
test('[015] counterfactual: a disabled account goes on hearing everything', T, async (t) => {
  const s = await startServer(t, { seed: privateWave, patch: [swap(STANDING, 'if (!user) return false;')] });
  const tk = await listeners(s);
  const { wave, theirs } = await GONE['whose account was disabled'](s, tk);
  assert.deepEqual((await everyKind(s, tk, wave, theirs)).cat.kinds, [...KINDS].sort());
});

const LIVE_STANDING = "    if (!pushUser || (pushUser.accountStatus || 'active') !== 'active') continue;\n";
/** Who hears that bob went live, once cat is banned from the Community or disabled. */
const goLive = async (s, how) => {
  const tk = await listeners(s);
  const g = await guild(s, tk);
  // Started with them in it, so that they are its participants and not only its readers.
  const made = ok(await s.api('POST', '/api/waves', { token: tk.bob, body: { title: 'Stage', privacy: 'public', channelId: g.channel, participants: ['cat', 'dan'] } }));
  const wave = made.id || made.wave.id;
  if (how === 'banned') ok(await s.api('POST', `/api/communities/${g.community}/bans`, { token: tk.ann, body: { userId: 'cat' } }));
  else s.sql("UPDATE users SET account_status = 'disabled' WHERE id = 'cat'");
  const from = s.sent().length;
  ok(await s.api('POST', `/api/waves/${wave}/broadcasts`, { token: tk.bob, body: { title: 'Rehearsal' } }));
  await new Promise(r => setTimeout(r, 300));
  return [...new Set(s.sent().slice(from).map(o => o.to))].sort();
};
test('[015] nor that someone went live there', T, async (t) => {
  for (const how of ['banned', 'disabled']) assert.deepEqual(await goLive(await startServer(t), how), ['dan'], how);
});
test('[015] counterfactual: unasked, a disabled account is', T, async (t) => {
  assert.deepEqual(await goLive(await startServer(t, { patch: [swap(LIVE_STANDING, '')] }), 'disabled'), ['cat', 'dan']);
});

/** cat hides the wave, dan doesn't; bob writes, goes live, and says it is cat's turn. */
async function hiddenWave(s) {
  const tk = await listeners(s);
  const theirs = { cat: await say(s, tk.cat, s.seeded, 'hello'), dan: await say(s, tk.dan, s.seeded, 'hello') };
  ok(await s.api('PUT', `/api/waves/${s.seeded}/table`, { token: tk.bob, body: { system: 'dnd5e-2024', defaultVisibility: 'public' } }));
  ok(await s.api('POST', `/api/waves/${s.seeded}/hide`, { token: tk.cat, body: { hidden: true } }));
  const from = s.sent().length;
  const got = await everyKind(s, tk, s.seeded, theirs);
  ok(await s.api('POST', `/api/waves/${s.seeded}/table/turn`, { token: tk.bob, body: { userId: 'cat' } }));
  ok(await s.api('POST', `/api/waves/${s.seeded}/broadcasts`, { token: tk.bob, body: { title: 'Rehearsal' } }));
  s.sql('UPDATE notifications SET push_sent = 0');
  const pending = ok(await s.api('GET', '/api/notifications/pending', { token: tk.cat })).notifications;
  await new Promise(r => setTimeout(r, 300));
  return { got, tk, out: s.sent().slice(from).filter(o => o.to === 'cat'), pending };
}
const TELLS = /Secret plans|vault|bob|Rehearsal/i;
test('[015] a hidden wave stays hidden in every push and email', T, async (t) => {
  const s = await startServer(t, { seed: privateWave });
  const { got, out, pending } = await hiddenWave(s);
  assert.deepEqual(got.cat.kinds, [...KINDS].sort(), 'still told that something happened');
  assert.ok(out.filter(o => o.via === 'push').length >= 7 && out.filter(o => o.via === 'email').length >= 2);
  for (const o of out) assert.doesNotMatch(o.text, TELLS, o.via);
  assert.deepEqual([...new Set(out.filter(o => o.via === 'push').map(o => o.text))], ['Cortex | New activity on the cortex']);
  assert.ok(pending.length >= 4);
  for (const n of pending) assert.doesNotMatch(`${n.title} ${n.body} ${n.preview}`, TELLS, 'what the app shows as a system notification');
  assert.match(got.dan.push.join('\n'), /Secret plans: the vault code/, 'someone who has not hidden it reads as before');
});
const PUSH = '  payload = quietIfHidden(userId, payload);\n';
const MAIL = "if (type !== 'calendar' && isHiddenFor(userId, emailData.waveId)) {";
const PENDING = 'pending.map(n => quietIfHidden(req.user.userId, n))';
test('[015] counterfactual: unasked, each of them names it and quotes it', T, async (t) => {
  const s = await startServer(t, { seed: privateWave, patch: [swap(PUSH, ''), swap(MAIL, 'if (false) {'), swap(PENDING, 'pending')] });
  const { out, pending } = await hiddenWave(s);
  assert.match(out.filter(o => o.via === 'push').map(o => o.text).join('\n'), /Secret plans: the vault code/);
  assert.match(out.filter(o => o.via === 'email').map(o => o.text).join('\n'), /Secret plans[^]*the vault code/);
  assert.match(pending.map(n => `${n.body} ${n.preview}`).join('\n'), /Secret plans[^]*the vault code/);
});
/** What the app is told, live, to show as the system's own notification. */
async function popups(s) {
  const tk = await signIn(s, 'bob', 'cat');
  const theirs = await say(s, tk.cat, s.seeded, 'hello');
  ok(await s.api('POST', `/api/waves/${s.seeded}/hide`, { token: tk.cat, body: { hidden: true } }));
  const heard = [];
  const ws = new (serverRequire('ws'))(s.base.replace('http', 'ws'));
  try {
    await new Promise((done, fail) => {
      ws.on('error', fail);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: tk.cat })));
      ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'auth_success') done(); if (m.type === 'notification') heard.push(m.notification); });
    });
    await say(s, tk.bob, s.seeded, 'the vault code', theirs);
    await say(s, tk.bob, s.seeded, 'the vault code');
    ok(await s.api('POST', `/api/pings/${theirs}/react`, { token: tk.bob, body: { emoji: '🔥' } }));
    await new Promise(r => setTimeout(r, 300));
  } finally { ws.close(); }
  assert.deepEqual(heard.map(n => n.type).sort(), ['reaction', 'reply', 'wave_activity']);
  return heard.map(n => `${n.title} ${n.body} ${n.preview}`);
}
test('[015] nor does the notification the app pops up name it', T, async (t) => {
  for (const text of await popups(await startServer(t, { seed: privateWave }))) assert.doesNotMatch(text, TELLS);
});
test('[015] counterfactual: unasked, it does', T, async (t) => {
  const s = await startServer(t, { seed: privateWave, patch: [swap('  if (!isHiddenFor(userId, notice?.waveId)) return notice;\n', '  return notice;\n')] });
  for (const text of await popups(s)) assert.match(text, TELLS);
});

// --------------------------------------------- 019 how often a password is tried

const WRONG = 'not-the-password';
/** Every route that asks someone signed in for their password. */
const ASKS = {
  'step-up': ['/api/auth/step-up', { password: WRONG }],
  refresh: ['/api/auth/refresh', { password: WRONG }],
  reauth: ['/api/auth/reauth', { password: WRONG }],
  approve: ['/api/cross-port/approve', { purpose: 'step_up', guestNode: 'n', nonce: 'n', requestId: 'r', password: WRONG }],
  delete: ['/api/account/delete', { password: WRONG }],
  authenticator: ['/api/auth/mfa/totp/disable', { password: WRONG, code: '000000' }],
  'emailed codes': ['/api/auth/mfa/email/disable/request', { password: WRONG }],
  'new password': ['/api/profile/password', { currentPassword: WRONG, newPassword: 'Another-One-9!' }],
};
let calls = 0;
/** Another name and another address each time. */
const attempt = (s, token, [path, body]) => { calls += 1; return s.api('POST', path, { token, from: `10.1.${calls >> 8}.${calls & 255}`, body: { ...body, handle: `name-${calls}`, username: `name-${calls}` } }); };
const LIMITED = /^Too many attempts/;

test('[019] every route that asks for the password counts towards one limit per account, whatever name or address is given', T, async (t) => {
  const s = await startServer(t);
  const people = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'staff'];
  const tk = await signIn(s, ...people, 'chief');
  await Promise.all(Object.keys(ASKS).map(async (name, i) => {
    const token = tk[people[i]];
    for (let n = 0; n < 10; n += 1) assert.doesNotMatch((await attempt(s, token, ASKS[name])).text, /Too many attempts/, `${name}, ${n + 1}`);
    for (const other of Object.keys(ASKS)) {
      const r = await attempt(s, token, ASKS[other]);
      assert.equal(r.status, 429, `${other} after ${name}`);
      assert.match(r.body.error, LIMITED);
    }
  }));
  // Nothing else is touched: the login goes on, and so does signing in.
  assert.equal((await s.api('GET', '/api/auth/session-check', { token: tk.ann })).status, 200);
  assert.ok(await s.login('ann'));
  assert.equal((await s.api('POST', '/api/auth/step-up', { token: tk.chief, body: { password: PASSWORD } })).status, 200, 'someone else');
});

const ACCOUNT = '  keyGenerator: limitedAccount,\n';
test('[019] counterfactual: counted by the name in the request, there is no limit', T, async (t) => {
  const s = await startServer(t, { patch: [swap(ACCOUNT, "  keyGenerator: (req) => req.ip + ':' + (req.body?.handle || 'unknown'),\n")] });
  const token = await s.login('ann');
  for (let n = 0; n < 25; n += 1) assert.equal((await attempt(s, token, ASKS['step-up'])).status, 401);
});

test('[019] a right password is not a guess, and is still not free', T, async (t) => {
  const s = await startServer(t, { env: { RATE_LIMIT_LOGIN_MAX: '14' } });
  const token = await s.login('ann');
  const right = ['/api/auth/step-up', { password: PASSWORD }];
  for (let n = 0; n < 14; n += 1) assert.equal((await attempt(s, token, right)).status, 200, `${n + 1}`);
  assert.equal((await attempt(s, token, right)).status, 429);
});

test('[019] a sign-in counts by the name however it is written, and by the address whatever the name', T, async (t) => {
  const s = await startServer(t, { env: { RATE_LIMIT_LOGIN_MAX: '3', RATE_LIMIT_LOGIN_IP_MAX: '6' } });
  const enter = async (from, handle) => (await s.api('POST', '/api/auth/login', { from, body: { handle, password: WRONG } })).status;
  const spelled = []; for (const h of ['nobody', 'Nobody', ' nobody ', 'NOBODY']) spelled.push(await enter('10.2.0.1', h));
  assert.deepEqual(spelled, [401, 401, 401, 429]);
  const names = []; for (let n = 0; n < 7; n += 1) names.push(await enter('10.2.0.2', `nobody-${n}`));
  assert.deepEqual(names, [401, 401, 401, 401, 401, 401, 429]);
  assert.equal(await enter('10.2.0.3', 'nobody-0'), 401, 'another address');
});
const SPELLED = "(String(req.body?.handle || req.body?.username || '').trim().toLowerCase() || 'unknown')";
test('[019] counterfactual: by the name as written, each spelling and each name starts again', T, async (t) => {
  const s = await startServer(t, { env: { RATE_LIMIT_LOGIN_MAX: '1', RATE_LIMIT_LOGIN_IP_MAX: '1' }, patch: [swap(SPELLED, "(req.body?.handle || 'unknown')"), swap('    max: RATE_LIMIT_LOGIN_IP_MAX,\n', '    max: 1000,\n')] });
  for (const handle of ['nobody', 'Nobody', ' nobody ', 'other']) assert.equal((await s.api('POST', '/api/auth/login', { from: '10.2.0.1', body: { handle, password: WRONG } })).status, 401);
});

test('[019] asking about a suspended account, renewing and joining have limits of their own', T, async (t) => {
  const s = await startServer(t, { env: { RATE_LIMIT_LOGIN_MAX: '3' } });
  const tk = await signIn(s, 'ann', 'bob');
  const answers = async (n, fn) => { const out = []; for (let i = 0; i < n; i += 1) out.push((await fn(i)).status === 429); return out; };
  const THEN = [false, false, false, true];
  // One address, a new name in the body each time.
  assert.deepEqual(await answers(4, (i) => s.api('POST', '/api/auth/moderation-appeal', { from: '10.3.0.1', body: { handle: `nobody-${i}`, appealText: 'please look again' } })), THEN);
  // One account, a new name and address each time.
  assert.deepEqual(await answers(4, () => attempt(s, tk.ann, ['/api/communities/join', { token: 'no-such-invite' }])), THEN);
  assert.deepEqual(await answers(4, () => attempt(s, tk.bob, ['/api/auth/renew', {}])), THEN);
});

// --------------------------------------- 011 roles, rank and shutting an owner out

/** ann owns the Guild; bob and cat are its admins, dan a member. "Quiet" can't see its channel. */
async function ranks(s) {
  const tk = await signIn(s, 'ann', 'bob', 'cat', 'dan');
  const g = await guild(s, tk);
  const roles = Object.fromEntries(ok(await s.api('GET', `/api/communities/${g.community}/roles`, { token: tk.ann })).roles.map(r => [r.name, r.id]));
  const give = async (by, who, role) => (await s.api('PUT', `/api/communities/${g.community}/members/${who}/roles/${role}`, { token: tk[by] })).status;
  assert.deepEqual([await give('ann', 'bob', roles.admin), await give('ann', 'cat', roles.admin)], [200, 200], 'an owner makes admins');
  const quiet = ok(await s.api('POST', `/api/communities/${g.community}/roles`, { token: tk.bob, body: { name: 'Quiet', permissions: [], priority: 50 } })).role.id;
  const deny = async (role) => ok(await s.api('PUT', `/api/communities/${g.community}/channels/${g.channel}/roles/${role}`, { token: tk.bob, body: { deny: ['channel.view'] } }));
  const sees = async (who) => ok(await s.api('GET', `/api/communities/${g.community}/channels`, { token: tk[who] })).channels.some(c => c.id === g.channel);
  return { tk, g, roles, quiet, give, deny, sees };
}
test('[011] a role is given only to an active member ranked below', T, async (t) => {
  const s = await startServer(t);
  const { tk, g, quiet, give, deny, sees } = await ranks(s);
  await deny(quiet);
  assert.deepEqual({ owner: await give('bob', 'ann', quiet), peer: await give('bob', 'cat', quiet), self: await give('bob', 'bob', quiet) }, { owner: 403, peer: 403, self: 403 });
  assert.deepEqual([await sees('ann'), await sees('cat'), await sees('bob')], [true, true, true]);
  assert.equal(await give('bob', 'dan', quiet), 200, 'a member');
  assert.equal(await sees('dan'), false, 'and the rule holds for them');
  assert.equal(await give('ann', 'cat', quiet), 200, 'an owner, to an admin');
  ok(await s.api('POST', `/api/communities/${g.community}/leave`, { token: tk.dan }));
  assert.equal(await give('ann', 'dan', quiet), 404, 'someone who left');
});
const RANK = "  if (!rank.allowed) return res.status(403).json({ error: 'Forbidden', reason: rank.reason });\n";
const OWNER = '    if (!isOwner) for (const cap of parsePermissions(row.deny)) denied.add(cap);';
const DENIES = '    for (const cap of parsePermissions(row.deny)) denied.add(cap);';
test('[011] counterfactual: unasked, an admin shuts the owner and another admin out', T, async (t) => {
  const s = await startServer(t, { patch: [swap(RANK, '')], patchAuthz: [swap(OWNER, DENIES)] });
  const { quiet, give, deny, sees } = await ranks(s);
  await deny(quiet);
  assert.deepEqual([await give('bob', 'ann', quiet), await give('bob', 'cat', quiet)], [200, 200]);
  assert.deepEqual([await sees('ann'), await sees('cat'), await sees('bob')], [false, false, true]);
});
test('[011] no channel rule shuts an owner out, whichever role it is for', T, async (t) => {
  const s = await startServer(t);
  const { tk, g, roles, deny, sees } = await ranks(s);
  await deny(roles.owner); await deny(roles.member);
  assert.deepEqual([await sees('ann'), await sees('dan')], [true, false]);
  assert.equal((await s.api('GET', `/api/waves/${g.wave}`, { token: tk.ann })).status, 200, 'nor of its waves');
});
test('[011] counterfactual: a rule for the owners\' own role does', T, async (t) => {
  const s = await startServer(t, { patchAuthz: [swap(OWNER, DENIES)] });
  const { tk, g, roles, deny, sees } = await ranks(s);
  await deny(roles.owner);
  assert.equal(await sees('ann'), false);
  assert.notEqual((await s.api('GET', `/api/waves/${g.wave}`, { token: tk.ann })).status, 200);
});

// -------------------------------------------------- a public page's own events

const published = (db) => {
  const wave = db.createWave({ title: 'Season', createdBy: 'ann', participants: ['bob'] }).id;
  const add = (title, scope) => db.createEvent({ title, eventDate: day(5), createdBy: 'ann', scope, waveId: wave, rsvpEnabled: true }).id;
  return { wave, open: add('Open day', 'wave'), own: add('Dentist', 'personal'), servers: add('Works', 'server') };
};
/** Every way of reaching an event by the public address of its wave. */
async function publicly(s, id) {
  s.sql("INSERT OR IGNORE INTO portal_waves (wave_id, slug, events_enabled, added_at) VALUES (?, 'season', 1, '2026-01-01')", s.seeded.wave);
  const e = `/api/public/events/season/${id}`;
  return [
    (await s.api('GET', e)).status, (await s.api('GET', `${e}/ics`)).status,
    (await s.api('POST', `${e}/rsvp`, { body: { name: 'Guest', email: 'guest@example.test', status: 'going', guestCount: 1 } })).status,
  ];
}
test('[public] an event opens by its wave\'s address only if it is the wave\'s', T, async (t) => {
  const s = await startServer(t, { seed: published });
  assert.deepEqual(await publicly(s, s.seeded.own), [404, 404, 404]);
  assert.deepEqual(await publicly(s, s.seeded.servers), [404, 404, 404]);
  assert.ok((await publicly(s, s.seeded.open)).every(x => x < 300));
});
test('[public] counterfactual: by the wave\'s id alone, a personal one that names it opens too', T, async (t) => {
  const s = await startServer(t, { seed: published, patchDb: [swap("`SELECT * FROM events WHERE id = ? AND wave_id = ? AND scope = 'wave'`", '`SELECT * FROM events WHERE id = ? AND wave_id = ?`')] });
  assert.ok((await publicly(s, s.seeded.own)).every(x => x < 300));
});
