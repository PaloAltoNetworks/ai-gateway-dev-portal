// Local dev: mock SCM auth + management APIs, a stub SSO provider, and the user portal, signed in at once as
// DEV_LOGIN_EMAIL (sarah.chen@example.com by default) through the stub. The admin console has its own dev
// script: bun run dev:admin.
// Tokens are on: the stub's signing keys are already in the mock organisation, as the console's JWT switch
// would put them, and GATEWAY_URL defaults to the mock's AI Gateway, which checks tokens as the real one does.
import { startMockMgmtPlane, startStubIdp } from './mock-mgmt-plane.js';
import { createApp } from '../src/portal/server.js';
import { newDeliveryKey, sealForDescription, serviceSeal } from '../src/shared/seal.js';

const mock = await startMockMgmtPlane({ port: 4010 });
const idp = await startStubIdp({ port: 4011, email: (process.env.DEV_LOGIN_EMAIL || 'sarah.chen@example.com').toLowerCase() });
const port = Number(process.env.PORT) || 3000;
// Service keys handed off by owner label, with one value sealed as the console's key admin would, so Show key
// has something to open.
const deliveryKey = newDeliveryKey();
const risk = mock.state.keys.find(k => k.id === 'ksv2');
risk.description = sealForDescription('sk-dev-risk-scoring-not-a-real-key', deliveryKey, serviceSeal(risk.workspace_id, risk.id));
const { keys } = await (await fetch(`${idp.issuer}/keys`)).json();
mock.state.auth.jwks = { keys: keys.filter(k => k.kty === 'RSA' && k.kid !== 'stub-weak') };
const env = { ...process.env };
delete env.DEV_LOGIN_EMAIL;
const app = createApp({
  ...env,
  NODE_ENV: 'development',
  PORT: String(port),
  ...mock.env,
  KEY_DELIVERY_KEY: deliveryKey,
  SERVICE_KEY_METADATA: 'service_owner',
  SERVICE_KEY_OWNERS: JSON.stringify({ 'team-data': ['sarah.chen@example.com', 'diane.kowalski@example.com'] }),
  SESSION_SECRET: 'dev-only-secret-dev-only-secret-0000',
  PUBLIC_URL: `http://localhost:${port}`,
  OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret,
  JWT_AUTH: process.env.JWT_AUTH || 'on',   // JWT_AUTH=first bun run dev: the token leads
  GATEWAY_URL: process.env.GATEWAY_URL || `${mock.url}/v1`,
  DECISIONS_ENABLED: process.env.DECISIONS_ENABLED || 'on',
  DECISIONS_MODEL: process.env.DECISIONS_MODEL || '@typesafe/jev-latest',
  DECISIONS_API_KEY: process.env.DECISIONS_API_KEY || 'dev-only-decisions-key',
});
app.listen(port, process.env.HOST || '127.0.0.1', () => {
  console.log(`User portal: http://localhost:${port}  (signed in as ${idp.state.email}; mock management plane and AI Gateway: ${mock.url})`);
  app.warm();
});
