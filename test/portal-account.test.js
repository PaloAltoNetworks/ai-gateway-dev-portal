// One credential: the admin gives the console a Superuser, and the console makes the user portal a View Only account
// of its own through IAM, so the deploy files never carry the Superuser. The Superuser becomes the key admin. A View
// Only account still works as before. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { saveConfig, loadConfig, emptyConfig, envObject } from '../src/console/config.js';

const TOKEN = 'portal-account-test-token-0123456789abcdef01234';
let mock, dir, configPath, server, base, auth;

before(async () => {
  mock = await startMockMgmtPlane();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-account-'));
  configPath = path.join(dir, 'config.json');
  saveConfig(configPath, { ...emptyConfig(), endpoints: mock.endpoints });
  server = createAdminConsole({ configPath, token: TOKEN, docsBase: 'https://docs.example.com/', accountWait: { timeoutMs: 300, pollMs: 50 } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ code: TOKEN }) });
  auth = `Bearer ${(await s.json()).session}`;
});
after(async () => {
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const get = async p => { const r = await fetch(base + p, { headers: { authorization: auth } }); return { status: r.status, body: await r.json() }; };
const cfg = () => loadConfig(configPath);
const su = () => ({ clientId: mock.keyAdmin.clientId, clientSecret: mock.keyAdmin.clientSecret, tsgId: mock.env.SCM_TSG_ID });
const viewOnly = () => ({ clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
const auditLines = () => fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const writesTo = plane => mock.state.calls.filter(c => c.plane === plane && c.method !== 'GET');

test('a Superuser that may not make accounts: a plain sentence, and nothing saved', async () => {
  mock.state.accountsDenied = true;
  const r = await post('/api/setup/scm', su());
  mock.state.accountsDenied = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /may not make a service account.*Or enter a View Only account you made for the user portal\./);
  assert.deepEqual([cfg().scm.clientId, cfg().keyAdmin.clientId, cfg().steps.scm], ['', '', undefined]);
});

test('a role the console cannot give: the account it made is removed again', async () => {
  mock.state.grantDenied = true;
  const r = await post('/api/setup/scm', su());
  mock.state.grantDenied = false;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /may not give the new account the View Only Administrator role/);
  assert.deepEqual(mock.state.accounts, [], 'removed');
  assert.equal(cfg().scm.clientId, '');
  assert.equal(auditLines().at(-1).outcome, 'error');
});

// A Superuser whose role IAM did not return never becomes the user portal's account.
for (const [what, answer] of [['refuses', 403], ['fails', [503, { error: 'down' }]], ['answers without a list', { count: 0 }], ['lists no row for it', { count: 0, items: [] }]]) {
  test(`IAM ${what}: a Superuser is refused, not saved as the user portal's account`, async () => {
    mock.state.policiesAnswer = answer;
    const r = await post('/api/setup/scm', su());
    mock.state.policiesAnswer = undefined;
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /can change keys/);
    assert.deepEqual([cfg().scm.clientId, cfg().keyAdmin.clientId, cfg().steps.scm], ['', '', undefined]);
    assert.ok(!Object.values(envObject(cfg())).some(v => v.includes(mock.keyAdmin.clientSecret)));
  });
}

test('a Superuser: the console makes the user portal a View Only account, and keeps the Superuser as key admin', async () => {
  const r = await post('/api/setup/scm', su());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.account, 'superuser');
  assert.equal(r.body.portalAccount.made, true);
  assert.match(r.body.portalAccount.name, /^ai-user-portal-[0-9a-f]{6}$/);
  assert.equal(r.body.redeploy, true);
  const [made] = mock.state.accounts;
  assert.equal(made.name, r.body.portalAccount.name);
  const grants = writesTo('iam').filter(c => c.path === '/access_policies');
  assert.ok(grants.every(c => c.body.role === 'view_only_admin'), 'the console grants no other role');
  assert.deepEqual(grants.filter(c => c.body.principal === made.client_id).map(c => c.body), [{ principal: made.client_id, resource: `prn:${mock.env.SCM_TSG_ID}::::`, role: 'view_only_admin' }], 'View Only on the tenant, and nothing else');
  const c = cfg();
  assert.deepEqual([c.scm.clientId, c.scm.clientSecret, c.scm.made.id], [made.client_id, made.client_secret, made.id]);
  assert.deepEqual(c.keyAdmin, su());
  assert.ok(c.steps.scm && c.steps.keyadmin && c.portal.deliveryKey);
  const env = envObject(c);
  assert.equal(env.SCM_CLIENT_ID, made.client_id);
  assert.ok(!Object.values(env).some(v => v.includes(mock.keyAdmin.clientSecret) || v.includes(mock.keyAdmin.clientId)), 'the deploy files never carry the Superuser');
  assert.deepEqual(auditLines().at(-1), { ...auditLines().at(-1), audit: 'account.make', outcome: 'ok', name: made.name, id: made.id, role: 'view_only_admin' });
  assert.ok(!JSON.stringify(auditLines()).includes(made.client_secret), 'no secret in the audit log');
});

test('the made account only reads; setup shows the Superuser the admin gave, and names the made account', async () => {
  const s = (await get('/api/setup')).body.values.scm;
  assert.deepEqual(s, { clientId: mock.keyAdmin.clientId, tsgId: mock.env.SCM_TSG_ID, hasSecret: true,
    portalAccount: { name: mock.state.accounts[0].name, clientId: mock.state.accounts[0].client_id, at: cfg().scm.made.at } });
  assert.ok(!JSON.stringify((await get('/api/setup')).body).includes(mock.state.accounts[0].client_secret));
  const roles = mock.state.policies.filter(p => p.principal === mock.state.accounts[0].client_id).map(p => p.role);
  assert.deepEqual(roles, ['view_only_admin']);
});

test('checking again with the secret left empty keeps the account', async () => {
  const before = mock.state.accounts.length;
  const r = await post('/api/setup/scm', { ...su(), clientSecret: '' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.portalAccount, { name: mock.state.accounts[0].name, made: false });
  assert.equal(r.body.redeploy, false);
  assert.equal(mock.state.accounts.length, before);
});

test('an account someone removed is made again', async () => {
  mock.state.accounts = [];
  const r = await post('/api/setup/scm', su());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.portalAccount.made, true);
  assert.equal(cfg().scm.clientId, mock.state.accounts[0].client_id);
});

test('an account that does not sign in yet is kept, and the next check uses it', async () => {
  mock.state.accounts = [];
  mock.state.accountsAsleep = true;
  const r = await post('/api/setup/scm', su());
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^The console made ai-user-portal-[0-9a-f]{6}, but it does not sign in yet\. Check again in a minute\.$/);
  assert.equal(cfg().scm.clientId, mock.state.accounts[0].client_id, 'saved as soon as it existed');
  mock.state.accountsAsleep = false;
  const again = await post('/api/setup/scm', { ...su(), clientSecret: '' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.portalAccount.made, false);
  assert.equal(mock.state.accounts.length, 1);
});

test('delete: the console deletes the account it made, one already gone included, and setup starts again', async () => {
  const id = cfg().scm.made.id;
  const r = await post('/api/setup/account/remove', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // The accounts made before and no longer used (someone removed one; one did not sign in in time) go too.
  assert.equal(r.body.names.length, 3);
  assert.ok(r.body.names.every(n => /^ai-user-portal-[0-9a-f]{6}$/.test(n)));
  assert.deepEqual(cfg().retired, []);
  assert.ok(!mock.state.accounts.some(a => a.id === id));
  assert.equal(cfg().scm.made, undefined);
  assert.equal(cfg().scm.clientId, '');
  assert.equal(cfg().steps.scm, undefined);
  assert.equal(cfg().setupDone, false);
  assert.equal(cfg().keyAdmin.clientId, mock.keyAdmin.clientId, 'the Superuser stays the key admin');
  const none = await post('/api/setup/account/remove', {});
  assert.equal(none.status, 400);
  assert.match(none.body.error, /^The console made no account for the user portal/);
  assert.equal((await post('/api/setup/scm', su())).status, 200);
  mock.state.accounts = [];
  assert.equal((await post('/api/setup/account/remove', {})).status, 200, 'an account someone removed already');
  assert.equal(auditLines().filter(l => l.audit === 'account.remove' && l.outcome === 'ok').length, 4);
});

test('a View Only account is the user portal\'s own, as before, and no account is made', async () => {
  const made = mock.state.accounts.length;
  const r = await post('/api/setup/scm', viewOnly());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.account, 'view-only');
  assert.equal(mock.state.accounts.length, made);
  assert.equal(cfg().scm.clientId, mock.env.SCM_CLIENT_ID);
  assert.equal(cfg().scm.made, undefined);
});

test('IAM refused: a View Only account still works, since it cannot write keys', async () => {
  mock.state.policiesAnswer = 403;
  const r = await post('/api/setup/scm', viewOnly());
  mock.state.policiesAnswer = undefined;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.account, 'view-only');
  assert.equal(cfg().scm.clientId, mock.env.SCM_CLIENT_ID);
});

// An account the console made stays recorded until the console deletes it.
test('a View Only account after a made one: the made account is kept on record, and Delete account removes it', async () => {
  assert.equal((await post('/api/setup/scm', su())).status, 200);
  const a = cfg().scm.made;
  assert.ok(a);
  const r = await post('/api/setup/scm', viewOnly());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(cfg().scm.made, undefined);
  assert.deepEqual(cfg().retired.map(x => x.id), [a.id]);
  assert.ok(mock.state.accounts.some(x => x.id === a.id), 'not deleted while a running portal may use it');
  const del = await post('/api/setup/account/remove', {});
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.deepEqual(del.body.names, [a.name]);
  assert.ok(!mock.state.accounts.some(x => x.id === a.id));
  assert.deepEqual(cfg().retired, []);
  assert.equal(cfg().scm.clientId, mock.env.SCM_CLIENT_ID, 'the account the admin gave stays');
  assert.ok(cfg().steps.scm);
});

test('entering the made account by hand keeps it the console\'s to delete', async () => {
  assert.equal((await post('/api/setup/scm', su())).status, 200);
  const a = mock.state.accounts.find(x => x.id === cfg().scm.made.id);
  const r = await post('/api/setup/scm', { clientId: a.client_id, clientSecret: a.client_secret, tsgId: mock.env.SCM_TSG_ID });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(cfg().scm.made.id, a.id);
  assert.deepEqual(cfg().retired, []);
});

test('a re-check that makes a new account keeps the old one on record, and Delete account removes both', async () => {
  const a = cfg().scm.made;
  mock.state.accountsAsleep = true;
  const r = await post('/api/setup/scm', { ...su(), clientSecret: '' });
  mock.state.accountsAsleep = false;
  assert.equal(r.status, 400);
  const b = cfg().scm.made;
  assert.notEqual(a.id, b.id);
  assert.deepEqual(cfg().retired.map(x => x.id), [a.id]);
  const del = await post('/api/setup/account/remove', {});
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.deepEqual(del.body.names, [a.name, b.name]);
  assert.ok(!mock.state.accounts.some(x => x.id === a.id || x.id === b.id));
  assert.deepEqual([cfg().retired, cfg().scm.made, cfg().scm.clientId], [[], undefined, '']);
});
