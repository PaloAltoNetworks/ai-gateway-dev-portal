// Sign-in, sessions and the portal's phase: every way a sign-in can end has one outcome, and every outcome
// but ok sends the browser back to /?auth=<outcome>, where the page says what happened.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { createApp, SIGN_IN_OUTCOMES, SIGN_IN_NOTICES, PORTAL_PHASES } from '../src/portal/server.js';
import { deployFiles, emptyConfig } from '../src/console/config.js';

const SECRET = 'signin-secret-signin-secret-signin!';
let mock, idp, issuer;
const servers = [];
// What the stand-in provider does next: its discovery answer, its token answer, and the ID token's claims.
const idpDoes = { discovery: 'ok', token: 'ok', claims: {} };
const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');

before(async () => {
  mock = await startMockMgmtPlane();
  idp = http.createServer((req, res) => {
    const send = (status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
    if (req.url.startsWith('/.well-known')) {
      if (idpDoes.discovery === '500') return send(503, { error: 'down' });
      if (idpDoes.discovery === 'html') return send(200, '<html>login</html>', 'text/html');
      return send(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` });
    }
    if (idpDoes.token === '500') return send(502, { error: 'bad gateway' });
    if (idpDoes.token === '400') return send(400, { error: 'invalid_grant' });
    if (idpDoes.token === 'garbage') return send(200, { id_token: 'not-a-jwt' });
    send(200, { id_token: `${enc({ alg: 'none' })}.${enc({ iss: issuer, aud: 'portal', exp: Math.floor(Date.now() / 1000) + 300, nonce: 'n', email: 'ana@example.com', ...idpDoes.claims })}.` });
  });
  await new Promise(r => idp.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${idp.address().port}`;
});
after(async () => {
  for (const s of [...servers, idp]) { s.closeAllConnections?.(); await new Promise(r => s.close(r)); }
  await mock.close();
});

async function portal(extra = {}) {
  const app = createApp({ ...mock.env, GATEWAY_URL: 'https://g', SESSION_SECRET: SECRET, PUBLIC_URL: 'http://localhost',
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: 's', ...extra });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  servers.push(app);
  return { app, at: `http://127.0.0.1:${app.address().port}` };
}
const signed = (typ, obj) => { const p = enc({ ...obj, typ }); return `${p}.${crypto.createHmac('sha256', SECRET).update(p).digest('base64url')}`; };
const tx = (state, extra = {}) => `oidc_${state.slice(0, 12)}=${signed('oidc', { state, nonce: 'n', verifier: 'v', exp: Date.now() + 600_000, ...extra })}`;
const STATE = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const reset = () => Object.assign(idpDoes, { discovery: 'ok', token: 'ok', claims: {} });

test('each callback ends in exactly one declared outcome, and only ok sets a session', async () => {
  const { at } = await portal();
  const back = (query, cookie) => fetch(`${at}/auth/callback?${query}`, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
  const where = r => r.headers.get('location');
  const seen = new Set();
  const expect = async (r, outcome) => {
    assert.equal(r.status, 302);
    assert.equal(where(r), outcome === 'ok' ? '/' : `/?auth=${outcome}`);
    assert.equal(/sid=[^;]/.test(r.headers.getSetCookie().join(';')), outcome === 'ok');
    seen.add(outcome);
  };
  const ok = `state=${STATE}&code=c`;
  try {
    await expect(await back(ok, tx(STATE)), 'ok');
    await expect(await back(`error=access_denied&state=${STATE}`, tx(STATE)), 'denied');
    await expect(await back(`error=server_error&state=${STATE}`, tx(STATE)), 'provider_error');
    await expect(await back(ok), 'tx_expired');   // no cookie
    await expect(await back(ok, tx(STATE, { exp: Date.now() - 1 })), 'tx_expired');
    await expect(await back(ok, `oidc_${STATE.slice(0, 12)}=${signed('oidc', { state: `${STATE.slice(0, 12)}other`, nonce: 'n', verifier: 'v', exp: Date.now() + 600_000 })}`), 'tx_expired');
    idpDoes.token = '500'; await expect(await back(ok, tx(STATE)), 'provider_unavailable');
    idpDoes.token = '400'; await expect(await back(ok, tx(STATE)), 'failed');
    idpDoes.token = 'garbage'; await expect(await back(ok, tx(STATE)), 'failed');
    idpDoes.token = 'ok';
    for (const claims of [{ nonce: 'other' }, { aud: 'someone-else' }, { iss: 'https://evil.example.com' }, { exp: undefined }, { exp: Math.floor(Date.now() / 1000) - 5 }]) {
      idpDoes.claims = claims;
      await expect(await back(ok, tx(STATE)), 'failed');
    }
    idpDoes.claims = { email_verified: false }; await expect(await back(ok, tx(STATE)), 'unverified_email');
    idpDoes.claims = { email: 'not-an-email' }; await expect(await back(ok, tx(STATE)), 'no_email');
    idpDoes.claims = { email_verified: 'false' }; await expect(await back(ok, tx(STATE)), 'unverified_email');
    // U+212A KELVIN SIGN lowercases to k, so diane.\u212Aowalski@ would become diane.kowalski@.
    idpDoes.claims = { email: 'diane.\u212Aowalski@example.com' }; await expect(await back(ok, tx(STATE)), 'bad_email');
  } finally { reset(); }
  assert.deepEqual([...seen].sort(), [...SIGN_IN_OUTCOMES].sort(), 'every declared outcome is reachable');
});

test('starting sign-in: a provider that is down or unusable says so on the page', async () => {
  const { at } = await portal();
  const begin = () => fetch(`${at}/auth/login`, { redirect: 'manual' });
  try {
    idpDoes.discovery = '500';
    assert.equal((await begin()).headers.get('location'), '/?auth=provider_unavailable');
    idpDoes.discovery = 'html';
    assert.equal((await begin()).headers.get('location'), '/?auth=provider_error');
  } finally { reset(); }
  const gone = await portal({ OIDC_ISSUER: 'http://127.0.0.1:9' });
  assert.equal((await fetch(`${gone.at}/auth/login`, { redirect: 'manual' })).headers.get('location'), '/?auth=provider_unavailable');
});

test('two tabs can sign in at once; each callback clears only its own cookie; at most 3 stay', async () => {
  const { at } = await portal();
  const begin = async (cookie = '') => {
    const r = await fetch(`${at}/auth/login`, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
    return { state: new URL(r.headers.get('location')).searchParams.get('state'), set: r.headers.getSetCookie() };
  };
  const a = await begin(), b = await begin();
  const jar = [...a.set, ...b.set].map(c => c.split(';')[0]);
  assert.equal(new Set(jar.map(c => c.split('=')[0])).size, 2);
  const mine = jar.find(c => c.startsWith(`oidc_${a.state.slice(0, 12)}=`));
  idpDoes.claims = { nonce: JSON.parse(Buffer.from(mine.split('=')[1].split('.')[0], 'base64url')).nonce };
  const cb = await fetch(`${at}/auth/callback?state=${a.state}&code=c`, { headers: { cookie: jar.join('; ') }, redirect: 'manual' });
  reset();
  assert.equal(cb.headers.get('location'), '/');
  const cleared = cb.headers.getSetCookie().filter(c => /Max-Age=0/.test(c)).map(c => c.split('=')[0]);
  assert.deepEqual(cleared, [`oidc_${a.state.slice(0, 12)}`]);
  // A fourth sign-in clears the oldest of three live ones.
  const old = [0, 1, 2].map(i => tx(`state${i}xxxxxxxxxxxxx${i}`, { exp: Date.now() + 100_000 * (i + 1) }));
  const fourth = await begin(old.join('; '));
  const gone = fourth.set.filter(c => /Max-Age=0/.test(c)).map(c => c.split('=')[0]);
  assert.deepEqual(gone, ['oidc_state0xxxxxx']);
});

test('sign out is a same-origin POST; a GET, which any site can send, signs no one out', async () => {
  const { at } = await portal({ PUBLIC_URL: 'http://localhost' });
  const post = origin => fetch(`${at}/auth/logout`, { method: 'POST', headers: { origin }, redirect: 'manual' });
  assert.equal((await post('https://evil.example.com')).status, 403);
  const r = await post('http://localhost');
  assert.deepEqual([r.status, r.headers.get('location')], [303, '/?auth=signed_out']);
  assert.match(r.headers.get('set-cookie'), /^sid=; .*Max-Age=0/);
  const g = await fetch(`${at}/auth/logout`, { redirect: 'manual' });
  assert.deepEqual([g.status, g.headers.get('location'), g.headers.get('set-cookie')], [302, '/', null]);
});

test('a 401 says why: no session, an invalid one, or one that expired', async () => {
  const { at } = await portal();
  const why = async cookie => (await (await fetch(`${at}/api/me`, { headers: cookie ? { cookie } : {} })).json());
  assert.deepEqual(await why(), { error: 'Sign in to continue', code: 'SIGNED_OUT', reason: 'absent' });
  assert.equal((await why('sid=garbage')).reason, 'invalid');
  assert.equal((await why(`sid=${signed('sid', { email: 'ana@example.com', exp: Date.now() - 1 })}`)).reason, 'expired');
  assert.equal((await why(`sid=${signed('oidc', { email: 'ana@example.com', exp: Date.now() + 60_000 })}`)).reason, 'invalid');
});

test('a sign-in nobody uses ends after SESSION_IDLE_MINUTES; one in use is renewed, at most once a minute', async () => {
  const { at } = await portal({ SESSION_IDLE_MINUTES: '30' });
  const me = cookie => fetch(`${at}/api/me`, { headers: { cookie } });
  const sid = seen => `sid=${signed('sid', { email: 'ana@example.com', iss: issuer, seen, exp: Date.now() + 3_600_000 })}`;
  const idle = await me(sid(Date.now() - 31 * 60_000));
  assert.deepEqual([idle.status, (await idle.json()).reason], [401, 'expired']);
  const used = await me(sid(Date.now() - 5 * 60_000));
  assert.equal(used.status, 200);
  const renewed = used.headers.get('set-cookie');
  assert.match(renewed, /^sid=[^;]+; .*Max-Age=(3[45]\d\d|3600)/, 'the renewed cookie keeps the sign-in\'s own end');
  const v = JSON.parse(Buffer.from(renewed.slice(4).split('.')[0], 'base64url'));
  assert.ok(Date.now() - v.seen < 5_000);
  assert.equal((await me(sid(Date.now() - 10_000))).headers.get('set-cookie'), null, 'not renewed twice a minute');
  assert.equal((await me(`sid=${signed('sid', { email: 'ana@example.com', iss: issuer, exp: Date.now() + 60_000 })}`)).status, 200, 'a cookie from before has no seen yet');
  const never = await portal({ SESSION_IDLE_MINUTES: '0' });
  assert.equal((await fetch(`${never.at}/api/me`, { headers: { cookie: sid(Date.now() - 86_400_000) } })).status, 200);
});

test('session lengths are checked at startup', async () => {
  for (const [k, v] of [['SESSION_HOURS', '169'], ['SESSION_HOURS', '-1'], ['SESSION_HOURS', 'soon'], ['SESSION_IDLE_MINUTES', '1441'], ['SESSION_IDLE_MINUTES', '2.5'], ['SESSION_IDLE_MINUTES', 'x']]) {
    await assert.rejects(portal({ [k]: v }), new RegExp(k), `${k}=${v}`);
  }
});

test('/healthz phase: warming until warm-up settles, misconfigured when the service account is refused', async () => {
  const health = async at => (await (await fetch(`${at}/healthz`)).json()).phase;
  const good = await portal({ DEV_LOGIN_EMAIL: 'ana@example.com', OIDC_ISSUER: '' });
  assert.equal(await health(good.at), 'ready');
  let release;
  mock.state.hold = new Promise(r => { release = r; });
  const warming = good.app.warm();
  assert.equal(await health(good.at), 'warming');
  mock.state.hold = null; release();
  await warming;
  assert.equal(await health(good.at), 'ready');

  const bad = await portal({ DEV_LOGIN_EMAIL: 'ana@example.com', OIDC_ISSUER: '', SCM_CLIENT_SECRET: 'wrong' });
  await bad.app.warm();
  const before = mock.state.tokenRequests;
  assert.equal(await health(bad.at), 'misconfigured');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(mock.state.tokenRequests - before, 1, 'one background mint, so the phase can recover');
  assert.equal(await health(bad.at), 'misconfigured');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(mock.state.tokenRequests - before, 1, 'not again within 30 s');
  assert.ok(PORTAL_PHASES.includes(await health(bad.at)));
});

test('the page shows the same sign-in sentences the server declares', () => {
  const page = fs.readFileSync(new URL('../src/ui/index.html', import.meta.url), 'utf8');
  const block = page.match(/const SIGN_IN_NOTICES = \{([\s\S]*?)\n\};/)[1];
  const fromPage = Object.fromEntries([...block.matchAll(/^\s*(\w+): '((?:[^'\\]|\\.)*)',?$/gm)].map(m => [m[1], m[2]]));
  assert.deepEqual(fromPage, { ...SIGN_IN_NOTICES });
  for (const o of SIGN_IN_OUTCOMES.filter(o => o !== 'ok')) assert.ok(SIGN_IN_NOTICES[o], o);
});

test('the Kubernetes Deployment waits 5 s in preStop, so a rollout drops no requests', () => {
  const cfg = emptyConfig();
  Object.assign(cfg.scm, { clientId: 'c', clientSecret: 's', tsgId: '1' });
  Object.assign(cfg.gateway, { url: 'https://gateway.example.com/v1' });
  const { files } = deployFiles(cfg, 'kubernetes');
  const yaml = files.map(f => f.content).join('\n');
  assert.match(yaml, /lifecycle:\n\s+preStop:\n\s+exec:\n\s+command: \["sleep", "5"\]/);
});
