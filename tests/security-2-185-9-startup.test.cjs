'use strict';

// v2.185.9, finding NEON-020: "is this a development server?" has one answer.
// A server whose NODE_ENV says nothing is a production one for its signing
// secret, its keys, its database, who may read its answers, https and the demo
// accounts, as it already was for its storage.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { startServer, swap, SECRET, T, root } = require('./lib/batch-2-185-9.cjs');

const policy = () => import('../server/lib/startup-policy.js');
const HEX = 'ab'.repeat(32);
const PLAIN = { USE_SQLITE: 'true', JWT_SECRET: SECRET, RATE_LIMIT_LOGIN_MAX: '1000' };
const example = fs.readFileSync(path.join(root, 'server/.env.example'), 'utf8').match(/^JWT_SECRET=(.*)$/m)[1];

test('[020] what a server may start with, by kind of server', async () => {
  const { evaluateStartupPolicy: ask } = await policy();
  for (const NODE_ENV of [undefined, '', 'production', 'Development', 'staging']) {
    const ok = (env) => ask({ NODE_ENV, ...env }).ok;
    assert.equal(ok({ JWT_SECRET: SECRET }), true, String(NODE_ENV));
    for (const bad of [undefined, '', example, 'cortex-dev-secret-DO-NOT-USE-IN-PROD', 'cortex-default-secret-CHANGE-ME', 'your-secret-key', 'a'.repeat(31)]) {
      assert.equal(ok({ JWT_SECRET: bad }), false, `${NODE_ENV}: a bad secret`);
    }
  }
  for (const NODE_ENV of ['development', 'test']) {
    const got = ask({ NODE_ENV, JWT_SECRET: 'short' });
    assert.deepEqual([got.ok, got.warnings.length], [true, 1]);
  }
});

test('[020] a key of the wrong shape, or a database told to be encrypted without one, stops any server', async () => {
  const { evaluateStartupPolicy: ask } = await policy();
  for (const NODE_ENV of [undefined, 'production', 'test']) {
    const base = { NODE_ENV, JWT_SECRET: SECRET };
    for (const name of ['EMAIL_ENCRYPTION_KEY', 'WAVE_PARTICIPATION_KEY', 'PUSH_SUBSCRIPTION_KEY', 'CREW_MEMBERSHIP_KEY', 'CRAWL_SECRET_KEY']) {
      assert.equal(ask({ ...base, [name]: HEX }).ok, true);
      for (const bad of ['ab', 'z'.repeat(64), `${HEX}0`]) {
        const got = ask({ ...base, [name]: bad });
        assert.equal(got.ok, false, name);
        assert.ok(got.refusals.join('\n').includes(name) && !got.refusals.join('\n').includes(bad.length > 10 ? bad : '\0'), 'names the setting, never its value');
      }
    }
    assert.equal(ask({ ...base, REQUIRE_DB_ENCRYPTION: 'true' }).ok, false);
    assert.equal(ask({ ...base, REQUIRE_DB_ENCRYPTION: 'yes' }).ok, false);
    assert.equal(ask({ ...base, REQUIRE_DB_ENCRYPTION: 'true', DB_ENCRYPTION_KEY: 'k' }).ok, true);
  }
});

test('[020] who may read answers, and where an http request is sent on to', async () => {
  const { originAllowed, httpsRedirectHost } = await policy();
  const ask = (origin, over = {}) => originAllowed(origin, { headers: { host: 'cortex.example' }, allowedOrigins: null, strict: true, development: false, ...over });
  assert.equal(ask(undefined), true);
  assert.equal(ask('https://cortex.example'), true, 'its own page');
  assert.equal(ask('https://cortex.example', { headers: { host: '127.0.0.1:3001', 'sec-fetch-site': 'same-origin' } }), true, 'its own page, through a proxy that renames the host');
  assert.equal(ask('https://other.example'), false);
  assert.equal(ask('https://other.example', { headers: { host: 'cortex.example', 'sec-fetch-site': 'cross-site' } }), false);
  assert.equal(ask('null'), false);
  // An http page of the same name is another site: the browser says so, or the
  // way the request came does.
  const at = (origin, headers) => ask(origin, { headers: { host: 'cortex.example', ...headers } });
  for (const site of ['same-site', 'cross-site']) for (const origin of ['http://cortex.example', 'https://cortex.example']) assert.equal(at(origin, { 'sec-fetch-site': site }), false, `${origin} ${site}`);
  assert.equal(at('http://cortex.example', { 'x-forwarded-proto': 'https' }), false);
  assert.equal(at('http://cortex.example', { 'x-forwarded-proto': 'https, http' }), false);
  assert.equal(at('https://cortex.example', { 'x-forwarded-proto': 'https' }), true);
  assert.equal(at('http://cortex.example', {}), true, 'a server reached over plain http');
  assert.equal(at('http://cortex.example', { 'x-forwarded-proto': 'http' }), true);
  assert.equal(ask('https://other.example', { strict: false }), false, 'CORS_STRICT_MODE=false is for development');
  assert.equal(ask('https://other.example', { allowedOrigins: ['https://other.example'] }), true);
  assert.equal(ask('https://cortex.example', { allowedOrigins: ['https://other.example'] }), false, 'a list is the whole list');
  assert.equal(ask('https://other.example', { development: true }), true);
  assert.equal(ask('https://other.example', { development: true, allowedOrigins: ['https://a.example'] }), false);

  const known = ['https://cortex.example', 'https://chat.example'];
  assert.equal(httpsRedirectHost('chat.example', known), 'chat.example');
  assert.equal(httpsRedirectHost('elsewhere.example', known), 'cortex.example');
  assert.equal(httpsRedirectHost('elsewhere.example', []), 'elsewhere.example');
  assert.equal(httpsRedirectHost('a b/c', []), null);
});

test('[020] the owner\'s check says so before a restart, without a value', T, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-21859-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = (lines) => {
    fs.writeFileSync(path.join(dir, '.env'), lines.join('\n'));
    const r = spawnSync(process.execPath, [path.join(root, 'tools/check-session-config.mjs'), dir], { env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 20000 });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const good = check(['USE_SQLITE=true', `JWT_SECRET=${SECRET}`, `EMAIL_ENCRYPTION_KEY=${HEX}`, 'OUTBOUND_ALLOWED_PRIVATE=192.168.1.20:8096,media.lan']);
  assert.equal(good.code, 0, good.text);
  assert.ok(good.text.includes("private addresses: 1 allowed, 1 entry(ies) can't be read"));
  const bad = check(['USE_SQLITE=true', `JWT_SECRET=${example}`]);
  assert.equal(bad.code, 1);
  assert.ok(bad.text.includes('JWT_SECRET is an example value'));
  for (const value of [SECRET, HEX, example, '192.168.1.20', 'media.lan']) assert.ok(!(good.text + bad.text).includes(value), 'a value was printed');
});

// ------------------------------------------------- the same, by starting it

for (const [what, env, words] of [
  ['without a signing secret', { JWT_SECRET: undefined }, 'JWT_SECRET is not set'],
  ['with the one in .env.example', { JWT_SECRET: example }, 'JWT_SECRET is an example value'],
  ['told to encrypt its database, without a key', { REQUIRE_DB_ENCRYPTION: 'true' }, 'DB_ENCRYPTION_KEY is not set'],
]) {
  test(`[020] with NODE_ENV unset, a server ${what} does not start`, T, async (t) => {
    const settings = Object.fromEntries(Object.entries({ ...PLAIN, ...env }).filter(([, v]) => v !== undefined));
    const got = await startServer(t, { env: settings, boots: false });
    assert.equal(got.code, 1, got.output.slice(-800));
    assert.ok(got.output.includes(words), got.output.slice(-800));
    assert.ok(!got.output.includes(example), 'a value is never printed');
  });
}
test('[020] counterfactual: asked whether NODE_ENV says production, it starts with the published one', T, async (t) => {
  const s = await startServer(t, { env: { ...PLAIN, JWT_SECRET: example }, patch: { 'lib/startup-policy.js': [swap('  const development = isDevelopmentEnvironment(env);', "  const development = env.NODE_ENV !== 'production';")] } });
  assert.equal((await s.api('GET', '/api/health')).status, 200);
});

const foreign = async (s) => {
  const from = (origin, extra = {}) => s.api('GET', '/api/health', { headers: { Origin: origin, ...extra } });
  const theirs = await from('https://other.example');
  const ours = await from(`http://${s.host}`);
  return { theirs: [theirs.status, theirs.headers.get('access-control-allow-origin')], ours: [ours.status, ours.headers.get('access-control-allow-origin') === `http://${s.host}`], none: (await s.api('GET', '/api/health')).status, text: theirs.text };
};
test('[020] with neither NODE_ENV nor ALLOWED_ORIGINS, only this site\'s own pages are answered', T, async (t) => {
  const s = await startServer(t, { env: PLAIN });
  const got = await foreign(s);
  assert.deepEqual([got.theirs, got.ours, got.none], [[403, null], [200, true], 200]);
  assert.ok(!/server\.js|node_modules/.test(got.text), 'and no stack is shown');
  const plain = await s.api('GET', '/api/health', { headers: { Origin: `http://${s.host}`, 'X-Forwarded-Proto': 'https' } });
  assert.deepEqual([plain.status, plain.headers.get('access-control-allow-origin')], [403, null], 'its http page, on an https server');
  // As a browser signs in on this site: a POST, which says its origin.
  const login = await s.api('POST', '/api/auth/login', { headers: { Origin: `http://${s.host}` }, body: { handle: 'ann', password: 'Audit-Fixes-3!' } });
  assert.equal(login.status, 200);
});
test('[020] counterfactual: with the old question, any site is', T, async (t) => {
  const s = await startServer(t, { env: PLAIN, patch: { 'server.js': [swap('strict: CORS_STRICT_MODE, development: DEVELOPMENT_SERVER })', "strict: CORS_STRICT_MODE, development: process.env.NODE_ENV !== 'production' })")] } });
  assert.deepEqual((await foreign(s)).theirs, [200, 'https://other.example']);
});

test('[020] told to enforce https, it does, towards a name that is its own', T, async (t) => {
  const s = await startServer(t, { env: { ...PLAIN, ENFORCE_HTTPS: 'true', ALLOWED_ORIGINS: 'https://cortex.example' } });
  const plain = await s.api('GET', '/api/health?a=1');
  assert.deepEqual([plain.status, plain.headers.get('location')], [301, 'https://cortex.example/api/health?a=1']);
  assert.equal((await s.api('GET', '/api/health', { headers: { 'X-Forwarded-Proto': 'https' } })).status, 200);
});

const demo = (s) => s.sql("SELECT COUNT(*) c FROM users WHERE handle IN ('mal', 'zoe')")[0].c;
test('[020] demo accounts are made only on a development or test server', T, async (t) => {
  const s = await startServer(t, { fresh: true, env: { ...PLAIN, SEED_DEMO_DATA: 'true' } });
  assert.equal(demo(s), 0);
  assert.ok(s.output().includes('SEED_DEMO_DATA=true is ignored'));
});
test('[020] and there they still are; counterfactual: without the check, everywhere', T, async (t) => {
  assert.equal(demo(await startServer(t, { fresh: true, env: { ...PLAIN, NODE_ENV: 'development', SEED_DEMO_DATA: 'true' } })), 2);
  const without = [swap("process.env.SEED_DEMO_DATA === 'true' && isDevelopmentEnvironment(process.env)", "process.env.SEED_DEMO_DATA === 'true'")];
  assert.equal(demo(await startServer(t, { fresh: true, env: { ...PLAIN, SEED_DEMO_DATA: 'true' }, patch: { 'database-sqlite.js': without } })), 2);
});
