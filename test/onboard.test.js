// Setup's changes to the tenant (onboard.js): connecting AI Gateway to a directory, workspaces, mappings and a
// full sync. The step functions run against a fake client; the console's routes run over HTTP against the
// stand-in management plane, with the key admin (Superuser) account.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig } from '../src/console/config.js';
import { OnboardError, connectDirectory, scopeNameFor, ensureWorkspace, mapGroup, syncAndWait } from '../src/console/onboard.js';
import { ONBOARD_ROUTES, CONSOLE_ROUTES, PORTAL_ROUTES, KEY_ADMIN_ROUTES } from '../src/shared/gateway.js';

/* ── The step functions, against a fake client ── */
// Records every write; reads answer from `t`.
const fake = (t = {}) => {
  const writes = [];
  const w = (name, out) => (...a) => { writes.push([name, ...a]); return typeof out === 'function' ? out(...a) : out; };
  return {
    writes,
    tenant: {
      sync: async () => t.sync ?? { domains: [] },
      syncDomains: async () => ({ domains: t.domains ?? [] }),
      syncGroups: async () => t.groups ?? [],
      mappings: async () => t.mappings ?? [],
      syncStatus: async () => t.status(),
      memberCount: async id => t.members?.[id] ?? 0,
    },
    freshWorkspaces: async () => t.workspaces ?? [],
    onboard: {
      connect: w('connect', (d, a) => { t.sync = { domains: t.keep === false ? [] : [d], user_identity_attr: a }; return t.sync; }),
      addMapping: w('addMapping', () => (t.noMappingId ? {} : { id: 'map-new' })),
      forceSync: w('forceSync', () => { t.forced = true; return { message: 'Full sync enqueued' }; }),
      scopes: async () => (t.scopes ?? []).map(name => ({ name })),
      createScope: w('createScope', {}),
      createWorkspace: w('createWorkspace', (name) => ({ id: 'ws-made', name })),
    },
  };
};
const rejects = (p, re) => assert.rejects(p, e => e instanceof OnboardError && re.test(e.message));

test('connectDirectory: connects a listed directory and reads it back', async () => {
  const g = fake({ domains: [{ domain: 'corp' }] });
  assert.deepEqual(await connectDirectory(g, { domain: 'corp', attribute: 'User Principal Name' }), { changed: true, domain: 'corp' });
  assert.deepEqual(g.writes, [['connect', 'corp', 'User Principal Name']]);
});

test('connectDirectory: already connected changes nothing; another directory is never switched', async () => {
  const same = fake({ sync: { domains: ['corp'] } });
  assert.equal((await connectDirectory(same, { domain: 'corp' })).changed, false);
  assert.equal(same.writes.length, 0);
  const other = fake({ sync: { domains: ['lab'] }, domains: [{ domain: 'corp' }] });
  await rejects(connectDirectory(other, { domain: 'corp' }), /already syncs from the lab directory.*never changes/);
  assert.equal(other.writes.length, 0);
});

test('connectDirectory: refuses a directory the Cloud Identity Engine lacks, a bad attribute, and a write that did not stick', async () => {
  await rejects(connectDirectory(fake({ domains: [{ domain: 'corp' }] }), { domain: 'nope' }), /has no directory named nope/);
  await rejects(connectDirectory(fake({ domains: [{ domain: 'corp' }] }), { domain: 'corp', attribute: 'Email' }), /Mail or User Principal Name/);
  await rejects(connectDirectory(fake({ domains: [{ domain: 'corp' }], keep: false }), { domain: 'corp' }), /did not keep the connection/);
});

test('scopeNameFor: letters, digits and underscores, never one that is taken', () => {
  assert.equal(scopeNameFor('Data Platform', new Set()), 'aiup_data_platform');
  assert.equal(scopeNameFor('Data Platform', new Set(['aiup_data_platform', 'aiup_data_platform_2'])), 'aiup_data_platform_3');
  assert.equal(scopeNameFor('  ✨ ', new Set()), 'aiup_workspace');
  assert.match(scopeNameFor('x'.repeat(200), new Set()), /^aiup_x{40}$/);
});

test('ensureWorkspace: reuses one by name, ignoring case; otherwise makes a scope and then the workspace', async () => {
  const has = fake({ workspaces: [{ id: 'ws-1', name: 'Data Platform' }] });
  assert.deepEqual(await ensureWorkspace(has, 'data platform'), { id: 'ws-1', name: 'Data Platform', created: false });
  assert.equal(has.writes.length, 0);
  const none = fake({ workspaces: [], scopes: ['aiup_research'] });
  assert.deepEqual(await ensureWorkspace(none, 'Research'), { id: 'ws-made', name: 'Research', scope: 'aiup_research_2', created: true });
  assert.deepEqual(none.writes.map(w => w[0]), ['createScope', 'createWorkspace']);
  assert.equal(none.writes[1][3], 'aiup_research_2');
});

test('ensureWorkspace: a workspace found by name that reuse refuses stops setup, and nothing is made', async () => {
  const prod = fake({ workspaces: [{ id: 'ws-prod', name: 'Demo Research', scope_name: 'ws_research' }] });
  const ours = x => String(x.scope_name || '').startsWith('aiup_');
  await rejects(ensureWorkspace(prod, 'Demo Research', 'x', { reuse: ours }), /exists, and setup did not make it/);
  assert.equal(prod.writes.length, 0);
  const demo = fake({ workspaces: [{ id: 'ws-demo', name: 'Demo Research', scope_name: 'aiup_demo_research' }] });
  assert.deepEqual(await ensureWorkspace(demo, 'demo research', 'x', { reuse: ours }), { id: 'ws-demo', name: 'Demo Research', created: false });
});

test('mapGroup: checks the group, does nothing twice, and never moves a mapped group', async () => {
  const groups = [{ unique_identifier: 'g1', name: 'Data' }];
  await rejects(mapGroup(fake(), { groupId: 'g9', workspaceId: 'w1' }, { groups, mappings: [] }), /not in the directory/);
  const same = fake();
  assert.deepEqual(await mapGroup(same, { groupId: 'g1', workspaceId: 'w1' }, { groups, mappings: [{ id: 'm1', group: { unique_identifier: 'g1' }, workspace: { id: 'w1' } }] }),
    { changed: false, id: 'm1', group: 'Data' });
  assert.equal(same.writes.length, 0);
  await rejects(mapGroup(fake(), { groupId: 'g1', workspaceId: 'w2' }, { groups, mappings: [{ id: 'm1', group: { unique_identifier: 'g1' }, workspace: { id: 'w1', name: 'Research' } }] }),
    /already mapped to Research/);
  const fresh = fake();
  assert.deepEqual(await mapGroup(fresh, { groupId: 'g1', workspaceId: 'w1' }, { groups, mappings: [] }), { changed: true, id: 'map-new', group: 'Data' });
  assert.deepEqual(fresh.writes, [['addMapping', 'g1', 'w1']]);
  await rejects(mapGroup(fake({ noMappingId: true }), { groupId: 'g1', workspaceId: 'w1' }, { groups, mappings: [] }), /did not say which mapping/);
});

test('mapGroup: waits for AI Gateway to learn of a new workspace, then gives up with a sentence', async () => {
  const groups = [{ unique_identifier: 'g1', name: 'Data' }];
  const notYet = () => Object.assign(new Error('Strata Cloud Manager rejected the request.'), { status: 404, detail: 'Workspace not found' });
  const late = fake();
  let calls = 0;
  late.onboard.addMapping = async () => { if (++calls < 3) throw notYet(); return { id: 'map-late' }; };
  const slept = [];
  assert.deepEqual(await mapGroup(late, { groupId: 'g1', workspaceId: 'w1' }, { groups, mappings: [], pollMs: 5, sleep: async ms => slept.push(ms) }),
    { changed: true, id: 'map-late', group: 'Data' });
  assert.deepEqual(slept, [5, 5]);
  const never = fake();
  never.onboard.addMapping = async () => { throw notYet(); };
  await rejects(mapGroup(never, { groupId: 'g1', workspaceId: 'w1' }, { groups, mappings: [], waitMs: 0, sleep: async () => {} }), /does not know the workspace for the Data group/);
  const other = fake();
  other.onboard.addMapping = async () => { throw Object.assign(new Error('x'), { status: 409, detail: 'This group is already mapped to another workspace' }); };
  await assert.rejects(mapGroup(other, { groupId: 'g1', workspaceId: 'w1' }, { groups, mappings: [], sleep: async () => assert.fail('no wait') }), e => e.status === 409);
});

// A status that reports `before` until the sync was forced, then each of `after` in turn.
const statuses = (before, ...after) => {
  const t = {};
  let i = 0;
  t.status = () => ({ total_synced_users: t.forced ? 4 : 1, sync_types: [t.forced ? after[Math.min(i++, after.length - 1)] : before] });
  return t;
};
const run = (at, status, strategy = 'full', failure = null) => ({ last_sync_run: at, sync_status: status, last_strategy: strategy, failure_reason: failure });

test('syncAndWait: done when a new full sync succeeded, not when the old run is still the last one', async () => {
  const t = statuses(run('t0', 'delta_sync_success', 'delta'), run('t0', 'delta_sync_success', 'delta'), run('t1', 'delta_sync_success', 'delta'), run('t2', 'full_sync_success'));
  t.members = { w1: 3 };
  const g = fake(t), seen = [];
  const r = await syncAndWait(g, ['w1'], { pollMs: 1, sleep: async () => {}, onProgress: p => seen.push(p.status) });
  assert.deepEqual(r, { done: true, synced: 4, members: { w1: 3 }, failure: null });
  assert.deepEqual(seen, ['delta_sync_success', 'delta_sync_success', 'full_sync_success']);
  assert.deepEqual(g.writes.map(w => w[0]), ['forceSync']);
});

test('syncAndWait: a failed sync says why; a slow one gives up without failing', async () => {
  const failed = await syncAndWait(fake(statuses(run('t0', 'delta_sync_success'), run('t1', 'full_sync_failed', 'full', 'CIE unreachable'))), [], { sleep: async () => {} });
  assert.deepEqual([failed.done, failed.failure], [false, 'CIE unreachable']);
  const slow = await syncAndWait(fake(statuses(run('t0', 'delta_sync_success'), run('t0', 'delta_sync_success'))), [], { timeoutMs: 0, sleep: async () => {} });
  assert.deepEqual([slow.done, slow.failure], [false, null]);
});

/* ── Routes ── */
test('only the onboarding client may change directory sync, mappings, scopes, workspaces or the console\'s directory', () => {
  const writes = rs => rs.filter(r => r.method !== 'GET').map(r => `${r.method} ${r.plane} ${r.path.source}`);
  assert.deepEqual(writes(ONBOARD_ROUTES).filter(w => !writes(KEY_ADMIN_ROUTES).includes(w)), [
    'PUT admin ^\\/directory-sync$',
    'DELETE admin ^\\/directory-sync$',
    'POST admin ^\\/directory-sync\\/group-workspace-mappings$',
    'DELETE admin ^\\/directory-sync\\/group-workspace-mappings\\/[A-Za-z0-9_-]{1,128}$',
    'POST admin ^\\/directory-sync\\/force-sync$',
    'POST iam ^\\/scopes$',
    'POST workspace ^\\/workspaces$',
    'POST cie ^\\/directory-sync\\/v1\\/cie-directory$',
    'POST cie ^\\/directory-sync\\/v1\\/cie-directory\\/users$',
    'DELETE cie ^\\/directory-sync\\/v1\\/cie-directory\\/users$',
    'POST cie ^\\/directory-sync\\/v1\\/cie-directory\\/groups$',
    'PATCH cie ^\\/directory-sync\\/v1\\/cie-directory\\/groups\\/[A-Za-z0-9_-]{1,128}$',
    'DELETE cie ^\\/directory-sync\\/v1\\/cie-directory\\/groups\\/[A-Za-z0-9_-]{1,128}$',
    'POST iam ^\\/service_accounts$',
    'POST iam ^\\/access_policies$',
    'DELETE iam ^\\/service_accounts\\/[A-Za-z0-9_-]{1,128}$',
  ]);
  for (const rs of [PORTAL_ROUTES, CONSOLE_ROUTES, KEY_ADMIN_ROUTES]) {
    assert.ok(!rs.some(r => (r.plane === 'cie' || r.plane === 'iam' || /directory-sync|scopes|^\^\\\/workspaces\$$/.test(r.path.source)) && r.method !== 'GET'), 'another client can change the tenant');
  }
});

/* ── The console, over HTTP ── */
const TOKEN = 'test-onboard-token-0123456789abcdef0123456789a';
let mock, dir, configPath, server, base, auth, seed;

before(async () => {
  mock = await startMockMgmtPlane();
  seed = structuredClone({ cie: mock.state.cie, sync: mock.state.sync, workspaces: mock.state.workspaces, scopes: mock.state.scopes });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-onboard-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: mock.endpoints });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/', syncWait: { pollMs: 5, timeoutMs: 200 } });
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
// Every test starts from the seeded tenant: synced from corp.example.com, Data Platform mapped. A second,
// ready directory (lab.example.com) is there to be refused.
beforeEach(() => {
  Object.assign(mock.state, structuredClone(seed));
  mock.state.cie.directories.push({ directoryId: 'dir-lab', domain: 'lab.example.com', provider: 'azure', status: 'cache_applied', users: ['x@lab.example.com'], groups: [] });
  mock.state.calls.length = 0;
});

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: auth, ...(body !== undefined && { 'content-type': 'application/json', origin: base }) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const post = (p, body = {}) => call('POST', p, body);
const writes = () => mock.state.calls.filter(c => c.method !== 'GET');
const auditLog = () => { try { return fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
// Polls until the run ends.
async function finished() {
  for (let i = 0; i < 200; i++) {
    const { body } = await call('GET', '/api/setup/job');
    if (body.job && !body.job.running) return body.job;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('the run did not finish');
}
const disconnect = () => { Object.assign(mock.state.sync, { domain: null, mappings: [] }); for (const w of mock.state.workspaces) w.people = []; };

test('changing the tenant needs the key admin account', async () => {
  for (const [p, b] of [['/api/setup/connect', { directory: 'corp.example.com', confirm: 'corp.example.com' }], ['/api/setup/map', { mappings: [{ groupId: 'grp-quant', workspaceId: 'ws-quant' }] }], ['/api/setup/sync', {}]]) {
    const r = await post(p, b);
    assert.equal(r.status, 400, p);
    assert.match(r.body.error, /Superuser account\. Add one under Key admin first/);
  }
  assert.equal(writes().length, 0);
});

test('set up the service account and the key admin', async () => {
  let r = await post('/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await post('/api/setup/keyadmin', mock.keyAdmin);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('the scan suggests a workspace for each unmapped group of the connected directory', async () => {
  const r = await call('GET', '/api/setup/scan');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.suggestions.map(s => [s.group.name, s.workspace.id, !!s.create]), [['Quant Research', 'ws-quant', false]]);
  disconnect();
  assert.deepEqual((await call('GET', '/api/setup/scan')).body.suggestions, []);
});

test('connect: the admin types the directory name; nothing changes without it', async () => {
  disconnect();
  let r = await post('/api/setup/connect', { directory: 'corp.example.com', confirm: 'corp' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Type corp\.example\.com to confirm/);
  r = await post('/api/setup/connect', { directory: 'corp.example.com', confirm: 'corp.example.com', attribute: 'Email' });
  assert.match(r.body.error, /Mail or User Principal Name/);
  assert.equal(writes().length, 0);
});

test('connect: connects AI Gateway to the directory, records it, and audits it; again changes nothing', async () => {
  disconnect();
  let r = await post('/api/setup/connect', { directory: 'corp.example.com', confirm: 'corp.example.com', attribute: 'User Principal Name' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.changed, true);
  assert.equal(mock.state.sync.domain, 'corp.example.com');
  assert.equal(mock.state.sync.attribute, 'User Principal Name');
  assert.equal(loadConfig(configPath).onboard.connected, 'corp.example.com');
  assert.ok(auditLog().some(e => e.audit === 'onboard.connect' && e.outcome === 'ok' && e.domain === 'corp.example.com'));
  r = await post('/api/setup/connect', { directory: 'corp.example.com', confirm: 'corp.example.com' });
  assert.equal(r.body.changed, false);
  assert.equal(writes().filter(c => c.method === 'PUT').length, 1);
});

test('connect: never switches a connected directory, and refuses one the Cloud Identity Engine lacks', async () => {
  let r = await post('/api/setup/connect', { directory: 'lab.example.com', confirm: 'lab.example.com' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /already syncs from the corp\.example\.com directory/);
  disconnect();
  r = await post('/api/setup/connect', { directory: 'nowhere.example.com', confirm: 'nowhere.example.com' });
  assert.match(r.body.error, /has no directory named nowhere\.example\.com/);
  assert.equal(writes().length, 0);
  assert.equal(mock.state.sync.mappings.length, 0);
});

test('map: maps a group to an existing workspace, runs a full sync, and its people arrive', async () => {
  mock.state.cie.directories[0].groups.find(g => g.id === 'grp-quant').members = ['diana.prince@example.com'];
  const r = await post('/api/setup/map', { mappings: [{ groupId: 'grp-quant', group: 'Quant Research', workspaceId: 'ws-quant' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const job = await finished();
  assert.equal(job.error, null);
  assert.deepEqual(job.steps.map(s => [s.id, s.state]), [['map', 'done'], ['sync', 'done']]);
  assert.match(job.steps[1].detail, /people synced/);
  assert.ok(mock.state.sync.mappings.some(m => m.group === 'grp-quant' && m.workspace === 'ws-quant'));
  assert.deepEqual(mock.state.workspaces.find(w => w.id === 'ws-quant').people.map(p => p.email), ['diana.prince@example.com']);
  assert.equal(loadConfig(configPath).onboard.created.mappings.at(-1).group, 'grp-quant');
  assert.deepEqual(auditLog().filter(e => e.audit.startsWith('onboard.')).slice(-2).map(e => e.audit), ['onboard.map', 'onboard.sync']);
});

test('map: makes a new workspace by name (scope first), and a second run reuses it', async () => {
  const body = { mappings: [{ groupId: 'grp-quant', group: 'Quant Research', name: 'Quant Desk' }] };
  await post('/api/setup/map', body);
  let job = await finished();
  assert.equal(job.error, null, job.error);
  assert.deepEqual(job.steps.map(s => s.id), ['workspace:Quant Desk', 'map', 'sync']);
  const made = mock.state.workspaces.find(w => w.name === 'Quant Desk');
  assert.equal(made.scope_name, 'aiup_quant_desk');
  assert.ok(mock.state.scopes.includes('aiup_quant_desk'));
  assert.ok(mock.state.sync.mappings.some(m => m.group === 'grp-quant' && m.workspace === made.id));
  assert.deepEqual(loadConfig(configPath).onboard.created.workspaces.map(w => [w.id, w.scope]).at(-1), [made.id, 'aiup_quant_desk']);

  mock.state.calls.length = 0;
  await post('/api/setup/map', body);
  job = await finished();
  assert.equal(job.error, null);
  assert.match(job.steps[0].detail, /exists, so setup uses it/);
  assert.deepEqual(writes().map(c => `${c.method} ${c.path}`), ['POST /directory-sync/force-sync']);
});

test('map: a group mapped to another workspace stops the run with a sentence', async () => {
  await post('/api/setup/map', { mappings: [{ groupId: 'grp-data', group: 'Data Platform', workspaceId: 'ws-quant' }] });
  const job = await finished();
  assert.deepEqual(job.steps.map(s => s.state), ['failed', 'todo']);
  assert.match(job.error, /Data Platform group is already mapped to Data Platform/);
  assert.equal(writes().length, 0);
});

test('map: checks what it is given', async () => {
  for (const [b, re] of [[{}, /at least one group/], [{ mappings: [{ groupId: 'grp-quant', workspaceId: '../x' }] }, /workspace ID is not valid/],
    [{ mappings: [{ groupId: 'grp-quant' }] }, /Workspace name/], [{ mappings: [{ groupId: 'grp-quant', workspaceId: 'ws-quant' }, { groupId: 'grp-quant', workspaceId: 'ws-data' }] }, /Each group maps to one workspace/]]) {
    const r = await post('/api/setup/map', b);
    assert.equal(r.status, 400);
    assert.match(r.body.error, re);
  }
});

test('sync: a failed sync says why; a slow one carries on by itself', async () => {
  mock.state.sync.syncFails = 'The Cloud Identity Engine did not answer';
  await post('/api/setup/sync');
  let job = await finished();
  assert.deepEqual(job.steps.map(s => s.state), ['failed']);
  assert.match(job.error, /sync failed: The Cloud Identity Engine did not answer/);

  mock.state.sync.syncFails = null;
  mock.state.sync.syncHangs = true;
  await post('/api/setup/sync');
  job = await finished();
  assert.equal(job.error, null);
  assert.deepEqual(job.steps.map(s => s.state), ['waiting']);
  assert.match(job.steps[0].detail, /syncs every 15 minutes/);
});

test('one run at a time', async () => {
  mock.state.sync.syncHangs = true;
  assert.equal((await post('/api/setup/sync')).status, 200);
  const r = await post('/api/setup/sync');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /already making changes/);
  await finished();
});
