// Local dev for the admin console: mock SCM auth + management APIs, a stub SSO provider, and the
// console on a config under .data/, pointed at the mock. Nothing here reaches a real tenant.
//   bun run dev:admin
// The console's link uses a fixed code in dev that keeps working, so the same link opens the console
// after each --watch restart, and dev/shoot.js can open it for every screenshot.
// Delete .data/admin-config.json to run setup from the start. SETUP=done finishes setup against the
// stand-ins at start, so Deploy and Settings can be opened at once. Demo runs a stand-in Keycloak too;
// DEMO=docker runs the real one in Docker instead. TENANT starts the stand-in tenant in another state (see below).
// TRUST=url|keys has AI Gateway take the stub SSO provider's tokens already.
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from './mock-mgmt-plane.js';
import { startFakeKeycloak } from './fake-keycloak.js';
import { createAdminConsole } from '../src/console/admin.js';
import { loadConfig, saveConfig } from '../src/console/config.js';

const mock = await startMockMgmtPlane({ port: 4020 });
// TENANT starts the stand-in tenant in another state, to see each case of Your tenant: finish-sync, no group mapped;
// sync-off, directory sync off; demo, no directory with people; activate-cie, no Cloud Identity Engine. In finish-sync
// and sync-off the Quant Research group has a member, so a full sync brings someone in.
const tenant = (process.env.TENANT || '').toLowerCase();
if (tenant === 'finish-sync' || tenant === 'sync-off') {
  mock.state.sync.mappings = [];
  for (const w of mock.state.workspaces) w.people = [];
  mock.state.cie.directories[0].groups.find(g => g.id === 'grp-quant').members = ['diana.prince@example.com'];
}
if (tenant === 'sync-off') mock.state.sync.domain = null;
if (tenant === 'demo') { mock.state.sync.domain = null; mock.state.cie.directories = []; for (const w of mock.state.workspaces) w.people = []; }
// The full sync of a CIE Directory that someone clicks in Cloud Identity Engine, 8 seconds after each change.
mock.state.cieAutoSyncMs = Number(process.env.CIE_SYNC_MS ?? 8000);
if (tenant === 'activate-cie') mock.state.cie = null;
const idp = await startStubIdp({ port: 4021 });
// TRUST=url|keys: AI Gateway already takes the stub SSO provider's tokens, set up in Strata Cloud Manager by its JWKS
// URL or by its key, so the sign-in step and Keys show JWT first.
if (process.env.TRUST === 'url') mock.state.auth.jwks_url = `${idp.issuer}/keys`;
if (process.env.TRUST === 'keys') mock.state.auth.jwks = { keys: (await (await fetch(`${idp.issuer}/keys`)).json()).keys.filter(k => k.kid === 'stub-1') };
const kc = process.env.DEMO === 'docker' ? null : await startFakeKeycloak({ port: 4022 });
const configPath = path.resolve(import.meta.dir, '..', '.data', 'admin-config.json');
const cfg = loadConfig(configPath);
cfg.endpoints = mock.endpoints;
saveConfig(configPath, cfg);

const port = Number(process.env.PORT) || 4100;
const token = 'dev-only-admin-token';
createAdminConsole({ configPath, port, token, docsBase: process.env.DOCS_BASE, reuseLaunchCode: true, demo: kc ? { docker: kc.docker, baseUrl: kc.url } : {} }).listen(port, '127.0.0.1', async () => {
  if (process.env.SETUP === 'done') await finishSetup(`http://127.0.0.1:${port}`);
  console.log(`Admin console: http://127.0.0.1:${port}/?k=${token}
Config: ${configPath}

Answers for setup (everything is a local stand-in):
  Service account   client ID ${mock.env.SCM_CLIENT_ID}, secret ${mock.env.SCM_CLIENT_SECRET}, TSG ID ${mock.env.SCM_TSG_ID}
  Gateway URL       https://gateway.example.com/v1 (use "Save without checking"), or ${mock.url}/v1
  Portal address    http://localhost:3000
  SSO               issuer ${idp.issuer}, client ID ${idp.clientId}, secret ${idp.clientSecret}
  Key admin         client ID ${mock.keyAdmin.clientId}, secret ${mock.keyAdmin.clientSecret}
  Service keys      metadata key service_owner; team-data, sarah.chen@example.com, diane.kowalski@example.com`);
});

// Run every setup step over the console's own API, as the setup page would.
async function finishSetup(base) {
  const post = (p, body, auth) => fetch(base + p, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: base, ...(auth && { authorization: `Bearer ${auth}` }) } }).then(r => r.json());
  const { session } = await post('/api/session', { code: token });
  const steps = [
    ['/api/setup/scm', { clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID }],
    ['/api/setup/gateway', { url: `${mock.url}/v1`, portalName: 'AI User Portal' }],
    ['/api/setup/sso', { publicUrl: 'http://localhost:3000', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }],
    ['/api/setup/keyadmin', mock.keyAdmin],
    // The mock's service keys name their owners by email and by team-data.
    ['/api/setup/servicekeys', { metadataKeys: ['service_owner'], owners: { 'team-data': ['sarah.chen@example.com', 'diane.kowalski@example.com'] } }],
    ['/api/setup/done', {}],
  ];
  for (const [p, body] of steps) {
    const r = await post(p, body, session);
    if (!r.ok) { console.error(`SETUP=done stopped at ${p}: ${r.error}`); return; }
  }
  console.log('Setup is finished (SETUP=done).');
}
