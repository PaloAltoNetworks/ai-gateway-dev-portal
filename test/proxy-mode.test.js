// The admin console behind a proxy that signs people in, such as a website that hosts it: the proxy's secret
// replaces the launch link and the Host check, the proxy says who is an editor, and viewers change nothing and
// see no secret.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { emptyConfig, saveConfig } from '../src/console/config.js';
import { newDeliveryKey } from '../src/shared/seal.js';

const SECRET = 'test-proxy-secret-0123456789abcdef0123456789';
const ORIGIN = 'https://tools.example.com';
// Distinct values, so a test can look for each one in what a viewer gets.
const HELD = {
  session: 'test-session-secret-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  // A quote and a backslash: escaped once in a JSON answer, twice in a deploy file inside one.
  sso: 'test-sso-secret-"bbbb\\bbbbbb',
  decisions: 'test-decisions-key-dddddddd',
  demoAdmin: 'test-kc-admin-password-eeee',
  demoClient: 'test-kc-client-secret-ffff',
};
let mock, dir, configPath, at, port, deliveryKey;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-proxy-'));
  configPath = path.join(dir, 'config.json');
  const c = emptyConfig();
  c.endpoints = { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL };
  Object.assign(c.scm, { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  Object.assign(c.gateway, { url: 'https://gateway.example.com/v1' });
  deliveryKey = newDeliveryKey();
  Object.assign(c.portal, { publicUrl: `${ORIGIN}/portal`, sessionSecret: HELD.session, deliveryKey });
  Object.assign(c.sso, { issuer: 'https://login.example.com', clientId: 'portal-app', clientSecret: HELD.sso });
  Object.assign(c.keyAdmin, { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  Object.assign(c.decisions, { enabled: true, model: '@example/model', apiKey: HELD.decisions });
  Object.assign(c.demo, { adminPassword: HELD.demoAdmin, clientSecret: HELD.demoClient, people: [{ email: 'sarah.chen@example.com', password: 'abcd-efgh-jkmn' }] });
  c.steps = { ...c.steps, scm: '2026-12-10T00:00:00Z', gateway: '2026-12-10T00:00:00Z', sso: '2026-12-10T00:00:00Z' };
  c.setupDone = true;
  saveConfig(configPath, c);
  const server = createAdminConsole({ configPath, token: 'test-unused-launch-code-0123456789abcdef', basePath: '/portal/admin', proxy: { secret: SECRET, origin: ORIGIN } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  port = server.address().port;
  at = `http://127.0.0.1:${port}/portal/admin`;
});
after(async () => {
  for (const s of servers) await new Promise(r => s.close(r));
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const as = (role, user) => ({ 'x-aiup-proxy-secret': SECRET, ...(role && { 'x-aiup-role': role }), ...(user && { 'x-aiup-user': user }) });
const call = async (method, p, { headers = {}, body } = {}) => {
  const r = await fetch(at + p, { method, headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
  return { status: r.status, text, json };
};

test('the proxy secret must be long enough, and the public origin a scheme and host', () => {
  const configPath2 = path.join(dir, 'other.json');
  assert.throws(() => createAdminConsole({ configPath: configPath2, proxy: { secret: 'short', origin: ORIGIN } }), /at least 32/);
  for (const origin of ['tools.example.com', 'https://tools.example.com/portal', 'ftp://tools.example.com']) {
    assert.throws(() => createAdminConsole({ configPath: configPath2, proxy: { secret: SECRET, origin } }), /scheme and host/, origin);
  }
});

test('without the proxy secret, nothing answers but /healthz, whatever the Host', async () => {
  for (const headers of [{}, { 'x-aiup-proxy-secret': 'wrong-secret-wrong-secret-wrong-secret-0000' }, { 'x-aiup-proxy-secret': SECRET.slice(0, -1) }]) {
    for (const p of ['/', '/api/whoami', '/api/setup']) assert.equal((await call('GET', p, { headers })).status, 403, `${p} ${JSON.stringify(headers)}`);
  }
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  // The secret stands in for the Host check: the proxy sends the site's own Host.
  const r = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/portal/admin/', headers: { host: 'tools.example.com', ...as() } },
    res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
  assert.equal(r, 200);
});

test('whoami says proxy mode and the role; the role is viewer unless the proxy says editor', async () => {
  assert.deepEqual((await call('GET', '/api/whoami', { headers: as() })).json, { ok: true, mode: 'proxy', role: 'viewer', user: null });
  assert.deepEqual((await call('GET', '/api/whoami', { headers: as('admin') })).json.role, 'viewer');
  assert.deepEqual((await call('GET', '/api/whoami', { headers: as('editor', 'Ana@Example.com') })).json, { ok: true, mode: 'proxy', role: 'editor', user: 'ana@example.com' });
  assert.equal((await call('GET', '/api/whoami', { headers: as('viewer', 'not an email') })).json.user, null);
});

test('no launch link behind a proxy: the session exchange is gone, and the API needs no token', async () => {
  const r = await call('POST', '/api/session', { headers: { ...as('editor'), origin: ORIGIN }, body: { code: 'test-unused-launch-code-0123456789abcdef' } });
  assert.equal(r.status, 404);
  assert.equal((await call('GET', '/api/setup', { headers: as() })).status, 200);
});

test('a viewer changes nothing: every write is refused before it is read, and the setup file stays as it was', async () => {
  const before = fs.readFileSync(configPath, 'utf8');
  for (const [p, body] of [['/api/setup/scm', { clientId: 'x', clientSecret: 'y', tsgId: '1' }], ['/api/keys/jwt', { enabled: false }], ['/api/demo/start', {}],
    ['/api/settings/sessions', { hours: 1, idleMinutes: 0 }], ['/api/keys/create', {}], ['/api/setup/done', {}]]) {
    const r = await call('POST', p, { headers: { ...as('viewer'), origin: ORIGIN }, body });
    assert.equal(r.status, 403, p);
    assert.equal(r.json.code, 'READ_ONLY', p);
  }
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('an editor writes only from the public origin', async () => {
  let r = await call('POST', '/api/settings/sessions', { headers: { ...as('editor'), origin: 'https://evil.example.com' }, body: { hours: 8, idleMinutes: 60 } });
  assert.equal(r.status, 403);
  r = await call('POST', '/api/settings/sessions', { headers: { ...as('editor'), origin: `http://127.0.0.1:${port}` }, body: { hours: 8, idleMinutes: 60 } });
  assert.equal(r.status, 403);
  r = await call('POST', '/api/settings/sessions', { headers: { ...as('editor', 'ana@example.com'), origin: ORIGIN }, body: { hours: 9, idleMinutes: 30 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).sessions.hours, 9);
});

test('the preview of the user portal does not run behind a proxy', async () => {
  const r = await call('POST', '/api/deploy/local', { headers: { ...as('editor'), origin: ORIGIN }, body: { action: 'start' } });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /on your computer/);
});

test('a viewer sees every page and answer, with no secret in any of them, and reading changes nothing; an editor sees them', async () => {
  const once = v => JSON.stringify(v).slice(1, -1);
  const held = [...Object.values(HELD), mock.env.SCM_CLIENT_SECRET, deliveryKey, SECRET].flatMap(v => [v, once(v), once(once(v))]);
  const setupBefore = fs.readFileSync(configPath, 'utf8'), log = path.join(dir, 'audit.log');
  const auditBefore = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  const reads = ['/', '/setup', '/api/setup', '/api/admin/me', '/api/demo', '/api/keys/jwt', '/api/deploy/local',
    ...['docker', 'kubernetes', 'linux', 'scale'].map(t => `/api/deploy?target=${t}`)];
  for (const p of reads) {
    const r = await call('GET', p, { headers: as('viewer') });
    assert.equal(r.status, 200, `${p}: ${r.text.slice(0, 200)}`);
    for (const v of held) assert.ok(!r.text.includes(v), `${p} shows a secret to a viewer`);
  }
  assert.equal(fs.readFileSync(configPath, 'utf8'), setupBefore, 'a viewer\'s reads leave the setup file as it was');
  assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', auditBefore, 'and write nothing to the audit log');
  const viewerDeploy = (await call('GET', '/api/deploy?target=kubernetes', { headers: as('viewer') })).text;
  assert.match(viewerDeploy, /\[hidden\]/);
  // Demo people's passwords are for signing in to the demo, so viewers keep them.
  assert.match((await call('GET', '/api/demo', { headers: as('viewer') })).text, /abcd-efgh-jkmn/);
  const editorDeploy = (await call('GET', '/api/deploy?target=kubernetes', { headers: as('editor') })).text;
  assert.ok(editorDeploy.includes(HELD.session) && editorDeploy.includes(once(once(HELD.sso))) && !/\[hidden\]/.test(editorDeploy));
});

test('the audit log names the editor the proxy signed in', async () => {
  const log = path.join(dir, 'audit.log');
  fs.rmSync(log, { force: true });
  // A key for someone the workspace does not have: refused inside the key action, which audits the refusal.
  const r = await call('POST', '/api/keys/create', { headers: { ...as('editor', 'ana@example.com'), origin: ORIGIN }, body: { workspaceId: 'ws-quant', userId: 'nobody-here', name: 'test' } });
  assert.equal(r.status, 400, r.text);
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(lines.length > 0 && lines.every(l => l.audit === 'key.create' && l.by === 'ana@example.com'), JSON.stringify(lines));
});
