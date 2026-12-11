// Setup without a browser: `up` drives the admin console's own API in-process through each track, waits for --yes
// before changing directory sync, and writes the deployment files; `down` takes back what the console made. Against
// the mock management plane, the stub sign-in provider and the fake Keycloak. Tests run in order and share state.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { startFakeKeycloak } from '../dev/fake-keycloak.js';
import { up, down, parseHeadlessArgs, readCreds, Usage, EXIT } from '../src/console/headless.js';
import { saveConfig, loadConfig, emptyConfig } from '../src/console/config.js';
import { DEMO_DIRECTORY } from '../src/console/scan.js';

let mock, idp, kc, dir;
before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  kc = await startFakeKeycloak();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-headless-'));
});
after(async () => {
  await kc.close();
  await idp.close();
  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const creds = (name, c, extra = '') => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, `Client ID: ${c.clientId}\nClient Secret: ${c.clientSecret}\n${extra}`, { mode: 0o600 });
  return f;
};
const su = () => creds('su.txt', mock.keyAdmin, `TSG ID: ${mock.env.SCM_TSG_ID}\n`);
// A fresh setup file for each tenant, pointed at the mock.
const fresh = name => {
  const p = path.join(dir, name, 'config.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  saveConfig(p, { ...emptyConfig(), endpoints: mock.endpoints });
  return p;
};
const consoleOpts = { docsBase: 'https://docs.example.com/', accountWait: { timeoutMs: 500, pollMs: 20 }, syncWait: { pollMs: 5, timeoutMs: 500 },
  cacheWait: { pollMs: 10, timeoutMs: 3000 } };
// Runs a command and keeps what it printed.
const run = async (fn, o, extra = {}) => {
  const lines = [];
  const code = await fn(o, { print: l => { lines.push(l); extra.onLine?.(l); }, tty: false, pollMs: 5, rescanMs: 10, startCommand: 'ai-user-portal admin',
    consoleOpts: { ...consoleOpts, ...extra.consoleOpts } });
  return { code, out: lines.join('\n') };
};
const tenantWrites = from => mock.state.calls.slice(from).filter(c => c.method !== 'GET' && !/^\/(auth|oauth2)/.test(c.path)).map(c => `${c.method} ${c.path}`);

/* ── Arguments and credentials ── */
test('arguments: flags with a value, --flag=value, --yes; unknown, empty or half-given ones are refused', () => {
  assert.deepEqual(parseHeadlessArgs('up', ['--creds', 'a.txt', '--gateway=https://gw.example.com/v1', '--yes']), { yes: true, creds: 'a.txt', gateway: 'https://gw.example.com/v1' });
  assert.throws(() => parseHeadlessArgs('up', ['--port', '1']), e => e instanceof Usage && /Unknown option for up: --port/.test(e.message));
  assert.throws(() => parseHeadlessArgs('up', ['--creds']), /--creds needs a value/);
  assert.throws(() => parseHeadlessArgs('up', ['--target', 'helm']), /docker, kubernetes or linux/);
  assert.throws(() => parseHeadlessArgs('up', ['--wait', 'soon']), /number of minutes/);
  assert.throws(() => parseHeadlessArgs('up', ['--sso-issuer', 'https://login.example.com']), /all three of --portal-url, --sso-issuer and --sso-creds/);
  assert.throws(() => parseHeadlessArgs('down', ['--creds', 'a.txt']), /Unknown option for down/);
  assert.deepEqual(parseHeadlessArgs('down', ['--yes', '--config', '/tmp/c.json']), { yes: true, config: '/tmp/c.json' });
});

test('credentials: the lines Strata Cloud Manager shows, KEY=value lines or JSON; a file without both is refused', () => {
  const f = (name, body) => { const p = path.join(dir, `creds-${name}`); fs.writeFileSync(p, body); return p; };
  assert.deepEqual(readCreds(f('a', 'Client ID: sa@1234567890.iam.panserviceaccount.com\nClient Secret: s3cr3t-value\n')),
    { clientId: 'sa@1234567890.iam.panserviceaccount.com', clientSecret: 's3cr3t-value' });
  assert.deepEqual(readCreds(f('b', 'SCM_CLIENT_ID=sa@1.iam.panserviceaccount.com\nSCM_CLIENT_SECRET=x-y\nSCM_TSG_ID=1\n')),
    { clientId: 'sa@1.iam.panserviceaccount.com', clientSecret: 'x-y', tsgId: '1' });
  assert.deepEqual(readCreds(f('c', JSON.stringify({ client_id: 'web-app', client_secret: 'abc~def.ghi' }))), { clientId: 'web-app', clientSecret: 'abc~def.ghi' });
  assert.throws(() => readCreds(f('d', 'Client ID: only-an-id\n')), /needs a client ID and a client secret/);
  assert.throws(() => readCreds(path.join(dir, 'missing.txt'), '--sso-creds'), /--sso-creds: could not read .*missing\.txt, there is no such file/);
});

/* ── Finish sync: a directory AI Gateway does not sync from yet ── */
let configB;
test('up, the first time, needs a service account and the gateway', async () => {
  configB = fresh('b');
  await assert.rejects(run(up, { configPath: configB, gateway: `${mock.url}/v1` }), e => e instanceof Usage && /Give --creds the first time/.test(e.message));
  await assert.rejects(run(up, { configPath: configB, creds: su() }), e => e instanceof Usage && /Give --gateway the first time/.test(e.message));
  assert.equal(loadConfig(configB).steps.scm, undefined);
});

test('up without --yes: makes the portal its account, then stops before directory sync and lists the changes', async () => {
  mock.state.sync.domain = null;
  mock.state.sync.mappings = [];
  const from = mock.state.calls.length;
  const r = await run(up, { configPath: configB, creds: su(), gateway: `${mock.url}/v1` });
  assert.equal(r.code, EXIT.waiting, r.out);
  assert.match(r.out, /ok Account +Made ai-user-portal-[0-9a-f]{6}, the user portal's View Only account\. The Superuser stays on this computer\./);
  assert.match(r.out, /ok Gateway +localhost:\d+/);
  assert.match(r.out, /Connect AI Gateway to the corp\.example\.com directory, matching people by email address/);
  assert.match(r.out, /!! +These change directory sync for the whole organisation\. Run the same command with --yes to make them\./);
  assert.equal(mock.state.sync.domain, null);
  assert.deepEqual(tenantWrites(from).filter(w => !/service_accounts|access_policies/.test(w)), []);
  assert.ok(!fs.existsSync(path.join(path.dirname(configB), 'portal.env')));
  assert.ok(!r.out.includes(mock.keyAdmin.clientSecret));
});

test('up --yes, again: the saved account; connects, maps each group to its workspace, syncs, and writes the files', async () => {
  const accounts = mock.state.accounts.length;
  const r = await run(up, { configPath: configB, yes: true });
  assert.equal(r.code, EXIT.done, r.out);
  assert.equal(mock.state.accounts.length, accounts, 'no second account');
  assert.equal(mock.state.sync.domain, 'corp.example.com');
  assert.deepEqual(mock.state.sync.mappings.map(m => m.workspace).sort(), ['ws-data', 'ws-quant']);
  assert.match(r.out, /ok +Connect AI Gateway to corp\.example\.com\./);
  assert.match(r.out, /ok +Run a full sync and wait until people appear\./);
  assert.match(r.out, /!! Sign-in +Not set, so people cannot sign in/);
  const env = path.join(path.dirname(configB), 'portal.env');
  assert.equal(fs.statSync(env).mode & 0o777, 0o600);
  const c = loadConfig(configB), text = fs.readFileSync(env, 'utf8');
  assert.ok(c.setupDone);
  assert.ok(text.includes(`SCM_CLIENT_ID=${c.scm.clientId}`) && c.scm.clientId !== mock.keyAdmin.clientId);
  assert.ok(!text.includes(mock.keyAdmin.clientSecret), 'the Superuser never reaches the deploy files');
  assert.match(r.out, /ok Files +.*portal\.env, readable only by you/);
  assert.match(r.out, /# Start the user portal\n +docker run -d .*--env-file portal\.env/);
  assert.ok(!r.out.includes(c.scm.clientSecret) && !r.out.includes(mock.keyAdmin.clientSecret));
});

test('up with sign-in, on a ready tenant: changes nothing else, and says which redirect URI to add', async () => {
  const from = mock.state.calls.length;
  const sso = creds('sso.txt', { clientId: idp.clientId, clientSecret: idp.clientSecret });
  const r = await run(up, { configPath: configB, portalUrl: 'https://portal.example.com', ssoIssuer: idp.issuer, ssoCreds: sso, target: 'kubernetes', out: path.join(dir, 'k8s') });
  assert.equal(r.code, EXIT.done, r.out);
  assert.match(r.out, /ok Tenant +AI Gateway syncs people from the corp\.example\.com directory/);
  assert.match(r.out, new RegExp(`ok Sign-in +${idp.issuer.replace(/[.]/g, '\\.')}\\. Add https://portal\\.example\\.com/auth/callback to its redirect URIs\\.`));
  assert.deepEqual(tenantWrites(from), []);
  assert.equal(fs.statSync(path.join(dir, 'k8s', 'portal.yaml')).mode & 0o777, 0o600);
  assert.match(r.out, /# Create the namespace.*\n +kubectl apply -f portal\.yaml/);
  assert.ok(!r.out.includes(idp.clientSecret));
});

// Secrets never go to a folder other users can write to, nor into a file someone planted there.
test('up --out refuses a folder other users can write to, and leaves what is planted there alone', async () => {
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o777);
  const planted = path.join(shared, `portal.env.${process.pid}.tmp`);
  fs.writeFileSync(planted, '');
  fs.chmodSync(planted, 0o666);
  await assert.rejects(run(up, { configPath: configB, out: shared }), /Other users can write to the output folder .*--out/);
  assert.equal(fs.readFileSync(planted, 'utf8'), '');
  assert.ok(!fs.existsSync(path.join(shared, 'portal.env')));
  const mine = path.join(dir, 'mine');
  const r = await run(up, { configPath: configB, out: mine });
  assert.equal(r.code, EXIT.done, r.out);
  assert.equal(fs.statSync(path.join(mine, 'portal.env')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(mine).filter(f => f.endsWith('.tmp')), [], 'no temp file left');
});

test('down without --yes lists what it takes back and what it keeps, and changes nothing', async () => {
  const accounts = mock.state.accounts.length;
  const r = await run(down, { configPath: configB });
  assert.equal(r.code, EXIT.waiting);
  assert.match(r.out, /The user portal's service account, ai-user-portal-[0-9a-f]{6}/);
  assert.match(r.out, /It keeps:\n.*Directory sync to corp\.example\.com, and its mappings/);
  assert.equal(mock.state.accounts.length, accounts);
});

test('down --yes deletes the account the console made, keeps directory sync, and setup starts again', async () => {
  const { made, clientId } = loadConfig(configB).scm;
  const r = await run(down, { configPath: configB, yes: true });
  assert.equal(r.code, EXIT.done, r.out);
  assert.ok(!mock.state.accounts.some(a => a.id === made.id));
  assert.ok(!mock.state.policies.some(p => p.principal === clientId));
  assert.equal(mock.state.sync.domain, 'corp.example.com');
  const c = loadConfig(configB);
  assert.equal(c.setupDone, false);
  assert.equal(c.steps.scm, undefined);
  assert.equal(c.scm.clientId, '');
  assert.match(r.out, /ok Account +Deleted ai-user-portal-[0-9a-f]{6}\./);
  assert.match(r.out, /still holds the Superuser's secret\. Delete it when you are done: rm /);
  const again = await run(down, { configPath: configB, yes: true });
  assert.equal(again.code, EXIT.done);
  assert.match(again.out, /made nothing in Strata Cloud Manager that is still there/);
});

/* ── Demo tenant: no directory with people, so a demo tenant ── */
let configC;
test('up --yes on an empty tenant builds the demo tenant, waiting once for the Full Sync', async () => {
  mock.state.sync.domain = null;
  mock.state.sync.mappings = [];
  mock.state.cie.directories = [];
  for (const w of mock.state.workspaces) w.people = [];
  configC = fresh('c');
  let asked = 0;
  const r = await run(up, { configPath: configC, creds: su(), gateway: `${mock.url}/v1`, yes: true }, {
    consoleOpts: { demo: { docker: kc.docker, baseUrl: kc.url } },
    onLine: l => { if (/choose Full Sync from Actions/.test(l)) { asked++; mock.state.cieFullSync(DEMO_DIRECTORY); } },
  });
  assert.equal(r.code, EXIT.done, r.out);
  assert.equal(asked, 1);
  assert.equal(mock.state.sync.domain, DEMO_DIRECTORY);
  assert.match(r.out, /A demo tenant: 4 people in Demo Research and Demo Support/);
  assert.match(r.out, /ok +Let AI Gateway accept its tokens\./);
  assert.match(r.out, /ok Sign-in +The demo provider on this computer/);
  const c = loadConfig(configC);
  assert.ok(c.setupDone && c.jwt.enabled && c.onboard.demo.at);
});

test('down --yes takes the demo tenant down and deletes the account', async () => {
  const pre = await run(down, { configPath: configC });
  assert.match(pre.out, new RegExp(`The demo tenant: Keycloak on this computer and its JWT keys, directory sync to ${DEMO_DIRECTORY}`));
  assert.doesNotMatch(pre.out, /signing keys the console gave AI Gateway/);
  const r = await run(down, { configPath: configC, yes: true }, { consoleOpts: { demo: { docker: kc.docker, baseUrl: kc.url } } });
  assert.equal(r.code, EXIT.done, r.out);
  assert.equal(mock.state.sync.domain, null);
  const c = loadConfig(configC);
  assert.ok(!c.jwt.enabled && !c.onboard.demo.at && !c.scm.made);
  assert.match(r.out, /ok +Turn directory sync off\./);
});

/* ── Activate the Cloud Identity Engine: no Cloud Identity Engine ── */
test('up on a tenant without the Cloud Identity Engine says to activate it, and waits for --wait minutes', async () => {
  const cie = mock.state.cie;
  mock.state.cie = null;
  try {
    const r = await run(up, { configPath: fresh('d'), creds: su(), gateway: `${mock.url}/v1`, yes: true, wait: '0' });
    assert.equal(r.code, EXIT.waiting, r.out);
    assert.match(r.out, /!! Tenant +This tenant has no Cloud Identity Engine\. .*Activate it for this tenant in Strata Cloud Manager\./);
    assert.match(r.out, /The Cloud Identity Engine is not active yet\. Run the same command again once it is\./);
  } finally {
    mock.state.cie = cie;
  }
  // The account it made, taken back.
  assert.equal((await run(down, { configPath: path.join(dir, 'd', 'config.json'), yes: true })).code, EXIT.done);
});
