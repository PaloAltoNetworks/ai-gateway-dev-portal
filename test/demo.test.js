// Demo mode, end to end over HTTP: the console runs a Keycloak in Docker (here a stand-in for both), sets up a
// realm, a client and the claims AI Gateway reads, gives the people the admin picks a password each, can sign
// the user portal in with it (keeping the admin's own provider to put back), turns JWT on with it, hands out a
// token for any of its people with what AI Gateway makes of it, and removes all of it again. Tests run in order
// and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject } from '../src/console/config.js';
import { DEMO_IMAGE, DEMO_REALM, DEMO_CLIENT, OUTSIDER } from '../src/console/demo-idp.js';

const TOKEN = 'test-demo-token-0123456789abcdef0123456789abc';
let mock, idp, kc, dir, configPath, server, base, auth, issuer;

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  kc = await startFakeKeycloak();
  issuer = `${kc.url}/realms/${DEMO_REALM}`;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-demo-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/', demo: { docker: kc.docker, baseUrl: kc.url } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await s.json()).session}`;
});
after(async () => {
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  await kc.close();
  await idp.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const get = p => call('GET', p);
const post = (p, body = {}) => call('POST', p, body);
const cfg = () => loadConfig(configPath);
const realm = () => kc.state.realms[DEMO_REALM];
const heldKids = () => (mock.state.auth.jwks?.keys || []).map(k => k.kid);
const auditLines = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
// Start runs on its own; the Demo page asks how far it got until it is done.
async function started() {
  const r = await post('/api/demo/start');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (let i = 0; i < 100; i++) {
    const s = await get('/api/demo');
    if (!s.body.phase) return s.body;
    await new Promise(res => setTimeout(res, 50));
  }
  assert.fail('the demo provider did not finish starting');
}

test('setup: service account, gateway, sign-in with the admin\'s own provider, key admin', async () => {
  for (const [p, b] of [['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal', skipCheck: true }],
    ['/api/setup/sso', { publicUrl: 'https://portal.example.com', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }],
    ['/api/setup/keyadmin', mock.keyAdmin], ['/api/setup/done', {}]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
});

test('before it starts: no container, the admin\'s provider signs people in, nothing to use yet', async () => {
  const r = await get('/api/demo');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.phase, r.body.docker, r.body.container, r.body.running, r.body.signIn, r.body.otherSignIn, r.body.keyAdmin],
    [null, 'ok', 'missing', false, false, idp.issuer, true]);
  assert.deepEqual(r.body.jwt, { on: false, other: null });
  assert.equal(r.body.admin, null);
  for (const p of ['/api/demo/token', '/api/demo/sign-in', '/api/demo/jwt']) {
    const x = await post(p, { email: OUTSIDER, use: true, enabled: true });
    assert.equal(x.status, 400, p);
    assert.match(x.body.error, /Start the demo provider first/);
  }
});

test('without Docker, or with Docker stopped, it says what to do', async () => {
  kc.state.docker = 'missing';
  assert.equal((await get('/api/demo')).body.docker, 'missing');
  let s = await started();
  assert.match(s.error, /needs Docker\. Install Docker Desktop/);
  kc.state.docker = 'stopped';
  assert.equal((await get('/api/demo')).body.docker, 'stopped');
  s = await started();
  assert.match(s.error, /Docker is installed but not running/);
  assert.equal(kc.state.runs.length, 0);
  kc.state.docker = 'ok';
});

test('start downloads the pinned image, runs it on 127.0.0.1 with the admin password by name, and sets up the realm', async () => {
  kc.state.container = 'exited';   // left from an earlier demo, with another admin password
  const s = await started();
  assert.equal(s.error, null);
  assert.deepEqual([s.running, s.container, s.issuer, s.clientId], [true, 'running', issuer, DEMO_CLIENT]);
  assert.ok(kc.state.image, 'downloaded');
  assert.equal(kc.state.runs.length, 1, 'the old container was replaced');
  const { args, env } = kc.state.runs[0];
  const c = cfg().demo;
  assert.ok(args.includes(DEMO_IMAGE) && DEMO_IMAGE.includes('@sha256:'), 'the image is pinned by digest');
  assert.ok(args.includes(`127.0.0.1:${c.port}:8080`), 'this computer only');
  assert.ok(args.includes('KC_BOOTSTRAP_ADMIN_PASSWORD') && !args.some(a => a.includes(c.adminPassword)), 'the password goes by name, not in the command');
  assert.equal(env.KC_BOOTSTRAP_ADMIN_PASSWORD, c.adminPassword);
  assert.ok(c.adminPassword.length >= 32 && c.clientSecret.length >= 40);
  assert.deepEqual(s.admin, { username: 'admin', password: c.adminPassword });

  const r = realm();
  assert.deepEqual([r.rep.sslRequired, r.rep.accessTokenLifespan, r.rep.eventsEnabled, r.rep.registrationAllowed], ['none', 600, true, false]);
  assert.equal(r.clients.length, 1);
  const client = r.clients[0];
  assert.deepEqual([client.clientId, client.secret, client.publicClient, client.directAccessGrantsEnabled, client.attributes['pkce.code.challenge.method']],
    [DEMO_CLIENT, c.clientSecret, false, true, 'S256']);
  assert.ok(client.redirectUris.includes('http://localhost:3000/auth/callback') && client.redirectUris.includes('https://portal.example.com/auth/callback'));
  assert.deepEqual(client.defaultScopes.map(id => r.scopes.find(x => x.id === id).name), ['completions.write']);
  assert.deepEqual(Object.fromEntries(client.mappers.map(m => [m.name, m.config['claim.value'] ?? `user.${m.config['user.attribute']}`])),
    { organisation_id: 'org-mock', email_id: 'user.email' });
  assert.deepEqual(r.users.map(u => u.email), [OUTSIDER]);
  assert.deepEqual(s.people.map(p => [p.email, p.outsider]), [[OUTSIDER, true]]);
  assert.match(s.people[0].password, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  const line = auditLines().at(-1);
  assert.deepEqual([line.audit, line.outcome], ['demo.start', 'ok']);
  assert.ok(!fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').includes(c.adminPassword), 'no secrets in the audit log');
});

test('starting again while it runs sets it up again, without a second client, scope or claim', async () => {
  const s = await started();
  assert.equal(s.error, null);
  assert.equal(kc.state.runs.length, 1);
  const r = realm();
  assert.deepEqual([r.clients.length, r.scopes.length, r.clients[0].mappers.length, r.clients[0].defaultScopes.length], [1, 1, 2, 1]);
});

test('people: the admin picks members, each gets a password and both names, and the outsider stays', async () => {
  const sugg = await get('/api/demo/suggestions');
  assert.ok(sugg.body.emails.some(e => e.email === 'sarah.chen@example.com'), JSON.stringify(sugg.body));
  let r = await post('/api/demo/people', { emails: ['Sarah.Chen@example.com ', 'marco.ruiz@example.com', OUTSIDER] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.people.map(p => p.email), ['sarah.chen@example.com', 'marco.ruiz@example.com', OUTSIDER]);
  const users = realm().users;
  assert.deepEqual(users.map(u => u.email).sort(), ['marco.ruiz@example.com', OUTSIDER, 'sarah.chen@example.com']);
  const sarah = users.find(u => u.email === 'sarah.chen@example.com');
  assert.deepEqual([sarah.firstName, sarah.lastName, sarah.emailVerified, sarah.requiredActions], ['Sarah', 'Chen', true, []]);
  const password = r.body.people[0].password;
  assert.equal(sarah.password, password);

  r = await post('/api/demo/people', { emails: ['sarah.chen@example.com'] });
  assert.deepEqual(realm().users.map(u => u.email).sort(), [OUTSIDER, 'sarah.chen@example.com']);
  assert.equal(r.body.people[0].password, password, 'someone who stays keeps their password');

  r = await post('/api/demo/people', { emails: ['not an email'] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not an email address/);
});

test('a token before JWT is on: the claims AI Gateway reads are there, but AI Gateway does not know the key yet', async () => {
  const r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const claims = Object.fromEntries(r.body.claims);
  assert.deepEqual([claims.iss, claims.organisation_id, claims.email_id], [issuer, 'org-mock', 'sarah.chen@example.com']);
  assert.ok(claims.scope.split(' ').includes('completions.write'));
  assert.equal(r.body.header.alg, 'RS256');
  assert.deepEqual(r.body.missing, []);
  assert.deepEqual([r.body.gateway.ok, r.body.gateway.code, r.body.jwtOn], [false, 'unknown_key', false]);
  assert.match(r.body.gateway.text, /Turn on JWT/);
  assert.ok(!fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').includes(r.body.token), 'no tokens in the audit log');
  const other = await post('/api/demo/token', { email: 'someone@example.com' });
  assert.equal(other.status, 400);
  assert.match(other.body.error, /Choose one of the demo people/);
});

test('JWT with the demo provider is refused while JWT is on with another provider', async () => {
  assert.equal((await post('/api/keys/jwt', { enabled: true, issuer: idp.issuer })).status, 200);
  assert.deepEqual((await get('/api/demo')).body.jwt, { on: false, other: idp.issuer });
  const r = await post('/api/demo/jwt', { enabled: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /JWT is on with .*turn JWT off on Keys first/);
  assert.deepEqual(heldKids(), ['stub-1'], 'the other provider\'s keys are untouched');
  assert.equal((await post('/api/keys/jwt', { enabled: false })).status, 200);
  assert.deepEqual(heldKids(), []);
});

test('use for sign-in: the user portal signs in with the demo provider, and the admin\'s own is kept', async () => {
  const r = await post('/api/demo/sign-in', { use: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.signIn, r.body.otherSignIn, r.body.before], [true, null, idp.issuer]);
  const c = cfg();
  assert.deepEqual([c.sso.issuer, c.sso.clientId, c.sso.clientSecret], [issuer, DEMO_CLIENT, c.demo.clientSecret]);
  assert.equal(c.demo.ssoBefore.sso.issuer, idp.issuer);
  assert.equal(c.demo.ssoBefore.sso.clientSecret, idp.clientSecret);
  assert.equal(envObject(c).OIDC_ISSUER, issuer);
  assert.equal((await get('/api/setup')).body.values.sso.demo, true);
  assert.equal((await get('/api/admin/me')).body.demoSignIn, true);
  assert.equal((await get('/api/admin/me')).body.demoAtUrl, false);   // Docker: Deploy warns it runs on this computer only
  // Twice in a row keeps the admin's provider, not the demo one, to go back to.
  await post('/api/demo/sign-in', { use: true });
  assert.equal(cfg().demo.ssoBefore.sso.issuer, idp.issuer);
});

test('turning JWT on copies the demo provider\'s signing key (not its encryption key) to AI Gateway', async () => {
  const r = await post('/api/demo/jwt', { enabled: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.jwt, { on: true, other: null });
  const kids = heldKids();
  assert.equal(kids.length, 1);
  assert.ok(!kids[0].endsWith('-enc'));
  assert.deepEqual([cfg().jwt.issuer, cfg().jwt.enabled], [issuer, true]);
  assert.equal(envObject(cfg()).JWT_AUTH, 'on', 'the user portal hands out tokens too, as sign-in and JWT use the same provider');
});

test('with JWT on, AI Gateway takes a member\'s token and refuses the outsider\'s, as it would for anyone', async () => {
  let r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.deepEqual([r.body.gateway.ok, r.body.gateway.text, r.body.jwtOn], [true, 'AI Gateway accepts this token.', true]);
  r = await post('/api/demo/token', { email: OUTSIDER });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.gateway.ok, r.body.gateway.code, r.body.gateway.expected], [false, 'workspace', true]);
  assert.match(r.body.gateway.text, /is in no workspace/);
  const line = auditLines().at(-1);
  assert.deepEqual([line.audit, line.email, line.gateway], ['demo.token', OUTSIDER, 'workspace']);
});

test('sign-ins: what the demo provider saw, failures included, to debug with', async () => {
  realm().users.find(u => u.email === 'sarah.chen@example.com').password = 'changed-in-keycloak';
  const bad = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /did not give sarah\.chen@example\.com a token: Invalid user credentials/);
  const r = await get('/api/demo/events');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.events[0], { ...r.body.events[0], type: 'LOGIN_ERROR', error: 'invalid_user_credentials', who: 'sarah.chen@example.com', grant: 'password' });
  assert.ok(r.body.events.some(e => e.type === 'LOGIN' && e.who === OUTSIDER));
  // Saving people sets every password again.
  await post('/api/demo/people', { emails: ['sarah.chen@example.com'] });
  assert.equal((await post('/api/demo/token', { email: 'sarah.chen@example.com' })).body.gateway.ok, true);
});

test('back: sign-in returns to the admin\'s own provider', async () => {
  const r = await post('/api/demo/sign-in', { use: false });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.signIn, r.body.otherSignIn, r.body.before], [false, idp.issuer, null]);
  const c = cfg();
  assert.deepEqual([c.sso.issuer, c.sso.clientId, c.sso.clientSecret, c.demo.ssoBefore], [idp.issuer, idp.clientId, idp.clientSecret, null]);
  assert.equal(envObject(c).JWT_AUTH, undefined, 'JWT stays on for the demo provider, which no longer signs people in');
});

test('stop, then start again: the same container and people, no new download', async () => {
  let r = await post('/api/demo/stop');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.running, r.body.container], [false, 'exited']);
  const t = await post('/api/demo/token', { email: OUTSIDER });
  assert.match(t.body.error, /Start the demo provider first/);
  const s = await started();
  assert.deepEqual([s.error, s.running, kc.state.runs.length], [null, true, 1]);
  assert.deepEqual(s.people.map(p => p.email), ['sarah.chen@example.com', OUTSIDER]);
  r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.body.gateway.ok, true);
});

test('a container gone from Docker is made again on start, and AI Gateway gets its new keys', async () => {
  const before = heldKids();
  kc.state.container = 'missing';
  kc.state.realms = {};
  const s = await started();
  assert.deepEqual([s.error, s.running, kc.state.runs.length, s.jwt.on], [null, true, 2, true]);
  assert.equal(heldKids().length, 1);
  assert.notDeepEqual(heldKids(), before, 'the new realm\'s key replaced the old one');
  assert.deepEqual(realm().users.map(u => u.email).sort(), [OUTSIDER, 'sarah.chen@example.com'], 'the same people, with their passwords');
  const r = await post('/api/demo/token', { email: 'sarah.chen@example.com' });
  assert.equal(r.body.gateway.ok, true);
});

test('remove takes the keys out of AI Gateway, puts sign-in back and deletes the container', async () => {
  await post('/api/demo/sign-in', { use: true });
  const r = await post('/api/demo/remove');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.notes, []);
  assert.deepEqual([r.body.container, r.body.running, r.body.people, r.body.admin, r.body.signIn], ['missing', false, [], null, false]);
  assert.deepEqual(heldKids(), []);
  const c = cfg();
  assert.deepEqual([c.jwt.enabled, c.sso.issuer], [false, idp.issuer]);
  assert.deepEqual(c.demo, emptyConfig().demo);
  assert.equal(kc.state.container, 'missing');
  assert.deepEqual([auditLines().at(-1).audit, auditLines().at(-1).outcome], ['demo.remove', 'ok']);
});

test('a fresh start after remove uses the downloaded image and new secrets', async () => {
  const before = kc.state.runs[0].env.KC_BOOTSTRAP_ADMIN_PASSWORD;
  const s = await started();
  assert.deepEqual([s.error, s.running, kc.state.runs.length], [null, true, 3]);
  assert.notEqual(cfg().demo.adminPassword, before);
  assert.equal(realm().clients[0].secret, cfg().demo.clientSecret);
  await post('/api/demo/remove');
});

// The demo provider is addressed as 127.0.0.1, where Docker publishes it, never localhost, which
// can reach another program on ::1 first. A saved localhost issuer moves over, and an old container is refused.
test('a demo provider saved on localhost moves to 127.0.0.1, and its old container must start again', async () => {
  const { runArgs } = await import('../src/console/demo-idp.js');
  assert.ok(runArgs(8185).includes('KC_HOSTNAME=http://127.0.0.1:8185'));
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-demo-move-'));
  const p = path.join(d, 'config.json');
  const old = `http://localhost:8185/realms/${DEMO_REALM}`;
  const c = emptyConfig();
  c.setupDone = true;
  c.demo = { ...c.demo, port: 8185, adminPassword: 'x'.repeat(24), at: new Date().toISOString() };
  c.sso = { ...c.sso, issuer: old };
  c.jwt = { ...c.jwt, enabled: true, issuer: old, jwksUri: `${old}/protocol/openid-connect/certs` };
  saveConfig(p, c);
  const docker = async args => (args[0] === 'inspect' && args[2].includes('Config.Env') ? { code: 0, out: 'KC_HOSTNAME=http://localhost:8185\n', err: '' }
    : args[0] === 'inspect' ? { code: 0, out: 'running', err: '' } : { code: 0, out: '', err: '' });
  const s = createAdminConsole({ configPath: p, token: TOKEN, docsBase: 'https://docs.example.com/', demo: { docker } });
  const moved = loadConfig(p);
  assert.equal(moved.sso.issuer, `http://127.0.0.1:8185/realms/${DEMO_REALM}`);
  assert.equal(moved.jwt.issuer, moved.sso.issuer);
  assert.equal(moved.jwt.jwksUri, `${moved.sso.issuer}/protocol/openid-connect/certs`);
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  const sess = await (await fetch(`${b}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: b }, body: JSON.stringify({ code: TOKEN }) })).json();
  const r = await fetch(`${b}/api/demo/jwt`, { method: 'POST', headers: { authorization: `Bearer ${sess.session}`, 'content-type': 'application/json', origin: b }, body: JSON.stringify({ enabled: true }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /still runs at its old address\. Stop it and start it again/);
  const st = (await (await fetch(`${b}/api/demo`, { headers: { authorization: `Bearer ${sess.session}` } })).json());
  assert.equal(st.issuer, `http://127.0.0.1:8185/realms/${DEMO_REALM}`);
  s.closeAllConnections?.();
  await new Promise(r2 => s.close(r2));
  fs.rmSync(d, { recursive: true, force: true });
});
