// Local dev: mock SCM auth + management APIs + the user portal, signed in as DEV_LOGIN_EMAIL
// without SSO. The admin console has its own dev script: bun run dev:admin.
import { startMockMgmtPlane } from './mock-mgmt-plane.js';
import { createApp } from '../server.js';

const mock = await startMockMgmtPlane({ port: 4010 });
const port = Number(process.env.PORT) || 3000;
const app = createApp({
  ...process.env,
  NODE_ENV: 'development',
  PORT: String(port),
  ...mock.env,
  SESSION_SECRET: 'dev-only-secret-dev-only-secret-0000',
  DEV_LOGIN_EMAIL: process.env.DEV_LOGIN_EMAIL || 'sarah.chen@example.com',
  DEV_LOGIN_GROUPS: process.env.DEV_LOGIN_GROUPS || '',
  GATEWAY_URL: process.env.GATEWAY_URL || 'https://gateway.example.com/v1',
});
app.listen(port, process.env.HOST || '127.0.0.1', () => { console.log(`User portal: http://localhost:${port}  (mock management plane: ${mock.url})`); app.warm(); });
