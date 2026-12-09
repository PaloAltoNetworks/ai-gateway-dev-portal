// Run the user portal against a live Prisma AIRS tenant without an IdP. (The admin console runs
// with `bun main.js admin`; it has no live-tenant shortcut because its setup checks the real values.)
//
//   SCM_CREDS_FILE=<file> GATEWAY_URL=<gateway>/v1 DEV_LOGIN_EMAIL=you@company.com bun dev/live.js
//
// SCM_CREDS_FILE holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>"
// (the format SCM shows); the TSG is read from the client ID. GATEWAY_URL is required. Optional: DEV_LOGIN_GROUPS
// (the groups matched against WORKSPACE_GROUPS, if set), and USER_DIRECTORY_FILE (defaults to .data/user-directory.json if present: {"you@company.com": "<SCM user ID>"}).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server.js';

const env = { ...process.env };
if (!env.SCM_CLIENT_ID) {
  if (!env.SCM_CREDS_FILE) throw new Error('Set SCM_CREDS_FILE (or SCM_CLIENT_ID and SCM_CLIENT_SECRET)');
  const credsFile = env.SCM_CREDS_FILE.replace(/^~(?=\/)/, os.homedir());
  const text = fs.readFileSync(credsFile, 'utf8');
  env.SCM_CLIENT_ID = text.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1];
  env.SCM_CLIENT_SECRET = text.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
}
env.SCM_TSG_ID ||= env.SCM_CLIENT_ID?.match(/@(\d+)\./)?.[1];

const dataDir = path.resolve(import.meta.dir, '..', '.data');
const dirFile = path.join(dataDir, 'user-directory.json');
if (!env.USER_DIRECTORY && !env.USER_DIRECTORY_FILE && fs.existsSync(dirFile)) env.USER_DIRECTORY_FILE = dirFile;

const port = Number(env.PORT) || 3000;
const app = createApp({
  ...env,
  NODE_ENV: 'development',
  PORT: String(port),
  SESSION_SECRET: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  DEV_LOGIN_EMAIL: env.DEV_LOGIN_EMAIL || 'developer@example.com',
  DEV_LOGIN_GROUPS: env.DEV_LOGIN_GROUPS || '',
});
// Loopback only: dev login hands a session to anyone who can reach the port.
app.listen(port, env.HOST || '127.0.0.1', () => { console.log(`Portal (live tenant ${env.SCM_TSG_ID}): http://localhost:${port}`); app.warm(); });
