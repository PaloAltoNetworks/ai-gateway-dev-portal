import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import {
  defaultConfigPath, moveOldConfig, emptyConfig, loadConfig, saveConfig, configToEnv, envObject, deployFiles, IMAGE,
  ConfigError, text, httpsUrl, origin, isEmail, envSafe,
} from '../src/console/config.js';
import { createApp } from '../src/portal/server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-config-'));

// A finished setup, as the admin console would save it.
const full = (over = {}) => {
  const c = emptyConfig();
  Object.assign(c.scm, { clientId: 'portal@1000000001.iam.panserviceaccount.com', clientSecret: 'scm-secret', tsgId: '1000000001' });
  Object.assign(c.gateway, { url: 'https://gateway.example.com/v1', portalName: 'Acme AI Portal' });
  Object.assign(c.portal, { publicUrl: 'https://portal.example.com', sessionSecret: 's'.repeat(64) });
  Object.assign(c.sso, { issuer: 'https://login.example.com', clientId: 'portal-app', clientSecret: 'sso"secret\\x' });
  c.directory = { 'ana@example.com': 'u-ana' };
  return Object.assign(c, over);
};
const envMap = cfg => Object.fromEntries(configToEnv(cfg).map(e => [e.name, e]));

test('defaultConfigPath is $AIUP_CONFIG, else ~/.ai-user-portal/config.json', () => {
  assert.equal(defaultConfigPath({ AIUP_CONFIG: '/x/y.json' }), '/x/y.json');
  assert.equal(defaultConfigPath({}), path.join(os.homedir(), '.ai-user-portal', 'config.json'));
});

test('the setup from before the rename moves to ~/.ai-user-portal once, and never over a newer one', () => {
  const home = tmp(), from = path.join(home, '.ai-developer-portal', 'config.json'), to = path.join(home, '.ai-user-portal', 'config.json');
  assert.equal(moveOldConfig(home), null, 'nothing to move');
  saveConfig(from, full({ gateway: { url: 'https://gateway.example.com/v1', portalName: 'AI Developer Portal' } }));
  assert.deepEqual(moveOldConfig(home), { from, to });
  assert.ok(!fs.existsSync(from));
  assert.equal(fs.statSync(to).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(to)).mode & 0o777, 0o700);
  const moved = loadConfig(to);
  assert.equal(moved.scm.clientSecret, 'scm-secret');
  assert.equal(moved.gateway.portalName, 'AI User Portal', 'the old default name follows the new one');
  saveConfig(from, full());
  assert.equal(moveOldConfig(home), null, 'an existing new setup is never replaced');
  assert.ok(fs.existsSync(from));
});

test('a missing config file loads as an empty setup', () => {
  const c = loadConfig(path.join(tmp(), 'none.json'));
  assert.deepEqual(c, emptyConfig());
  assert.equal(c.setupDone, false);
  assert.equal(c.gateway.portalName, 'AI User Portal');
});

test('saveConfig writes a 0600 file in a 0700 directory, and tightens a file that was looser', () => {
  const dir = path.join(tmp(), 'nested');
  const file = path.join(dir, 'config.json');
  saveConfig(file, full());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(loadConfig(file), full());
  fs.chmodSync(file, 0o644);
  saveConfig(file, full({ setupDone: true }));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(loadConfig(file).setupDone, true);
  assert.deepEqual(fs.readdirSync(dir), ['config.json'], 'no temp files left behind');
});

test('saveConfig refuses a folder others can write to, and never writes into a planted temp file or symlink', () => {
  const shared = tmp();
  fs.chmodSync(shared, 0o777);
  assert.throws(() => saveConfig(path.join(shared, 'config.json'), full()), /Other users can write to the config folder/);
  assert.deepEqual(fs.readdirSync(shared), []);
  // A file someone else put where the temp file could go stays untouched: the temp name is random and created with O_EXCL.
  const dir = tmp();
  const bait = path.join(tmp(), 'bait');
  fs.writeFileSync(bait, 'bait');
  for (let i = 0; i < 20; i++) fs.symlinkSync(bait, path.join(dir, `.config.json.${process.pid}.${Date.now() + i}.tmp`));
  saveConfig(path.join(dir, 'config.json'), full());
  assert.equal(fs.readFileSync(bait, 'utf8'), 'bait');
  assert.equal(loadConfig(path.join(dir, 'config.json')).scm.clientSecret, 'scm-secret');
});

test('loadConfig fills sections missing from an older file and refuses a broken one', () => {
  const file = path.join(tmp(), 'c.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, scm: { clientId: 'a' } }));
  const c = loadConfig(file);
  assert.equal(c.scm.clientId, 'a');
  assert.equal(c.scm.clientSecret, '');
  assert.equal(c.sso.emailClaim, 'email');
  // The Workspace access step of earlier versions is dropped on load: people see the workspaces they are in.
  fs.writeFileSync(file, JSON.stringify({ version: 1, sso: { groupsClaim: 'roles' }, access: { mode: 'groups', workspaceGroups: { a: ['b'] } }, steps: { scm: 'x', access: 'y' } }));
  const old = loadConfig(file);
  assert.deepEqual(['access' in old, 'groupsClaim' in old.sso, old.steps], [false, false, { scm: 'x' }]);
  fs.writeFileSync(file, '{nope');
  assert.throws(() => loadConfig(file), /not valid JSON/);
});

test('configToEnv lists the user portal variables in order, secrets marked', () => {
  const env = configToEnv(full());
  assert.deepEqual(env.map(e => e.name), ['SCM_CLIENT_ID', 'SCM_CLIENT_SECRET', 'SCM_TSG_ID', 'GATEWAY_URL', 'PORTAL_NAME', 'PUBLIC_URL',
    'SESSION_SECRET', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'USER_DIRECTORY', 'NODE_ENV']);
  assert.deepEqual(env.filter(e => e.secret).map(e => e.name), ['SCM_CLIENT_SECRET', 'SESSION_SECRET', 'OIDC_CLIENT_SECRET']);
  const m = envMap(full());
  assert.equal(m.USER_DIRECTORY.value, '{"ana@example.com":"u-ana"}');
  assert.equal(m.NODE_ENV.value, 'production');
});

test('configToEnv leaves out what is not needed and adds endpoint overrides only when set', () => {
  const c = full({ directory: {} });
  let m = envMap(c);
  assert.ok(!m.USER_DIRECTORY && !m.OIDC_EMAIL_CLAIM && !m.SCM_AUTH_URL && !m.AIGW_API_BASE_URL && !m.WORKSPACE_API_URL);
  c.sso.emailClaim = 'preferred_username';
  assert.equal(envMap(c).OIDC_EMAIL_CLAIM.value, 'preferred_username');
  c.endpoints = { authUrl: 'http://localhost:1/oauth2/access_token', controlUrl: 'http://localhost:1/ai_gw', workspaceUrl: 'http://localhost:1/ws' };
  m = envMap(c);
  assert.deepEqual([m.SCM_AUTH_URL.value, m.AIGW_API_BASE_URL.value, m.WORKSPACE_API_URL.value], Object.values(c.endpoints));
});

test('createApp(envObject(cfg)) starts the user portal', async () => {
  const server = createApp(envObject(full()));
  await new Promise(r => server.listen(0, r));
  try {
    const r = await fetch(`http://localhost:${server.address().port}/healthz`);
    assert.equal((await r.json()).app, 'user-portal');
  } finally { server.close(); }
});

test('docker: portal.env takes values literally, with no quotes, and the docker run command', () => {
  const { files, commands } = deployFiles(full(), 'docker');
  assert.deepEqual(files.map(f => [f.name, f.secret]), [['portal.env', true]]);
  const lines = files[0].content.split('\n').filter(l => l && !l.startsWith('#'));
  assert.ok(lines.includes('OIDC_CLIENT_SECRET=sso"secret\\x'));
  assert.ok(lines.includes('USER_DIRECTORY={"ana@example.com":"u-ana"}'));
  assert.ok(lines.every(l => /^[A-Z_]+=/.test(l) && !/^[A-Z_]+='/.test(l)));
  assert.equal(commands[0].command, `docker run -d --name ai-user-portal --restart unless-stopped -p 3000:3000 --env-file portal.env -v ai-user-portal:/var/lib/ai-user-portal -e STATE_DIR=/var/lib/ai-user-portal ${IMAGE}`);
});

test('linux: portal.env single-quotes every value, plus a hardened systemd unit and install commands', () => {
  const { files, commands } = deployFiles(full(), 'linux');
  const env = files.find(f => f.name === 'portal.env');
  const lines = env.content.split('\n').filter(l => l && !l.startsWith('#'));
  assert.ok(lines.every(l => /^[A-Z_]+='[^']*'$/.test(l)), lines.join('\n'));
  assert.ok(lines.includes(`OIDC_CLIENT_SECRET='sso"secret\\x'`));
  const unit = files.find(f => f.name === 'ai-user-portal.service');
  assert.equal(unit.secret, false);
  for (const s of ['EnvironmentFile=/etc/ai-user-portal/portal.env', 'ExecStart=/usr/local/bin/ai-user-portal', 'DynamicUser=yes',
    'Restart=on-failure', 'Environment=PORT=3000', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'StateDirectory=ai-user-portal']) {
    assert.ok(unit.content.includes(s), s);
  }
  const all = commands.map(c => c.command).join('\n');
  for (const s of [`releases/download/v${pkg.version}/ai-user-portal-linux-x64`, `releases/download/v${pkg.version}/ai-user-portal-linux-arm64`,
    `releases/download/v${pkg.version}/SHA256SUMS`, "grep ' ai-user-portal-linux-x64$' SHA256SUMS | sha256sum -c - &&",
    'sudo install -m 755 ai-user-portal-linux-x64 /usr/local/bin/ai-user-portal',
    'sudo install -d -m 700 /etc/ai-user-portal && sudo install -m 600 portal.env /etc/ai-user-portal/portal.env',
    'systemctl enable --now ai-user-portal']) {
    assert.ok(all.includes(s), s);
  }
  // Written in place, a running binary fails with ETXTBSY; and secrets must never be copied in world-readable first.
  assert.ok(!all.includes('curl -fsSL -o /usr/local/bin') && !all.includes('cp portal.env'));
});

test('the env files refuse values with a single quote or a line break', () => {
  for (const bad of ["it's", 'a\nb', 'a\rb']) {
    const c = full(); c.sso.clientSecret = bad;
    assert.throws(() => deployFiles(c, 'linux'), ConfigError);
    assert.throws(() => deployFiles(c, 'docker'), ConfigError);
  }
});

test('kubernetes: one file with Namespace, Secret (JSON-escaped), the reveals ConfigMap and its Role, hardened Deployment, Service and Ingress', () => {
  const { files, commands } = deployFiles(full(), 'kubernetes', { replicas: 3 });
  assert.deepEqual(files.map(f => [f.name, f.secret]), [['portal.yaml', true]]);
  const y = files[0].content;
  const docs = y.split('\n---\n');
  assert.deepEqual(docs.map(d => d.match(/^kind: (\w+)$/m)?.[1]), ['Namespace', 'Secret', 'ConfigMap', 'ServiceAccount', 'Role', 'RoleBinding', 'Deployment', 'Service', 'Ingress']);
  // The portal may get and update its one ConfigMap and nothing else; the manifest leaves its data alone.
  const [cm, , role] = docs.slice(2, 5);
  assert.ok(cm.includes('name: ai-user-portal-reveals') && !/^data:/m.test(cm));
  assert.ok(role.includes('resources: ["configmaps"]') && role.includes('resourceNames: ["ai-user-portal-reveals"]') && role.includes('verbs: ["get", "update"]'));
  assert.ok(!/create|delete|list|watch|patch|\*/.test(role.split('rules:')[1]));
  assert.ok(y.includes('  OIDC_CLIENT_SECRET: "sso\\"secret\\\\x"'), 'Secret values are JSON strings');
  assert.ok(y.includes('  USER_DIRECTORY: "{\\"ana@example.com\\":\\"u-ana\\"}"'));
  for (const line of docs[1].split('stringData:\n')[1].trimEnd().split('\n')) assert.match(line, /^ {2}[A-Z_]+: ".*"$/);
  for (const s of ['replicas: 3', `image: ${IMAGE}`, 'runAsNonRoot: true', 'runAsUser: 10001', 'readOnlyRootFilesystem: true',
    'allowPrivilegeEscalation: false', 'drop: ["ALL"]', 'cpu: 100m', 'memory: 128Mi', 'cpu: 500m', 'memory: 256Mi',
    'serviceAccountName: ai-user-portal', 'name: REVEAL_STORE\n              value: kubernetes',
    'readinessProbe:', 'livenessProbe:', 'path: /healthz', 'containerPort: 3000', 'secretRef:', 'targetPort: 3000', 'port: 80',
    'type: ClusterIP', 'secretName: ai-user-portal-tls', 'host: "portal.example.com"', '- "portal.example.com"',
    'seccompProfile:\n          type: RuntimeDefault', '# ingressClassName: nginx', 'ingressclass.kubernetes.io/is-default-class']) {
    assert.ok(y.includes(s), s);
  }
  // An IP address or localhost cannot be an Ingress host: the Ingress then has neither host nor TLS.
  for (const publicUrl of ['https://10.20.30.40', 'https://[2001:db8::1]', 'http://localhost:3000']) {
    const ing = deployFiles(full({ portal: { publicUrl, sessionSecret: 's'.repeat(64) } }), 'kubernetes').files[0].content.split('\n---\n')[8];
    assert.ok(!/^\s+(- )?host:/m.test(ing) && !ing.includes('tls:') && ing.includes('    - http:'), ing);
  }
  assert.ok(deployFiles(full(), 'kubernetes').files[0].content.includes('replicas: 2'), 'two replicas by default');
  assert.throws(() => deployFiles(full(), 'kubernetes', { replicas: 0 }), ConfigError);
  assert.deepEqual(commands.map(c => c.command), ['kubectl apply -f portal.yaml', 'kubectl -n ai-user-portal rollout status deploy/ai-user-portal']);
});

test('scale: an autoscaling/v2 HPA with the chosen bounds and CPU target, and a PodDisruptionBudget', () => {
  const { files, commands } = deployFiles(full(), 'scale', { min: 3, max: 9, cpu: 60 });
  const hpa = files.find(f => f.name === 'hpa.yaml').content, pdb = files.find(f => f.name === 'pdb.yaml').content;
  for (const s of ['apiVersion: autoscaling/v2', 'kind: HorizontalPodAutoscaler', 'kind: Deployment', 'name: ai-user-portal',
    'minReplicas: 3', 'maxReplicas: 9', 'averageUtilization: 60', 'name: cpu']) assert.ok(hpa.includes(s), s);
  assert.ok(pdb.includes('kind: PodDisruptionBudget') && pdb.includes('minAvailable: 1'));
  assert.ok(files.every(f => !f.secret) && !hpa.includes('scm-secret'));
  assert.equal(commands[0].command, 'kubectl apply -f hpa.yaml -f pdb.yaml');
  const d = deployFiles(full(), 'scale').files[0].content;
  assert.ok(d.includes('minReplicas: 2') && d.includes('maxReplicas: 6') && d.includes('averageUtilization: 70'));
  assert.throws(() => deployFiles(full(), 'scale', { min: 5, max: 2 }), /at least the minimum/);
  assert.throws(() => deployFiles(full(), 'scale', { cpu: 'lots' }), ConfigError);
  assert.throws(() => deployFiles(full(), 'nomad'), ConfigError);
});

test('validation: URLs, origins, emails, group names, and no quotes or line breaks', () => {
  assert.equal(httpsUrl('https://gw.example.com/v1/', 'Gateway URL', 'x'), 'https://gw.example.com/v1');
  assert.equal(httpsUrl('http://localhost:8080/v1', 'Gateway URL', 'x'), 'http://localhost:8080/v1');
  assert.throws(() => httpsUrl('http://gw.example.com', 'Gateway URL', 'x'), /https/);
  assert.throws(() => httpsUrl('gw.example.com', 'Gateway URL', 'x'), /not a URL/);
  assert.throws(() => httpsUrl('https://u:p@gw.example.com', 'Gateway URL', 'x'), /user name/);
  assert.equal(origin('https://Portal.Example.com/', 'Address', 'x'), 'https://portal.example.com');
  for (const bad of ['https://portal.example.com/app', 'https://portal.example.com/?a=1', 'https://portal.example.com/#x']) {
    assert.throws(() => origin(bad, 'Address', 'x'), /without a path/, bad);
  }
  assert.throws(() => text("it's", 'Client ID'), /single quote or a line break/);
  assert.throws(() => text('a\nb', 'Client ID'), /single quote or a line break/);
  assert.throws(() => text('  ', 'Client ID'), /Client ID is required/);
  assert.equal(text('', 'Name', { required: false }), '');
  assert.ok(envSafe('a"b') && !envSafe("a'b"));
  assert.ok(isEmail('ana@example.com') && !isEmail('ana') && !isEmail("o'neil@example.com") && !isEmail('a b@example.com'));
});
