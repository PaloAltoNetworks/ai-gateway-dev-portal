// The hosted install (deploy/hosted.yaml) holds the brief's security properties, so an edit cannot quietly widen them:
// the console may get, update and patch two Secrets by name and nothing else; the portal mounts its Secret read-only
// as a whole volume; the images are pinned by digest at release; nothing is cluster-wide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_SECRET } from '../console-state.js';
import { PORTAL_SECRET, PORTAL_KEY } from '../kube.js';

const root = path.resolve(import.meta.dir, '..');
const docs = Bun.YAML.parse(fs.readFileSync(path.join(root, 'deploy/hosted.yaml'), 'utf8'));
const all = kind => docs.filter(d => d.kind === kind);
const one = (kind, name) => docs.find(d => d.kind === kind && d.metadata.name === name) || assert.fail(`${kind} ${name} is missing`);

test('nothing cluster-wide, and everything in one namespace', () => {
  const kinds = new Set(docs.map(d => d.kind));
  for (const k of ['ClusterRole', 'ClusterRoleBinding', 'CustomResourceDefinition', 'PersistentVolume', 'StorageClass']) assert.ok(!kinds.has(k), k);
  for (const d of docs.filter(d => d.kind !== 'Namespace')) assert.equal(d.metadata.namespace, 'ai-user-portal', `${d.kind} ${d.metadata.name}`);
});

test('the console\'s Role: get, update and patch on its two Secrets by name, and nothing else', () => {
  const role = one('Role', 'aiup-console');
  assert.deepEqual(role.rules, [{ apiGroups: [''], resources: ['secrets'], resourceNames: [STATE_SECRET, PORTAL_SECRET], verbs: ['get', 'update', 'patch'] }]);
  const binding = one('RoleBinding', 'aiup-console');
  assert.deepEqual(binding.subjects, [{ kind: 'ServiceAccount', name: 'aiup-console', namespace: 'ai-user-portal' }]);
  assert.deepEqual(binding.roleRef, { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'aiup-console' });
  // No Role anywhere gives create, delete, list, watch, or a wildcard.
  for (const r of all('Role')) for (const rule of r.rules) {
    assert.ok(rule.resourceNames?.length, `${r.metadata.name} names its resources`);
    for (const v of rule.verbs) assert.ok(['get', 'update', 'patch'].includes(v), `${r.metadata.name}: ${v}`);
    assert.ok(!rule.resources.includes('*') && !rule.apiGroups.includes('*'));
  }
  // The portal's account gets only the Show key ConfigMap, as before.
  assert.deepEqual(one('Role', 'aiup-portal-reveals').rules, [{ apiGroups: [''], resources: ['configmaps'], resourceNames: ['aiup-portal-reveals'], verbs: ['get', 'update'] }]);
  assert.equal(one('RoleBinding', 'aiup-portal-reveals').subjects[0].name, 'aiup-portal');
});

test('both Secrets are created empty, so the console never needs create', () => {
  for (const name of [STATE_SECRET, PORTAL_SECRET]) {
    const s = one('Secret', name);
    assert.equal(s.data, undefined);
    assert.equal(s.stringData, undefined);
  }
  assert.ok(!docs.some(d => d.kind === 'Secret' && d.metadata.name === 'aiup-console-env'), 'the console\'s keys are made in the terminal, never shipped');
});

test('two Deployments, two service accounts, images pinned by digest at release', () => {
  const con = one('Deployment', 'aiup-console').spec.template.spec, por = one('Deployment', 'aiup-portal').spec.template.spec;
  assert.equal(con.serviceAccountName, 'aiup-console');
  assert.equal(por.serviceAccountName, 'aiup-portal');
  for (const s of [con, por]) {
    assert.equal(s.containers.length, 1);
    assert.equal(s.containers[0].image, 'ghcr.io/paloaltonetworks/ai-user-portal@IMAGE_DIGEST');
    assert.equal(s.securityContext.runAsNonRoot, true);
    assert.equal(s.containers[0].securityContext.readOnlyRootFilesystem, true);
    assert.equal(s.containers[0].securityContext.allowPrivilegeEscalation, false);
  }
  const release = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.ok(release.includes('sed "s|@IMAGE_DIGEST|:$VERSION@$DIGEST|g" deploy/hosted.yaml > dist/ai-user-portal-hosted.yaml'));
  assert.ok(release.includes('digest: ${{ steps.build.outputs.digest }}'));
});

test('the console runs hosted behind the proxy, with its keys from a Secret and the portal\'s in-cluster address', () => {
  const c = one('Deployment', 'aiup-console');
  const ctr = c.spec.template.spec.containers[0];
  assert.equal(c.spec.replicas, 1);
  assert.equal(c.spec.strategy.type, 'Recreate');
  assert.deepEqual(ctr.args.slice(0, 2), ['admin', '--hosted']);
  assert.ok(ctr.args.includes('--public-origin'));
  assert.ok(ctr.envFrom.some(e => e.secretRef?.name === 'aiup-console-env'));
  const svc = ctr.env.find(e => e.name === 'AIUP_PORTAL_SERVICE_URL').value;
  assert.equal(svc, `http://${one('Service', 'aiup-portal').metadata.name}`);
  const np = one('NetworkPolicy', 'aiup-console');
  assert.deepEqual(np.spec.podSelector.matchLabels, { app: 'aiup-console' });
  assert.deepEqual(np.spec.ingress[0].from[0].podSelector.matchLabels, { 'ai-user-portal/proxy': 'true' });
});

test('the portal mounts its settings Secret read-only as a whole volume, and reads it with --config-file', () => {
  const s = one('Deployment', 'aiup-portal').spec.template.spec, ctr = s.containers[0];
  const vol = s.volumes.find(v => v.secret?.secretName === PORTAL_SECRET);
  const mount = ctr.volumeMounts.find(m => m.name === vol.name);
  assert.equal(mount.readOnly, true);
  assert.equal(mount.subPath, undefined, 'a subPath mount never updates');
  assert.equal(ctr.env.find(e => e.name === 'AIUP_CONFIG_FILE').value, `${mount.mountPath}/${PORTAL_KEY}`);
  assert.equal(ctr.env.find(e => e.name === 'REVEAL_STORE').value, 'kubernetes');
  assert.equal(s.securityContext.fsGroup, s.securityContext.runAsGroup, 'the settings files are readable by the portal\'s group');
  assert.deepEqual(ctr.command, ['ai-user-portal', 'serve']);
  // Ready only once it has settings; alive meanwhile.
  assert.equal(ctr.readinessProbe.httpGet.path, '/healthz');
  assert.ok(ctr.livenessProbe.tcpSocket);
  // The portal's service account is never the console's, and the portal never sees the console's state.
  assert.ok(!JSON.stringify(s).includes(STATE_SECRET) && !JSON.stringify(s).includes('aiup-console-env'));
});

test('the release render pins every image and leaves no placeholder, as release.yml checks it', async () => {
  const digest = `sha256:${'cd'.repeat(32)}`;
  const p = Bun.spawn(['sh', '-c', `sed "s|@IMAGE_DIGEST|:v9.9.9@${digest}|g" deploy/hosted.yaml`], { cwd: root, stdout: 'pipe' });
  const out = await new Response(p.stdout).text();
  assert.equal(await p.exited, 0);
  // The same check release.yml runs on the rendered file.
  const check = Bun.spawn(['sh', '-c', "grep -q '@IMAGE_DIGEST'"], { stdin: new Blob([out]) });
  assert.notEqual(await check.exited, 0, 'release.yml would refuse this file');
  const images = Bun.YAML.parse(out).filter(d => d.kind === 'Deployment').flatMap(d => d.spec.template.spec.containers.map(c => c.image));
  assert.deepEqual(images, Array(2).fill(`ghcr.io/paloaltonetworks/ai-user-portal:v9.9.9@${digest}`));
  const release = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  assert.ok(release.includes("grep -q '@IMAGE_DIGEST' dist/ai-user-portal-hosted.yaml"));
});
