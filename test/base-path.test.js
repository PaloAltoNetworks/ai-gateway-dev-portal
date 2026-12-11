// Both apps behind a proxy that serves them under a path: the user portal at PUBLIC_URL's path, the admin console
// at --base-path. Every route, redirect and cookie lives under the path, and the pages use relative addresses so
// they work under any path.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { startMockMgmtPlane, startStubIdp } from '../dev/mock-mgmt-plane.js';
import { createApp } from '../src/portal/server.js';
import { createAdminConsole } from '../src/console/admin.js';
import { basePathOf, portalAddress, deployFiles, emptyConfig } from '../src/console/config.js';

const SECRET = 'test-secret-test-secret-test-secret';
const TOKEN = 'test-admin-token-0123456789abcdef0123456789';
let mock, idp;
const servers = [], dirs = [];
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const listen = async (server, port = 0, host) => { await new Promise(r => server.listen(port, host, r)); servers.push(server); return server.address().port; };
const cookieOf = r => r.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');

before(async () => {
  mock = await startMockMgmtPlane();
  idp = await startStubIdp();
});
after(async () => {
  for (const s of servers) await new Promise(r => s.close(r));
  await idp.close();
  await mock.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// A user portal on a free port, served under /portal.
async function portalAt(env) {
  const port = await freePort();
  const at = `http://localhost:${port}/portal`;
  const server = createApp({ ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, PUBLIC_URL: at, ...env });
  await listen(server, port);
  return { at, origin: `http://localhost:${port}` };
}

test('basePathOf and portalAddress: an origin with an optional plain path, never a path read two ways', () => {
  assert.equal(basePathOf('https://portal.example.com'), '');
  assert.equal(basePathOf('https://portal.example.com/'), '');
  assert.equal(basePathOf('https://tools.example.com/portal/'), '/portal');
  assert.equal(basePathOf('https://tools.example.com/a/b-c_d.e~f'), '/a/b-c_d.e~f');
  for (const bad of ['https://x.example.com/a%20b', 'https://x.example.com/a//b', 'https://x.example.com/a/b%2Fc', 'not a url']) assert.equal(basePathOf(bad), null, bad);
  assert.equal(portalAddress('https://tools.example.com/portal/', 'Address', 'https://portal.example.com'), 'https://tools.example.com/portal');
  assert.equal(portalAddress('https://portal.example.com/', 'Address', 'https://portal.example.com'), 'https://portal.example.com');
  assert.throws(() => portalAddress('https://tools.example.com/portal?x=1', 'Address', 'https://portal.example.com'), /\? or #/);
  assert.throws(() => portalAddress('https://tools.example.com/portal#x', 'Address', 'https://portal.example.com'), /\? or #/);
  assert.throws(() => portalAddress('https://tools.example.com/a%20b', 'Address', 'https://portal.example.com'), /letters, digits/);
});

test('user portal: PUBLIC_URL with a ? or # part, or a path read two ways, does not start', () => {
  const env = { ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', SESSION_SECRET: SECRET, DEV_LOGIN_EMAIL: 'sarah.chen@example.com' };
  for (const bad of ['http://localhost:3000/portal?x=1', 'http://localhost:3000/portal#x', 'http://localhost:3000/a%20b']) {
    assert.throws(() => createApp({ ...env, PUBLIC_URL: bad }), /PUBLIC_URL/, bad);
  }
});

test('user portal under /portal: routes, redirects and cookies stay under the path', async () => {
  const { at, origin } = await portalAt({ DEV_LOGIN_EMAIL: 'sarah.chen@example.com' });
  // The path alone goes to its page, keeping the query; nothing outside the path is served, but /healthz is.
  let r = await fetch(`${origin}/portal?auth=expired`, { redirect: 'manual' });
  assert.equal(r.status, 301);
  assert.equal(r.headers.get('location'), '/portal/?auth=expired');
  for (const p of ['/', '/api/me', '/auth/login', '/portalx/', '/vendor/react@18.3.1.js']) assert.equal((await fetch(origin + p, { redirect: 'manual' })).status, 404, p);
  for (const p of ['/healthz', '/portal/healthz']) assert.equal((await (await fetch(origin + p)).json()).app, 'user-portal', p);
  assert.equal((await fetch(`${at}/vendor/react@18.3.1.js`)).status, 200);
  assert.equal((await fetch(`${at}/`)).status, 200);

  // Sign-in comes back to the page under the path, with a session cookie only that path gets.
  r = await fetch(`${at}/auth/login`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/portal/');
  assert.match(r.headers.get('set-cookie'), /^sid=[^;]+; Path=\/portal; HttpOnly/);
  const cookie = cookieOf(r);
  r = await fetch(`${at}/api/me`, { headers: { cookie } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).user.email, 'sarah.chen@example.com');
  // Another app on the host with a sid of its own at Path=/: the browser sends the portal's (longer path) first.
  r = await fetch(`${at}/api/me`, { headers: { cookie: `${cookie}; sid=another-apps-session` } });
  assert.equal(r.status, 200, 'the portal\'s own sid wins over a sid at the root of the host');

  // Sign-out lands on the page under the path and clears the cookie there.
  r = await fetch(`${at}/auth/logout`, { method: 'POST', headers: { cookie, origin }, redirect: 'manual' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/portal/?auth=signed_out');
  assert.match(r.headers.get('set-cookie'), /^sid=; Path=\/portal;/);
  assert.equal((await fetch(`${at}/auth/logout`, { redirect: 'manual' })).headers.get('location'), '/portal/');
});

test('user portal under /portal: SSO sends people back to the path, and the sign-in finishes there', async () => {
  const { at } = await portalAt({ OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: idp.clientId, OIDC_CLIENT_SECRET: idp.clientSecret });
  let r = await fetch(`${at}/auth/login`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const to = new URL(r.headers.get('location'));
  assert.equal(to.searchParams.get('redirect_uri'), `${at}/auth/callback`);
  assert.match(r.headers.get('set-cookie'), /^oidc_[^=]+=[^;]+; Path=\/portal; HttpOnly/);
  const tx = cookieOf(r);
  r = await fetch(to, { redirect: 'manual' });   // the stub provider signs in at once and sends the browser back
  const back = new URL(r.headers.get('location'));
  assert.equal(back.pathname, '/portal/auth/callback');
  r = await fetch(back, { headers: { cookie: tx }, redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/portal/');
  assert.ok(r.headers.getSetCookie().some(c => /^sid=[^;]+; Path=\/portal;/.test(c)));
  // A failed sign-in tells the page under the path why.
  r = await fetch(`${at}/auth/callback?state=nope&code=x`, { redirect: 'manual' });
  assert.match(r.headers.get('location'), /^\/portal\/\?auth=/);
});

test('admin console under --base-path: pages and API under the path, the root answers 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-base-'));
  dirs.push(dir);
  assert.throws(() => createAdminConsole({ configPath: path.join(dir, 'c.json'), token: TOKEN, basePath: 'portal' }), /base path/);
  assert.throws(() => createAdminConsole({ configPath: path.join(dir, 'c.json'), token: TOKEN, basePath: '/a b' }), /base path/);
  const server = createAdminConsole({ configPath: path.join(dir, 'config.json'), token: TOKEN, basePath: '/portal/admin/', docsBase: 'https://docs.example.com/' });
  const origin = `http://127.0.0.1:${await listen(server, 0, '127.0.0.1')}`;
  const at = `${origin}/portal/admin`;

  let r = await fetch(at, { redirect: 'manual' });
  assert.equal(r.status, 301);
  assert.equal(r.headers.get('location'), '/portal/admin/');
  for (const p of ['/', '/setup', '/api/setup', '/portal/']) assert.equal((await fetch(origin + p, { redirect: 'manual' })).status, 404, p);
  const notFound = await (await fetch(`${origin}/`)).text();
  assert.match(notFound, /href="\/portal\/admin\/"/);
  assert.match(await (await fetch(`${at}/no/such/page`)).text(), /href="\/portal\/admin\/"/);
  assert.equal((await (await fetch(`${origin}/healthz`)).json()).app, 'admin-console');
  for (const p of ['/', '/setup', '/vendor/react@18.3.1.js']) assert.equal((await fetch(at + p)).status, 200, p);

  r = await fetch(`${at}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ code: TOKEN }) });
  const { session } = await r.json();
  assert.ok(session);
  r = await fetch(`${at}/api/setup`, { headers: { authorization: `Bearer ${session}` } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).setupDone, false);
});

test('Kubernetes files serve the portal at its path', () => {
  const c = emptyConfig();
  Object.assign(c.scm, { clientId: 'portal@1000000001.iam.panserviceaccount.com', clientSecret: 'scm-secret', tsgId: '1000000001' });
  Object.assign(c.gateway, { url: 'https://gateway.example.com/v1' });
  Object.assign(c.sso, { issuer: 'https://login.example.com', clientId: 'portal-app', clientSecret: 'sso-secret' });
  const yaml = over => { Object.assign(c.portal, { sessionSecret: 's'.repeat(64), ...over }); return deployFiles(c, 'kubernetes').files[0].content; };
  assert.match(yaml({ publicUrl: 'https://tools.example.com/portal' }), /- path: \/portal\n\s+pathType: Prefix/);
  assert.match(yaml({ publicUrl: 'https://tools.example.com/portal' }), /PUBLIC_URL[\s\S]{0,40}https:\/\/tools\.example\.com\/portal/);
  assert.match(yaml({ publicUrl: 'https://portal.example.com' }), /- path: \/\n\s+pathType: Prefix/);
});

test('the pages reach their own app only by relative addresses, so they work under any path', () => {
  const dirPublic = new URL('../src/ui/', import.meta.url);
  for (const name of fs.readdirSync(dirPublic).filter(n => /\.(html|jsx|css)$/.test(n))) {
    const text = fs.readFileSync(new URL(name, dirPublic), 'utf8');
    // A quote, backtick or url( straight before a slash and a letter, # or ?: an absolute path. And going to '/'.
    const absolute = [...text.matchAll(/(?:["'`]|url\()\/(?=[A-Za-z#?])[^"'`)\s]{0,40}/g), ...text.matchAll(/location(?:\.href)?\s*=\s*["'`]\/["'`]/g)]
      .map(m => m[0]);
    assert.deepEqual(absolute, [], `${name} has absolute paths`);
  }
});
