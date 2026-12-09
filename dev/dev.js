// Local dev: mock SCM auth + management APIs + the user portal, signed in as DEV_LOGIN_EMAIL
// without SSO. The admin console has its own dev script: bun run dev:admin.
import { startMockMgmtPlane } from './mock-mgmt-plane.js';
import { createApp } from '../server.js';
import { newDeliveryKey, sealForDescription, serviceSeal } from '../seal.js';

const mock = await startMockMgmtPlane({ port: 4010 });
const port = Number(process.env.PORT) || 3000;
// Service keys handed off by owner label, with one value sealed as the console's key admin would, so Show key
// has something to open.
const deliveryKey = newDeliveryKey();
const risk = mock.state.keys.find(k => k.id === 'ksv2');
risk.description = sealForDescription('sk-dev-risk-scoring-not-a-real-key', deliveryKey, serviceSeal(risk.workspace_id, risk.id));
const app = createApp({
  ...process.env,
  NODE_ENV: 'development',
  PORT: String(port),
  ...mock.env,
  KEY_DELIVERY_KEY: deliveryKey,
  SERVICE_KEY_METADATA: 'service_owner',
  SERVICE_KEY_OWNERS: JSON.stringify({ 'team-data': ['sarah.chen@example.com', 'diane.kowalski@example.com'] }),
  SESSION_SECRET: 'dev-only-secret-dev-only-secret-0000',
  DEV_LOGIN_EMAIL: process.env.DEV_LOGIN_EMAIL || 'sarah.chen@example.com',
  GATEWAY_URL: process.env.GATEWAY_URL || 'https://gateway.example.com/v1',
});
app.listen(port, process.env.HOST || '127.0.0.1', () => { console.log(`User portal: http://localhost:${port}  (mock management plane: ${mock.url})`); app.warm(); });
