// Everything that talks to Strata Cloud Manager and the Prisma AIRS AI Gateway management APIs.
// The developer portal (server.js) and the admin console (admin.js) both use it.
//
// It calls the management APIs with one SCM service-account token (client_credentials, scope
// tsg_id:<TSG>), minted and refreshed here. Nothing here writes to AI Gateway: every management call
// is a GET. Every route was checked against a live tenant; see API-FINDINGS.md.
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

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// The gateway settings from the developer portal's environment variables. The admin console uses
// this too (on the variables it generates), so both apps read the same settings the same way.
export function gatewayConfigFromEnv(env) {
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
export function createGateway(cfg) {
  cfg = { ...cfg, userDirectory: cfg.userDirectory || {}, workspaceGroups: cfg.workspaceGroups || null };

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
        // authStatus lets the admin console's setup check say what was wrong; the browser gets the message.
        throw Object.assign(new HttpError(502, 'The management plane is unavailable. Try again later.'), { authStatus: r.status });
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

  /* ── Members (admin): gateway members, the admin's directory, and anyone else holding a user key ── */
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

  return {
    accessToken, mgmt, all, cached, allWorkspaces, wsDetail, listKeys, toKey, logs, overview, members, catalog,
    memberFor, allowed, workspaceGroups: cfg.workspaceGroups, userDirectory: cfg.userDirectory,
  };
}
