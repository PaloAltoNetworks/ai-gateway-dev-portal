// The user portal's two hard guarantees:
// 1. It makes no management call except the ones on READ_ROUTES, whatever a signed-in person sends it.
// 2. Nobody using it can get the SCM token: not in a page, a response, a log line, or along a redirect.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/portal/server.js';
import { createGateway, gatewayConfigFromEnv, allowedCall, READ_ROUTES, PORTAL_ROUTES, CONSOLE_ROUTES } from '../src/shared/gateway.js';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';

const SECRET = 'security-test-session-secret-0123456789abcdef';
let mock, app, base, cookie;
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));

// Everything written to the console, stdout or stderr while the portal runs, to check for the token.
const logged = [];
const original = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
const writes = { out: process.stdout.write, err: process.stderr.write };
before(async () => {
  for (const k of Object.keys(original)) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
  process.stdout.write = function (c, ...a) { logged.push(String(c)); return writes.out.call(this, c, ...a); };
  process.stderr.write = function (c, ...a) { logged.push(String(c)); return writes.err.call(this, c, ...a); };
  mock = await startMockMgmtPlane();
  app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  base = await listen(app);
  cookie = (await fetch(`${base}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
});
after(async () => {
  Object.assign(console, original);
  process.stdout.write = writes.out;
  process.stderr.write = writes.err;
  await new Promise(r => app.close(r));
  await mock.close();
});

test('the allowlist admits exactly the portal\'s reads', () => {
  const ok = [
    ['GET', 'workspace', '/workspaces', ['limit', 'offset']],
    ['GET', 'control', '/workspaces/ws-data', ['workspace_id']],
    ['GET', 'control', '/api-keys/user', ['workspace_id', 'page_size', 'current_page']],
    ['GET', 'control', '/api-keys/service', ['workspace_id', 'page_size', 'current_page']],
    ['GET', 'control', '/providers', ['workspace_id']],
    ['GET', 'control', '/providers/models', ['workspace_id']],
    ['GET', 'control', '/mcp-servers', ['workspace_id']],
    ['GET', 'control', '/logs', ['workspace_id', 'timeOfGenerationMin', 'timeOfGenerationMax']],
    ['GET', 'control', '/dp-members', ['workspace_id', 'search', 'page_size', 'current_page']],
  ];
  for (const [m, plane, path, keys] of ok) assert.ok(allowedCall(m, plane, path, keys), `${m} ${plane} ${path}`);
  const refused = [
    ['POST', 'control', '/api-keys/service'], ['PUT', 'control', '/api-keys/user'], ['DELETE', 'control', '/api-keys/user'],
    ['GET', 'control', '/api-keys/service/k1'], ['PUT', 'control', '/api-keys/service/k1'], ['POST', 'control', '/api-keys/service/k1/rotate'],
    ['POST', 'control', '/api-keys/user/k1/rotate'], ['GET', 'control', '/api-keys'], ['GET', 'control', '/api-keys/user/k1'],
    ['GET', 'control', '/iam/v1/access_policies'], ['GET', 'control', '/admin/users'], ['GET', 'control', '/configs'],
    ['GET', 'control', '/integrations'], ['GET', 'control', '/integrations/anthropic/models'],
    ['GET', 'control', '/workspaces/../api-keys/user'], ['GET', 'control', '/workspaces/a%2Fb'], ['GET', 'control', '/workspaces/a/b'],
    ['GET', 'control', '/workspaces/a?x=1'], ['GET', 'control', '/workspaces/a#b'], ['GET', 'control', '/integrations/../../x/models'],
    ['GET', 'control', '/integrations/a%2E%2E/models'], ['GET', 'control', '/logs/'], ['GET', 'control', '//logs'],
    ['GET', 'workspace', '/api-keys/user'], ['GET', 'auth', '/workspaces'], ['POST', 'control', '/dp-members'],
    ['PUT', 'control', '/dp-members'], ['GET', 'control', '/dp-members/u1'], ['GET', 'control', '/dp-members/'], ['GET', 'workspace', '/dp-members'],
    // The organisation-wide list is the admin plane's, and the MCP people list is no longer needed.
    ['GET', 'control', '/admin/v2/dp-members'], ['GET', 'control', '/mcp-servers/s1/user-access'], ['PUT', 'control', '/mcp-servers/s1/user-access'],
    ['get', 'control', '/providers'], ['GET', 'control', undefined], ['GET', 'control', ''],
  ];
  for (const [m, plane, path] of refused) assert.equal(allowedCall(m, plane, path, ['workspace_id']), null, `${m} ${plane} ${path}`);
  assert.equal(allowedCall('GET', 'control', '/providers', ['workspace_id', 'include_secrets']), null, 'unknown query key');
  assert.equal(allowedCall('GET', 'control', '/providers', ['workspace_id'], true), null, 'a GET with a body');
  assert.equal(allowedCall('GET', 'control', '/dp-members', ['workspace_id', 'search', 'email']), null, 'unknown query key');
  assert.ok(READ_ROUTES.every(r => r.method === 'GET'), 'reads only');
  assert.throws(() => READ_ROUTES.push({}), 'the list cannot be extended at run time');
  assert.throws(() => { READ_ROUTES[0].method = 'POST'; }, 'entries cannot be changed');
});

test('whatever a signed-in person sends, only allowlisted calls reach the management APIs, and the token never comes back', async () => {
  const from = mock.state.calls.length, rawFrom = mock.state.raw.length;
  const hostile = ['ws-data', '..', '..%2F..%2Fapi-keys%2Fservice', '%2E%2E', 'ws-data%2F..%2F..', 'ws-data%3Fx%3D1',
    'a'.repeat(300), '%00', 'ws-data%23', '__proto__', 'constructor', "'%20OR%201=1"];
  const paths = ['/', '/api/me', '/auth/login', '/healthz', '/api/admin/keys', '/api/w/ws-data/keys?scope=all',
    ...hostile.flatMap(id => ['overview', 'keys', 'service-keys', 'catalog', 'logs', 'api-keys/service', 'rotate'].map(p => `/api/w/${id}/${p}`))];
  const bodies = [];
  for (const path of paths) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'content-type': 'application/json', origin: base },
        body: method === 'GET' ? undefined : JSON.stringify({ name: 'x', workspace_id: 'ws-data', user_id: 'u-sarah', key_transition_period_ms: 1800000 }) });
      bodies.push(`${r.status} ${[...r.headers].join(' ')} ${await r.text()}`);
    }
  }
  const calls = mock.state.calls.slice(from);
  assert.ok(calls.length > 0, 'the legitimate reads happened');
  // Written out by hand, not taken from the allowlist, so widening the allowlist fails here too.
  const expected = new Set(['GET workspace /workspaces', 'GET control /workspaces/:seeded', 'GET control /api-keys/user',
    'GET control /providers', 'GET control /providers/models', 'GET control /mcp-servers', 'GET control /logs']);
  const seeded = new Set(mock.state.workspaces.map(w => w.id));
  const shape = path => path.replace(/^\/workspaces\/(.+)$/, (all, id) => (seeded.has(id) ? '/workspaces/:seeded' : all));
  for (const c of calls) assert.ok(expected.has(`${c.method} ${c.plane} ${shape(c.path)}`), `unexpected call: ${c.method} ${c.plane} ${c.path}`);
  // What reached the server at all, before its own checks: only the token request and those reads.
  for (const r of mock.state.raw.slice(rawFrom)) {
    const u = new URL(r.url, 'http://mock');
    const ok = (r.method === 'POST' && u.pathname === '/oauth2/access_token')
      || [...expected].some(e => { const [m, plane, path] = e.split(' '); return m === r.method && shape(u.pathname.replace(/^\/(ai_gw\/v2|airs\/workspace\/v1)/, '')) === path
        && u.pathname.startsWith(plane === 'control' ? '/ai_gw/v2/' : '/airs/workspace/v1/'); });
    assert.ok(ok, `an unexpected request reached the management server: ${r.method} ${r.url}`);
  }
  for (const c of calls) {
    assert.ok(allowedCall(c.method, c.plane, c.path, Object.keys(c.query)), `a call outside the allowlist reached SCM: ${c.method} ${c.plane} ${c.path}`);
    assert.equal(c.body, undefined, 'no call carries a body');
  }
  assert.ok(mock.state.tokens.size > 0);
  for (const t of mock.state.tokens) {
    assert.ok(!bodies.some(b => b.includes(t)), 'the token appeared in a response');
    assert.ok(!logged.some(l => l.includes(t)), 'the token appeared in a log line');
    assert.ok(!bodies.some(b => b.includes(t.slice(-12))), 'part of the token appeared in a response');
  }
  assert.ok(!bodies.some(b => b.includes(mock.env.SCM_CLIENT_SECRET)), 'the client secret appeared in a response');
  assert.ok(!logged.some(l => l.includes(mock.env.SCM_CLIENT_SECRET)), 'the client secret appeared in a log line');
});

test('the route lists are exactly these', () => {
  const show = rs => rs.map(r => `${r.method} ${r.plane} ${r.path.source} ${r.query.join(',')}`);
  const portal = [
    'GET workspace ^\\/workspaces$ limit,offset',
    'GET control ^\\/workspaces\\/[A-Za-z0-9_-]{1,128}$ workspace_id',
    'GET control ^\\/api-keys\\/(user|service)$ workspace_id,page_size,current_page',
    'GET control ^\\/(providers|providers\\/models|mcp-servers)$ workspace_id,page_size,current_page',
    'GET control ^\\/logs$ workspace_id,timeOfGenerationMin,timeOfGenerationMax',
    'GET control ^\\/dp-members$ workspace_id,search,page_size,current_page',
  ];
  assert.deepEqual(show(PORTAL_ROUTES), portal);
  assert.equal(READ_ROUTES, PORTAL_ROUTES);
  // The portal reads service keys too, to list the ones handed to each person; the console reads the same, and
  // what its scan of the tenant needs.
  assert.deepEqual(show(CONSOLE_ROUTES), [...portal,
    'GET admin ^\\/directory-sync(\\/status|\\/domains|\\/group-workspace-mappings)?$ ',
    'GET admin ^\\/directory-sync\\/groups$ page,page_size',
    'GET admin ^\\/organisations\\/[A-Za-z0-9_-]{1,128}\\/auth-settings$ ',
    'GET cie ^\\/directory-sync\\/v1\\/domains$ ',
    'GET iam ^\\/access_policies$ ',
  ]);
});

test('a workspace ID from upstream that would change the path is never called', async () => {
  const evil = '..%2Fapi-keys%2Fservice';
  mock.state.workspaces.push({ ...mock.state.workspaces.find(w => w.id === 'ws-data'), id: evil, slug: 'evil', name: 'Evil' });
  const rawFrom = mock.state.raw.length;
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  try {
    const url = await listen(server);
    const c = (await fetch(`${url}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const me = await (await fetch(`${url}/api/me`, { headers: { cookie: c } })).json();
    assert.ok(me.workspaces.some(w => w.id === 'ws-data'), 'the other workspaces still load');
    assert.ok(!me.workspaces.some(w => w.id === evil));
    const sent = mock.state.raw.slice(rawFrom).map(r => r.url);
    assert.ok(!sent.some(u => u.includes('api-keys%2Fservice') || u.includes('/api-keys/service') || u.includes('..')), sent.join('\n'));
  } finally {
    mock.state.workspaces = mock.state.workspaces.filter(w => w.id !== evil);
    await new Promise(r => server.close(r));
  }
});

test('50 requests at once cause one key listing upstream, not 50', async () => {
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  try {
    const url = await listen(server);
    const c = (await fetch(`${url}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const from = mock.state.calls.length;
    const res = await Promise.all(Array.from({ length: 50 }, () => fetch(`${url}/api/w/ws-data/keys`, { headers: { cookie: c } })));
    assert.ok(res.every(r => r.status === 200));
    const listings = mock.state.calls.slice(from).filter(x => x.path === '/api-keys/user');
    assert.ok(listings.length <= 1, `${listings.length} key listings`);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('with Bun\'s verbose fetch logging on, neither the token nor the secret is printed', async () => {
  const gateway = fileURLToPath(new URL('../src/shared/gateway.js', import.meta.url));
  const script = `const { createGateway, gatewayConfigFromEnv } = await import(${JSON.stringify(gateway)});
    const gw = createGateway(gatewayConfigFromEnv(process.env));
    await gw.warmToken(); await gw.allWorkspaces(); await gw.catalog({ id: 'ws-data' }); console.log('done');`;
  const before = new Set(mock.state.tokens);
  const out = await new Promise((resolve, reject) => execFile(process.execPath, ['-e', script],
    { env: { ...process.env, ...mock.env, BUN_CONFIG_VERBOSE_FETCH: 'curl' } },
    (err, stdout, stderr) => (err ? reject(err) : resolve(stdout + stderr))));
  assert.match(out, /done/);
  const minted = [...mock.state.tokens].filter(t => !before.has(t));
  assert.ok(minted.length > 0, 'the child minted a token');
  for (const t of minted) assert.ok(!out.includes(t), 'the token was printed');
  assert.ok(!out.includes(mock.env.SCM_CLIENT_SECRET), 'the secret was printed');
  assert.ok(!out.includes(Buffer.from(`${mock.env.SCM_CLIENT_ID}:${mock.env.SCM_CLIENT_SECRET}`).toString('base64')), 'the Basic credentials were printed');
});

test('a discovery document that names another issuer or token endpoint stops sign-in', async () => {
  for (const tamper of [i => ({ issuer: 'https://evil.example.com' }), i => ({ token_endpoint: 'https://evil.example.com/token' }),
    i => ({ token_endpoint: `http://10.0.0.1/token` }), i => ({ authorization_endpoint: 'javascript:alert(1)' })]) {
    const tokenHits = [];
    const idp = http.createServer((req, res) => {
      const issuer = `http://127.0.0.1:${idp.address().port}`;
      if (!req.url.startsWith('/.well-known')) { tokenHits.push(req.url); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, ...tamper(issuer) }));
    });
    const issuer = await listen(idp);
    const server = createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, NODE_ENV: 'production',
      PUBLIC_URL: 'https://portal.example.com', OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 'idp-client-secret' });
    try {
      const url = await listen(server);
      const r = await fetch(`${url}/auth/login`, { redirect: 'manual' });
      assert.deepEqual([r.status, r.headers.get('location')], [302, '/?auth=provider_error'], JSON.stringify(tamper(issuer)));
      assert.deepEqual(tokenHits, []);
    } finally {
      await new Promise(r => server.close(r));
      await new Promise(r => idp.close(r));
    }
  }
});

test('the gateway client hands out no token and no raw call function', () => {
  const gw = createGateway(gatewayConfigFromEnv(mock.env));
  for (const name of ['accessToken', 'token', 'mgmt', 'all', 'fetch', 'cfg']) assert.equal(gw[name], undefined, name);
  assert.ok(!JSON.stringify(gw).includes(mock.env.SCM_CLIENT_SECRET), 'the client object carries no secret');
});

test('a management API that redirects never receives a second request, so the token is not sent onwards', async () => {
  const seen = [];
  const sink = http.createServer((req, res) => { seen.push(req.headers.authorization || ''); res.end('{}'); });
  const sinkUrl = await listen(sink);
  const redirector = http.createServer((req, res) => { res.writeHead(302, { location: `${sinkUrl}${req.url}` }); res.end(); });
  const redirUrl = await listen(redirector);
  try {
    const gw = createGateway(gatewayConfigFromEnv({ ...mock.env, AIGW_API_BASE_URL: redirUrl, WORKSPACE_API_URL: redirUrl }));
    await assert.rejects(gw.catalog({ id: 'ws-data' }));
    await assert.rejects(gw.allWorkspaces());
    assert.deepEqual(seen, [], 'the redirect target got nothing');
  } finally {
    await new Promise(r => sink.close(r));
    await new Promise(r => redirector.close(r));
  }
});
