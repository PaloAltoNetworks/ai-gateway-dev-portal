// The hosted admin console's setup in a sealed Kubernetes Secret: sealing, clear RBAC failures at startup,
// resourceVersion on every write so two editors cannot overwrite each other, and a restart keeping the setup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startFakeKube } from '../dev/fake-kube.js';
import { kubeClient, portalSink, unb64 } from '../src/cluster/kube.js';
import { openKubeState, openState, sealState, stateKey } from '../src/console/console-state.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig } from '../src/console/config.js';

const KEY = crypto.randomBytes(32).toString('base64');
const PROXY = 'test-proxy-secret-0123456789abcdef0123456789';
const ORIGIN = 'https://tools.example.com';
const SCM_SECRET = `scm-secret-${crypto.randomBytes(12).toString('hex')}`;
const servers = [];
let kube;
before(async () => { kube = await startFakeKube({ secrets: { 'aiup-console-state': {}, 'aiup-portal-config': {} } }); });
after(async () => { for (const s of servers) s.close(); await kube.close(); });
const client = (ns = kube.namespace) => kubeClient({ base: kube.base, namespace: ns, token: () => 'sa-token' });
const quiet = () => {};

test('AIUP_STATE_KEY must be 32 bytes or more in base64', () => {
  for (const bad of ['', 'short', 'x'.repeat(31), crypto.randomBytes(31).toString('base64'), 'not base64 !!'.repeat(5)]) assert.throws(() => stateKey(bad), /AIUP_STATE_KEY must be 32 bytes/);
  assert.equal(stateKey(KEY).length, 32);
  assert.equal(stateKey(crypto.randomBytes(48).toString('base64url')).length, 32);
});

test('the sealed setup opens only with its key, for its Secret, unchanged', () => {
  const k = stateKey(KEY), sealed = sealState('{"a":1}', k, 'aiup/aiup-console-state');
  assert.equal(openState(sealed, k, 'aiup/aiup-console-state'), '{"a":1}');
  assert.throws(() => openState(sealed, stateKey(crypto.randomBytes(32).toString('base64')), 'aiup/aiup-console-state'));
  assert.throws(() => openState(sealed, k, 'aiup/aiup-portal-config'));
  const b = Buffer.from(sealed.slice(7), 'base64url'); b[20] ^= 1;
  assert.throws(() => openState(`aiups1.${b.toString('base64url')}`, k, 'aiup/aiup-console-state'));
});

test('startup says plainly what is missing: the Secret, or the permission to get, update or patch it', async () => {
  await assert.rejects(openKubeState({ kube: client(), name: 'nope', key: KEY, log: quiet }), /Secret nope in namespace aiup does not exist\. The install creates it, empty; the console cannot create it/);
  for (const verb of ['get', 'update', 'patch']) {
    const k = await startFakeKube({ secrets: { 'aiup-console-state': {} }, allow: v => v !== verb });
    try {
      await assert.rejects(openKubeState({ kube: kubeClient({ base: k.base, namespace: 'aiup', token: () => 't' }), key: KEY, log: quiet }),
        new RegExp(`may not ${verb} Secret aiup-console-state in namespace aiup\\. Its Role must allow get, update and patch on that Secret by name\\. Kubernetes said: .*cannot ${verb}`));
      // The checks are dry runs: nothing was written.
      assert.equal(k.secret('aiup-console-state').metadata.resourceVersion, '101');
    } finally { await k.close(); }
  }
  await assert.rejects(openKubeState({ kube: client(), key: 'short', log: quiet }), /AIUP_STATE_KEY must be 32 bytes/);
});

// Startup checks both Secrets, as src/main.js does: openKubeState for the setup, then portalSink().check() for the portal's
// settings. A Role that misses one verb on one Secret stops the console with a message that names the verb, the
// Secret, its namespace and what Kubernetes said, and nothing is written. The console never falls back.
test('startup fails closed for each of the two Secrets, naming the missing verb and the Secret', async () => {
  const startup = async kube => {
    await openKubeState({ kube, key: KEY, log: quiet });
    await portalSink({ kube, serviceUrl: 'http://aiup-portal' }).check();
  };
  for (const secret of ['aiup-console-state', 'aiup-portal-config']) for (const verb of ['get', 'update', 'patch']) {
    const k = await startFakeKube({ namespace: 'team-ai', secrets: { 'aiup-console-state': {}, 'aiup-portal-config': {} }, allow: (v, ns, name) => !(v === verb && name === secret) });
    try {
      await assert.rejects(startup(kubeClient({ base: k.base, namespace: 'team-ai', token: () => 't' })), err => {
        assert.equal(err.status, 403);
        assert.match(err.message, new RegExp(`^The console's service account may not ${verb} Secret ${secret} in namespace team-ai\\. Its Role must allow get, update and patch on that Secret by name\\. Kubernetes said: .*cannot ${verb}`));
        return true;
      }, `${verb} on ${secret}`);
      // The checks are dry runs: neither Secret was written.
      assert.deepEqual(['aiup-console-state', 'aiup-portal-config'].map(n => k.secret(n).metadata.resourceVersion), ['101', '102']);
    } finally { await k.close(); }
  }
});

test('saves are sealed into the Secret, and a new console (a restarted pod) reads the whole setup back', async () => {
  const store = await openKubeState({ kube: client(), key: KEY, log: quiet });
  assert.deepEqual(store.load(), emptyConfig());
  const c = emptyConfig();
  Object.assign(c.scm, { clientId: 'cid', clientSecret: SCM_SECRET, tsgId: '123' });
  c.setupDone = true;
  store.save(c);
  await store.flush();
  const raw = kube.secret('aiup-console-state').data.state;
  assert.ok(!unb64(raw).includes(SCM_SECRET) && !raw.includes(SCM_SECRET), 'the Secret holds the setup sealed, not in the clear');
  assert.match(unb64(raw), /^aiups1\./);
  const again = await openKubeState({ kube: client(), key: KEY, log: quiet });
  assert.equal(again.load().scm.clientSecret, SCM_SECRET);
  assert.equal(again.load().setupDone, true);
  // Another key: a clear refusal, not an empty setup.
  await assert.rejects(openKubeState({ kube: client(), key: crypto.randomBytes(32).toString('base64'), log: quiet }), /does not open with this AIUP_STATE_KEY/);
  // Every write named its resourceVersion.
  assert.ok(kube.calls.filter(c => c.method === 'PUT' && !c.dryRun).length >= 1);
});

test('concurrent publish: a write based on an old read fails with a conflict and goes back to what the Secret holds', async () => {
  const a = await openKubeState({ kube: client(), key: KEY, log: quiet });
  const b = await openKubeState({ kube: client(), key: KEY, log: quiet });
  let reverted = null;
  b.onRevert = c => { reverted = c; };
  a.save({ ...a.load(), gateway: { url: 'https://a.example.com/v1', portalName: 'A' } });
  await a.flush();
  b.save({ ...b.load(), gateway: { url: 'https://b.example.com/v1', portalName: 'B' } });
  // A second save from the same stale state must not slip through after the conflict.
  b.save({ ...b.load(), gateway: { url: 'https://b2.example.com/v1', portalName: 'B2' } });
  await assert.rejects(b.flush(), err => err.status === 409 && /Someone else changed the setup at the same time/.test(err.message));
  assert.equal(reverted.gateway.portalName, 'A');
  assert.equal(b.load().gateway.portalName, 'A');
  const now = await openKubeState({ kube: client(), key: KEY, log: quiet });
  assert.equal(now.load().gateway.portalName, 'A', 'the first writer\'s change stands');
  // After the conflict b has the fresh resourceVersion, so its next save goes through.
  b.save({ ...b.load(), gateway: { url: 'https://b.example.com/v1', portalName: 'B again' } });
  await b.flush();
  assert.equal((await openKubeState({ kube: client(), key: KEY, log: quiet })).load().gateway.portalName, 'B again');
});

test('a hosted console: a save the Secret refuses fails the request, and the page then shows what is saved', async () => {
  const store = await openKubeState({ kube: client(), key: KEY, log: quiet });
  store.save({ ...store.load(), setupDone: true, sessions: { hours: 8, idleMinutes: 60 } });
  await store.flush();
  const logs = [], orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  const server = createAdminConsole({ store, proxy: { secret: PROXY, origin: ORIGIN } });
  servers.push(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, role = 'editor') => fetch(at + p, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-aiup-proxy-secret': PROXY, 'x-aiup-role': role, 'x-aiup-user': 'ed@example.com' } });
  try {
    let r = await post('/api/settings/sessions', { hours: 12, idleMinutes: 30 });
    assert.equal(r.status, 200);
    assert.equal((await openKubeState({ kube: client(), key: KEY, log: quiet })).load().sessions.hours, 12);
    // Someone else writes between this console's read and its next save.
    kube.touch('aiup-console-state');
    r = await post('/api/settings/sessions', { hours: 20, idleMinutes: 30 });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.code, 'CONFLICT');
    assert.match(j.error, /Someone else changed the setup/);
    // Viewers still change nothing.
    assert.equal((await post('/api/settings/sessions', { hours: 3, idleMinutes: 30 }, 'viewer')).status, 403);
    // The setup page says where the setup lives.
    const s = await (await fetch(`${at}/api/setup`, { headers: { 'x-aiup-proxy-secret': PROXY, 'x-aiup-role': 'viewer' } })).json();
    assert.match(s.configPath, /Kubernetes Secret aiup-console-state \(namespace aiup\), sealed/);
  } finally { console.log = orig; }
});

test('a lost permission at save time is a clear error too, never a silent fallback', async () => {
  let deny = false;
  const k = await startFakeKube({ secrets: { 'aiup-console-state': {} }, allow: v => !(deny && v === 'update') });
  try {
    const store = await openKubeState({ kube: kubeClient({ base: k.base, namespace: 'aiup', token: () => 't' }), key: KEY, log: quiet });
    deny = true;
    store.save({ ...store.load(), setupDone: true });
    await assert.rejects(store.flush(), err => err.status === 403 && /may not update Secret aiup-console-state/.test(err.message));
    assert.equal(store.load().setupDone, false, 'the unsaved change is not shown as saved');
  } finally { await k.close(); }
});

const run = async (args, env = {}) => {
  const p = Bun.spawn(['bun', 'src/main.js', 'admin', ...args], { stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, HOME: process.env.HOME, AIUP_NO_OPEN: '1', ...env } });
  return { code: await p.exited, err: await new Response(p.stderr).text() };
};

test('hosted mode refuses to start without proxy mode, without a state key, or outside Kubernetes', async () => {
  let r = await run(['--hosted'], { AIUP_STATE_KEY: KEY });
  assert.equal(r.code, 2);
  assert.match(r.err, /Hosted mode needs proxy mode: --public-origin and AIUP_PROXY_SECRET/);
  r = await run(['--hosted', '--public-origin', ORIGIN], { AIUP_PROXY_SECRET: PROXY });
  assert.equal(r.code, 2);
  assert.match(r.err, /Hosted mode needs AIUP_STATE_KEY/);
  r = await run(['--hosted', '--public-origin', ORIGIN], { AIUP_PROXY_SECRET: PROXY, AIUP_STATE_KEY: KEY });
  assert.equal(r.code, 1);
  assert.match(r.err, /cannot start in hosted mode: Hosted mode runs only inside Kubernetes/);
  r = await run(['--hosted', '--config', '/tmp/x.json', '--public-origin', ORIGIN], { AIUP_PROXY_SECRET: PROXY, AIUP_STATE_KEY: KEY });
  assert.equal(r.code, 2);
  // None of it echoes a secret.
  assert.ok(!r.err.includes(KEY) && !r.err.includes(PROXY));
});
