// JWT first, end to end over HTTP: setup finds that AI Gateway already takes the sign-in provider's tokens (by
// the organisation's JWKS URL, or by keys someone added in Strata Cloud Manager), records it, and the user portal
// then leads with a token (JWT_AUTH=first) and keeps API keys behind a link. The admin can switch to tokens and
// keys. Keys the console copied itself never count as trust set up elsewhere. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject, jwtLead } from '../src/console/config.js';
import { createApp } from '../src/portal/server.js';

const TOKEN = 'jwt-first-test-token-0123456789abcdef0123456';
const SECRET = 'test-secret-test-secret-test-secret';
const PLATFORM = 'https://keys.paloaltonetworks.com/mock-tenant/jwks';
let mock, idp, dir, configPath, server, base, auth;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-jwt-first-'));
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
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sso = () => post('/api/setup/sso', { publicUrl: 'https://portal.example.com', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret });
// The stub provider's current public signing key, as someone would add it in Strata Cloud Manager.
const providerKey = async kid => (await (await fetch(`${idp.issuer}/keys`)).json()).keys.find(k => k.kid === kid);

// The user portal with the settings the console would deploy, at its own address, signed in as Sarah.
async function portal(extra = {}) {
  const port = await freePort(), at = `http://localhost:${port}`;
  const { NODE_ENV: _n, ...env } = envObject(cfg());
  const app = createApp({ ...env, ...mock.env, GATEWAY_URL: `${mock.url}/v1`, SESSION_SECRET: SECRET, PUBLIC_URL: at, PORT: String(port), ...extra });
  await new Promise(r => app.listen(port, r));
  servers.push(app);
  const jar = new Map();
  const go = async (url, opts = {}) => {
    const r = await fetch(new URL(url, at), { redirect: 'manual', ...opts, headers: { ...(String(new URL(url, at)).startsWith(at) && { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }), ...opts.headers } });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v) jar.set(k, v); else jar.delete(k); }
    return r;
  };
  const follow = async start => {
    let r = await go(start), last;
    for (let i = 0; i < 8 && r.status === 302; i++) {
      last = new URL(r.headers.get('location'), at);
      if (last.origin === at && !last.pathname.startsWith('/auth/')) break;
      r = await go(last);
    }
    return last;
  };
  await follow('/auth/login');
  return { at, app, go, follow, json: async p => (await go(p)).json() };
}

test('setup: service account and gateway; AI Gateway trusts only the platform\'s keys', async () => {
  for (const [p, b] of [['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal', skipCheck: true }]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
  assert.equal(mock.state.auth.jwks_url, PLATFORM);
  assert.equal(mock.state.auth.jwks, null);
});

test('the scan names a provider AI Gateway trusts by its JWKS URL, and the sign-in step starts from it', async () => {
  mock.state.auth.jwks_url = 'https://login.example.com/realms/acme/protocol/openid-connect/certs';
  const scan = await get('/api/setup/scan');
  assert.equal(scan.status, 200, JSON.stringify(scan.body));
  assert.deepEqual(scan.body.jwt.issuer, { provider: 'Keycloak', issuer: 'https://login.example.com/realms/acme' });
  assert.ok(scan.body.plan.steps.some(s => s.id === 'jwt-first'), 'the plan leads with tokens');
  assert.deepEqual((await get('/api/setup')).body.values.sso.scannedIssuer, { provider: 'Keycloak', issuer: 'https://login.example.com/realms/acme' });
});

test('a sign-in provider AI Gateway does not take tokens from: people use API keys', async () => {
  mock.state.auth.jwks_url = PLATFORM;
  const r = await sso();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.jwt, { forPeople: false, lead: null, console: false, outside: { trusted: false, by: null, keys: 1, held: 0, error: null } });
  assert.equal(cfg().jwt.trusted, null);
  assert.equal(envObject(cfg()).JWT_AUTH, undefined);
  assert.equal((await post('/api/setup/jwt-lead', { lead: 'tokens' })).status, 400, 'no lead to choose without tokens');
});

test('AI Gateway trusts the provider by its JWKS URL: setup records it and the user portal leads with tokens', async () => {
  mock.state.auth.jwks_url = `${idp.issuer}/keys`;
  const r = await sso();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.jwt, { forPeople: true, lead: 'tokens', console: false, outside: { trusted: true, by: 'jwks_url', keys: 1, held: 1, error: null } });
  assert.deepEqual({ ...cfg().jwt.trusted, at: 0 }, { issuer: idp.issuer, by: 'jwks_url', at: 0 });
  assert.equal(cfg().jwt.enabled, false, 'the console copied nothing');
  assert.equal(envObject(cfg()).JWT_AUTH, 'first');
  assert.deepEqual((await get('/api/setup')).body.values.jwt, { forPeople: true, lead: 'tokens', console: false, outside: null });
  assert.ok(!mock.state.calls.some(c => c.plane === 'admin' && c.method === 'PUT'), 'setup only read the organisation\'s settings');
});

test('the user portal with JWT_AUTH=first leads with a token, and AI Gateway takes it through the JWKS URL', async () => {
  const sarah = await portal();
  const me = await sarah.json('/api/me');
  assert.deepEqual([me.config.jwt, me.config.jwtFirst], [true, true]);
  assert.deepEqual(await sarah.json('/healthz'), { ...(await sarah.json('/healthz')), jwt: true, jwtFirst: true });
  const landed = await sarah.follow('/auth/token');
  assert.equal(landed.search, '?token=ready');
  const r = await sarah.go('/api/token', { method: 'POST', headers: { origin: sarah.at, 'sec-fetch-site': 'same-origin' } });
  const t = await r.json();
  assert.equal(r.status, 200, JSON.stringify(t));
  assert.deepEqual(t.gateway, { ok: true, text: 'AI Gateway accepts this token.' });
  assert.equal(mock.state.auth.jwks, null, 'no static key: the JWKS URL did it');
});

test('the admin can switch the user portal to tokens and keys, and back', async () => {
  let r = await post('/api/setup/jwt-lead', { lead: 'both' });
  assert.deepEqual([r.status, r.body.lead], [200, 'both']);
  assert.equal(envObject(cfg()).JWT_AUTH, 'on');
  assert.equal((await post('/api/setup/jwt-lead', { lead: 'keys' })).status, 400);
  r = await post('/api/setup/jwt-lead', { lead: 'tokens' });
  assert.deepEqual([r.status, r.body.lead], [200, 'tokens']);
  assert.equal(envObject(cfg()).JWT_AUTH, 'first');
});

test('the deploy check wants a portal that leads with tokens, and AI Gateway still taking them', async () => {
  assert.equal((await post('/api/setup/done')).status, 200);
  const tokens = async at => (await post('/api/deploy/check', { url: at })).body.checks.find(c => c.name === 'Tokens');
  const older = await portal({ JWT_AUTH: 'on' });
  assert.deepEqual(await tokens(older.at), { name: 'Tokens', ok: false, detail: 'The portal still puts API keys first. Deploy the latest files, which carry JWT_AUTH=first.' });
  const latest = await portal();
  assert.equal((await tokens(latest.at)).ok, true);
  assert.equal((await get('/api/keys/jwt')).status, 400, 'Keys needs a key admin');
  // Someone points the JWKS URL back at the platform: AI Gateway no longer takes the provider's tokens.
  mock.state.auth.jwks_url = PLATFORM;
  const gone = await tokens(latest.at);
  assert.equal(gone.ok, false);
  assert.match(gone.detail, /no longer takes tokens from your sign-in provider/);
  assert.equal(cfg().jwt.trusted, null);
  assert.equal(envObject(cfg()).JWT_AUTH, undefined, 'the next files hand out no tokens');
});

test('keys someone added count as trust; some of the provider\'s keys do not', async () => {
  assert.equal((await post('/api/setup/keyadmin', mock.keyAdmin)).status, 200);
  mock.state.auth.jwks = { keys: [await providerKey('stub-1')] };
  let info = (await get('/api/keys/jwt')).body;
  assert.deepEqual(info.outside, { trusted: true, by: 'keys', keys: 1, held: 1 });
  assert.deepEqual([info.enabled, info.forPeople, info.lead], [false, true, 'tokens']);
  assert.equal(cfg().jwt.trusted.by, 'keys');

  idp.state.rotate();   // the provider publishes a second key, which no one added
  info = (await get('/api/keys/jwt')).body;
  assert.deepEqual(info.outside, { trusted: false, by: null, keys: 2, held: 1 });
  assert.deepEqual([info.forPeople, info.lead], [false, null]);
  assert.equal(envObject(cfg()).JWT_AUTH, undefined);
  idp.state.retire();
});

test('keys the console copied itself are not trust set up elsewhere; the admin\'s choice of lead stays', async () => {
  mock.state.auth.jwks = null;
  const on = await post('/api/keys/jwt', { enabled: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  const info = (await get('/api/keys/jwt')).body;
  assert.deepEqual(info.outside, { trusted: false, by: null, keys: 1, held: 0 });
  assert.deepEqual([info.enabled, info.forPeople, info.lead], [true, true, 'tokens'], 'chosen earlier');
  assert.equal(envObject(cfg()).JWT_AUTH, 'first');
  assert.equal((await get('/api/setup')).body.values.jwt.console, true);
  assert.equal((await post('/api/keys/jwt', { enabled: false })).status, 200);
  assert.equal(envObject(cfg()).JWT_AUTH, undefined);
});

test('unchosen, the lead is tokens when the trust was there already, and tokens and keys when the console copied the keys', () => {
  const sso = { issuer: 'https://login.example.com' };
  const c = jwt => ({ ...emptyConfig(), sso, jwt: { ...emptyConfig().jwt, ...jwt } });
  assert.equal(jwtLead(c({})), null);
  assert.equal(jwtLead(c({ trusted: { issuer: sso.issuer, by: 'keys' } })), 'tokens');
  assert.equal(jwtLead(c({ trusted: { issuer: 'https://other.example.com', by: 'keys' } })), null, 'trust for another issuer');
  assert.equal(jwtLead(c({ enabled: true, issuer: sso.issuer })), 'both');
  assert.equal(jwtLead(c({ enabled: true, issuer: sso.issuer, lead: 'tokens' })), 'tokens');
  assert.equal(jwtLead(c({ trusted: { issuer: sso.issuer, by: 'jwks_url' }, lead: 'both' })), 'both');
  assert.equal(jwtLead(c({ lead: 'tokens' })), null, 'no lead without tokens');
});
