// Backend-for-frontend over the Prisma AIRS AI Gateway management APIs. Two separate portals:
//
// - The developer portal (/, /api/*) for everyone who signs in. Their IdP groups decide which
//   workspaces they see. It is read-only: their usage, their own API keys, the catalog.
// - The admin portal (/admin, /api/admin/*) for people in ADMIN_GROUPS only. Also read-only for now.
//
// People sign in with the customer's own SSO (any OIDC IdP); SCM has no per-user roles. The server
// calls the management APIs with one SCM service-account token (client_credentials, scope
// tsg_id:<TSG>), minted and refreshed here. The browser never sees it. Nothing here writes to
// AI Gateway: every management call is a GET.
//
// Every route here was checked against a live tenant; see API-FINDINGS.md for what works and why.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
// Text imports put the UI inside the compiled binary, so the binary needs no files beside it.
// Each page is its own app; the shared look and building blocks are inlined into both at startup.
import userHtml from './public/index.html' with { type: 'text' };
import adminHtml from './public/admin.html' with { type: 'text' };
import sharedJsx from './public/shared.jsx' with { type: 'text' };

const withShared = html => html.replace('/* @shared */', () => sharedJsx);
const USER_PAGE = withShared(userHtml), ADMIN_PAGE = withShared(adminHtml);
const NOT_ADMIN_PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not a portal admin</title></head><body style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:520px;margin:15vh auto;padding:0 16px;color:#072535">
<h1 style="font-size:20px">You are not a portal admin</h1><p style="color:#6A6A6A">The admin portal is for members of the portal's admin groups.</p>
<p><a href="/" style="color:#49004B">Go to the developer portal</a></p></body></html>`;

const DAY = 86_400_000;
const num = v => Number(v) || 0;
const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function createApp(env = process.env) {
  const port = Number(env.PORT) || 3000;
  const trim = u => (u || '').replace(/\/$/, '');
  const apiBase = trim(env.AIGW_API_BASE_URL || 'https://api.apps.paloaltonetworks.com/ai_gw');
  let workspaceGroups = null;
  if (env.WORKSPACE_GROUPS) {
    try { workspaceGroups = JSON.parse(env.WORKSPACE_GROUPS); } catch { throw new Error('WORKSPACE_GROUPS must be JSON, for example {"DevPortal":["ml-team"]}'); }
  }
  // A user key belongs to an SCM identity (its user_id). To show a person their own keys, the portal
  // needs their SCM user ID: from the workspace's member list, else from this email -> ID map.
  const userDirectory = {};
  const dirSrc = env.USER_DIRECTORY || (env.USER_DIRECTORY_FILE && fs.readFileSync(env.USER_DIRECTORY_FILE, 'utf8'));
  if (dirSrc) {
    let parsed;
    try { parsed = JSON.parse(dirSrc); } catch { throw new Error('USER_DIRECTORY must be JSON, for example {"ana@example.com":"<SCM user ID>"}'); }
    for (const [email, id] of Object.entries(parsed)) userDirectory[email.toLowerCase()] = String(id);
  }
  const cfg = {
    scm: {
      clientId: env.SCM_CLIENT_ID, clientSecret: env.SCM_CLIENT_SECRET, tsgId: env.SCM_TSG_ID,
      authUrl: env.SCM_AUTH_URL || 'https://auth.apps.paloaltonetworks.com/oauth2/access_token',
    },
    planes: {
      control: `${apiBase}/v2`,
      workspace: trim(env.WORKSPACE_API_URL || 'https://api.sase.paloaltonetworks.com/airs/workspace/v1'),
    },
    publicUrl: trim(env.PUBLIC_URL || `http://localhost:${port}`),
    sessionSecret: env.SESSION_SECRET || '',
    sessionHours: Number(env.SESSION_HOURS) || 8,
    oidc: {
      issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET,
      groupsClaim: env.OIDC_GROUPS_CLAIM || 'groups', scopes: env.OIDC_SCOPES || 'openid email profile',
    },
    // Access comes from IdP groups. workspaceGroups maps a workspace (id, name or scope_name) to the
    // groups that may use it; "*" means everyone who can sign in. Unset: everyone sees every workspace.
    workspaceGroups,
    userDirectory,
    // Members of these IdP groups may open the admin portal. It is the only thing they control.
    adminGroups: list(env.ADMIN_GROUPS),
    devEmail: env.DEV_LOGIN_EMAIL?.toLowerCase(),
    devGroups: list(env.DEV_LOGIN_GROUPS),
    // What each portal's browser code is told. Nothing admin-related goes to the developer portal.
    userUi: {
      portalName: env.PORTAL_NAME || 'AI Developer Portal',
      gatewayUrl: trim(env.GATEWAY_URL),
      docsUrl: env.DOCS_URL || null,
    },
    adminUi: {
      portalName: env.PORTAL_NAME || 'AI Developer Portal',
      adminConsoleName: env.ADMIN_CONSOLE_NAME || 'Strata Cloud Manager',
      adminConsoleUrl: env.ADMIN_CONSOLE_URL || null,
    },
  };
  for (const v of ['SCM_CLIENT_ID', 'SCM_CLIENT_SECRET', 'SCM_TSG_ID', 'GATEWAY_URL']) if (!env[v]) throw new Error(`${v} is required`);
  if (cfg.sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  if (cfg.devEmail && env.NODE_ENV === 'production') throw new Error('DEV_LOGIN_EMAIL is not allowed in production');
  if (!cfg.devEmail && !(cfg.oidc.issuer && cfg.oidc.clientId && cfg.oidc.clientSecret)) {
    throw new Error('Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET (or DEV_LOGIN_EMAIL for local dev)');
  }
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

  /* ── Small in-memory cache; failures are not cached ── */
  const cache = new Map();
  const cached = (key, ttlMs, fn) => {
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = fn();
    cache.set(key, { value, exp: Date.now() + ttlMs });
    value.catch(() => cache.delete(key));
    return value;
  };

  /* ── SCM access token: client_credentials for the service account, scoped to one TSG ── */
  // Tokens last 15 minutes (expires_in 900). Keep one in memory and refresh it a minute early.
  let token = null;
  const accessToken = () => {
    if (token && token.exp > Date.now()) return token.value;
    const entry = { exp: Infinity };   // concurrent callers share one in-flight request
    entry.value = (async () => {
      const r = await fetch(cfg.scm.authUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from(`${cfg.scm.clientId}:${cfg.scm.clientSecret}`).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${cfg.scm.tsgId}` }),
      });
      if (!r.ok) {
        console.error(`SCM token request -> ${r.status} ${(await r.text()).slice(0, 300)}`);
        throw new HttpError(502, 'The management plane is unavailable. Try again later.');
      }
      const t = await r.json();
      entry.exp = Date.now() + (num(t.expires_in) || 900) * 1000 - 60_000;
      return (entry.resolved = t.access_token);
    })();
    token = entry;
    entry.value.catch(() => { if (token === entry) token = null; });
    return entry.value;
  };

  /* ── Management API client ── */
  // plane: 'control' (/ai_gw/v2) or 'workspace' (Workspace Service). Every control-plane call is
  // workspace-scoped: SCM authorises it against the role on that workspace's scope.
  async function mgmt(method, path, { query, body, plane = 'control' } = {}, retried = false) {
    const url = new URL(cfg.planes[plane] + path);
    for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, v);
    const bearer = await accessToken();
    const r = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${bearer}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    // A token can be revoked or expire early; mint a new one and try once more. Only drop the
    // cached token if it is the one that was rejected, so parallel 401s share one refresh.
    if (r.status === 401 && !retried) {
      if (token?.resolved === bearer) token = null;
      return mgmt(method, path, { query, body, plane }, true);
    }
    const text = await r.text();
    if (r.ok) return text ? JSON.parse(text) : {};
    console.error(`management API ${method} ${url.pathname} -> ${r.status} ${text.slice(0, 300)}`);
    // Backend errors look like {success:false,data:{message,errorCode}}; SCM's own like {error:{code}}.
    let msg, code; try { const j = JSON.parse(text); msg = j.message || j.data?.message; code = j.data?.errorCode; } catch {}
    if ([400, 404, 409, 422].includes(r.status)) throw new HttpError(r.status, msg || 'The management plane rejected the request');
    // A backend 403 with an AB code is AI Gateway's answer about the request, not an outage.
    if (r.status === 403 && /^AB\d+$/.test(code || '')) throw new HttpError(409, msg || 'AI Gateway refused the request');
    // 401/403 here mean the service account lacks a role on this workspace; not the user's fault.
    throw new HttpError(502, 'The management plane is unavailable. Try again later.');
  }

  async function all(path, query = {}, pageSize = 100) {
    const rows = [];
    for (let page = 0; ; page++) {
      const r = await mgmt('GET', path, { query: { ...query, page_size: pageSize, current_page: page } });
      const data = r.data || [];
      rows.push(...data);
      if (data.length < pageSize || rows.length >= (r.total ?? Infinity)) return rows;
    }
  }

  /* ── Workspaces ── */
  // Workspace Service lists what the service account can reach; the control plane's workspace
  // detail adds the slug and the gateway members.
  const allWorkspaces = () => cached('workspaces', 60_000, async () => {
    const rows = [];
    for (let offset = 0; ; offset += 100) {
      const r = await mgmt('GET', '/workspaces', { plane: 'workspace', query: { limit: 100, offset } });
      rows.push(...(r.workspaces || []));
      if ((r.workspaces || []).length < 100 || rows.length >= (r.total_count ?? Infinity)) return rows;
    }
  });
  const wsDetail = id => cached(`ws:${id}`, 60_000, () => mgmt('GET', `/workspaces/${encodeURIComponent(id)}`, { query: { workspace_id: id } }));

  const allowed = (w, groups) => {
    if (!cfg.workspaceGroups) return true;
    const want = cfg.workspaceGroups[w.id] ?? cfg.workspaceGroups[w.name] ?? cfg.workspaceGroups[w.scope_name];
    return Array.isArray(want) && (want.includes('*') || want.some(g => groups.includes(g)));
  };
  // The person's gateway user ID: from the workspace's member list, else from the admin's directory.
  const memberFor = (detail, email) => {
    const m = (detail.users || []).find(u => String(u.email || '').toLowerCase() === email);
    if (m) return m.user_id || m.id;
    return cfg.userDirectory[email] || null;
  };

  /* ── Identity: SSO session → workspaces (IdP groups) → the person's SCM user ID in each ── */
  const isAdmin = session => cfg.adminGroups.some(g => (session.groups || []).includes(g));
  const loadUser = session => cached(`user:${session.email}:${(session.groups || []).join('|')}`, 60_000, async () => {
    const visible = (await allWorkspaces()).filter(w => allowed(w, session.groups || []));
    // One workspace the service account can list but not read must not take the others down with it.
    const settled = await Promise.allSettled(visible.map(async w => {
      const d = await wsDetail(w.id);
      return { id: w.id, name: w.name, slug: d.slug, gatewayUserId: memberFor(d, session.email) };
    }));
    settled.forEach((r, i) => { if (r.status === 'rejected') console.error(`workspace ${visible[i].id} skipped: ${r.reason?.message}`); });
    const workspaces = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
    return { email: session.email, name: session.name || session.email, workspaces };
  });

  /* ── API keys ── */
  // SCM authorises key calls only with the type in the path: /api-keys/{user|service}.
  // /api-keys and /api-keys/{id} are refused (AUTHZ_DENIED) for a workspace-scoped role.
  // Keys come back masked; the full value exists only at creation.
  const listType = (ws, type) => all(`/api-keys/${type}`, { workspace_id: ws.id });

  function toKey(k) {
    const ul = k.usage_limits?.credit_limit ? k.usage_limits : null;
    const rl = k.rate_limits?.[0];
    return {
      id: k.id, name: k.name, key: k.key, status: k.status, created_at: k.created_at,
      type: k.type === 'workspace-service' ? 'service' : 'user', user_id: k.user_id,
      owner: k.defaults?.metadata?._user || null,
      expires_at: k.expires_at, last_rotated_at: k.last_rotated_at,
      env: k.defaults?.metadata?.environment || null,
      rate_limit: rl ? { value: rl.value, unit: rl.unit } : null,
      usage_limit: ul && { type: ul.type || 'cost', credit_limit: ul.credit_limit },
    };
  }

  async function listKeys(ws, scope) {
    if (scope === 'all') {
      const [users, services] = await Promise.all([listType(ws, 'user'), listType(ws, 'service')]);
      return [...users, ...services].map(toKey);
    }
    // The list ignores ?user_id=, so filter here: a person sees only the user keys bound to them.
    if (!ws.gatewayUserId) return [];
    return (await listType(ws, 'user')).filter(k => k.user_id === ws.gatewayUserId).map(toKey);
  }

  /* ── Usage, from the logs list (the analytics routes are not served on /ai_gw/v2) ── */
  async function logs(ws, from, to) {
    const r = await mgmt('GET', '/logs', { query: { workspace_id: ws.id, timeOfGenerationMin: iso(from), timeOfGenerationMax: iso(to) } });
    return { records: r.data?.records || [], total: num(r.data?.total), captured: num(r.data?.capturedTotal) };
  }
  // Field names follow the log record; several spellings are accepted until traffic confirms them.
  const recKey = r => r.api_key_id ?? r.apiKeyId ?? r.api_key?.id;
  const recCost = r => num(r.cost ?? r.total_cost ?? r.cost_usd);
  const recUser = r => r.metadata?._user ?? r.metadata?.['_user'];
  const recTime = r => r.created_at ?? r.createdAt ?? r.time_of_generation ?? r.timeOfGeneration;

  async function overview(ws, user, workspaceWide) {
    const now = Date.now();
    const [cur, prev, mine] = await Promise.all([
      logs(ws, now - 30 * DAY, now), logs(ws, now - 60 * DAY, now - 30 * DAY),
      workspaceWide ? null : listKeys(ws, 'mine'),
    ]);
    const ids = new Set((mine || []).map(k => k.id));
    const pick = rs => workspaceWide ? rs : rs.filter(r => ids.has(recKey(r)) || recUser(r) === user.email);
    const c = pick(cur.records), p = pick(prev.records);
    const days = new Map();
    for (const r of c) {
      const d = String(recTime(r) || '').slice(0, 10); if (!d) continue;
      const e = days.get(d) || days.set(d, { timestamp: d, requests: 0, cost: 0 }).get(d);
      e.requests++; e.cost += recCost(r);
    }
    // The logs list returns one page. The workspace-wide request count can use its total; spend and
    // per-person numbers cover only that page, so hide trends that would compare two partial pages.
    const partial = cur.total > cur.records.length || prev.total > prev.records.length;
    return {
      spend: c.reduce((s, r) => s + recCost(r), 0), spendPrev: partial ? null : p.reduce((s, r) => s + recCost(r), 0),
      requests: workspaceWide ? Math.max(cur.total, c.length) : c.length,
      requestsPrev: workspaceWide ? Math.max(prev.total, p.length) : partial ? null : p.length,
      series: [...days.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
      // The workspace's total request count is admin-only information.
      partial, ...(workspaceWide && { totalInWorkspace: cur.total }),
    };
  }

  /* ── Members (admin portal): gateway members, the admin's directory, and anyone else holding a user key ── */
  async function members(ws) {
    const [d, users] = await Promise.all([wsDetail(ws.id), listType(ws, 'user')]);
    const count = id => users.filter(k => k.user_id === id).length;
    const out = (d.users || []).map(u => {
      const id = u.user_id || u.id;
      return { id, email: u.email, role: u.role || null, source: 'gateway',
        name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email, keys: count(id) };
    });
    const seen = new Set(out.map(m => m.id));
    for (const [email, id] of Object.entries(cfg.userDirectory)) {
      // The directory is tenant-wide; list a person here only if they hold a key in this workspace.
      if (!seen.has(id) && count(id)) { seen.add(id); out.push({ id, email, name: email, role: null, source: 'directory', keys: count(id) }); }
    }
    // Keys made in the admin console for people the portal can't name yet: shows their SCM user ID to map.
    for (const id of new Set(users.map(k => k.user_id).filter(Boolean))) {
      if (!seen.has(id)) out.push({ id, email: null, name: id, role: null, source: 'unmapped', keys: count(id) });
    }
    return out;
  }

  /* ── Catalog ── */
  const perMillion = c => (c == null ? null : c * 10_000);  // cents per token → USD per 1M tokens
  const catalog = ws => cached(`catalog:${ws.id}`, 300_000, async () => {
    const [providers, integrations, mcp] = await Promise.all([
      all('/providers', { workspace_id: ws.id }),
      all('/integrations', { workspace_id: ws.id }),
      all('/mcp-servers', { workspace_id: ws.id }),
    ]);
    const integrationById = new Map(integrations.flatMap(i => [[i.id, i], [i.slug, i]]));
    const models = await Promise.all(providers.map(async p => {
      const integ = integrationById.get(p.integration_id);
      if (!integ) return [{ id: `@${p.slug}/<model>`, provider: p.name, input: null, output: null }];
      try {
        const r = await mgmt('GET', `/integrations/${encodeURIComponent(integ.slug)}/models`, { query: { workspace_id: ws.id } });
        return (r.models || r.data || []).filter(m => m.enabled !== false).map(m => ({
          id: `@${p.slug}/${m.slug}`, provider: p.name,
          input: perMillion(m.pricing_config?.pay_as_you_go?.request_token?.price),
          output: perMillion(m.pricing_config?.pay_as_you_go?.response_token?.price),
        }));
      } catch {
        // The model list for an integration may need a wider role than the workspace; show the provider anyway.
        return [{ id: `@${p.slug}/<model>`, provider: p.name, input: null, output: null }];
      }
    }));
    return {
      models: models.flat(),
      mcpServers: mcp.map(s => ({ slug: s.slug, name: s.name, description: s.description, auth_type: s.auth_type, status: s.status, url: s.url })),
    };
  });

  /* ── OIDC login ── */
  const discovery = () => cached('oidc', 3_600_000, async () => {
    const r = await fetch(`${cfg.oidc.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
    if (!r.ok) throw new HttpError(502, 'SSO provider is unavailable');
    return r.json();
  });
  const startSession = (res, s) => setCookie(res, 'sid', sign('sid', { ...s, exp: Date.now() + cfg.sessionHours * 3_600_000 }), cfg.sessionHours * 3600);
  const redirect = (res, to) => { res.writeHead(302, { Location: String(to) }); res.end(); };
  const rand = () => crypto.randomBytes(32).toString('base64url');

  // After sign-in, go back to the portal the person came from. Only these two, so it is no open redirect.
  const safeNext = n => (n === '/admin' ? '/admin' : '/');

  async function login(res, url) {
    const next = safeNext(url.searchParams.get('next'));
    if (cfg.devEmail) { startSession(res, { email: cfg.devEmail, groups: cfg.devGroups }); return redirect(res, next); }
    const d = await discovery();
    const t = { state: rand(), nonce: rand(), verifier: rand(), next, exp: Date.now() + 600_000 };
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
    if (!t || url.searchParams.get('state') !== t.state) throw new HttpError(400, 'Login expired. Go back and try again.');
    const d = await discovery();
    const r = await fetch(d.token_endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(cfg.oidc.clientId)}:${encodeURIComponent(cfg.oidc.clientSecret)}`).toString('base64'),
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri, code_verifier: t.verifier }),
    });
    if (!r.ok) { console.error('token exchange failed', r.status, await r.text()); throw new HttpError(502, 'SSO login failed'); }
    const { id_token } = await r.json();
    // OIDC Core 3.1.3.7: an ID token fetched directly from the token endpoint over TLS
    // may rely on TLS instead of a signature check, so no JWKS handling is needed.
    const c = JSON.parse(Buffer.from(String(id_token).split('.')[1] || '', 'base64url'));
    if (c.iss !== d.issuer || ![].concat(c.aud).includes(cfg.oidc.clientId) || c.exp * 1000 < Date.now() || c.nonce !== t.nonce) {
      throw new HttpError(401, 'SSO login failed');
    }
    // The email decides whose keys and usage a person sees, so an address the IdP calls unverified is refused.
    // (=== false: Entra and other workforce IdPs leave email_verified out.)
    if (c.email && c.email_verified === false) throw new HttpError(401, 'Your SSO email address is not verified');
    const email = String(c.email || c.preferred_username || c.upn || '').toLowerCase();
    if (!email.includes('@')) throw new HttpError(401, 'Your SSO account has no email address');
    // Groups keep the cookie small: only those the portal is configured to look at are kept.
    const known = new Set([...cfg.adminGroups, ...Object.values(cfg.workspaceGroups || {}).flat()]);
    const groups = [].concat(c[cfg.oidc.groupsClaim] || []).map(String).filter(g => known.has(g));
    startSession(res, { email, name: c.name || null, groups });
    redirect(res, safeNext(t.next));
  }

  /* ── HTTP ── */
  const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const html = (res, status, body) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); res.end(body); };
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

    if (req.method === 'GET' && p === '/') return html(res, 200, USER_PAGE);
    if (req.method === 'GET' && (p === '/admin' || p === '/admin/')) {
      const session = sessionOf(req);
      if (!session) return redirect(res, '/auth/login?next=/admin');
      return isAdmin(session) ? html(res, 200, ADMIN_PAGE) : html(res, 403, NOT_ADMIN_PAGE);
    }
    if (p === '/healthz') return json(res, 200, { ok: true });
    if (p === '/auth/login') return login(res, url);
    if (p === '/auth/callback') return callback(req, res, url);
    if (p === '/auth/logout') { setCookie(res, 'sid', '', 0); return redirect(res, '/'); }
    if (!p.startsWith('/api/')) return json(res, 404, { error: 'Not found' });

    // Both portals are read-only, so the API takes GET only (which also leaves nothing to forge cross-site).
    if (req.method !== 'GET') return json(res, 405, { error: 'The portal is read-only' });
    const session = sessionOf(req);
    if (!session) return json(res, 401, { error: 'Sign in to continue' });
    return p.startsWith('/api/admin/') ? adminApi(res, p, session) : userApi(res, p, session);
  }

  /* Developer portal: the person's own workspaces, usage and keys. No admin data or flags. */
  async function userApi(res, p, session) {
    const user = await loadUser(session);
    if (p === '/api/me') {
      return json(res, 200, {
        user: { name: user.name, email: user.email },
        workspaces: user.workspaces.map(w => ({ id: w.id, name: w.name, slug: w.slug, member: !!w.gatewayUserId })),
        config: cfg.userUi,
      });
    }
    const m = match(p, /^\/api\/w\/([^/]+)\/(overview|keys|catalog)$/);
    const ws = m && user.workspaces.find(w => w.id === m[0]);
    if (!ws) return json(res, 404, { error: 'Not found' });
    if (m[1] === 'overview') return json(res, 200, await cached(`overview:${ws.id}:${user.email}`, 30_000, () => overview(ws, user, false)));
    if (m[1] === 'keys') return json(res, 200, await listKeys(ws, 'mine'));
    return json(res, 200, await catalog(ws));
  }

  /* Admin portal: every workspace the service account reaches. Refused before any management call. */
  async function adminApi(res, p, session) {
    if (!isAdmin(session)) return json(res, 403, { error: 'Only portal admins can use the admin portal' });
    const workspaces = (await allWorkspaces()).map(w => ({ id: w.id, name: w.name }));
    if (p === '/api/admin/me') {
      return json(res, 200, { user: { name: session.name || session.email, email: session.email }, workspaces, config: cfg.adminUi });
    }
    const m = match(p, /^\/api\/admin\/w\/([^/]+)\/(overview|keys|members)$/);
    const ws = m && workspaces.find(w => w.id === m[0]);
    if (!ws) return json(res, 404, { error: 'Not found' });
    if (m[1] === 'overview') return json(res, 200, await cached(`overview:${ws.id}:*`, 30_000, () => overview(ws, null, true)));
    if (m[1] === 'keys') return json(res, 200, await listKeys(ws, 'all'));
    return json(res, 200, await members(ws));
  }

  return http.createServer((req, res) => handle(req, res).catch(err => {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) json(res, err.status || 500, { error: err instanceof HttpError ? err.message : 'Internal error' });
  }));
}

if (import.meta.main) {
  const port = Number(process.env.PORT) || 3000;
  createApp().listen(port, () => console.log(`Developer portal listening on :${port}`));
}
