// JWT, end to end over HTTP: the console copies the identity provider's public signing keys to the
// organisation in AI Gateway (and only those, next to keys someone else added), keeps them current, and takes
// them back; the user portal hands a signed-in person an access token from that provider, says what it lacks
// for AI Gateway, and asks AI Gateway whether it takes it. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject } from '../src/console/config.js';
import { createApp } from '../src/portal/server.js';

const TOKEN = 'jwt-test-token-0123456789abcdef0123456789abc';
const SECRET = 'test-secret-test-secret-test-secret';
let mock, idp, dir, configPath, server, base, auth;
const servers = [];

// A key someone added to the organisation by hand, which the console must leave alone.
const manual = { ...crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' }), kid: 'manual-1', use: 'sig', alg: 'RS256' };

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-jwt-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await s.json()).session}`;
});
after(async () => {
  for (const s of [server, ...servers]) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await idp.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const get = p => call('GET', p);
const post = (p, body = {}) => call('POST', p, body);
const cfg = () => loadConfig(configPath);
const heldKids = () => (mock.state.auth.jwks?.keys || []).map(k => k.kid);
const auditLines = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// The user portal with the settings the console would deploy, at its own address, and a browser for it: a
// cookie jar, and redirects followed by hand so each hop can be checked.
async function portal(extra = {}) {
  const port = await freePort(), at = `http://localhost:${port}`;
  const { NODE_ENV: _n, ...env } = envObject(cfg());
  const app = createApp({ ...env, ...mock.env, GATEWAY_URL: `${mock.url}/v1`, SESSION_SECRET: SECRET, PUBLIC_URL: at, PORT: String(port), ...extra });
  await new Promise(r => app.listen(port, r));
  servers.push(app);
  const jar = new Map();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const go = async (url, opts = {}) => {
    const r = await fetch(new URL(url, at), { redirect: 'manual', ...opts, headers: { ...(String(new URL(url, at)).startsWith(at) && { cookie: cookie() }), ...opts.headers } });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v) jar.set(k, v); else jar.delete(k); }
    return r;
  };
  // Follows redirects until the portal answers with something other than a redirect to itself or the provider.
  const follow = async start => {
    let r = await go(start), hops = [];
    for (let i = 0; i < 8 && r.status === 302; i++) {
      const to = new URL(r.headers.get('location'), at);
      hops.push(to);
      if (to.origin === at && !to.pathname.startsWith('/auth/')) break;
      r = await go(to);
    }
    return { r, hops, landed: hops.at(-1) };
  };
  await follow('/auth/login');
  const pickUp = (headers = { origin: at, 'sec-fetch-site': 'same-origin' }) => go('/api/token', { method: 'POST', headers })
    .then(async r => ({ status: r.status, headers: r.headers, body: await r.json() }));
  const json = async p => (await go(p)).json();
  return { at, app, jar, go, follow, pickUp, json };
}

/* ── Console ── */

test('setup: service account, gateway, sign-in with the provider, key admin', async () => {
  for (const [p, b] of [['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal', skipCheck: true }],
    ['/api/setup/sso', { publicUrl: 'https://portal.example.com', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }],
    ['/api/setup/keyadmin', mock.keyAdmin], ['/api/setup/done', {}]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
});

test('JWT starts off, with the sign-in issuer and the organisation of the workspaces', async () => {
  const r = await get('/api/keys/jwt');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.enabled, false);
  assert.equal(r.body.issuer, idp.issuer);
  assert.equal(r.body.scope, 'completions.write');
  assert.deepEqual(r.body.orgs, ['org-mock']);
  assert.equal(envObject(cfg()).JWT_AUTH, undefined);
});

test('turning JWT on copies the provider\'s RS256 keys of 2048 bits or more next to the others, and never the JWKS URL', async () => {
  mock.state.auth.jwks = { keys: [manual] };
  const r = await post('/api/keys/jwt', { enabled: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.keys, r.body.forPeople], [1, true]);
  assert.deepEqual(heldKids(), ['manual-1', 'stub-1'], 'the 1024-bit and EC keys are left out');
  const copied = mock.state.auth.jwks.keys[1];
  assert.deepEqual(Object.keys(copied).sort(), ['alg', 'e', 'kid', 'kty', 'n', 'use'], 'public parts only');
  assert.equal(mock.state.auth.jwks_url, 'https://keys.paloaltonetworks.com/mock-tenant/jwks');
  const put = mock.state.calls.filter(c => c.plane === 'admin' && c.method === 'PUT').at(-1);
  assert.deepEqual(Object.keys(put.body), ['settings']);
  assert.deepEqual(Object.keys(put.body.settings), ['jwks']);
  const j = cfg().jwt;
  assert.deepEqual([j.enabled, j.issuer, j.kids, j.jwksUri], [true, idp.issuer, ['stub-1'], `${idp.issuer}/keys`]);
  assert.deepEqual(auditLines().at(-1), { ...auditLines().at(-1), audit: 'jwt.on', outcome: 'ok', orgs: ['org-mock'], kids: ['stub-1'] });
  const info = await get('/api/keys/jwt');
  assert.deepEqual([info.body.enabled, info.body.changed, info.body.missing], [true, false, []]);
  assert.ok(!JSON.stringify(info.body).includes('mock-registry-password') && !JSON.stringify(info.body).includes('mock-scim-token'), 'no credentials');
});

test('the user portal gets JWT_AUTH only while JWT uses the sign-in issuer, and JWT_SCOPES only when it differs', () => {
  assert.equal(envObject(cfg()).JWT_AUTH, 'on');
  assert.equal(envObject(cfg()).JWT_SCOPES, undefined);
  const c = cfg();
  assert.equal(envObject({ ...c, jwt: { ...c.jwt, scope: 'completions.write mcp.invoke' } }).JWT_SCOPES, 'completions.write mcp.invoke');
  assert.equal(envObject({ ...c, jwt: { ...c.jwt, issuer: 'https://other.example.com' } }).JWT_AUTH, undefined);
});

test('a provider with new keys shows as changed; Update copies them and drops the ones it retired, never another\'s', async () => {
  idp.state.rotate();
  let info = await get('/api/keys/jwt');
  assert.deepEqual([info.body.changed, info.body.providerKeys], [true, 2]);
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  assert.deepEqual(heldKids(), ['manual-1', 'stub-1', 'stub-2']);
  idp.state.retire();
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  assert.deepEqual(heldKids(), ['manual-1', 'stub-2']);
  assert.deepEqual(cfg().jwt.kids, ['stub-2']);
  info = await get('/api/keys/jwt');
  assert.equal(info.body.changed, false);
  assert.equal(auditLines().at(-1).audit, 'jwt.update');
});

test('a key someone else added with the same ID and another value is not replaced', async () => {
  const other = { ...manual, kid: 'stub-3' };
  mock.state.auth.jwks.keys.push(other);
  idp.state.rotate();   // the provider's next key is stub-3 too
  const r = await post('/api/keys/jwt', { enabled: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /already holds another key with the ID stub-3/);
  assert.equal(mock.state.auth.jwks.keys.find(k => k.kid === 'stub-3').n, manual.n);
  mock.state.auth.jwks.keys = mock.state.auth.jwks.keys.filter(k => k !== other);
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  assert.deepEqual(heldKids(), ['manual-1', 'stub-2', 'stub-3']);
});

test('when AI Gateway answers a write but does not keep it, the console says so', async () => {
  mock.state.ignoreKeyWrites = true;
  idp.state.rotate();
  const r = await post('/api/keys/jwt', { enabled: true });
  mock.state.ignoreKeyWrites = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /did not keep the signing keys/);
  assert.deepEqual(auditLines().at(-1), { ...auditLines().at(-1), audit: 'jwt.update', outcome: 'error', restored: true });
  assert.deepEqual(cfg().jwt.kids, ['stub-2', 'stub-3'], 'what each organisation held is put back, and so is the record');
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  assert.deepEqual(heldKids(), ['manual-1', 'stub-2', 'stub-3', 'stub-4']);
});

test('the console refuses a scope with quotes, and an issuer that is not https', async () => {
  assert.match((await post('/api/keys/jwt', { enabled: true, scope: '"x"' })).body.error, /without quotes/);
  assert.match((await post('/api/keys/jwt', { enabled: true, issuer: 'http://login.example.com' })).body.error, /https/);
});

/* ── User portal ── */

let sarah;
test('the portal hands a signed-in person a token from their provider, once, and AI Gateway takes it', async () => {
  sarah = await portal();
  assert.equal((await sarah.json('/api/me')).config.jwt, true);
  const { hops, landed } = await sarah.follow('/auth/token');
  const ask = new URL(hops[0]);
  assert.equal(ask.origin, idp.issuer);
  assert.equal(ask.searchParams.get('prompt'), 'none', 'asked without a prompt first');
  assert.deepEqual(ask.searchParams.get('scope').split(' '), ['openid', 'email', 'profile', 'completions.write']);
  assert.equal(ask.searchParams.get('login_hint'), 'sarah.chen@example.com');
  assert.equal(landed.pathname + landed.search + landed.hash, '/?token=ready#keys');
  assert.ok(sarah.jar.has('tok0'), 'the token waits in a cookie');
  assert.ok(!sarah.jar.get('tok0').includes('eyJ'), 'encrypted, not the token itself');

  assert.equal((await sarah.pickUp({ origin: 'https://evil.example' })).status, 403, 'only the page may pick it up');
  const r = await sarah.pickUp();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.body.token.split('.').length, 3);
  assert.deepEqual(r.body.missing, []);
  assert.deepEqual(r.body.gateway, { ok: true, text: 'AI Gateway accepts this token.' });
  assert.ok(r.body.expiresAt > Date.now() + 3_000_000);
  assert.equal(r.body.workspace, null);
  assert.equal((await sarah.pickUp()).status, 410, 'once');
  assert.ok(!sarah.jar.has('tok0'), 'the cookie is cleared');

  // A call with it counts as hers on Overview, where the gateway names her by the part of her email before the @.
  const before = (await sarah.json('/api/w/ws-quant/overview')).requests;
  const chat = await fetch(`${mock.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${r.body.token}`, 'content-type': 'application/json', 'x-portkey-workspace': 'ws-quant-1a2b' }, body: '{}' });
  assert.equal(chat.status, 200);
  assert.deepEqual(mock.state.jwtCalls.at(-1), { ...mock.state.jwtCalls.at(-1), ws: 'ws-quant', user: 'sarah.chen' });
  mock.state.jwtCalls.at(-1).at -= 2000;   // the logs query ends on a whole second
  sarah.app.close();
  const again = await portal();   // a fresh portal, so no cached overview
  assert.equal((await again.json('/api/w/ws-quant/overview')).requests, before + 1);
});

test('the token cookie is set only for its pick-up, HttpOnly, for two minutes', async () => {
  const p = await portal();
  const r = await p.go('/auth/token');
  let res = await p.go(r.headers.get('location'));
  res = await p.go(res.headers.get('location'));
  const set = res.headers.getSetCookie().find(c => c.startsWith('tok0='));
  assert.match(set, /Path=\/api\/token; HttpOnly; SameSite=Lax; Max-Age=120/);
});

test('a provider that wants a prompt is asked once more, with one', async () => {
  idp.state.silentError = 'login_required';
  const p = await portal();
  const { hops, landed } = await p.follow('/auth/token');
  idp.state.silentError = null;
  assert.ok(hops.some(h => h.pathname === '/auth/token' && h.searchParams.get('again') === '1'));
  const second = hops.filter(h => h.origin === idp.issuer).at(-1);
  assert.equal(second.searchParams.get('prompt'), null);
  assert.equal(landed.search, '?token=ready');
});

test('a refused scope, someone else\'s account or a token that is not a JWT each come back as a notice', async () => {
  const p = await portal();
  const landing = async () => { const { landed } = await p.follow('/auth/token'); return landed.searchParams.get('token'); };
  idp.state.scopeError = true;
  assert.equal(await landing(), 'scope');
  idp.state.scopeError = false;
  idp.state.tokenEmail = 'marco.ruiz@example.com';
  assert.equal(await landing(), 'other_account');
  idp.state.tokenEmail = null;
  idp.state.opaque = true;
  assert.equal(await landing(), 'not_jwt');
  idp.state.opaque = false;
  assert.equal((await p.pickUp()).status, 410, 'nothing to pick up');
});

test('what a token lacks for AI Gateway is named, and AI Gateway\'s own verdict shown', async () => {
  const p = await portal();
  idp.state.accessClaims = { organisation_id: undefined, email_id: undefined, scope: 'openid' };
  await p.follow('/auth/token');
  idp.state.accessClaims = {};
  let r = await p.pickUp();
  assert.deepEqual(r.body.missing, ['It has no organisation_id claim.', 'Its scope does not include completions.write.',
    'It has no email_id claim, so AI Gateway cannot tell which workspaces are yours.']);
  assert.equal(r.body.gateway.ok, false);
  assert.ok(!/Error Code/.test(r.body.gateway.text));

  idp.state.accessClaims = { workspace_slug: 'ws-data-3c4d' };
  await p.follow('/auth/token');
  idp.state.accessClaims = {};
  r = await p.pickUp();
  assert.equal(r.body.workspace, 'Data Platform', 'a token for one workspace says which');

  idp.state.rotate();   // signs with a key the console has not copied yet
  await p.follow('/auth/token');
  r = await p.pickUp();
  assert.deepEqual(r.body.gateway, { ok: false, code: 'unknown_key', text: 'AI Gateway does not have the key this token was signed with. Ask your admin to update JWT in the admin console.' });
  assert.equal((await get('/api/keys/jwt')).body.changed, true, 'and the console offers Update');
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  await p.follow('/auth/token');
  assert.equal((await p.pickUp()).body.gateway.ok, true);
});

test('a portal without JWT_AUTH offers no token, and JWT_AUTH needs SSO', async () => {
  const p = await portal({ JWT_AUTH: 'off' });
  assert.equal((await p.json('/api/me')).config.jwt, false);
  const { landed } = await p.follow('/auth/token');
  assert.equal(landed.search, '?token=off');
  assert.equal((await p.pickUp()).status, 404);
  const env = { ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET };
  assert.throws(() => createApp({ ...env, DEV_LOGIN_EMAIL: 'a@b.c', JWT_AUTH: 'on' }), /needs SSO/);
  assert.throws(() => createApp({ ...env, DEV_LOGIN_EMAIL: 'a@b.c', JWT_AUTH: 'yes' }), /on, first or off/);
});

/* ── Turning it off ── */

test('turning JWT off removes only the keys the console copied, and clears the keys when none are left', async () => {
  const r = await post('/api/keys/jwt', { enabled: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(heldKids(), ['manual-1']);
  assert.deepEqual([cfg().jwt.enabled, cfg().jwt.kids], [false, []]);
  assert.equal(envObject(cfg()).JWT_AUTH, undefined);
  assert.equal(auditLines().at(-1).audit, 'jwt.off');
  mock.state.auth.jwks = null;
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  assert.equal((await post('/api/keys/jwt', { enabled: false })).status, 200);
  assert.equal(mock.state.auth.jwks, null, 'cleared, as it was');
});

test('the same key someone else added stays theirs: it is not recorded, and turning JWT off leaves it', async () => {
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  const copies = mock.state.auth.jwks.keys.map(k => ({ ...k }));
  assert.equal((await post('/api/keys/jwt', { enabled: false })).status, 200);
  mock.state.auth.jwks = { keys: copies };   // added by hand in Strata Cloud Manager
  assert.equal((await post('/api/keys/jwt', { enabled: true })).status, 200);
  assert.deepEqual(cfg().jwt.kids, [], 'none of them is the console\'s');
  assert.equal((await post('/api/keys/jwt', { enabled: false })).status, 200);
  assert.deepEqual(mock.state.auth.jwks.keys.map(k => k.kid), copies.map(k => k.kid));
  mock.state.auth.jwks = null;
});

test('JWT changes run one at a time: on and off sent together end off, with nothing left behind', async () => {
  const [on, off] = await Promise.all([post('/api/keys/jwt', { enabled: true }), post('/api/keys/jwt', { enabled: false })]);
  assert.deepEqual([on.status, off.status], [200, 200]);
  assert.deepEqual([cfg().jwt.enabled, cfg().jwt.kids], [false, []]);
  assert.equal(mock.state.auth.jwks, null);
});
