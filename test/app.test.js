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
  const p = Buffer.from(JSON.stringify({ typ: 'sid', ...payload })).toString('base64url');
  return `sid=${p}.${crypto.createHmac('sha256', secret).update(p).digest('base64url')}`;
}

// One app per signed-in user, because DEV_LOGIN_EMAIL fixes the identity of /auth/login.
async function signIn(email, extraEnv = {}) {
  const server = createApp({
    ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', ADMIN_GROUPS: 'portal-admins',
    SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: email, ...extraEnv,
  });
  const base = await listen(server);
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (method, path, body, headers = { 'content-type': 'application/json' }) => {
    const r = await fetch(base + path, { method, headers: { cookie, ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const page = path => fetch(base + path, { headers: { cookie }, redirect: 'manual' });
  return { base, call, page };
}

// sarah: portal admin; gateway member of ws-quant and ws-data. diane: not an admin; member of ws-data only.
let sarah, diane;
before(async () => {
  mock = await startMockMgmtPlane();
  sarah = await signIn('sarah.chen@example.com', { DEV_LOGIN_GROUPS: 'portal-admins' });
  diane = await signIn('diane.kowalski@example.com');
});
after(async () => {
  for (const s of apps) await new Promise(r => s.close(r));
  await mock.close();
});
const lastCall = (method, path) => mock.state.calls.findLast(c => c.method === method && c.path === path);
const callsSince = n => mock.state.calls.slice(n);

test('API needs a session', async () => {
  assert.equal((await fetch(`${sarah.base}/api/me`)).status, 401);
  assert.equal((await fetch(`${sarah.base}/api/admin/me`)).status, 401);
});

/* ── Developer portal: read-only, nothing admin ── */

test('/api/me lists the person\'s workspaces and whether the portal can find their keys, and nothing admin', async () => {
  const { status, body } = await diane.call('GET', '/api/me');
  assert.equal(status, 200);
  const byId = Object.fromEntries(body.workspaces.map(w => [w.id, w]));
  assert.equal(byId['ws-data'].member, true);
  assert.equal(byId['ws-quant'].member, false);
  assert.equal(byId['ws-data'].slug, 'ws-data-3c4d');
  assert.deepEqual(Object.keys(body.config).sort(), ['docsUrl', 'gatewayUrl', 'portalName']);
  assert.ok(!JSON.stringify(body).includes('mock-secret'));
  assert.ok(![...mock.state.tokens].some(t => JSON.stringify(body).includes(t)));
  // An admin gets exactly the same shape: being an admin shows nowhere in the developer portal.
  const admin = (await sarah.call('GET', '/api/me')).body;
  assert.ok(!/admin/i.test(JSON.stringify(admin)), JSON.stringify(admin));
  assert.deepEqual(Object.keys(admin.user).sort(), ['email', 'name']);
  assert.deepEqual(Object.keys(admin.workspaces[0]).sort(), ['id', 'member', 'name', 'slug']);
});

test('the developer portal page carries no admin code', async () => {
  const html = await (await sarah.page('/')).text();
  for (const s of ['/api/admin', 'MembersPage', 'AdminBadge', 'adminConsole', 'ADMIN_GROUPS', 'Members', 'Service', 'admin portal', 'admin.html', 'Both portals']) {
    assert.ok(!html.includes(s), `found ${s}`);
  }
  for (const s of ['Getting Started', 'Overview', 'API Keys', 'Catalog']) assert.ok(html.includes(`'${s}'`), `missing ${s}`);
  assert.ok(!html.includes('My API Keys') && !html.includes('My workspace') && !html.includes('My Overview'));
});

test('WORKSPACE_GROUPS limits workspaces by IdP group; no group means no workspace', async () => {
  const groups = JSON.stringify({ 'Data Platform': ['data-team'], ws_quant_research: ['quant-team'] });
  const dataOnly = await signIn('diane.kowalski@example.com', { WORKSPACE_GROUPS: groups, DEV_LOGIN_GROUPS: 'data-team' });
  assert.deepEqual((await dataOnly.call('GET', '/api/me')).body.workspaces.map(w => w.id), ['ws-data']);
  assert.equal((await dataOnly.call('GET', '/api/w/ws-quant/keys')).status, 404);
  const both = await signIn('sarah.chen@example.com', { WORKSPACE_GROUPS: groups, DEV_LOGIN_GROUPS: 'data-team,quant-team' });
  assert.deepEqual((await both.call('GET', '/api/me')).body.workspaces.map(w => w.id).sort(), ['ws-data', 'ws-quant']);
  const nobody = await signIn('diane.kowalski@example.com', { WORKSPACE_GROUPS: groups, DEV_LOGIN_GROUPS: 'sales' });
  const r = await nobody.call('GET', '/api/me');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.workspaces, []);
  assert.equal((await nobody.call('GET', '/api/w/ws-data/keys')).status, 404);
  const everyone = await signIn('x@example.com', { WORKSPACE_GROUPS: JSON.stringify({ 'ws-data': ['*'] }) });
  assert.deepEqual((await everyone.call('GET', '/api/me')).body.workspaces.map(w => w.id), ['ws-data']);
});

test('a person sees only their own user keys, masked, read through the typed route', async () => {
  const { status, body } = await diane.call('GET', '/api/w/ws-data/keys');
  assert.equal(status, 200);
  assert.deepEqual(body.map(k => k.id), ['k9e0']);
  assert.ok(body.every(k => k.user_id === 'u-diane' && k.type === 'user' && k.key.includes('*')));
  assert.equal(lastCall('GET', '/api-keys/user').query.workspace_id, 'ws-data');
  const sarahs = (await sarah.call('GET', '/api/w/ws-data/keys')).body;
  assert.ok(sarahs.length && sarahs.every(k => k.user_id === 'u-sarah'));
});

test('someone the portal cannot match to an SCM identity in a workspace sees no keys there', async () => {
  assert.deepEqual((await diane.call('GET', '/api/w/ws-quant/keys')).body, []);
});

test('USER_DIRECTORY maps an email to an SCM user ID when the gateway\'s member list does not name the person', async () => {
  const tom = await signIn('tom@example.com', { USER_DIRECTORY: JSON.stringify({ 'Tom@example.com': 'u-tom' }) });
  assert.ok((await tom.call('GET', '/api/me')).body.workspaces.every(w => w.member));
  assert.deepEqual((await tom.call('GET', '/api/w/ws-quant/keys')).body.map(k => k.name), ['tom-console-key']);
});

test('startup refuses USER_DIRECTORY that is not JSON', () => {
  assert.throws(() => createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'a@b.c', USER_DIRECTORY: 'nope' }), /USER_DIRECTORY must be JSON/);
});

test('a workspace the service account cannot read is skipped, not fatal', async () => {
  mock.state.unreadable = 'ws-quant';
  try {
    const sarahFresh = await signIn('sarah.chen@example.com');   // fresh caches
    const r = await sarahFresh.call('GET', '/api/me');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.workspaces.map(w => w.id), ['ws-data']);
  } finally { mock.state.unreadable = null; }
});

test('the API is read-only: every write is refused before any management call', async () => {
  for (const [method, path] of [['POST', '/api/w/ws-data/keys'], ['POST', '/api/w/ws-data/keys/k9e0/rotate'],
    ['DELETE', '/api/w/ws-data/keys/k9e0'], ['POST', '/api/w/ws-data/token'], ['PUT', '/api/me'], ['PATCH', '/api/w/ws-data/keys'],
    ['POST', '/api/admin/w/ws-data/keys'], ['DELETE', '/api/admin/w/ws-data/keys/kaf1']]) {
    const before = mock.state.calls.length;
    const r = await sarah.call(method, path, {});
    assert.equal(r.status, 405, `${method} ${path}`);
    assert.equal(mock.state.calls.length, before, `${method} ${path} reached the management API`);
  }
  assert.ok(['k9e0', 'kaf1'].every(id => mock.state.keys.some(k => k.id === id)));
  assert.equal((await fetch(`${sarah.base}/.well-known/jwks.json`)).status, 404);
});

test('overview counts the person\'s own usage from the logs list', async () => {
  const mine = await sarah.call('GET', '/api/w/ws-data/overview');
  assert.equal(mine.status, 200);
  const q = lastCall('GET', '/logs').query;
  assert.ok(q.timeOfGenerationMin && q.timeOfGenerationMax && q.workspace_id === 'ws-data');
  const all = await sarah.call('GET', '/api/admin/w/ws-data/overview');
  assert.ok(mine.body.requests > 0 && mine.body.requests < all.body.requests);
  assert.equal(mine.body.requests, mine.body.series.reduce((s, p) => s + p.requests, 0));
  assert.ok(Math.abs(mine.body.spend - mine.body.requests * 0.25) < 1e-9);
  // The developer portal has no workspace-wide view, whatever the query says.
  const tried = await sarah.call('GET', '/api/w/ws-data/overview?scope=workspace');
  assert.equal(tried.body.requests, mine.body.requests);
});

test('catalog lists enabled models as @provider/model with USD per 1M tokens, and MCP servers', async () => {
  const { body } = await diane.call('GET', '/api/w/ws-data/catalog');
  const sonnet = body.models.find(m => m.id === '@anthropic-prod/claude-sonnet-5');
  assert.equal(sonnet.provider, 'Anthropic');
  assert.ok(Math.abs(sonnet.input - 3) < 1e-9 && Math.abs(sonnet.output - 15) < 1e-9);
  assert.ok(!body.models.some(m => m.id.endsWith('gpt-4o-mini')));
  assert.equal(body.mcpServers.length, 2);
});

test('admin routes do not exist in the developer portal API', async () => {
  for (const p of ['/api/w/ws-data/members', '/api/w/ws-data/keys/k9e0', '/api/w/ws-data/refresh']) {
    assert.equal((await sarah.call('GET', p)).status, 404, p);
  }
  const all = (await sarah.call('GET', '/api/w/ws-data/keys?scope=all')).body;
  assert.ok(all.every(k => k.user_id === 'u-sarah'), 'scope=all must not widen the developer portal');
});

/* ── Admin portal (/admin) ── */

test('/admin sends people without a session to sign in, then back to /admin', async () => {
  const r = await fetch(`${sarah.base}/admin`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/auth/login?next=/admin');
  const login = await fetch(`${sarah.base}/auth/login?next=/admin`, { redirect: 'manual' });
  assert.equal(login.headers.get('location'), '/admin');
  for (const next of ['https://evil.example.com', '//evil.example.com', '/api/me']) {
    assert.equal((await fetch(`${sarah.base}/auth/login?next=${encodeURIComponent(next)}`, { redirect: 'manual' })).headers.get('location'), '/', next);
  }
});

test('/admin is only for ADMIN_GROUPS; everyone else gets a plain refusal with no admin code', async () => {
  const no = await diane.page('/admin');
  assert.equal(no.status, 403);
  const refusal = await no.text();
  assert.match(refusal, /not a portal admin/);
  assert.ok(!refusal.includes('/api/admin') && !refusal.includes('babel'));
  const yes = await sarah.page('/admin');
  assert.equal(yes.status, 200);
  const html = await yes.text();
  assert.ok(html.includes('/api/admin/me') && html.includes('MembersPage'));
  assert.ok(html.includes('const LIGHT_THEME') && !html.includes('/* @shared */'), 'shared code is inlined');
});

test('the admin API refuses non-admins before any management call', async () => {
  for (const p of ['/api/admin/me', '/api/admin/w/ws-data/keys', '/api/admin/w/ws-data/members', '/api/admin/w/ws-data/overview']) {
    const before = mock.state.calls.length;
    const r = await diane.call('GET', p);
    assert.equal(r.status, 403, p);
    assert.equal(mock.state.calls.length, before, `${p} reached the management API`);
  }
});

test('an admin sees every workspace the service account reaches, whatever their own groups', async () => {
  const admin = await signIn('sarah.chen@example.com', { DEV_LOGIN_GROUPS: 'portal-admins', WORKSPACE_GROUPS: JSON.stringify({ 'ws-data': ['data-team'] }) });
  assert.deepEqual((await admin.call('GET', '/api/me')).body.workspaces, []);
  const { body } = await admin.call('GET', '/api/admin/me');
  assert.deepEqual(body.workspaces.map(w => w.id).sort(), ['ws-data', 'ws-quant']);
  assert.equal(body.config.adminConsoleName, 'Strata Cloud Manager');
  assert.equal((await admin.call('GET', '/api/admin/w/ws-nope/keys')).status, 404);
});

test('an admin sees every key in a workspace, user and service, and its members', async () => {
  const keys = (await sarah.call('GET', '/api/admin/w/ws-data/keys')).body;
  assert.ok(keys.some(k => k.type === 'service') && keys.some(k => k.user_id === 'u-diane') && keys.some(k => k.user_id === 'u-sarah'));
  const members = (await sarah.call('GET', '/api/admin/w/ws-data/members')).body;
  assert.deepEqual(members.map(m => m.email).sort(), ['diane.kowalski@example.com', 'sarah.chen@example.com']);
});

test('members shows key holders the portal cannot name, with their SCM user ID to map', async () => {
  const members = (await sarah.call('GET', '/api/admin/w/ws-quant/members')).body;
  const tom = members.find(m => m.id === 'u-tom');
  assert.deepEqual({ source: tom.source, email: tom.email, keys: tom.keys }, { source: 'unmapped', email: null, keys: 1 });
  assert.equal(members.find(m => m.id === 'u-marco').source, 'gateway');
});

test('workspace overview counts requests beyond the logs page and hides trends on partial data', async () => {
  mock.state.logsBeyondPage = 1000;
  try {
    const admin = await signIn('sarah.chen@example.com', { DEV_LOGIN_GROUPS: 'portal-admins' });   // fresh overview cache
    const all = (await admin.call('GET', '/api/admin/w/ws-data/overview')).body;
    assert.equal(all.partial, true);
    assert.ok(all.requests >= 1000 && all.requests === all.totalInWorkspace);
    assert.equal(all.spendPrev, null);
    const mine = (await admin.call('GET', '/api/w/ws-data/overview')).body;
    assert.equal(mine.requestsPrev, null);
    assert.ok(!('totalInWorkspace' in mine), 'the workspace total is admin-only');
  } finally { mock.state.logsBeyondPage = 0; }
});

test('the portal never uses the routes SCM refuses', () => {
  const refused = mock.state.calls.filter(c => c.path === '/api-keys' || /^\/api-keys\/(?!user$|service$)/.test(c.path) || c.path.startsWith('/admin/') || c.path.startsWith('/analytics'));
  assert.deepEqual(refused, []);
});

/* ── Startup configuration guards ── */

const validEnv = (over = {}) => ({
  SCM_CLIENT_ID: 'c', SCM_CLIENT_SECRET: 's', SCM_TSG_ID: '1000000001', GATEWAY_URL: 'https://gw.example.com/v1',
  SESSION_SECRET: 'x'.repeat(32), PUBLIC_URL: 'https://portal.example.com',
  OIDC_ISSUER: 'https://idp.example.com', OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: 's', ...over,
});

test('startup refuses a missing required variable', () => {
  for (const v of ['SCM_CLIENT_ID', 'SCM_CLIENT_SECRET', 'SCM_TSG_ID', 'GATEWAY_URL']) {
    assert.throws(() => createApp(validEnv({ [v]: undefined })), new RegExp(`${v} is required`));
    assert.throws(() => createApp(validEnv({ [v]: '' })), new RegExp(`${v} is required`));
  }
});

test('startup refuses WORKSPACE_GROUPS that is not JSON', () => {
  assert.throws(() => createApp(validEnv({ WORKSPACE_GROUPS: 'DevPortal=ml' })), /WORKSPACE_GROUPS must be JSON/);
});

test('startup needs SESSION_SECRET of at least 32 characters', () => {
  const msg = /SESSION_SECRET must be at least 32 characters/;
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: undefined })), msg);
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: 'x'.repeat(31) })), msg);
  assert.doesNotThrow(() => createApp(validEnv({ SESSION_SECRET: 'x'.repeat(32) })));
});

test('startup refuses DEV_LOGIN_EMAIL when NODE_ENV=production', () => {
  assert.throws(() => createApp(validEnv({ NODE_ENV: 'production', DEV_LOGIN_EMAIL: 'a@example.com' })), /DEV_LOGIN_EMAIL is not allowed in production/);
  assert.doesNotThrow(() => createApp(validEnv({ NODE_ENV: 'development', DEV_LOGIN_EMAIL: 'a@example.com' })));
  assert.doesNotThrow(() => createApp(validEnv({ NODE_ENV: 'production' })));
});

test('startup needs all three OIDC settings unless DEV_LOGIN_EMAIL is set', () => {
  for (const v of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) {
    assert.throws(() => createApp(validEnv({ [v]: undefined })), /Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET/);
  }
});

/* ── Cookies, OIDC, sessions ── */

const cookieFor = async (publicUrl, path = '/auth/login') => {
  const env = { ...mock.env, GATEWAY_URL: 'https://gw.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com', ...(publicUrl && { PUBLIC_URL: publicUrl }) };
  const base = await listen(createApp(env));
  return (await fetch(base + path, { redirect: 'manual' })).headers.get('set-cookie');
};

test('cookies are Secure only when PUBLIC_URL is https', async () => {
  for (const url of ['https://portal.example.com', 'HTTPS://Portal.Example.com/']) {
    assert.match(await cookieFor(url), /^sid=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=28800; Secure$/, url);
    assert.match(await cookieFor(url, '/auth/logout'), /^sid=; .*Max-Age=0; Secure$/, url);
  }
  for (const url of ['http://portal.example.com', undefined]) {
    const login = await cookieFor(url);
    assert.match(login, /HttpOnly; SameSite=Lax/);
    assert.ok(!/Secure/i.test(login));
  }
});

test('production OIDC login redirects to the IdP with PKCE and the configured scopes', async () => {
  const idp = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ issuer: 'https://idp.example.com', authorization_endpoint: 'https://idp.example.com/authorize' }));
  });
  const issuer = await listen(idp);
  const base = await listen(createApp(validEnv({ NODE_ENV: 'production', OIDC_ISSUER: issuer, OIDC_SCOPES: 'openid email profile groups', ...mock.env })));
  const r = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get('location'));
  assert.equal(to.origin + to.pathname, 'https://idp.example.com/authorize');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://portal.example.com/auth/callback');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(to.searchParams.get('scope'), 'openid email profile groups');
  assert.match(r.headers.get('set-cookie'), /^oidc=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  // Signing in from /admin comes back to /admin: the target rides in the signed state cookie.
  const fromAdmin = await fetch(`${base}/auth/login?next=/admin`, { redirect: 'manual' });
  const state = JSON.parse(Buffer.from(fromAdmin.headers.get('set-cookie').split(/[=;.]/)[1], 'base64url'));
  assert.equal(state.next, '/admin');
});

test('forged, tampered, expired and malformed sessions get 401', async () => {
  const me = cookie => fetch(`${sarah.base}/api/me`, { headers: { cookie } }).then(r => r.status);
  const exp = Date.now() + 3_600_000;
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', groups: [], exp })), 200);
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp }, 'w'.repeat(32))), 401);
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp: Date.now() - 1000 })), 401);
  const [p, s] = forgeSid({ email: 'diane.kowalski@example.com', exp }).slice(4).split('.');
  const swapped = Buffer.from(JSON.stringify({ email: 'sarah.chen@example.com', exp })).toString('base64url');
  assert.equal(await me(`sid=${swapped}.${s}`), 401);
  assert.equal(await me(`sid=${p}`), 401);
  assert.equal(await me('sid=garbage'), 401);
  assert.equal(await me(forgeSid({ groups: [], exp })), 401);   // no email
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp, typ: 'oidc' })), 401);
  assert.equal(await me(`sid=${p}.${'é'.repeat(s.length)}`), 401);
});

test('the sign-in state cookie remembers where to return, and cannot be used as a session', async () => {
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, NODE_ENV: 'production',
    PUBLIC_URL: 'http://localhost', OIDC_ISSUER: 'http://127.0.0.1:9', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' });
  const base = await listen(server);
  // Sign the state cookie the way login() does, without needing a reachable IdP.
  const p = Buffer.from(JSON.stringify({ typ: 'oidc', state: 's', nonce: 'n', verifier: 'v', exp: Date.now() + 600_000 })).toString('base64url');
  const oidc = `${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`;
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: `sid=${oidc}` } })).status, 401);
  assert.equal((await fetch(`${base}/api/admin/me`, { headers: { cookie: `sid=${oidc}` } })).status, 401);
  assert.equal((await fetch(`${base}/admin`, { headers: { cookie: `sid=${oidc}` }, redirect: 'manual' })).status, 302);
});

/* ── SCM access token ── */

test('OIDC callback signs in a verified email with only the configured groups, and refuses an unverified one', async () => {
  let claims;
  const idp = http.createServer(async (req, res) => {
    const issuer = `http://localhost:${idp.address().port}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.startsWith('/.well-known')) return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }));
    const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    res.end(JSON.stringify({ id_token: `${enc({ alg: 'none' })}.${enc({ iss: issuer, aud: 'portal', exp: Math.floor(Date.now() / 1000) + 300, nonce: 'n', ...claims })}.` }));
  });
  const issuer = await listen(idp);
  const base = await listen(createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, PUBLIC_URL: 'http://localhost',
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: 's', ADMIN_GROUPS: 'portal-admins' }));
  const state = (next = '/') => {
    const p = Buffer.from(JSON.stringify({ typ: 'oidc', state: 'st', nonce: 'n', verifier: 'v', next, exp: Date.now() + 600_000 })).toString('base64url');
    return `oidc=${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`;
  };
  const back = next => fetch(`${base}/auth/callback?state=st&code=c`, { headers: { cookie: state(next) }, redirect: 'manual' });

  claims = { email: 'Ana@Example.com', email_verified: true, groups: ['portal-admins', 'unrelated'] };
  const ok = await back('/admin');
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('location'), '/admin');
  const sid = ok.headers.get('set-cookie').match(/sid=([^;]+)/)[1];
  const session = JSON.parse(Buffer.from(sid.split('.')[0], 'base64url'));
  assert.deepEqual({ email: session.email, groups: session.groups }, { email: 'ana@example.com', groups: ['portal-admins'] });

  claims = { email: 'mallory@example.com', email_verified: false };
  const bad = await back('/');
  assert.equal(bad.status, 401);
  assert.ok(!/sid=[^;]/.test(bad.headers.get('set-cookie') || ''));
  claims = { preferred_username: 'entra.user@example.com' };   // no email_verified at all (Entra): accepted
  assert.equal((await back('/')).status, 302);
});

test('API calls carry an SCM bearer token, minted once and reused', async () => {
  const before = mock.state.tokenRequests;
  const { call } = await signIn('diane.kowalski@example.com');
  await call('GET', '/api/me');
  await call('GET', '/api/w/ws-data/keys');
  await call('GET', '/api/w/ws-data/catalog');
  assert.equal(mock.state.tokenRequests - before, 1);
});

test('each call goes to its plane', async () => {
  await diane.call('GET', '/api/w/ws-data/catalog');
  const plane = path => mock.state.calls.findLast(c => c.path === path)?.plane;
  assert.equal(plane('/providers'), 'control');
  assert.equal(plane('/integrations'), 'control');
  assert.equal(plane('/workspaces'), 'workspace');
  assert.equal(plane('/workspaces/ws-data'), 'control');
});

test('a rejected token is replaced and the call retried once', async () => {
  const { call } = await signIn('diane.kowalski@example.com');
  await call('GET', '/api/me');
  mock.state.tokens.clear();
  const before = mock.state.tokenRequests;
  assert.equal((await call('GET', '/api/w/ws-data/keys')).status, 200);
  assert.equal(mock.state.tokenRequests - before, 1);
});

test('wrong service account credentials give 502, not a leak', async () => {
  const { call } = await signIn('diane.kowalski@example.com', { SCM_CLIENT_SECRET: 'wrong' });
  const r = await call('GET', '/api/me');
  assert.equal(r.status, 502);
  assert.ok(!JSON.stringify(r.body).includes('wrong'));
});

test('nothing the portal did in this whole run wrote to AI Gateway', () => {
  const writes = mock.state.calls.filter(c => c.method !== 'GET');
  assert.deepEqual(writes, []);
});
