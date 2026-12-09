// The user portal: a backend-for-frontend over the Prisma AIRS AI Gateway management APIs, for
// everyone who signs in. They see only the workspaces they are a member of. It is read-only: their
// usage, their own API keys, the catalog. It runs on the customer's infrastructure, configured by
// environment variables that the admin console (admin.js) generates.
//
// People sign in with the customer's own SSO (any OIDC IdP); SCM has no per-user roles. Everything
// that talks to SCM lives in gateway.js: one service-account token, GET-only management calls.
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import pkg from './package.json' with { type: 'json' };
import { createGateway, gatewayConfigFromEnv, HttpError, isLoopback } from './gateway.js';
import { checkDeliveryKey, deliveryFingerprint, openSealed, sealId, serviceSeal } from './seal.js';
import { createRevealLog } from './reveals.js';
// Text imports put the UI inside the compiled binary, so the binary needs no files beside it.
// The styles (app.css) and the shared building blocks (shared.jsx) are inlined into the page at startup.
import userHtml from './public/index.html' with { type: 'text' };
import appCss from './public/app.css' with { type: 'text' };
import sharedJsx from './public/shared.jsx' with { type: 'text' };

/* ── Pages: JSX compiled once at startup, a fresh CSP nonce per response ── */
// The pages are written as <script type="text/babel"> for readability. Compiling them here with Bun's
// transpiler (classic runtime: React.createElement, React.Fragment) means the browser needs no Babel
// download and no eval. Every inline script gets the response's nonce, so the CSP allows no other.
const jsx = new Bun.Transpiler({ loader: 'jsx', target: 'browser',
  tsconfig: { compilerOptions: { jsx: 'react', jsxFactory: 'React.createElement', jsxFragmentFactory: 'React.Fragment' } } });
const js = new Bun.Transpiler({ loader: 'js' });
const NONCE = '\u0000nonce\u0000';   // cannot occur in a page; split on it once, joined with the nonce per response

// Returns render(nonce) -> HTML. Throws at startup if a page script would need a module import.
export function compilePage(html, name = 'page') {
  const out = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>[ \t]*\n?/gi, (tag, attrs, body) => {
    if (/\bsrc\s*=/i.test(attrs)) return /\bsrc\s*=\s*["'][^"']*babel[^"']*["']/i.test(attrs) ? '' : tag;
    const type = attrs.match(/\btype\s*=\s*["']([^"']*)["']/i)?.[1].toLowerCase() || '';
    if (type === 'text/babel' || type === 'text/jsx') {
      // The transpiler turns '<\/script>' back into '</script>', which would end the script early.
      let code;
      try { code = jsx.transformSync(body).replace(/<\/(script)/gi, '<\\/$1'); } catch (err) {
        throw new Error(`${name} does not compile: ${String(err.message || err).split('\n')[0]}`);
      }
      if (js.scan(code).imports.length) throw new Error(`${name} compiled to code with import statements`);
      return `<script${NONCE}>\n${code}</script>\n`;
    }
    if (!type || type === 'text/javascript' || type === 'module') return `<script${attrs}${NONCE}>${body}</script>\n`;
    return tag;   // data blocks (application/json and the like) are not run
  });
  const parts = out.split(NONCE);
  return nonce => parts.join(` nonce="${nonce}"`);
}
export const newNonce = () => crypto.randomBytes(18).toString('base64');

const USER_HTML = userHtml.replace('/* @app-css */', () => appCss).replace('/* @shared */', () => sharedJsx);
const USER_PAGE = compilePage(USER_HTML, 'public/index.html');
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// The portal name goes in the served <title>, so the sign-in screen and the first tab title carry it.
const userPageNamed = name => (name === 'AI User Portal' ? USER_PAGE
  : compilePage(USER_HTML.replace('<title>AI User Portal</title>', () => `<title>${escapeHtml(name)}</title>`), 'public/index.html'));
const userCsp = nonce => ["default-src 'self'", `script-src 'self' 'nonce-${nonce}' https://cdn.jsdelivr.net`,
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com data:',
  "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'"].join('; ');

/** How a sign-in ends. Every outcome but ok redirects to /?auth=<outcome>; the page shows SIGN_IN_NOTICES[outcome]. */
export const SIGN_IN_OUTCOMES = Object.freeze(['ok', 'denied', 'provider_error', 'tx_expired', 'provider_unavailable', 'failed', 'unverified_email', 'no_email']);
/** The sentences the sign-in screen shows for each ?auth= value (public/index.html keeps the same list). */
export const SIGN_IN_NOTICES = Object.freeze({
  signed_out: 'You signed out of {name}. Your company account may still be signed in on this browser.',
  expired: 'Your session ended. Sign in again.',
  denied: 'Your company account is not allowed to use this portal. Ask your admin for access.',
  provider_error: 'Your sign-in provider returned an error. Try again. If it happens again, tell your admin.',
  tx_expired: 'Sign-in took too long or started in another tab. Sign in again.',
  provider_unavailable: 'Your sign-in provider did not answer. Try again in a minute.',
  failed: 'Sign-in could not finish. Try again. If it happens again, tell your admin.',
  unverified_email: 'Your sign-in provider says your email address is not verified. Ask your admin.',
  no_email: 'Your account has no email address, which the portal needs. Ask your admin.',
});
export const PORTAL_PHASES = Object.freeze(['warming', 'ready', 'misconfigured']);
class SignInFailed extends Error { constructor(outcome, reason) { super(reason); this.outcome = outcome; } }
const signInFail = (outcome, reason) => {
  if (!SIGN_IN_OUTCOMES.includes(outcome) || outcome === 'ok') throw new Error(`not a sign-in failure: ${outcome}`);
  throw new SignInFailed(outcome, reason);
};

// opts.kube: a stand-in for the Kubernetes API, for tests of REVEAL_STORE=kubernetes.
export function createApp(env = process.env, opts = {}) {
  const port = Number(env.PORT) || 3000;
  const trim = u => (u || '').replace(/\/$/, '');
  const gw = createGateway(gatewayConfigFromEnv(env));
  const { cached } = gw;
  const cfg = {
    publicUrl: trim(env.PUBLIC_URL || `http://localhost:${port}`),
    sessionSecret: env.SESSION_SECRET || '',
    sessionHours: Number(env.SESSION_HOURS) || 8,
    oidc: {
      issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET,
      emailClaim: env.OIDC_EMAIL_CLAIM || 'email', scopes: env.OIDC_SCOPES || 'openid email profile',
    },
    devEmail: env.DEV_LOGIN_EMAIL?.toLowerCase(),
    // What the browser code is told.
    userUi: {
      portalName: env.PORTAL_NAME || 'AI User Portal',
      gatewayUrl: trim(env.GATEWAY_URL),
      docsUrl: env.DOCS_URL || null,
      // Whether the admin hands service keys to people (SERVICE_KEY_METADATA), so the page lists them.
      serviceKeys: gw.serviceKeySettings.metadataKeys.length > 0,
    },
  };
  const userPage = userPageNamed(cfg.userUi.portalName);
  for (const v of ['SCM_CLIENT_ID', 'SCM_CLIENT_SECRET', 'SCM_TSG_ID', 'GATEWAY_URL']) if (!env[v]) throw new Error(`${v} is required`);
  if (cfg.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  if (cfg.devEmail && env.NODE_ENV === 'production') throw new Error('DEV_LOGIN_EMAIL is not allowed in production');
  // Dev sign-in lets anyone in as DEV_LOGIN_EMAIL, so it works only for a portal on this machine.
  if (cfg.devEmail && !isLoopback(cfg.publicUrl)) throw new Error('DEV_LOGIN_EMAIL works only when PUBLIC_URL is a localhost address');
  if (!cfg.devEmail && !(cfg.oidc.issuer && cfg.oidc.clientId && cfg.oidc.clientSecret)) {
    throw new Error('Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET (or DEV_LOGIN_EMAIL for local dev)');
  }
  // Opens the key values the admin console seals for each person (seal.js). Unset: new keys wait for it.
  const deliveryKey = env.KEY_DELIVERY_KEY ? checkDeliveryKey(env.KEY_DELIVERY_KEY) : null;
  const delivery = deliveryKey ? deliveryFingerprint(deliveryKey) : null;
  // Where the portal remembers which key values it has shown, so each is shown once (reveals.js). Null: a
  // production portal with nowhere to remember, which shows no values.
  const reveals = createRevealLog(env, { kube: opts.kube });
  let revealsOk = !!reveals;   // false after warm() finds the store unusable, until a claim succeeds
  const secureCookie = /^https:\/\//i.test(cfg.publicUrl);
  const redirectUri = `${cfg.publicUrl}/auth/callback`;

  /* ── Signed cookies (stateless, so any replica can serve any request) ── */
  const hmac = p => crypto.createHmac('sha256', cfg.sessionSecret).update(p).digest('base64url');
  // Each cookie carries its purpose, so the sign-in state cookie can never stand in for a session.
  const sign = (typ, obj) => { const p = Buffer.from(JSON.stringify({ ...obj, typ })).toString('base64url'); return `${p}.${hmac(p)}`; };
  // A signed cookie is absent, invalid (bad signature, another purpose, unreadable), expired or active.
  const readSigned = (typ, v) => {
    if (!v) return { state: 'absent' };
    const [p, s] = v.split('.');
    // Compare bytes, not characters: a non-ASCII signature of the right length would make timingSafeEqual throw.
    const got = Buffer.from(s || ''), want = Buffer.from(hmac(p || ''));
    if (!s || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { state: 'invalid' };
    let obj; try { obj = JSON.parse(Buffer.from(p, 'base64url')); } catch { return { state: 'invalid' }; }
    if (obj?.typ !== typ) return { state: 'invalid' };
    return obj.exp > Date.now() ? { state: 'active', value: obj } : { state: 'expired' };
  };
  const unsign = (typ, v) => { const r = readSigned(typ, v); return r.state === 'active' ? r.value : null; };
  const cookies = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean)
    .map(c => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
  const setCookie = (res, name, value, maxAgeSec) => res.appendHeader('Set-Cookie',
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookie ? '; Secure' : ''}`);

  /* ── Identity: SSO session → the workspaces the person is a member of, with their user ID in each ── */
  // Nobody sees a workspace they are not a member of (gw.membership). One workspace Strata Cloud Manager will
  // not answer for must not take the others down with it; but if it answered for none and found nothing,
  // the portal cannot say the person is in no workspace, so it says it could not check.
  const loadUser = session => cached(`user:${session.email}`, 60_000, async () => {
    const all = await gw.allWorkspaces();
    const settled = await Promise.allSettled(all.map(async w => {
      const d = await gw.wsDetail(w.id);
      const id = await gw.membership(d, session.email);
      return id ? { id: w.id, name: w.name, slug: d.slug, gatewayUserId: id } : null;
    }));
    settled.forEach((r, i) => { if (r.status === 'rejected') console.error(`workspace ${all[i].id} skipped: ${r.reason?.message}`); });
    const workspaces = settled.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
    const unknown = settled.filter(r => r.status === 'rejected').length;
    if (!workspaces.length && unknown) throw new HttpError(502, 'Could not check which workspaces you are in. Try again in a minute.', 'MEMBERSHIP_UNKNOWN');
    // Some workspaces could not say: show the ones that did, and ask again on the next request, not in a minute.
    if (unknown) gw.forget(`user:${session.email}`);
    return { email: session.email, name: session.name || session.email, workspaces };
  });

  /* ── OIDC login ── */
  // The provider must call itself exactly the issuer configured, and its endpoints must be on that origin over
  // HTTPS (or loopback, to test locally): a tampered discovery document cannot send the client secret elsewhere.
  const sameIssuer = (a, b) => String(a || '').replace(/\/$/, '') === String(b || '').replace(/\/$/, '');
  const onIssuerOrigin = u => { try { const x = new URL(u), i = new URL(cfg.oidc.issuer); return x.origin === i.origin && (x.protocol === 'https:' || isLoopback(u)); } catch { return false; } };
  const discovery = () => cached('oidc', 3_600_000, async () => {
    let r, d;
    try { r = await fetch(`${cfg.oidc.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { redirect: 'error', signal: AbortSignal.timeout(10_000) }); } catch (err) {
      signInFail('provider_unavailable', `discovery: ${err.name === 'TimeoutError' ? 'no answer in 10 s' : err.message}`);
    }
    if (r.status >= 500) signInFail('provider_unavailable', `discovery answered ${r.status}`);
    if (!r.ok) signInFail('provider_error', `discovery answered ${r.status}`);
    try { d = await r.json(); } catch { signInFail('provider_error', 'discovery document is not JSON'); }
    if (!sameIssuer(d?.issuer, cfg.oidc.issuer) || !onIssuerOrigin(d.token_endpoint) || !isUrl(d.authorization_endpoint)) {
      signInFail('provider_error', `discovery refused: issuer ${d?.issuer}, token endpoint ${d?.token_endpoint}`);
    }
    return d;
  });
  const txCookie = state => `oidc_${state.slice(0, 12)}`;
  const isUrl = v => { try { return /^https?:$/.test(new URL(v).protocol); } catch { return false; } };
  const startSession = (res, s) => setCookie(res, 'sid', sign('sid', { ...s, exp: Date.now() + cfg.sessionHours * 3_600_000 }), cfg.sessionHours * 3600);
  const redirect = (res, to) => { res.writeHead(302, { Location: String(to) }); res.end(); };
  const rand = () => crypto.randomBytes(32).toString('base64url');

  // After sign-in, always back to /: the portal has one page, so there is nothing to remember.
  async function login(req, res) {
    if (cfg.devEmail) { startSession(res, { email: cfg.devEmail }); return redirect(res, '/'); }
    const d = await discovery();
    const t = { state: rand(), nonce: rand(), verifier: rand(), exp: Date.now() + 600_000 };
    // One cookie per sign-in, so two tabs signing in at once do not undo each other. At most 3 stay: the oldest go.
    const jar = cookies(req);
    const live = Object.keys(jar).filter(k => k.startsWith('oidc_')).map(k => ({ k, exp: unsign('oidc', jar[k])?.exp ?? 0 })).sort((a, b) => b.exp - a.exp);
    for (const { k } of live.slice(2)) setCookie(res, k, '', 0);
    setCookie(res, txCookie(t.state), sign('oidc', t), 600);
    const u = new URL(d.authorization_endpoint);
    u.search = new URLSearchParams({
      response_type: 'code', client_id: cfg.oidc.clientId, redirect_uri: redirectUri, scope: cfg.oidc.scopes,
      state: t.state, nonce: t.nonce, code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(t.verifier).digest('base64url'),
    });
    redirect(res, u);
  }

  // Exactly one outcome per callback; only this sign-in's cookie is cleared.
  async function callback(req, res, url) {
    const state = url.searchParams.get('state') || '';
    const jar = cookies(req);
    // The legacy single `oidc` cookie still finishes a sign-in begun before this version.
    const own = /^[A-Za-z0-9_-]{12}/.test(state) && jar[txCookie(state)] ? txCookie(state) : 'oidc';
    setCookie(res, own, '', 0);
    const said = url.searchParams.get('error');
    if (said) signInFail(said === 'access_denied' ? 'denied' : 'provider_error', `provider said ${said.slice(0, 60)}`);
    const tx = readSigned('oidc', jar[own]);
    if (tx.state !== 'active') signInFail('tx_expired', tx.state === 'absent' ? 'no sign-in cookie for this state' : `sign-in cookie ${tx.state}`);
    const t = tx.value;
    if (state !== t.state) signInFail('tx_expired', 'state mismatch');
    const d = await discovery();
    let r;
    try {
      r = await fetch(d.token_endpoint, {
        method: 'POST', redirect: 'error', verbose: false, signal: AbortSignal.timeout(10_000),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(cfg.oidc.clientId)}:${encodeURIComponent(cfg.oidc.clientSecret)}`).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri, code_verifier: t.verifier }),
      });
    } catch (err) { signInFail('provider_unavailable', `token endpoint: ${err.name === 'TimeoutError' ? 'no answer in 10 s' : err.message}`); }
    if (r.status >= 500) signInFail('provider_unavailable', `token endpoint answered ${r.status}`);
    if (!r.ok) signInFail('failed', `token endpoint answered ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    // OIDC Core 3.1.3.7: an ID token fetched directly from the token endpoint over TLS
    // may rely on TLS instead of a signature check, so no JWKS handling is needed.
    let c;
    try { c = JSON.parse(Buffer.from(String((await r.json()).id_token).split('.')[1] || '', 'base64url')); } catch { c = null; }
    if (!c || typeof c !== 'object') signInFail('failed', 'id_token missing or not JSON');
    if (c.iss !== d.issuer) signInFail('failed', 'iss is not the issuer');
    if (![].concat(c.aud).includes(cfg.oidc.clientId)) signInFail('failed', 'aud is not this client');
    if (c.nonce !== t.nonce) signInFail('failed', 'nonce mismatch');
    if (!(Number(c.exp) * 1000 > Date.now())) signInFail('failed', 'exp missing or past');
    // The email decides whose keys and usage a person sees, so an address the IdP calls unverified is refused.
    // (=== false: Entra and other workforce IdPs leave email_verified out.)
    // Only the claim the admin chose (email by default) names a person: a username someone may pick for
    // themselves must not stand in for it.
    if (c.email_verified === false) signInFail('unverified_email', 'email_verified is false');
    const email = String(c[cfg.oidc.emailClaim] || '').toLowerCase();
    if (!email.includes('@')) signInFail('no_email', `no email in the ${cfg.oidc.emailClaim} claim`);
    startSession(res, { email, name: c.name || null });
    redirect(res, '/');
  }

  /* ── Phase: warming | ready | misconfigured ── */
  // warming: warm() has not settled. misconfigured: Strata Cloud Manager refused the service account (400, 401, 403).
  // While misconfigured, /healthz starts at most one background mint every 30 s, so the phase recovers without traffic.
  let warming = false, lastProbe = 0;
  const portalPhase = () => (warming ? 'warming' : [400, 401, 403].includes(gw.lastAuthStatus()) ? 'misconfigured' : 'ready');
  const healthPhase = () => {
    const phase = portalPhase();
    if (phase === 'misconfigured' && Date.now() - lastProbe >= 30_000) { lastProbe = Date.now(); gw.warmToken().catch(() => {}); }
    return phase;
  };

  /* ── HTTP ── */
  const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const page = (req, res) => {
    const nonce = newNonce(), headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache',
      'content-security-policy': userCsp(nonce), vary: 'accept-encoding' };
    let body = userPage(nonce);
    // The page carries the whole UI inline, so compress it for people far from the server.
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { body = zlib.gzipSync(body); headers['content-encoding'] = 'gzip'; }
    res.writeHead(200, headers);
    res.end(body);
  };
  // absent | invalid | expired | active, with the session when active.
  const sessionStatus = req => {
    const r = readSigned('sid', cookies(req).sid);
    if (r.state === 'active' && !(typeof r.value.email === 'string' && r.value.email.includes('@'))) return { state: 'invalid' };
    return r;
  };
  const match = (p, re) => { const x = p.match(re); try { return x && x.slice(1).map(decodeURIComponent); } catch { return null; } };

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    const url = new URL(req.url, cfg.publicUrl);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/') return page(req, res);
    // The admin console's deploy check reads app to tell this portal apart from anything else at the address.
    // delivery: which key it opens sealed key values with, so the console can tell the latest settings are deployed.
    // phase: warming | ready | misconfigured, so the deploy check can tell a portal still starting, or one
    // whose service account Strata Cloud Manager refuses, from one that works.
    // reveals: where it remembers the key values it has shown (file, kubernetes or memory), 'unavailable' when
    // that store cannot be used, or null when there is none, so no value can be shown.
    if (p === '/healthz') return json(res, 200, { ok: true, app: 'user-portal', version: pkg.version, phase: healthPhase(), delivery,
      reveals: reveals ? (revealsOk ? reveals.kind : 'unavailable') : null });
    if (p === '/auth/login' || p === '/auth/callback') {
      try { return await (p === '/auth/login' ? login(req, res) : callback(req, res, url)); } catch (err) {
        const outcome = err instanceof SignInFailed ? err.outcome : 'failed';
        if (!(err instanceof SignInFailed)) console.error(err);
        console.error(`sign-in outcome=${outcome} reason=${err.message}`);
        return redirect(res, `/?auth=${outcome}`);
      }
    }
    // POST from the page (same origin only). GET stays for pages loaded before this version.
    if (p === '/auth/logout') {
      if (req.method === 'POST' && req.headers.origin !== new URL(cfg.publicUrl).origin) return json(res, 403, { error: 'Sign out from the portal', code: 'CROSS_SITE' });
      setCookie(res, 'sid', '', 0);
      res.writeHead(req.method === 'POST' ? 303 : 302, { Location: '/?auth=signed_out' });
      return res.end();
    }
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });

    // The portal never changes anything in Strata Cloud Manager, so the API takes GET only, plus POST to show
    // a key's value: a user key once, a service key handed to the person as often as they need it. Nothing
    // else is left to forge cross-site.
    const reveal = req.method === 'POST' && match(p, /^\/api\/w\/([^/]+)\/(keys|service-keys)\/([A-Za-z0-9_-]{1,128})\/reveal$/);
    if (req.method !== 'GET' && !reveal) return json(res, 405, { error: 'The portal is read-only', code: 'READ_ONLY' });
    const status = sessionStatus(req);
    if (status.state !== 'active') return json(res, 401, { error: 'Sign in to continue', code: 'SIGNED_OUT', reason: status.state });
    const session = status.value;
    // A key value is shown only to the page itself, never to a request another site starts.
    if (reveal) {
      const site = req.headers['sec-fetch-site'];
      if (req.headers.origin !== new URL(cfg.publicUrl).origin || (site && site !== 'same-origin')) return json(res, 403, { error: 'Open this from the portal', code: 'CROSS_SITE' });
      return revealApi(res, session, ...reveal);
    }
    return userApi(res, p, session);
  }

  // One line per attempt to show a key value, so an operator can see who saw which key. Never the value.
  const audit = (event, fields) => console.log(JSON.stringify({ audit: event, t: new Date().toISOString(), ...fields }));

  /* The person's own workspaces, usage and keys. No admin data or flags. */
  async function userApi(res, p, session) {
    const m = p === '/api/me' ? null : match(p, /^\/api\/w\/([^/]+)\/(overview|keys|service-keys|catalog)$/);
    // A page loaded before 1.6.0 asks for a value with GET; it can be shown only once now, from a fresh page.
    if (/^\/api\/w\/[^/]+\/keys\/[^/]+\/secret$/.test(p)) return json(res, 409, { error: 'Reload the page to show this key.', code: 'RELOAD' });
    if (p !== '/api/me' && !m) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });   // before any management call
    const user = await loadUser(session);
    if (p === '/api/me') {
      return json(res, 200, {
        user: { name: user.name, email: user.email },
        workspaces: user.workspaces.map(w => ({ id: w.id, name: w.name, slug: w.slug })),
        config: cfg.userUi,
      });
    }
    const ws = user.workspaces.find(w => w.id === m[0]);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    if (m[1] === 'overview') return json(res, 200, await cached(`overview:${ws.id}:${user.email}`, 30_000, () => gw.overview(ws, user)));
    if (m[1] === 'keys') return json(res, 200, await ownKeys(ws));
    if (m[1] === 'service-keys') return json(res, 200, await handedKeys(ws, user));
    return json(res, 200, await gw.catalog(ws));
  }

  // The person's keys. sealed is true only while a key's value can still be shown: it is sealed for them, this
  // portal can open it, and it has not been shown yet.
  async function ownKeys(ws) {
    const keys = await gw.listKeys(ws, 'mine');
    let shown = null;
    if (deliveryKey && reveals && keys.some(k => k.sealId)) {
      shown = await reveals.shown().catch(err => { console.error(`Show key: could not read which keys were shown: ${err.message}`); return null; });
    }
    return keys.map(({ sealId: seal, ...k }) => ({ ...k, sealed: !!(seal && shown && !shown.has(`${ws.id}/${k.id}/${seal}`)) }));
  }

  // The service keys handed to this person: those whose owner label names their email, or an identifier the
  // admin maps to it. showable: its value is sealed for this portal, so Show key can open it.
  const ownsKey = (labels, email) => labels.some(l => l.emails.includes(email));
  async function handedKeys(ws, user) {
    const email = user.email.toLowerCase();
    return (await gw.labelledServiceKeys(ws)).filter(k => ownsKey(k.labels, email)).map(({ sealId: _s, sealed, user_id: _u, owner: _o, labels, ...k }) => ({
      ...k, labels: labels.map(({ key, value }) => ({ key, value })), showable: !!(deliveryKey && sealed),
    }));
  }

  async function revealApi(res, session, wsId, kind, keyId) {
    const user = await loadUser(session);
    const ws = user.workspaces.find(w => w.id === wsId);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    return kind === 'keys' ? revealKey(res, user, ws, keyId) : revealServiceKey(res, user, ws, keyId);
  }

  const noStore = (res, secret) => {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ secret }));
  };

  /* A service key handed to this person: its value, sealed in the key's description when the admin console
     rotated it. Shown as often as they need, like a shared secret in a vault; every showing is logged. */
  async function revealServiceKey(res, user, ws, keyId) {
    const log = (outcome, extra) => audit('servicekey.reveal', { outcome, actor: user.email, ws: ws.id, key_id: keyId, ...extra });
    if (tooManyReveals(user.email)) { log('rate_limited'); return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.', code: 'RATE_LIMITED' }); }
    const k = await gw.sealedServiceKey(ws, keyId);
    if (!k || !ownsKey(k.labels, user.email.toLowerCase())) { log('not_found'); return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' }); }
    if (!deliveryKey) {
      log('delivery_off');
      return json(res, 409, { error: 'This portal cannot show keys yet. Ask your admin to deploy its latest files.', code: 'DELIVERY_OFF' });
    }
    const secret = openSealed(k.description, deliveryKey, serviceSeal(ws.id, keyId));
    if (!secret) { log('not_sealed'); return json(res, 409, { error: 'This key cannot be shown here. Ask your admin to hand it off from the admin console.', code: 'NOT_SEALED' }); }
    log('ok', { labels: k.labels.map(l => `${l.key}=${l.value}`) });
    noStore(res, secret);
  }

  /* A key the admin console made or rotated for this person: its value, sealed in the key's description, shown once. */
  // Each try reads the workspace's keys fresh. A person opens a key now and then; 20 tries a minute is plenty.
  const tries = new Map();
  const tooManyReveals = who => {
    const t = Date.now(), recent = (tries.get(who) || []).filter(x => t - x < 60_000);
    if (tries.size > 10_000) tries.clear();
    tries.set(who, [...recent, t]);
    return recent.length >= 20;
  };
  async function revealKey(res, user, ws, keyId) {
    const log = (outcome, extra) => audit('key.reveal', { outcome, actor: user.email, ws: ws.id, key_id: keyId, ...extra });
    if (tooManyReveals(user.email)) { log('rate_limited'); return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.', code: 'RATE_LIMITED' }); }
    const own = await gw.ownSealedKey(ws, keyId);
    if (!own) { log('not_found'); return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' }); }
    if (!deliveryKey) {
      log('delivery_off');
      return json(res, 409, { error: 'This portal cannot show keys yet. Ask your admin to deploy its latest files.', code: 'DELIVERY_OFF' });
    }
    if (!reveals) {
      log('reveals_off');
      return json(res, 409, { error: 'This portal cannot show keys yet. Ask your admin to deploy its latest files.', code: 'REVEALS_OFF' });
    }
    const secret = openSealed(own.description, deliveryKey, { workspaceId: ws.id, userId: ws.gatewayUserId });
    if (!secret) { log('not_sealed'); return json(res, 409, { error: 'This key cannot be shown here. Ask your admin to rotate it.', code: 'NOT_SEALED' }); }
    // Recorded before the value leaves, so two tabs, devices or replicas cannot both show it. Entries for
    // sealed values no longer on any key in this workspace go at the same time.
    const id = `${ws.id}/${keyId}/${sealId(own.description)}`;
    const keep = e => !e.startsWith(`${ws.id}/`) || own.sealed.has(e.slice(ws.id.length + 1));
    let first;
    try { first = await reveals.claim(id, keep); } catch (err) {
      revealsOk = false;
      log('unrecorded', { reason: err.message });
      console.error(`Show key: could not record that a key was shown, so it was not shown: ${err.message}`);
      return json(res, 503, { error: 'Could not show the key right now. Try again in a minute.', code: 'REVEALS_UNAVAILABLE' });
    }
    revealsOk = true;
    if (!first) { log('already_shown'); return json(res, 410, { error: 'This key was already shown. If you did not keep it, ask your admin to rotate it.', code: 'ALREADY_SHOWN' }); }
    log('ok');
    noStore(res, secret);
  }

  const server = http.createServer((req, res) => handle(req, res).catch(err => {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) json(res, err.status || 500, err instanceof HttpError ? { error: err.message, code: err.code } : { error: 'Internal error', code: 'INTERNAL' });
  }));
  // Call after listen: mints the SCM token and loads every workspace, so the first person to sign in
  // does not wait on cold management calls. Never throws; a failure is logged and the first request retries.
  // When warm() settles, the phase leaves warming whatever the result, so a network blip does not hold it.
  server.warm = async () => {
    warming = true;
    // Show key needs its store; say at once in the log (and in /healthz) when it cannot be used.
    const checking = reveals?.check().then(() => { revealsOk = true; }, err => {
      revealsOk = false;
      console.error(`Show key is off until this is fixed: ${err.message}`);
    });
    try {
      await gw.warmToken();
      await Promise.allSettled([...(await gw.allWorkspaces()).map(w => gw.wsDetail(w.id)), ...(cfg.devEmail ? [] : [discovery()])]);
    } catch (err) { console.error(`Warm-up skipped: ${err.message}`); }
    await checking;
    warming = false;
    console.error(`portal phase=${portalPhase()}`);
  };
  return server;
}
