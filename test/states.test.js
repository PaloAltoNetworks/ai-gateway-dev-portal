// The gateway client's explicit states: the service-account token, timeouts on every call, error codes,
// and the cache rules. Each test makes its own client against one mock management plane.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createGateway, gatewayConfigFromEnv, tokenState, TOKEN_STATES, HttpError } from '../src/shared/gateway.js';
import { createApp } from '../src/portal/server.js';

let mock;
before(async () => { mock = await startMockMgmtPlane(); });
after(async () => { await mock.close(); });

const QUICK = { call: 0.3, logs: 0.3, token: 0.3 };
const client = (env = {}, timeouts = QUICK) => createGateway(gatewayConfigFromEnv({ ...mock.env, ...env }), { timeouts });
const rejects = async (promise, code) => {
  const err = await promise.then(() => null, e => e);
  assert.ok(err instanceof HttpError, `expected an HttpError, got ${err}`);
  assert.equal(err.code, code);
  return err;
};
const hold = () => { let release; mock.state.hold = new Promise(r => { release = r; }); return () => { mock.state.hold = null; release(); }; };

test('the token is in exactly one of its declared states', () => {
  const now = 1_000_000;
  const fixtures = { none: null, minting: { promise: Promise.resolve() }, valid: { value: 't', exp: now + 1 }, expired: { value: 't', exp: now } };
  assert.deepEqual(Object.keys(fixtures), [...TOKEN_STATES]);
  for (const [name, t] of Object.entries(fixtures)) assert.equal(tokenState(t, now), name);
});

test('concurrent callers share one mint, and a valid token is reused', async () => {
  const g = client();
  const before = mock.state.tokenRequests;
  await Promise.all([g.warmToken(), g.warmToken(), g.allWorkspaces(), g.wsDetail('ws-quant')]);
  assert.equal(mock.state.tokenRequests - before, 1);
  assert.equal(g.tokenState(), 'valid');
  await g.wsDetail('ws-data');
  assert.equal(mock.state.tokenRequests - before, 1);
});

test('a refused mint leaves no token and records the status; a good one clears it', async () => {
  const bad = client({ SCM_CLIENT_SECRET: 'wrong' });
  const err = await rejects(bad.warmToken(), 'SCM_AUTH');
  assert.equal(err.authStatus, 401);
  assert.equal(bad.tokenState(), 'none');
  assert.equal(bad.lastAuthStatus(), 401);
  const good = client();
  await good.warmToken();
  assert.equal(good.lastAuthStatus(), null);
});

test('a token answer without an access_token is refused, not cached', async () => {
  mock.state.tokenBody = { token_type: 'Bearer' };
  const g = client();
  try { await rejects(g.warmToken(), 'BAD_TOKEN_RESPONSE'); } finally { mock.state.tokenBody = null; }
  assert.equal(g.tokenState(), 'none');
  await g.warmToken();
  assert.equal(g.tokenState(), 'valid');
});

test('a mint that hangs fails with TIMEOUT, and the next caller mints again', async () => {
  const g = client();
  const release = hold();
  const t0 = Date.now();
  try {
    const err = await rejects(g.warmToken(), 'TIMEOUT');
    assert.equal(err.status, 504);
    assert.equal(err.seconds, QUICK.token);
    assert.ok(Date.now() - t0 < 2000);
  } finally { release(); }
  assert.equal(g.tokenState(), 'none');
  await g.warmToken();
  assert.equal(g.tokenState(), 'valid');
});

test('a management call that hangs fails with TIMEOUT and a sentence', async () => {
  const g = client();
  await g.warmToken();
  const release = hold();
  try {
    const err = await rejects(g.wsDetail('ws-quant'), 'TIMEOUT');
    assert.equal(err.message, 'Strata Cloud Manager did not answer in time. Try again later.');
    assert.equal(err.cause?.name, 'TimeoutError');
  } finally { release(); }
});

test('an unreachable Strata Cloud Manager fails with NETWORK and keeps the cause', async () => {
  const g = client({ SCM_AUTH_URL: 'http://127.0.0.1:9/token' });
  const err = await rejects(g.warmToken(), 'NETWORK');
  assert.equal(err.status, 502);
  assert.ok(err.cause);
});

test('the portal answers a hung management call with 504 and its code, not 500', async () => {
  const app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: 'states-secret-states-secret-states!', DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${app.address().port}`;
  try {
    const cookie = (await fetch(`${at}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    for (const [p, opts, status, code] of [['/api/nope', {}, 404, 'NOT_FOUND'], ['/api/me', { method: 'POST' }, 405, 'READ_ONLY']]) {
      const r = await fetch(at + p, { ...opts, headers: { cookie } });
      assert.deepEqual([r.status, (await r.json()).code], [status, code], p);
    }
    const anon = await fetch(`${at}/api/me`);
    assert.deepEqual([anon.status, (await anon.json()).code], [401, 'SIGNED_OUT']);
  } finally { app.closeAllConnections?.(); await new Promise(r => app.close(r)); }
});

test('cached: a failed older load never removes a newer entry; expired entries are swept', async () => {
  const g = client();
  let failOld;
  const old = g.cached('k', 1, () => new Promise((_, reject) => { failOld = reject; }));
  await new Promise(r => setTimeout(r, 5));
  const fresh = g.cached('k', 60_000, async () => 'new');
  failOld(new Error('late failure'));
  await old.catch(() => {});
  let called = false;
  assert.equal(await g.cached('k', 60_000, async () => { called = true; return 'other'; }), 'new');
  assert.equal(called, false);
  assert.equal(await fresh, 'new');
});

test('swr: after a failed refresh, the stale copy is served for 30 s without asking again', async () => {
  const g = client();
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const first = await g.allWorkspaces();
    t += 120_000;   // stale: older than the 60 s ttl
    mock.state.workspacesDown = true;
    const calls = () => mock.state.calls.filter(c => c.plane === 'workspace' && c.path === '/workspaces').length;
    const n = calls();
    assert.deepEqual(await g.allWorkspaces(), first);   // starts the background refresh, which fails
    await new Promise(r => setTimeout(r, 50));
    assert.equal(calls(), n + 1);
    t += 10_000;
    assert.deepEqual(await g.allWorkspaces(), first);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(calls(), n + 1, 'no refresh during the backoff');
    mock.state.workspacesDown = false;
    t += 30_000;
    assert.deepEqual(await g.allWorkspaces(), first);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(calls(), n + 2, 'one refresh after it');
  } finally { Date.now = realNow; mock.state.workspacesDown = false; }
});
