import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createApp, compilePage } from '../src/portal/server.js';
import { createGateway, gatewayConfigFromEnv } from '../src/shared/gateway.js';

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
  const p = Buffer.from(JSON.stringify({ typ: 'sid', iss: 'dev', ...payload })).toString('base64url');   // dev sign-in portals
  return `sid=${p}.${crypto.createHmac('sha256', secret).update(p).digest('base64url')}`;
}

// One app per signed-in user, because DEV_LOGIN_EMAIL fixes the identity of /auth/login.
async function signIn(email, extraEnv = {}) {
  const server = createApp({
    ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1',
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

// sarah: gateway member of ws-quant and ws-data. diane: member of ws-data only.
let sarah, diane;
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
const callsSince = n => mock.state.calls.slice(n);

test('API needs a session', async () => {
  assert.equal((await fetch(`${sarah.base}/api/me`)).status, 401);
});

test('/healthz names the app and its version, for the admin console\'s deploy check', async () => {
  const r = await fetch(`${sarah.base}/healthz`);
  assert.deepEqual(await r.json(), { ok: true, app: 'user-portal', version: (await import('../package.json')).default.version, phase: 'ready', delivery: null, reveals: 'memory', jwt: false, jwtFirst: false });
});

test('the user portal has no admin pages: /admin and /api/admin/* are 404, before any management call', async () => {
  for (const p of ['/admin', '/admin/', '/api/admin/me', '/api/admin/w/ws-data/keys', '/api/admin/w/ws-data/members', '/api/admin/w/ws-data/overview']) {
    const before = mock.state.calls.length;
    assert.equal((await sarah.page(p)).status, 404, p);
    assert.equal(mock.state.calls.length, before, `${p} reached the management API`);
  }
});

/* ── User portal: read-only, nothing admin ── */

test('/api/me lists only the workspaces the person is a member of, and nothing admin', async () => {
  const { status, body } = await diane.call('GET', '/api/me');
  assert.equal(status, 200);
  assert.deepEqual(body.workspaces, [{ id: 'ws-data', name: 'Data Platform', slug: 'ws-data-3c4d' }]);
  assert.deepEqual(Object.keys(body.config).sort(), ['decisions', 'docsUrl', 'gatewayUrl', 'jwt', 'jwtFirst', 'portalName', 'serviceKeys']);
  assert.ok(!JSON.stringify(body).includes('mock-secret'));
  assert.ok(![...mock.state.tokens].some(t => JSON.stringify(body).includes(t)));
  // Nothing admin-related in the answer, for anyone.
  const other = (await sarah.call('GET', '/api/me')).body;
  assert.ok(!/admin/i.test(JSON.stringify(other)), JSON.stringify(other));
  assert.deepEqual(Object.keys(other.user).sort(), ['email', 'name']);
  assert.deepEqual(Object.keys(other.workspaces[0]).sort(), ['id', 'name', 'slug']);
});

test('the user portal page carries no admin code', async () => {
  const html = await (await sarah.page('/')).text();
  for (const s of ['api/admin', 'MembersPage', 'AdminBadge', 'adminConsole', 'ADMIN_GROUPS', 'Members', 'admin portal', 'admin.html', 'Both portals']) {
    assert.ok(!html.includes(s), `found ${s}`);
  }
  assert.ok(/["'`]api\/me["'`]/.test(html) && !html.includes('/* @shared */'));
});

/* ── The page: compiled at startup, a CSP nonce per response ── */

// Inline scripts the browser runs (not src= files, not data blocks such as application/json).
export const inlineScripts = html => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
  .filter(m => !/\bsrc=/.test(m[1]) && !/\btype="(?!text\/javascript"|module")/.test(m[1]));
const scanJs = new Bun.Transpiler({ loader: 'js' });

test('the page is plain JavaScript: no Babel in the browser, no text/babel, no imports', async () => {
  const html = await (await sarah.page('/')).text();
  assert.ok(!/text\/babel/i.test(html), 'text/babel left in the page');
  assert.ok(!/@babel\/standalone|babel(\.min)?\.js/i.test(html), 'the Babel CDN file is still loaded');
  const scripts = inlineScripts(html);
  assert.ok(scripts.length >= 1);
  for (const [, , code] of scripts) {
    assert.equal(scanJs.scan(code).imports.length, 0);
  }
  assert.ok(scripts.some(([, , code]) => code.includes('React.createElement')));
});

test('a CSP with a fresh nonce on every response, matching every inline script', async () => {
  const seen = new Set();
  for (let i = 0; i < 2; i++) {
    const r = await sarah.page('/');
    const csp = r.headers.get('content-security-policy');
    const nonce = csp.match(/'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    assert.ok(nonce, csp);
    seen.add(nonce);
    for (const d of ["default-src 'self'", `script-src 'self' 'nonce-${nonce}';`, "connect-src 'self'", "frame-ancestors 'none'",
      'font-src https://fonts.gstatic.com data:', "img-src 'self' data:"]) assert.ok(csp.includes(d), d);
    assert.ok(!/unsafe-eval/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), csp);
    const html = await r.text();
    for (const [, attrs] of inlineScripts(html)) assert.ok(attrs.includes(` nonce="${nonce}"`), attrs);
  }
  assert.equal(seen.size, 2, 'the nonce must change per response');
});

test('the page is gzipped for browsers that accept it', async () => {
  const r = await fetch(`${sarah.base}/`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(r.headers.get('content-encoding'), 'gzip');
  assert.ok((await r.text()).includes('React.createElement'));
});

test('compilePage: JSX and fragments become React.createElement, the Babel tag goes, other scripts get the nonce', () => {
  const render = compilePage(`<head>
<script src="https://cdn.jsdelivr.net/npm/react@18.3.1/umd/react.production.min.js" integrity="sha384-x" crossorigin="anonymous"></script>
<script src="https://cdn.jsdelivr.net/npm/@babel/standalone@7.26.4/babel.min.js" integrity="sha384-y" crossorigin="anonymous"></script>
<script type="application/json" id="d">{"a":1}</script>
<script>window.x = 1;</script>
</head><body><div id="root"></div>
<script type="text/babel">
const A = () => <><b className="x">hi</b>{'<\\/script>'}</>;
ReactDOM.createRoot(document.getElementById('root')).render(<A />);
</script></body>`);
  const html = render('abc');
  assert.ok(!html.includes('babel'));
  assert.ok(html.includes('react.production.min.js'));
  assert.ok(html.includes('<script type="application/json" id="d">{"a":1}</script>'), 'data blocks stay as they are, without a nonce');
  assert.ok(html.includes('<script nonce="abc">window.x = 1;</script>'));
  assert.ok(html.includes('React.createElement(React.Fragment') && /React\.createElement\("b", \{\s*className: "x"\s*\}, "hi"\)/.test(html));
  assert.equal((html.match(/<\/script>/g) || []).length, 4, 'a </script> inside a string must not end the script early');
  assert.equal((html.match(/nonce="abc"/g) || []).length, 2);
  assert.notEqual(render('def'), html);
  assert.throws(() => compilePage('<script type="text/babel">import x from "y"; x();</script>'), /import/);
});

/* ── Warm-up and the workspace list ── */

test('warm-up mints the token and loads the workspaces, so the first /api/me needs no workspace calls', async () => {
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'diane.kowalski@example.com' });
  const base = await listen(server);
  await server.warm();
  const n = mock.state.calls.length, tokens = mock.state.tokenRequests;
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const r = await fetch(`${base}/api/me`, { headers: { cookie: login.headers.get('set-cookie').split(';')[0] } });
  assert.equal(r.status, 200);
  // Finding Diane in the workspace she is not a member of is a per-person lookup, not a workspace call.
  assert.deepEqual(callsSince(n).filter(c => c.path !== '/dp-members'), [], 'the first /api/me waited on the management plane');
  assert.equal(mock.state.tokenRequests, tokens);
});

test('after a quiet minute, /api/me answers from the warmed copies while they refresh behind it', async () => {
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  const base = await listen(server);
  await server.warm();
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;   // past every one-minute cache, the session still valid
  try {
    let release;
    const gate = new Promise(r => { release = r; });
    // Hold every management call: an answer now can only come from the copies.
    mock.state.hold = gate;
    const r = await Promise.race([
      fetch(`${base}/api/me`, { headers: { cookie } }).then(x => x.status),
      new Promise(r => setTimeout(() => r('waited'), 1000)),
    ]);
    release();
    mock.state.hold = null;
    assert.equal(r, 200, '/api/me waited on a workspace call');
  } finally {
    Date.now = realNow;
    mock.state.hold = null;
  }
});

test('a person lookup the gateway does not answer holds the page for at most two seconds, then says it could not check', async () => {
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'ana.lee@example.com' });
  const base = await listen(server);
  await server.warm();
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  let release;
  mock.state.hold = new Promise(r => { release = r; });
  try {
    const t0 = Date.now();
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const r = await fetch(`${base}/api/me`, { headers: { cookie } });
    assert.ok(Date.now() - t0 < 3_000, `took ${Date.now() - t0} ms`);
    // Ana is found only through the directory lookup, so with it unanswered the portal cannot say she is in
    // no workspace: it says it could not check, rather than show the no-workspace page.
    assert.deepEqual([r.status, (await r.json()).code], [502, 'MEMBERSHIP_UNKNOWN']);
    release();
    mock.state.hold = null;
    await new Promise(res => setTimeout(res, 50));
    const again = await fetch(`${base}/api/me`, { headers: { cookie } });
    assert.deepEqual((await again.json()).workspaces.map(w => w.id), ['ws-data'], 'the lookup finished behind it');
  } finally {
    release();
    mock.state.hold = null;
  }
});

test('warm-up with Strata Cloud Manager down logs and carries on; the portal still serves', async () => {
  const server = createApp({ ...validEnv(), SCM_AUTH_URL: 'http://127.0.0.1:9/token', AIGW_API_BASE_URL: 'http://127.0.0.1:9/ai_gw', WORKSPACE_API_URL: 'http://127.0.0.1:9/ws' });
  const base = await listen(server);
  await assert.doesNotReject(server.warm());
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/`)).status, 200);
});

test('the workspace list is served stale while one request refreshes it, and a failed refresh keeps the copy', async () => {
  const gw = createGateway(gatewayConfigFromEnv(mock.env));
  const listCalls = () => mock.state.calls.filter(c => c.plane === 'workspace' && c.path === '/workspaces').length;
  const first = await gw.allWorkspaces();
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  try {
    const n = listCalls();
    assert.equal(await gw.allWorkspaces(), first, 'fresh: from memory');
    assert.equal(listCalls(), n);

    offset = 120_000;   // past the minute: the old copy at once, one refresh behind it
    mock.state.workspaces[0].name = 'Quant Research 2';
    const [a, b] = await Promise.all([gw.allWorkspaces(), gw.allWorkspaces()]);
    assert.equal(a, first);
    assert.equal(b, first);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(listCalls(), n + 1, 'one refresh for both requests');
    assert.equal((await gw.allWorkspaces())[0].name, 'Quant Research 2');

    offset = 240_000;
    mock.state.workspacesDown = true;
    const stale = await gw.allWorkspaces();
    assert.equal(stale[0].name, 'Quant Research 2', 'served while the refresh fails');
    await new Promise(r => setTimeout(r, 50));
    assert.equal((await gw.allWorkspaces())[0].name, 'Quant Research 2', 'a failed refresh keeps the copy');

    offset = 2 * 3_600_000;   // too old to serve: wait for the Workspace Service, and say it failed
    await assert.rejects(gw.allWorkspaces());
  } finally {
    Date.now = realNow;
    mock.state.workspacesDown = false;
    mock.state.workspaces[0].name = 'Quant Research';
  }
});

test('a person sees only the workspaces they are a member of; a member of none sees none', async () => {
  assert.equal((await diane.call('GET', '/api/w/ws-quant/keys')).status, 404);
  assert.equal((await diane.call('GET', '/api/w/ws-quant/overview')).status, 404);
  assert.deepEqual((await sarah.call('GET', '/api/me')).body.workspaces.map(w => w.id).sort(), ['ws-data', 'ws-quant']);
  const nobody = await signIn('nobody@example.com');
  const r = await nobody.call('GET', '/api/me');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.workspaces, []);
  assert.equal((await nobody.call('GET', '/api/w/ws-data/keys')).status, 404);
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

test('USER_DIRECTORY maps an email to an SCM user ID, in the workspaces where that ID holds a user key', async () => {
  const tom = await signIn('tom@example.com', { USER_DIRECTORY: JSON.stringify({ 'Tom@example.com': 'u-tom' }) });
  assert.deepEqual((await tom.call('GET', '/api/me')).body.workspaces.map(w => w.id), ['ws-quant']);
  assert.deepEqual((await tom.call('GET', '/api/w/ws-quant/keys')).body.map(k => k.name), ['tom-console-key']);
});

// A hand-made entry never claims someone the directory names under another email.
test('USER_DIRECTORY cannot claim a user ID the directory names under another email', async () => {
  const other = await signIn('other.person@example.com', { USER_DIRECTORY: JSON.stringify({ 'other.person@example.com': 'u-marco' }) });
  assert.deepEqual((await other.call('GET', '/api/me')).body.workspaces, []);
  assert.equal((await other.call('GET', '/api/w/ws-quant/keys')).status, 404);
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
    ['POST', '/api/admin/w/ws-data/keys']]) {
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
  const now = Date.now();
  const all = await createGateway(gatewayConfigFromEnv(mock.env)).logs({ id: 'ws-data' }, now - 30 * 86_400_000, now);
  assert.ok(mine.body.requests > 0 && mine.body.requests < all.records.length);
  assert.equal(mine.body.requests, mine.body.series.reduce((s, p) => s + p.requests, 0));
  assert.ok(Math.abs(mine.body.spend - mine.body.requests * 0.25) < 1e-9);
  // The user portal has no workspace-wide view, whatever the query says.
  const tried = await sarah.call('GET', '/api/w/ws-data/overview?scope=workspace');
  assert.equal(tried.body.requests, mine.body.requests);
});

test('catalog lists the workspace\'s models as @provider/model from /providers/models, with no prices and no integration reads', async () => {
  const from = mock.state.calls.length;
  const app = await signIn('diane.kowalski@example.com');
  const { body } = await app.call('GET', '/api/w/ws-data/catalog');
  const sonnet = body.models.find(m => m.id === '@anthropic-prod/claude-sonnet-5');
  assert.deepEqual(sonnet, { id: '@anthropic-prod/claude-sonnet-5', provider: 'Anthropic' });
  assert.ok(!body.models.some(m => m.id.endsWith('gpt-4o-mini')), 'disabled models are not listed');
  assert.ok(!body.models.some(m => m.id.includes('<model>')), 'no placeholder rows');
  assert.equal(body.models.length, 4);
  assert.equal(body.mcpServers.length, 2);
  assert.ok(!mock.state.calls.slice(from).some(c => c.path.startsWith('/integrations')), 'integrations are never read');
});

test('admin routes do not exist in the user portal API', async () => {
  for (const p of ['/api/w/ws-data/members', '/api/w/ws-data/keys/k9e0', '/api/w/ws-data/refresh']) {
    assert.equal((await sarah.call('GET', p)).status, 404, p);
  }
  const all = (await sarah.call('GET', '/api/w/ws-data/keys?scope=all')).body;
  assert.ok(all.every(k => k.user_id === 'u-sarah'), 'scope=all must not widen the user portal');
});

test('overview hides trends on partial data, and never shows the workspace total', async () => {
  mock.state.logsBeyondPage = 1000;
  try {
    const fresh = await signIn('sarah.chen@example.com');   // fresh overview cache
    const mine = (await fresh.call('GET', '/api/w/ws-data/overview')).body;
    assert.equal(mine.requestsPrev, null);
    assert.equal(mine.partial, true);
    assert.ok(!('totalInWorkspace' in mine), 'the workspace total is not shown');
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

test('startup needs SESSION_SECRET of at least 32 characters', () => {
  const msg = /SESSION_SECRET must be at least 32 characters/;
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: undefined })), msg);
  assert.throws(() => createApp(validEnv({ SESSION_SECRET: 'x'.repeat(31) })), msg);
  assert.doesNotThrow(() => createApp(validEnv({ SESSION_SECRET: 'x'.repeat(32) })));
});

test('startup refuses DEV_LOGIN_EMAIL when NODE_ENV=production', () => {
  assert.throws(() => createApp(validEnv({ NODE_ENV: 'production', DEV_LOGIN_EMAIL: 'a@example.com' })), /DEV_LOGIN_EMAIL is not allowed in production/);
  assert.doesNotThrow(() => createApp(validEnv({ NODE_ENV: 'development', DEV_LOGIN_EMAIL: 'a@example.com', PUBLIC_URL: 'http://localhost:3000' })));
  // Dev sign-in on a real address would let anyone sign in as anyone.
  assert.throws(() => createApp(validEnv({ NODE_ENV: 'development', DEV_LOGIN_EMAIL: 'a@example.com' })), /DEV_LOGIN_EMAIL works only when PUBLIC_URL is a localhost address/);
  assert.doesNotThrow(() => createApp(validEnv({ NODE_ENV: 'production' })));
});

// Dev sign-in answers only this machine, whatever address the portal listens on.
test('dev sign-in refuses a client that is not on this machine', async () => {
  const server = createApp(validEnv({ NODE_ENV: 'development', DEV_LOGIN_EMAIL: 'a@example.com', PUBLIC_URL: 'http://localhost:3000' }));
  const handler = server.listeners('request')[0];
  const ask = remoteAddress => new Promise(resolve => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, appendHeader(k, v) { this.headers[k.toLowerCase()] = [this.headers[k.toLowerCase()], v].filter(Boolean).join(", "); }, getHeader(k) { return this.headers[k.toLowerCase()]; },
      writeHead(status, h = {}) { this.status = status; Object.assign(this.headers, h); return this; }, end() { resolve(this); } };
    handler({ method: 'GET', url: '/auth/login', headers: { host: 'localhost:3000' }, socket: { remoteAddress } }, res);
  });
  const far = await ask('203.0.113.5');
  assert.equal(far.status, 403);
  assert.ok(!String(far.headers['set-cookie'] || '').includes('sid='));
  const near = await ask('127.0.0.1');
  assert.equal(near.status, 302);
  assert.match(String(near.headers['set-cookie']), /sid=/);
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
  const post = path === '/auth/logout';
  return (await fetch(base + path, { redirect: 'manual', ...(post && { method: 'POST', headers: { origin: new URL(publicUrl || 'http://localhost:3000').origin } }) })).headers.get('set-cookie');
};

test('cookies are Secure only when PUBLIC_URL is https', async () => {
  for (const url of ['https://localhost:8443', 'HTTPS://LocalHost:8443/']) {
    assert.match(await cookieFor(url), /^sid=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=28800; Secure$/, url);
    assert.match(await cookieFor(url, '/auth/logout'), /^sid=; .*Max-Age=0; Secure$/, url);
  }
  for (const url of ['http://localhost:8080', undefined]) {
    const login = await cookieFor(url);
    assert.match(login, /HttpOnly; SameSite=Lax/);
    assert.ok(!/Secure/i.test(login));
  }
});

test('production OIDC login redirects to the IdP with PKCE and the configured scopes', async () => {
  const idp = http.createServer((req, res) => {
    const issuer = `http://localhost:${idp.address().port}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ issuer, authorization_endpoint: 'https://idp.example.com/authorize', token_endpoint: `${issuer}/token` }));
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
  // One cookie per sign-in, named after its state, so two tabs signing in at once do not undo each other.
  const state0 = to.searchParams.get('state');
  assert.match(r.headers.get('set-cookie'), new RegExp(`^oidc_${state0.slice(0, 12)}=[^;]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$`));
  // There is nowhere else to return to: a next= parameter is ignored.
  const withNext = await fetch(`${base}/auth/login?next=/admin`, { redirect: 'manual' });
  const state = JSON.parse(Buffer.from(withNext.headers.get('set-cookie').split(/[=;.]/)[1], 'base64url'));
  assert.ok(!('next' in state));
});

test('forged, tampered, expired and malformed sessions get 401', async () => {
  const me = cookie => fetch(`${sarah.base}/api/me`, { headers: { cookie } }).then(r => r.status);
  const exp = Date.now() + 3_600_000;
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp })), 200);
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp }, 'w'.repeat(32))), 401);
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp: Date.now() - 1000 })), 401);
  const [p, s] = forgeSid({ email: 'diane.kowalski@example.com', exp }).slice(4).split('.');
  const swapped = Buffer.from(JSON.stringify({ email: 'sarah.chen@example.com', exp })).toString('base64url');
  assert.equal(await me(`sid=${swapped}.${s}`), 401);
  assert.equal(await me(`sid=${p}`), 401);
  assert.equal(await me('sid=garbage'), 401);
  assert.equal(await me(forgeSid({ name: 'Sarah', exp })), 401);   // no email
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp, typ: 'oidc' })), 401);
  assert.equal(await me(`sid=${p}.${'é'.repeat(s.length)}`), 401);
  // A sign-in from another provider (the demo one, before the portal moved back) has ended.
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp, iss: 'http://127.0.0.1:8180/realms/ai-user-portal-demo' })), 401);
  assert.equal(await me(forgeSid({ email: 'sarah.chen@example.com', exp, iss: undefined })), 401, 'a cookie from before names no provider');
});

test('the sign-in state cookie cannot be used as a session', async () => {
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, NODE_ENV: 'production',
    PUBLIC_URL: 'http://localhost', OIDC_ISSUER: 'http://127.0.0.1:9', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' });
  const base = await listen(server);
  // Sign the state cookie the way login() does, without needing a reachable IdP.
  const p = Buffer.from(JSON.stringify({ typ: 'oidc', state: 's', nonce: 'n', verifier: 'v', exp: Date.now() + 600_000 })).toString('base64url');
  const oidc = `${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`;
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: `sid=${oidc}` } })).status, 401);
});

/* ── SCM access token ── */

test('OIDC callback signs in a verified email, keeps only email and name, and refuses an unverified one', async () => {
  let claims;
  const idp = http.createServer(async (req, res) => {
    const issuer = `http://localhost:${idp.address().port}`;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.startsWith('/.well-known')) return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }));
    const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    res.end(JSON.stringify({ id_token: `${enc({ alg: 'none' })}.${enc({ iss: issuer, aud: 'portal', exp: Math.floor(Date.now() / 1000) + 300, nonce: 'n', ...claims })}.` }));
  });
  const issuer = await listen(idp);
  const portal = extra => listen(createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, PUBLIC_URL: 'http://localhost',
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: 's', ...extra }));
  let base = await portal();
  const state = () => {
    const p = Buffer.from(JSON.stringify({ typ: 'oidc', state: 'st', nonce: 'n', verifier: 'v', exp: Date.now() + 600_000 })).toString('base64url');
    return `oidc=${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`;
  };
  const back = () => fetch(`${base}/auth/callback?state=st&code=c`, { headers: { cookie: state() }, redirect: 'manual' });

  claims = { email: 'Ana@Example.com', email_verified: true, name: 'Ana Lee', groups: ['portal-users', 'unrelated'] };
  const ok = await back();
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('location'), '/');
  const sid = ok.headers.get('set-cookie').match(/sid=([^;]+)/)[1];
  const session = JSON.parse(Buffer.from(sid.split('.')[0], 'base64url'));
  assert.deepEqual([session.email, session.name, 'groups' in session], ['ana@example.com', 'Ana Lee', false]);

  claims = { email: 'mallory@example.com', email_verified: false };
  const bad = await back();
  assert.deepEqual([bad.status, bad.headers.get('location')], [302, '/?auth=unverified_email']);
  assert.ok(!/sid=[^;]/.test(bad.headers.get('set-cookie') || ''));
  // A display name is not an email: preferred_username counts only when the admin names it as the email claim.
  claims = { preferred_username: 'entra.user@example.com' };
  assert.equal((await back()).headers.get('location'), '/?auth=no_email');
  base = await portal({ OIDC_EMAIL_CLAIM: 'preferred_username' });
  const entra = await back();   // no email_verified at all (Entra): accepted
  assert.equal(entra.status, 302);
  assert.equal(JSON.parse(Buffer.from(entra.headers.get('set-cookie').match(/sid=([^.;]+)/)[1], 'base64url')).email, 'entra.user@example.com');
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
  assert.equal(plane('/providers/models'), 'control');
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

/* ── Finding a person by email among the workspace's directory-provisioned members ── */

test('someone with no SCM identity is found by email and sees only their own keys', async () => {
  mock.state.keys.push({ ...mock.state.keys.find(k => k.id === 'k7d8'), id: 'kana1', name: 'ana-notebook', user_id: 'gu-ana', defaults: {} });
  try {
    const ana = await signIn('ana.lee@example.com');
    const me = await ana.call('GET', '/api/me');
    assert.equal(me.status, 200);
    assert.deepEqual(me.body.workspaces.map(w => w.id), ['ws-data']);
    const keys = await ana.call('GET', '/api/w/ws-data/keys');
    assert.deepEqual(keys.body.map(k => k.name), ['ana-notebook']);
  } finally {
    mock.state.keys = mock.state.keys.filter(k => k.id !== 'kana1');
  }
});

test('an email that is only part of someone else\'s is not taken for theirs', async () => {
  const w = mock.state.workspaces.find(x => x.id === 'ws-data');
  const saved = w.people;
  const person = (id, email) => ({ object: 'workspace-user', id, email, first_name: 'X', last_name: 'Y', role: 'member', status: 'active' });
  try {
    // ana.lee@ is inside diana.lee@, and inside ana.lee@example.com.au: neither is Ana.
    w.people = [person('gu-diana', 'diana.lee@example.com'), person('gu-au', 'ana.lee@example.com.au')];
    const ana = await signIn('ana.lee@example.com');
    assert.ok(!(await ana.call('GET', '/api/me')).body.workspaces.some(x => x.id === 'ws-data'));
    const diana = await signIn('diana.lee@example.com');
    assert.ok((await diana.call('GET', '/api/me')).body.workspaces.some(x => x.id === 'ws-data'));
    // a_b@ is not axb@.
    w.people = [person('gu-axb', 'axb@example.com')];
    const ab = await signIn('a_b@example.com');
    assert.ok(!(await ab.call('GET', '/api/me')).body.workspaces.some(x => x.id === 'ws-data'));
    w.people = [person('gu-axb', 'axb@example.com'), person('gu-ab', 'a_b@example.com')];
    const ab2 = await signIn('a_b@example.com');
    assert.ok((await ab2.call('GET', '/api/me')).body.workspaces.some(x => x.id === 'ws-data'));
  } finally {
    w.people = saved;
  }
});

test('the lookup is one search for the email; case does not matter, and two rows with the email or a row without one match no one', async () => {
  const w = mock.state.workspaces.find(x => x.id === 'ws-data');
  const saved = w.people;
  const person = (id, email) => ({ object: 'workspace-user', id, email, first_name: 'X', last_name: 'Y', role: 'member', status: 'active' });
  const memberOf = async email => (await (await signIn(email)).call('GET', '/api/me')).body.workspaces.some(x => x.id === 'ws-data');
  try {
    w.people = [person('gu-mia', 'Mia.Wong@Example.com')];
    const from = mock.state.calls.length;
    assert.ok(await memberOf('mia.wong@example.com'), 'the directory may keep capitals');
    const looked = mock.state.calls.slice(from).filter(c => c.path === '/dp-members');
    assert.ok(looked.length >= 1 && looked.every(c => c.query.workspace_id && c.query.search === 'mia.wong@example.com'), 'searched by the email, per workspace');
    w.people = [person('gu-zoe1', 'zoe.ng@example.com'), person('gu-zoe2', 'zoe.ng@example.com')];
    assert.ok(!(await memberOf('zoe.ng@example.com')), 'two people with one email: neither');
    w.people = [person('gu-noemail', undefined)];
    assert.ok(!(await memberOf('noemail@example.com')), 'a row with no email is never anyone');
  } finally {
    w.people = saved;
  }
});
