// A sign-in provider with two addresses: a public issuer that browsers use and tokens carry, and a backchannel
// address that the servers use, as when the provider runs next to the portal in a cluster and its public address
// sits behind a sign-in gate the pod cannot pass. Here the public address answers nothing at all, so any call a
// server made to it would fail. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { createApp } from '../src/portal/server.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject, configToEnv, backchannelUrl } from '../src/console/config.js';
import { DEMO_REALM } from '../src/console/demo-idp.js';

const TOKEN = 'test-backchannel-token-0123456789abcdef0123456789';
const SECRET = 'test-backchannel-session-secret-0123456789';
const KC_PASSWORD = 'test-keycloak-admin-password';
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
let mock, idp, kc, dir, configPath, server, base, auth, PUBLIC, KC_PUBLIC, closed;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  // Nothing listens on this port: the public address is unreachable from here, as the gate makes it for the pod.
  closed = await freePort();
  PUBLIC = `https://127.0.0.1:${closed}/idp/realms/example`;
  idp = await startStubIdp({ path: '/idp/realms/example', publicIssuer: PUBLIC });
  KC_PUBLIC = `https://127.0.0.1:${closed}/kc`;
  kc = await startFakeKeycloak({ path: '/kc', hostname: KC_PUBLIC, adminUser: 'kcadmin', adminPassword: KC_PASSWORD });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-backchannel-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/',
    demo: { docker: async () => { throw Object.assign(new Error('no docker'), { code: 'NO_DOCKER' }); },
      keycloak: { url: kc.url, publicUrl: KC_PUBLIC, adminUser: 'kcadmin', adminPassword: KC_PASSWORD }, readySeconds: 1 } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await r.json()).session}`;
});
after(async () => {
  for (const s of [...servers, server]) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await kc.close();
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
const calls = () => idp.state.calls.splice(0);
const SSO = extra => ({ publicUrl: 'https://portal.example.com', issuer: PUBLIC, clientId: idp.clientId, clientSecret: idp.clientSecret, ...extra });

// The user portal with the settings the console would deploy, and a browser for it. The browser reaches the
// provider's public address (it has a session at the gate), which here means the stub at its own address.
async function portal(extra = {}) {
  const port = await freePort(), at = `http://localhost:${port}`;
  const { NODE_ENV: _n, ...env } = envObject(cfg());
  const app = createApp({ ...env, ...mock.env, GATEWAY_URL: `${mock.url}/v1`, SESSION_SECRET: SECRET, PUBLIC_URL: at, PORT: String(port), ...extra });
  await new Promise(r => app.listen(port, r));
  servers.push(app);
  const jar = new Map();
  const go = async (url, opts = {}) => {
    const u = new URL(url, at);
    const r = await fetch(u, { redirect: 'manual', ...opts, headers: { ...(u.origin === at && { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') }), ...opts.headers } });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); if (kv.slice(i + 1)) jar.set(kv.slice(0, i), kv.slice(i + 1)); else jar.delete(kv.slice(0, i)); }
    return r;
  };
  const browserHops = [];
  // Follows redirects; a hop to the public address is where the browser goes, so it is recorded, then made.
  const follow = async start => {
    let r = await go(start), to;
    for (let i = 0; i < 8 && r.status === 302; i++) {
      to = new URL(r.headers.get('location'), at);
      if (to.origin === at && !to.pathname.startsWith('/auth/')) break;
      if (to.href.startsWith(PUBLIC)) { browserHops.push(to); to = new URL(idp.url + to.href.slice(PUBLIC.length)); }
      r = await go(to);
    }
    return to;
  };
  return { at, go, follow, browserHops };
}

test('settings: OIDC_BACKCHANNEL_URL is http or https, without a user name, ? or #', () => {
  const ex = 'http://keycloak.example.svc:8080/realms/example';
  assert.equal(backchannelUrl(`${ex}/`, 'Address', ex), ex);
  assert.equal(backchannelUrl('https://idp.example.com/realms/x', 'Address', ex), 'https://idp.example.com/realms/x');
  for (const bad of ['ftp://keycloak.example.svc/x', 'http://u:p@keycloak.example.svc/x', `${ex}?a=1`, `${ex}#x`, `${ex}?`, 'not a url']) {
    assert.throws(() => backchannelUrl(bad, 'Address', ex), /Address/, bad);
  }
  const env = { ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, PUBLIC_URL: 'https://portal.example.com',
    OIDC_ISSUER: 'https://idp.example.com/realms/x', OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: 'test-secret' };
  for (const bad of ['ftp://keycloak.example.svc/x', 'http://u:p@keycloak.example.svc/x', `${ex}?a=1`, `${ex}#x`, 'nope']) {
    assert.throws(() => createApp({ ...env, OIDC_BACKCHANNEL_URL: bad }), /OIDC_BACKCHANNEL_URL must be/, bad);
  }
  assert.doesNotThrow(() => createApp({ ...env, OIDC_BACKCHANNEL_URL: ex }));
  // configToEnv: only when set, right after the issuer.
  const c = emptyConfig();
  c.sso = { ...c.sso, issuer: 'https://idp.example.com/realms/x', clientId: 'portal', clientSecret: 'test-secret' };
  assert.equal(envObject(c).OIDC_BACKCHANNEL_URL, undefined);
  c.sso.backchannelUrl = ex;
  const names = configToEnv(c).map(v => v.name);
  assert.equal(names[names.indexOf('OIDC_ISSUER') + 1], 'OIDC_BACKCHANNEL_URL');
  assert.equal(envObject(c).OIDC_BACKCHANNEL_URL, ex);
});

test('setup: the sign-in step checks the provider through the backchannel address, and saves it', async () => {
  for (const [p, b] of [['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal', skipCheck: true }]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
  // The public address cannot be reached from here.
  let r = await post('/api/setup/sso', SSO());
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Could not reach your SSO provider/);
  for (const bad of ['ftp://keycloak.example.svc/x', 'http://u:p@localhost/x', `${idp.url}?x=1`, `${idp.url}#x`]) {
    r = await post('/api/setup/sso', SSO({ backchannelUrl: bad }));
    assert.equal(r.status, 400, bad);
    assert.match(r.body.error, /Address the portal uses to reach your provider/, bad);
  }
  calls();
  r = await post('/api/setup/sso', SSO({ backchannelUrl: `${idp.url}/` }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.credentials, 'accepted', 'the client ID and secret were checked at the backchannel token endpoint');
  assert.deepEqual(calls().slice(0, 2), ['GET /.well-known/openid-configuration', 'POST /token']);
  assert.deepEqual(cfg().sso, { issuer: PUBLIC, clientId: idp.clientId, clientSecret: idp.clientSecret, emailClaim: 'email', backchannelUrl: idp.url });
  assert.equal((await get('/api/setup')).body.values.sso.backchannelUrl, idp.url);
  assert.equal(envObject(cfg()).OIDC_BACKCHANNEL_URL, idp.url);
  assert.equal(envObject(cfg()).OIDC_ISSUER, PUBLIC);
  // The saved secret is never sent to another address.
  r = await post('/api/setup/sso', SSO({ clientSecret: '', backchannelUrl: `http://127.0.0.1:${closed}/elsewhere` }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Client secret is required/);
  // A provider that calls itself something else is refused, even through the backchannel.
  idp.state.discoveryIssuer = idp.url;
  r = await post('/api/setup/sso', SSO({ backchannelUrl: idp.url }));
  delete idp.state.discoveryIssuer;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /calls itself/);
  r = await post('/api/setup/keyadmin', mock.keyAdmin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await post('/api/setup/done', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('JWT: the console reads the provider\'s signing keys through the backchannel, and records the public JWKS address', async () => {
  calls();
  const r = await post('/api/keys/jwt', { issuer: PUBLIC });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(calls().includes('GET /keys'));
  assert.equal(cfg().jwt.jwksUri, `${PUBLIC}/keys`);
  assert.equal(cfg().jwt.issuer, PUBLIC);
  const info = await get('/api/keys/jwt');
  assert.equal(info.body.providerError, undefined, JSON.stringify(info.body));
  assert.equal(envObject(cfg()).JWT_AUTH, 'on');
});

test('user portal: discovery, the code exchange and the token path go to the backchannel; the browser goes to the public address', async () => {
  const p = await portal();
  calls();
  const landed = await p.follow('/auth/login');
  assert.equal(landed.pathname, '/', String(landed));
  assert.equal(landed.search, '', 'signed in');
  assert.equal(p.browserHops.length, 1);
  assert.equal(p.browserHops[0].origin + p.browserHops[0].pathname, `${PUBLIC}/authorize`, 'the browser is sent to the public authorization endpoint');
  const seen = calls();
  assert.ok(seen.includes('GET /.well-known/openid-configuration'), seen.join());
  assert.ok(seen.includes('POST /token'), 'the code exchange went to the backchannel');
  assert.equal((await (await p.go('/api/me')).json()).user.email, idp.state.email);

  // A token for AI Gateway: the browser goes to the public address again; the exchange goes to the backchannel.
  const before = idp.state.tokenRequests;
  const done = await p.follow('/auth/token');
  assert.equal(done.searchParams.get('token'), 'ready', String(done));
  assert.equal(idp.state.tokenRequests, before + 1);
  assert.equal(p.browserHops.length, 2);
  assert.ok(p.browserHops[1].href.startsWith(`${PUBLIC}/authorize?`));
  const picked = await p.go('/api/token', { method: 'POST', headers: { origin: p.at, 'sec-fetch-site': 'same-origin' } });
  assert.equal(picked.status, 200);
  assert.equal(JSON.parse(Buffer.from((await picked.json()).token.split('.')[1], 'base64url')).iss, PUBLIC);

  // Without the backchannel the portal would try the public address, which does not answer here.
  const without = await portal({ OIDC_BACKCHANNEL_URL: '' });
  const r = await without.go('/auth/login');
  assert.equal(r.headers.get('location'), '/?auth=provider_unavailable');
});

test('user portal: an ID token must carry the public issuer; one with the backchannel address as iss is refused', async () => {
  const p = await portal();
  idp.state.idIss = idp.url;
  try {
    const landed = await p.follow('/auth/login');
    assert.equal(landed.pathname + landed.search, '/?auth=failed');
  } finally { delete idp.state.idIss; }
  assert.equal((await portal().then(q => q.follow('/auth/login'))).search, '');
});

test('user portal: a discovery document that names another issuer is refused, though it came from the backchannel', async () => {
  idp.state.discoveryIssuer = idp.url;
  try {
    const p = await portal();
    assert.equal((await p.go('/auth/login')).headers.get('location'), '/?auth=provider_error');
  } finally { delete idp.state.discoveryIssuer; }
});

test('user portal: the token endpoint is checked on its public address before it moves to the backchannel', async () => {
  // A stub whose discovery names a token endpoint on another origin: refused, backchannel or not.
  const odd = await startStubIdp({ path: '/idp/realms/example', publicIssuer: PUBLIC });
  const real = odd.url;
  const app = createApp({ ...mock.env, GATEWAY_URL: `${mock.url}/v1`, SESSION_SECRET: SECRET, PUBLIC_URL: 'http://localhost:3999',
    OIDC_ISSUER: 'https://idp.example.com/realms/example', OIDC_BACKCHANNEL_URL: real, OIDC_CLIENT_ID: odd.clientId, OIDC_CLIENT_SECRET: odd.clientSecret });
  odd.state.discoveryIssuer = 'https://idp.example.com/realms/example';
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  servers.push(app);
  const r = await fetch(`http://127.0.0.1:${app.address().port}/auth/login`, { redirect: 'manual' });
  assert.equal(r.headers.get('location'), '/?auth=provider_error', 'its token endpoint is on 127.0.0.1, not the issuer\'s address');
  assert.equal(odd.state.tokenRequests, 0);
  await odd.close();
});

test('deploy check: the browser redirect is compared with the public authorization endpoint', async () => {
  const p = await portal({ JWT_AUTH: undefined });
  const r = await post('/api/deploy/check', { url: p.at });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const signIn = r.body.checks.find(c => c.name === 'Sign-in is wired');
  assert.equal(signIn.ok, true, signIn.detail);
});

test('demo provider at a URL: Use for sign-in sets the backchannel to its own address, JWT reads keys there, and going back restores the admin\'s', async () => {
  assert.equal((await post('/api/keys/jwt', { enabled: false })).status, 200);
  let r = await post('/api/demo/start');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (let i = 0; i < 100 && (await get('/api/demo')).body.phase; i++) await new Promise(res => setTimeout(res, 50));
  const demoIssuer = `${KC_PUBLIC}/realms/${DEMO_REALM}`;
  assert.equal((await get('/api/demo')).body.issuer, demoIssuer);

  r = await post('/api/demo/sign-in', { use: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(cfg().sso.issuer, demoIssuer);
  assert.equal(cfg().sso.backchannelUrl, `${kc.url}/realms/${DEMO_REALM}`);
  assert.equal(envObject(cfg()).OIDC_BACKCHANNEL_URL, `${kc.url}/realms/${DEMO_REALM}`);

  kc.state.calls.length = 0;
  r = await post('/api/demo/jwt', { enabled: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(kc.state.calls.some(c => c.path === `/realms/${DEMO_REALM}/protocol/openid-connect/certs`), 'keys read at the internal address');
  assert.equal(cfg().jwt.jwksUri, `${demoIssuer}/protocol/openid-connect/certs`);
  assert.equal(cfg().jwt.issuer, demoIssuer);
  assert.equal((await get('/api/keys/jwt')).body.providerError, undefined);

  // The saved address follows AIUP_DEMO_KEYCLOAK_URL when a console starts: a stale one is replaced, and none is kept
  // once the internal and public URLs are the same.
  const reopen = keycloak => createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/',
    demo: { docker: async () => { throw Object.assign(new Error('no docker'), { code: 'NO_DOCKER' }); }, keycloak: { adminUser: 'kcadmin', adminPassword: KC_PASSWORD, ...keycloak }, readySeconds: 1 } });
  const good = cfg();
  saveConfig(configPath, { ...good, sso: { ...good.sso, backchannelUrl: `http://old-keycloak:8080/realms/${DEMO_REALM}` } });
  reopen({ url: kc.url, publicUrl: KC_PUBLIC });
  assert.equal(cfg().sso.backchannelUrl, `${kc.url}/realms/${DEMO_REALM}`, 'a stale demo backchannel follows the current URL');
  reopen({ url: KC_PUBLIC, publicUrl: KC_PUBLIC });
  assert.equal(cfg().sso.backchannelUrl, '', 'no backchannel when the demo URL and its public URL are the same');
  saveConfig(configPath, good);

  r = await post('/api/demo/jwt', { enabled: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await post('/api/demo/sign-in', { use: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(cfg().sso.issuer, PUBLIC);
  assert.equal(cfg().sso.backchannelUrl, idp.url, 'the admin\'s own backchannel address is back');
});
