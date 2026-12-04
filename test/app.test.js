import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createApp } from '../server.js';

let mock;
const apps = [];
const SECRET = 'test-secret-test-secret-test-secret';

async function listen(server) {
  await new Promise(r => server.listen(0, r));
  apps.push(server);
  return `http://localhost:${server.address().port}`;
}

// Build a session cookie the way server.js signs it, so tests can forge, expire or tamper with one.
function forgeSid(payload, secret = SECRET) {
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `sid=${p}.${crypto.createHmac('sha256', secret).update(p).digest('base64url')}`;
}

// One app per signed-in user, because DEV_LOGIN_EMAIL fixes the identity of /auth/login.
async function signIn(email, extraEnv = {}) {
  const server = createApp({
    MGMT_PLANE_BASE_URL: mock.url, MGMT_ADMIN_KEY: 'mock-key', GATEWAY_URL: 'https://gateway.example.com/v1',
    SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: email, ...extraEnv,
  });
  const base = await listen(server);
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (method, path, body, headers = { 'content-type': 'application/json' }) => {
    const r = await fetch(base + path, { method, headers: { cookie, ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { base, call };
}

let sarah, diane;   // sarah: member of ws-quant, manager of ws-data. diane: member of ws-data.
before(async () => {
  mock = await startMockMgmtPlane();
  sarah = await signIn('sarah.chen@example.com');
  diane = await signIn('diane.kowalski@example.com');
});
after(async () => {
  for (const s of apps) await new Promise(r => s.close(r));
  await mock.close();
});
const lastCall = (method, path) => mock.state.calls.findLast(c => c.method === method && c.path === path);

test('API needs a session', async () => {
  const r = await fetch(`${sarah.base}/api/me`);
  assert.equal(r.status, 401);
});

test('/api/me returns the role per workspace and no service key', async () => {
  const { status, body } = await sarah.call('GET', '/api/me');
  assert.equal(status, 200);
  assert.equal(body.user.name, 'Sarah Chen');
  assert.deepEqual(body.workspaces.map(w => [w.id, w.role]).sort(), [['ws-data', 'manager'], ['ws-quant', 'member']]);
  assert.ok(!JSON.stringify(body).includes('mock-key'));
});

test('members cannot use manager routes', async () => {
  assert.equal((await sarah.call('GET', '/api/w/ws-quant/keys?scope=all')).status, 403);
  assert.equal((await sarah.call('GET', '/api/w/ws-quant/members')).status, 403);
  assert.equal((await sarah.call('GET', '/api/w/ws-quant/overview?scope=workspace')).status, 403);
});

test('unknown workspace is 404', async () => {
  assert.equal((await diane.call('GET', '/api/w/ws-quant/keys')).status, 404);
});

test('member creates own key; full key only in the create response', async () => {
  const created = await sarah.call('POST', '/api/w/ws-quant/keys',
    { name: 'laptop', env: 'Production', rate: 30, unit: 'rpm', credit_limit: 100, alert: 75, user_id: 'u-marco', _user: 'x@evil' });
  assert.equal(created.status, 403);   // user_id for someone else is refused

  const ok = await sarah.call('POST', '/api/w/ws-quant/keys', { name: 'laptop', env: 'Production', rate: 30, unit: 'rpm', credit_limit: 100, alert: 75 });
  assert.equal(ok.status, 201);
  assert.match(ok.body.full, /^sk-mock-/);
  const sent = lastCall('POST', '/api-keys/workspace/user').body;
  assert.equal(sent.user_id, 'u-sarah');
  assert.equal(sent.workspace_id, 'ws-quant');
  assert.deepEqual(sent.defaults.metadata, { environment: 'Production', _user: 'sarah.chen@example.com' });
  assert.deepEqual(sent.usage_limits, { type: 'cost', credit_limit: 100, periodic_reset: 'monthly', alert_threshold: 75 });

  const list = await sarah.call('GET', '/api/w/ws-quant/keys');
  const mine = list.body.find(k => k.id === ok.body.id);
  assert.ok(mine);
  assert.ok(!JSON.stringify(list.body).includes(ok.body.full));
  assert.ok(list.body.every(k => k.type === 'user'));
  assert.ok(!list.body.some(k => k.id === 'k5c6'));   // marco's key is hidden
});

test('member cannot rotate or delete another user\'s key', async () => {
  assert.equal((await sarah.call('DELETE', '/api/w/ws-quant/keys/k5c6')).status, 404);
  assert.equal((await sarah.call('POST', '/api/w/ws-quant/keys/k5c6/rotate')).status, 404);
  assert.ok(mock.state.keys.some(k => k.id === 'k5c6'));
});

test('member rotates and deletes own key', async () => {
  const rot = await sarah.call('POST', '/api/w/ws-quant/keys/k1a2/rotate');
  assert.equal(rot.status, 200);
  assert.match(rot.body.full, /^sk-mock-/);
  assert.ok(rot.body.old_key_expires_at);
  assert.deepEqual(lastCall('POST', '/api-keys/k1a2/rotate').body, {});
  assert.equal((await sarah.call('DELETE', '/api/w/ws-quant/keys/k1a2')).status, 200);
  assert.ok(!mock.state.keys.some(k => k.id === 'k1a2'));
});

test('member cannot create a service key', async () => {
  assert.equal((await diane.call('POST', '/api/w/ws-data/keys', { name: 'svc', type: 'service' })).status, 403);
});

test('manager creates a key for a member and a service key', async () => {
  const forDiane = await sarah.call('POST', '/api/w/ws-data/keys', { name: 'for-diane', user_id: 'u-diane' });
  assert.equal(forDiane.status, 201);
  const userBody = lastCall('POST', '/api-keys/workspace/user').body;
  assert.equal(userBody.user_id, 'u-diane');
  assert.equal(userBody.defaults.metadata._user, 'diane.kowalski@example.com');

  const svc = await sarah.call('POST', '/api/w/ws-data/keys', { name: 'etl', type: 'service', credit_limit: 200 });
  assert.equal(svc.status, 201);
  const svcBody = lastCall('POST', '/api-keys/workspace/service').body;
  assert.equal(svcBody.user_id, undefined);
  assert.equal(svcBody.defaults.metadata._user, undefined);

  const outsider = await sarah.call('POST', '/api/w/ws-data/keys', { name: 'x', user_id: 'u-marco' });
  assert.equal(outsider.status, 400);   // marco is not in ws-data

  const all = await sarah.call('GET', '/api/w/ws-data/keys?scope=all');
  const byName = Object.fromEntries(all.body.map(k => [k.name, k]));
  assert.equal(byName['for-diane'].owner, 'Diane Kowalski');
  assert.equal(byName.etl.type, 'service');
  assert.equal(byName.etl.owner, null);
});

test('writes need a JSON content type', async () => {
  const r = await sarah.call('POST', '/api/w/ws-quant/keys', { name: 'x' }, { 'content-type': 'text/plain' });
  assert.equal(r.status, 415);
});

test('overview filters by _user and converts cents to dollars', async () => {
  const { status, body } = await diane.call('GET', '/api/w/ws-data/overview?scope=me');
  assert.equal(status, 200);
  const q = lastCall('GET', '/analytics/graphs/cost').query;
  assert.equal(q.workspace_slug, 'data-platform');
  assert.deepEqual(JSON.parse(q.metadata), { _user: 'diane.kowalski@example.com' });
  const requests = body.series.reduce((s, p) => s + p.requests, 0);
  assert.equal(body.requests, requests);
  assert.ok(Math.abs(body.spend - requests * 0.014) < 0.01);
});

test('members page shows usage per _user and the rest as unattributed', async () => {
  const { status, body } = await sarah.call('GET', '/api/w/ws-data/members');
  assert.equal(status, 200);
  const mine = (await sarah.call('GET', '/api/w/ws-data/overview?scope=me')).body;
  const total = (await sarah.call('GET', '/api/w/ws-data/overview?scope=workspace')).body;
  const sarahRow = body.find(m => m.email === 'sarah.chen@example.com');
  assert.equal(sarahRow.requests, mine.requests);
  assert.equal(body.at(-1).id, 'unattributed');
  assert.equal(body.reduce((s, r) => s + r.requests, 0), total.requests);
});

test('catalog lists enabled models as @provider/model with USD per 1M tokens', async () => {
  const { body } = await diane.call('GET', '/api/w/ws-data/catalog');
  const sonnet = body.models.find(m => m.id === '@anthropic-prod/claude-sonnet-5');
  assert.equal(sonnet.provider, 'Anthropic');
  assert.ok(Math.abs(sonnet.input - 3) < 1e-9 && Math.abs(sonnet.output - 15) < 1e-9);
  assert.ok(!body.models.some(m => m.id.endsWith('gpt-4o-mini')));
  assert.equal(body.mcpServers.length, 2);
});

/* ── Startup configuration guards ── */

const validEnv = (over = {}) => ({
  MGMT_PLANE_BASE_URL: 'https://mgmt.example.com/v1', MGMT_ADMIN_KEY: 'k', GATEWAY_URL: 'https://gw.example.com/v1',
  SESSION_SECRET: 'x'.repeat(32), PUBLIC_URL: 'https://portal.example.com',
  OIDC_ISSUER: 'https://idp.example.com', OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: 's', ...over,
});

test('startup refuses a missing required variable', () => {
  for (const v of ['MGMT_PLANE_BASE_URL', 'MGMT_ADMIN_KEY', 'GATEWAY_URL']) {
    assert.throws(() => createApp(validEnv({ [v]: undefined })), new RegExp(`${v} is required`));
    assert.throws(() => createApp(validEnv({ [v]: '' })), new RegExp(`${v} is required`));
  }
});

test('startup needs SESSION_SECRET of at least 32 characters', () => {
  const msg = /SESSION_SECRET must be at least 32 characters/;
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: undefined })), msg);
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: '' })), msg);
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: 'x'.repeat(31) })), msg);
  assert.doesNotThrow(() => createApp(validEnv({ SESSION_SECRET: 'x'.repeat(32) })));
});

test('startup refuses DEV_LOGIN_EMAIL when NODE_ENV=production', () => {
  assert.throws(() => createApp(validEnv({ NODE_ENV: 'production', DEV_LOGIN_EMAIL: 'a@example.com' })),
    /DEV_LOGIN_EMAIL is not allowed in production/);
  // Even with no OIDC settings, the production guard is the error reported.
  assert.throws(() => createApp(validEnv({ NODE_ENV: 'production', DEV_LOGIN_EMAIL: 'a@example.com', OIDC_ISSUER: undefined })),
    /DEV_LOGIN_EMAIL is not allowed in production/);
  assert.doesNotThrow(() => createApp(validEnv({ NODE_ENV: 'development', DEV_LOGIN_EMAIL: 'a@example.com' })));
  assert.doesNotThrow(() => createApp(validEnv({ NODE_ENV: 'production' })));
});

test('startup needs all three OIDC settings unless DEV_LOGIN_EMAIL is set', () => {
  for (const v of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) {
    assert.throws(() => createApp(validEnv({ [v]: undefined })), /Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET/);
  }
  assert.doesNotThrow(() => createApp(validEnv({
    OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined, DEV_LOGIN_EMAIL: 'a@example.com',
  })));
});

/* ── Cookie flags ── */

const cookieFor = async (publicUrl, path = '/auth/login') => {
  const env = { MGMT_PLANE_BASE_URL: mock.url, MGMT_ADMIN_KEY: 'mock-key', GATEWAY_URL: 'https://gw.example.com/v1',
    SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com', ...(publicUrl && { PUBLIC_URL: publicUrl }) };
  const base = await listen(createApp(env));
  return (await fetch(base + path, { redirect: 'manual' })).headers.get('set-cookie');
};

test('cookies are Secure only when PUBLIC_URL is https', async () => {
  for (const url of ['https://portal.example.com', 'HTTPS://Portal.Example.com/']) {
    const login = await cookieFor(url);
    assert.match(login, /^sid=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=28800; Secure$/, url);
    assert.match(await cookieFor(url, '/auth/logout'), /^sid=; .*Max-Age=0; Secure$/, url);
  }
  for (const url of ['http://portal.example.com', undefined]) {
    const login = await cookieFor(url);
    assert.match(login, /HttpOnly; SameSite=Lax/);
    assert.ok(!/Secure/i.test(login), `no Secure for ${url ?? 'default PUBLIC_URL'}`);
  }
});

test('production OIDC login sets a Secure, HttpOnly state cookie and redirects to the IdP', async () => {
  const idp = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ issuer: 'https://idp.example.com', authorization_endpoint: 'https://idp.example.com/authorize' }));
  });
  const issuer = await listen(idp);
  const base = await listen(createApp(validEnv({ NODE_ENV: 'production', OIDC_ISSUER: issuer, MGMT_PLANE_BASE_URL: mock.url })));
  const r = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get('location'));
  assert.equal(to.origin + to.pathname, 'https://idp.example.com/authorize');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://portal.example.com/auth/callback');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  assert.match(r.headers.get('set-cookie'), /^oidc=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
});

/* ── Sessions ── */

test('forged, tampered, expired and malformed sessions get 401', async () => {
  const me = cookie => fetch(`${sarah.base}/api/me`, { headers: { cookie } }).then(r => r.status);
  const exp = Date.now() + 3_600_000;
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp })), 200);   // control: correct signature
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp }, 'w'.repeat(32))), 401);
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp: Date.now() - 1000 })), 401);
  const [p, s] = forgeSid({ email: 'diane.kowalski@example.com', exp }).slice(4).split('.');
  const swapped = Buffer.from(JSON.stringify({ email: 'sarah.chen@example.com', exp })).toString('base64url');
  assert.equal(await me(`sid=${swapped}.${s}`), 401);   // payload changed, signature kept
  assert.equal(await me(`sid=${p}`), 401);
  assert.equal(await me('sid=garbage'), 401);
  // A non-ASCII signature with the right character count used to throw inside timingSafeEqual (500).
  assert.equal(await me(`sid=${p}.${'é'.repeat(s.length)}`), 401);
});

test('a valid session for an email not in the management plane gets 403', async () => {
  const cookie = forgeSid({ email: 'stranger@example.com', exp: Date.now() + 3_600_000 });
  for (const path of ['/api/me', '/api/w/ws-data/keys', '/api/w/ws-data/catalog']) {
    const r = await fetch(sarah.base + path, { headers: { cookie } });
    assert.equal(r.status, 403, path);
    assert.match((await r.json()).error, /do not have access/);
  }
});

/* ── Role checks ── */

test('member manager-route requests are refused before any management-plane call', async () => {
  await diane.call('GET', '/api/me');   // warm the user cache
  for (const path of ['/api/w/ws-data/keys?scope=all', '/api/w/ws-data/members', '/api/w/ws-data/overview?scope=workspace']) {
    const before = mock.state.calls.length;
    const r = await diane.call('GET', path);
    assert.equal(r.status, 403, path);
    assert.equal(r.body.error, 'Only workspace managers can do this');
    assert.equal(mock.state.calls.length, before, `${path} reached the management plane`);
  }
});

test('member key creation: own user_id is allowed, anyone else\'s is refused without a call', async () => {
  const own = await diane.call('POST', '/api/w/ws-data/keys', { name: 'own', user_id: 'u-diane' });
  assert.equal(own.status, 201);
  assert.equal(lastCall('POST', '/api-keys/workspace/user').body.user_id, 'u-diane');

  const before = mock.state.calls.length;
  const forSarah = await diane.call('POST', '/api/w/ws-data/keys', { name: 'x', user_id: 'u-sarah' });
  assert.equal(forSarah.status, 403);
  assert.equal(forSarah.body.error, 'Only managers can create keys for other members');
  const svc = await diane.call('POST', '/api/w/ws-data/keys', { name: 'x', type: 'service', user_id: 'u-diane' });
  assert.equal(svc.status, 403);
  assert.equal(svc.body.error, 'Only managers can create service keys');
  assert.equal(mock.state.calls.length, before);
});

test('member key list hides service keys and other members\' keys', async () => {
  const { status, body } = await diane.call('GET', '/api/w/ws-data/keys');
  assert.equal(status, 200);
  const ids = body.map(k => k.id);
  assert.ok(ids.includes('k9e0'));
  assert.ok(!ids.includes('kaf1'), 'service key visible to a member');
  assert.ok(!ids.includes('k7d8'), 'another member\'s key visible');
  assert.ok(body.every(k => k.type === 'user' && k.owner === 'Diane Kowalski'));
});

test('member cannot rotate or delete a service key or a key from another workspace', async () => {
  const start = mock.state.calls.length;
  for (const id of ['kaf1', 'k7d8', 'k5c6']) {   // service key, sarah's key, ws-quant key
    assert.equal((await diane.call('POST', `/api/w/ws-data/keys/${id}/rotate`)).status, 404, id);
    assert.equal((await diane.call('DELETE', `/api/w/ws-data/keys/${id}`)).status, 404, id);
    assert.ok(mock.state.keys.some(k => k.id === id), `${id} was deleted`);
  }
  // Only the ownership lookups reached the management plane, never a rotate or delete.
  const sent = mock.state.calls.slice(start);
  assert.ok(sent.length > 0 && sent.every(c => c.method === 'GET'), JSON.stringify(sent.map(c => `${c.method} ${c.path}`)));
});

test('manager role does not carry over to keys in another workspace', async () => {
  // sarah manages ws-data; k5c6 is marco's key in ws-quant.
  assert.equal((await sarah.call('POST', '/api/w/ws-data/keys/k5c6/rotate')).status, 404);
  assert.equal((await sarah.call('DELETE', '/api/w/ws-data/keys/k5c6')).status, 404);
  assert.ok(mock.state.keys.some(k => k.id === 'k5c6'));
});

test('deletes need a JSON content type', async () => {
  const r = await sarah.call('DELETE', '/api/w/ws-data/keys/kaf1', undefined, { 'content-type': 'text/plain' });
  assert.equal(r.status, 415);
  assert.ok(mock.state.keys.some(k => k.id === 'kaf1'));
});

test('manager rotates a member\'s key and deletes a service key', async () => {
  const rot = await sarah.call('POST', '/api/w/ws-data/keys/k9e0/rotate');
  assert.equal(rot.status, 200);
  assert.match(rot.body.full, /^sk-mock-/);
  assert.equal((await sarah.call('DELETE', '/api/w/ws-data/keys/kaf1')).status, 200);
  assert.ok(!mock.state.keys.some(k => k.id === 'kaf1'));
});

test('admin maps to manager, unknown roles to member, and no role means no access', async () => {
  mock.state.workspaces.push({ id: 'ws-lab', slug: 'lab', name: 'Lab' });
  mock.state.users.push({ id: 'u-ada', email: 'ada@example.com', first_name: 'Ada', last_name: 'L', workspace_ids: ['ws-quant', 'ws-lab', 'ws-data'] });
  mock.state.roles['ws-quant']['u-ada'] = 'admin';
  mock.state.roles['ws-lab'] = { 'u-ada': 'viewer' };   // not in ws-data at all
  const ada = await signIn('ada@example.com');

  const me = await ada.call('GET', '/api/me');
  assert.deepEqual(me.body.workspaces.map(w => [w.id, w.role]).sort(), [['ws-lab', 'member'], ['ws-quant', 'manager']]);
  assert.equal((await ada.call('GET', '/api/w/ws-quant/members')).status, 200);
  assert.equal((await ada.call('GET', '/api/w/ws-lab/members')).status, 403);
  assert.equal((await ada.call('GET', '/api/w/ws-lab/keys?scope=all')).status, 403);
  assert.equal((await ada.call('GET', '/api/w/ws-data/keys')).status, 404);
});
