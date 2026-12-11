// The scan: what the console reads about a tenant (directory sync, the Cloud Identity Engine, JWT trust, roles),
// which track setup takes from it, and the plan it shows. classify(), plan() and the JWKS helpers are pure; the
// rest runs over HTTP against the stand-in management plane, with the user portal's View Only account.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig } from '../src/console/config.js';
import { classify, directoryOf, issuerFromJwks, jwksKind, DEMO_DIRECTORY } from '../src/console/scan.js';
import { plan, suggestMappings, directoryToConnect } from '../src/console/plan.js';
import { CONSOLE_ROUTES, PORTAL_ROUTES, SCAN_ROUTES, allowedCall } from '../src/shared/gateway.js';

const TOKEN = 'test-scan-token-0123456789abcdef0123456789ab';
let mock, dir, configPath, server, base, auth, seed;

before(async () => {
  mock = await startMockMgmtPlane();
  seed = structuredClone({ cie: mock.state.cie, sync: mock.state.sync, auth: mock.state.auth, workspaces: mock.state.workspaces });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-scan-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: mock.endpoints });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await s.json()).session}`;
});
after(async () => {
  server.closeAllConnections?.(); await new Promise(r => server.close(r));
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
// Every test starts from the seeded tenant: synced from corp.example.com, one group mapped.
beforeEach(() => { Object.assign(mock.state, structuredClone(seed)); });

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const scan = () => call('GET', '/api/setup/scan');

/* ── Pure: tracks ── */
const profile = (over = {}) => {
  const p = {
    cie: { tenant: true, region: 'americas', directories: [] },
    sync: { connected: null, attribute: null, mappedGroups: 0, syncedUsers: 0, groups: [], mappings: [], last: null, demo: false },
    workspaces: { total: 2, list: [{ id: 'w1', name: 'Data Platform' }, { id: 'w2', name: 'Research' }], members: {} },
    jwt: { kids: [], consoleKids: [], outsideKids: [], jwksUrl: null, jwksKind: null, issuer: null, trust: false },
    account: { roles: ['view_only_admin'], superuser: false, viewOnly: true }, problems: {},
  };
  for (const [k, v] of Object.entries(over)) p[k] = { ...p[k], ...v };
  return p;
};
const ready = (name, users = 5, extra = {}) => ({ id: `d-${name}`, name, type: 'okta', users, groups: 2, status: 'cache_applied', ready: true, waiting: false, demo: false, ...extra });

test('classify: A when sync is connected, groups are mapped and people are synced', () => {
  const r = classify(profile({ sync: { connected: 'corp', mappedGroups: 2, syncedUsers: 3 } }));
  assert.equal(r.track, 'ready');
  assert.match(r.why[0], /corp directory: 2 groups are mapped to workspaces and 3 people are synced/);
});

test('classify: B when connected but nothing is mapped, or mapped but no one synced', () => {
  assert.equal(classify(profile({ sync: { connected: 'corp' } })).track, 'finish-sync');
  assert.match(classify(profile({ sync: { connected: 'corp' } })).why[0], /no group is mapped/);
  assert.match(classify(profile({ sync: { connected: 'corp', mappedGroups: 1 } })).why[0], /no one is synced yet/);
});

test('classify: B when a directory with people is ready but not connected; the largest is suggested', () => {
  const p = profile({ cie: { directories: [ready('small', 2), ready('big', 40), ready('empty', 0)] } });
  assert.equal(classify(p).track, 'finish-sync');
  assert.match(classify(p).why[0], /3 directories|2 directories/);
  assert.equal(directoryToConnect(p).name, 'big');
});

test('classify: C when no directory has people, or only the console\'s demo directory exists', () => {
  assert.equal(classify(profile()).track, 'demo');
  assert.match(classify(profile()).why[0], /no directory yet/);
  assert.equal(classify(profile({ cie: { directories: [ready(DEMO_DIRECTORY, 4, { demo: true })] } })).track, 'demo');
  // A directory still waiting for its first full sync cannot be connected.
  assert.equal(classify(profile({ cie: { directories: [{ ...ready('new', 3), ready: false, waiting: true, status: 'waiting_initial_sync' }] } })).track, 'demo');
});

test('classify: C when AI Gateway syncs from the console\'s demo directory and this setup has not built the demo there', () => {
  const demo = over => profile({ cie: { directories: [ready(DEMO_DIRECTORY, 4, { demo: true })] }, sync: { connected: DEMO_DIRECTORY, demo: true, ...over } });
  // Connected by hand, nothing mapped: the demo build maps, syncs and adds sign-in and tokens, where finishing sync would not.
  assert.equal(classify(demo()).track, 'demo');
  assert.match(classify(demo()).why[0], /the console's demo directory, but no group is mapped to a workspace yet\./);
  assert.match(classify(demo({ mappedGroups: 2 })).why[0], /but no one is synced yet\./);
  // Ready, but built by another setup: its sign-in provider is not running here.
  const ready2 = demo({ mappedGroups: 2, syncedUsers: 4 });
  assert.equal(classify(ready2).track, 'demo');
  assert.match(classify(ready2).why[0], /this setup has not started its sign-in provider/);
  // Built by this setup and ready: done.
  assert.equal(classify(ready2, { demoBuilt: true }).track, 'ready');
  assert.equal(classify(demo(), { demoBuilt: true }).track, 'demo');
});

test('classify: D without a Cloud Identity Engine; no track when the scan could not tell', () => {
  assert.equal(classify(profile({ cie: { tenant: false } })).track, 'activate-cie');
  const unknown = classify(profile({ cie: { tenant: null } }));
  assert.equal(unknown.track, null);
  assert.match(unknown.why[0], /cannot tell/);
});

test('directoryOf: ready only when the cache is built; the demo directory is recognised by name', () => {
  const d = directoryOf({ directoryId: 'x', domain: DEMO_DIRECTORY, provider: 'cie_directory', status: { description: 'waiting_initial_sync' }, count: [] });
  assert.deepEqual([d.ready, d.waiting, d.demo, d.users], [false, true, true, 0]);
  assert.equal(directoryOf({ directoryId: 'y', domain: 'corp', status: { description: 'cache_applied' }, count: { user: 3, group: 1 } }).ready, true);
});

/* ── Pure: JWT trust ── */
test('jwksKind: keys on paloaltonetworks.com are the platform\'s, anything else is the customer\'s', () => {
  assert.equal(jwksKind('https://keys.paloaltonetworks.com/acme/jwks'), 'platform');
  assert.equal(jwksKind('https://login.microsoftonline.com/t/discovery/v2.0/keys'), 'custom');
  assert.equal(jwksKind('https://paloaltonetworks.com.evil.example/keys'), 'custom');
  assert.equal(jwksKind(null), null);
  assert.equal(jwksKind('not a url'), null);
});

test('issuerFromJwks: the issuer behind each provider\'s JWKS URL', () => {
  const cases = [
    ['https://login.microsoftonline.com/0f2a/discovery/v2.0/keys', 'Entra ID', 'https://login.microsoftonline.com/0f2a/v2.0'],
    ['https://login.microsoftonline.com/0f2a/discovery/keys', 'Entra ID', 'https://sts.windows.net/0f2a/'],
    ['https://acme.okta.com/oauth2/default/v1/keys', 'Okta', 'https://acme.okta.com/oauth2/default'],
    ['https://acme.okta.com/oauth2/v1/keys', 'Okta', 'https://acme.okta.com'],
    ['https://sso.example.com/auth/realms/corp/protocol/openid-connect/certs', 'Keycloak', 'https://sso.example.com/auth/realms/corp'],
    ['https://www.googleapis.com/oauth2/v3/certs', 'Google', 'https://accounts.google.com'],
    ['https://acme.us.auth0.com/.well-known/jwks.json', 'Auth0', 'https://acme.us.auth0.com/'],
    ['https://idp.example.com/tenant/.well-known/jwks.json', null, 'https://idp.example.com/tenant'],
  ];
  for (const [url, provider, issuer] of cases) assert.deepEqual(issuerFromJwks(url), { provider, issuer }, url);
  assert.equal(issuerFromJwks('https://keys.example.net/jwks'), null);
  assert.equal(issuerFromJwks('http://acme.okta.com/oauth2/v1/keys'), null, 'https only');
});

/* ── Pure: plans ── */
test('plan A: sign-in only, prefilled from the trusted issuer; JWT first when trust exists', () => {
  const base = profile({ sync: { connected: 'corp', mappedGroups: 1, syncedUsers: 1 } });
  assert.deepEqual(plan({ ...base, track: 'ready' }).steps.map(s => s.id), ['sign-in']);
  const trusted = { ...base, track: 'ready', jwt: { ...base.jwt, trust: true, issuer: { provider: 'Okta', issuer: 'https://acme.okta.com' } } };
  const steps = plan(trusted).steps;
  assert.deepEqual(steps.map(s => s.id), ['jwt-first', 'sign-in']);
  assert.match(steps[1].detail, /already trusts tokens from Okta \(https:\/\/acme\.okta\.com\)/);
});

test('plan B, not connected: connect the largest directory, then choose workspaces, then sync', () => {
  const p = { ...profile({ cie: { directories: [ready('corp', 12)] } }), track: 'finish-sync' };
  const steps = plan(p).steps;
  assert.deepEqual(steps.map(s => s.id), ['connect', 'map', 'full-sync', 'sign-in']);
  assert.equal(steps[0].title, 'Connect AI Gateway to the corp directory');
  assert.equal(steps[0].tenant, true);
  assert.match(steps[0].detail, /12 people in 2 groups/);
});

test('plan B, connected: map each unmapped group to the workspace with its name, or a new one; never Everyone', () => {
  const p = profile({ sync: { connected: 'corp', groups: [{ id: 'g1', name: 'data-platform' }, { id: 'g2', name: 'Finance' }, { id: 'g3', name: 'Everyone' }, { id: 'g4', name: 'Research' }],
    mappings: [{ id: 'm1', group: { id: 'g4', name: 'Research' }, workspace: { id: 'w2', name: 'Research' } }], mappedGroups: 1 } });
  const s = suggestMappings(p);
  assert.deepEqual(s.map(x => [x.group.name, x.workspace.name, x.create]), [['data-platform', 'Data Platform', false], ['Finance', 'Finance', true]]);
  const steps = plan({ ...p, track: 'finish-sync' }).steps;
  assert.deepEqual(steps.map(x => x.id), ['map', 'full-sync', 'sign-in']);
  assert.match(steps[0].detail, /data-platform → Data Platform, Finance → Finance \(new\)\. The console creates 1 workspace\./);
});

test('plan C: a demo tenant, with the one manual full sync; reuses an earlier demo directory', () => {
  const fresh = plan({ ...profile(), track: 'demo' }).steps.map(s => s.id);
  assert.deepEqual(fresh, ['people', 'directory', 'first-sync', 'workspaces', 'connect', 'map', 'full-sync', 'keycloak', 'jwt']);
  const again = plan({ ...profile({ cie: { directories: [ready(DEMO_DIRECTORY, 4, { demo: true })] } }), track: 'demo' }).steps;
  assert.match(again.find(s => s.id === 'first-sync').detail, /^Only if the list of people changed/, 'the directory had a full sync already');
  assert.equal(again[1].title, `Use the ${DEMO_DIRECTORY} directory`);
  assert.equal(again.find(s => s.id === 'first-sync').title, 'Run a full sync of the directory, if its people changed');
  // AI Gateway connected to the demo directory already: no connect step.
  const connected = plan({ ...profile({ cie: { directories: [ready(DEMO_DIRECTORY, 4, { demo: true })] }, sync: { connected: DEMO_DIRECTORY, demo: true } }), track: 'demo' }).steps.map(s => s.id);
  assert.deepEqual(connected, ['people', 'directory', 'first-sync', 'workspaces', 'map', 'full-sync', 'keycloak', 'jwt']);
  const manual = plan({ ...profile(), track: 'demo' }).steps.find(s => s.id === 'first-sync');
  assert.equal(manual.kind, 'manual');
  assert.match(manual.detail, /There is no API for it/);
});

test('plan D: activate the Cloud Identity Engine first, then the demo tenant', () => {
  const steps = plan({ ...profile({ cie: { tenant: false } }), track: 'activate-cie' }).steps;
  assert.equal(steps[0].id, 'activate-cie');
  assert.equal(steps[0].kind, 'manual');
  assert.equal(steps[1].id, 'people');
});

/* ── Routes ── */
test('the scan reads are the console\'s alone, GET only; the user portal gets none of them', () => {
  assert.ok(SCAN_ROUTES.every(r => r.method === 'GET' && !r.body));
  for (const r of SCAN_ROUTES) assert.ok(CONSOLE_ROUTES.includes(r));
  assert.ok(PORTAL_ROUTES.every(r => r.plane !== 'admin' && r.plane !== 'cie' && r.plane !== 'iam'));
  assert.ok(allowedCall('GET', 'admin', '/directory-sync/group-workspace-mappings', [], false, CONSOLE_ROUTES));
  assert.ok(!allowedCall('POST', 'admin', '/directory-sync/group-workspace-mappings', [], true, CONSOLE_ROUTES), 'no writes');
  assert.ok(!allowedCall('POST', 'admin', '/directory-sync/force-sync', [], true, CONSOLE_ROUTES));
  assert.ok(!allowedCall('GET', 'admin', '/directory-sync/groups', [], false, PORTAL_ROUTES));
  assert.ok(!allowedCall('GET', 'cie', '/directory-sync/v1/domains', [], false, PORTAL_ROUTES));
  assert.ok(!allowedCall('GET', 'admin', '/directory-sync/../organisations', [], false, CONSOLE_ROUTES));
});

/* ── Over HTTP, against the stand-in tenant ── */
async function connect() {
  const r = await call('POST', '/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

test('scan needs the service account first', async () => {
  const r = await scan();
  assert.equal(r.status, 400);
  assert.match(r.body.error, /service account first/);
});

test('scan: the seeded tenant is ready (A), with its directory, mapping, people and the account\'s role', async () => {
  await connect();
  const before = mock.state.calls.length;
  const r = await scan();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const p = r.body;
  assert.equal(p.track, 'ready');
  assert.deepEqual(p.account, { roles: ['view_only_admin'], superuser: false, viewOnly: true });
  assert.equal(p.cie.tenant, true);
  assert.deepEqual(p.cie.directories.map(d => [d.name, d.type, d.users, d.ready]), [['corp.example.com', 'okta', 3, true]]);
  assert.equal(p.sync.connected, 'corp.example.com');
  assert.equal(p.sync.attribute, 'Mail');
  assert.deepEqual(p.sync.mappings.map(m => [m.group.name, m.workspace.name]), [['Data Platform', 'Data Platform']]);
  assert.equal(p.sync.syncedUsers, 3);
  assert.deepEqual(p.workspaces.members, { 'ws-data': 3 });
  assert.deepEqual(p.plan.steps.map(s => s.id), ['sign-in']);
  assert.deepEqual(p.problems, {});
  // Read-only: every call it made was a GET.
  assert.ok(mock.state.calls.slice(before).every(c => c.method === 'GET'));
});

test('scan: JWT trust from a provider the customer set up; the platform\'s own JWKS URL is not trust', async () => {
  await connect();
  mock.state.auth.jwks_url = 'https://acme.okta.com/oauth2/default/v1/keys';
  let p = (await scan()).body;
  assert.equal(p.jwt.trust, true);
  assert.deepEqual(p.jwt.issuer, { provider: 'Okta', issuer: 'https://acme.okta.com/oauth2/default' });
  assert.deepEqual(p.plan.steps.map(s => s.id), ['jwt-first', 'sign-in']);
  // Neither the registry credentials nor the SCIM token in the same answer ever leave the console.
  const raw = JSON.stringify(p);
  assert.ok(!raw.includes('mock-registry-password') && !raw.includes('mock-scim-token'));

  mock.state.auth.jwks_url = 'https://keys.paloaltonetworks.com/acme/jwks';
  p = (await scan()).body;
  assert.deepEqual([p.jwt.trust, p.jwt.jwksKind, p.jwt.jwksUrl], [false, 'platform', null]);

  // Static keys someone else added count as trust.
  mock.state.auth.jwks = { keys: [{ kid: 'theirs', kty: 'RSA' }] };
  p = (await scan()).body;
  assert.deepEqual([p.jwt.trust, p.jwt.outsideKids], [true, ['theirs']]);
});

test('scanTenant: the keys the console copied itself are not trust; a failed read is named', async () => {
  const ok = v => () => Promise.resolve(v);
  const g = { freshWorkspaces: ok([{ id: 'w1', name: 'One' }]), tenant: {
    sync: ok({ status: 'active', tenant_id: 't', region: 'europe', domains: ['corp'], user_identity_attr: 'User Principal Name' }),
    syncStatus: ok({ total_synced_users: 0, sync_types: [] }), syncGroups: ok([]), mappings: ok([]),
    cieDirectories: () => Promise.reject(Object.assign(new Error('x'), { upstream: 503 })),
    accessPolicies: ok([{ principal: 'me', role: 'superuser' }]), memberCount: ok(0),
    jwtTrust: ok({ kids: ['ours', 'theirs'], jwksUrl: null, jwtSettings: false }),
  } };
  const { scanTenant } = await import('../src/console/scan.js');
  let p = await scanTenant(g, { clientId: 'me', consoleKids: ['ours'], orgId: 'o1' });
  assert.deepEqual([p.jwt.trust, p.jwt.outsideKids], [true, ['theirs']]);
  assert.deepEqual(p.problems, { directories: 'HTTP 503' });
  assert.deepEqual([p.account.superuser, p.cie.region, p.sync.attribute, p.track], [true, 'europe', 'User Principal Name', 'finish-sync']);
  p = await scanTenant(g, { clientId: 'me', consoleKids: ['ours', 'theirs'], orgId: 'o1' });
  assert.equal(p.jwt.trust, false);
});

test('scan: B when sync is connected but no group is mapped', async () => {
  await connect();
  mock.state.sync.mappings = [];
  const p = (await scan()).body;
  assert.equal(p.track, 'finish-sync');
  assert.deepEqual(p.plan.steps[0].detail.split('.')[0], 'Data Platform → Data Platform, Quant Research → Quant Research');
});

test('scan: B when nothing is connected but a directory has people', async () => {
  await connect();
  mock.state.sync.domain = null;
  const p = (await scan()).body;
  assert.equal(p.track, 'finish-sync');
  assert.equal(p.sync.connected, null);
  assert.equal(p.plan.steps[0].title, 'Connect AI Gateway to the corp.example.com directory');
});

test('scan: C when the only directory waits for its first full sync', async () => {
  await connect();
  mock.state.sync.domain = null;
  mock.state.cie.directories[0].status = 'waiting_initial_sync';
  const p = (await scan()).body;
  assert.equal(p.track, 'demo');
  assert.equal(p.cie.directories[0].waiting, true);
});

test('scan: D without a Cloud Identity Engine', async () => {
  await connect();
  mock.state.cie = null;
  const p = (await scan()).body;
  assert.equal(p.track, 'activate-cie');
  assert.equal(p.plan.steps[0].id, 'activate-cie');
});

test('scan: a part that could not be read is named, and the rest still fills in', async () => {
  await connect();
  mock.state.policies.splice(0);   // the account holds no role SCM lists
  const saved = mock.state.cie.directories;
  const r = await scan();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.account.roles, []);
  assert.equal(r.body.track, 'ready');
  mock.state.cie.directories = saved;
});
