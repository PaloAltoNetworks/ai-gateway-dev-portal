// The whole admin journey in one run, over HTTP, the way the browser drives it: open the launch link,
// complete every setup step against the mock management plane and a stub SSO provider, finish, read
// what Deploy and Settings need, generate the files for every target, try the user portal on this
// machine (and sign in to it), check it as a deployment, stop it. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../admin.js';
import { loadConfig, saveConfig, emptyConfig, envObject } from '../config.js';
import { createApp } from '../server.js';

const TOKEN = 'flow-test-token-0123456789abcdef0123456789ab';
const PUBLIC_URL = 'https://portal.example.com';   // where the portal will be deployed; the local preview differs
let mock, idp, dir, configPath, server, base, auth, local;

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-flow-'));
  configPath = path.join(dir, 'config.json');
  // The endpoints have no UI (tests and dev only): point the console at the mock, as dev/admin-dev.js does.
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  await idp.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// What the console pages send: JSON, same origin, with the session token.
const call = async (method, p, body) => {
  const r = await fetch(base + p, {
    method,
    headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => null);
  return { status: r.status, body: data };
};
const get = p => call('GET', p);
const post = (p, body = {}) => call('POST', p, body);
const page = async p => { const r = await fetch(base + p); return { status: r.status, text: await r.text() }; };
const exchange = (at, code) => fetch(`${at}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: at }, body: JSON.stringify({ code }) });
// Both console pages are served with public/shared.jsx inlined in place of the marker, compiled.
const sharedName = fs.readFileSync(new URL('../public/shared.jsx', import.meta.url), 'utf8').match(/^const (\w+) =/m)[1];
const withoutNonce = html => html.replace(/ nonce="[^"]+"/g, '');
const assertInlined = text => {
  assert.ok(!text.includes('/* @shared */'), 'the /* @shared */ marker is still in the page');
  assert.ok(text.includes(`const ${sharedName} =`), 'the shared code is not in the page');
  assert.ok(!/text\/babel/.test(text) && text.includes('React.createElement'), 'the page was not compiled');
};

test('the page from the launch link trades its one-time code for a session token', async () => {
  assert.equal((await get('/api/setup')).status, 401);
  const r = await fetch(`${base}/?k=${TOKEN}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('set-cookie'), null);
  const s = await exchange(base, TOKEN);
  assert.equal(s.status, 200);
  auth = `Bearer ${(await s.json()).session}`;
  assert.equal((await get('/api/setup')).status, 200);
  assert.equal((await exchange(base, TOKEN)).status, 401, 'the code works once');
});

test('before setup, / is setup with the shared code inlined', async () => {
  const r = await page('/');
  assert.equal(r.status, 200);
  assert.match(r.text, /<title>[^<]+<\/title>/);
  assert.equal(withoutNonce(r.text), withoutNonce((await page('/setup')).text));
  assertInlined(r.text);
  const s = (await get('/api/setup')).body;
  assert.equal(s.setupDone, false);
  assert.equal(s.docsBase, 'https://docs.example.com/');
  assert.equal(s.configPath, configPath);
  assert.deepEqual(s.steps, { scm: false, gateway: false, sso: false, access: false, people: false, keyadmin: false });
  assert.equal((await get('/api/admin/me')).status, 409);
});

test('step 2, service account: checked live and its workspaces listed', async () => {
  const r = await post('/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, workspaces: [{ id: 'ws-quant', name: 'Quant Research' }, { id: 'ws-data', name: 'Data Platform' }] });
});

test('step 3, gateway: reached from this machine', async () => {
  const r = await post('/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'Example AI Portal' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.checked, true);
  assert.equal(typeof r.body.status, 'number');
});

test('step 4, sign-in: discovery and credentials checked, redirect URI returned', async () => {
  const r = await post('/api/setup/sso', { publicUrl: `${PUBLIC_URL}/`, issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, groupsClaim: 'groups' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, redirectUri: `${PUBLIC_URL}/auth/callback`, credentials: 'accepted' });
  assert.equal((await get('/api/setup')).body.redirectUri, `${PUBLIC_URL}/auth/callback`);
});

test('step 5, workspace access: groups per workspace, from the live list', async () => {
  const ws = (await get('/api/setup/workspaces')).body.workspaces;
  assert.deepEqual(ws.map(w => w.id), ['ws-quant', 'ws-data']);
  const r = await post('/api/setup/access', { mode: 'groups', workspaceGroups: { 'ws-quant': ['quant-team'], 'ws-data': ['*'] } });
  assert.deepEqual(r.body, { ok: true });
});

test('step 6, people: key holders listed, an email mapped to the one nobody can name', async () => {
  const { people, skipped } = (await get('/api/setup/people')).body;
  assert.deepEqual(skipped, []);
  const tom = people.find(p => p.userId === 'u-tom');
  assert.deepEqual(tom, { userId: 'u-tom', email: null, name: null, keys: 1, workspaces: ['Quant Research'], source: 'unknown' });
  assert.equal(people.find(p => p.userId === 'u-diane').source, 'directory');
  const r = await post('/api/setup/people', { directory: { 'Tom.Baker@Example.com': 'u-tom' } });
  assert.deepEqual(r.body, { ok: true, directory: { 'tom.baker@example.com': 'u-tom' } });
});

test('step 7, review and finish: / becomes Deploy and Settings, with the shared code inlined', async () => {
  const s = (await get('/api/setup')).body;
  assert.deepEqual(s.steps, { scm: true, gateway: true, sso: true, access: true, people: true, keyadmin: false });
  assert.equal(s.values.scm.hasSecret, true);
  assert.ok(!JSON.stringify(s).includes(mock.env.SCM_CLIENT_SECRET) && !JSON.stringify(s).includes(idp.clientSecret), 'a secret came back');
  assert.deepEqual((await post('/api/setup/done')).body, { ok: true });
  const r = await page('/');
  assert.equal(r.status, 200);
  const setupPage = (await page('/setup')).text;
  assert.notEqual(withoutNonce(r.text), withoutNonce(setupPage));
  assertInlined(r.text);
  assertInlined(setupPage);
  // The saved file is private to this user.
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
});

test('Deploy and Settings: the saved setup, and no overview, keys or members (SCM has those)', async () => {
  const me = (await get('/api/admin/me')).body;
  assert.equal(me.config.portalName, 'Example AI Portal');
  assert.equal(me.publicUrl, PUBLIC_URL);
  assert.equal(me.redirectUri, `${PUBLIC_URL}/auth/callback`);
  assert.deepEqual(me.workspaces.map(w => w.id), ['ws-quant', 'ws-data']);
  assert.equal(me.deploy.lastCheck, null);
  const s = (await get('/api/setup')).body;
  assert.deepEqual(s.values.directory, { 'tom.baker@example.com': 'u-tom' }, 'Settings shows People');
  for (const p of ['/api/admin/w/ws-quant/keys', '/api/admin/w/ws-quant/members', '/api/admin/w/ws-data/overview']) assert.equal((await get(p)).status, 404, p);
});

test('deploy files for every target carry the saved setup', async () => {
  const cfg = loadConfig(configPath);
  const secret = cfg.portal.sessionSecret;
  assert.ok(secret.length >= 48);

  const d = (await get('/api/deploy?target=docker')).body;
  assert.equal(d.publicUrl, PUBLIC_URL);
  assert.equal(d.redirectUri, `${PUBLIC_URL}/auth/callback`);
  assert.equal(d.image, 'ghcr.io/paloaltonetworks/ai-user-portal:latest');
  const env = Object.fromEntries(d.env.map(e => [e.name, e.value]));
  assert.equal(env.PUBLIC_URL, PUBLIC_URL);
  assert.equal(env.PORTAL_NAME, 'Example AI Portal');
  assert.equal(env.WORKSPACE_GROUPS, '{"ws-quant":["quant-team"],"ws-data":["*"]}');
  assert.equal(env.USER_DIRECTORY, '{"tom.baker@example.com":"u-tom"}');
  assert.deepEqual(d.env.filter(e => e.secret).map(e => e.name), ['SCM_CLIENT_SECRET', 'SESSION_SECRET', 'OIDC_CLIENT_SECRET']);
  assert.equal(d.files[0].name, 'portal.env');
  assert.ok(d.files[0].content.includes(`SESSION_SECRET=${secret}\n`));
  assert.match(d.commands[0].command, /--env-file portal\.env ghcr\.io\/paloaltonetworks\/ai-user-portal:latest$/);

  const k = (await get('/api/deploy?target=kubernetes&replicas=3')).body;
  assert.equal(k.files[0].name, 'portal.yaml');
  assert.ok(k.files[0].content.includes('replicas: 3'));
  assert.ok(k.files[0].content.includes(`SESSION_SECRET: "${secret}"`));
  assert.ok(k.files[0].content.includes('host: portal.example.com'));
  assert.deepEqual(k.commands.map(c => c.command), ['kubectl apply -f portal.yaml', 'kubectl -n ai-user-portal rollout status deploy/ai-user-portal']);

  const l = (await get('/api/deploy?target=linux')).body;
  assert.deepEqual(l.files.map(f => [f.name, f.secret]), [['portal.env', true], ['ai-user-portal.service', false]]);
  assert.ok(l.files[0].content.includes(`SESSION_SECRET='${secret}'\n`));
  assert.ok(l.commands.some(c => c.command.includes('releases/latest/download/ai-user-portal-linux-arm64')));
  assert.ok(l.commands.some(c => c.command.includes('systemctl enable --now ai-user-portal')));

  const s = (await get('/api/deploy?target=scale&min=3&max=9&cpu=60')).body;
  assert.deepEqual(s.files.map(f => f.name), ['hpa.yaml', 'pdb.yaml']);
  assert.ok(s.files[0].content.includes('minReplicas: 3') && s.files[0].content.includes('maxReplicas: 9') && s.files[0].content.includes('averageUtilization: 60'));
  assert.equal(s.commands[0].command, 'kubectl apply -f hpa.yaml -f pdb.yaml');
});

test('try it on this machine: the user portal starts from the saved setup and signs in through SSO', async () => {
  assert.deepEqual((await get('/api/deploy/local')).body, { running: false, url: null, redirectUri: null, stale: false });
  local = (await post('/api/deploy/local', { action: 'start' })).body;
  assert.equal(local.running, true);
  assert.match(local.url, /^http:\/\/localhost:30(0\d|10)$/);
  assert.equal(local.redirectUri, `${local.url}/auth/callback`);
  assert.deepEqual((await get('/api/deploy/local')).body, local);

  const at = local.url.replace('localhost', '127.0.0.1');
  const health = await (await fetch(`${at}/healthz`)).json();
  assert.equal(health.app, 'user-portal');
  assert.equal(health.version, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);

  // Sign in the way a browser would: portal -> SSO provider -> callback -> session cookie.
  const login = await fetch(`${at}/auth/login`, { redirect: 'manual' });
  assert.equal(login.status, 302);
  const oidc = login.headers.getSetCookie().find(c => c.startsWith('oidc=')).split(';')[0];
  const authorize = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const back = new URL(authorize.headers.get('location'));
  assert.equal(back.origin, local.url);
  const cb = await fetch(`${at}${back.pathname}${back.search}`, { redirect: 'manual', headers: { cookie: oidc } });
  assert.equal(cb.status, 302, await cb.text());
  const sid = cb.headers.getSetCookie().find(c => c.startsWith('sid=') && !c.startsWith('sid=;')).split(';')[0];
  const me = await (await fetch(`${at}/api/me`, { headers: { cookie: sid } })).json();
  assert.equal(me.user.email, 'sarah.chen@example.com');
  assert.equal(me.config.portalName, 'Example AI Portal');
  // The stub SSO provider sends no groups, so WORKSPACE_GROUPS shows only the workspace open to everyone.
  assert.deepEqual(me.workspaces.map(w => w.id), ['ws-data']);
  const keys = await (await fetch(`${at}/api/w/ws-data/keys`, { headers: { cookie: sid } })).json();
  assert.deepEqual(keys.map(k => k.name), ['pipeline-dev']);

  // The preview signs sessions with its own throwaway secret, so its cookie is no good on the deployed portal.
  const deployed = createApp({ ...envObject(loadConfig(configPath)), PUBLIC_URL: local.url });
  await new Promise(r => deployed.listen(0, '127.0.0.1', r));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${deployed.address().port}/api/me`, { headers: { cookie: sid } })).status, 401);
  } finally { deployed.close(); }
});

test('check your deployment against the local preview: up and wired, but not at the saved address', async () => {
  const r = await post('/api/deploy/check', { url: local.url });
  assert.equal(r.status, 200);
  const [up, signIn, pub] = r.body.checks;
  assert.deepEqual([up.name, up.ok], ['Portal is up', true], up.detail);
  assert.deepEqual([signIn.name, signIn.ok], ['Sign-in is wired', true], signIn.detail);
  assert.deepEqual([pub.name, pub.ok], ['Address matches', false]);
  assert.ok(pub.detail.includes(`setup saved ${PUBLIC_URL} as the user portal address`), pub.detail);
  assert.match(pub.detail, /Sign-in will fail at http:\/\/localhost:\d+ until PUBLIC_URL and the redirect URI in your SSO app both use this address/);
  assert.equal(r.body.ok, false);
  const last = (await get('/api/admin/me')).body.deploy.lastCheck;
  assert.deepEqual({ url: last.url, ok: last.ok }, { url: local.url, ok: false });
});

test('stop the local preview', async () => {
  assert.deepEqual((await post('/api/deploy/local', { action: 'stop' })).body, { running: false, url: null, redirectUri: null, stale: false });
  await assert.rejects(fetch(`${local.url.replace('localhost', '127.0.0.1')}/healthz`));
  assert.deepEqual((await get('/api/deploy/local')).body, { running: false, url: null, redirectUri: null, stale: false });
});

test('later, with Strata Cloud Manager unreachable, Deploy and Settings still load', async () => {
  // The same saved setup on a console whose management endpoints answer nothing.
  const file = path.join(dir, 'offline.json');
  const cfg = loadConfig(configPath);
  saveConfig(file, { ...cfg, endpoints: { authUrl: 'http://127.0.0.1:9/token', controlUrl: 'http://127.0.0.1:9/ai_gw', workspaceUrl: 'http://127.0.0.1:9/ws' } });
  const offline = createAdminConsole({ configPath: file, token: TOKEN });
  await new Promise(r => offline.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${offline.address().port}`;
  try {
    const authorization = `Bearer ${(await (await exchange(at, TOKEN)).json()).session}`;
    const me = await (await fetch(`${at}/api/admin/me`, { headers: { authorization } })).json();
    assert.deepEqual(me.workspaces, []);
    assert.match(me.workspacesError, /^Could not reach Strata Cloud Manager: /);
    assert.equal(me.config.portalName, 'Example AI Portal');
    assert.equal((await fetch(`${at}/api/deploy?target=docker`, { headers: { authorization } })).status, 200);
  } finally {
    offline.closeAllConnections?.();
    await new Promise(r => offline.close(r));
  }
});
