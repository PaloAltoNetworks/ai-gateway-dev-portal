// A demo tenant: one list of people drives the console's own Cloud Identity Engine directory, workspaces,
// directory sync, the demo sign-in provider and JWT. The list's checks are pure; the directory calls run with the
// real client against the stand-in management plane; the console's build and remove runs go over HTTP, with a
// stand-in Keycloak. The Full Sync someone clicks in Cloud Identity Engine is mock.state.cieFullSync. Tests run in
// order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig } from '../src/console/config.js';
import { createGateway, gatewayConfigFromEnv, ONBOARD_ROUTES } from '../src/shared/gateway.js';
import { OnboardError, DEMO_DIRECTORY, DEFAULT_ROSTER, groupName, checkRoster, ensureDirectory, syncRoster, directoryCache } from '../src/console/onboard.js';
import { DEMO_REALM, OUTSIDER } from '../src/console/demo-idp.js';

/* ── The list ── */
const refused = (r, re) => assert.throws(() => checkRoster(r, { reserved: [OUTSIDER] }), e => e instanceof OnboardError && re.test(e.message));
const person = (over = {}) => ({ name: 'Ana Diaz', email: 'ana.diaz@example.com', workspaces: ['Demo Research'], ...over });

test('checkRoster: the default list passes, tidied', () => {
  assert.deepEqual(checkRoster(DEFAULT_ROSTER), structuredClone(DEFAULT_ROSTER));
  const r = checkRoster({ workspaces: ['  Demo   Research '], people: [person({ name: ' Ana  Diaz ', email: ' Ana.Diaz@Example.com ', workspaces: ['Demo Research', 'Demo Research'] })] });
  assert.deepEqual(r, { workspaces: ['Demo Research'], people: [{ name: 'Ana Diaz', email: 'ana.diaz@example.com', workspaces: ['Demo Research'] }] });
});

test('checkRoster: says what is wrong with a list', () => {
  refused({ workspaces: [], people: [person()] }, /1 to 5 workspaces/);
  refused({ workspaces: ['a', 'b', 'c', 'd', 'e', 'f'], people: [person()] }, /1 to 5 workspaces/);
  refused({ workspaces: ['---'], people: [person()] }, /needs a letter or digit/);
  refused({ workspaces: ['Demo Research', 'Demo-Research'], people: [person()] }, /same group name, DemoResearch/);
  refused({ workspaces: ['Demo Research'], people: [] }, /1 to 25 people/);
  refused({ workspaces: ['Demo Research'], people: [person({ email: 'nope' })] }, /enter an email address/);
  refused({ workspaces: ['Demo Research'], people: [person(), person({ name: 'Ana Two' })] }, /on the list twice/);
  refused({ workspaces: ['Demo Research'], people: [person({ email: OUTSIDER })] }, /person in no workspace/);
  refused({ workspaces: ['Demo Research'], people: [person({ workspaces: ['Elsewhere'] })] }, /in Elsewhere, which is not one/);
  refused({ workspaces: ['Demo Research'], people: [person({ workspaces: [] })] }, /at least one workspace/);
});

test('groupName: letters and digits only, as the directory requires', () => {
  assert.equal(groupName('Demo Research'), 'DemoResearch');
  assert.equal(groupName('R&D 2'), 'RD2');
});

/* ── The directory, with the real client ── */
let mock, kc, dir, configPath, server, base, auth, g;
const TOKEN = 'test-demo-tenant-token-0123456789abcdef01234';

before(async () => {
  mock = await startMockMgmtPlane();
  kc = await startFakeKeycloak();
  g = createGateway(gatewayConfigFromEnv({ ...mock.env, SCM_CLIENT_ID: mock.keyAdmin.clientId, SCM_CLIENT_SECRET: mock.keyAdmin.clientSecret,
    CIE_API_URL: mock.endpoints.cieUrl, IAM_API_URL: mock.endpoints.iamUrl }), { routes: ONBOARD_ROUTES });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-demo-tenant-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: mock.endpoints });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/', demo: { docker: kc.docker, baseUrl: kc.url },
    syncWait: { pollMs: 5, timeoutMs: 500 }, cacheWait: { pollMs: 10, timeoutMs: 3000 } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await s.json()).session}`;
});
after(async () => {
  server.closeAllConnections?.(); await new Promise(r => server.close(r));
  await kc.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const scim = name => mock.state.cie.directories.find(d => d.domain === name)?.scim;
const groupMembers = (name, group) => {
  const d = scim(name), grp = d.groups.find(x => x.displayName === group);
  return grp.members.map(id => d.users.find(u => u.id === id).email).sort();
};
const pw = () => 'test-Password-1!';

test('ensureDirectory: makes the console\'s directory once, then reuses it', async () => {
  const a = await ensureDirectory(g, 'aiup-unit-dir');
  assert.equal(a.created, true);
  assert.equal((await ensureDirectory(g, 'aiup-unit-dir')).id, a.id);
  assert.equal(mock.state.cie.directories.filter(d => d.domain === 'aiup-unit-dir').length, 1);
});

test('syncRoster: writes the people and groups; a second run changes nothing; the client never keeps a password', async () => {
  const { id } = await ensureDirectory(g, 'aiup-unit-dir');
  const r = await syncRoster(g, id, DEFAULT_ROSTER, { password: pw });
  assert.equal(r.changed, true);
  assert.deepEqual(Object.keys(r.groups).sort(), ['DemoResearch', 'DemoSupport']);
  assert.deepEqual(groupMembers('aiup-unit-dir', 'DemoResearch'), ['marcus.lee@example.com', 'priya.raman@example.com']);
  assert.deepEqual(groupMembers('aiup-unit-dir', 'DemoSupport'), ['priya.raman@example.com', 'sofia.garcia@example.com', 'tom.okafor@example.com']);
  assert.equal(scim('aiup-unit-dir').users.find(u => u.email === 'marcus.lee@example.com').last, 'Lee');
  assert.equal((await syncRoster(g, id, DEFAULT_ROSTER, { password: pw, before: ['DemoResearch', 'DemoSupport'] })).changed, false);
  const users = await g.onboard.cie.users(id);
  assert.ok(users.length === 4 && users.every(u => !('password' in u)), 'a password field left the client');
});

test('syncRoster: an edited list adds, removes, moves people and drops groups that left it', async () => {
  const { id } = await ensureDirectory(g, 'aiup-unit-dir');
  const next = { workspaces: ['Demo Research', 'Demo Ops'], people: [
    { name: 'Priya Raman', email: 'priya.raman@example.com', workspaces: ['Demo Research'] },
    { name: 'Marcus Lee', email: 'marcus.lee@example.com', workspaces: ['Demo Ops'] },
    person({ workspaces: ['Demo Research', 'Demo Ops'] }),
  ] };
  const r = await syncRoster(g, id, next, { password: pw, before: ['DemoResearch', 'DemoSupport'] });
  assert.equal(r.changed, true);
  assert.deepEqual(scim('aiup-unit-dir').users.map(u => u.email).sort(), ['ana.diaz@example.com', 'marcus.lee@example.com', 'priya.raman@example.com']);
  assert.deepEqual(scim('aiup-unit-dir').groups.map(x => x.displayName).sort(), ['DemoOps', 'DemoResearch', 'Everyone']);
  assert.deepEqual(groupMembers('aiup-unit-dir', 'DemoResearch'), ['ana.diaz@example.com', 'priya.raman@example.com']);
  assert.deepEqual(groupMembers('aiup-unit-dir', 'DemoOps'), ['ana.diaz@example.com', 'marcus.lee@example.com']);
});

test('directoryCache: ready only after a full sync newer than the last write', async () => {
  const { id } = await ensureDirectory(g, 'aiup-unit-dir');
  assert.deepEqual(await directoryCache(g, id), { found: true, built: false, ready: false, at: null, users: 0, groups: 0 });
  mock.state.cieFullSync('aiup-unit-dir');
  const c = await directoryCache(g, id, Date.now());
  assert.equal(c.ready, true);
  assert.equal(c.users, 3);
  assert.equal((await directoryCache(g, id, Date.now() + 60_000)).ready, false);
  assert.equal((await directoryCache(g, 'no-such-directory')).found, false);
});

/* ── The console ── */
const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const post = (p, body = {}) => call('POST', p, body);
const job = async () => (await call('GET', '/api/setup/job')).body.job;
async function until(pred, what) {
  for (let i = 0; i < 400; i++) {
    const j = await job();
    if (pred(j)) return j;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(await job())}`);
}
const finished = () => until(j => j && !j.running, 'the run to finish');
const writes = from => mock.state.calls.slice(from).filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`);
const audits = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l).audit);
const people = name => (mock.state.workspaces.find(w => w.name === name)?.people || []).map(p => p.email).sort();

test('a tenant with no directory: setup offers a demo tenant', async () => {
  // A demo tenant: the Cloud Identity Engine has no directory with people, and AI Gateway syncs from none.
  mock.state.sync.domain = null;
  mock.state.sync.mappings = [];
  mock.state.cie.directories = [];
  for (const w of mock.state.workspaces) w.people = [];
  assert.equal((await post('/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID })).status, 200);
  assert.equal((await post('/api/setup/keyadmin', mock.keyAdmin)).status, 200);
  const s = (await call('GET', '/api/setup/scan')).body;
  assert.equal(s.track, 'demo');
  assert.deepEqual(s.demoTenant.roster, structuredClone(DEFAULT_ROSTER));
  assert.equal(s.demoTenant.built, false);
  assert.equal(s.demoTenant.docker, 'ok');
});

test('build: refuses without the typed name or with a bad list, and writes nothing', async () => {
  const from = mock.state.calls.length;
  let r = await post('/api/setup/demo', { roster: DEFAULT_ROSTER });
  assert.equal(r.status, 400);
  assert.match(r.body.error, new RegExp(`Type ${DEMO_DIRECTORY} to confirm`));
  r = await post('/api/setup/demo', { roster: { workspaces: [], people: [] }, confirm: DEMO_DIRECTORY });
  assert.match(r.body.error, /1 to 5 workspaces/);
  assert.deepEqual(writes(from), []);
});

test('build: the whole demo tenant, waiting once for the Full Sync in Cloud Identity Engine', async () => {
  const r = await post('/api/setup/demo', { roster: DEFAULT_ROSTER, confirm: DEMO_DIRECTORY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const waiting = await until(j => j.steps.find(s => s.id === 'first-sync').state === 'action', 'the Full Sync step');
  assert.match(waiting.steps.find(s => s.id === 'first-sync').detail, /choose Full Sync from Actions/);
  assert.deepEqual(waiting.steps.slice(0, 2).map(s => s.state), ['done', 'done']);
  mock.state.cieFullSync(DEMO_DIRECTORY);
  const done = await finished();
  assert.equal(done.error, null, done.error);
  assert.deepEqual(done.steps.map(s => [s.id, s.state]), [['directory', 'done'], ['people', 'done'], ['first-sync', 'done'],
    ['workspace:Demo Research', 'done'], ['workspace:Demo Support', 'done'], ['connect', 'done'], ['map', 'done'], ['sync', 'done'],
    ['keycloak', 'done'], ['sign-in', 'done'], ['jwt', 'done']]);

  // The tenant: a directory, workspaces with scopes of their own, directory sync, and the people in their workspaces.
  assert.equal(mock.state.sync.domain, DEMO_DIRECTORY);
  assert.equal(mock.state.sync.mappings.length, 2);
  assert.ok(mock.state.scopes.includes('aiup_demo_research') && mock.state.scopes.includes('aiup_demo_support'));
  assert.deepEqual(people('Demo Research'), ['marcus.lee@example.com', 'priya.raman@example.com']);
  assert.deepEqual(people('Demo Support'), ['priya.raman@example.com', 'sofia.garcia@example.com', 'tom.okafor@example.com']);
  // Keycloak: the same people with their names, and the outsider. Sign-in and JWT use it.
  const users = kc.state.realms[DEMO_REALM].users;
  assert.deepEqual(users.map(u => u.email).sort(), ['marcus.lee@example.com', OUTSIDER, 'priya.raman@example.com', 'sofia.garcia@example.com', 'tom.okafor@example.com']);
  assert.equal(users.find(u => u.email === 'sofia.garcia@example.com').lastName, 'Garcia');
  const c = loadConfig(configPath);
  assert.equal(c.sso.issuer, `${kc.url}/realms/${DEMO_REALM}`);
  assert.equal(c.jwt.enabled && c.jwt.issuer, c.sso.issuer);
  assert.ok(c.onboard.demo.at && c.onboard.connected === DEMO_DIRECTORY);
  for (const e of ['onboard.directory', 'onboard.people', 'onboard.workspace', 'onboard.connect', 'onboard.map', 'onboard.sync', 'demo.start']) assert.ok(audits().includes(e), e);

  const s = (await call('GET', '/api/setup/scan')).body;
  assert.equal(s.track, 'ready');
  assert.equal(s.demoTenant.built, true);
});

test('build again: nothing to write but a sync, and no Full Sync to wait for', async () => {
  const from = mock.state.calls.length;
  await post('/api/setup/demo', { roster: DEFAULT_ROSTER });
  const done = await finished();
  assert.equal(done.error, null, done.error);
  assert.ok(done.steps.every(s => s.state === 'done'));
  // Starting the demo provider sends its signing keys to AI Gateway again, as Start on Demo does.
  assert.deepEqual(writes(from).filter(w => !w.endsWith('/auth-settings')), ['POST /directory-sync/force-sync']);
});

test('build an edited list: the directory changes, and its people move after the Full Sync', async () => {
  const roster = { workspaces: ['Demo Research', 'Demo Support'], people: [
    ...DEFAULT_ROSTER.people.filter(p => p.email !== 'tom.okafor@example.com'),
    person(),
  ] };
  await post('/api/setup/demo', { roster });
  await until(j => j.steps.find(s => s.id === 'first-sync').state === 'action', 'the Full Sync step');
  mock.state.cieFullSync(DEMO_DIRECTORY);
  const done = await finished();
  assert.equal(done.error, null, done.error);
  assert.deepEqual(people('Demo Research'), ['ana.diaz@example.com', 'marcus.lee@example.com', 'priya.raman@example.com']);
  assert.deepEqual(people('Demo Support'), ['priya.raman@example.com', 'sofia.garcia@example.com']);
  assert.ok(!kc.state.realms[DEMO_REALM].users.some(u => u.email === 'tom.okafor@example.com'));
});

test('build: a Full Sync that does not come stops the run there; building again carries on', async () => {
  await post('/api/setup/demo', { roster: DEFAULT_ROSTER });
  const stopped = await finished();
  assert.equal(stopped.error, null);
  assert.deepEqual(stopped.steps.slice(2, 4).map(s => [s.id, s.state]), [['first-sync', 'waiting'], ['workspace:Demo Research', 'todo']]);
  assert.match(stopped.steps[2].detail, /Build again once it has/);
  mock.state.cieFullSync(DEMO_DIRECTORY);
  await post('/api/setup/demo', { roster: DEFAULT_ROSTER });
  const done = await finished();
  assert.ok(done.steps.every(s => s.state === 'done'), JSON.stringify(done.steps));
  assert.deepEqual(people('Demo Support'), ['priya.raman@example.com', 'sofia.garcia@example.com', 'tom.okafor@example.com']);
});

test('build: never on a tenant that syncs from another directory', async () => {
  const saved = structuredClone(mock.state.sync);
  mock.state.sync.domain = 'corp.example.com';
  const r = await post('/api/setup/demo', { roster: DEFAULT_ROSTER, confirm: DEMO_DIRECTORY });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /syncs people from the corp\.example\.com directory/);
  Object.assign(mock.state.sync, saved);
});

test('remove: takes down what the demo made, after the typed name; the directory and workspaces stay', async () => {
  let r = await post('/api/setup/demo/remove', {});
  assert.equal(r.status, 400);
  assert.match(r.body.error, /turns directory sync off/);
  r = await post('/api/setup/demo/remove', { confirm: DEMO_DIRECTORY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const done = await finished();
  assert.equal(done.error, null, done.error);
  assert.deepEqual(done.steps.map(s => [s.id, s.state]), [['demo-idp', 'done'], ['disconnect', 'done'], ['directory', 'done']]);
  assert.match(done.steps[2].detail, /Demo Research and Demo Support workspaces/);
  assert.equal(mock.state.sync.domain, null);
  assert.deepEqual(scim(DEMO_DIRECTORY).users, []);
  assert.deepEqual(scim(DEMO_DIRECTORY).groups.map(x => x.displayName), ['Everyone']);
  assert.ok(mock.state.workspaces.some(w => w.name === 'Demo Research'));
  assert.equal(kc.state.container, 'missing');
  const c = loadConfig(configPath);
  assert.equal(c.onboard.connected, null);
  assert.equal(c.onboard.demo.at, null);
  assert.equal(c.jwt.enabled, false);
  assert.ok(audits().includes('onboard.disconnect'));
  assert.equal((await call('GET', '/api/setup/scan')).body.demoTenant.built, false);
});
