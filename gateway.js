// Everything that talks to Strata Cloud Manager and the Prisma AIRS AI Gateway management APIs.
// The user portal (server.js) and the admin console (admin.js) both use it.
//
// It calls the management APIs with one SCM service-account token (client_credentials, scope
// tsg_id:<TSG>), minted and refreshed here. The user portal and the console's main account only read: every
// call is a GET on PORTAL_ROUTES or CONSOLE_ROUTES. Only the console's optional key admin account, on
// KEY_ADMIN_ROUTES, writes, and only user keys. Every route was checked against a live tenant; see API-FINDINGS.md.
import fs from 'node:fs';
import { isSealed } from './seal.js';

const DAY = 86_400_000;
const num = v => Number(v) || 0;
const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
const trim = u => (u || '').replace(/\/$/, '');

export const DEFAULT_ENDPOINTS = {
  authUrl: 'https://auth.apps.paloaltonetworks.com/oauth2/access_token',
  apiBase: 'https://api.apps.paloaltonetworks.com/ai_gw',
  workspaceUrl: 'https://api.sase.paloaltonetworks.com/airs/workspace/v1',
};

// Every management call the apps may make, and nothing else. mgmt() refuses any call that is not on this
// list before it mints a token or opens a connection: the method, the API, the exact path shape and the
// query keys must all match. Path segments that come from data (a workspace ID, an integration slug) may
// hold only letters, digits, '-' and '_', so no '..', '/', '%' or '?' can change where a call goes.
// The SCM role behind the token is the second wall: the user portal's is View Only Administrator.
// Each app gets its own list: createGateway(cfg, { routes }). The default is the user portal's.
const SEG = '[A-Za-z0-9_-]{1,128}';
const PAGED = ['workspace_id', 'page_size', 'current_page'];
// body: the call may send a JSON body. Only key admin routes do.
const route = (method, plane, path, query, { body = false } = {}) => Object.freeze({ method, plane, path, query: Object.freeze(query), body });
// The user portal's calls. A person sees their own user keys, so it reads user keys and nothing else.
export const PORTAL_ROUTES = Object.freeze([
  route('GET', 'workspace', /^\/workspaces$/, ['limit', 'offset']),
  route('GET', 'control', new RegExp(`^/workspaces/${SEG}$`), ['workspace_id']),
  route('GET', 'control', /^\/api-keys\/user$/, PAGED),
  route('GET', 'control', /^\/(providers|providers\/models|mcp-servers)$/, PAGED),
  route('GET', 'control', /^\/logs$/, ['workspace_id', 'timeOfGenerationMin', 'timeOfGenerationMax']),
  // The workspace's directory-provisioned members, searched by the signed-in person's email: their gateway user ID.
  route('GET', 'control', /^\/dp-members$/, ['workspace_id', 'search', 'page_size', 'current_page']),
]);
// The admin console also lists every key in a workspace, service keys included.
export const CONSOLE_ROUTES = Object.freeze([...PORTAL_ROUTES, route('GET', 'control', /^\/api-keys\/service$/, PAGED)]);
export const READ_ROUTES = PORTAL_ROUTES;
// The console's optional key admin account (a Superuser) also makes, changes, rotates and deletes user keys.
// The user portal never gets this list, and never holds that account.
const USER_KEY = new RegExp(`^/api-keys/user/${SEG}$`);
export const KEY_ADMIN_ROUTES = Object.freeze([...CONSOLE_ROUTES,
  route('POST', 'control', /^\/api-keys\/user$/, ['workspace_id'], { body: true }),
  route('GET', 'control', USER_KEY, ['workspace_id']),
  route('PUT', 'control', USER_KEY, ['workspace_id'], { body: true }),
  route('POST', 'control', new RegExp(`^/api-keys/user/${SEG}/rotate$`), ['workspace_id'], { body: true }),
  route('DELETE', 'control', USER_KEY, ['workspace_id']),
]);

// The allowlist entry for a call, or null. keys: the query keys it sets; hasBody: whether it sends one.
export function allowedCall(method, plane, path, keys = [], hasBody = false, routes = PORTAL_ROUTES) {
  const r = routes.find(r => r.method === method && r.plane === plane && typeof path === 'string' && r.path.test(path));
  return r && (!hasBody || r.body) && keys.every(k => r.query.includes(k)) ? r : null;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
export const isLoopback = u => { try { return LOOPBACK.has(new URL(u).hostname); } catch { return false; } };
function trustedEndpoint(v) {
  let u; try { u = new URL(v); } catch { return false; }
  if (u.username || u.password) return false;
  return LOOPBACK.has(u.hostname) || (u.protocol === 'https:' && (u.hostname === 'paloaltonetworks.com' || u.hostname.endsWith('.paloaltonetworks.com')));
}

// The gateway settings from the user portal's environment variables. The admin console uses
// this too (on the variables it generates), so both apps read the same settings the same way.
export function gatewayConfigFromEnv(env) {
  let workspaceGroups = null;
  if (env.WORKSPACE_GROUPS) {
    try { workspaceGroups = JSON.parse(env.WORKSPACE_GROUPS); } catch { throw new Error('WORKSPACE_GROUPS must be JSON, for example {"<workspace id>":["data-team"]}'); }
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
  // The token and the client secret go only to Palo Alto Networks over HTTPS, or to a loopback mock in tests.
  for (const [name, v] of [['SCM_AUTH_URL', env.SCM_AUTH_URL], ['AIGW_API_BASE_URL', env.AIGW_API_BASE_URL], ['WORKSPACE_API_URL', env.WORKSPACE_API_URL]]) {
    if (v && !trustedEndpoint(v)) throw new Error(`${name} must be an https:// address on paloaltonetworks.com`);
  }
  return {
    scm: {
      clientId: env.SCM_CLIENT_ID, clientSecret: env.SCM_CLIENT_SECRET, tsgId: env.SCM_TSG_ID,
      authUrl: env.SCM_AUTH_URL || DEFAULT_ENDPOINTS.authUrl,
    },
    planes: {
      control: `${trim(env.AIGW_API_BASE_URL || DEFAULT_ENDPOINTS.apiBase)}/v2`,
      workspace: trim(env.WORKSPACE_API_URL || DEFAULT_ENDPOINTS.workspaceUrl),
    },
    // Access comes from IdP groups. workspaceGroups maps a workspace (id, name or scope_name) to the
    // groups that may use it; "*" means everyone who can sign in. Unset: everyone sees every workspace.
    workspaceGroups,
    userDirectory,
  };
}

// cfg = { scm:{clientId, clientSecret, tsgId, authUrl}, planes:{control, workspace}, userDirectory, workspaceGroups }
// The SCM token lives only inside this closure: nothing returned from here hands it out, it is never
// logged, and it is sent only to the configured management APIs, never along a redirect.
export function createGateway(cfg, { routes = PORTAL_ROUTES } = {}) {
  cfg = { ...cfg, userDirectory: cfg.userDirectory || {}, workspaceGroups: cfg.workspaceGroups || null };
  const planeBase = Object.fromEntries(Object.entries(cfg.planes).map(([k, v]) => [k, new URL(v)]));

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

  // Stale-while-revalidate: within ttl, the last good value; after it, still the last good value (for up
  // to maxStale) while one background request refreshes it. Nothing good yet, or too old: wait for SCM.
  const lastGood = new Map(), inflight = new Map();
  const refresh = (key, fn) => {
    if (!inflight.has(key)) {
      inflight.set(key, (async () => fn())()
        .then(value => { lastGood.set(key, { value, at: Date.now() }); return value; })
        .finally(() => inflight.delete(key)));
    }
    return inflight.get(key);
  };
  const swr = (key, ttlMs, maxStaleMs, fn) => {
    const hit = lastGood.get(key), age = hit ? Date.now() - hit.at : Infinity;
    if (age < ttlMs) return Promise.resolve(hit.value);
    if (age < maxStaleMs) {
      refresh(key, fn).catch(err => console.error(`Refreshing ${key} failed, still serving the copy from ${Math.round(age / 1000)} s ago: ${err.message}`));
      return Promise.resolve(hit.value);
    }
    return refresh(key, fn);
  };

  /* ── SCM access token: client_credentials for the service account, scoped to one TSG ── */
  // Tokens last 15 minutes (expires_in 900). Keep one in memory and refresh it a minute early.
  let token = null;
  const accessToken = () => {
    if (token && token.exp > Date.now()) return token.value;
    const entry = { exp: Infinity };   // concurrent callers share one in-flight request
    entry.value = (async () => {
      const r = await fetch(cfg.scm.authUrl, {
        // verbose: false, so Bun's BUN_CONFIG_VERBOSE_FETCH debug switch cannot print the credentials.
        method: 'POST', redirect: 'error', verbose: false,
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from(`${cfg.scm.clientId}:${cfg.scm.clientSecret}`).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${cfg.scm.tsgId}` }),
      });
      if (!r.ok) {
        console.error(`SCM token request -> ${r.status} ${(await r.text()).slice(0, 300)}`);
        // authStatus lets the admin console's setup check say what was wrong; the browser gets the message.
        throw Object.assign(new HttpError(502, 'Strata Cloud Manager did not answer.'), { authStatus: r.status });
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
  // quiet: an answer that is expected to fail (the key admin's write check) is not logged as an error.
  async function mgmt(method, path, { query, body, plane = 'control', quiet = false } = {}, retried = false) {
    const keys = Object.keys(query || {}).filter(k => query[k] != null);
    const base = planeBase[plane];
    const url = base && allowedCall(method, plane, path, keys, body !== undefined, routes) && new URL(base.href + path);
    if (!url || url.origin !== base.origin || url.pathname !== base.pathname + path) {
      console.error(`Refused a management call that is not on the allowlist: ${method} ${plane} ${String(path).slice(0, 200)}`);
      throw new HttpError(500, 'Something went wrong. Try again later.');
    }
    for (const k of keys) url.searchParams.set(k, query[k]);
    const bearer = await accessToken();
    const r = await fetch(url, {
      method, redirect: 'error', verbose: false,
      headers: { authorization: `Bearer ${bearer}`, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    // A token can be revoked or expire early; mint a new one and try once more. Only drop the
    // cached token if it is the one that was rejected, so parallel 401s share one refresh.
    if (r.status === 401 && !retried) {
      if (token?.resolved === bearer) token = null;
      return mgmt(method, path, { query, body, plane, quiet }, true);
    }
    const text = await r.text();
    if (r.ok) return text ? JSON.parse(text) : {};
    if (!quiet) console.error(`management API ${method} ${url.pathname} -> ${r.status} ${text.slice(0, 300)}`);
    // Backend errors look like {success:false,data:{message,errorCode}}; SCM's own like {error:{code}}.
    let msg, code; try { const j = JSON.parse(text); msg = j.message || j.data?.message; code = j.data?.errorCode; } catch {}
    // Fixed messages only: what SCM says stays in the server log above (detail), never in a response.
    if ([400, 404, 409, 422].includes(r.status)) throw Object.assign(new HttpError(r.status, 'Strata Cloud Manager rejected the request.'), { detail: msg });
    // A backend 403 with an AB code is AI Gateway's answer about the request, not an outage.
    if (r.status === 403 && /^AB\d+$/.test(code || '')) throw Object.assign(new HttpError(409, 'AI Gateway refused the request.'), { detail: msg });
    // 401/403 here mean the service account lacks a role on this workspace; not the user's fault. upstream
    // lets the admin console say so.
    throw Object.assign(new HttpError(502, 'Strata Cloud Manager did not answer.'), { upstream: r.status });
  }

  // At most MAX_PAGES pages, so an upstream that never says it is done cannot keep the portal calling.
  const MAX_PAGES = 50;
  async function all(path, query = {}, pageSize = 100) {
    const rows = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await mgmt('GET', path, { query: { ...query, page_size: pageSize, current_page: page } });
      const data = r.data || [];
      rows.push(...data);
      if (data.length < pageSize || rows.length >= (r.total ?? Infinity)) return rows;
    }
    console.error(`${path}: stopped after ${MAX_PAGES} pages`);
    return rows;
  }

  /* ── Workspaces ── */
  // Workspace Service lists what the service account can reach; the control plane's workspace
  // detail adds the slug and the gateway members. Both rarely change and every sign-in needs them,
  // so a slow or failing SCM never holds a request up while a copy under an hour old exists.
  // The trade-off: someone removed from a workspace's members keeps matching until the next refresh.
  const fetchWorkspaces = async () => {
    const rows = [];
    for (let offset = 0; offset < MAX_PAGES * 100; offset += 100) {
      const r = await mgmt('GET', '/workspaces', { plane: 'workspace', query: { limit: 100, offset } });
      rows.push(...(r.workspaces || []));
      if ((r.workspaces || []).length < 100 || rows.length >= (r.total_count ?? Infinity)) return rows;
    }
    return rows;
  };
  const allWorkspaces = () => swr('workspaces', 60_000, 3_600_000, fetchWorkspaces);
  // The admin console asks after the admin changed a role in SCM, so it always waits for a new list
  // (which also refreshes the copy the user portal serves).
  const freshWorkspaces = () => refresh('workspaces', fetchWorkspaces);
  const wsDetail = id => swr(`ws:${id}`, 60_000, 3_600_000, () => mgmt('GET', `/workspaces/${encodeURIComponent(id)}`, { query: { workspace_id: id } }));

  const allowed = (w, groups) => {
    if (!cfg.workspaceGroups) return true;
    const want = cfg.workspaceGroups[w.id] ?? cfg.workspaceGroups[w.name] ?? cfg.workspaceGroups[w.scope_name];
    return Array.isArray(want) && (want.includes('*') || want.some(g => groups.includes(g)));
  };
  // The person's gateway user ID: from the workspace's member list, else the admin's directory, else the
  // workspace's directory-provisioned members (lookupUser). Null when none of them knows the email.
  const memberFor = async (detail, email) => {
    const m = (detail.users || []).find(u => String(u.email || '').toLowerCase() === email);
    if (m) return m.user_id || m.id;
    if (cfg.userDirectory[email]) return cfg.userDirectory[email];
    if (!detail.id) return null;
    const found = lookupUser(detail.id, email).catch(err => {
      console.error(`Looking up a person in workspace ${detail.id} failed: ${err.message}`);
      return null;
    });
    // A slow gateway must not hold up sign-in: after LOOKUP_WAIT_MS the page loads without this workspace's
    // keys, and the lookup finishes behind it for the next visit.
    let timer;
    const late = new Promise(r => { timer = setTimeout(() => r(null), LOOKUP_WAIT_MS); });
    return Promise.race([found, late]).finally(() => clearTimeout(timer));
  };

  // The gateway's directory-provisioned members: the people synced into a workspace from the customer's
  // directory, each with their email and the user ID their user keys are bound to (verified live with View
  // Only; see API-FINDINGS.md). search is a case-insensitive substring match, so a search for ana@example.com
  // also returns diana@example.com: only a row whose own email is exactly the person's counts, and exactly one
  // ID must be left. One GET (more only past 100 matches); the answer is served for a day while it refreshes
  // every 10 minutes behind the request.
  const LOOKUP_WAIT_MS = 2_000;
  // Everyone synced into a workspace, for the admin console's People step. Never cached: an admin who just
  // mapped a group in Strata Cloud Manager checks again and expects to see it.
  const members = wsId => all('/dp-members', { workspace_id: wsId });
  const lookupUser = (wsId, email) => swr(`lookup:${wsId}:${email}`, 600_000, DAY, async () => {
    if (!/^[^\s@]+@[^\s@]+$/.test(email || '')) return null;
    const want = email.toLowerCase();
    const rows = await all('/dp-members', { workspace_id: wsId, search: email });
    const ids = new Set(rows.filter(m => typeof m.email === 'string' && m.email.trim().toLowerCase() === want)
      .map(m => m.id).filter(id => typeof id === 'string' && id));
    return ids.size === 1 ? [...ids][0] : null;
  });

  /* ── API keys ── */
  // SCM authorises key calls only with the type in the path: /api-keys/{user|service}.
  // /api-keys and /api-keys/{id} are refused (AUTHZ_DENIED) for a workspace-scoped role.
  // Keys come back masked; the full value exists only at creation.
  // One list per workspace and type for 30 s, shared by concurrent requests, so no one person can make the
  // portal call SCM once per click.
  const listType = (ws, type) => cached(`keys:${type}:${ws.id}`, 30_000, () => all(`/api-keys/${type}`, { workspace_id: ws.id }));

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
      // The description is never sent on; only whether it holds a sealed key value for its owner.
      sealed: isSealed(k.description),
    };
  }

  // The description of one of the person's own user keys, for the portal to open a sealed value. Null when
  // the key is not theirs.
  // Read fresh, not from the 30-second list cache, so a key rotated a moment ago opens to its new value.
  async function ownKeyDescription(ws, keyId) {
    if (!ws.gatewayUserId) return null;
    const k = (await all('/api-keys/user', { workspace_id: ws.id })).find(x => x.id === keyId && x.user_id === ws.gatewayUserId);
    return k ? String(k.description || '') : null;
  }

  /* ── User key writes: the console's key admin account only (KEY_ADMIN_ROUTES; any other list refuses them) ── */
  const wsQuery = wsId => ({ query: { workspace_id: wsId } });
  const forgetKeys = wsId => cache.delete(`keys:user:${wsId}`);
  const userKeys = {
    get: (wsId, id) => mgmt('GET', `/api-keys/user/${id}`, wsQuery(wsId)),
    create: (wsId, body) => mgmt('POST', '/api-keys/user', { ...wsQuery(wsId), body: { ...body, workspace_id: wsId } }).finally(() => forgetKeys(wsId)),
    update: (wsId, id, body) => mgmt('PUT', `/api-keys/user/${id}`, { ...wsQuery(wsId), body }).finally(() => forgetKeys(wsId)),
    // The old value keeps working for 30 minutes, the shortest window the gateway takes.
    rotate: (wsId, id) => mgmt('POST', `/api-keys/user/${id}/rotate`, { ...wsQuery(wsId), body: { key_transition_period_ms: 1_800_000 } }).finally(() => forgetKeys(wsId)),
    remove: (wsId, id) => mgmt('DELETE', `/api-keys/user/${id}`, wsQuery(wsId)).finally(() => forgetKeys(wsId)),
    // Whether this account may write keys, asked with a create the gateway cannot accept (no workspace in the
    // body): a role that may write gets 404, View Only gets 403, and nothing is made. Verified live.
    async canWrite(wsId) {
      try {
        const made = await mgmt('POST', '/api-keys/user', { ...wsQuery(wsId), body: {}, quiet: true });
        if (made?.id) await userKeys.remove(wsId, made.id).catch(() => {});
        return true;
      } catch (err) {
        if (err.upstream === 401 || err.upstream === 403) return false;
        if (err.status === 400 || err.status === 404) return true;
        throw err;
      }
    },
  };

  // scope 'mine': ws.gatewayUserId's user keys. 'all': every user and service key in the workspace.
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

  // The person's own usage: records from their keys or tagged with their email.
  async function overview(ws, user) {
    const now = Date.now();
    const [cur, prev, mine] = await Promise.all([logs(ws, now - 30 * DAY, now), logs(ws, now - 60 * DAY, now - 30 * DAY), listKeys(ws, 'mine')]);
    const ids = new Set(mine.map(k => k.id));
    const pick = rs => rs.filter(r => ids.has(recKey(r)) || recUser(r) === user.email);
    const c = pick(cur.records), p = pick(prev.records);
    const days = new Map();
    for (const r of c) {
      const d = String(recTime(r) || '').slice(0, 10); if (!d) continue;
      const e = days.get(d) || days.set(d, { timestamp: d, requests: 0, cost: 0 }).get(d);
      e.requests++; e.cost += recCost(r);
    }
    // The logs list returns one page, so the numbers cover only that page: hide trends that would
    // compare two partial pages.
    const partial = cur.total > cur.records.length || prev.total > prev.records.length;
    return {
      spend: c.reduce((s, r) => s + recCost(r), 0), spendPrev: partial ? null : p.reduce((s, r) => s + recCost(r), 0),
      requests: c.length, requestsPrev: partial ? null : p.length,
      series: [...days.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
      partial,
    };
  }

  /* ── Catalog ── */
  // Models come from /providers/models: each row names its provider by id, so its gateway name is
  // @<provider slug>/<model slug>. The portal shows no prices, so it never reads the integrations.
  const catalog = ws => cached(`catalog:${ws.id}`, 300_000, async () => {
    const q = { workspace_id: ws.id };
    const [providers, workspaceModels, mcp] = await Promise.all([all('/providers', q), all('/providers/models', q), all('/mcp-servers', q)]);
    const providerById = new Map(providers.map(p => [p.id, p]));
    const models = workspaceModels.flatMap(m => {
      const p = providerById.get(m.provider_details?.id);
      if (!p || m.enabled === false) return [];
      return [{ id: `@${p.slug}/${m.slug}`, provider: p.name || p.slug }];
    }).sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    return {
      models,
      mcpServers: mcp.map(s => ({ slug: s.slug, name: s.name, description: s.description, auth_type: s.auth_type, status: s.status, url: s.url })),
    };
  });

  return {
    // Mints the token ahead of the first request without handing it out.
    warmToken: async () => { await accessToken(); },
    cached, allWorkspaces, freshWorkspaces, wsDetail, listKeys, toKey, logs, overview, catalog,
    memberFor, members, ownKeyDescription, userKeys, allowed, workspaceGroups: cfg.workspaceGroups, userDirectory: cfg.userDirectory,
  };
}
