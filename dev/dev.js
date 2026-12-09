// Local dev: mock SCM auth + management APIs + portal, signed in as DEV_LOGIN_EMAIL without SSO.
// Developer portal at /, admin portal at /admin.
import { startMockMgmtPlane } from './mock-mgmt-plane.js';
import { createApp } from '../server.js';

const mock = await startMockMgmtPlane({ port: 4010 });
const port = Number(process.env.PORT) || 3000;
createApp({
  ...process.env,
  NODE_ENV: 'development',
  PORT: String(port),
  ...mock.env,
  SESSION_SECRET: 'dev-only-secret-dev-only-secret-0000',
  DEV_LOGIN_EMAIL: process.env.DEV_LOGIN_EMAIL || 'sarah.chen@example.com',
  // Sarah is a portal admin by default, so both / and /admin can be tried. DEV_LOGIN_GROUPS= to drop it.
  DEV_LOGIN_GROUPS: process.env.DEV_LOGIN_GROUPS ?? 'portal-admins',
  ADMIN_GROUPS: process.env.ADMIN_GROUPS || 'portal-admins',
  GATEWAY_URL: process.env.GATEWAY_URL || 'https://gateway.example.com/v1',
}).listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Portal: http://localhost:${port}  (mock management plane: ${mock.url})`));
