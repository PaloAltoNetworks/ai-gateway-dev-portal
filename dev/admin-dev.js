// Local dev for the admin console: mock SCM auth + management APIs, a stub SSO provider, and the
// console on a config under .data/, pointed at the mock. Nothing here reaches a real tenant.
//   bun run dev:admin
// The console's link uses a fixed code in dev, so the same link works again after each --watch restart.
// As in production, it works once per start; reopen it after a restart.
// Delete .data/admin-config.json to run setup from the start.
import path from 'node:path';
import { startMockMgmtPlane, startStubIdp } from './mock-mgmt-plane.js';
import { createAdminConsole } from '../admin.js';
import { loadConfig, saveConfig } from '../config.js';

const mock = await startMockMgmtPlane({ port: 4020 });
const idp = await startStubIdp({ port: 4021 });
const configPath = path.resolve(import.meta.dir, '..', '.data', 'admin-config.json');
const cfg = loadConfig(configPath);
cfg.endpoints = { authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL };
saveConfig(configPath, cfg);

const port = Number(process.env.PORT) || 4100;
const token = 'dev-only-admin-token';
createAdminConsole({ configPath, port, token, docsBase: process.env.DOCS_BASE }).listen(port, '127.0.0.1', () => console.log(`Admin console: http://127.0.0.1:${port}/?k=${token}
Config: ${configPath}

Answers for setup (everything is a local stand-in):
  Service account   client ID ${mock.env.SCM_CLIENT_ID}, secret ${mock.env.SCM_CLIENT_SECRET}, TSG ID ${mock.env.SCM_TSG_ID}
  Gateway URL       https://gateway.example.com/v1 (use "Save without checking"), or ${mock.url}/v1
  Portal address    http://localhost:3000
  SSO               issuer ${idp.issuer}, client ID ${idp.clientId}, secret ${idp.clientSecret}
"Try it on this machine" signs you in as ${idp.state.email} through the stub SSO provider.`));
