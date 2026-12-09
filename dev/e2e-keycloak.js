// End to end against a real tenant, the real gateway and a real OpenID Connect provider (Keycloak):
// setup in the admin console, the user portal on this machine, and real sign-ins through Keycloak's
// login form. Writes only one temporary user key in the chosen workspace, and deletes it at the end.
// Prints no secrets, keys or hostnames.
//
//   docker run -d --name aiup-keycloak -p 127.0.0.1:8080:8080 \
//     -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
//     -v "$PWD/dev/keycloak:/opt/keycloak/data/import:ro" quay.io/keycloak/keycloak:26.0.7 start-dev --import-realm
//   SCM_CREDS_FILE=<file> GATEWAY_URL=https://<gateway>/v1 WORKSPACE=<workspace name> bun dev/e2e-keycloak.js
//
// SCM_CREDS_FILE holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../admin.js';

const env = process.env;
for (const v of ['SCM_CREDS_FILE', 'GATEWAY_URL', 'WORKSPACE']) if (!env[v]) { console.error(`Set ${v}.`); process.exit(2); }
const KC = (env.KEYCLOAK_URL || 'http://localhost:8080').replace(/\/$/, '');
const ISSUER = `${KC}/realms/aiup`;
const creds = fs.readFileSync(env.SCM_CREDS_FILE.replace(/^~(?=\/)/, os.homedir()), 'utf8');
const clientId = creds.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret = creds.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
const tsgId = clientId?.match(/@(\d+)\./)?.[1];

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

/* ── The admin console, in this process, on a throwaway config ── */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-'));
fs.chmodSync(dir, 0o700);
const port = 4190, token = crypto.randomBytes(32).toString('base64url');
const consoleServer = createAdminConsole({ configPath: path.join(dir, 'config.json'), port, token, docsBase: 'https://example.com/' });
await new Promise(r => consoleServer.listen(port, '127.0.0.1', r));
const CON = `http://127.0.0.1:${port}`;
const session = (await (await fetch(`${CON}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CON }, body: JSON.stringify({ code: token }) })).json()).session;
const api = async (method, p, body) => {
  const r = await fetch(CON + p, { method, headers: { authorization: `Bearer ${session}`, origin: CON, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

let tempKey = null, mgmtToken = null, wsId = null;
const CP = 'https://api.apps.paloaltonetworks.com/ai_gw/v2';
try {
  /* ── Setup, every step checked live ── */
  const scm = await api('POST', '/api/setup/scm', { clientId, clientSecret, tsgId });
  check('Setup: service account', scm.body?.ok, scm.body?.ok ? `${scm.body.workspaces.length} workspaces reachable` : scm.body?.error);
  const ws = scm.body?.workspaces?.find(w => w.name === env.WORKSPACE);
  check(`Setup: workspace "${env.WORKSPACE}" is reachable`, !!ws);
  wsId = ws?.id;
  const gw = await api('POST', '/api/setup/gateway', { url: env.GATEWAY_URL, portalName: 'AI User Portal' });
  check('Setup: gateway', gw.body?.ok, gw.body?.ok ? `answered ${gw.body.status}` : gw.body?.error);
  const sso = await api('POST', '/api/setup/sso', { publicUrl: 'http://localhost:3000', issuer: ISSUER, clientId: 'ai-user-portal', clientSecret: 'dev-only-keycloak-secret', groupsClaim: 'groups' });
  check('Setup: sign-in with Keycloak', sso.body?.ok, sso.body?.ok ? `credentials ${sso.body.credentials}` : sso.body?.error);
  const bad = await api('POST', '/api/setup/sso', { publicUrl: 'http://localhost:3000', issuer: ISSUER, clientId: 'ai-user-portal', clientSecret: 'wrong-secret', groupsClaim: 'groups' });
  check('Setup: a wrong client secret is caught', bad.body?.ok === false, bad.body?.error);
  await api('POST', '/api/setup/sso', { publicUrl: 'http://localhost:3000', issuer: ISSUER, clientId: 'ai-user-portal', clientSecret: 'dev-only-keycloak-secret', groupsClaim: 'groups' });
  const access = await api('POST', '/api/setup/access', { mode: 'groups', workspaceGroups: { [wsId]: ['ml-team'] } });
  check('Setup: workspace access (ml-team only)', access.body?.ok, access.body?.error);

  // A user key bound to an SCM identity, so a signed-in person can see their own key. The only SCM identity
  // this script can use is the service account itself; Ana is mapped to it for the run.
  const tk = await (await fetch('https://auth.apps.paloaltonetworks.com/oauth2/access_token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') }, body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${tsgId}` }) })).json();
  mgmtToken = tk.access_token;
  const sub = JSON.parse(Buffer.from(mgmtToken.split('.')[1], 'base64url')).sub;
  const kr = await fetch(`${CP}/api-keys/user?workspace_id=${wsId}`, { method: 'POST', headers: { authorization: `Bearer ${mgmtToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: `e2e-${Date.now().toString(36)}-ana`, workspace_id: wsId, user_id: sub, scopes: ['completions.write'] }) });
  tempKey = (await kr.json()).id;
  check('Temporary user key for Ana created', kr.ok);
  const people = await api('POST', '/api/setup/people', { directory: { 'ana@example.com': sub } });
  check('Setup: people (Ana mapped)', people.body?.ok, people.body?.error);
  const done = await api('POST', '/api/setup/done', {});
  check('Setup: finish', done.body?.ok, done.body?.error);

  /* ── The user portal on this machine ── */
  const local = await api('POST', '/api/deploy/local', { action: 'start' });
  const PORTAL = local.body?.url;
  check('User portal started on this machine', !!local.body?.running, PORTAL ? `port ${new URL(PORTAL).port}` : local.body?.error);
  if (!PORTAL) throw new Error('no local portal');

  /* ── Real sign-ins through Keycloak's login form ── */
  async function signIn(user) {
    const jar = new Map();   // origin -> cookie header
    const keep = (url, res) => {
      const o = new URL(url).origin, have = Object.fromEntries((jar.get(o) || '').split('; ').filter(Boolean).map(c => c.split(/=(.*)/s).slice(0, 2)));
      for (const sc of res.headers.getSetCookie()) { const [kv] = sc.split(';'); const [k, v] = kv.split(/=(.*)/s); have[k] = v; }
      jar.set(o, Object.entries(have).filter(([, v]) => v !== '').map(([k, v]) => `${k}=${v}`).join('; '));
    };
    const go = async (url, opts = {}) => {
      const res = await fetch(url, { ...opts, redirect: 'manual', headers: { ...(opts.headers || {}), cookie: jar.get(new URL(url).origin) || '' } });
      keep(url, res);
      return res;
    };
    let res = await go(`${PORTAL}/auth/login`);
    const toIdp = res.headers.get('location');
    if (!toIdp?.startsWith(ISSUER)) return { error: `login did not redirect to Keycloak (${res.status})` };
    const u = new URL(toIdp);
    const pkce = u.searchParams.get('code_challenge_method') === 'S256' && !!u.searchParams.get('code_challenge');
    res = await go(toIdp);
    const html = await res.text();
    const action = html.match(/<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&');
    if (!action) return { error: 'no Keycloak login form' };
    res = await go(action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: user, password: `${user}-password`, credentialId: '' }) });
    const back = res.headers.get('location');
    if (!back?.startsWith(`${PORTAL}/auth/callback`)) return { error: `Keycloak did not send the browser back (${res.status})` };
    res = await go(back);
    if (res.status !== 302) return { pkce, callbackStatus: res.status, callbackBody: (await res.text()).slice(0, 200) };
    const cookie = jar.get(new URL(PORTAL).origin);
    const get = async p => { const r = await fetch(PORTAL + p, { headers: { cookie } }); return { status: r.status, body: await r.json().catch(() => null) }; };
    return { pkce, me: await get('/api/me'), get, setCookie: res.headers.getSetCookie().join(' ') };
  }

  const ana = await signIn('ana');
  check('Ana signs in through Keycloak (code flow with PKCE)', !!ana.me && ana.pkce, ana.error || `api/me ${ana.me?.status}`);
  check('Session cookie is HttpOnly and SameSite=Lax', /HttpOnly/.test(ana.setCookie || '') && /SameSite=Lax/.test(ana.setCookie || ''));
  const anaWs = ana.me?.body?.workspaces?.find(w => w.id === wsId);
  check('Ana (ml-team) sees the workspace', !!anaWs, ana.me?.body?.workspaces?.map(w => w.name).join(', '));
  check('Ana is matched to her SCM identity there', anaWs?.member === true);
  check('Ana\'s name and email come from Keycloak', ana.me?.body?.user?.email === 'ana@example.com', ana.me?.body?.user?.name);
  if (anaWs) {
    const keys = await ana.get(`/api/w/${wsId}/keys`);
    check('Ana sees her own key, masked', keys.status === 200 && keys.body.some(k => k.id === tempKey && String(k.key).includes('*')), `${keys.body?.length} keys`);
    const cat = await ana.get(`/api/w/${wsId}/catalog`);
    check('Catalog lists the workspace\'s models', cat.status === 200 && cat.body.models.length > 0 && !cat.body.models.some(m => m.id.includes('<model>')), `${cat.body?.models?.length} models, ${cat.body?.mcpServers?.length} MCP servers`);
    const ov = await ana.get(`/api/w/${wsId}/overview`);
    check('Overview loads', ov.status === 200, `${ov.body?.requests} requests in 30 days`);
    const write = await fetch(`${PORTAL}/api/w/${wsId}/keys`, { method: 'POST', headers: { cookie: '' } });
    check('Writes are refused', write.status === 405);
  }
  const ben = await signIn('ben');
  check('Ben (platform, not mapped to a workspace) signs in and sees no workspace', ben.me?.status === 200 && !ben.me.body.workspaces.length, ben.error);
  const cara = await signIn('cara');
  check('Cara (no groups) signs in and sees no workspace', cara.me?.status === 200 && !cara.me.body.workspaces.length, cara.error);
  const dan = await signIn('dan');
  check('Dan (email not verified) is refused', !dan.me && dan.callbackStatus === 401, dan.error || `callback ${dan.callbackStatus}`);

  /* ── The admin console's deployment check against the running portal ── */
  const dc = await api('POST', '/api/deploy/check', { url: PORTAL });
  for (const c of dc.body?.checks || []) check(`Deploy check: ${c.name}`, c.ok, c.detail);
  await api('POST', '/api/deploy/local', { action: 'stop' });
} catch (err) {
  check('Run finished', false, err.message);
} finally {
  if (tempKey) {
    const d = await fetch(`${CP}/api-keys/user/${tempKey}?workspace_id=${wsId}`, { method: 'DELETE', headers: { authorization: `Bearer ${mgmtToken}` } });
    check('Temporary key deleted', d.ok);
  }
  consoleServer.close();
  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
