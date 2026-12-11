// Show key opens a value once. Where the portal remembers what it has shown (reveals.js), and that two
// replicas sharing it never both show one value: a file, a Kubernetes ConfigMap, or memory in development.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRevealLog, prune, LATE_MS } from '../src/portal/reveals.js';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createApp } from '../src/portal/server.js';
import { newDeliveryKey, sealForDescription } from '../src/shared/seal.js';

const SECRET = 'test-secret-test-secret-test-secret';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-reveals-'));
const all = { gone: () => false, since: 0 };   // prune nothing
let mock;
const servers = [];
before(async () => { mock = await startMockMgmtPlane(); });
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await mock.close();
});
const listen = async server => { await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server); return `http://127.0.0.1:${server.address().port}`; };

/* ── Choosing the store ── */

test('the store comes from REVEAL_STORE or STATE_DIR; a production portal without one has none', () => {
  assert.equal(createRevealLog({}).kind, 'memory', 'development');
  assert.equal(createRevealLog({ NODE_ENV: 'production' }), null);
  assert.equal(createRevealLog({ NODE_ENV: 'production', REVEAL_STORE: 'memory' }).kind, 'memory');
  assert.equal(createRevealLog({ NODE_ENV: 'production', STATE_DIR: tmp() }).kind, 'file');
  assert.equal(createRevealLog({ NODE_ENV: 'production', STATE_DIRECTORY: tmp() }).kind, 'file', 'systemd StateDirectory=');
  assert.throws(() => createRevealLog({ REVEAL_STORE: 'redis' }), /file, kubernetes or memory/);
  assert.throws(() => createRevealLog({ REVEAL_STORE: 'file' }), /needs STATE_DIR/);
  assert.throws(() => createRevealLog({ REVEAL_STORE: 'kubernetes' }), /only inside Kubernetes/);
  const file = path.join(tmp(), 'not-a-folder');
  fs.writeFileSync(file, '');
  assert.throws(() => createRevealLog({ STATE_DIR: file }), /not a folder the portal can write/);
});

/* ── File ── */

test('the file log claims an entry once, survives a restart, and drops entries gone from their keys', async () => {
  const dir = tmp();
  let t = 1_000_000_000_000;
  const now = () => t;
  const a = createRevealLog({ STATE_DIR: dir }, { now });
  assert.equal(await a.claim('ws-1/k1/s1', all), true);
  assert.equal(await a.claim('ws-1/k1/s1', all), false);
  const results = await Promise.all([a.claim('ws-1/k2/s2', all), a.claim('ws-1/k2/s2', all)]);
  assert.deepEqual(results.sort(), [false, true], 'two claims at once: one wins');
  const b = createRevealLog({ STATE_DIR: dir }, { now });   // after a restart
  assert.equal(await b.claim('ws-1/k1/s1', all), false);
  t += 10 * 60_000;
  const gone = { gone: e => e === 'ws-1/k1/s1', since: t };
  assert.equal(await b.claim('ws-2/k3/s3', gone), true);
  assert.deepEqual([...await b.shown()].sort(), ['ws-1/k1/s1', 'ws-1/k2/s2', 'ws-2/k3/s3'], 'retired, not dropped yet');
  t += 10 * 60_000;
  assert.equal(await b.claim('ws-2/k4/s4', { ...gone, since: t }), true);
  assert.deepEqual([...await b.shown()].sort(), ['ws-1/k2/s2', 'ws-2/k3/s3', 'ws-2/k4/s4']);
  assert.equal(fs.statSync(path.join(dir, 'reveals.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['reveals.json'], 'no temp files left');
});

/* ── Pruning: an entry gone from its key is retired, then dropped once no request still in flight can want it ── */

test('prune keeps an entry written after the keys were read, and keeps a retired one for a while', () => {
  const t = 1_000_000;                                  // seconds
  const goneA = { gone: e => e === 'w/a/1', since: t * 1000 };
  // Written after (or just before, within clock skew of) the read: the read may have missed a rotation. Kept as is.
  assert.deepEqual(prune({ 'w/a/1': t - 30 }, 'w/b/1', goneA, t), { 'w/a/1': t - 30, 'w/b/1': t });
  // Written well before the read and gone from its key: retired.
  assert.deepEqual(prune({ 'w/a/1': t - 600 }, 'w/b/1', goneA, t), { 'w/a/1': { at: t - 600, retired: t }, 'w/b/1': t });
  // Retired: kept while a request that read the keys before the rotation may still claim it, then dropped.
  const retired = { 'w/a/1': { at: t - 600, retired: t } };
  const later = s => ({ ...goneA, since: (t + s) * 1000 });
  assert.ok('w/a/1' in prune(retired, 'w/b/1', later(LATE_MS / 1000), t + LATE_MS / 1000));
  assert.deepEqual(prune(retired, 'w/b/1', later(600), t + 600), { 'w/b/1': t + 600 });
  // An entry still on a key stays, retired or not (a later read may be older than the one that retired it).
  assert.deepEqual(prune(retired, 'w/b/1', { gone: () => false, since: (t + 600) * 1000 }, t + 600), { ...retired, 'w/b/1': t + 600 });
});

test('a rotation between one request reading the keys and claiming does not let the new value be shown again', async () => {
  // spec/Reveals.tla found this order: r1 reads the keys (a carries a1); a is rotated to a2; r2 reads, claims and
  // shows a2; r1 claims a1 and, by its old read, drops a2; r3 would show a2 again.
  let t = 1_000_000_000_000;
  const log = createRevealLog({}, { now: () => t });
  const r1Read = t;
  t += 1_000;
  assert.equal(await log.claim('w/a/2', { gone: e => e !== 'w/a/2', since: t }), true);
  t += 1_000;
  assert.equal(await log.claim('w/a/1', { gone: e => e !== 'w/a/1', since: r1Read }), true);
  assert.equal(await log.claim('w/a/2', { gone: e => e !== 'w/a/2', since: t }), false, 'a2 shown once');
});

/* ── Kubernetes: a stand-in API server that keeps one ConfigMap and checks resourceVersion like the real one ── */

function fakeKube({ deny = false } = {}) {
  const state = { cm: { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'ai-user-portal-reveals', namespace: 'aiup', resourceVersion: '1' } },
    puts: 0, conflicts: 0, hold: null };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const send = (status, j) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (req.headers.authorization !== 'Bearer pod-token') return send(401, { message: 'Unauthorized' });
    if (deny) return send(403, { message: 'configmaps "ai-user-portal-reveals" is forbidden' });
    if (req.method === 'GET') return send(200, state.cm);
    if (req.method === 'PUT') {
      if (state.hold) await state.hold;
      const next = JSON.parse(body);
      if (next.metadata?.resourceVersion !== state.cm.metadata.resourceVersion) { state.conflicts++; return send(409, { message: 'the object has been modified' }); }
      state.puts++;
      state.cm = { ...next, metadata: { ...next.metadata, resourceVersion: String(Number(state.cm.metadata.resourceVersion) + 1) } };
      state.onPut?.();
      return send(200, state.cm);
    }
    send(405, {});
  });
  return { state, server };
}
const kubeAt = url => ({ url, token: () => 'pod-token', name: 'aiup/ai-user-portal-reveals' });

test('the ConfigMap log: two replicas claiming one entry at once, one wins and the other reads again', async () => {
  const k = fakeKube();
  const url = await listen(k.server);
  const a = createRevealLog({ REVEAL_STORE: 'kubernetes' }, { kube: kubeAt(url) });
  const b = createRevealLog({ REVEAL_STORE: 'kubernetes' }, { kube: kubeAt(url) });
  // Both read before either writes: the second PUT carries a stale resourceVersion and must lose.
  let release;
  k.state.hold = new Promise(r => { release = r; });
  const both = Promise.all([a.claim('ws-1/k1/s1', all), b.claim('ws-1/k1/s1', all)]);
  await new Promise(r => setTimeout(r, 50));
  k.state.hold = null;
  release();
  assert.deepEqual((await both).sort(), [false, true]);
  assert.equal(k.state.puts, 1);
  assert.equal(k.state.conflicts, 1);
  assert.ok(JSON.parse(k.state.cm.data['reveals.json'])['ws-1/k1/s1'] > 0);
  assert.deepEqual([...await b.shown()], ['ws-1/k1/s1']);
  await a.check();
});

test('a portal whose ConfigMap is out of reach shows nothing, says why, and reports it in /healthz', async () => {
  const k = fakeKube({ deny: true });
  const url = await listen(k.server);
  const app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET,
    DEV_LOGIN_EMAIL: 'ana.lee@example.com', REVEAL_STORE: 'kubernetes', KEY_DELIVERY_KEY: newDeliveryKey() }, { kube: kubeAt(url) });
  const base = await listen(app);
  const errors = [];
  const realError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try { await app.warm(); } finally { console.error = realError; }
  assert.equal((await (await fetch(`${base}/healthz`)).json()).reveals, 'unavailable');
  assert.ok(errors.some(e => /Show key is off until this is fixed: .*403/.test(e)), errors.join('\n'));
});

/* ── End to end on two replicas sharing a ConfigMap ── */

test('two replicas on one ConfigMap show a key once between them', async () => {
  const k = fakeKube();
  const url = await listen(k.server);
  const key = newDeliveryKey();
  const ws = mock.state.workspaces.find(w => w.id === 'ws-data');
  const sealed = { ...mock.state.keys.find(x => x.id === 'k7d8'), id: 'kseal1', name: 'sealed', user_id: 'u-diane',
    description: sealForDescription('sk-once-' + 'y'.repeat(20), key, { workspaceId: ws.id, userId: 'u-diane' }) };
  mock.state.keys.push(sealed);
  try {
    const replica = async () => {
      const app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET,
        DEV_LOGIN_EMAIL: 'diane.kowalski@example.com', REVEAL_STORE: 'kubernetes', KEY_DELIVERY_KEY: key }, { kube: kubeAt(url) });
      const at = await listen(app);
      const cookie = (await fetch(`${at}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
      return () => fetch(`${at}/api/w/ws-data/keys/kseal1/reveal`, { method: 'POST', headers: { cookie, origin: 'http://localhost:3000' } });
    };
    const [one, two] = await Promise.all([replica(), replica()]);
    const answers = await Promise.all([one(), two()]);
    assert.deepEqual(answers.map(r => r.status).sort(), [200, 410]);
    const won = answers.find(r => r.status === 200);
    assert.equal((await won.json()).secret, 'sk-once-' + 'y'.repeat(20));
  } finally {
    mock.state.keys = mock.state.keys.filter(x => x.id !== 'kseal1');
  }
});

test('a late Show key reads its key again: it shows the value still on the key, and not one rotated away', async () => {
  const k = fakeKube();
  const url = await listen(k.server);
  const key = newDeliveryKey();
  const ws = mock.state.workspaces.find(w => w.id === 'ws-data');
  const sealedFor = v => sealForDescription(v, key, { workspaceId: ws.id, userId: 'u-diane' });
  const sealed = { ...mock.state.keys.find(x => x.id === 'k7d8'), id: 'kseal2', name: 'sealed', user_id: 'u-diane', description: sealedFor('sk-late-' + 'a'.repeat(20)) };
  mock.state.keys.push(sealed);
  try {
    // lateMs -1: every request counts as late.
    const app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET,
      DEV_LOGIN_EMAIL: 'diane.kowalski@example.com', REVEAL_STORE: 'kubernetes', KEY_DELIVERY_KEY: key }, { kube: kubeAt(url), lateMs: -1 });
    const at = await listen(app);
    const cookie = (await fetch(`${at}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const show = () => fetch(`${at}/api/w/ws-data/keys/kseal2/reveal`, { method: 'POST', headers: { cookie, origin: 'http://localhost:3000' } });
    let r = await show();
    assert.equal(r.status, 200);
    assert.equal((await r.json()).secret, 'sk-late-' + 'a'.repeat(20));
    // The key is rotated after this request read it and recorded its claim: the value it read is not shown.
    sealed.description = sealedFor('sk-late-' + 'b'.repeat(20));
    k.state.onPut = () => { sealed.description = sealedFor('sk-late-' + 'c'.repeat(20)); k.state.onPut = null; };
    r = await show();
    assert.deepEqual([r.status, (await r.json()).code], [409, 'ROTATED']);
    r = await show();
    assert.equal((await r.json()).secret, 'sk-late-' + 'c'.repeat(20), 'the new value opens');
  } finally {
    mock.state.keys = mock.state.keys.filter(x => x.id !== 'kseal2');
  }
});

/* ── Production with nowhere to remember ── */

test('a production portal with no store shows no key, and says so in /healthz', async () => {
  const app = createApp({ ...mock.env, NODE_ENV: 'production', GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET,
    PUBLIC_URL: 'https://portal.example.com', OIDC_ISSUER: 'http://127.0.0.1:9', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's',
    KEY_DELIVERY_KEY: newDeliveryKey() });
  const base = await listen(app);
  assert.equal((await (await fetch(`${base}/healthz`)).json()).reveals, null);
  // A session signed the way the portal signs one, for Diane, who holds a key in ws-data.
  const p = Buffer.from(JSON.stringify({ email: 'diane.kowalski@example.com', iss: 'http://127.0.0.1:9', exp: Date.now() + 3_600_000, typ: 'sid' })).toString('base64url');
  const cookie = `sid=${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`;
  const r = await fetch(`${base}/api/w/ws-data/keys/k9e0/reveal`, { method: 'POST', headers: { cookie, origin: 'https://portal.example.com' } });
  assert.deepEqual([r.status, (await r.json()).code], [409, 'REVEALS_OFF']);
  const list = await (await fetch(`${base}/api/w/ws-data/keys`, { headers: { cookie } })).json();
  assert.ok(list.every(k => k.sealed === false));
});
