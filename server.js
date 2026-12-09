// The user portal: a backend-for-frontend over the Prisma AIRS AI Gateway management APIs, for
// everyone who signs in. Their IdP groups decide which workspaces they see. It is read-only: their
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
import { checkDeliveryKey, deliveryFingerprint, openSealed } from './seal.js';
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
const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

export function createApp(env = process.env) {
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
      groupsClaim: env.OIDC_GROUPS_CLAIM || 'groups', emailClaim: env.OIDC_EMAIL_CLAIM || 'email', scopes: env.OIDC_SCOPES || 'openid email profile',
    },
    workspaceGroups: gw.workspaceGroups,
    devEmail: env.DEV_LOGIN_EMAIL?.toLowerCase(),
    devGroups: list(env.DEV_LOGIN_GROUPS),
    // What the browser code is told.
    userUi: {
      portalName: env.PORTAL_NAME || 'AI User Portal',
      gatewayUrl: trim(env.GATEWAY_URL),
      docsUrl: env.DOCS_URL || null,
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
  const secureCookie = /^https:\/\//i.test(cfg.publicUrl);
  const redirectUri = `${cfg.publicUrl}/auth/callback`;

  /* ── Signed cookies (stateless, so any replica can serve any request) ── */
  const hmac = p => crypto.createHmac('sha256', cfg.sessionSecret).update(p).digest('base64url');
  // Each cookie carries its purpose, so the sign-in state cookie can never stand in for a session.
  const sign = (typ, obj) => { const p = Buffer.from(JSON.stringify({ ...obj, typ })).toString('base64url'); return `${p}.${hmac(p)}`; };
  const unsign = (typ, v) => {
    const [p, s] = (v || '').split('.');
    // Compare bytes, not characters: a non-ASCII signature of the right length would make timingSafeEqual throw.
    const got = Buffer.from(s || ''), want = Buffer.from(hmac(p || ''));
    if (!s || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    try { const obj = JSON.parse(Buffer.from(p, 'base64url')); return obj.typ === typ && obj.exp > Date.now() ? obj : null; } catch { return null; }
  };
  const cookies = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean)
    .map(c => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
  const setCookie = (res, name, value, maxAgeSec) => res.appendHeader('Set-Cookie',
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookie ? '; Secure' : ''}`);

  /* ── Identity: SSO session → workspaces (IdP groups) → the person's SCM user ID in each ── */
  const loadUser = session => cached(`user:${JSON.stringify([session.email, session.groups || []])}`, 60_000, async () => {
    const visible = (await gw.allWorkspaces()).filter(w => gw.allowed(w, session.groups || []));
    // One workspace the service account can list but not read must not take the others down with it.
    const settled = await Promise.allSettled(visible.map(async w => {
      const d = await gw.wsDetail(w.id);
      return { id: w.id, name: w.name, slug: d.slug, gatewayUserId: await gw.memberFor(d, session.email) };
    }));
    settled.forEach((r, i) => { if (r.status === 'rejected') console.error(`workspace ${visible[i].id} skipped: ${r.reason?.message}`); });
    const workspaces = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
    return { email: session.email, name: session.name || session.email, workspaces };
  });

  /* ── OIDC login ── */
  // The provider must call itself exactly the issuer configured, and its endpoints must be on that origin over
  // HTTPS (or loopback, to test locally): a tampered discovery document cannot send the client secret elsewhere.
  const sameIssuer = (a, b) => String(a || '').replace(/\/$/, '') === String(b || '').replace(/\/$/, '');
  const onIssuerOrigin = u => { try { const x = new URL(u), i = new URL(cfg.oidc.issuer); return x.origin === i.origin && (x.protocol === 'https:' || isLoopback(u)); } catch { return false; } };
  const discovery = () => cached('oidc', 3_600_000, async () => {
    const r = await fetch(`${cfg.oidc.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { redirect: 'error' });
    if (!r.ok) throw new HttpError(502, 'Your sign-in provider did not answer. Try again later.');
    const d = await r.json();
    if (!sameIssuer(d.issuer, cfg.oidc.issuer) || !onIssuerOrigin(d.token_endpoint) || !/^https?:\/\//.test(d.authorization_endpoint || '')) {
      console.error(`OIDC discovery refused: issuer ${d.issuer}, token endpoint ${d.token_endpoint}`);
      throw new HttpError(502, 'Sign-in is not set up correctly. Ask your admin.');
    }
    return d;
  });
  const startSession = (res, s) => setCookie(res, 'sid', sign('sid', { ...s, exp: Date.now() + cfg.sessionHours * 3_600_000 }), cfg.sessionHours * 3600);
  const redirect = (res, to) => { res.writeHead(302, { Location: String(to) }); res.end(); };
  const rand = () => crypto.randomBytes(32).toString('base64url');

  // After sign-in, always back to /: the portal has one page, so there is nothing to remember.
  async function login(res) {
    if (cfg.devEmail) { startSession(res, { email: cfg.devEmail, groups: cfg.devGroups }); return redirect(res, '/'); }
    const d = await discovery();
    const t = { state: rand(), nonce: rand(), verifier: rand(), exp: Date.now() + 600_000 };
    setCookie(res, 'oidc', sign('oidc', t), 600);
    const u = new URL(d.authorization_endpoint);
    u.search = new URLSearchParams({
      response_type: 'code', client_id: cfg.oidc.clientId, redirect_uri: redirectUri, scope: cfg.oidc.scopes,
      state: t.state, nonce: t.nonce, code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(t.verifier).digest('base64url'),
    });
    redirect(res, u);
  }

  async function callback(req, res, url) {
    const t = unsign('oidc', cookies(req).oidc);
    setCookie(res, 'oidc', '', 0);
    if (!t || url.searchParams.get('state') !== t.state) throw new HttpError(400, 'Sign-in expired. Try again.');
    const d = await discovery();
    const r = await fetch(d.token_endpoint, {
      method: 'POST', redirect: 'error', verbose: false,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(cfg.oidc.clientId)}:${encodeURIComponent(cfg.oidc.clientSecret)}`).toString('base64'),
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri, code_verifier: t.verifier }),
    });
    if (!r.ok) { console.error('token exchange failed', r.status, await r.text()); throw new HttpError(502, 'Sign-in failed. Try again.'); }
    const { id_token } = await r.json();
    // OIDC Core 3.1.3.7: an ID token fetched directly from the token endpoint over TLS
    // may rely on TLS instead of a signature check, so no JWKS handling is needed.
    const c = JSON.parse(Buffer.from(String(id_token).split('.')[1] || '', 'base64url'));
    if (c.iss !== d.issuer || ![].concat(c.aud).includes(cfg.oidc.clientId) || c.exp * 1000 < Date.now() || c.nonce !== t.nonce) {
      throw new HttpError(401, 'Sign-in failed. Try again.');
    }
    // The email decides whose keys and usage a person sees, so an address the IdP calls unverified is refused.
    // (=== false: Entra and other workforce IdPs leave email_verified out.)
    // Only the claim the admin chose (email by default) names a person: a username someone may pick for
    // themselves must not stand in for it.
    if (c.email_verified === false) throw new HttpError(401, 'Your SSO email address is not verified');
    const email = String(c[cfg.oidc.emailClaim] || '').toLowerCase();
    if (!email.includes('@')) throw new HttpError(401, 'Your SSO account has no email address');
    // Groups keep the cookie small: only those the portal is configured to look at are kept.
    const known = new Set(Object.values(cfg.workspaceGroups || {}).flat());
    const groups = [].concat(c[cfg.oidc.groupsClaim] || []).map(String).filter(g => known.has(g));
    startSession(res, { email, name: c.name || null, groups });
    redirect(res, '/');
  }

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
  const sessionOf = req => {
    const s = unsign('sid', cookies(req).sid);
    return s && typeof s.email === 'string' && s.email.includes('@') ? s : null;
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
    if (p === '/healthz') return json(res, 200, { ok: true, app: 'user-portal', version: pkg.version, delivery });
    if (p === '/auth/login') return login(res);
    if (p === '/auth/callback') return callback(req, res, url);
    if (p === '/auth/logout') { setCookie(res, 'sid', '', 0); return redirect(res, '/'); }
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });

    // The portal is read-only, so the API takes GET only (which also leaves nothing to forge cross-site).
    if (req.method !== 'GET') return json(res, 405, { error: 'The portal is read-only', code: 'READ_ONLY' });
    const session = sessionOf(req);
    if (!session) return json(res, 401, { error: 'Sign in to continue', code: 'SIGNED_OUT' });
    // A key value is shown only to the page itself, never to a request another site starts.
    const site = req.headers['sec-fetch-site'];
    if (p.endsWith('/secret') && site && site !== 'same-origin' && site !== 'none') return json(res, 403, { error: 'Open this from the portal', code: 'CROSS_SITE' });
    return userApi(res, p, session);
  }

  // One line per attempt to show a key value, so an operator can see who saw which key. Never the value.
  const audit = (event, fields) => console.log(JSON.stringify({ audit: event, t: new Date().toISOString(), ...fields }));

  /* The person's own workspaces, usage and keys. No admin data or flags. */
  async function userApi(res, p, session) {
    const m = p === '/api/me' ? null : match(p, /^\/api\/w\/([^/]+)\/(overview|keys|catalog)$/);
    const reveal = match(p, /^\/api\/w\/([^/]+)\/keys\/([A-Za-z0-9_-]{1,128})\/secret$/);
    if (p !== '/api/me' && !m && !reveal) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });   // before any management call
    const user = await loadUser(session);
    if (p === '/api/me') {
      return json(res, 200, {
        user: { name: user.name, email: user.email },
        workspaces: user.workspaces.map(w => ({ id: w.id, name: w.name, slug: w.slug, member: !!w.gatewayUserId })),
        config: cfg.userUi,
      });
    }
    const ws = user.workspaces.find(w => w.id === (m || reveal)[0]);
    if (!ws) return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
    if (reveal) return revealKey(res, user, ws, reveal[1]);
    if (m[1] === 'overview') return json(res, 200, await cached(`overview:${ws.id}:${user.email}`, 30_000, () => gw.overview(ws, user)));
    if (m[1] === 'keys') return json(res, 200, await gw.listKeys(ws, 'mine'));
    return json(res, 200, await gw.catalog(ws));
  }

  /* A key the admin console made or rotated for this person: its value, sealed in the key's description. */
  // Each reveal reads the workspace's keys fresh. A person opens a key now and then; 20 a minute is plenty.
  const reveals = new Map();
  const tooManyReveals = who => {
    const t = Date.now(), recent = (reveals.get(who) || []).filter(x => t - x < 60_000);
    if (reveals.size > 10_000) reveals.clear();
    reveals.set(who, [...recent, t]);
    return recent.length >= 20;
  };
  async function revealKey(res, user, ws, keyId) {
    const log = outcome => audit('key.reveal', { outcome, actor: user.email, ws: ws.id, key_id: keyId });
    if (tooManyReveals(user.email)) { log('rate_limited'); return json(res, 429, { error: 'Too many tries. Wait a minute, then try again.', code: 'RATE_LIMITED' }); }
    const description = await gw.ownKeyDescription(ws, keyId);
    if (description == null) { log('not_found'); return json(res, 404, { error: 'Not found', code: 'NOT_FOUND' }); }
    if (!deliveryKey) {
      log('delivery_off');
      return json(res, 409, { error: 'This portal cannot open new keys yet. Ask your admin to deploy its latest settings.', code: 'DELIVERY_OFF' });
    }
    const secret = openSealed(description, deliveryKey, { workspaceId: ws.id, userId: ws.gatewayUserId });
    if (!secret) { log('not_sealed'); return json(res, 409, { error: 'This key cannot be shown here. Ask your admin to rotate it.', code: 'NOT_SEALED' }); }
    log('ok');
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ secret }));
  }

  const server = http.createServer((req, res) => handle(req, res).catch(err => {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) json(res, err.status || 500, err instanceof HttpError ? { error: err.message, code: err.code } : { error: 'Internal error', code: 'INTERNAL' });
  }));
  // Call after listen: mints the SCM token and loads every workspace, so the first person to sign in
  // does not wait on cold management calls. Never throws; a failure is logged and the first request retries.
  server.warm = async () => {
    try {
      await gw.warmToken();
      await Promise.allSettled((await gw.allWorkspaces()).map(w => gw.wsDetail(w.id)));
    } catch (err) { console.error(`Warm-up skipped: ${err.message}`); }
  };
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT) || 3000;
  const server = createApp();
  server.listen(port, () => { console.log(`AI User Portal listening on :${port}`); server.warm(); });
}
