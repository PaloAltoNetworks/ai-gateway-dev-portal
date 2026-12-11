// JWT end to end against a real tenant, the real gateway and a real OpenID Connect provider (Keycloak): the
// admin console turns JWT on (copying Keycloak's signing keys to the organisation), the user portal on this
// machine hands people a token through Keycloak, and AI Gateway takes it. Optionally also against a self-hosted
// gateway (SELF_GATEWAY_URL) running gateway-local JWT with JWT_JIT_USER_ACCESS=ON, where a person who is not a
// workspace member gets in as the workspace. At the end JWT is turned off, which leaves the organisation's
// signing keys as they were, and Keycloak's changes are undone. Prints no secrets, tokens or hostnames.
// OUTSIDE=1: JWT first instead. The script adds Keycloak's signing keys to the organisation itself, as an admin
// would in Strata Cloud Manager, and the console must find that AI Gateway takes Keycloak's tokens already: the
// user portal then leads with a token (JWT_AUTH=first). At the end the script removes the keys it added.
//
//   docker run -d --name aiup-keycloak -p 127.0.0.1:8080:8080 \
//     -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
//     -v "$PWD/dev/keycloak:/opt/keycloak/data/import:ro" quay.io/keycloak/keycloak:26.0.7 start-dev --import-realm
//   SCM_CREDS_FILE=<View Only> KEY_ADMIN_CREDS_FILE=<Superuser> GATEWAY_URL=https://<gateway>/v1 WORKSPACE=<name> \
//     [MEMBER_EMAIL=<a member of that workspace>] [SELF_GATEWAY_URL=http://127.0.0.1:8787/v1] bun dev/e2e/jwt.js
// Without MEMBER_EMAIL, the first person synced into the workspace signs in.
//
// Each creds file holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../../src/console/admin.js';
import { createGateway, gatewayConfigFromEnv, KEY_ADMIN_ROUTES, CONSOLE_ROUTES } from '../../src/shared/gateway.js';

const env = process.env;
for (const v of ['SCM_CREDS_FILE', 'KEY_ADMIN_CREDS_FILE', 'GATEWAY_URL', 'WORKSPACE']) if (!env[v]) { console.error(`Set ${v}.`); process.exit(2); }
const KC = (env.KEYCLOAK_URL || 'http://localhost:8080').replace(/\/$/, ''), REALM = 'aiup', ISSUER = `${KC}/realms/${REALM}`;
const SELF = env.SELF_GATEWAY_URL?.replace(/\/$/, '');
const creds = file => {
  const t = fs.readFileSync(file.replace(/^~(?=\/)/, os.homedir()), 'utf8');
  const clientId = t.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret = t.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
  return { clientId, clientSecret, tsgId: clientId?.match(/@(\d+)\./)?.[1] };
};
const viewOnly = creds(env.SCM_CREDS_FILE), superuser = creds(env.KEY_ADMIN_CREDS_FILE);
const OUTSIDE = env.OUTSIDE === '1';
// OUTSIDE: the Superuser's own client, standing in for an admin in Strata Cloud Manager.
const su = createGateway(gatewayConfigFromEnv({ SCM_CLIENT_ID: superuser.clientId, SCM_CLIENT_SECRET: superuser.clientSecret, SCM_TSG_ID: superuser.tsgId }), { routes: KEY_ADMIN_ROUTES });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const wait = ms => new Promise(r => setTimeout(r, ms));
const claimsOf = t => JSON.parse(Buffer.from(t.split('.')[1], 'base64url'));

/* ── Keycloak admin: the scope and claims AI Gateway needs, and a member to sign in as ── */
const kcToken = async () => (await (await fetch(`${KC}/realms/master/protocol/openid-connect/token`, { method: 'POST',
  body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin' }) })).json()).access_token;
const kc = async (method, p, body) => {
  const r = await fetch(`${KC}/admin/realms/${REALM}${p}`, { method, headers: { authorization: `Bearer ${await kcToken()}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: r.status, location: r.headers.get('location'), body: await r.json().catch(() => null) };
};
const undo = [];

/* ── The admin console, in this process, on a throwaway config ── */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-jwt-'));
fs.chmodSync(dir, 0o700);
const port = 4191, code = crypto.randomBytes(32).toString('base64url');
const consoleServer = createAdminConsole({ configPath: path.join(dir, 'config.json'), port, token: code, docsBase: 'https://example.com/' });
await new Promise(r => consoleServer.listen(port, '127.0.0.1', r));
const CON = `http://127.0.0.1:${port}`;
const session = (await (await fetch(`${CON}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CON }, body: JSON.stringify({ code }) })).json()).session;
const api = async (method, p, body) => {
  const r = await fetch(CON + p, { method, headers: { authorization: `Bearer ${session}`, origin: CON, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};

/* ── A browser: one cookie jar per origin, redirects followed by hand ── */
function browser() {
  const jar = new Map();
  const keep = (url, res) => {
    const o = new URL(url).origin, have = jar.get(o) || new Map();
    for (const sc of res.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (v) have.set(k, v); else have.delete(k); }
    jar.set(o, have);
  };
  const cookie = url => [...(jar.get(new URL(url).origin) || [])].map(([k, v]) => `${k}=${v}`).join('; ');
  const go = async (url, opts = {}) => {
    const res = await fetch(url, { ...opts, redirect: 'manual', headers: { ...(opts.headers || {}), cookie: cookie(url) } });
    keep(url, res);
    return res;
  };
  // Follows redirects; stops at Keycloak's login form, or back at the portal outside /auth/.
  const follow = async (url, portal) => {
    let res = await go(url), at = url;
    for (let i = 0; i < 10 && res.status === 302; i++) {
      at = new URL(res.headers.get('location'), at).href;
      if (at.startsWith(portal) && !new URL(at).pathname.startsWith('/auth/')) return { res, at };
      res = await go(at);
    }
    return { res, at };
  };
  return { go, follow, cookie };
}
async function signIn(portal, user, password) {
  const b = browser();
  let { res, at } = await b.follow(`${portal}/auth/login`, portal);
  const html = await res.text();
  const action = html.match(/<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&');
  if (!action) return { error: `no Keycloak login form (${res.status} at ${new URL(at).pathname})` };
  res = await b.go(action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: user, password, credentialId: '' }) });
  if (res.status !== 302) {
    const page = await res.text();
    const why = page.match(/id="input-error[^"]*"[^>]*>\s*([^<]+)/)?.[1] || page.match(/<h1[^>]*id="kc-page-title"[^>]*>\s*([^<]+)/)?.[1] || '';
    return { error: `Keycloak did not sign ${user} in (${res.status}${why ? `: ${why.trim()}` : ''})` };
  }
  ({ at } = await b.follow(new URL(res.headers.get('location'), action).href, portal));
  const get = async p => { const r = await b.go(portal + p); return { status: r.status, body: await r.json().catch(() => null) }; };
  // Get a token as the page does: /auth/token, then POST /api/token from the portal's own address.
  const token = async () => {
    const { at: landed } = await b.follow(`${portal}/auth/token`, portal);
    const outcome = new URL(landed).searchParams.get('token');
    if (outcome !== 'ready') return { outcome };
    const r = await b.go(`${portal}/api/token`, { method: 'POST', headers: { origin: portal, 'sec-fetch-site': 'same-origin' } });
    return { outcome, status: r.status, ...(await r.json()) };
  };
  return { landed: at, get, token };
}
const chat = (base, token, model, headers = {}) => fetch(`${base}/chat/completions`, { method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'Say OK.' }] }) });
const said = async r => {
  const t = await r.text().catch(() => ''), j = (() => { try { return JSON.parse(t); } catch { return null; } })();
  return String(j?.error?.message || j?.message || t).replace(/^\S+ Error:\s*/, '').replace(/\s+/g, ' ').slice(0, 160);
};

let jwtOn = false, memberEmail = '';
try {
  /* ── Setup ── */
  for (const [p, b] of [['/api/setup/scm', viewOnly], ['/api/setup/gateway', { url: env.GATEWAY_URL, portalName: 'AI User Portal' }],
    ['/api/setup/sso', { publicUrl: 'http://localhost:3000', issuer: ISSUER, clientId: 'ai-user-portal', clientSecret: 'dev-only-keycloak-secret' }],
    ['/api/setup/keyadmin', superuser], ['/api/setup/done', {}]]) {
    const r = await api('POST', p, b);
    check(`Setup: ${p.split('/').pop()}`, r.body?.ok, r.body?.error);
    if (!r.body?.ok) throw new Error('setup failed');
  }
  const ws = (await api('POST', '/api/setup/scm', viewOnly)).body.workspaces.find(w => w.name === env.WORKSPACE);
  check(`Workspace "${env.WORKSPACE}" is reachable`, !!ws);
  const info = await api('GET', '/api/keys/jwt');
  check('Keys: JWT is off and names one organisation', info.body?.enabled === false && info.body?.orgs?.length === 1, info.body?.error);
  const org = info.body.orgs[0];
  const synced = env.MEMBER_EMAIL ? [] : await createGateway(gatewayConfigFromEnv({ SCM_CLIENT_ID: viewOnly.clientId, SCM_CLIENT_SECRET: viewOnly.clientSecret, SCM_TSG_ID: viewOnly.tsgId }), { routes: CONSOLE_ROUTES }).members(ws.id);
  memberEmail = (env.MEMBER_EMAIL || synced.find(m => typeof m.email === 'string' && m.email.includes('@'))?.email || '').toLowerCase();
  check('A member of the workspace to sign in as', !!memberEmail, env.MEMBER_EMAIL ? 'MEMBER_EMAIL' : `${synced.length} synced`);
  if (!memberEmail) throw new Error('no member');

  /* ── Keycloak: the completions.write scope, organisation_id and email_id claims, and a member ── */
  const scope = await kc('POST', '/client-scopes', { name: 'completions.write', protocol: 'openid-connect', attributes: { 'include.in.token.scope': 'true', 'display.on.consent.screen': 'false' } });
  const scopeId = scope.location?.split('/').pop();
  if (scopeId) undo.push(() => kc('DELETE', `/client-scopes/${scopeId}`));
  const client = (await kc('GET', '/clients?clientId=ai-user-portal')).body?.[0];
  await kc('PUT', `/clients/${client.id}/optional-client-scopes/${scopeId}`);
  undo.push(() => kc('DELETE', `/clients/${client.id}/optional-client-scopes/${scopeId}`));
  for (const m of [
    { name: 'organisation_id', protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper', config: { 'claim.name': 'organisation_id', 'claim.value': org, 'jsonType.label': 'String', 'access.token.claim': 'true' } },
    { name: 'email_id', protocol: 'openid-connect', protocolMapper: 'oidc-usermodel-property-mapper', config: { 'user.attribute': 'email', 'claim.name': 'email_id', 'jsonType.label': 'String', 'access.token.claim': 'true' } },
  ]) {
    const r = await kc('POST', `/clients/${client.id}/protocol-mappers/models`, m);
    const id = r.location?.split('/').pop();
    if (id) undo.push(() => kc('DELETE', `/clients/${client.id}/protocol-mappers/models/${id}`));
  }
  const member = await kc('POST', '/users', { username: 'aiup-member', email: memberEmail, emailVerified: true, enabled: true, firstName: 'Member', lastName: 'Test',
    credentials: [{ type: 'password', value: 'aiup-member-password', temporary: false }] });
  let memberId = member.location?.split('/').pop(), memberName = 'aiup-member';
  if (memberId) undo.push(() => kc('DELETE', `/users/${memberId}`));
  else if (member.status === 409) {
    // Someone with that email is already in the realm: sign in as them, with the test password, and leave them there.
    const u = (await kc('GET', `/users?email=${encodeURIComponent(memberEmail)}&exact=true`)).body?.[0];
    if (u && (await kc('PUT', `/users/${u.id}/reset-password`, { type: 'password', value: 'aiup-member-password', temporary: false })).status === 204) {
      memberId = u.id; memberName = u.username;
      if (!u.emailVerified || u.requiredActions?.length) await kc('PUT', `/users/${u.id}`, { emailVerified: true, requiredActions: [] });
    }
  }
  check('Keycloak: scope, claims and a member set up', !!(scopeId && client && memberId),
    `scope ${scope.status}, member ${member.status}${member.body?.errorMessage ? ` ${member.body.errorMessage}` : ''}${scope.body?.errorMessage ? `, ${scope.body.errorMessage}` : ''}`);

  if (OUTSIDE) {
    /* ── Outside the console: Keycloak's signing keys added to the organisation, as an admin would ── */
    const published = ((await (await fetch(`${ISSUER}/protocol/openid-connect/certs`)).json()).keys || [])
      .filter(k => k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256')).map(({ kid, n, e }) => ({ kty: 'RSA', kid, use: 'sig', alg: 'RS256', n, e }));
    const held = (await su.orgKeys.get(org)).keys;
    const added = published.filter(k => !held.some(h => h.kid === k.kid)).map(k => k.kid);
    if (added.length) {
      undo.push(async () => { const now = (await su.orgKeys.get(org)).keys; await su.orgKeys.set(org, now.filter(k => !added.includes(k.kid))); });
      await su.orgKeys.set(org, [...held, ...published.filter(k => added.includes(k.kid))]);
    }
    const back = (await su.orgKeys.get(org)).keys;
    check('Outside the console: the organisation holds Keycloak\'s signing keys', published.length > 0 && published.every(k => back.some(h => h.kid === k.kid)), `${published.length} key(s), ${added.length} added`);
    const sso = await api('POST', '/api/setup/sso', { publicUrl: 'http://localhost:3000', issuer: ISSUER, clientId: 'ai-user-portal', clientSecret: 'dev-only-keycloak-secret' });
    const j = sso.body?.jwt;
    check('Setup, sign-in: AI Gateway takes Keycloak\'s tokens already, so the portal leads with tokens', j?.forPeople && j.outside?.trusted && j.outside.by === 'keys' && j.lead === 'tokens' && !j.console,
      sso.body?.error || JSON.stringify(j?.outside));
    const files = await api('GET', '/api/deploy?target=docker');
    check('The user portal\'s settings carry JWT_AUTH=first', files.body?.env?.find(v => v.name === 'JWT_AUTH')?.value === 'first');
    const info = await api('GET', '/api/keys/jwt');
    check('Keys: set up outside the console, and nothing copied', info.body?.enabled === false && info.body.outside?.trusted && !info.body.kids?.length && info.body.lead === 'tokens', info.body?.error);
  } else {
    /* ── Console: turn JWT on ── */
    const on = await api('POST', '/api/keys/jwt', { enabled: true });
    jwtOn = !!on.body?.ok;
    check('Keys: JWT on copies Keycloak\'s signing keys to AI Gateway', on.body?.ok && on.body.keys >= 1 && on.body.forPeople, on.body?.error || `${on.body.keys} key(s)`);
    const after = await api('GET', '/api/keys/jwt');
    check('Keys: AI Gateway holds them, nothing to update', after.body?.enabled && !after.body.changed && !after.body.missing?.length);
  }

  /* ── The user portal on this machine ── */
  const local = await api('POST', '/api/deploy/local', { action: 'start' });
  const PORTAL = local.body?.url;
  check('User portal started on this machine, with tokens', !!PORTAL);
  if (!PORTAL) throw new Error('no local portal');
  const me = await signIn(PORTAL, memberName, 'aiup-member-password');
  if (me.error) throw new Error(me.error);
  const meApi = await me.get('/api/me');
  const mine = meApi.body?.workspaces?.find(w => w.id === ws.id);
  check('The member signs in through Keycloak and sees the workspace', !!mine && meApi.body.config.jwt === true, me.error || `api/me ${meApi.status}, ${meApi.body?.workspaces?.length ?? 0} workspaces`);
  if (OUTSIDE) {
    check('The portal leads with the token', meApi.body?.config?.jwtFirst === true);
    const tokens = (await api('POST', '/api/deploy/check', { url: PORTAL })).body?.checks?.find(c => c.name === 'Tokens');
    check('Deploy check: the portal leads with tokens and AI Gateway still takes them', tokens?.ok === true, tokens?.detail);
  }
  const cat = mine ? await me.get(`/api/w/${ws.id}/catalog`) : null;
  const models = [...new Set([env.MODEL, ...(cat?.body?.models || []).map(m => m.id)].filter(Boolean))];

  let t = await me.token();
  // A key newly added to the organisation reaches the hosted gateway after a while: until then it answers "No
  // matching key". Get a new token every 15 s, for up to 10 minutes, and say how long it took.
  const added = Date.now();
  for (let i = 0; i < 40 && t.gateway?.code === 'unknown_key'; i++) { await wait(15000); t = await me.token(); }
  if (Date.now() - added > 1000) console.log(`      AI Gateway took the signing key after about ${Math.round((Date.now() - added) / 1000)} s${t.gateway?.code === 'unknown_key' ? ' (not within 10 minutes)' : ''}`);
  const c = t.token ? claimsOf(t.token) : {};
  check('Get a token: from Keycloak without a prompt, picked up once', t.status === 200 && !!t.token, `outcome ${t.outcome}`);
  check('The token carries organisation_id, email_id and scope as one string', c.organisation_id === org && c.email_id === memberEmail && typeof c.scope === 'string' && c.scope.split(' ').includes('completions.write'));
  check('The portal finds nothing missing', Array.isArray(t.missing) && !t.missing.length, (t.missing || []).join(' '));
  check('The portal says AI Gateway accepts it', t.gateway?.ok === true, t.gateway?.text);
  if (!t.token) throw new Error('no token for the member');

  // The first model in the catalog that answers through this gateway. A provider's own error ("<provider> error: …")
  // means the gateway took the token and passed the call on; the gateway's refusals carry an error code instead.
  const answer = async (base, token, headers) => {
    let last;
    for (const model of models) {
      const r = await chat(base, token, model, headers);
      if (r.status === 200) return { status: 200, model };
      last = { status: r.status, model, text: await said(r) };
      if (!/^[\w.-]+ error:/i.test(last.text)) return last;   // the gateway refused: no point trying other models
    }
    return last;
  };
  const shown = a => a.status === 200 ? `${a.model} answered` : `${a.status} ${a.text}`;
  const passedOn = a => a.status === 200 || /^[\w.-]+ error:/i.test(a.text || '');
  console.log(`      catalog: ${models.length} models from ${[...new Set(models.map(m => m.split('/')[0]))].join(', ')}`);
  const broken = tk => tk.replace(/.{8}$/, 'AAAAAAAA');

  const hm = await answer(env.GATEWAY_URL, t.token, { 'x-portkey-workspace': mine.slug });
  check('Hosted gateway: a chat completion with the token and the workspace header', hm.status === 200, shown(hm));
  const model = hm.status === 200 ? hm.model : models[0];
  const r2 = await chat(env.GATEWAY_URL, t.token, model, { 'x-portkey-workspace': 'ws-nope-000000' });
  check('Hosted gateway: a workspace they are not in is refused', r2.status === 403, `${r2.status} ${await said(r2)}`);
  const r3 = await chat(env.GATEWAY_URL, broken(t.token), model, { 'x-portkey-workspace': mine.slug });
  check('Hosted gateway: the token with its signature broken is refused', r3.status === 401, `${r3.status} ${await said(r3)}`);

  // Someone in no workspace: the token works for nothing on the hosted gateway.
  const ben = await signIn(PORTAL, 'ben', 'ben-password');
  if (ben.error) throw new Error(ben.error);
  const bt = await ben.token();
  check('Ben (in no workspace) gets a token, and the portal says AI Gateway cannot match a workspace', bt.status === 200 && bt.gateway?.code === 'workspace', bt.gateway?.text);
  check('Ben\'s token is otherwise complete (scope, organisation, email)', Array.isArray(bt.missing) && !bt.missing.length, (bt.missing || []).join(' '));
  const hb = await chat(env.GATEWAY_URL, bt.token, model);
  check('Hosted gateway (no JIT): Ben is refused', hb.status === 403, `${hb.status} ${await said(hb)}`);

  /* ── A self-hosted gateway: gateway-local JWT with JIT user access ── */
  if (SELF) {
    // It learns the organisation's keys from the control plane, at its next sync at the latest (every minute).
    let r, tries = 0;
    for (; tries < 24; tries++) { r = await fetch(`${SELF}/models`, { headers: { authorization: `Bearer ${t.token}` } }); if (r.status === 200) break; await wait(5000); }
    check('Self-hosted gateway: takes the member\'s token', r.status === 200, r.status === 200 ? `after ${tries * 5} s` : `${r.status} ${await said(r)}`);
    const sm = await answer(SELF, t.token, { 'x-portkey-workspace': mine.slug });
    check('Self-hosted gateway: takes the member\'s token for a chat completion', passedOn(sm), shown(sm));
    const sb = await answer(SELF, bt.token, {});
    check('Self-hosted gateway, JIT user access: takes Ben\'s token, as the deployment\'s workspace', passedOn(sb), shown(sb));
    if (sm.status !== 200 || sb.status !== 200) console.log('      (the provider, not the gateway, refused; the self-hosted gateway\'s own provider credentials are not part of this test)');
    const s3 = await chat(SELF, broken(bt.token), sm.model || model);
    check('Self-hosted gateway: Ben\'s token with its signature broken is refused', s3.status === 401, `${s3.status} ${await said(s3)}`);
  }
  await api('POST', '/api/deploy/local', { action: 'stop' });
} catch (err) {
  check('Run finished', false, err.message);
} finally {
  if (jwtOn) {
    const off = await api('POST', '/api/keys/jwt', { enabled: false });
    check('Keys: JWT off removes the keys it copied', off.body?.ok, off.body?.error);
  }
  for (const f of undo.reverse()) await f().catch(() => {});
  consoleServer.stopLocal?.();
  consoleServer.close();
  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
