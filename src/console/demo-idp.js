// The demo sign-in provider: a Keycloak that the admin console runs in Docker on the admin's computer and sets up
// through Keycloak's admin API, so an admin can try sign-in and JWT end to end without their own identity
// provider, and see each step work. This file holds the parts that talk to Docker and Keycloak; admin.js decides
// when. The container listens on 127.0.0.1 only, its admin password is random and passed to Docker by name, so it
// never shows in the process list. Where there is no Docker, as when the console runs in a website's pod, the
// console sets up a Keycloak that runs on its own at a URL instead (keycloakFromEnv).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';

// Pinned by digest, so the image is the one this release was tested with.
export const DEMO_IMAGE = 'quay.io/keycloak/keycloak:26.0.7@sha256:4388e2379b7e870a447adbe7b80bd61f5fbf04e925832b19669fda4957f05a81';
export const DEMO_CONTAINER = 'ai-user-portal-demo-idp';
export const DEMO_REALM = 'ai-user-portal-demo';
export const DEMO_CLIENT = 'ai-user-portal';
// Someone in no workspace, so the demo shows what happens to them too.
export const OUTSIDER = 'outsider@example.com';
export const DEMO_TOKEN_MINUTES = 10;

export const demoSecret = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
// Passwords people type: three groups of four letters and digits, without look-alikes.
export const demoPassword = () => {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const pick = n => Array.from(crypto.randomBytes(n), b => abc[b % abc.length]).join('');
  return `${pick(4)}-${pick(4)}-${pick(4)}`;
};

/* ── Docker ── */
// The docker CLI, found on PATH or where Docker Desktop and Homebrew put it. Resolves { code, out, err }; throws
// an error with code NO_DOCKER when there is none. env: variables the CLI hands to a container by name (-e NAME).
const DOCKER_PATHS = ['docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker'];
export function dockerCli() {
  let bin = null;
  const once = (cmd, args, env, ms) => new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: -1, out: out.trim(), err: `${err.trim()}\nTimed out.`.trim() }); }, ms);
    p.stdout.on('data', d => { out = (out + d).slice(-200_000); });
    p.stderr.on('data', d => { err = (err + d).slice(-200_000); });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
  });
  return async (args, { env = {}, timeout = 60_000 } = {}) => {
    if (bin) return once(bin, args, env, timeout);
    for (const cand of DOCKER_PATHS) {
      try { const r = await once(cand, args, env, timeout); bin = cand; return r; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    throw Object.assign(new Error('Docker is not installed'), { code: 'NO_DOCKER' });
  };
}
export const firstLine = s => String(s || '').split('\n').map(l => l.trim()).filter(Boolean).pop()?.replace(/^Error( response from daemon)?:\s*/i, '').slice(0, 300) || 'no details';
export const daemonDown = s => /cannot connect to the docker daemon|is the docker daemon running|docker desktop is not running|error during connect/i.test(String(s));

// The first port from `from` that nothing on this computer listens on, on IPv4 or IPv6 loopback.
const freeOn = (port, host) => new Promise(resolve => {
  const probe = net.createServer();
  probe.once('error', err => resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT'));
  probe.listen(port, host, () => probe.close(() => resolve(true)));
});
export async function freePort(from = 8180, to = 8199) {
  for (let p = from; p <= to; p++) if (await freeOn(p, '127.0.0.1') && await freeOn(p, '::1')) return p;
  return null;
}

// docker run for the demo Keycloak: on 127.0.0.1 only, known to Keycloak as http://127.0.0.1:<port>, so the
// issuer is the same for the browser and for the console and portal on this computer. Not localhost: that name
// can reach another program listening on ::1 first, which Docker does not hold.
export const runArgs = port => ['run', '-d', '--name', DEMO_CONTAINER, '--label', 'ai-user-portal=demo-idp',
  '-p', `127.0.0.1:${port}:8080`, '-e', 'KC_BOOTSTRAP_ADMIN_USERNAME=admin', '-e', 'KC_BOOTSTRAP_ADMIN_PASSWORD',
  '-e', `KC_HOSTNAME=http://127.0.0.1:${port}`, DEMO_IMAGE, 'start-dev'];

/* ── A Keycloak at a URL, in place of Docker ── */
// url: where the console reaches Keycloak's admin API (an in-cluster address is fine). publicUrl: where browsers
// and the user portal reach it, which the issuer is made from; Keycloak's own hostname setting must match it.
// Either may have a path (Keycloak's KC_HTTP_RELATIVE_PATH), which every URL made from it keeps.
export const DEMO_ENV = Object.freeze({ url: 'AIUP_DEMO_KEYCLOAK_URL', publicUrl: 'AIUP_DEMO_KEYCLOAK_PUBLIC_URL',
  adminUser: 'AIUP_DEMO_KEYCLOAK_ADMIN_USER', adminPassword: 'AIUP_DEMO_KEYCLOAK_ADMIN_PASSWORD' });
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
function keycloakUrl(v, name, { https = false } = {}) {
  let u;
  try { u = new URL(String(v).trim()); } catch { throw new Error(`${name} is not a URL. Enter it in full, for example https://tools.example.com/idp.`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${name} must start with https:// or http://.`);
  if (https && u.protocol !== 'https:' && !LOOPBACK.has(u.hostname)) throw new Error(`${name} must start with https://, since browsers and AI Gateway use it (http:// is allowed only for localhost).`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`${name} cannot contain a user name, a password, a ? or a #.`);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}
// { url, publicUrl, adminUser, adminPassword } with each URL checked and without a trailing slash, or null when
// there is no url (the console then runs Keycloak in Docker). Throws when the settings cannot work.
export function keycloakAt({ url, publicUrl, adminUser, adminPassword } = {}) {
  if (!url) {
    if (publicUrl || adminPassword) throw new Error(`Set ${DEMO_ENV.url} too, or neither ${DEMO_ENV.publicUrl} nor ${DEMO_ENV.adminPassword}.`);
    return null;
  }
  if (!adminPassword) throw new Error(`${DEMO_ENV.adminPassword} is required with ${DEMO_ENV.url}: it is the password of Keycloak's admin.`);
  const at = keycloakUrl(url, DEMO_ENV.url);
  return { url: at, publicUrl: publicUrl ? keycloakUrl(publicUrl, DEMO_ENV.publicUrl, { https: true }) : keycloakUrl(at, DEMO_ENV.url, { https: true }),
    adminUser: String(adminUser || 'admin'), adminPassword: String(adminPassword) };
}
export const keycloakFromEnv = (env = process.env) => keycloakAt(Object.fromEntries(Object.entries(DEMO_ENV).map(([k, name]) => [k, env[name] || ''])));

/* ── Keycloak's admin API ── */
export class KeycloakError extends Error {}
// call(method, path under /admin/realms, body?) → { status, data, location }. Signs in as the bootstrap admin.
export function keycloakAdmin(base, password, fetchImpl = fetch, username = 'admin') {
  let tok = null, until = 0;
  const token = async () => {
    if (tok && Date.now() < until) return tok;
    let r;
    try {
      r = await fetchImpl(`${base}/realms/master/protocol/openid-connect/token`, { method: 'POST',
        body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username, password }), signal: AbortSignal.timeout(15_000) });
    } catch { throw new KeycloakError('The demo provider did not answer.'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw Object.assign(new KeycloakError(`Keycloak did not accept the demo admin password (HTTP ${r.status}).`), { refused: r.status === 401 });
    tok = j.access_token;
    until = Date.now() + Math.max(10, (Number(j.expires_in) || 60) - 15) * 1000;
    return tok;
  };
  return async (method, p, body) => {
    const r = await fetchImpl(`${base}/admin/realms${p}`, { method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${await token()}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { status: r.status, data, location: r.headers.get('location') };
  };
}
const must = (r, what, ok = [200, 201, 204]) => {
  if (!ok.includes(r.status)) throw new KeycloakError(`Keycloak would not ${what} (HTTP ${r.status}${r.data?.errorMessage ? `: ${r.data.errorMessage}` : r.data?.error ? `: ${r.data.error}` : ''}).`);
  return r;
};
const idOf = r => r.location?.split('/').pop();

// "sarah.chen@example.com" → Sarah Chen. Keycloak's default profile wants both names, or it stops people at an
// "Update your account" page before it gives them a token.
export function namesOf(email) {
  const parts = String(email).split('@')[0].split(/[._-]+/).filter(Boolean).map(s => s[0].toUpperCase() + s.slice(1));
  return [parts[0] || 'Demo', parts.slice(1).join(' ') || 'Demo'];
}

// The realm, the client, the scope and claims AI Gateway reads, all made or brought up to date, so running it
// again after a change (a new redirect URI, a new secret) is safe.
export async function provision(kc, { clientSecret, redirectUris, orgId }) {
  const R = `/${DEMO_REALM}`;
  const realm = { realm: DEMO_REALM, enabled: true, displayName: 'AI User Portal demo', sslRequired: 'none', registrationAllowed: false,
    loginWithEmailAllowed: true, duplicateEmailsAllowed: false, resetPasswordAllowed: false, rememberMe: false,
    accessTokenLifespan: DEMO_TOKEN_MINUTES * 60, eventsEnabled: true, eventsExpiration: 86_400 };
  const have = await kc('GET', R);
  if (have.status === 404) must(await kc('POST', '', realm), 'make the demo realm');
  else must(await kc('PUT', R, { ...must(have, 'read the demo realm').data, ...realm }), 'update the demo realm');

  const client = { clientId: DEMO_CLIENT, name: 'AI User Portal', protocol: 'openid-connect', enabled: true, publicClient: false,
    clientAuthenticatorType: 'client-secret', secret: clientSecret, standardFlowEnabled: true, directAccessGrantsEnabled: true,
    serviceAccountsEnabled: false, implicitFlowEnabled: false, redirectUris, webOrigins: ['+'],
    attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': '+' } };
  const found = must(await kc('GET', `${R}/clients?clientId=${DEMO_CLIENT}`), 'list its clients').data?.[0];
  let cid = found?.id;
  if (cid) must(await kc('PUT', `${R}/clients/${cid}`, { ...found, ...client, attributes: { ...found.attributes, ...client.attributes } }), 'update the demo client');
  else cid = idOf(must(await kc('POST', `${R}/clients`, client), 'make the demo client'));
  if (!cid) throw new KeycloakError('Keycloak made the demo client but did not say where.');

  // completions.write as a default scope of this client, so every token from it carries it.
  const scopes = must(await kc('GET', `${R}/client-scopes`), 'list its scopes').data || [];
  let sid = scopes.find(s => s.name === 'completions.write')?.id;
  if (!sid) sid = idOf(must(await kc('POST', `${R}/client-scopes`, { name: 'completions.write', protocol: 'openid-connect',
    attributes: { 'include.in.token.scope': 'true', 'display.on.consent.screen': 'false' } }), 'add the completions.write scope'));
  must(await kc('PUT', `${R}/clients/${cid}/default-client-scopes/${sid}`), 'give the client the completions.write scope');

  // organisation_id (always this organisation) and email_id (the person's email), in access tokens.
  const claim = { 'jsonType.label': 'String', 'access.token.claim': 'true', 'id.token.claim': 'false', 'userinfo.token.claim': 'false', 'introspection.token.claim': 'true' };
  const mappers = [
    { name: 'organisation_id', protocol: 'openid-connect', protocolMapper: 'oidc-hardcoded-claim-mapper', config: { ...claim, 'claim.name': 'organisation_id', 'claim.value': orgId } },
    { name: 'email_id', protocol: 'openid-connect', protocolMapper: 'oidc-usermodel-property-mapper', config: { ...claim, 'claim.name': 'email_id', 'user.attribute': 'email' } },
  ];
  const held = must(await kc('GET', `${R}/clients/${cid}/protocol-mappers/models`), 'list its claims').data || [];
  for (const m of mappers) {
    const h = held.find(x => x.name === m.name);
    if (h) must(await kc('PUT', `${R}/clients/${cid}/protocol-mappers/models/${h.id}`, { ...h, ...m }), `update the ${m.name} claim`);
    else must(await kc('POST', `${R}/clients/${cid}/protocol-mappers/models`, m), `add the ${m.name} claim`);
  }
}

// The realm's people, exactly `people` ([{ email, password }]): anyone else is removed.
export async function syncPeople(kc, people) {
  const R = `/${DEMO_REALM}`;
  const all = must(await kc('GET', `${R}/users?max=1000`), 'list the demo people').data || [];
  const want = new Set(people.map(p => p.email));
  for (const u of all) if (!want.has(String(u.email || u.username).toLowerCase())) must(await kc('DELETE', `${R}/users/${u.id}`), `remove ${u.username}`, [204, 404]);
  for (const p of people) {
    // A name from the demo tenant's list, when there is one; otherwise names made from the email.
    const given = String(p.name || '').trim().split(/\s+/).filter(Boolean);
    const [firstName, lastName] = given.length ? [given[0], given.slice(1).join(' ') || 'Demo'] : namesOf(p.email);
    const rep = { username: p.email, email: p.email, emailVerified: true, enabled: true, firstName, lastName, requiredActions: [] };
    const h = all.find(u => String(u.email || '').toLowerCase() === p.email);
    let id = h?.id;
    if (id) must(await kc('PUT', `${R}/users/${id}`, { ...h, ...rep }), `update ${p.email}`);
    else id = idOf(must(await kc('POST', `${R}/users`, rep), `add ${p.email}`));
    must(await kc('PUT', `${R}/users/${id}/reset-password`, { type: 'password', value: p.password, temporary: false }), `set the password for ${p.email}`);
  }
}

// The last sign-in events, newest first: what the demo provider saw, to debug a sign-in that went wrong.
const EVENTS = ['LOGIN', 'LOGIN_ERROR', 'CODE_TO_TOKEN', 'CODE_TO_TOKEN_ERROR', 'LOGOUT', 'LOGOUT_ERROR', 'REFRESH_TOKEN_ERROR', 'CLIENT_LOGIN_ERROR'];
export async function recentEvents(kc, max = 15) {
  const r = await kc('GET', `/${DEMO_REALM}/events?max=50`);
  if (r.status !== 200 || !Array.isArray(r.data)) return [];
  return r.data.filter(e => EVENTS.includes(e.type)).slice(0, max).map(e => ({
    at: Number(e.time) || null, type: e.type, error: e.error || null,
    who: e.details?.username || null, grant: e.details?.grant_type || null,
  }));
}
