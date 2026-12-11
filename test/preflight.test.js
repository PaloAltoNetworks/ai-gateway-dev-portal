// ai-user-portal preflight: before anything is applied, it predicts which hosted install file the current identity may
// apply, names each missing permission by verb and kind, and changes nothing. A deploy identity with only workload
// permissions (Kubernetes' edit role, GKE's container.developer) gets 3: the install file, not the permissions file.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeKube } from '../dev/fake-kube.js';
import { preflight, requirements, installObjects, report, describe } from '../src/cluster/preflight.js';

const NS = 'team-ai';
const RBAC = 'rbac.authorization.k8s.io';
const objects = installObjects();

// Stand-ins for the identities in the feedback. allow(attrs) -> boolean, as a SelfSubjectAccessReview answers.
const admin = () => true;
// Kubernetes' edit ClusterRole: every workload kind, Secrets included, but no Roles or RoleBindings, no escalate or bind.
const edit = a => a.group !== RBAC;
const editNoSecretCreate = a => edit(a) && !(a.resource === 'secrets' && a.verb === 'create');
// A platform admin who manages RBAC but holds none of what the Roles grant.
const rbacOnly = (withEscalate) => a => a.group === RBAC && (withEscalate || !['escalate', 'bind'].includes(a.verb));
const asked = [];
const can = allow => async a => { asked.push(a); return allow(a); };

test('the install file needs get, create and patch on each of its kinds, and nothing on RBAC', () => {
  const reqs = requirements(objects.app, NS).map(r => describe(r.need));
  for (const want of ['create secrets', 'patch secrets/aiup-console-state', 'get deployments.apps/aiup-console', 'create deployments.apps',
    'create serviceaccounts', 'create configmaps', 'create services', 'create networkpolicies.networking.k8s.io']) assert.ok(reqs.includes(want), want);
  assert.ok(!reqs.some(r => r.includes(RBAC)));
  assert.ok(requirements(objects.app, NS).every(r => r.need.namespace === NS && !r.unless));
});

test('the permissions file needs Roles and RoleBindings, and to hold what they grant or escalate and bind', () => {
  const reqs = requirements(objects.rbac, NS);
  const text = reqs.map(r => describe(r.need) + (r.unless ? ` | ${describe(r.unless)}` : ''));
  for (const want of ['create roles.rbac.authorization.k8s.io', 'create rolebindings.rbac.authorization.k8s.io', 'patch roles.rbac.authorization.k8s.io/aiup-console',
    `update secrets/aiup-console-state | escalate roles.${RBAC}/aiup-console`, `update secrets/aiup-console-state | bind roles.${RBAC}/aiup-console`,
    `update configmaps/aiup-portal-reveals | escalate roles.${RBAC}/aiup-portal-reveals`]) assert.ok(text.includes(want), want);
});

test('an admin may apply both: 0', async () => {
  const r = await preflight({ can: can(admin), namespace: NS });
  assert.equal(r.code, 0);
  assert.deepEqual([r.app.missing, r.rbac.missing], [[], []]);
});

test('Kubernetes edit (or GKE container.developer): the install file only, 3, with the missing RBAC verbs named', async () => {
  const r = await preflight({ can: can(edit), namespace: NS });
  assert.equal(r.code, 3);
  assert.deepEqual(r.app.missing, []);
  assert.ok(r.rbac.missing.includes('create roles.rbac.authorization.k8s.io'));
  assert.ok(r.rbac.missing.includes('create rolebindings.rbac.authorization.k8s.io'));
  const out = report(r, { namespace: NS, who: { context: 'ci', cluster: 'prod' } });
  assert.match(out, /ai-user-portal-hosted\.yaml: can apply/);
  assert.match(out, /ai-user-portal-rbac\.yaml: cannot apply\. Missing:\n {2}get roles/);
  assert.match(out, /Hand ai-user-portal-rbac\.yaml to whoever owns RBAC/);
  assert.match(out, /namespace team-ai, as context ci \(cluster prod\)\. Nothing was changed\./);
});

test('without create on Secrets: not even the install file, 1, and it says which', async () => {
  const r = await preflight({ can: can(editNoSecretCreate), namespace: NS });
  assert.equal(r.code, 1);
  assert.deepEqual(r.app.missing, ['create secrets']);
  assert.match(report(r, { namespace: NS, who: { context: 'c', cluster: 'k' } }), /cannot apply ai-user-portal-hosted\.yaml/);
});

test('a Role that grants what its creator lacks needs escalate, and its binding needs bind', async () => {
  const without = await preflight({ can: can(rbacOnly(false)), namespace: NS });
  assert.equal(without.code, 1);
  assert.ok(without.rbac.missing.includes(`update secrets/aiup-console-state (or escalate roles.${RBAC}/aiup-console)`));
  assert.ok(without.rbac.missing.includes(`update secrets/aiup-console-state (or bind roles.${RBAC}/aiup-console)`));
  const withIt = await preflight({ can: can(rbacOnly(true)), namespace: NS });
  assert.deepEqual(withIt.rbac.missing, []);
});

test('every question is about the namespace given', async () => {
  asked.length = 0;
  await preflight({ can: can(admin), namespace: 'other-ns' });
  assert.ok(asked.length > 10);
  assert.ok(asked.every(a => a.namespace === 'other-ns'));
});

// End to end: the binary's command against a stand-in cluster, through a kubeconfig.
let kube, dir, kubeconfig;
const TOKEN = `tok-${crypto.randomBytes(12).toString('hex')}`;
before(async () => {
  kube = await startFakeKube({ namespace: NS, token: TOKEN, allow: (verb, ns, name, resource, group) => edit({ verb, namespace: ns, name, resource, group }) });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-preflight-'));
  kubeconfig = path.join(dir, 'config');
  fs.writeFileSync(kubeconfig, `apiVersion: v1
kind: Config
current-context: ci
clusters: [{ name: dev, cluster: { server: "${kube.base}" } }]
users: [{ name: deployer, user: { token: "${TOKEN}" } }]
contexts:
  - { name: ci, context: { cluster: dev, user: deployer } }
`);
});
after(() => { kube?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const run = async args => {
  const p = Bun.spawn(['bun', path.resolve(import.meta.dir, '../src/main.js'), 'preflight', ...args], { env: { ...process.env, KUBECONFIG: kubeconfig }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = [await new Response(p.stdout).text(), await new Response(p.stderr).text()];
  return { code: await p.exited, out, err };
};

test('ai-user-portal preflight: exits 3 for an edit identity, only asks, and prints no credential', async () => {
  const before = kube.calls.length;
  const r = await run(['--namespace', NS]);
  assert.equal(r.code, 3, r.err);
  assert.match(r.out, /ai-user-portal-hosted\.yaml: can apply/);
  assert.match(r.out, /create roles\.rbac\.authorization\.k8s\.io/);
  assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN));
  const calls = kube.calls.slice(before);
  assert.ok(calls.length > 0);
  assert.ok(calls.every(c => c.method === 'POST' && c.path === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews'), 'nothing read, nothing changed');
});

test('ai-user-portal preflight: a bad namespace or an unknown context is 2', async () => {
  assert.equal((await run(['--namespace', 'Not_A_Name'])).code, 2);
  const r = await run(['--context', 'nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /Preflight could not run: Your kubeconfig has no context named nope/);
});
