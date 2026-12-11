// The admin console, end to end against the mock management plane and a stub SSO provider.
// Tests run in order: they walk through setup the way an admin would, then use Deploy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { createAdminConsole } from '../src/console/admin.js';
import { loadConfig, saveConfig, emptyConfig, envObject } from '../src/console/config.js';
import { createApp } from '../src/portal/server.js';
import pkg from '../package.json' with { type: 'json' };

const sharedJsx = fs.readFileSync(new URL('../src/ui/shared.jsx', import.meta.url), 'utf8');
const consoleJsx = fs.readFileSync(new URL('../src/ui/console.jsx', import.meta.url), 'utf8');
// A name each file declares at the top level, to find it in the compiled page whatever the UI calls things.
const firstConst = src => src.match(/^const (\w+) =/m)?.[1];
const inlineScripts = html => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
  .filter(m => !/\bsrc=/.test(m[1]) && !/\btype="(?!text\/javascript"|module")/.test(m[1]));
const withoutNonce = html => html.replace(/ nonce="[^"]+"/g, '');

const TOKEN = 'test-admin-token-0123456789abcdef0123456789';
let mock, idp, dir, configPath, consoleServer, base, port, portalPort, auth;
const servers = [];
const authFor = new Map();   // console address -> its session (Authorization header value)

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const listen = async (server, p = 0, host) => { await new Promise(r => server.listen(p, host, r)); servers.push(server); return server.address().port; };

// A console with its own config file, pointed at the mock (or wherever endpoints say).
async function startConsole(endpoints) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-admin-'));
  const file = path.join(d, 'config.json');
  saveConfig(file, { ...emptyConfig(), endpoints });
  const server = createAdminConsole({ configPath: file, token: TOKEN, docsBase: 'https://docs.example.com/' });
  const p = await listen(server, 0, '127.0.0.1');
  const at = `http://127.0.0.1:${p}`;
  authFor.set(at, await sessionFor(at, TOKEN));
  return { server, file, dir: d, port: p, base: at };
}

// What the page does with the code from the launch link: trade it for a session token.
const exchange = (at, code) => fetch(`${at}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
const sessionFor = async (at, code) => `Bearer ${(await (await exchange(at, code)).json()).session}`;
const api = async (method, p, body, headers = {}, at = base) => {
  const r = await fetch(at + p, {
    method, headers: { authorization: authFor.get(at), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};
// A failed check must leave the saved setup exactly as it was.
const unchanged = async fn => {
  const before = fs.readFileSync(configPath, 'utf8');
  const r = await fn();
  assert.equal(fs.readFileSync(configPath, 'utf8'), before, 'the config file changed');
  return r;
};
// Requests with a Host header of our choosing (fetch sets its own).
const rawGet = (p, host, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { host, authorization: auth, ...headers } }, res => {
    let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
  const c = await startConsole({ authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL });
  ({ server: consoleServer, file: configPath, dir, port, base } = c);
  auth = authFor.get(base);
  portalPort = await freePort();
});
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await idp.close();
  await mock.close();
});

const SCM = () => ({ clientId: mock.env.SCM_CLIENT_ID, clientSecret: mock.env.SCM_CLIENT_SECRET, tsgId: mock.env.SCM_TSG_ID });
const SSO = (over = {}) => ({ publicUrl: `http://localhost:${portalPort}`, issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, ...over });

/* ── Access to the console ── */

test('/healthz answers without the token', async () => {
  const r = await fetch(`${base}/healthz`);
  assert.deepEqual(await r.json(), { ok: true, app: 'admin-console' });
});

test('the API needs a session token in the Authorization header; a cookie or a wrong token is refused', async () => {
  for (const p of ['/api/setup', '/api/admin/me', '/api/deploy?target=docker']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 401, p);
    assert.deepEqual(await r.json(), { ok: false, error: 'Open the link printed in the terminal to use the admin console.', code: 'NO_SESSION' });
  }
  for (const headers of [{ cookie: `aiup_admin=${TOKEN}` }, { authorization: `Bearer ${TOKEN}` }, { authorization: 'Bearer wrong-token-wrong-token-wrong' }, { authorization: auth.slice(7) }]) {
    assert.equal((await fetch(`${base}/api/setup`, { headers })).status, 401, JSON.stringify(headers));
  }
  assert.equal((await fetch(`${base}/api/setup`, { headers: { authorization: auth } })).status, 200);
});

test('the pages hold no data: served to anyone on this host, with a CSP, React from the console itself and no cookie', async () => {
  const nonces = new Set();
  for (const p of ['/', '/setup', `/?k=${TOKEN}`]) {
    const r = await fetch(base + p, { redirect: 'manual' });
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('set-cookie'), null);
    const csp = r.headers.get('content-security-policy');
    const nonce = csp.match(/'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    assert.ok(nonce, csp);
    nonces.add(nonce);
    for (const d of ["connect-src 'self'", "frame-ancestors 'none'", `script-src 'self' 'nonce-${nonce}';`]) assert.ok(csp.includes(d), d);
    assert.ok(!/unsafe-eval/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), csp);
    const html = await r.text();
    const tags = html.match(/<script src="[^"]+"[^>]*>/g);
    assert.ok(tags.length === 2 && tags.every(t => /^<script src="vendor\/react(-dom)?@18\.3\.1\.js" integrity="sha384-[A-Za-z0-9+/]{64}">$/.test(t)), tags.join('\n'));
    // Compiled on the server: no Babel download, no text/babel, and only scripts carrying this response's nonce.
    assert.ok(!/text\/babel/i.test(html) && !/@babel\/standalone|babel(\.min)?\.js/i.test(html), p);
    const scripts = inlineScripts(html);
    assert.ok(scripts.length >= 1 && scripts.every(([, attrs]) => attrs.includes(` nonce="${nonce}"`)), p);
    assert.ok(scripts.every(([, , code]) => new Bun.Transpiler({ loader: 'js' }).scan(code).imports.length === 0), p);
    assert.ok(scripts.some(([, , code]) => code.includes('React.createElement')), p);
  }
  assert.equal(nonces.size, 3, 'a fresh nonce per response');
});

test('the launch code works once; newLaunchCode() replaces it, and every session keeps working', async () => {
  const again = await exchange(base, TOKEN);
  assert.equal(again.status, 401);
  const used = await again.json();
  assert.equal(used.code, 'LINK_USED');
  assert.match(used.error, /^This link was already used, a newer link was printed, or it is from an earlier start of the console\. Each link works once, and only the newest one\./);
  assert.equal((await exchange(base, 'wrong')).status, 401);
  assert.equal((await exchange(base, undefined)).status, 401);
  const unused = consoleServer.newLaunchCode();
  const next = consoleServer.newLaunchCode();
  assert.equal((await exchange(base, unused)).status, 401, 'a newer code replaces an unused one');
  const second = await sessionFor(base, next);
  assert.notEqual(second, auth);
  assert.equal((await exchange(base, next)).status, 401);
  for (const a of [auth, second]) assert.equal((await fetch(`${base}/api/setup`, { headers: { authorization: a } })).status, 200);
  // The exchange is a write like any other: JSON, and only from this origin when an Origin is sent.
  const code = consoleServer.newLaunchCode();
  const cross = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' }, body: JSON.stringify({ code }) });
  assert.equal(cross.status, 403);
  const form = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ code }) });
  assert.equal(form.status, 415);
});

test('security headers on every answer, and no caching of the API', async () => {
  const r = await api('GET', '/api/setup');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('a Host other than 127.0.0.1 or localhost on this port is refused (DNS rebinding)', async () => {
  for (const host of ['evil.example.com', `evil.example.com:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1']) {
    assert.equal((await rawGet('/api/setup', host)).status, 403, host);
    assert.equal((await rawGet('/healthz', host)).status, 403, host);
  }
  assert.equal((await rawGet('/api/setup', `localhost:${port}`)).status, 200);
  assert.equal((await rawGet('/api/setup', `127.0.0.1:${port}`)).status, 200);
});

test('writes need JSON from this origin, and a body under 64 KB', async () => {
  const plain = await api('POST', '/api/setup/done', 'x', { 'content-type': 'text/plain' });
  assert.equal(plain.status, 415);
  const form = await api('POST', '/api/setup/done', 'a=b', { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 415);
  for (const o of ['https://evil.example.com', 'null', `http://127.0.0.1:${port + 1}`]) {
    assert.equal((await api('POST', '/api/setup/done', {}, { origin: o })).status, 403, o);
  }
  assert.equal((await api('POST', '/api/setup/done', {}, { origin: base })).status, 400);   // through, and refused for missing steps
  assert.equal((await api('POST', '/api/setup/people', { directory: { 'a@example.com': 'x'.repeat(70_000) } })).status, 413);
  assert.equal((await api('POST', '/api/setup/scm', '{nope')).status, 400);
});

/* ── Setup ── */

test('before setup, / is setup, with the shared code inlined', async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.ok(!html.includes('/* @shared */') && html.includes(`const ${firstConst(sharedJsx)} =`));
  assert.ok(!html.includes('/* @console */') && html.includes(`const ${firstConst(consoleJsx)} =`));
  assert.equal(withoutNonce(html), withoutNonce(await (await fetch(`${base}/setup`)).text()), 'before setup, / is the setup page');
  const state = (await api('GET', '/api/setup')).body;
  assert.equal(state.setupDone, false);
  assert.equal(state.docsBase, 'https://docs.example.com/');
  assert.equal(state.redirectUri, null);
  assert.deepEqual(state.steps, { scm: false, gateway: false, sso: false, people: false, keyadmin: false, servicekeys: false });
});

test('the Deploy and Settings API wait for setup', async () => {
  for (const [m, p, b] of [['GET', '/api/admin/me'], ['GET', '/api/deploy?target=docker'],
    ['POST', '/api/deploy/check', { url: 'https://portal.example.com' }], ['GET', '/api/deploy/local'], ['POST', '/api/deploy/local', { action: 'start' }]]) {
    const r = await api(m, p, b);
    assert.equal(r.status, 409, p);
    assert.equal(r.body.error, 'Finish setup first');
  }
});

test('finishing setup early lists the missing steps', async () => {
  const r = await unchanged(() => api('POST', '/api/setup/done', {}));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Finish these steps first: Service account, Gateway.');
  assert.deepEqual(r.body.missing, ['scm', 'gateway']);
});

test('service account: wrong secret, wrong TSG and a missing secret fail with a plain sentence, and nothing is saved', async () => {
  let r = await unchanged(() => api('POST', '/api/setup/scm', { ...SCM(), clientSecret: 'wrong' }));
  assert.deepEqual([r.status, r.body], [400, { ok: false, code: 'BAD_REQUEST', error: 'Strata Cloud Manager did not accept this client ID and secret. Check them, and check that the service account has the View Only Administrator role on All Apps & Services.' }]);
  r = await unchanged(() => api('POST', '/api/setup/scm', { ...SCM(), tsgId: '999' }));
  assert.equal(r.body.error, 'Strata Cloud Manager refused the TSG ID. Check that it is the tenant the service account belongs to.');
  r = await unchanged(() => api('POST', '/api/setup/scm', { ...SCM(), clientSecret: '' }));
  assert.equal(r.body.error, 'Client secret is required.');
  r = await unchanged(() => api('POST', '/api/setup/scm', { ...SCM(), tsgId: 'abc' }));
  assert.match(r.body.error, /TSG ID is a number/);
  r = await unchanged(() => api('POST', '/api/setup/scm', { ...SCM(), clientId: "it's" }));
  assert.match(r.body.error, /single quote/);
});

test('service account: no role on any workspace is a failure that says what to do', async () => {
  const saved = mock.state.workspaces;
  mock.state.workspaces = [];
  try {
    const r = await unchanged(() => api('POST', '/api/setup/scm', SCM()));
    assert.equal(r.status, 400);
    assert.match(r.body.error, /^The service account signed in, but it cannot see any AI Gateway workspace\. Give it the View Only Administrator role/);
  } finally { mock.state.workspaces = saved; }
});

test('service account: an unreachable Strata Cloud Manager is named as such', async () => {
  const c = await startConsole({ authUrl: 'http://127.0.0.1:9/oauth2/access_token', controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL });
  const r = await api('POST', '/api/setup/scm', SCM(), {}, c.base);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^Could not reach Strata Cloud Manager: .+\.$/);
  assert.equal(loadConfig(c.file).steps.scm, undefined);
});

test('service account: a working one is saved and its workspaces listed; an empty secret keeps the saved one', async () => {
  const r = await api('POST', '/api/setup/scm', SCM());
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, workspaces: [{ id: 'ws-quant', name: 'Quant Research' }, { id: 'ws-data', name: 'Data Platform' }], account: 'view-only' });
  const saved = loadConfig(configPath);
  assert.deepEqual(saved.scm, SCM());
  assert.ok(saved.steps.scm);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  const again = await api('POST', '/api/setup/scm', { ...SCM(), clientSecret: '' });
  assert.equal(again.status, 200);
  assert.equal(loadConfig(configPath).scm.clientSecret, mock.env.SCM_CLIENT_SECRET);
  assert.equal((await api('GET', '/api/setup')).body.values.scm.hasSecret, true);
});

test('gateway: https only (http for localhost), and an unreachable one can be saved without the check', async () => {
  let r = await unchanged(() => api('POST', '/api/setup/gateway', { url: 'http://gateway.example.com/v1' }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /https:\/\//);
  r = await unchanged(() => api('POST', '/api/setup/gateway', { url: 'not a url' }));
  assert.match(r.body.error, /not a URL/);
  r = await unchanged(() => api('POST', '/api/setup/gateway', { url: 'http://127.0.0.1:9/v1' }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /^Could not reach 127\.0\.0\.1:9 from this machine: .+\.$/);
  assert.equal(r.body.canSkip, true);
  r = await api('POST', '/api/setup/gateway', { url: 'https://gateway.example.com/v1/', portalName: 'Acme AI Portal', skipCheck: true });
  assert.deepEqual(r.body, { ok: true, status: null, checked: false });
  assert.deepEqual(loadConfig(configPath).gateway, { url: 'https://gateway.example.com/v1', portalName: 'Acme AI Portal' });
});

test('gateway: any HTTP answer counts as reachable', async () => {
  const r = await api('POST', '/api/setup/gateway', { url: `${mock.url}/v1`, portalName: '' });
  assert.equal(r.status, 200);
  assert.equal(r.body.checked, true);
  assert.equal(typeof r.body.status, 'number');
  assert.equal(loadConfig(configPath).gateway.portalName, 'AI User Portal');
  await api('POST', '/api/setup/gateway', { url: 'https://gateway.example.com/v1', portalName: 'Acme AI Portal', skipCheck: true });
});

test('sign-in: the portal address is an origin and an optional plain path, the issuer must match discovery, the credentials must be accepted', async () => {
  let r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ publicUrl: 'https://portal.example.com/portal?x=1' })));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /\? or #/);
  r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ publicUrl: 'https://portal.example.com/a%20b' })));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /letters, digits/);
  r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ publicUrl: 'http://portal.example.com' })));
  assert.match(r.body.error, /https:\/\//);
  const other = idp.issuer.replace('localhost', '127.0.0.1');
  r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ issuer: other })));
  assert.ok(r.body.error.includes(idp.issuer) && r.body.error.includes(other), r.body.error);
  r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ clientSecret: 'wrong' })));
  assert.equal(r.body.error, 'Your SSO provider did not accept this client ID and secret.');
  r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ issuer: 'http://127.0.0.1:9' })));
  assert.match(r.body.error, /^Could not reach your SSO provider at http:\/\/127\.0\.0\.1:9\/\.well-known\/openid-configuration: /);
  r = await unchanged(() => api('POST', '/api/setup/sso', SSO({ issuer: `${mock.url}` })));   // answers, but not OIDC
  assert.match(r.body.error, /HTTP 403/);
});

test('sign-in: a Keycloak-style provider, which says unauthorized_client for a wrong secret too, is read by its description', async () => {
  const kc = await startStubIdp({ style: 'keycloak' });
  try {
    const c = await startConsole({});
    const at = over => SSO({ issuer: kc.issuer, clientId: kc.clientId, clientSecret: kc.clientSecret, ...over });
    let r = await api('POST', '/api/setup/sso', at({ clientSecret: 'wrong' }), {}, c.base);
    assert.deepEqual([r.status, r.body.error], [400, 'Your SSO provider did not accept this client ID and secret.']);
    r = await api('POST', '/api/setup/sso', at(), {}, c.base);
    assert.deepEqual([r.status, r.body.credentials], [200, 'accepted']);
  } finally { await kc.close(); }
});

test('sign-in: credentials the provider will not confirm are a note, not a failure', async () => {
  let iss;
  const odd = http.createServer((req, res) => {
    res.writeHead(req.url.startsWith('/.well-known') ? 200 : 500, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/.well-known') ? { issuer: iss, authorization_endpoint: `${iss}/a`, token_endpoint: `${iss}/t` } : { error: 'server_error' }));
  });
  iss = `http://localhost:${await listen(odd)}`;
  const c = await startConsole({});
  const r = await api('POST', '/api/setup/sso', SSO({ issuer: iss, clientId: 'x', clientSecret: 'y' }), {}, c.base);
  assert.equal(r.status, 200);
  assert.equal(r.body.credentials, 'unconfirmed');
});

// Setup sends the client secret only where the user portal would, on the issuer's address.
test('sign-in: a token endpoint off the issuer\'s address is refused, and nothing is sent to it', async () => {
  let iss, hits = 0;
  const elsewhere = http.createServer((req, res) => { hits++; res.writeHead(400, { 'content-type': 'application/json' }); res.end('{}'); });
  const te = `http://127.0.0.1:${await listen(elsewhere)}/token`;
  const odd = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ issuer: iss, authorization_endpoint: `${iss}/a`, token_endpoint: te }));
  });
  iss = `http://localhost:${await listen(odd)}`;
  const c = await startConsole({});
  const r = await api('POST', '/api/setup/sso', SSO({ issuer: iss, clientId: 'x', clientSecret: 'y' }), {}, c.base);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /is not on the issuer's address/);
  assert.equal(hits, 0);
});

test('sign-in: a working setup is saved with a generated session secret, and the redirect URI to register', async () => {
  const r = await api('POST', '/api/setup/sso', SSO({ publicUrl: `http://localhost:${portalPort}/` }));
  assert.equal(r.status, 200);
  const { jwt, ...rest } = r.body;
  assert.deepEqual(rest, { ok: true, redirectUri: `http://localhost:${portalPort}/auth/callback`, credentials: 'accepted' });
  assert.equal(jwt.forPeople, false);
  const saved = loadConfig(configPath);
  assert.equal(saved.portal.publicUrl, `http://localhost:${portalPort}`);
  assert.equal(saved.portal.sessionSecret.length, 64);
  assert.deepEqual(saved.sso, { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, emailClaim: 'email', backchannelUrl: '' });
  // Saving again keeps the session secret (rotating it would sign everyone out) and the client secret.
  await api('POST', '/api/setup/sso', SSO({ clientSecret: '' }));
  const again = loadConfig(configPath);
  assert.equal(again.portal.sessionSecret, saved.portal.sessionSecret);
  assert.equal(again.sso.clientSecret, idp.clientSecret);
  assert.equal((await api('GET', '/api/setup')).body.redirectUri, `http://localhost:${portalPort}/auth/callback`);
});

test('people: synced members and key holders from every workspace; a workspace that errors is skipped', async () => {
  mock.state.keysDenied = 'ws-quant';
  try {
    const { body } = await api('GET', '/api/setup/people');
    assert.deepEqual(body.skipped, ['Quant Research']);
    assert.ok(!body.people.some(p => p.userId === 'u-tom'), 'no keys read from the workspace that refused');
    assert.ok(body.people.some(p => p.userId === 'u-marco'), 'its synced members are still listed');
  } finally { mock.state.keysDenied = null; }
  const { body } = await api('GET', '/api/setup/people');
  assert.deepEqual(body.skipped, []);
  assert.deepEqual(body.workspaces.map(w => [w.name, w.members]), [['Quant Research', 2], ['Data Platform', 3]]);
  const sarah = body.people.find(p => p.userId === 'u-sarah');
  assert.deepEqual(sarah, { userId: 'u-sarah', email: 'sarah.chen@example.com', name: 'Sarah Chen', keys: 3, workspaces: ['Quant Research', 'Data Platform'], source: 'directory' });
  const tom = body.people.find(p => p.userId === 'u-tom');
  assert.deepEqual(tom, { userId: 'u-tom', email: null, name: null, keys: 1, workspaces: ['Quant Research'], source: 'unknown' });
  assert.equal(body.people[0].source, 'unknown', 'people who need an email come first');
  assert.ok(!body.people.some(p => p.userId == null), 'service keys are not people');
});

test('people: a workspace with no synced members says so', async () => {
  const w = mock.state.workspaces.find(x => x.id === 'ws-quant');
  const saved = w.users;
  w.users = [];
  try {
    const { body } = await api('GET', '/api/setup/people');
    assert.deepEqual(body.workspaces.find(x => x.id === 'ws-quant'), { id: 'ws-quant', name: 'Quant Research', members: 0 });
    assert.equal(body.people.find(p => p.userId === 'u-marco').source, 'unknown', 'a key holder no directory names');
  } finally { w.users = saved; }
});

test('people: emails are checked and lowercased, and the list is saved', async () => {
  let r = await unchanged(() => api('POST', '/api/setup/people', { directory: { 'not-an-email': 'u-tom' } }));
  assert.equal(r.status, 400);
  r = await unchanged(() => api('POST', '/api/setup/people', { directory: { 'tom@example.com': 'u tom' } }));
  assert.match(r.body.error, /tom@example\.com/);
  r = await api('POST', '/api/setup/people', { directory: { 'Tom@Example.com': 'u-tom', 'new@example.com': 'u-new' } });
  assert.deepEqual(r.body, { ok: true, directory: { 'tom@example.com': 'u-tom', 'new@example.com': 'u-new' } });
  const { body } = await api('GET', '/api/setup/people');
  assert.deepEqual([body.people.find(p => p.userId === 'u-tom').email, body.people.find(p => p.userId === 'u-tom').source], ['tom@example.com', 'added']);
  assert.deepEqual(body.people.find(p => p.userId === 'u-new'), { userId: 'u-new', email: 'new@example.com', name: null, keys: 0, workspaces: [], source: 'added' });
  assert.equal((await api('GET', '/api/setup')).body.steps.people, true);
});

// A hand-made email for someone the directory names under another email is shown, not hidden.
test('people: a hand-made email for a synced user ID is listed as a conflict', async () => {
  const kept = { 'tom@example.com': 'u-tom', 'new@example.com': 'u-new' };
  await api('POST', '/api/setup/people', { directory: { ...kept, 'other.person@example.com': 'u-marco' } });
  const { body } = await api('GET', '/api/setup/people');
  assert.deepEqual(body.people.filter(p => p.userId === 'u-marco').map(p => [p.email, p.source]),
    [['other.person@example.com', 'conflict'], ['marco.ruiz@example.com', 'directory']]);
  assert.equal(body.people[0].source, 'conflict', 'conflicts come first');
  assert.equal(body.people[0].directoryEmail, 'marco.ruiz@example.com');
  await api('POST', '/api/setup/people', { directory: kept });
});

test('/api/setup never returns a saved secret', async () => {
  const text = JSON.stringify((await api('GET', '/api/setup')).body);
  const saved = loadConfig(configPath);
  for (const s of [saved.scm.clientSecret, saved.sso.clientSecret, saved.portal.sessionSecret]) assert.ok(s && !text.includes(s));
  const { values } = JSON.parse(text);
  assert.equal(values.sso.hasSecret, true);
  assert.ok(!('clientSecret' in values.scm) && !('clientSecret' in values.sso) && !('sessionSecret' in values.portal));
});

test('finishing setup switches / to Deploy and Settings; /setup stays reachable', async () => {
  const r = await api('POST', '/api/setup/done', {});
  assert.deepEqual(r.body, { ok: true });
  assert.equal(loadConfig(configPath).setupDone, true);
  const admin = await (await fetch(`${base}/`)).text();
  const setup = await (await fetch(`${base}/setup`)).text();
  assert.notEqual(withoutNonce(admin), withoutNonce(setup));
  assert.ok(!admin.includes('/* @shared */') && admin.includes(`const ${firstConst(sharedJsx)} =`));
});

/* ── What Deploy and Settings read ── */

test('sign-in length: the admin sets it, the deploy files carry it, and wrong values are refused', async () => {
  const bad = await api('POST', '/api/settings/sessions', { hours: 200, idleMinutes: 30 });
  assert.equal(bad.status, 400);
  assert.equal((await api('POST', '/api/settings/sessions', { hours: 8, idleMinutes: -1 })).status, 400);
  const r = await api('POST', '/api/settings/sessions', { hours: 12, idleMinutes: 15 });
  assert.deepEqual(r.body, { ok: true, sessions: { hours: 12, idleMinutes: 15 } });
  assert.deepEqual((await api('GET', '/api/setup')).body.values.sessions, { hours: 12, idleMinutes: 15 });
  const env = envObject(loadConfig(configPath));
  assert.deepEqual([env.SESSION_HOURS, env.SESSION_IDLE_MINUTES], ['12', '15']);
  await api('POST', '/api/settings/sessions', { hours: 8, idleMinutes: 60 });
  const plain = envObject(loadConfig(configPath));
  assert.ok(!('SESSION_HOURS' in plain) && !('SESSION_IDLE_MINUTES' in plain), 'the defaults need no setting');
});

test('/api/admin/me: the saved setup Deploy and Settings need, and no workspace, key or member data from SCM', async () => {
  const me = (await api('GET', '/api/admin/me')).body;
  assert.deepEqual(me.workspaces, [{ id: 'ws-quant', name: 'Quant Research' }, { id: 'ws-data', name: 'Data Platform' }]);
  assert.equal(me.workspacesError, null);
  assert.equal(me.signIn, true);
  assert.deepEqual(me.config, { portalName: 'Acme AI Portal', adminConsoleName: 'Strata Cloud Manager', adminConsoleUrl: 'https://stratacloudmanager.paloaltonetworks.com' });
  assert.equal(me.publicUrl, `http://localhost:${portalPort}`);
  assert.equal(me.redirectUri, `http://localhost:${portalPort}/auth/callback`);
  assert.deepEqual(me.deploy, { lastCheck: null });
  assert.equal(typeof me.startCommand, 'string');
  // Overview, API keys and members live in Strata Cloud Manager, not here.
  for (const p of ['/api/admin/w/ws-data/keys', '/api/admin/w/ws-quant/members', '/api/admin/w/ws-data/overview', '/api/admin/nope']) {
    const before = mock.state.calls.length;
    assert.equal((await api('GET', p)).status, 404, p);
    assert.equal(mock.state.calls.length, before, `${p} reached the management API`);
  }
  // The service account step's key check is a create the gateway cannot accept (no workspace in the body): it makes nothing.
  const probe = c => c.method === 'POST' && c.path === '/api-keys/user' && JSON.stringify(c.body) === '{}';
  assert.deepEqual(mock.state.calls.filter(c => c.method !== 'GET' && !probe(c)), [], 'nothing wrote to AI Gateway');
});

test('deploy: each target returns the env, real values in the files, and the commands', async () => {
  const d = (await api('GET', '/api/deploy?target=docker')).body;
  assert.equal(d.image, `ghcr.io/paloaltonetworks/ai-user-portal:v${pkg.version}`);
  assert.equal(d.publicUrl, `http://localhost:${portalPort}`);
  assert.equal(d.redirectUri, `http://localhost:${portalPort}/auth/callback`);
  assert.ok(d.env.find(e => e.name === 'SCM_CLIENT_SECRET').secret);
  assert.ok(d.files[0].content.includes(`SCM_CLIENT_SECRET=${mock.env.SCM_CLIENT_SECRET}`));
  assert.ok(!d.files[0].content.includes('WORKSPACE_GROUPS') && !d.files[0].content.includes('OIDC_GROUPS_CLAIM'));
  assert.match(d.commands[0].command, /^docker run /);
  const k = (await api('GET', '/api/deploy?target=kubernetes&replicas=4')).body;
  // localhost is not a DNS name, so the Ingress has no host (Kubernetes would reject it).
  assert.ok(k.files[0].content.includes('replicas: 4') && !k.files[0].content.includes('host: localhost'));
  assert.ok(k.files[0].content.includes('no host and no TLS section'));
  const l = (await api('GET', '/api/deploy?target=linux')).body;
  assert.deepEqual(l.files.map(f => f.name), ['portal.env', 'ai-user-portal.service']);
  const s = (await api('GET', '/api/deploy?target=scale&min=2&max=8&cpu=65')).body;
  assert.ok(s.files[0].content.includes('maxReplicas: 8') && s.files[0].content.includes('averageUtilization: 65'));
  assert.equal((await api('GET', '/api/deploy?target=scale&min=9&max=2')).status, 400);
  assert.equal((await api('GET', '/api/deploy?target=nomad')).status, 400);
});

test('deploy check: a user portal started from the generated settings passes all three checks', async () => {
  const cfg = loadConfig(configPath);
  await listen(createApp(envObject(cfg)), portalPort);
  const r = await api('POST', '/api/deploy/check', { url: `http://localhost:${portalPort}/` });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.checks.map(c => [c.name, c.ok]), [['Portal is up', true], ['Sign-in is wired', true], ['Address matches', true]], JSON.stringify(r.body.checks));
  assert.equal(r.body.ok, true);
  const last = loadConfig(configPath).deploy.lastCheck;
  assert.deepEqual({ url: last.url, ok: last.ok }, { url: `http://localhost:${portalPort}`, ok: true });
  assert.deepEqual((await api('GET', '/api/admin/me')).body.deploy.lastCheck, last);
});

test('deploy check: a portal at another address fails the PUBLIC_URL check and says why', async () => {
  const other = await freePort();
  await listen(createApp({ ...envObject(loadConfig(configPath)), PUBLIC_URL: `http://localhost:${other}` }), other);
  const r = await api('POST', '/api/deploy/check', { url: `http://localhost:${other}` });
  const [up, signIn, pub] = r.body.checks;
  assert.equal(up.ok, true);
  assert.equal(signIn.ok, true);
  assert.equal(pub.ok, false);
  assert.match(pub.detail, /Sign-in will fail at http:\/\/localhost:\d+ until PUBLIC_URL and the redirect URI in your SSO app both use this address/);
  assert.equal(r.body.ok, false);
  assert.equal(loadConfig(configPath).deploy.lastCheck.ok, false);
});

test('deploy check: unreachable addresses, the admin console itself, and bad input', async () => {
  let r = await api('POST', '/api/deploy/check', { url: 'http://127.0.0.1:9' });
  assert.equal(r.body.ok, false);
  assert.match(r.body.checks[0].detail, /^Could not reach 127\.0\.0\.1:9 from this machine: /);
  r = await api('POST', '/api/deploy/check', { url: base });
  assert.match(r.body.checks[0].detail, /is an admin console/);
  assert.equal((await api('POST', '/api/deploy/check', { url: 'https://portal.example.com/app?x=1' })).status, 400);
  assert.equal((await api('POST', '/api/deploy/check', { url: 'https://portal.example.com/a%20b' })).status, 400);
  assert.equal((await api('POST', '/api/deploy/check', { url: 'ftp://portal.example.com' })).status, 400);
  assert.equal((await api('POST', '/api/deploy/check', {})).status, 400);
});

test('try it locally: start runs the user portal on this machine with SSO, stop closes it', async () => {
  assert.deepEqual((await api('GET', '/api/deploy/local')).body, { running: false, url: null, redirectUri: null, stale: false });
  const r = await api('POST', '/api/deploy/local', { action: 'start' });
  assert.equal(r.status, 200);
  assert.equal(r.body.running, true);
  assert.match(r.body.url, /^http:\/\/localhost:30(0\d|10)$/);
  assert.equal(r.body.redirectUri, `${r.body.url}/auth/callback`);
  const at = r.body.url.replace('localhost', '127.0.0.1');
  const health = await (await fetch(`${at}/healthz`)).json();
  assert.equal(health.app, 'user-portal');
  assert.equal(health.delivery, null, 'the preview never opens values sealed for the deployed portal');
  const login = await fetch(`${at}/auth/login`, { redirect: 'manual' });
  const to = new URL(login.headers.get('location'));
  assert.equal(to.origin + to.pathname, `${idp.issuer}/authorize`);
  assert.equal(to.searchParams.get('redirect_uri'), r.body.redirectUri);
  assert.equal(r.body.stale, false);
  assert.deepEqual((await api('POST', '/api/deploy/local', { action: 'start' })).body, r.body, 'a second start returns the running one');
  assert.deepEqual((await api('GET', '/api/deploy/local')).body, r.body);
  // A save after Start leaves the preview on its old settings, and the card is told so.
  const gw = loadConfig(configPath).gateway;
  assert.equal((await api('POST', '/api/setup/gateway', { ...gw, portalName: 'Renamed Portal', skipCheck: true })).status, 200);
  assert.equal((await api('GET', '/api/deploy/local')).body.stale, true);
  assert.equal((await api('POST', '/api/setup/gateway', { ...gw, skipCheck: true })).status, 200);
  assert.equal((await api('GET', '/api/deploy/local')).body.stale, false);
  assert.deepEqual((await api('POST', '/api/deploy/local', { action: 'stop' })).body, { running: false, url: null, redirectUri: null, stale: false });
  await assert.rejects(fetch(`${at}/healthz`));
  assert.equal((await api('POST', '/api/deploy/local', { action: 'explode' })).status, 400);
});

test('sign-in: an email claim is saved, reaches the deploy files as OIDC_EMAIL_CLAIM, and cannot hold a space', async () => {
  const c = await startConsole({ authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL });
  let r = await api('POST', '/api/setup/sso', SSO({ emailClaim: 'preferred username' }), {}, c.base);
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Email claim cannot contain spaces or quotes.');
  r = await api('POST', '/api/setup/sso', SSO({ emailClaim: 'preferred_username' }), {}, c.base);
  assert.equal(r.status, 200);
  assert.equal(loadConfig(c.file).sso.emailClaim, 'preferred_username');
  assert.equal((await api('GET', '/api/setup', undefined, {}, c.base)).body.values.sso.emailClaim, 'preferred_username');
  assert.equal(envObject(loadConfig(c.file)).OIDC_EMAIL_CLAIM, 'preferred_username');
  r = await api('POST', '/api/setup/sso', SSO({ emailClaim: '' }), {}, c.base);
  assert.equal(loadConfig(c.file).sso.emailClaim, 'email');
  assert.equal(envObject(loadConfig(c.file)).OIDC_EMAIL_CLAIM, undefined, 'the default is left out');
});

test('sign-in can wait: setup finishes without it, and Deploy, its check and the local portal say to set it up first', async () => {
  const c = await startConsole({ authUrl: mock.env.SCM_AUTH_URL, controlUrl: mock.env.AIGW_API_BASE_URL, workspaceUrl: mock.env.WORKSPACE_API_URL });
  const call = (m, p, b) => api(m, p, b, {}, c.base);
  assert.equal((await call('POST', '/api/setup/scm', SCM())).status, 200);
  assert.equal((await call('POST', '/api/setup/gateway', { url: 'https://gateway.example.com/v1', skipCheck: true })).status, 200);
  assert.equal((await call('POST', '/api/setup/done', {})).status, 200);
  assert.equal((await call('GET', '/api/admin/me')).body.signIn, false);
  const local = await call('POST', '/api/deploy/local', { action: 'start' });
  assert.equal(local.status, 400);
  assert.match(local.body.error, /^Set up sign-in first\./);
  const check = await call('POST', '/api/deploy/check', { url: `http://127.0.0.1:${await freePort()}` });
  assert.match(check.body.checks.find(x => x.name === 'Sign-in is wired').detail, /^Sign-in is not set up\./);
});

test('the local user portal stops when the console closes', async () => {
  const r = await api('POST', '/api/deploy/local', { action: 'start' });
  const at = r.body.url.replace('localhost', '127.0.0.1');
  assert.equal((await fetch(`${at}/healthz`)).status, 200);
  consoleServer.closeAllConnections?.();
  await new Promise(res => consoleServer.close(res));
  servers.splice(servers.indexOf(consoleServer), 1);
  await assert.rejects(fetch(`${at}/healthz`));
});

// The browser opener's command line never carries the launch code, which other users can read.
test('the launch page holds the link, only this user can read it, and it goes away', async () => {
  const { writeLaunchPage } = await import('../src/console/admin.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-launch-'));
  const link = 'http://127.0.0.1:4100/?k=launch-code-0123456789';
  const l = writeLaunchPage(d, link);
  assert.ok(l && !l.file.includes('launch-code'), 'the path the opener gets has no code in it');
  assert.equal(fs.statSync(l.file).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(l.file, 'utf8').includes(`url=${link}`));
  l.remove();
  assert.ok(!fs.existsSync(l.file));
  fs.chmodSync(d, 0o777);
  assert.equal(writeLaunchPage(d, link), null, 'a folder other users can write to gets no page');
  fs.rmSync(d, { recursive: true, force: true });
});

test('a console session ends after the idle minutes the admin set', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-idle-'));
  const file = path.join(d, 'config.json');
  saveConfig(file, { ...emptyConfig(), sessions: { hours: 8, idleMinutes: 0.002 } });   // 120 ms, for the test
  const server = createAdminConsole({ configPath: file, token: TOKEN, docsBase: 'https://docs.example.com/' });
  const at = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
  authFor.set(at, await sessionFor(at, TOKEN));
  assert.equal((await api('GET', '/api/setup', undefined, {}, at)).status, 200);
  await new Promise(r => setTimeout(r, 60));
  assert.equal((await api('GET', '/api/setup', undefined, {}, at)).status, 200, 'use keeps it alive');
  await new Promise(r => setTimeout(r, 200));
  const gone = await api('GET', '/api/setup', undefined, {}, at);
  assert.deepEqual([gone.status, gone.body.code], [401, 'NO_SESSION']);
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  fs.rmSync(d, { recursive: true, force: true });
});
