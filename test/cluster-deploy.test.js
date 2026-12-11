// Deploy to Kubernetes from the admin console on the operator's computer (Mode B): the kubeconfig stays in memory, the
// target is confirmed by name, a dry run shows what changes without values, apply uses one field manager and only
// namespaced kinds, later changes re-apply the Secret only, and no secret or credential reaches an answer or a log.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { startFakeKube } from '../dev/fake-kube.js';
import { unb64 } from '../src/cluster/kube.js';
import { clusterClient, contextsOf, loadKubeconfig } from '../src/cluster/kubeconfig.js';
import { resolveImage } from '../src/cluster/cluster-deploy.js';
import { createConfigRuntime } from '../src/portal/portal-runtime.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig, saveConfig, loadConfig, IMAGE } from '../src/console/config.js';
import { newDeliveryKey } from '../src/shared/seal.js';

const KUBE_TOKEN = `kube-token-${crypto.randomBytes(12).toString('hex')}`;
const SCM_SECRET = `scm-${crypto.randomBytes(16).toString('hex')}`;
const IDP_SECRET = `idp-${crypto.randomBytes(16).toString('hex')}`;
const SESSION = crypto.randomBytes(48).toString('base64url');
const DELIVERY = newDeliveryKey();
const SECRETS = [KUBE_TOKEN, SCM_SECRET, IDP_SECRET, SESSION, DELIVERY];
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const NS = 'team-ai';
const LAUNCH = 'launch-code-0123456789abcdefghij';

let mock, idp, kube, dir, portal, portalUrl, kubelet, kubeconfigPath, consoleAt, auth;
const servers = [], captured = [], bodies = [];
const orig = { log: console.log, error: console.error, warn: console.warn };

before(async () => {
  for (const k of Object.keys(orig)) console[k] = (...a) => captured.push(a.map(x => (x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  mock = await startMockMgmtPlane({ clientSecret: SCM_SECRET });
  idp = await startStubIdp({ clientSecret: IDP_SECRET });
  kube = await startFakeKube({ namespace: NS, namespaces: [NS], token: KUBE_TOKEN });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-cluster-'));
  // The portal the Deployment would run, reading the Secret the kubelet mounts.
  const file = path.join(dir, 'mount', 'config.json');
  fs.mkdirSync(path.dirname(file)); fs.mkdirSync(path.join(dir, 'state'), { mode: 0o700 });
  portal = createConfigRuntime({ file, allowHttp: true, processEnv: { STATE_DIR: path.join(dir, 'state') }, pollMs: 25, log: l => captured.push(l) });
  await new Promise(r => portal.listen(0, '127.0.0.1', r));
  portalUrl = `http://localhost:${portal.address().port}`;
  portal.warm();
  let last = null;
  kubelet = setInterval(() => {
    const v = kube.secret('aiup-portal-config')?.data?.['config.json'];
    if (v && v !== last) { last = v; fs.writeFileSync(`${file}.tmp`, unb64(v)); fs.renameSync(`${file}.tmp`, file); }
  }, 20);
  // The operator's kubeconfig: a context on the fake cluster with a token, and one that signs in with an exec plugin.
  const plugin = path.join(dir, 'plugin.sh');
  fs.writeFileSync(plugin, `#!/bin/sh\necho '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"${KUBE_TOKEN}"}}'\n`, { mode: 0o700 });
  kubeconfigPath = path.join(dir, 'kubeconfig');
  fs.writeFileSync(kubeconfigPath, `apiVersion: v1
kind: Config
current-context: dev
clusters:
  - name: dev-cluster
    cluster: { server: "${kube.base}" }
  - name: shaky
    cluster: { server: "https://k8s.example.com", insecure-skip-tls-verify: true }
users:
  - name: dev-user
    user: { token: "${KUBE_TOKEN}" }
  - name: exec-user
    user:
      exec: { apiVersion: client.authentication.k8s.io/v1, command: "${plugin}" }
  - name: legacy
    user: { auth-provider: { name: gcp } }
contexts:
  - name: dev
    context: { cluster: dev-cluster, user: dev-user, namespace: ${NS} }
  - name: via-exec
    context: { cluster: dev-cluster, user: exec-user }
  - name: shaky
    context: { cluster: shaky, user: dev-user }
  - name: legacy
    context: { cluster: dev-cluster, user: legacy }
`);
  // The console on this computer.
  const configPath = path.join(dir, 'console', 'config.json');
  fs.mkdirSync(path.dirname(configPath), { mode: 0o700 });
  const c = emptyConfig();
  c.endpoints = { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL };
  Object.assign(c.scm, { clientId: mock.env.SCM_CLIENT_ID, clientSecret: SCM_SECRET, tsgId: mock.env.SCM_TSG_ID });
  c.gateway.url = 'https://gateway.example.com/v1';
  Object.assign(c.portal, { publicUrl: portalUrl, sessionSecret: SESSION, deliveryKey: DELIVERY });
  Object.assign(c.sso, { issuer: idp.issuer, clientId: idp.clientId, clientSecret: IDP_SECRET });
  c.steps = { scm: 'x', gateway: 'x', sso: 'x' };
  c.setupDone = true;
  saveConfig(configPath, c);
  const probe = createAdminConsole({ configPath, token: 'x'.repeat(30) });
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  probe.close();
  const server = createAdminConsole({ configPath, port, token: LAUNCH, cluster: { paths: [kubeconfigPath], resolveImage: async () => `${IMAGE}@${DIGEST}` },
    publishOpts: { allowHttp: true, pollMs: 25, waitMs: 8000, agree: 2 } });
  servers.push(server);
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  consoleAt = `http://127.0.0.1:${port}`;
  const s = await (await fetch(`${consoleAt}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: LAUNCH }) })).json();
  auth = { authorization: `Bearer ${s.session}` };
});
after(async () => {
  clearInterval(kubelet);
  for (const s of servers) s.close();
  portal.close();
  await Promise.all([mock.close(), idp.close(), kube.close()]);
  fs.rmSync(dir, { recursive: true, force: true });
  Object.assign(console, orig);
});

const keep = async r => { const t = await r.text(); bodies.push(t); return { status: r.status, body: JSON.parse(t) }; };
const get = p => fetch(consoleAt + p, { headers: auth }).then(keep);
const post = (p, b = {}) => fetch(consoleAt + p, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(keep);
const target = { context: 'dev', namespace: NS, replicas: 2, confirm: { context: 'dev', cluster: 'dev-cluster', namespace: NS } };
async function settle() {
  for (let i = 0; i < 400; i++) { const r = (await get('/api/cluster/run')).body; if (!r.run || r.run.step === 'done') return r; await new Promise(x => setTimeout(x, 25)); }
  throw new Error('deploy did not finish');
}

test('the kubeconfig: contexts listed without credentials, and unsafe ones refused', async () => {
  const kc = loadKubeconfig([kubeconfigPath]);
  const listed = contextsOf(kc);
  assert.deepEqual(listed.find(c => c.name === 'dev'), { name: 'dev', cluster: 'dev-cluster', server: kube.base, namespace: NS, current: true });
  assert.ok(!JSON.stringify(listed).includes(KUBE_TOKEN));
  assert.throws(() => clusterClient(kc, 'shaky'), /skips checking the server's certificate/);
  assert.throws(() => clusterClient(kc, 'legacy'), /auth-provider/);
  assert.throws(() => clusterClient(kc, 'nope'), /no context named nope/);
  // An exec plugin signs in as kubectl would.
  const viaExec = clusterClient(kc, 'via-exec');
  assert.equal(await viaExec.get('Secret', NS, 'missing'), null);
  assert.equal(kube.calls.at(-1).auth, `Bearer ${KUBE_TOKEN}`);
  // Only namespaced kinds the console knows: a Namespace or ClusterRole never leaves this computer.
  const dev = clusterClient(kc, 'dev');
  const before = kube.calls.length;
  for (const kind of ['Namespace', 'ClusterRole', 'ClusterRoleBinding', 'CustomResourceDefinition']) {
    await assert.rejects(dev.apply({ apiVersion: 'v1', kind, metadata: { name: 'x', namespace: NS } }), /only namespaced objects of known kinds/);
  }
  assert.equal(kube.calls.length, before);
  const g = (await get('/api/cluster')).body;
  assert.equal(g.available, true);
  assert.ok(g.contexts.some(c => c.name === 'via-exec'));
});

test('deploying needs the context, cluster and namespace confirmed by name, and plans with a dry run first', async () => {
  let r = await post('/api/cluster/plan', { context: 'dev', namespace: NS });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'CONFIRM_TARGET');
  assert.deepEqual(r.body.target, { context: 'dev', cluster: 'dev-cluster', server: kube.base, namespace: NS });
  r = await post('/api/cluster/plan', { ...target, confirm: { ...target.confirm, cluster: 'prod-cluster' } });
  assert.equal(r.body.code, 'CONFIRM_TARGET');
  const before = kube.calls.length;
  r = await post('/api/cluster/plan', target);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.image, `${IMAGE}@${DIGEST}`);
  assert.deepEqual(r.body.objects.map(o => `${o.kind}/${o.name}:${o.action}`).sort(), ['ConfigMap/aiup-portal-reveals:create', 'Deployment/aiup-portal:create',
    'Ingress/aiup-portal:create', 'Role/aiup-portal-reveals:create', 'RoleBinding/aiup-portal-reveals:create', 'Secret/aiup-portal-config:create',
    'Service/aiup-portal:create', 'ServiceAccount/aiup-portal:create']);
  assert.equal(r.body.objects.find(o => o.kind === 'Secret').settings, 'new');
  // Nothing was written: every apply was a dry run.
  assert.ok(kube.calls.slice(before).filter(c => c.apply).every(c => c.dryRun));
  assert.equal(kube.store.size, 0);
});

test('a missing namespace or permission is a clear message', async () => {
  let r = await post('/api/cluster/plan', { ...target, namespace: 'nowhere', confirm: { ...target.confirm, namespace: 'nowhere' } });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Namespace nowhere does not exist in cluster dev-cluster\. The console creates nothing cluster-wide: create it with kubectl create namespace nowhere/);
  const k = await startFakeKube({ namespace: NS, allow: (verb, ns, name, res) => !(res === 'roles' && verb === 'patch') });
  try {
    const kc = loadKubeconfig([kubeconfigPath]);
    kc.clusters.set('dev-cluster', { server: k.base });
    const { planObjects, portalObjects } = await import('../src/cluster/cluster-deploy.js');
    await assert.rejects(planObjects(clusterClient(kc, 'dev'), portalObjects({ namespace: NS, image: 'i@sha256:x', publicUrl: 'https://portal.example.com', doc: { revision: 1, settings: {} } })),
      /Your kubeconfig's user may not apply Role aiup-portal-reveals in namespace team-ai\. Kubernetes said: .*cannot patch/);
  } finally { await k.close(); }
});

test('apply: the Secret, then the portal\'s objects, with one field manager; the portal starts and passes its checks', async () => {
  const r = await post('/api/cluster/apply', target);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.applied.sort(), ['ConfigMap/aiup-portal-reveals', 'Deployment/aiup-portal', 'Ingress/aiup-portal', 'Role/aiup-portal-reveals',
    'RoleBinding/aiup-portal-reveals', 'Service/aiup-portal', 'ServiceAccount/aiup-portal']);
  const done = await settle();
  assert.equal(done.run.ok, true, JSON.stringify(done.run));
  assert.deepEqual(done.run.checks.map(c => c.name), ['Portal is up', 'Sign-in is wired', 'Keys reach people']);
  for (const c of kube.calls.filter(c => c.apply)) { assert.equal(c.fieldManager, 'ai-user-portal'); assert.equal(c.force, 'true'); }
  const dep = kube.object('deployments', 'aiup-portal');
  assert.equal(dep.spec.template.spec.containers[0].image, `${IMAGE}@${DIGEST}`);
  assert.equal(dep.spec.replicas, 2);
  assert.equal(kube.object('rolebindings', 'aiup-portal-reveals').subjects[0].namespace, NS);
  assert.equal(kube.object('ingresses', 'aiup-portal').spec.rules[0].http.paths[0].backend.service.name, 'aiup-portal');
  assert.ok(!kube.calls.some(c => !c.path.includes(`/namespaces/${NS}/`) && !c.path.includes('/namespaces/nowhere/')), 'nothing outside the namespace');
  // Only names are saved: the kubeconfig never reaches config.json.
  const saved = fs.readFileSync(path.join(dir, 'console', 'config.json'), 'utf8');
  assert.deepEqual(JSON.parse(saved).cluster, { context: 'dev', namespace: NS, replicas: 2, ingressClass: '' });
  assert.ok(!saved.includes(KUBE_TOKEN) && !saved.includes(kube.base));
});

test('a later change re-applies the Secret only', async () => {
  const configPath = path.join(dir, 'console', 'config.json');
  const c = loadConfig(configPath);
  c.gateway.portalName = 'Team AI';
  saveConfig(configPath, c);
  // A console restarted on the changed setup.
  const server = createAdminConsole({ configPath, token: LAUNCH, cluster: { paths: [kubeconfigPath], resolveImage: async () => `${IMAGE}@${DIGEST}` },
    publishOpts: { allowHttp: true, pollMs: 25, waitMs: 8000, agree: 2 } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const at = `http://127.0.0.1:${server.address().port}`;
  const s = await (await fetch(`${at}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: LAUNCH }) })).json();
  const h = { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' };
  const plan = await keep(await fetch(`${at}/api/cluster/plan`, { method: 'POST', headers: h, body: JSON.stringify(target) }));
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const by = Object.fromEntries(plan.body.objects.map(o => [`${o.kind}/${o.name}`, o]));
  assert.equal(by['Secret/aiup-portal-config'].settings, 'changed');
  assert.equal(by['Secret/aiup-portal-config'].action, 'update');
  for (const [k, o] of Object.entries(by)) if (k !== 'Secret/aiup-portal-config') assert.equal(o.action, 'unchanged', k);
  const applied = await keep(await fetch(`${at}/api/cluster/apply`, { method: 'POST', headers: h, body: JSON.stringify(target) }));
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.applied, []);
  for (let i = 0; i < 400; i++) { const v = await (await fetch(`${at}/api/cluster/run`, { headers: h })).json(); if (v.run?.step === 'done') { assert.equal(v.run.ok, true, JSON.stringify(v.run)); break; } await new Promise(x => setTimeout(x, 25)); }
  assert.match(await (await fetch(`${portalUrl}/`)).text(), /<title>Team AI<\/title>/);
});

test('the image is pinned by the registry\'s digest, or nothing is deployed', async () => {
  const ok = async (u, o) => (String(u).includes('/token') ? new Response(JSON.stringify({ token: 't' })) : new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } }));
  assert.equal(await resolveImage('ghcr.io/paloaltonetworks/ai-user-portal:v1.2.3', { fetchImpl: ok }), `ghcr.io/paloaltonetworks/ai-user-portal:v1.2.3@${DIGEST}`);
  const bad = async u => (String(u).includes('/token') ? new Response(JSON.stringify({ token: 't' })) : new Response(null, { status: 404 }));
  await assert.rejects(resolveImage('ghcr.io/paloaltonetworks/ai-user-portal:v1.2.3', { fetchImpl: bad }), /deploys only an image pinned by digest/);
});

test('no secret or kubeconfig credential appears in any answer, log line or the audit log', async () => {
  const audit = fs.readFileSync(path.join(dir, 'console', 'audit.log'), 'utf8');
  assert.match(audit, /"audit":"cluster.apply"/);
  const everything = [...bodies, ...captured, audit].join('\n');
  for (const s of SECRETS) assert.ok(!everything.includes(s), `leaked ${s.slice(0, 5)}…`);
});
