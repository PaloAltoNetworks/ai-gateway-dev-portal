// Demo mode end to end against a real tenant and the real gateway, with Keycloak really running in Docker: the
// admin console starts the demo provider and sets it up, adds a member, signs the user portal in with it, turns
// JWT on, and AI Gateway takes the member's token (and refuses the outsider's). The user portal on this machine
// signs the member in through Keycloak's own form. At the end Remove turns JWT off, which leaves the
// organisation's signing keys as they were, and deletes the container. Prints no secrets, tokens or hostnames.
//
//   SCM_CREDS_FILE=<View Only> KEY_ADMIN_CREDS_FILE=<Superuser> GATEWAY_URL=https://<gateway>/v1 WORKSPACE=<name> \
//     MEMBER_EMAIL=<a member of that workspace> bun dev/e2e/demo.js
//
// Each creds file holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>".
// Needs Docker running. The first run downloads Keycloak (about 250 MB).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../../src/console/admin.js';
import { DEMO_CONTAINER, OUTSIDER } from '../../src/console/demo-idp.js';

const env = process.env;
for (const v of ['SCM_CREDS_FILE', 'KEY_ADMIN_CREDS_FILE', 'GATEWAY_URL', 'WORKSPACE', 'MEMBER_EMAIL']) if (!env[v]) { console.error(`Set ${v}.`); process.exit(2); }
const MEMBER = env.MEMBER_EMAIL.toLowerCase();
const creds = file => {
  const t = fs.readFileSync(file.replace(/^~(?=\/)/, os.homedir()), 'utf8');
  const clientId = t.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret = t.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
  return { clientId, clientSecret, tsgId: clientId?.match(/@(\d+)\./)?.[1] };
};
const viewOnly = creds(env.SCM_CREDS_FILE), superuser = creds(env.KEY_ADMIN_CREDS_FILE);
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const wait = ms => new Promise(r => setTimeout(r, ms));
const claimsOf = t => JSON.parse(Buffer.from(t.split('.')[1], 'base64url'));

/* ── The admin console, in this process, on a throwaway config ── */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-demo-'));
fs.chmodSync(dir, 0o700);
const port = 4192, code = crypto.randomBytes(32).toString('base64url');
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
  const follow = async (url, portal) => {
    let res = await go(url), at = url;
    for (let i = 0; i < 10 && res.status === 302; i++) {
      at = new URL(res.headers.get('location'), at).href;
      if (at.startsWith(portal) && !new URL(at).pathname.startsWith('/auth/')) return { res, at };
      res = await go(at);
    }
    return { res, at };
  };
  return { go, follow };
}
// Signs in to the user portal through Keycloak's login form, as a person would.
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
    return { error: `Keycloak did not sign them in (${res.status}${why ? `: ${why.trim()}` : ''})` };
  }
  ({ at } = await b.follow(new URL(res.headers.get('location'), action).href, portal));
  const get = async p => { const r = await b.go(portal + p); return { status: r.status, body: await r.json().catch(() => null) }; };
  const token = async () => {
    const { at: landed } = await b.follow(`${portal}/auth/token`, portal);
    const outcome = new URL(landed).searchParams.get('token');
    if (outcome !== 'ready') return { outcome };
    const r = await b.go(`${portal}/api/token`, { method: 'POST', headers: { origin: portal, 'sec-fetch-site': 'same-origin' } });
    return { outcome, status: r.status, ...(await r.json()) };
  };
  return { landed: at, get, token };
}
const said = async r => {
  const t = await r.text().catch(() => ''), j = (() => { try { return JSON.parse(t); } catch { return null; } })();
  return String(j?.error?.message || j?.message || t).replace(/^\S+ Error:\s*/, '').replace(/\s+/g, ' ').slice(0, 160);
};

let started = false;
try {
  /* ── Setup: service account, gateway, key admin. No sign-in: the demo provider is the first. ── */
  for (const [p, b] of [['/api/setup/scm', viewOnly], ['/api/setup/gateway', { url: env.GATEWAY_URL, portalName: 'AI User Portal' }],
    ['/api/setup/keyadmin', superuser], ['/api/setup/done', {}]]) {
    const r = await api('POST', p, b);
    check(`Setup: ${p.split('/').pop()}`, r.body?.ok, r.body?.error);
    if (!r.body?.ok) throw new Error('setup failed');
  }
  const ws = (await api('POST', '/api/setup/scm', viewOnly)).body.workspaces.find(w => w.name === env.WORKSPACE);
  check(`Workspace "${env.WORKSPACE}" is reachable`, !!ws);
  const jwtBefore = await api('GET', '/api/keys/jwt');
  check('Keys: JWT is off', jwtBefore.body?.enabled === false, jwtBefore.body?.error);

  /* ── Start: Docker, Keycloak, the realm ── */
  let s = (await api('GET', '/api/demo')).body;
  check('Demo: Docker is running, no demo container yet', s.docker === 'ok' && s.container === 'missing', `docker ${s.docker}, container ${s.container}`);
  const t0 = Date.now();
  const st = await api('POST', '/api/demo/start', {});
  started = st.status === 200;
  let last = null;
  for (let i = 0; i < 1200; i++) {
    s = (await api('GET', '/api/demo')).body;
    if (s.phase !== last) { if (s.phase) console.log(`      ${s.phase}…`); last = s.phase; }
    if (!s.phase) break;
    await wait(500);
  }
  check('Demo: Keycloak runs and is set up', s.running && !s.error, s.error || (!started && `start: ${st.status} ${st.body?.error}`) || `${Math.round((Date.now() - t0) / 1000)} s, container ${s.container}`);
  if (!s.running) throw new Error('the demo provider did not start');
  check('Demo: the issuer is on 127.0.0.1', /^http:\/\/127\.0\.0\.1:81\d\d\/realms\/ai-user-portal-demo$/.test(s.issuer), s.issuer);
  const inspect = Bun.spawnSync(['docker', 'inspect', '-f', '{{json .HostConfig.PortBindings}} {{index .Config.Labels "ai-user-portal"}}', DEMO_CONTAINER]).stdout.toString();
  check('Docker: the container listens on 127.0.0.1 only, with its label', /"HostIp":"127\.0\.0\.1"/.test(inspect) && !/"HostIp":""/.test(inspect) && inspect.trim().endsWith('demo-idp'));
  const ps = Bun.spawnSync(['ps', '-axww', '-o', 'command']).stdout.toString();
  check('The Keycloak admin password is in no process\'s command line', !ps.includes(s.admin.password));

  /* ── People ── */
  const sugg = (await api('GET', '/api/demo/suggestions')).body;
  check('People: the member is offered from the workspaces', sugg.emails?.some(e => e.email === MEMBER), `${sugg.emails?.length ?? 0} offered`);
  s = (await api('POST', '/api/demo/people', { emails: [MEMBER] })).body;
  const member = s.people?.find(p => p.email === MEMBER), outsider = s.people?.find(p => p.email === OUTSIDER);
  check('People: the member and the outsider, each with a password', !!(member?.password && outsider?.password));

  /* ── A token before JWT ── */
  let tok = (await api('POST', '/api/demo/token', { email: MEMBER })).body;
  const c = tok.token ? claimsOf(tok.token) : {};
  check('Token (before JWT): Keycloak adds organisation_id, email_id and completions.write', c.email_id === MEMBER && !!c.organisation_id && String(c.scope).split(' ').includes('completions.write') && tok.missing?.length === 0, tok.error || (tok.missing || []).join(' '));
  check('Token (before JWT): AI Gateway does not know the key yet', tok.gateway?.code === 'unknown_key', tok.gateway?.text);

  /* ── Sign-in and JWT ── */
  s = (await api('POST', '/api/demo/sign-in', { use: true })).body;
  check('Use for sign-in: the user portal signs in with the demo provider', s.signIn === true && s.before === null, s.error);
  const on = await api('POST', '/api/demo/jwt', { enabled: true });
  check('JWT on: the demo provider\'s keys are in AI Gateway', on.body?.jwt?.on === true, on.body?.error);
  const keys = (await api('GET', '/api/keys/jwt')).body;
  check('Keys: JWT is on with the demo issuer, nothing missing', keys.enabled && keys.issuer === s.issuer && !keys.missing?.length && keys.forPeople, keys.error || keys.gatewayError);

  /* ── AI Gateway with its tokens ── */
  let ok = false;
  for (let i = 0; i < 12 && !ok; i++) {   // a key AI Gateway got a moment ago may not be in use yet
    tok = (await api('POST', '/api/demo/token', { email: MEMBER })).body;
    ok = tok.gateway?.ok === true;
    if (!ok) await wait(5000);
  }
  check('Token: AI Gateway accepts the member\'s', ok, tok.gateway?.text);
  const out = (await api('POST', '/api/demo/token', { email: OUTSIDER })).body;
  check('Token: AI Gateway refuses the outsider, who is in no workspace', out.gateway?.code === 'workspace' && out.gateway?.expected === true, out.gateway?.text);

  /* ── The user portal on this machine, signing in through Keycloak's form ── */
  const local = await api('POST', '/api/deploy/local', { action: 'start' });
  const PORTAL = local.body?.url;
  check('User portal started on this machine', !!PORTAL, local.body?.error);
  if (!PORTAL) throw new Error('no local portal');
  const me = await signIn(PORTAL, MEMBER, member.password);
  if (me.error) throw new Error(me.error);
  const meApi = await me.get('/api/me');
  const mine = meApi.body?.workspaces?.find(w => w.id === ws.id);
  check('The member signs in through the demo provider and sees the workspace', !!mine && meApi.body.config.jwt === true, `api/me ${meApi.status}`);
  const pt = await me.token();
  check('Get a token in the user portal: AI Gateway accepts it', pt.status === 200 && pt.gateway?.ok === true && !pt.missing?.length, pt.gateway?.text || `outcome ${pt.outcome}`);
  const m = await fetch(`${env.GATEWAY_URL}/models`, { headers: { authorization: `Bearer ${pt.token}`, 'x-portkey-workspace': mine.slug } });
  check('AI Gateway lists models with that token', m.status === 200, m.status === 200 ? '' : `${m.status} ${await said(m)}`);
  const wrong = await signIn(PORTAL, MEMBER, 'not-the-password');
  check('A wrong password is refused at Keycloak\'s form', !!wrong.error, wrong.error);
  const ev = (await api('GET', '/api/demo/events')).body;
  const types = new Set((ev.events || []).map(e => e.type));
  check('Sign-ins: the demo provider saw the sign-in, the code exchange and the wrong password', types.has('LOGIN') && types.has('CODE_TO_TOKEN') && ev.events.some(e => e.type === 'LOGIN_ERROR'), [...types].join(', '));
  await api('POST', '/api/deploy/local', { action: 'stop' });
} catch (err) {
  check('Run finished', false, err.message);
} finally {
  if (started) {
    const rm = await api('POST', '/api/demo/remove', {});
    check('Remove: JWT off, sign-in cleared, container deleted', rm.status === 200 && !rm.body?.notes?.length && rm.body?.container === 'missing', rm.body?.error || (rm.body?.notes || []).join(' '));
    const keys = (await api('GET', '/api/keys/jwt')).body;
    check('Keys: JWT is off again', keys.enabled === false, keys.error);
    const gone = Bun.spawnSync(['docker', 'inspect', DEMO_CONTAINER]).exitCode !== 0;
    check('Docker: no demo container left', gone);
  }
  consoleServer.close();
  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
