// Key admin and sealed delivery, end to end over HTTP: the console's optional Superuser account makes,
// rotates, ends and revokes people's keys; each new value is sealed into the key's description; the user
// portal shows it once to the key's owner and nobody else. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject } from '../src/console/config.js';
import { createApp } from '../src/portal/server.js';
import { PORTAL_ROUTES, CONSOLE_ROUTES, KEY_ADMIN_ROUTES, allowedCall } from '../src/shared/gateway.js';
import { newDeliveryKey, checkDeliveryKey, deliveryFingerprint, sealForDescription, openSealed, isSealed, sealId, DESCRIPTION_MAX } from '../src/shared/seal.js';

const TOKEN = 'keys-test-token-0123456789abcdef0123456789ab';
const SECRET = 'test-secret-test-secret-test-secret';
let mock, dir, configPath, server, base, auth;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-keys-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: {
    authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL } });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await s.json()).session}`;
});
after(async () => {
  for (const s of [server, ...servers]) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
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
const mockKey = id => mock.state.keys.find(k => k.id === id);
const keysOf = userId => mock.state.keys.filter(k => k.user_id === userId);
const auditLines = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

// The user portal, signed in as one person, with the console's portal settings (View Only account).
async function portalAs(email, extra = {}) {
  const app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: email, ...extra });
  await new Promise(r => app.listen(0, r));
  servers.push(app);
  const at = `http://localhost:${app.address().port}`;
  const cookie = (await fetch(`${at}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const fetchAs = (p, headers = {}) => fetch(at + p, { headers: { cookie, ...headers } });
  const json = async (p, headers) => { const r = await fetchAs(p, headers); return { status: r.status, headers: r.headers, body: await r.json() }; };
  // Show key, as the page sends it: a POST from the portal's own address (PUBLIC_URL, here http://localhost:3000).
  const reveal = async (keyId, ws = 'ws-data', headers = {}) => {
    const r = await fetch(`${at}/api/w/${ws}/keys/${keyId}/reveal`, { method: 'POST', headers: { cookie, origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin', ...headers } });
    return { status: r.status, headers: r.headers, body: await r.json() };
  };
  return { at, json, reveal, app };
}
const deliveryEnv = () => ({ KEY_DELIVERY_KEY: cfg().portal.deliveryKey });
// Two replicas of one deployment share this folder, so a key one has shown is shown by neither again.
const shared = () => ({ ...deliveryEnv(), STATE_DIR: path.join(dir, 'portal-state') });

/* ── Sealing ── */

test('a sealed value opens with the delivery key for the same workspace and person, and nothing else', () => {
  const key = newDeliveryKey(), other = newDeliveryKey();
  const who = { workspaceId: 'ws-data', userId: 'gu-ana' };
  const secret = 'sk-' + 'x'.repeat(25);
  const d = sealForDescription(secret, key, who);
  assert.ok(isSealed(d));
  assert.ok(d.length <= DESCRIPTION_MAX, `description is ${d.length} characters`);
  assert.ok(!d.includes(secret));
  assert.equal(openSealed(d, key, who), secret);
  assert.equal(openSealed(d, other, who), null, 'another delivery key');
  assert.equal(openSealed(d, key, { ...who, userId: 'u-sarah' }), null, 'another person');
  assert.equal(openSealed(d, key, { ...who, workspaceId: 'ws-quant' }), null, 'another workspace');
  const blob = d.slice(d.indexOf('aiup1.') + 6);
  const flip = blob.slice(0, 60) + (blob[60] === 'A' ? 'B' : 'A') + blob.slice(61);
  assert.equal(openSealed(d.replace(blob, flip), key, who), null, 'tampered');
  assert.equal(openSealed('Made in AI User Portal', key, who), null, 'not sealed');
  assert.notEqual(sealForDescription(secret, key, who), d, 'each seal is fresh');
});

test('a seal bound to its key does not open on another of the same person\'s keys; values sealed before still open', () => {
  const key = newDeliveryKey();
  const who = { workspaceId: 'ws-data', userId: 'gu-ana', keyId: 'k-one' };
  const secret = 'sk-' + 'z'.repeat(25);
  const d = sealForDescription(secret, key, who);
  assert.match(d, /aiup2\./);
  assert.ok(d.length <= DESCRIPTION_MAX, `description is ${d.length} characters`);
  assert.equal(openSealed(d, key, who), secret);
  assert.equal(openSealed(d, key, { ...who, keyId: 'k-two' }), null, 'copied onto another key');
  assert.equal(openSealed(d, key, { workspaceId: who.workspaceId, userId: who.userId }), null, 'no key ID to check');
  const old = sealForDescription(secret, key, { workspaceId: who.workspaceId, userId: who.userId });
  assert.match(old, /aiup1\./);
  assert.equal(openSealed(old, key, who), secret, 'an aiup1 value from before');
});

test('a description with two sealed values is refused, so a decoy cannot rename what the show-once log keeps', () => {
  const key = newDeliveryKey();
  const who = { workspaceId: 'ws-data', userId: 'gu-ana', keyId: 'k-one' };
  const d = sealForDescription('sk-' + 'q'.repeat(25), key, who);
  for (const twice of [`aiup1.decoy ${d}`, `${d} aiup2.${'A'.repeat(90)}`]) {
    assert.equal(isSealed(twice), false);
    assert.equal(sealId(twice), null);
    assert.equal(openSealed(twice, key, who), null);
  }
  assert.ok(sealId(d));
});

test('a delivery key is 32 bytes in base64url, and its fingerprint names it without giving it away', () => {
  const key = newDeliveryKey();
  assert.equal(checkDeliveryKey(key), key);
  for (const bad of ['', 'short', 'x'.repeat(43) + '!', Buffer.alloc(31).toString('base64url')]) assert.throws(() => checkDeliveryKey(bad), /32 bytes/);
  assert.match(deliveryFingerprint(key), /^[0-9a-f]{16}$/);
  assert.equal(deliveryFingerprint(key), deliveryFingerprint(key));
  assert.notEqual(deliveryFingerprint(key), deliveryFingerprint(newDeliveryKey()));
});

/* ── Allowlists ── */

test('only the key admin list writes: user keys, making, changing or rotating service keys, and the organisation\'s JWT keys; the portal and console lists read', () => {
  for (const list of [PORTAL_ROUTES, CONSOLE_ROUTES]) assert.ok(list.every(r => r.method === 'GET' && !r.body));
  assert.ok(PORTAL_ROUTES.every(r => r.plane === 'control' || r.plane === 'workspace'), 'the portal reads nothing organisation-wide');
  const writes = KEY_ADMIN_ROUTES.filter(r => r.method !== 'GET');
  assert.deepEqual(writes.map(r => r.method).sort(), ['DELETE', 'POST', 'POST', 'POST', 'POST', 'PUT', 'PUT', 'PUT']);
  for (const r of writes) assert.ok(['/api-keys/user', '/api-keys/user/k1', '/api-keys/user/k1/rotate', '/api-keys/service', '/api-keys/service/k1', '/api-keys/service/k1/rotate', '/organisations/o1/auth-settings'].some(x => r.path.test(x)), String(r.path));
  assert.ok(allowedCall('PUT', 'admin', '/organisations/o1/auth-settings', [], true, KEY_ADMIN_ROUTES));
  assert.ok(!allowedCall('PUT', 'admin', '/organisations/o1/auth-settings', [], true, CONSOLE_ROUTES));
  assert.ok(!allowedCall('GET', 'admin', '/organisations/o1/auth-settings', [], false, PORTAL_ROUTES));
  assert.ok(allowedCall('GET', 'admin', '/organisations/o1/auth-settings', [], false, CONSOLE_ROUTES), 'the scan reads JWT trust');
  assert.ok(!allowedCall('PUT', 'admin', '/organisations/o1', [], true, KEY_ADMIN_ROUTES), 'never the organisation itself');
  assert.ok(!allowedCall('PUT', 'control', '/organisations/o1/auth-settings', [], true, KEY_ADMIN_ROUTES), 'only on the admin plane');
  assert.ok(allowedCall('PUT', 'control', '/api-keys/service/k1', ['workspace_id'], true, KEY_ADMIN_ROUTES));
  assert.ok(allowedCall('POST', 'control', '/api-keys/service/k1/rotate', ['workspace_id'], true, KEY_ADMIN_ROUTES));
  assert.ok(!allowedCall('PUT', 'control', '/api-keys/service/k1', ['workspace_id'], true, CONSOLE_ROUTES));
  const q = ['workspace_id'];
  assert.ok(allowedCall('POST', 'control', '/api-keys/user', q, true, KEY_ADMIN_ROUTES));
  assert.ok(allowedCall('PUT', 'control', '/api-keys/user/k1', q, true, KEY_ADMIN_ROUTES));
  assert.ok(!allowedCall('POST', 'control', '/api-keys/user', q, true, CONSOLE_ROUTES));
  assert.ok(!allowedCall('POST', 'control', '/api-keys/user', q, true, PORTAL_ROUTES));
  assert.ok(allowedCall('POST', 'control', '/api-keys/service', q, true, KEY_ADMIN_ROUTES));
  assert.ok(!allowedCall('POST', 'control', '/api-keys/service', q, true, CONSOLE_ROUTES));
  assert.ok(!allowedCall('POST', 'control', '/api-keys/service', q, true, PORTAL_ROUTES));
  assert.ok(!allowedCall('DELETE', 'control', '/api-keys/service/k1', q, false, KEY_ADMIN_ROUTES), 'the console never deletes a service key');
  assert.ok(!allowedCall('GET', 'control', '/api-keys/user', q, true, KEY_ADMIN_ROUTES), 'a GET carries no body');
  assert.ok(!allowedCall('PUT', 'control', '/api-keys/user/../service/k1', q, true, KEY_ADMIN_ROUTES));
  assert.ok(!allowedCall('POST', 'control', '/api-keys/user', ['workspace_id', 'user_id'], true, KEY_ADMIN_ROUTES), 'unknown query keys');
});

/* ── Console: setup ── */

test('setup without a key admin: no Keys, and the keys API says to add one', async () => {
  for (const [p, b] of [['/api/setup/scm', mock.env.SCM_CLIENT_ID && { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: 'https://gateway.example.com/v1', portalName: 'AI User Portal', skipCheck: true }],
    ['/api/setup/done', {}]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
  assert.equal((await get('/api/admin/me')).body.keyAdmin, false);
  const r = await get('/api/keys');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /key admin account/);
  assert.equal(cfg().portal.deliveryKey, '');
  assert.ok(!envObject(cfg()).KEY_DELIVERY_KEY);
});

test('the key admin must be a second account in the same tenant that can change keys', async () => {
  const ka = mock.keyAdmin;
  let r = await post('/api/setup/keyadmin', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /second service account/);
  r = await post('/api/setup/keyadmin', { ...ka, tsgId: '1000000002' });
  assert.match(r.body.error, /same tenant/);
  r = await post('/api/setup/keyadmin', { ...ka, clientSecret: 'wrong' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /did not accept this client ID and secret/);
  // Signs in and reads, but has View Only: the empty create probe gets 403 and nothing is made.
  const before = mock.state.keys.length;
  mock.state.keysReadOnly = true;
  r = await post('/api/setup/keyadmin', ka);
  mock.state.keysReadOnly = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /can read but not change keys/);
  assert.equal(mock.state.keys.length, before);
  assert.equal(cfg().steps.keyadmin, undefined);
  assert.equal(cfg().portal.deliveryKey, '');
});

test('saving the key admin makes a delivery key for the portal; the account itself never leaves this computer', async () => {
  const before = mock.state.keys.length;
  const r = await post('/api/setup/keyadmin', mock.keyAdmin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.redeploy, true);
  assert.deepEqual(r.body.workspaces.map(w => w.id).sort(), ['ws-data', 'ws-quant']);
  assert.equal(mock.state.keys.length, before, 'the write check made nothing');
  const c = cfg();
  assert.equal(checkDeliveryKey(c.portal.deliveryKey), c.portal.deliveryKey);
  assert.ok(c.steps.keyadmin);
  assert.equal((await get('/api/admin/me')).body.keyAdmin, true);
  const s = (await get('/api/setup')).body.values.keyAdmin;
  assert.deepEqual(s, { clientId: mock.keyAdmin.clientId, tsgId: mock.keyAdmin.tsgId, hasSecret: true });
  // The portal gets the delivery key and still only the View Only account.
  const env = envObject(c);
  assert.equal(env.KEY_DELIVERY_KEY, c.portal.deliveryKey);
  assert.equal(env.SCM_CLIENT_ID, mock.env.SCM_CLIENT_ID);
  for (const target of ['docker', 'kubernetes', 'linux']) {
    const files = JSON.stringify((await get(`/api/deploy?target=${target}`)).body);
    assert.ok(files.includes('KEY_DELIVERY_KEY'), `${target} files carry the delivery key`);
    assert.ok(!files.includes(mock.keyAdmin.clientSecret) && !files.includes(mock.keyAdmin.clientId), `${target} files leak the key admin account`);
  }
  // Saving again keeps the same delivery key, so values already sealed still open.
  const again = await post('/api/setup/keyadmin', { clientId: mock.keyAdmin.clientId, clientSecret: '', tsgId: mock.keyAdmin.tsgId });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.redeploy, false);
  assert.equal(cfg().portal.deliveryKey, c.portal.deliveryKey);
});

/* ── Console: keys ── */

let anaKey, firstSecret;

test('Keys lists each workspace\'s people with their keys, and who has none', async () => {
  let r = await get('/api/keys');
  assert.equal(r.status, 200);
  assert.equal(r.body.workspace.id, 'ws-quant');
  assert.equal(r.body.delivery, 'not_deployed');
  const tom = r.body.people.find(p => p.userId === 'u-tom');
  assert.equal(tom.source, 'unknown');
  assert.equal(r.body.people.at(-1), tom, 'people nobody can name come last');
  r = await get('/api/keys?workspace=ws-data');
  assert.equal(r.body.workspace.id, 'ws-data');
  const ana = r.body.people.find(p => p.userId === 'gu-ana');
  assert.deepEqual({ email: ana.email, source: ana.source, keys: ana.keys }, { email: 'ana.lee@example.com', source: 'directory', keys: [] });
  assert.ok(!JSON.stringify(r.body).includes('sk-mock-'), 'no key values');
});

test('a new key is sealed into its description; the console never sees or returns its value', async () => {
  const r = await post('/api/keys/create', { workspaceId: 'ws-data', userId: 'gu-ana', name: 'Personal key' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!JSON.stringify(r.body).includes('sk-mock-'));
  anaKey = r.body.id;
  const k = mockKey(anaKey);
  assert.equal(k.user_id, 'gu-ana');
  assert.deepEqual(k.scopes, ['completions.write']);
  assert.deepEqual(k.defaults.metadata, { aiup: '1', _user: 'ana.lee@example.com' });
  assert.ok(isSealed(k.description));
  assert.ok(!k.description.includes('sk-mock-'));
  assert.ok(k.description.length <= DESCRIPTION_MAX);
});

test('the owner sees it once, uncached; then no replica offers or shows it again; anyone else gets 404', async () => {
  const ana = await portalAs('ana.lee@example.com', shared());
  const list = await ana.json('/api/w/ws-data/keys');
  assert.equal(list.status, 200);
  const row = list.body.find(k => k.id === anaKey);
  assert.equal(row.sealed, true);
  assert.ok(!('sealId' in row), 'the seal name stays in the portal');
  const r = await ana.reveal(anaKey);
  assert.equal(r.status, 200);
  assert.match(r.body.secret, /^sk-mock-[0-9a-f]{24}$/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  firstSecret = r.body.secret;
  const again = await ana.reveal(anaKey);
  assert.deepEqual([again.status, again.body.code], [410, 'ALREADY_SHOWN']);
  assert.equal((await ana.json('/api/w/ws-data/keys')).body.find(k => k.id === anaKey).sealed, false);
  const replica = await portalAs('ana.lee@example.com', shared());
  assert.equal((await replica.reveal(anaKey)).status, 410);
  assert.equal((await replica.json('/api/w/ws-data/keys')).body.find(k => k.id === anaKey).sealed, false);
  const sarah = await portalAs('sarah.chen@example.com', deliveryEnv());
  assert.equal((await sarah.reveal(anaKey)).status, 404);
  assert.equal((await sarah.reveal(anaKey, 'ws-quant')).status, 404);
});

test('the portal refuses to show a key to another site, without the delivery key, or for a key it cannot open', async () => {
  const ana = await portalAs('ana.lee@example.com', deliveryEnv());
  for (const site of ['cross-site', 'same-site']) assert.equal((await ana.reveal(anaKey, 'ws-data', { 'sec-fetch-site': site })).status, 403);
  assert.equal((await ana.reveal(anaKey, 'ws-data', { origin: 'https://elsewhere.example.com' })).status, 403);
  // A page from before 1.6.0 asks with GET: it is told to reload, and nothing is shown.
  const old = await ana.json(`/api/w/ws-data/keys/${anaKey}/secret`);
  assert.deepEqual([old.status, old.body.code], [409, 'RELOAD']);
  const off = await portalAs('ana.lee@example.com');
  let r = await off.reveal(anaKey);
  assert.deepEqual([r.status, r.body.code], [409, 'DELIVERY_OFF']);
  assert.equal((await off.json('/api/w/ws-data/keys')).body.find(k => k.id === anaKey).sealed, false, 'not offered without the delivery key');
  const wrong = await portalAs('ana.lee@example.com', { KEY_DELIVERY_KEY: newDeliveryKey() });
  r = await wrong.reveal(anaKey);
  assert.deepEqual([r.status, r.body.code], [409, 'NOT_SEALED']);
  // A key made elsewhere carries no sealed value.
  const sarah = await portalAs('sarah.chen@example.com', deliveryEnv());
  r = await sarah.reveal('k7d8');
  assert.deepEqual([r.status, r.body.code], [409, 'NOT_SEALED']);
  assert.equal((await sarah.json('/api/w/ws-data/keys')).body.find(k => k.id === 'k7d8').sealed, false);
});

test('the portal takes at most 20 tries a minute from a person', async () => {
  const ana = await portalAs('ana.lee@example.com', deliveryEnv());   // its own memory: the key is unshown here
  assert.equal((await ana.reveal(anaKey)).status, 200);
  for (let i = 1; i < 20; i++) assert.equal((await ana.reveal(anaKey)).status, 410);
  assert.equal((await ana.reveal(anaKey)).status, 429);
});

test('new keys go only to people the console can name, with a plain name', async () => {
  let r = await post('/api/keys/create', { workspaceId: 'ws-quant', userId: 'u-tom', name: 'Personal key' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /synced into this workspace/);
  r = await post('/api/keys/create', { workspaceId: 'ws-data', userId: 'u-marco', name: 'Personal key' });
  assert.match(r.body.error, /synced into this workspace/, 'marco is in another workspace');
  r = await post('/api/keys/create', { workspaceId: 'ws-data', userId: 'gu-ana', name: '<script>' });
  assert.match(r.body.error, /Name the key/);
  r = await post('/api/keys/create', { workspaceId: 'ws-nope', userId: 'gu-ana', name: 'Personal key' });
  assert.match(r.body.error, /cannot reach this workspace/);
});

test('a key whose value cannot be sealed is deleted again', async () => {
  const before = keysOf('gu-ana').length;
  mock.state.failPut = true;
  const r = await post('/api/keys/create', { workspaceId: 'ws-data', userId: 'gu-ana', name: 'Second key' });
  mock.state.failPut = false;
  assert.equal(r.status, 400);
  assert.equal(keysOf('gu-ana').length, before);
});

test('rotate seals a new value, which can be shown once more; a second rotate waits for the window', async () => {
  const log = () => JSON.parse(fs.readFileSync(path.join(dir, 'portal-state', 'reveals.json'), 'utf8'));
  const before = Object.keys(log());
  assert.equal(before.length, 1);
  let r = await post('/api/keys/rotate', { workspaceId: 'ws-data', keyId: anaKey });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Date.parse(r.body.oldWorksUntil) > Date.now() + 29 * 60_000);
  assert.equal(mock.state.calls.findLast(c => c.path.endsWith('/rotate')).body.key_transition_period_ms, 1_800_000);
  const ana = await portalAs('ana.lee@example.com', shared());
  assert.equal((await ana.json('/api/w/ws-data/keys')).body.find(k => k.id === anaKey).sealed, true);
  const s = (await ana.reveal(anaKey)).body.secret;
  assert.match(s, /^sk-mock-/);
  assert.notEqual(s, firstSecret);
  assert.equal((await ana.reveal(anaKey)).status, 410);
  // The old sealed value is no longer on any key, but it was recorded moments ago: the log keeps it until a later
  // claim can retire it, then drop it (reveals.js prune), and adds the new one.
  const after = Object.keys(log());
  assert.equal(after.length, 2);
  assert.ok(after.includes(before[0]));
  assert.ok(after.every(e => e.startsWith(`ws-data/${anaKey}/`)));
  r = await post('/api/keys/rotate', { workspaceId: 'ws-data', keyId: anaKey });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /less than 30 minutes ago/);
});

test('a rotated value that cannot be delivered says when the old one stops', async () => {
  mockKey(anaKey).transitionUntil = 0;
  mock.state.failPut = true;
  const r = await post('/api/keys/rotate', { workspaceId: 'ws-data', keyId: anaKey });
  mock.state.failPut = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /rotated, but its new value could not be delivered\. The old value works until \d\d:\d\d UTC/);
});

test('only personal keys in the chosen workspace can be changed', async () => {
  for (const [workspaceId, keyId] of [['ws-data', 'kaf1'], ['ws-data', 'k1a2'], ['ws-quant', anaKey]]) {
    const r = await post('/api/keys/revoke', { workspaceId, keyId });
    assert.equal(r.status, 400, `${workspaceId} ${keyId}`);
  }
  assert.ok(mockKey('kaf1') && mockKey('k1a2') && mockKey(anaKey));
  assert.match((await post('/api/keys/revoke', { workspaceId: 'ws-data', keyId: '../x' })).body.error, /Choose a key/);
});

test('an end date is between an hour and a year away', async () => {
  const at = new Date(Date.now() + 30 * 86_400_000).toISOString();
  let r = await post('/api/keys/expire', { workspaceId: 'ws-data', keyId: anaKey, expiresAt: at });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(mockKey(anaKey).expires_at, at);
  for (const [v, msg] of [[new Date(Date.now() - 60_000).toISOString(), /at least an hour/], [new Date(Date.now() + 400 * 86_400_000).toISOString(), /within a year/],
    ['soon', /not a date/], ['', /Choose an end date/]]) {
    r = await post('/api/keys/expire', { workspaceId: 'ws-data', keyId: anaKey, expiresAt: v });
    assert.equal(r.status, 400);
    assert.match(r.body.error, msg);
  }
});

test('revoke deletes the key; make keys for all gives one to each person without one', async () => {
  let r = await post('/api/keys/revoke', { workspaceId: 'ws-data', keyId: anaKey });
  assert.equal(r.status, 200);
  assert.equal(mockKey(anaKey), undefined);
  r = await post('/api/keys/create-missing', { workspaceId: 'ws-data' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, made: 1, failed: [] });
  const [k] = keysOf('gu-ana');
  assert.equal(k.name, 'Personal key');
  assert.ok(isSealed(k.description));
  r = await post('/api/keys/create-missing', { workspaceId: 'ws-data' });
  assert.equal(r.body.made, 0);
});

test('every change is in the audit log beside the config, with no key value', async () => {
  const lines = auditLines();
  const events = new Set(lines.map(l => `${l.audit}:${l.outcome}`));
  for (const e of ['key.create:ok', 'key.create:error', 'key.rotate:ok', 'key.rotate:error', 'key.rotate:partial', 'key.expire:ok', 'key.revoke:ok']) assert.ok(events.has(e), e);
  const raw = fs.readFileSync(path.join(dir, 'audit.log'), 'utf8');
  assert.ok(!raw.includes('sk-mock-'));
  assert.ok(!raw.includes(cfg().portal.deliveryKey));
  assert.equal(fs.statSync(path.join(dir, 'audit.log')).mode & 0o777, 0o600);
});

test('the deploy check says whether the deployed portal holds the delivery key and records what it shows', async () => {
  const portal = extra => createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'ana.lee@example.com', ...extra });
  const live = portal(shared()), stale = portal({}), forgetful = portal(deliveryEnv());   // memory only
  for (const s of [live, stale, forgetful]) { await new Promise(r => s.listen(0, '127.0.0.1', r)); servers.push(s); }
  const check = async s => (await post('/api/deploy/check', { url: `http://127.0.0.1:${s.address().port}` })).body.checks.find(c => c.name === 'Keys reach people');
  assert.match((await check(stale)).detail, /KEY_DELIVERY_KEY/);
  assert.equal((await get('/api/keys')).body.delivery, 'not_deployed');
  const mem = await check(forgetful);
  assert.deepEqual([mem.ok, /only in memory/.test(mem.detail)], [false, true]);
  assert.equal((await get('/api/keys')).body.delivery, 'not_deployed');
  assert.equal((await check(live)).ok, true);
  assert.equal((await get('/api/keys')).body.delivery, 'deployed');
});

test('the deploy check says when the portal is up but its service account is refused', async () => {
  const bad = createApp({ ...mock.env, SCM_CLIENT_SECRET: 'wrong', GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'ana.lee@example.com' });
  await new Promise(r => bad.listen(0, '127.0.0.1', r));
  servers.push(bad);
  await bad.warm();
  const up = (await post('/api/deploy/check', { url: `http://127.0.0.1:${bad.address().port}` })).body.checks.find(c => c.name === 'Portal is up');
  assert.equal(up.ok, false);
  assert.match(up.detail, /Strata Cloud Manager refuses its service account\. Check SCM_CLIENT_ID, SCM_CLIENT_SECRET and SCM_TSG_ID/);
});

test('removing the key admin hides Keys but keeps the delivery key, so delivered keys still open', async () => {
  const key = cfg().portal.deliveryKey;
  const r = await post('/api/setup/keyadmin', { remove: true });
  assert.equal(r.status, 200);
  assert.equal((await get('/api/admin/me')).body.keyAdmin, false);
  assert.equal(cfg().keyAdmin.clientSecret, '');
  assert.equal(cfg().portal.deliveryKey, key);
  assert.equal((await get('/api/keys')).status, 400);
});
