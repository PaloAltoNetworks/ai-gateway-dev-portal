// One credential, end to end against a real tenant: the admin console gets a Superuser in its first step, makes the
// user portal a View Only account of its own through IAM, and keeps the Superuser as the key admin. The run checks
// that the new account reads AI Gateway but may not change a key, that the deploy files carry it and never the
// Superuser, and that checking again keeps it. At the end it deletes the account it made. Prints no secrets or IDs.
//
//   KEY_ADMIN_CREDS_FILE=<Superuser> bun dev/e2e/account.js
//
// The creds file holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../../src/console/admin.js';
import { createGateway, gatewayConfigFromEnv, KEY_ADMIN_ROUTES, ONBOARD_ROUTES } from '../../src/shared/gateway.js';
import { loadConfig, configToEnv } from '../../src/console/config.js';

const env = process.env;
if (!env.KEY_ADMIN_CREDS_FILE) { console.error('Set KEY_ADMIN_CREDS_FILE.'); process.exit(2); }
const t = fs.readFileSync(env.KEY_ADMIN_CREDS_FILE.replace(/^~(?=\/)/, os.homedir()), 'utf8');
const su = { clientId: t.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret: t.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1] };
su.tsgId = su.clientId?.match(/@(\d+)\./)?.[1];
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const client = (c, routes) => createGateway(gatewayConfigFromEnv({ SCM_CLIENT_ID: c.clientId, SCM_CLIENT_SECRET: c.clientSecret, SCM_TSG_ID: c.tsgId }), { routes });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-account-'));
fs.chmodSync(dir, 0o700);
const configPath = path.join(dir, 'config.json');
const port = 4192, code = crypto.randomBytes(32).toString('base64url');
const server = createAdminConsole({ configPath, port, token: code, docsBase: 'https://example.com/' });
await new Promise(r => server.listen(port, '127.0.0.1', r));
const CON = `http://127.0.0.1:${port}`;
const session = (await (await fetch(`${CON}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CON }, body: JSON.stringify({ code }) })).json()).session;
const api = async (method, p, body) => {
  const r = await fetch(CON + p, { method, headers: { authorization: `Bearer ${session}`, origin: CON, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

let made = null;
try {
  const start = Date.now();
  const r = await api('POST', '/api/setup/scm', su);
  check('Service account: a Superuser makes the user portal its own account', r.body?.ok && r.body.account === 'superuser' && r.body.portalAccount?.made,
    r.body?.error || `${r.body.portalAccount?.name?.replace(/[0-9a-f]{6}$/, 'xxxxxx')}, ${Math.round((Date.now() - start) / 1000)} s, ${r.body.workspaces.length} workspaces`);
  const c = loadConfig(configPath);
  made = c.scm.made ? { id: c.scm.made.id } : null;
  if (!made) throw new Error('no account made');
  const portal = { clientId: c.scm.clientId, clientSecret: c.scm.clientSecret, tsgId: c.scm.tsgId };
  check('The Superuser is the key admin; the portal\'s account is another', c.keyAdmin.clientId === su.clientId && portal.clientId !== su.clientId && !!c.steps.keyadmin);

  const ws = await client(portal, KEY_ADMIN_ROUTES).freshWorkspaces();
  check('The new account reads AI Gateway', ws.length > 0, `${ws.length} workspaces`);
  const writes = await client(portal, KEY_ADMIN_ROUTES).userKeys.canWrite(ws[0].id);
  check('The new account may not change a key', writes === false);
  const roles = (await client(su, KEY_ADMIN_ROUTES).tenant.accessPolicies()).filter(p => p.principal === portal.clientId).map(p => p.role);
  check('Its only role is View Only Administrator', roles.length === 1 && roles[0] === 'view_only_admin', roles.join(', '));

  // What Deploy writes into every file (Deploy itself waits for the rest of setup).
  const vars = configToEnv(loadConfig(configPath));
  check('The deploy files carry the new account, never the Superuser', vars.find(v => v.name === 'SCM_CLIENT_ID')?.value === portal.clientId
    && !JSON.stringify(vars).includes(su.clientId) && !JSON.stringify(vars).includes(su.clientSecret));

  const again = await api('POST', '/api/setup/scm', { ...su, clientSecret: '' });
  check('Checking again, with the secret left empty, keeps the account', again.body?.ok && again.body.portalAccount?.made === false, again.body?.error);
  check('No other account was made', loadConfig(configPath).scm.made.id === made.id);
} catch (err) {
  check('Run finished', false, err.message);
} finally {
  if (made) {
    const del = await client(su, ONBOARD_ROUTES).onboard.iam.removeAccount(made.id).then(() => true, e => e.message);
    check('The account the run made is deleted', del === true, del === true ? '' : del);
  }
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter(x => !x).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
