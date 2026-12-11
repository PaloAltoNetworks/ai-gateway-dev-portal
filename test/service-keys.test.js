// Service keys handed to people, end to end over HTTP: the console sets which default-metadata labels name a
// service key's owners, and what identifiers in those labels stand for; the key admin rotates a service key
// to hand it off, sealing the new value for the user portal; there, every owner can show it as often as they
// need, and nobody else sees the key at all. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject } from '../src/console/config.js';
import { createApp } from '../src/portal/server.js';
import { parseServiceKeys, serviceKeyLabels } from '../src/shared/gateway.js';
import { isSealed, newDeliveryKey } from '../src/shared/seal.js';

const TOKEN = 'service-keys-test-token-0123456789abcdef0123';
const SECRET = 'test-secret-test-secret-test-secret';
const OWNERS = { 'Team-Data': ['Sarah.Chen@example.com', 'diane.kowalski@example.com'] };
let mock, dir, configPath, server, base, auth;
const servers = [];

before(async () => {
  mock = await startMockMgmtPlane();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-service-keys-'));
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
const auditLines = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

// The user portal as one person, with the settings the console would deploy (or extra in their place).
async function portalAs(email, extra = envObject(cfg())) {
  const { NODE_ENV: _n, PUBLIC_URL: _p, ...env } = extra;
  const app = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: email, ...env });
  await new Promise(r => app.listen(0, r));
  servers.push(app);
  const at = `http://localhost:${app.address().port}`;
  const cookie = (await fetch(`${at}/auth/login`, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const json = async p => { const r = await fetch(at + p, { headers: { cookie } }); return { status: r.status, body: await r.json() }; };
  const reveal = async (keyId, ws = 'ws-data', headers = {}) => {
    const r = await fetch(`${at}/api/w/${ws}/service-keys/${keyId}/reveal`, { method: 'POST', headers: { cookie, origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin', ...headers } });
    return { status: r.status, headers: r.headers, body: await r.json() };
  };
  return { json, reveal };
}

/* ── Who a service key belongs to ── */

// An owner label such as __proto__ is a name like any other, not a crash.
test('an identifier named __proto__ or constructor is only a name', () => {
  const settings = parseServiceKeys('service_owner', '{"__proto__":["ana.lee@example.com"],"constructor":["tom@example.com"]}');
  assert.deepEqual(serviceKeyLabels({ service_owner: '__proto__ constructor toString' }, settings), [
    { key: 'service_owner', value: '__proto__ constructor toString', emails: ['ana.lee@example.com', 'tom@example.com'], unknown: ['tostring'] }]);
  assert.deepEqual(serviceKeyLabels({ service_owner: 'constructor' }, { metadataKeys: ['service_owner'], owners: {} }),
    [{ key: 'service_owner', value: 'constructor', emails: [], unknown: ['constructor'] }]);
});

test('a label names its owners by email, or by an identifier mapped to emails, in any case, several at once', () => {
  const settings = parseServiceKeys('service_owner, team', JSON.stringify(OWNERS));
  assert.deepEqual({ ...settings, owners: { ...settings.owners } }, { metadataKeys: ['service_owner', 'team'], owners: { 'team-data': ['sarah.chen@example.com', 'diane.kowalski@example.com'] } });
  assert.deepEqual(serviceKeyLabels({ service_owner: 'TEAM-DATA; Ana.Lee@example.com ops', environment: 'x' }, settings), [
    { key: 'service_owner', value: 'TEAM-DATA; Ana.Lee@example.com ops', emails: ['sarah.chen@example.com', 'diane.kowalski@example.com', 'ana.lee@example.com'], unknown: ['ops'] },
  ]);
  assert.deepEqual(serviceKeyLabels({ team: 'team-data', service_owner: ' ' }, settings).map(l => l.key), ['team'], 'an empty label is no label');
  assert.deepEqual(serviceKeyLabels({ environment: 'Production' }, settings), []);
  assert.deepEqual(serviceKeyLabels({ service_owner: 'x@example.com' }, { metadataKeys: [] }), [], 'nothing without settings');
  assert.deepEqual({ ...parseServiceKeys('', ''), owners: { ...parseServiceKeys('', '').owners } }, { metadataKeys: [], owners: {} });
  assert.throws(() => parseServiceKeys('service owner'), /not a metadata key name/);
  assert.throws(() => parseServiceKeys('service_owner', '{oops'), /must be JSON/);
  assert.throws(() => parseServiceKeys('service_owner', '["a"]'), /JSON object/);
  assert.throws(() => parseServiceKeys('service_owner', '{"team":["not-an-email"]}'), /not an email/);
});

test('the portal refuses SERVICE_KEY_METADATA or SERVICE_KEY_OWNERS it cannot read', () => {
  const env = { ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'a@b.c' };
  assert.throws(() => createApp({ ...env, SERVICE_KEY_METADATA: 'owner;x' }), /SERVICE_KEY_METADATA/);
  assert.throws(() => createApp({ ...env, SERVICE_KEY_METADATA: 'owner', SERVICE_KEY_OWNERS: 'nope' }), /SERVICE_KEY_OWNERS/);
});

/* ── Console: settings ── */

test('setup: service account, gateway and key admin', async () => {
  for (const [p, b] of [['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: 'https://gateway.example.com/v1', portalName: 'AI User Portal', skipCheck: true }],
    ['/api/setup/keyadmin', mock.keyAdmin], ['/api/setup/done', {}]]) {
    const r = await post(p, b);
    assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`);
  }
  const r = await get('/api/keys?workspace=ws-data');
  assert.deepEqual([r.body.serviceKeys, r.body.services], [false, []], 'no service keys until they are set up');
});

test('settings are checked: at least one metadata key, plain identifiers, real emails', async () => {
  const cases = [
    [{ metadataKeys: [] }, /at least one metadata key/],
    [{ metadataKeys: ['service owner'] }, /not a metadata key/],
    [{ metadataKeys: Array.from({ length: 11 }, (_, i) => `k${i}`) }, /up to 10/],
    [{ metadataKeys: ['service_owner'], owners: ['a'] }, /map identifiers to email/],
    [{ metadataKeys: ['service_owner'], owners: { 'team data': ['a@example.com'] } }, /cannot contain spaces/],
    [{ metadataKeys: ['service_owner'], owners: { "o'brien": ['a@example.com'] } }, /quotes/],
    [{ metadataKeys: ['service_owner'], owners: { team: ['nope'] } }, /nope, for team, is not an email/],
    [{ metadataKeys: ['service_owner'], owners: { team: [] } }, /team has no email/],
  ];
  for (const [b, re] of cases) {
    for (const p of ['/api/setup/servicekeys/preview', '/api/setup/servicekeys']) {
      const r = await post(p, b);
      assert.equal(r.status, 400, `${p} ${JSON.stringify(b)}`);
      assert.match(r.body.error, re);
    }
  }
  assert.equal(cfg().steps.servicekeys, undefined);
});

test('preview shows, before saving, every service key the settings hand off and who it reaches', async () => {
  let r = await post('/api/setup/servicekeys/preview', { metadataKeys: ['service_owner'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.keys.map(k => [k.workspace, k.name, k.people, k.unknown]), [
    ['Data Platform', 'etl-service', [], ['team-data']],
    ['Quant Research', 'risk-scoring', ['sarah.chen@example.com'], []],
  ]);
  r = await post('/api/setup/servicekeys/preview', { metadataKeys: ['service_owner'], owners: OWNERS });
  assert.deepEqual(r.body.keys[0].people, ['diane.kowalski@example.com', 'sarah.chen@example.com']);
  assert.deepEqual(r.body.keys[0].unknown, []);
  assert.ok(!JSON.stringify(r.body).includes('sk-mock-'), 'no key values');
  assert.equal(cfg().steps.servicekeys, undefined, 'preview saves nothing');
});

test('saving puts the settings in every deploy file, lowercased, and Keys lists the labelled service keys', async () => {
  const r = await post('/api/setup/servicekeys', { metadataKeys: ['service_owner', 'service_owner'], owners: OWNERS });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = cfg();
  assert.deepEqual(c.serviceKeys, { metadataKeys: ['service_owner'], owners: { 'team-data': ['sarah.chen@example.com', 'diane.kowalski@example.com'] } });
  assert.ok(c.steps.servicekeys);
  assert.deepEqual((await get('/api/setup')).body.values.serviceKeys, c.serviceKeys);
  const env = envObject(c);
  assert.equal(env.SERVICE_KEY_METADATA, 'service_owner');
  assert.deepEqual(JSON.parse(env.SERVICE_KEY_OWNERS), c.serviceKeys.owners);
  for (const target of ['docker', 'kubernetes', 'linux']) {
    const files = JSON.stringify((await get(`/api/deploy?target=${target}`)).body);
    assert.ok(files.includes('SERVICE_KEY_METADATA') && files.includes('SERVICE_KEY_OWNERS'), target);
  }
  const k = await get('/api/keys?workspace=ws-data');
  assert.equal(k.body.serviceKeys, true);
  assert.deepEqual(k.body.services.map(s => [s.id, s.labels, s.people, s.sealed]), [
    ['kaf1', [{ key: 'service_owner', value: 'team-data' }], ['diane.kowalski@example.com', 'sarah.chen@example.com'], false],
  ]);
});

test('a service key list SCM refuses leaves people\'s keys on Keys and says so in its own section', async () => {
  mock.state.serviceKeysDenied = 'ws-quant';   // a workspace whose lists are not cached yet
  const r = await get('/api/keys?workspace=ws-quant');
  mock.state.serviceKeysDenied = null;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.people.some(p => p.keys.length), 'people and their keys still load');
  assert.deepEqual(r.body.services, []);
  assert.match(r.body.servicesError, /cannot change keys in this workspace|would not list the service keys/);
});

/* ── Hand-off ── */

let firstSecret;

test('hand off rotates the key and seals its new value into the description; the console never sees it', async () => {
  const r = await post('/api/keys/hand-off', { workspaceId: 'ws-data', keyId: 'kaf1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Date.parse(r.body.oldWorksUntil) > Date.now() + 29 * 60_000);
  assert.deepEqual(r.body.people, ['sarah.chen@example.com', 'diane.kowalski@example.com']);
  assert.ok(!JSON.stringify(r.body).includes('sk-mock-'));
  const rotate = mock.state.calls.findLast(c => c.path === '/api-keys/service/kaf1/rotate');
  assert.equal(rotate.body.key_transition_period_ms, 1_800_000);
  const k = mockKey('kaf1');
  assert.ok(isSealed(k.description) && !k.description.includes('sk-mock-'));
  assert.equal(k.defaults.metadata.service_owner, 'team-data', 'the label stays');
  const line = auditLines().findLast(l => l.audit === 'servicekey.rotate');
  assert.deepEqual([line.outcome, line.key_id, line.people], ['ok', 'kaf1', ['sarah.chen@example.com', 'diane.kowalski@example.com']]);
  assert.ok(!fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').includes('sk-mock-'));
});

test('hand off takes only a labelled service key in the chosen workspace', async () => {
  mock.state.keys.push({ ...mockKey('kaf1'), id: 'knol', name: 'no-label', description: '', last_rotated_at: null, defaults: { metadata: { environment: 'Production' } } });
  const cases = [
    [{ workspaceId: 'ws-data', keyId: 'knol' }, /No one could see this key.*service_owner label/],
    [{ workspaceId: 'ws-data', keyId: 'k7d8' }, /not a service key|no longer exists/],
    [{ workspaceId: 'ws-quant', keyId: 'kaf1' }, /not a service key|no longer exists/],
    [{ workspaceId: 'ws-data', keyId: '../user/k7d8' }, /Choose a key/],
    [{ workspaceId: 'ws-elsewhere', keyId: 'kaf1' }, /cannot reach this workspace/],
  ];
  for (const [b, re] of cases) {
    const r = await post('/api/keys/hand-off', b);
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.match(r.body.error, re);
  }
  assert.equal(mockKey('knol').description, '', 'nothing changed');
  assert.equal(mockKey('knol').last_rotated_at, null);
  mock.state.keys = mock.state.keys.filter(k => k.id !== 'knol');
});

test('a hand-off whose value cannot be sealed says when the old value stops', async () => {
  mockKey('ksv2').transitionUntil = 0;
  mock.state.failPut = true;
  const r = await post('/api/keys/hand-off', { workspaceId: 'ws-quant', keyId: 'ksv2' });
  mock.state.failPut = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /rotated, but its new value could not be handed off\. The old value works until \d\d:\d\d UTC/);
  assert.ok(auditLines().some(l => l.audit === 'servicekey.rotate' && l.key_id === 'ksv2' && l.outcome === 'partial'));
});

/* ── Portal ── */

test('every owner sees the key with its label and can show it as often as they need, uncached', async () => {
  for (const email of ['sarah.chen@example.com', 'diane.kowalski@example.com']) {
    const p = await portalAs(email);
    assert.equal((await p.json('/api/me')).body.config.serviceKeys, true);
    const list = await p.json('/api/w/ws-data/service-keys');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map(k => [k.id, k.labels, k.showable]), [['kaf1', [{ key: 'service_owner', value: 'team-data' }], true]]);
    for (const field of ['sealId', 'sealed', 'description', 'user_id', 'owner']) assert.ok(!(field in list.body[0]), field);
    assert.ok(!JSON.stringify(list.body).includes('kowalski') || email.startsWith('diane'), 'no other owner\'s email');
    for (let i = 0; i < 3; i++) {
      const r = await p.reveal('kaf1');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.match(r.body.secret, /^sk-mock-[0-9a-f]{24}$/);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      if (firstSecret) assert.equal(r.body.secret, firstSecret);
      firstSecret = r.body.secret;
    }
  }
  // Their personal keys still show once, as before; a service key is not on that list.
  const sarah = await portalAs('sarah.chen@example.com');
  assert.ok(!(await sarah.json('/api/w/ws-data/keys')).body.some(k => k.id === 'kaf1'));
});

test('anyone the label does not name sees nothing, and gets 404 for the key', async () => {
  const ana = await portalAs('ana.lee@example.com');
  assert.deepEqual((await ana.json('/api/w/ws-data/service-keys')).body, []);
  assert.equal((await ana.reveal('kaf1')).status, 404);
  const marco = await portalAs('marco.ruiz@example.com');
  assert.deepEqual((await marco.json('/api/w/ws-quant/service-keys')).body, [], 'risk-scoring names Sarah only');
  assert.equal((await marco.reveal('ksv2', 'ws-quant')).status, 404);
  assert.equal((await marco.json('/api/w/ws-data/service-keys')).status, 404, 'not a member of the workspace');
  assert.equal((await marco.reveal('kaf1')).status, 404);
});

test('the portal refuses another site, a portal without the delivery key, and a value copied onto another key', async () => {
  const sarah = await portalAs('sarah.chen@example.com');
  for (const site of ['cross-site', 'same-site']) assert.equal((await sarah.reveal('kaf1', 'ws-data', { 'sec-fetch-site': site })).status, 403);
  assert.equal((await sarah.reveal('kaf1', 'ws-data', { origin: 'https://elsewhere.example.com' })).status, 403);
  const { KEY_DELIVERY_KEY: _k, ...noDelivery } = envObject(cfg());
  const off = await portalAs('sarah.chen@example.com', noDelivery);
  assert.equal((await off.json('/api/w/ws-data/service-keys')).body[0].showable, false);
  let r = await off.reveal('kaf1');
  assert.deepEqual([r.status, r.body.code], [409, 'DELIVERY_OFF']);
  const wrong = await portalAs('sarah.chen@example.com', { ...envObject(cfg()), KEY_DELIVERY_KEY: newDeliveryKey() });
  r = await wrong.reveal('kaf1');
  assert.deepEqual([r.status, r.body.code], [409, 'NOT_SEALED']);
  // risk-scoring has no sealed value yet (its hand-off failed above): listed, but not showable.
  assert.deepEqual((await sarah.json('/api/w/ws-quant/service-keys')).body.map(k => [k.id, k.showable]), [['ksv2', false]]);
  r = await sarah.reveal('ksv2', 'ws-quant');
  assert.deepEqual([r.status, r.body.code], [409, 'NOT_SEALED']);
  // A sealed value is bound to its own key: copied onto risk-scoring, it does not open.
  mockKey('ksv2').description = mockKey('kaf1').description;
  r = await sarah.reveal('ksv2', 'ws-quant');
  assert.deepEqual([r.status, r.body.code], [409, 'NOT_SEALED']);
  mockKey('ksv2').description = '';
});

test('each showing is in the portal log, with who, which key and its label, and never the value', async () => {
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { await (await portalAs('diane.kowalski@example.com')).reveal('kaf1'); } finally { console.log = log; }
  const line = lines.map(l => JSON.parse(l)).find(l => l.audit === 'servicekey.reveal');
  assert.deepEqual([line.outcome, line.actor, line.ws, line.key_id, line.labels], ['ok', 'diane.kowalski@example.com', 'ws-data', 'kaf1', ['service_owner=team-data']]);
  assert.ok(!lines.some(l => l.includes(firstSecret)));
});

/* ── Making a service key ── */

test('the key admin makes a service key for the people it names; its value is sealed for them, and the console never sees it', async () => {
  const before = mock.state.keys.length;
  const r = await post('/api/keys/service', { workspaceId: 'ws-data', name: 'billing-service', owners: ['Team-Data', 'Ana.Lee@example.com', 'team-data'],
    expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.people, ['sarah.chen@example.com', 'diane.kowalski@example.com', 'ana.lee@example.com']);
  assert.ok(!JSON.stringify(r.body).includes('sk-mock-'));
  assert.equal(mock.state.keys.length, before + 1);
  const k = mockKey(r.body.id);
  assert.equal(k.type, 'workspace-service');
  assert.equal(k.name, 'billing-service');
  assert.equal(k.user_id, null);
  assert.deepEqual(k.scopes, ['completions.write']);
  assert.deepEqual(k.defaults.metadata, { aiup: '1', service_owner: 'team-data, ana.lee@example.com' });
  assert.ok(Date.parse(k.expires_at) > Date.now() + 29 * 86_400_000);
  assert.ok(isSealed(k.description) && !k.description.includes('sk-mock-'));
  const made = mock.state.calls.findLast(c => c.method === 'POST' && c.path === '/api-keys/service');
  assert.equal(made.body.workspace_id, 'ws-data');
  const line = auditLines().findLast(l => l.audit === 'servicekey.create');
  assert.deepEqual([line.outcome, line.key_id, line.label, line.people], ['ok', r.body.id, 'service_owner', r.body.people]);
  assert.ok(!fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').includes('sk-mock-'));
  // Keys lists it as handed off, and each owner can show it in the user portal.
  const keys = await get('/api/keys?workspace=ws-data');
  assert.ok(keys.body.services.some(x => x.id === r.body.id && x.sealed));
  assert.deepEqual(keys.body.labelKeys, ['service_owner']);
  assert.deepEqual(keys.body.identifiers, ['team-data']);
  for (const email of ['diane.kowalski@example.com', 'ana.lee@example.com']) {
    const p = await portalAs(email);
    const list = await p.json('/api/w/ws-data/service-keys');
    assert.ok(list.body.some(x => x.id === r.body.id && x.showable), email);
    const shown = await p.reveal(r.body.id);
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    assert.match(shown.body.secret, /^sk-mock-[0-9a-f]{24}$/);
  }
});

test('a new service key needs a plain name, owners the console knows and one of the labels', async () => {
  const before = mock.state.keys.length;
  const ok = { workspaceId: 'ws-data', name: 'reports', owners: ['team-data'] };
  const cases = [
    [{ ...ok, name: '' }, /Key name/],
    [{ ...ok, name: 'reports/2026' }, /Name the key with up to 60 letters/],
    [{ ...ok, owners: [] }, /Name at least one owner/],
    [{ ...ok, owners: ['ops', 'not-an-email@'] }, /ops, not-an-email@ are not email addresses or identifiers from your list/],
    [{ ...ok, owners: Array.from({ length: 21 }, (_, i) => `p${i}@example.com`) }, /up to 20 owners/],
    [{ ...ok, label: 'team' }, /Choose one of your labels: service_owner/],
    [{ ...ok, expiresAt: new Date(Date.now() + 60_000).toISOString() }, /at least an hour from now/],
    [{ ...ok, workspaceId: 'ws-elsewhere' }, /cannot reach this workspace/],
  ];
  for (const [b, re] of cases) {
    const r = await post('/api/keys/service', b);
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.match(r.body.error, re);
  }
  assert.equal(mock.state.keys.length, before, 'nothing made');
});

test('a new service key whose value cannot be sealed stays, with its label, and a hand-off gives it one', async () => {
  mock.state.failPut = true;
  const r = await post('/api/keys/service', { workspaceId: 'ws-quant', name: 'nightly-batch', owners: 'sarah.chen@example.com' });
  mock.state.failPut = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /nightly-batch was made, but its value could not be handed off\. Hand it off from the list/);
  const k = mock.state.keys.find(x => x.name === 'nightly-batch');
  assert.equal(k.description, 'Made in AI User Portal');
  assert.equal(k.defaults.metadata.service_owner, 'sarah.chen@example.com');
  assert.ok(auditLines().some(l => l.audit === 'servicekey.create' && l.key_id === k.id && l.outcome === 'partial'));
  const h = await post('/api/keys/hand-off', { workspaceId: 'ws-quant', keyId: k.id });
  assert.equal(h.status, 200, JSON.stringify(h.body));
  assert.ok(isSealed(mockKey(k.id).description));
});

test('a portal without the settings lists no service keys and reads none from Strata Cloud Manager', async () => {
  const { SERVICE_KEY_METADATA: _m, SERVICE_KEY_OWNERS: _o, ...env } = envObject(cfg());
  const sarah = await portalAs('sarah.chen@example.com', env);
  assert.equal((await sarah.json('/api/me')).body.config.serviceKeys, false);
  const from = mock.state.calls.length;
  assert.deepEqual((await sarah.json('/api/w/ws-data/service-keys')).body, []);
  assert.equal((await sarah.reveal('kaf1')).status, 404);
  assert.ok(!mock.state.calls.slice(from).some(c => c.path.startsWith('/api-keys/service')));
});

test('removing the settings takes them out of the deploy files', async () => {
  const r = await post('/api/setup/servicekeys', { remove: true });
  assert.equal(r.status, 200);
  assert.deepEqual(cfg().serviceKeys, { metadataKeys: [], owners: {} });
  assert.equal(cfg().steps.servicekeys, undefined);
  const env = envObject(cfg());
  assert.ok(!env.SERVICE_KEY_METADATA && !env.SERVICE_KEY_OWNERS);
  const h = await post('/api/keys/hand-off', { workspaceId: 'ws-data', keyId: 'kaf1' });
  assert.equal(h.status, 400);
  assert.match(h.body.error, /Set up Service keys/);
  const m = await post('/api/keys/service', { workspaceId: 'ws-data', name: 'reports', owners: ['sarah.chen@example.com'] });
  assert.equal(m.status, 400);
  assert.match(m.body.error, /Set up Service keys/);
});
