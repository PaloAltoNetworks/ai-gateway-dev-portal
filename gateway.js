// Everything that talks to Strata Cloud Manager and the Prisma AIRS AI Gateway management APIs.
// The user portal (server.js) and the admin console (admin.js) both use it.
//
// It calls the management APIs with one SCM service-account token (client_credentials, scope
// tsg_id:<TSG>), minted and refreshed here. Nothing here writes to AI Gateway: every management call
// is a GET on READ_ROUTES. Every route was checked against a live tenant; see API-FINDINGS.md.
import fs from 'node:fs';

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
const SEG = '[A-Za-z0-9_-]{1,128}';
const PAGED = ['workspace_id', 'page_size', 'current_page'];
const route = (method, plane, path, query) => Object.freeze({ method, plane, path, query: Object.freeze(query) });
export const READ_ROUTES = Object.freeze([
  route('GET', 'workspace', /^\/workspaces$/, ['limit', 'offset']),
  route('GET', 'control', new RegExp(`^/workspaces/${SEG}$`), ['workspace_id']),
  route('GET', 'control', /^\/api-keys\/(user|service)$/, PAGED),
  route('GET', 'control', /^\/(providers|providers\/models|integrations|mcp-servers)$/, PAGED),
  route('GET', 'control', new RegExp(`^/integrations/${SEG}/models$`), ['workspace_id']),
  route('GET', 'control', /^\/logs$/, ['workspace_id', 'timeOfGenerationMin', 'timeOfGenerationMax']),
]);

// The allowlist entry for a call, or null. keys: the query keys it sets; hasBody: whether it sends one.
export function allowedCall(method, plane, path, keys = [], hasBody = false) {
  const r = READ_ROUTES.find(r => r.method === method && r.plane === plane && typeof path === 'string' && r.path.test(path));
  return r && !hasBody && keys.every(k => r.query.includes(k)) ? r : null;
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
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
export function createGateway(cfg) {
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
        method: 'POST', redirect: 'error',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: 'Basic ' + Buffer.from(`${cfg.scm.clientId}:${cfg.scm.clientSecret}`).toString('base64'),
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${cfg.scm.tsgId}` }),
      });
      if (!r.ok) {
        console.error(`SCM token request -> ${r.status} ${(await r.text()).slice(0, 300)}`);
        // authStatus lets the admin console's setup check say what was wrong; the browser gets the message.
        throw Object.assign(new HttpError(502, 'Could not load your data. Try again later.'), { authStatus: r.status });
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
    const keys = Object.keys(query || {}).filter(k => query[k] != null);
    const base = planeBase[plane];
    const url = base && allowedCall(method, plane, path, keys, body !== undefined) && new URL(base.href + path);
    if (!url || url.origin !== base.origin || url.pathname !== base.pathname + path) {
      console.error(`Refused a management call that is not on the allowlist: ${method} ${plane} ${String(path).slice(0, 200)}`);
      throw new HttpError(500, 'Something went wrong. Try again later.');
    }
    for (const k of keys) url.searchParams.set(k, query[k]);
    const bearer = await accessToken();
    const r = await fetch(url, {
      method, redirect: 'error',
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
    if ([400, 404, 409, 422].includes(r.status)) throw new HttpError(r.status, msg || 'Strata Cloud Manager rejected the request');
    // A backend 403 with an AB code is AI Gateway's answer about the request, not an outage.
    if (r.status === 403 && /^AB\d+$/.test(code || '')) throw new HttpError(409, msg || 'AI Gateway refused the request');
    // 401/403 here mean the service account lacks a role on this workspace; not the user's fault.
    throw new HttpError(502, 'Could not load your data. Try again later.');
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
  // detail adds the slug and the gateway members. Both rarely change and every sign-in needs them,
  // so a slow or failing SCM never holds a request up while a copy under an hour old exists.
  // The trade-off: someone removed from a workspace's members keeps matching until the next refresh.
  const fetchWorkspaces = async () => {
    const rows = [];
    for (let offset = 0; ; offset += 100) {
      const r = await mgmt('GET', '/workspaces', { plane: 'workspace', query: { limit: 100, offset } });
      rows.push(...(r.workspaces || []));
      if ((r.workspaces || []).length < 100 || rows.length >= (r.total_count ?? Infinity)) return rows;
    }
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
  // The person's gateway user ID: from the workspace's member list, else from the admin's directory.
  const memberFor = (detail, email) => {
    const m = (detail.users || []).find(u => String(u.email || '').toLowerCase() === email);
    if (m) return m.user_id || m.id;
    return cfg.userDirectory[email] || null;
  };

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
  const perMillion = c => (c == null ? null : c * 10_000);  // cents per token → USD per 1M tokens
  // Models come from /providers/models, which a workspace role may read: each row names its provider by id,
  // so its gateway name is @<provider slug>/<model slug>. Prices live on the integration's model list, which
  // is organisation-level and refused (403) to a workspace role; they are added only when that list answers.
  const catalog = ws => cached(`catalog:${ws.id}`, 300_000, async () => {
    const q = { workspace_id: ws.id };
    const [providers, integrations, workspaceModels, mcp] = await Promise.all([
      all('/providers', q), all('/integrations', q), all('/providers/models', q), all('/mcp-servers', q),
    ]);
    const providerById = new Map(providers.map(p => [p.id, p]));
    const integrationById = new Map(integrations.flatMap(i => [[i.id, i], [i.slug, i]]));
    const priced = new Map();   // provider id -> Map(model slug -> integration model), when the org-level list answers
    await Promise.all(providers.map(async p => {
      const integ = integrationById.get(p.integration_id) || integrationById.get(p.integration_slug);
      if (!integ) return;
      try {
        const r = await mgmt('GET', `/integrations/${encodeURIComponent(integ.slug)}/models`, { query: q });
        priced.set(p.id, new Map((r.models || r.data || []).map(m => [m.slug, m])));
      } catch { /* a workspace role cannot read it: no prices */ }
    }));
    const models = workspaceModels.flatMap(m => {
      const p = providerById.get(m.provider_details?.id);
      if (!p) return [];
      const info = priced.get(p.id)?.get(m.slug);
      if (info?.enabled === false) return [];
      return [{
        id: `@${p.slug}/${m.slug}`, provider: p.name || p.slug,
        input: perMillion(info?.pricing_config?.pay_as_you_go?.request_token?.price),
        output: perMillion(info?.pricing_config?.pay_as_you_go?.response_token?.price),
      }];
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
    memberFor, allowed, workspaceGroups: cfg.workspaceGroups, userDirectory: cfg.userDirectory,
  };
}
