// Demo mode with a Keycloak at a URL, as when the console runs in a website's pod next to a Keycloak of its own:
// no Docker at all, Keycloak under a relative path (/idp), one address for the console and another for browsers
// and the issuer, its admin password only in the environment. The console sets up the demo realm in it, sets it
// up again when Keycloak comes back without it, and Remove deletes the realm. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig } from '../src/console/config.js';
import { DEMO_REALM, DEMO_CLIENT, OUTSIDER, keycloakAt, keycloakFromEnv } from '../src/console/demo-idp.js';

const TOKEN = 'test-demo-url-token-0123456789abcdef0123456789';
const KC_PASSWORD = 'test-keycloak-admin-password';
const PORTAL = 'https://tools.example.com/portal';
let mock, idp, kc, dir, configPath, server, base, auth, publicUrl, issuer;
const dockerCalls = [];
const docker = async args => { dockerCalls.push(args); throw Object.assign(new Error('Docker is not installed'), { code: 'NO_DOCKER' }); };

async function open(s) {
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  const r = await fetch(`${b}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: b }, body: JSON.stringify({ code: TOKEN }) });
  const a = `Bearer ${(await r.json()).session}`;
  const call = async (method, p, body) => {
    const x = await fetch(b + p, { method, headers: { authorization: a, ...(body !== undefined && { 'content-type': 'application/json', origin: b }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: x.status, body: await x.json().catch(() => null) };
  };
  return { b, a, call };
}
const shut = async s => { s.closeAllConnections?.(); await new Promise(r => s.close(r)); };
const consoleFor = (keycloak = { url: kc.url, publicUrl, adminUser: 'kcadmin', adminPassword: KC_PASSWORD }) =>
  createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/', demo: { docker, keycloak, readySeconds: 1 } });

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  // The console reaches Keycloak as localhost; browsers and the issuer use 127.0.0.1. Both under /idp.
  kc = await startFakeKeycloak({ path: '/idp', adminUser: 'kcadmin', adminPassword: KC_PASSWORD });
  publicUrl = kc.url.replace('localhost', '127.0.0.1');
  await kc.close();
  kc = await startFakeKeycloak({ port: Number(new URL(publicUrl).port), path: '/idp', hostname: publicUrl, adminUser: 'kcadmin', adminPassword: KC_PASSWORD });
  issuer = `${publicUrl}/realms/${DEMO_REALM}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-demo-url-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  server = consoleFor();
  ({ b: base, a: auth } = await open(server));
});
after(async () => {
  await shut(server);
  await kc.close();
  await idp.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null), raw: null };
};
const get = p => call('GET', p);
const post = (p, body = {}) => call('POST', p, body);
const cfg = () => loadConfig(configPath);
const realm = () => kc.state.realms[DEMO_REALM];
const heldKids = () => (mock.state.auth.jwks?.keys || []).map(k => k.kid);
const auditText = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8');
async function settled(c = call) {
  for (let i = 0; i < 100; i++) {
    const s = await c('GET', '/api/demo');
    if (!s.body.phase) return s.body;
    await new Promise(res => setTimeout(res, 50));
  }
  assert.fail('the demo provider did not finish');
}
async function started() {
  const r = await post('/api/demo/start');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return settled();
}
const noSecrets = body => {
  const t = JSON.stringify(body);
  assert.ok(!t.includes(KC_PASSWORD), 'the Keycloak admin password never leaves the console');
};

test('settings: AIUP_DEMO_KEYCLOAK_* are checked, keep the path, and the public URL defaults to the first', () => {
  assert.equal(keycloakFromEnv({}), null);
  assert.deepEqual(keycloakFromEnv({ AIUP_DEMO_KEYCLOAK_URL: 'http://keycloak:8080/idp/', AIUP_DEMO_KEYCLOAK_PUBLIC_URL: 'https://tools.example.com/idp/',
    AIUP_DEMO_KEYCLOAK_ADMIN_PASSWORD: 'test-x' }), { url: 'http://keycloak:8080/idp', publicUrl: 'https://tools.example.com/idp', adminUser: 'admin', adminPassword: 'test-x' });
  assert.deepEqual(keycloakAt({ url: 'https://tools.example.com/idp', adminUser: 'root', adminPassword: 'test-x' }),
    { url: 'https://tools.example.com/idp', publicUrl: 'https://tools.example.com/idp', adminUser: 'root', adminPassword: 'test-x' });
  assert.throws(() => keycloakAt({ url: 'http://keycloak:8080/idp', publicUrl: 'https://tools.example.com/idp' }), /AIUP_DEMO_KEYCLOAK_ADMIN_PASSWORD is required/);
  assert.throws(() => keycloakAt({ url: 'http://keycloak:8080/idp', adminPassword: 'test-x' }), /must start with https:\/\//, 'the issuer would be http:// off localhost');
  assert.throws(() => keycloakAt({ url: 'http://keycloak:8080', publicUrl: 'http://tools.example.com', adminPassword: 'test-x' }), /PUBLIC_URL must start with https/);
  assert.throws(() => keycloakAt({ url: 'ftp://keycloak', adminPassword: 'test-x' }), /must start with https:\/\/ or http:\/\//);
  assert.throws(() => keycloakAt({ url: 'https://tools.example.com/idp?x=1', adminPassword: 'test-x' }), /cannot contain/);
  assert.throws(() => keycloakAt({ publicUrl: 'https://tools.example.com/idp' }), /Set AIUP_DEMO_KEYCLOAK_URL too/);
  assert.throws(() => createAdminConsole({ configPath: path.join(dir, 'x.json'), token: TOKEN, demo: { keycloak: { url: 'nope', adminPassword: 'test-x' } } }), /AIUP_DEMO_KEYCLOAK_URL is not a URL/);
});

test('setup: service account, gateway, sign-in with a user portal under a path, key admin', async () => {
  for (const [p, b] of [['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal', skipCheck: true }],
    ['/api/setup/sso', { publicUrl: PORTAL, issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }],
    ['/api/setup/keyadmin', mock.keyAdmin], ['/api/setup/done', {}]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
});

test('before it starts: Keycloak at its public address, no realm yet, no Docker and no admin password', async () => {
  const r = await get('/api/demo');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.mode, r.body.docker, r.body.container, r.body.keycloak, r.body.running, r.body.admin, r.body.provisionedAt],
    ['url', null, null, 'no-realm', false, null, null]);
  assert.deepEqual([r.body.issuer, r.body.url, r.body.adminUrl], [issuer, publicUrl, `${publicUrl}/admin/master/console/#/${DEMO_REALM}`]);
  noSecrets(r.body);
  assert.equal(realm(), undefined, 'looking does not set anything up');
});

test('start sets up the realm through the admin API under /idp, with the portal\'s path in the redirect URIs, and calls no Docker', async () => {
  const s = await started();
  assert.equal(s.error, null);
  assert.deepEqual([s.mode, s.running, s.keycloak, s.issuer, s.clientId, s.admin], ['url', true, 'ok', issuer, DEMO_CLIENT, null]);
  assert.ok(s.provisionedAt);
  noSecrets(s);
  const client = realm().clients[0];
  assert.equal(client.secret, cfg().demo.clientSecret);
  assert.ok(client.redirectUris.includes(`${PORTAL}/auth/callback`), JSON.stringify(client.redirectUris));
  assert.deepEqual(realm().users.map(u => u.email), [OUTSIDER]);
  assert.ok(kc.state.calls.some(c => c.path === `/admin/realms/${DEMO_REALM}/clients`), 'the admin API, under the relative path');
  const c = cfg().demo;
  assert.deepEqual([c.port, c.adminPassword], [null, '']);
  assert.ok(!fs.readFileSync(configPath, 'utf8').includes(KC_PASSWORD), 'the admin password stays in the environment');
  assert.ok(!auditText().includes(KC_PASSWORD));
  assert.deepEqual(dockerCalls, []);
});

test('Deploy knows the demo provider is at an address a deployed portal can reach', async () => {
  const me = await get('/api/admin/me');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.demoAtUrl, true);
});

test('stop is refused: the console does not run this Keycloak', async () => {
  const r = await post('/api/demo/stop');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /runs on its own, so the console does not stop it/);
  assert.ok(realm());
});

test('people, tokens and JWT work as with Docker, and tokens carry the public issuer', async () => {
  let r = await post('/api/demo/people', { emails: ['sarah.chen@example.com'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(realm().users.map(u => u.email).sort(), [OUTSIDER, 'sarah.chen@example.com']);
  r = await post('/api/demo/jwt', { enabled: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(cfg().jwt.jwksUri, `${issuer}/protocol/openid-connect/certs`);
  r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(Object.fromEntries(r.body.claims).iss, issuer);
  assert.equal(r.body.gateway.ok, true);
  r = await post('/api/demo/sign-in', { use: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(cfg().sso.issuer, issuer);
  assert.deepEqual(dockerCalls, []);
});

test('Keycloak started again without its database: opening Demo sets the realm up again, with the same secret, people and passwords', async () => {
  const secret = cfg().demo.clientSecret, people = cfg().demo.people, kids = heldKids();
  kc.restart();
  const s = await settled();
  assert.deepEqual([s.error, s.running, s.keycloak], [null, true, 'ok']);
  assert.equal(realm().clients[0].secret, secret);
  assert.deepEqual(realm().users.map(u => [u.email, u.password]).sort(), people.map(p => [p.email, p.password]).sort());
  assert.notDeepEqual(heldKids(), kids, 'AI Gateway got the new realm\'s key');
  const r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.body.gateway.ok, true);
});

test('a demo action that finds the realm missing sets it up again first', async () => {
  kc.restart();
  const r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.gateway.ok, true);
});

const realmMade = () => kc.state.calls.filter(c => c.method === 'POST' && c.path === '/admin/realms').length;

test('requests that find the realm missing at the same time set it up once', async () => {
  kc.restart();
  const made = realmMade();
  const rs = await Promise.all([post('/api/demo/token', { email: 'sarah.chen@example.com' }), get('/api/demo'), get('/api/demo'),
    post('/api/demo/token', { email: 'sarah.chen@example.com' })]);
  for (const r of rs) assert.ok(r.status === 200 || /Wait for the demo provider/.test(r.body?.error), JSON.stringify(r.body));
  const s = await settled();
  assert.deepEqual([s.error, s.running], [null, true]);
  assert.equal(realmMade() - made, 1, 'one set-up, not one per request');
  assert.equal((await post('/api/demo/token', { email: 'sarah.chen@example.com' })).status, 200);
});

test('behind a proxy, a viewer who opens Demo leaves a missing realm missing; an editor sets it up again', async () => {
  const PROXY = 'test-proxy-secret-0123456789abcdef0123456789';
  const s = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/', proxy: { secret: PROXY, origin: 'https://tools.example.com' },
    demo: { docker, keycloak: { url: kc.url, publicUrl, adminUser: 'kcadmin', adminPassword: KC_PASSWORD }, readySeconds: 1 } });
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const as = role => async () => (await fetch(`http://127.0.0.1:${s.address().port}/api/demo`, { headers: { 'x-aiup-proxy-secret': PROXY, 'x-aiup-role': role, 'x-aiup-user': `${role}@example.com` } })).json();
  kc.restart();
  const setup = fs.readFileSync(configPath, 'utf8'), log = auditText();
  for (let i = 0; i < 3; i++) assert.deepEqual([(await as('viewer')()).keycloak, (await as('viewer')()).phase], ['no-realm', null]);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(realm(), undefined, 'a viewer set nothing up');
  assert.equal(fs.readFileSync(configPath, 'utf8'), setup);
  assert.equal(auditText(), log);
  await as('editor')();
  let st;
  for (let i = 0; i < 100 && (st = await as('editor')()).phase; i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual([st.error, st.running], [null, true]);
  assert.ok(realm());
  assert.match(auditText().slice(log.length), /"audit":"demo.start".*"by":"editor@example.com"/);
  await shut(s);
});

test('a console that starts again sets the realm up again on its own', async () => {
  await shut(server);
  kc.restart();
  server = consoleFor();
  const o = await open(server);
  ({ b: base, a: auth } = o);
  server.demoHeal();
  const s = await settled();
  assert.deepEqual([s.error, s.running], [null, true]);
  assert.deepEqual(realm().users.map(u => u.email).sort(), [OUTSIDER, 'sarah.chen@example.com']);
  assert.match(auditText(), /"audit":"demo.start".*"again":true/);
});

test('a Keycloak that does not answer says so, and start explains what to check', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-demo-down-'));
  const p = path.join(d, 'config.json');
  saveConfig(p, { ...loadConfig(configPath) });
  const dead = 'http://127.0.0.1:9/idp';
  const s = createAdminConsole({ configPath: p, token: TOKEN, docsBase: 'https://docs.example.com/', demo: { docker, readySeconds: 1, keycloak: { url: dead, publicUrl, adminPassword: KC_PASSWORD } } });
  const o = await open(s);
  let r = await o.call('GET', '/api/demo');
  assert.equal(r.body.keycloak, 'down');
  r = await o.call('POST', '/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Keycloak at http:\/\/127\.0\.0\.1:9\/idp does not answer/);
  await o.call('POST', '/api/demo/start', {});
  const st = await settled(o.call);
  assert.match(st.error, /did not answer in 1 seconds\. Check that it runs and that AIUP_DEMO_KEYCLOAK_URL is its address/);
  await shut(s);
  fs.rmSync(d, { recursive: true, force: true });
});

test('a setup that ran the demo in Docker is left alone by a console set to a Keycloak at a URL', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-demo-was-docker-'));
  const p = path.join(d, 'config.json');
  const was = loadConfig(configPath);
  was.demo = { ...was.demo, port: 8180, adminPassword: 'test-old-docker-admin', at: '2026-12-01T00:00:00Z' };
  was.sso = { ...was.sso, issuer: `http://127.0.0.1:8180/realms/${DEMO_REALM}` };
  saveConfig(p, was);
  const before = fs.readFileSync(p, 'utf8'), calls = kc.state.calls.length;
  const s = createAdminConsole({ configPath: p, token: TOKEN, docsBase: 'https://docs.example.com/', demo: { docker, readySeconds: 1, keycloak: { url: kc.url, publicUrl, adminPassword: KC_PASSWORD, adminUser: 'kcadmin' } } });
  const o = await open(s);
  kc.restart();
  s.demoHeal();
  let r = await o.call('GET', '/api/demo');
  assert.equal(r.body.phase, null, 'no set-up started on its own');
  assert.match(r.body.error, /demo provider in Docker on port 8180\. Open the admin console without AIUP_DEMO_KEYCLOAK_URL, remove it on Demo/);
  for (const [m, q, b] of [['POST', '/api/demo/token', { email: 'sarah.chen@example.com' }], ['POST', '/api/demo/remove', {}]]) {
    r = await o.call(m, q, b);
    assert.equal(r.status, 400, q);
    assert.match(r.body.error, /demo provider in Docker/, q);
  }
  await o.call('POST', '/api/demo/start', {});
  assert.match((await settled(o.call)).error, /demo provider in Docker/);
  assert.equal(fs.readFileSync(p, 'utf8'), before, 'the Docker demo\'s port, admin password and issuer are kept');
  assert.ok(!kc.state.calls.slice(calls).some(c => c.method !== 'GET'), 'nothing was written to Keycloak');
  await shut(s);
  fs.rmSync(d, { recursive: true, force: true });
});

test('remove takes the keys out of AI Gateway, puts sign-in back and deletes the realm, not Keycloak', async () => {
  // With the realm already gone (Keycloak started again), Remove must not set it up again halfway through.
  kc.restart();
  const r = await post('/api/demo/remove');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.notes, []);
  assert.deepEqual([r.body.mode, r.body.running, r.body.keycloak, r.body.people, r.body.signIn, r.body.provisionedAt], ['url', false, 'no-realm', [], false, null]);
  assert.equal(realm(), undefined);
  assert.equal(kc.state.container, 'running', 'Keycloak itself keeps running');
  assert.deepEqual(heldKids(), []);
  const c = cfg();
  assert.deepEqual([c.jwt.enabled, c.sso.issuer], [false, idp.issuer]);
  assert.deepEqual(c.demo, emptyConfig().demo);
  // With nothing set up, finding no realm sets nothing up.
  assert.equal((await get('/api/demo')).body.phase, null);
  assert.equal(realm(), undefined);
  assert.deepEqual(dockerCalls, []);
});
