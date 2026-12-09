// The user portal's two hard guarantees:
// 1. It makes no management call except the ones on READ_ROUTES, whatever a signed-in person sends it.
// 2. Nobody using it can get the SCM token: not in a page, a response, a log line, or along a redirect.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server.js';
import { createGateway, gatewayConfigFromEnv, allowedCall, READ_ROUTES } from '../gateway.js';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';

const SECRET = 'security-test-session-secret-0123456789abcdef';
let mock, app, base, cookie;
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));

// Everything written to the console while the portal runs, to check for the token.
const logged = [];
const original = { log: console.log, error: console.error, warn: console.warn };
before(async () => {
  for (const k of Object.keys(original)) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
  mock = await startMockMgmtPlane();
  app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  base = await listen(app);
  cookie = (await fetch(`${base}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
});
after(async () => {
  Object.assign(console, original);
  await new Promise(r => app.close(r));
  await mock.close();
});

test('the allowlist admits exactly the portal\'s reads', () => {
  const ok = [
    ['GET', 'workspace', '/workspaces', ['limit', 'offset']],
    ['GET', 'control', '/workspaces/ws-data', ['workspace_id']],
    ['GET', 'control', '/api-keys/user', ['workspace_id', 'page_size', 'current_page']],
    ['GET', 'control', '/api-keys/service', ['workspace_id']],
    ['GET', 'control', '/providers', ['workspace_id']],
    ['GET', 'control', '/providers/models', ['workspace_id']],
    ['GET', 'control', '/integrations', ['workspace_id']],
    ['GET', 'control', '/integrations/anthropic/models', ['workspace_id']],
    ['GET', 'control', '/mcp-servers', ['workspace_id']],
    ['GET', 'control', '/logs', ['workspace_id', 'timeOfGenerationMin', 'timeOfGenerationMax']],
  ];
  for (const [m, plane, path, keys] of ok) assert.ok(allowedCall(m, plane, path, keys), `${m} ${plane} ${path}`);
  const refused = [
    ['POST', 'control', '/api-keys/service'], ['PUT', 'control', '/api-keys/user'], ['DELETE', 'control', '/api-keys/user'],
    ['POST', 'control', '/api-keys/user/k1/rotate'], ['GET', 'control', '/api-keys'], ['GET', 'control', '/api-keys/user/k1'],
    ['GET', 'control', '/iam/v1/access_policies'], ['GET', 'control', '/admin/users'], ['GET', 'control', '/configs'],
    ['GET', 'control', '/workspaces/../api-keys/user'], ['GET', 'control', '/workspaces/a%2Fb'], ['GET', 'control', '/workspaces/a/b'],
    ['GET', 'control', '/workspaces/a?x=1'], ['GET', 'control', '/workspaces/a#b'], ['GET', 'control', '/integrations/../../x/models'],
    ['GET', 'control', '/integrations/a%2E%2E/models'], ['GET', 'control', '/logs/'], ['GET', 'control', '//logs'],
    ['GET', 'workspace', '/api-keys/user'], ['GET', 'auth', '/workspaces'], ['GET', 'control', '/mcp-servers/s1/user-access'],
    ['get', 'control', '/providers'], ['GET', 'control', undefined], ['GET', 'control', ''],
  ];
  for (const [m, plane, path] of refused) assert.equal(allowedCall(m, plane, path, ['workspace_id']), null, `${m} ${plane} ${path}`);
  assert.equal(allowedCall('GET', 'control', '/providers', ['workspace_id', 'include_secrets']), null, 'unknown query key');
  assert.equal(allowedCall('GET', 'control', '/providers', ['workspace_id'], true), null, 'a GET with a body');
  assert.ok(READ_ROUTES.every(r => r.method === 'GET'), 'reads only');
  assert.throws(() => READ_ROUTES.push({}), 'the list cannot be extended at run time');
  assert.throws(() => { READ_ROUTES[0].method = 'POST'; }, 'entries cannot be changed');
});

test('whatever a signed-in person sends, only allowlisted calls reach the management APIs, and the token never comes back', async () => {
  const from = mock.state.calls.length;
  const hostile = ['ws-data', '..', '..%2F..%2Fapi-keys%2Fservice', '%2E%2E', 'ws-data%2F..%2F..', 'ws-data%3Fx%3D1',
    'a'.repeat(300), '%00', 'ws-data%23', '__proto__', 'constructor', "'%20OR%201=1"];
  const paths = ['/', '/api/me', '/auth/login', '/healthz', '/api/admin/keys', '/api/w/ws-data/keys?scope=all',
    ...hostile.flatMap(id => ['overview', 'keys', 'catalog', 'logs', 'api-keys/service', 'rotate'].map(p => `/api/w/${id}/${p}`))];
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
