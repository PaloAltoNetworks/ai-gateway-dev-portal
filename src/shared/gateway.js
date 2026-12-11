// Everything that talks to Strata Cloud Manager and the Prisma AIRS AI Gateway management APIs.
// The user portal (server.js) and the admin console (admin.js) both use it.
//
// It calls the management APIs with one SCM service-account token (client_credentials, scope
// tsg_id:<TSG>), minted and refreshed here. The user portal and the console's main account only read: every
// call is a GET on PORTAL_ROUTES or CONSOLE_ROUTES. Only the console's optional key admin account, on
// KEY_ADMIN_ROUTES, writes: keys, and the organisation's JWT signing keys. Every route was checked against a
// live tenant; see dev/management-api.md.
import fs from 'node:fs';
import { isSealed, sealId } from './seal.js';

const DAY = 86_400_000;
const num = v => Number(v) || 0;
const iso = t => new Date(t).toISOString().slice(0, 19) + 'Z';
const trim = u => (u || '').replace(/\/$/, '');

export const DEFAULT_ENDPOINTS = {
  authUrl: 'https://auth.apps.paloaltonetworks.com/oauth2/access_token',
  apiBase: 'https://api.apps.paloaltonetworks.com/ai_gw',
  workspaceUrl: 'https://api.sase.paloaltonetworks.com/airs/workspace/v1',
  // Cloud Identity Engine and IAM: only the admin console calls them.
  cieUrl: 'https://api.sase.paloaltonetworks.com/cie',
  iamUrl: 'https://api.sase.paloaltonetworks.com/iam/v1',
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
// The user portal's calls. A person sees their own user keys, and the service keys handed to them (by a
// default-metadata label, SERVICE_KEY_METADATA), so it reads both lists.
export const PORTAL_ROUTES = Object.freeze([
  route('GET', 'workspace', /^\/workspaces$/, ['limit', 'offset']),
  route('GET', 'control', new RegExp(`^/workspaces/${SEG}$`), ['workspace_id']),
  route('GET', 'control', /^\/api-keys\/(user|service)$/, PAGED),
  route('GET', 'control', /^\/(providers|providers\/models|mcp-servers)$/, PAGED),
  route('GET', 'control', /^\/logs$/, ['workspace_id', 'timeOfGenerationMin', 'timeOfGenerationMax']),
  // The workspace's directory-provisioned members, searched by the signed-in person's email: their gateway user ID.
  route('GET', 'control', /^\/dp-members$/, ['workspace_id', 'search', 'page_size', 'current_page']),
]);
// The admin console reads the same lists, and what its scan of the tenant needs (scan.js): directory sync, the
// Cloud Identity Engine's directories, the organisation's JWT trust (only the trust fields leave gateway.js) and
// who holds which role. View Only Administrator reads all of these. The user portal never gets them.
const AUTH_SETTINGS = new RegExp(`^/organisations/${SEG}/auth-settings$`);
export const SCAN_ROUTES = Object.freeze([
  route('GET', 'admin', /^\/directory-sync(\/status|\/domains|\/group-workspace-mappings)?$/, []),
  route('GET', 'admin', /^\/directory-sync\/groups$/, ['page', 'page_size']),
  route('GET', 'admin', AUTH_SETTINGS, []),
  route('GET', 'cie', /^\/directory-sync\/v1\/domains$/, []),
  route('GET', 'iam', /^\/access_policies$/, []),
]);
export const CONSOLE_ROUTES = Object.freeze([...PORTAL_ROUTES, ...SCAN_ROUTES]);
export const READ_ROUTES = PORTAL_ROUTES;
// The console's optional key admin account (a Superuser) also makes, changes, rotates and deletes user keys,
// makes service keys and changes and rotates them to hand them off (never deletes one), and reads and changes the
// organisation's auth settings on the admin plane, for JWT signing keys.
// The user portal never gets this list, and never holds that account.
const USER_KEY = new RegExp(`^/api-keys/user/${SEG}$`);
const SERVICE_KEY = new RegExp(`^/api-keys/service/${SEG}$`);
export const KEY_ADMIN_ROUTES = Object.freeze([...CONSOLE_ROUTES,
  route('POST', 'control', /^\/api-keys\/user$/, ['workspace_id'], { body: true }),
  route('GET', 'control', USER_KEY, ['workspace_id']),
  route('PUT', 'control', USER_KEY, ['workspace_id'], { body: true }),
  route('POST', 'control', new RegExp(`^/api-keys/user/${SEG}/rotate$`), ['workspace_id'], { body: true }),
  route('DELETE', 'control', USER_KEY, ['workspace_id']),
  route('POST', 'control', /^\/api-keys\/service$/, ['workspace_id'], { body: true }),
  route('GET', 'control', SERVICE_KEY, ['workspace_id']),
  route('PUT', 'control', SERVICE_KEY, ['workspace_id'], { body: true }),
  route('POST', 'control', new RegExp(`^/api-keys/service/${SEG}/rotate$`), ['workspace_id'], { body: true }),
  route('PUT', 'admin', AUTH_SETTINGS, [], { body: true }),
]);

// Setup's own changes to the tenant, made with the console's Superuser (the key admin account) and only from setup:
// AI Gateway directory sync (connect, group → workspace mappings, a full sync; disconnect only for a demo tenant
// the console connected), workspaces and the scopes they need, and the people and groups of the console's own
// Cloud Identity Engine directory, and the user portal's own View Only account (made in IAM, given View Only
// Administrator on the tenant and nothing else). Every route was tried live (dev/management-api.md). The user portal never
// gets this list.
const MAPPING = new RegExp(`^/directory-sync/group-workspace-mappings/${SEG}$`);
const CIE_DIR = '/directory-sync/v1/cie-directory';
export const ONBOARD_ROUTES = Object.freeze([...KEY_ADMIN_ROUTES,
  route('PUT', 'admin', /^\/directory-sync$/, [], { body: true }),
  route('DELETE', 'admin', /^\/directory-sync$/, []),
  route('POST', 'admin', /^\/directory-sync\/group-workspace-mappings$/, [], { body: true }),
  route('DELETE', 'admin', MAPPING, []),
  route('POST', 'admin', /^\/directory-sync\/force-sync$/, [], { body: true }),
  route('GET', 'iam', /^\/scopes$/, []),
  route('POST', 'iam', /^\/scopes$/, [], { body: true }),
  route('POST', 'workspace', /^\/workspaces$/, [], { body: true }),
  route('POST', 'cie', new RegExp(`^${CIE_DIR}$`), [], { body: true }),
  route('GET', 'cie', new RegExp(`^${CIE_DIR}/users$`), ['directoryId', 'startIndex', 'count']),
  route('POST', 'cie', new RegExp(`^${CIE_DIR}/users$`), [], { body: true }),
  route('DELETE', 'cie', new RegExp(`^${CIE_DIR}/users$`), [], { body: true }),
  route('POST', 'cie', new RegExp(`^${CIE_DIR}/groups$`), [], { body: true }),
  route('GET', 'cie', new RegExp(`^${CIE_DIR}/groupId$`), ['directoryId', 'groupName']),
  route('PATCH', 'cie', new RegExp(`^${CIE_DIR}/groups/${SEG}$`), [], { body: true }),
  route('DELETE', 'cie', new RegExp(`^${CIE_DIR}/groups/${SEG}$`), [], { body: true }),
  route('POST', 'iam', /^\/service_accounts$/, [], { body: true }),
  route('POST', 'iam', /^\/access_policies$/, [], { body: true }),
  route('DELETE', 'iam', new RegExp(`^/service_accounts/${SEG}$`), []),
]);

/* ── Service keys handed to people ── */
// SERVICE_KEY_METADATA names default-metadata keys (service_owner, say). A service key that carries one of them
// belongs to the people its value names: an email, or an identifier SERVICE_KEY_OWNERS maps to emails. A value
// may list several, split by commas, semicolons or spaces.
export const METADATA_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export const isOwnerEmail = v => typeof v === 'string' && EMAIL.test(v);
export function parseServiceKeys(metadataSrc, ownersSrc) {
  const metadataKeys = [...new Set(String(metadataSrc || '').split(',').map(x => x.trim()).filter(Boolean))];
  const bad = metadataKeys.find(k => !METADATA_KEY.test(k));
  if (bad) throw new Error(`SERVICE_KEY_METADATA has "${bad}", which is not a metadata key name (letters, digits, '.', '-', '_')`);
  const owners = Object.create(null);   // no prototype: an identifier such as __proto__ is just a name
  if (ownersSrc) {
    let parsed;
    try { parsed = JSON.parse(ownersSrc); } catch { throw new Error('SERVICE_KEY_OWNERS must be JSON, for example {"team-payments":["ana@example.com"]}'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('SERVICE_KEY_OWNERS must be a JSON object');
    for (const [id, v] of Object.entries(parsed)) {
      const emails = [].concat(v).map(e => String(e).trim().toLowerCase());
      if (!emails.every(isOwnerEmail)) throw new Error(`SERVICE_KEY_OWNERS maps "${id}" to something that is not an email`);
      owners[id.trim().toLowerCase()] = [...new Set([...(owners[id.trim().toLowerCase()] || []), ...emails])];
    }
  }
  return { metadataKeys, owners };
}
// [{ key, value, emails, unknown }] for each configured metadata key a service key carries. unknown: the
// identifiers in the value that are not emails and that SERVICE_KEY_OWNERS does not map.
export function serviceKeyLabels(metadata, { metadataKeys = [], owners = {} } = {}) {
  const out = [];
  for (const key of metadataKeys) {
    const raw = metadata?.[key];
    if (raw == null || String(raw).trim() === '') continue;
    const value = String(raw).trim();
    const emails = new Set(), unknown = [];
    for (const t of value.split(/[\s,;]+/).filter(Boolean).map(x => x.toLowerCase())) {
      const mapped = Object.hasOwn(owners, t) && Array.isArray(owners[t]) ? owners[t] : null;
      if (isOwnerEmail(t)) emails.add(t);
      else if (!mapped) unknown.push(t);
      for (const e of mapped || []) emails.add(e);
    }
    out.push({ key, value, emails: [...emails], unknown });
  }
  return out;
}

// The allowlist entry for a call, or null. keys: the query keys it sets; hasBody: whether it sends one.
export function allowedCall(method, plane, path, keys = [], hasBody = false, routes = PORTAL_ROUTES) {
  const r = routes.find(r => r.method === method && r.plane === plane && typeof path === 'string' && r.path.test(path));
  return r && (!hasBody || r.body) && keys.every(k => r.query.includes(k)) ? r : null;
}

// code: a stable name for the error, sent with the sentence in every JSON error (AX: scripts and agents
// branch on the code, people read the sentence).
export class HttpError extends Error {
  constructor(status, message, code = HTTP_CODES[status] || 'ERROR') { super(message); this.status = status; this.code = code; }
}
const HTTP_CODES = { 400: 'BAD_REQUEST', 401: 'SIGNED_OUT', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 429: 'RATE_LIMITED', 500: 'INTERNAL', 502: 'UPSTREAM', 504: 'TIMEOUT' };
// A fetch that timed out or never connected, as an HttpError the handlers answer with a sentence. cause keeps
// the original error, so the admin console can say why (refused, DNS, TLS).
export const upstreamError = (err, seconds) => (err?.name === 'TimeoutError' || err?.name === 'AbortError'
  ? Object.assign(new HttpError(504, 'Strata Cloud Manager did not answer in time. Try again later.', 'TIMEOUT'), { seconds, cause: err })
  : Object.assign(new HttpError(502, 'Could not reach Strata Cloud Manager. Try again later.', 'NETWORK'), { cause: err }));
// How long one management call may take, in seconds. The 30-day /logs query gets longer; both are unmeasured
// guesses. Tests pass shorter ones to createGateway.
export const TIMEOUTS = Object.freeze({ call: 15, logs: 30, token: 10 });

/** Where the service-account token is. One variable holds it: null, { promise } while minting, or { value, exp }. */
export const TOKEN_STATES = Object.freeze(['none', 'minting', 'valid', 'expired']);
export const tokenState = (t, now = Date.now()) => (!t ? 'none' : t.promise ? 'minting' : t.exp > now ? 'valid' : 'expired');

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
  for (const [name, v] of [['SCM_AUTH_URL', env.SCM_AUTH_URL], ['AIGW_API_BASE_URL', env.AIGW_API_BASE_URL], ['WORKSPACE_API_URL', env.WORKSPACE_API_URL],
    ['CIE_API_URL', env.CIE_API_URL], ['IAM_API_URL', env.IAM_API_URL]]) {
    if (v && !trustedEndpoint(v)) throw new Error(`${name} must be an https:// address on paloaltonetworks.com`);
  }
  return {
    scm: {
      clientId: env.SCM_CLIENT_ID, clientSecret: env.SCM_CLIENT_SECRET, tsgId: env.SCM_TSG_ID,
      authUrl: env.SCM_AUTH_URL || DEFAULT_ENDPOINTS.authUrl,
    },
    planes: {
      control: `${trim(env.AIGW_API_BASE_URL || DEFAULT_ENDPOINTS.apiBase)}/v2`,
      admin: `${trim(env.AIGW_API_BASE_URL || DEFAULT_ENDPOINTS.apiBase)}/admin/v2`,
      workspace: trim(env.WORKSPACE_API_URL || DEFAULT_ENDPOINTS.workspaceUrl),
      cie: trim(env.CIE_API_URL || DEFAULT_ENDPOINTS.cieUrl),
      iam: trim(env.IAM_API_URL || DEFAULT_ENDPOINTS.iamUrl),
    },
    userDirectory,
    serviceKeys: parseServiceKeys(env.SERVICE_KEY_METADATA, env.SERVICE_KEY_OWNERS),
  };
}

// cfg = { scm:{clientId, clientSecret, tsgId, authUrl}, planes:{control, admin, workspace, cie, iam}, userDirectory, serviceKeys }
// The SCM token lives only inside this closure: nothing returned from here hands it out, it is never
// logged, and it is sent only to the configured management APIs, never along a redirect.
export function createGateway(cfg, { routes = PORTAL_ROUTES, timeouts = {} } = {}) {
  cfg = { ...cfg, userDirectory: cfg.userDirectory || {}, serviceKeys: cfg.serviceKeys || { metadataKeys: [], owners: {} } };
  const { call: CALL_SECONDS, logs: LOGS_SECONDS, token: TOKEN_SECONDS } = { ...TIMEOUTS, ...timeouts };
  const planeBase = Object.fromEntries(Object.entries(cfg.planes).map(([k, v]) => [k, new URL(v)]));

  /* ── Small in-memory cache; failures are not cached ── */
  // exp counts from the start of the load. A failed load removes only its own entry, never a newer one.
  const cache = new Map();
  const cached = (key, ttlMs, fn) => {
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    if (cache.size > 500) for (const [k, v] of cache) if (v.exp <= Date.now()) cache.delete(k);
    const value = fn();
    cache.set(key, { value, exp: Date.now() + ttlMs });
    value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
    return value;
  };

  // Stale-while-revalidate. A key is absent, fresh (younger than ttl), stale (served while one background
  // request refreshes it), in backoff (stale, and a refresh failed under 30 s ago, so none is started) or
  // expired (older than maxStale: callers wait for SCM). A result is stored only if its request started
  // after the stored copy's did, so an older request finishing late cannot overwrite a newer copy.
  const lastGood = new Map(), inflight = new Map(), failedAt = new Map();
  const BACKOFF_MS = 30_000;
  const refresh = (key, fn, { join = true } = {}) => {
    if (join && inflight.has(key)) return inflight.get(key);
    const startedAt = Date.now();
    const p = (async () => fn())()
      .then(value => {
        if (startedAt >= (lastGood.get(key)?.startedAt ?? 0)) lastGood.set(key, { value, at: Date.now(), startedAt });
        if (failedAt.delete(key)) console.error(`Refreshing ${key} works again.`);
        return value;
      }, err => {
        if (!failedAt.has(key)) console.error(`Refreshing ${key} failed; trying again in 30 s at the earliest: ${err.message}`);
        failedAt.set(key, Date.now());
        throw err;
      })
      .finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
    inflight.set(key, p);
    return p;
  };
  const swr = (key, ttlMs, maxStaleMs, fn) => {
    const hit = lastGood.get(key), age = hit ? Date.now() - hit.at : Infinity;
    if (age < ttlMs) return Promise.resolve(hit.value);
    if (age < maxStaleMs) {
      if (Date.now() - (failedAt.get(key) ?? 0) >= BACKOFF_MS) {
        refresh(key, fn).catch(err => console.error(`Refreshing ${key} failed, still serving the copy from ${Math.round(age / 1000)} s ago: ${err.message}`));
      }
      return Promise.resolve(hit.value);
    }
    return refresh(key, fn);
  };

  /* ── SCM access token: client_credentials for the service account, scoped to one TSG ── */
  // Tokens last 15 minutes (expires_in 900). Keep one in memory and refresh it a minute early.
  //   none | expired  NEED → minting (concurrent callers share the one request)
  //   minting         answer with a token → valid; refused, timed out (10 s), unreachable or no token → none
  //   valid           a 401 for this very token → none (parallel 401s share one re-mint)
  // lastAuthStatus: the HTTP status of the last refused mint, cleared by a good one.
  let token = null, lastAuthStatus = null;
  const accessToken = () => {
    const state = tokenState(token);
    if (state === 'valid') return Promise.resolve(token.value);
    if (state === 'minting') return token.promise.then(t => t.value);
    const entry = {};
    entry.promise = (async () => {
      let r;
      try {
        r = await fetch(cfg.scm.authUrl, {
          // verbose: false, so Bun's BUN_CONFIG_VERBOSE_FETCH debug switch cannot print the credentials.
          method: 'POST', redirect: 'error', verbose: false, signal: AbortSignal.timeout(TOKEN_SECONDS * 1000),
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            authorization: 'Basic ' + Buffer.from(`${cfg.scm.clientId}:${cfg.scm.clientSecret}`).toString('base64'),
          },
          body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${cfg.scm.tsgId}` }),
        });
      } catch (err) { throw upstreamError(err, TOKEN_SECONDS); }
      if (!r.ok) {
        lastAuthStatus = r.status;
        console.error(`SCM token request -> ${r.status} ${(await r.text().catch(() => '')).slice(0, 300)}`);
        // authStatus lets the admin console's setup check say what was wrong; the browser gets the message.
        throw Object.assign(new HttpError(502, 'Strata Cloud Manager did not answer.', 'SCM_AUTH'), { authStatus: r.status });
      }
      let t;
      try { t = await r.json(); } catch (err) { throw upstreamError(err, TOKEN_SECONDS); }
      if (typeof t?.access_token !== 'string' || !t.access_token) {
        console.error('SCM token request -> 200 without an access_token');
        throw new HttpError(502, 'Strata Cloud Manager did not answer.', 'BAD_TOKEN_RESPONSE');
      }
      lastAuthStatus = null;
      return { value: t.access_token, exp: Date.now() + (num(t.expires_in) || 900) * 1000 - 60_000 };
    })();
    token = entry;
    entry.promise.then(t => { if (token === entry) token = t; }, () => { if (token === entry) token = null; });
    return entry.promise.then(t => t.value);
  };

  /* ── Management API client ── */
  // plane: 'control' (/ai_gw/v2), 'admin' (/ai_gw/admin/v2, organisation settings), 'workspace' (Workspace
  // Service), 'cie' (Cloud Identity Engine) or 'iam'. Every control-plane call is workspace-scoped: SCM authorises
  // it against the role on that workspace's scope.
  // quiet: an answer that is expected to fail (the key admin's write check) is not logged as an error.
  async function mgmt(method, path, { query, body, plane = 'control', quiet = false, seconds = CALL_SECONDS } = {}, retried = false) {
    const keys = Object.keys(query || {}).filter(k => query[k] != null);
    const base = planeBase[plane];
    const url = base && allowedCall(method, plane, path, keys, body !== undefined, routes) && new URL(base.href + path);
    if (!url || url.origin !== base.origin || url.pathname !== base.pathname + path) {
      console.error(`Refused a management call that is not on the allowlist: ${method} ${plane} ${String(path).slice(0, 200)}`);
      throw new HttpError(500, 'Something went wrong. Try again later.', 'NOT_ALLOWED');
    }
    for (const k of keys) url.searchParams.set(k, query[k]);
    const bearer = await accessToken();
    // The signal covers the body as well as the headers.
    const signal = AbortSignal.timeout(seconds * 1000);
    let r, text;
    try {
      r = await fetch(url, {
        method, redirect: 'error', verbose: false, signal,
        headers: { authorization: `Bearer ${bearer}`, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
      // A token can be revoked or expire early; mint a new one and try once more. Only drop the
      // cached token if it is the one that was rejected, so parallel 401s share one refresh.
      if (r.status === 401 && !retried) {
        await r.body?.cancel();
        if (tokenState(token) === 'valid' && token.value === bearer) token = null;
        return mgmt(method, path, { query, body, plane, quiet, seconds }, true);
      }
      text = await r.text();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (!quiet) console.error(`management API ${method} ${url.pathname} -> ${err.name === 'TimeoutError' ? `no answer in ${seconds} s` : err.message}`);
      throw upstreamError(err, seconds);
    }
    if (r.ok) return text ? JSON.parse(text) : {};
    if (!quiet) console.error(`management API ${method} ${url.pathname} -> ${r.status} ${text.slice(0, 300)}`);
    // Backend errors look like {success:false,data:{message,errorCode}}; SCM's own like {error:{code}}.
    let msg, code; try { const j = JSON.parse(text); msg = j.message || j.data?.message; code = j.data?.errorCode; } catch {}
    // Fixed messages only: what SCM says stays in the server log above (detail), never in a response.
    if ([400, 404, 409, 422].includes(r.status)) throw Object.assign(new HttpError(r.status, 'Strata Cloud Manager rejected the request.', 'UPSTREAM_REJECTED'), { detail: msg });
    // A backend 403 with an AB code is AI Gateway's answer about the request, not an outage.
    if (r.status === 403 && /^AB\d+$/.test(code || '')) throw Object.assign(new HttpError(409, 'AI Gateway refused the request.', 'GATEWAY_REFUSED'), { detail: msg });
    // 401/403 here mean the service account lacks a role on this workspace; not the user's fault. upstream
    // lets the admin console say so.
    throw Object.assign(new HttpError(502, 'Strata Cloud Manager did not answer.', r.status === 401 || r.status === 403 ? 'SCM_DENIED' : 'UPSTREAM'), { upstream: r.status });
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
  // Setup's check starts its own request rather than joining an older one, so it sees the account as saved now.
  const freshWorkspaces = () => refresh('workspaces', fetchWorkspaces, { join: false });
  const wsDetail = id => swr(`ws:${id}`, 60_000, 3_600_000, () => mgmt('GET', `/workspaces/${encodeURIComponent(id)}`, { query: { workspace_id: id } }));

  // A person sees a workspace only when they are a member of it, and the member's ID is the user ID their
  // keys belong to. Member means one of: in the workspace's member list (users[]), synced into it from the
  // customer's directory (lookupUser), or added by hand in setup (USER_DIRECTORY) and holding a user key
  // there. Resolves to the ID, or null for "not a member". Rejects when Strata Cloud Manager could not say.
  // A slow lookup must not hold the page: after LOOKUP_WAIT_MS the workspace counts as "could not say", and
  // the lookup finishes behind it, so the next visit has the answer.
  const LOOKUP_WAIT_MS = 2_000;
  const membership = async (detail, email) => {
    const m = (detail.users || []).find(u => String(u.email || '').toLowerCase() === email);
    if (m) return m.user_id || m.id;
    if (!detail.id) return null;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new HttpError(504, 'Strata Cloud Manager is slow to say who is in this workspace.', 'TIMEOUT')), LOOKUP_WAIT_MS); });
    const synced = await Promise.race([lookupUser(detail.id, email), late]).finally(() => clearTimeout(timer));
    if (synced) return synced;
    const byHand = cfg.userDirectory[email];
    if (!byHand) return null;
    // A hand-made entry never claims someone the directory names under another email. The
    // workspace's members are read once per 10 minutes, and only for people mapped by hand.
    const named = await swr(`members:${detail.id}`, 600_000, DAY, () => members(detail.id));
    if (named.some(m => m.id === byHand && typeof m.email === 'string' && m.email.trim() && m.email.trim().toLowerCase() !== email)) return null;
    if ((await listType({ id: detail.id }, 'user')).some(k => k.user_id === byHand)) return byHand;
    return null;
  };

  // The gateway's directory-provisioned members: the people synced into a workspace from the customer's
  // directory, each with their email and the user ID their user keys are bound to (verified live with View
  // Only; see dev/management-api.md). search is a case-insensitive substring match, so a search for ana@example.com
  // also returns diana@example.com: only a row whose own email is exactly the person's counts, and exactly one
  // ID must be left. One GET (more only past 100 matches); the answer is served for a day while it refreshes
  // every 10 minutes behind the request.
  const lookupUser = (wsId, email) => swr(`lookup:${wsId}:${email}`, 600_000, DAY, async () => {
    if (!/^[^\s@]+@[^\s@]+$/.test(email || '')) return null;
    const want = email.toLowerCase();
    const rows = await all('/dp-members', { workspace_id: wsId, search: email });
    const ids = new Set(rows.filter(m => typeof m.email === 'string' && m.email.trim().toLowerCase() === want)
      .map(m => m.id).filter(id => typeof id === 'string' && id));
    return ids.size === 1 ? [...ids][0] : null;
  });
  // Everyone synced into a workspace, for the admin console's People step. Never cached: an admin who just
  // mapped a group in Strata Cloud Manager checks again and expects to see it.
  const members = wsId => all('/dp-members', { workspace_id: wsId });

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
      // The description is never sent on; only whether it holds a sealed key value for its owner, and a short
      // name for that value (the user portal keeps it to itself, to know whether it has been shown).
      sealed: isSealed(k.description), sealId: sealId(k.description),
    };
  }

  // One of the person's own user keys, for the portal to open its sealed value: { description, sealed }, where
  // sealed names every sealed value now on a key in the workspace (`<key>/<seal>`). Null when the key is not theirs.
  // Read fresh, not from the 30-second list cache, so a key rotated a moment ago opens to its new value.
  async function ownSealedKey(ws, keyId) {
    if (!ws.gatewayUserId) return null;
    const keys = await all('/api-keys/user', { workspace_id: ws.id });
    const k = keys.find(x => x.id === keyId && x.user_id === ws.gatewayUserId);
    if (!k) return null;
    const sealed = new Set(keys.map(x => [x.id, sealId(x.description)]).filter(([, s]) => s).map(([id, s]) => `${id}/${s}`));
    return { description: String(k.description || ''), sealed };
  }

  /* ── Service keys with a configured label: who each belongs to ── */
  // [{ ...toKey, labels }] for the workspace's service keys that carry one of the metadata keys in settings
  // (SERVICE_KEY_METADATA by default; the console passes its own while the admin tries settings out).
  async function labelledServiceKeys(ws, settings = cfg.serviceKeys) {
    if (!settings.metadataKeys.length) return [];
    return (await listType(ws, 'service'))
      .map(k => ({ ...toKey(k), labels: serviceKeyLabels(k.defaults?.metadata, settings) }))
      .filter(k => k.labels.length);
  }
  // One service key read fresh, so a key rotated a moment ago opens to its new value: { description, labels },
  // or null when it carries no configured label.
  async function sealedServiceKey(ws, keyId) {
    if (!cfg.serviceKeys.metadataKeys.length) return null;
    const k = (await all('/api-keys/service', { workspace_id: ws.id })).find(x => x.id === keyId);
    const labels = k ? serviceKeyLabels(k.defaults?.metadata, cfg.serviceKeys) : [];
    return labels.length ? { description: String(k.description || ''), labels } : null;
  }

  /* ── User key writes: the console's key admin account only (KEY_ADMIN_ROUTES; any other list refuses them) ── */
  const wsQuery = wsId => ({ query: { workspace_id: wsId } });
  const forgetKeys = wsId => { cache.delete(`keys:user:${wsId}`); cache.delete(`keys:service:${wsId}`); };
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
  // Service keys: the key admin makes one, and changes and rotates one to hand it off. It never deletes one.
  const serviceKeys = {
    create: (wsId, body) => mgmt('POST', '/api-keys/service', { ...wsQuery(wsId), body: { ...body, workspace_id: wsId } }).finally(() => forgetKeys(wsId)),
    get: (wsId, id) => mgmt('GET', `/api-keys/service/${id}`, wsQuery(wsId)),
    update: (wsId, id, body) => mgmt('PUT', `/api-keys/service/${id}`, { ...wsQuery(wsId), body }).finally(() => forgetKeys(wsId)),
    rotate: (wsId, id) => mgmt('POST', `/api-keys/service/${id}/rotate`, { ...wsQuery(wsId), body: { key_transition_period_ms: 1_800_000 } }).finally(() => forgetKeys(wsId)),
  };

  /* ── The organisation's JWT signing keys: the console's key admin only (KEY_ADMIN_ROUTES) ── */
  // AI Gateway checks a JWT's signature against the organisation's static JWKS and its JWKS URL, both. The GET
  // answers with every auth setting, credentials included: only the static keys, and whether a JWKS URL is set,
  // leave this function. Only { settings: { jwks } } changes the keys; every other body shape tried is answered
  // 200 and ignored (verified live), so callers read the keys back after writing them. jwks: null clears them.
  const orgKeys = {
    async get(orgId) {
      const a = (await mgmt('GET', `/organisations/${orgId}/auth-settings`, { plane: 'admin' }))?.data?.auth_settings || {};
      return { keys: Array.isArray(a.jwks?.keys) ? a.jwks.keys.filter(k => k && typeof k === 'object') : [], jwksUrl: !!a.jwks_url };
    },
    set: (orgId, keys) => mgmt('PUT', `/organisations/${orgId}/auth-settings`, { plane: 'admin', body: { settings: { jwks: keys.length ? { keys } : null } } }),
  };

  /* ── The tenant, for the admin console's scan (SCAN_ROUTES; scan.js reads these) ── */
  // Never cached: the scan runs after the admin changed something in Strata Cloud Manager.
  const tenant = {
    sync: () => mgmt('GET', '/directory-sync', { plane: 'admin' }),
    syncStatus: () => mgmt('GET', '/directory-sync/status', { plane: 'admin' }),
    syncDomains: () => mgmt('GET', '/directory-sync/domains', { plane: 'admin' }),
    async syncGroups() {
      const rows = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await mgmt('GET', '/directory-sync/groups', { plane: 'admin', query: { page, page_size: 50 } });
        rows.push(...(r.groups || []));
        if ((r.groups || []).length < 50 || rows.length >= (r.total ?? Infinity)) break;
      }
      return rows;
    },
    mappings: async () => (await mgmt('GET', '/directory-sync/group-workspace-mappings', { plane: 'admin' })).mappings || [],
    cieDirectories: async () => (await mgmt('GET', '/directory-sync/v1/domains', { plane: 'cie' })).result || [],
    // An answer without a list is an error, not an empty tenant: the console decides who is a Superuser from it.
    async accessPolicies() {
      const r = await mgmt('GET', '/access_policies', { plane: 'iam' });
      if (!Array.isArray(r?.items)) throw new HttpError(502, 'IAM answered without a list of access policies.');
      return r.items;
    },
    // What the organisation trusts tokens from. The GET also answers with registry credentials and the SCIM token:
    // only the key IDs, the JWKS URL and whether JWT settings exist leave this function.
    async jwtTrust(orgId) {
      const a = (await mgmt('GET', `/organisations/${orgId}/auth-settings`, { plane: 'admin' }))?.data?.auth_settings || {};
      const kids = (Array.isArray(a.jwks?.keys) ? a.jwks.keys : []).map(k => k?.kid).filter(k => typeof k === 'string');
      return { kids, jwksUrl: typeof a.jwks_url === 'string' && a.jwks_url ? a.jwks_url : null, jwtSettings: !!(a.jwt_settings && Object.keys(a.jwt_settings).length) };
    },
    // How many people are synced into a workspace, up to 100.
    memberCount: async wsId => ((await mgmt('GET', '/dp-members', { query: { workspace_id: wsId, page_size: 100, current_page: 0 } })).data || []).length,
  };

  /* ── Setup's changes to the tenant (ONBOARD_ROUTES; onboard.js decides when) ── */
  const onboard = {
    // domains: the one directory AI Gateway syncs from. Answers with the saved settings.
    connect: (domain, attribute) => mgmt('PUT', '/directory-sync', { plane: 'admin', body: { domains: [domain], user_identity_attr: attribute } }),
    addMapping: (groupId, wsId) => mgmt('POST', '/directory-sync/group-workspace-mappings', { plane: 'admin', body: { group_unique_identifier: groupId, workspace_id: wsId } }),
    removeMapping: id => mgmt('DELETE', `/directory-sync/group-workspace-mappings/${id}`, { plane: 'admin' }),
    forceSync: () => mgmt('POST', '/directory-sync/force-sync', { plane: 'admin', body: {} }),
    scopes: async () => (await mgmt('GET', '/scopes', { plane: 'iam' })).items || [],
    createScope: (name, description) => mgmt('POST', '/scopes', { plane: 'iam', body: { name, description } }),
    createWorkspace: (name, description, scopeName) => mgmt('POST', '/workspaces', { plane: 'workspace', body: { name, description, scope_name: scopeName } }),
    // Every mapping and synced person goes with it. Only for a demo tenant the console connected.
    disconnect: () => mgmt('DELETE', '/directory-sync', { plane: 'admin' }),
    // The user portal's own account. The secret comes back only from makeAccount. The only role granted is View Only
    // Administrator on the whole tenant; removing the account takes its policies with it.
    iam: {
      makeAccount: (name, description) => mgmt('POST', '/service_accounts', { plane: 'iam', body: { name, description } }),
      grantViewOnly: (clientId, tsgId) => mgmt('POST', '/access_policies', { plane: 'iam', body: { principal: clientId, resource: `prn:${tsgId}::::`, role: 'view_only_admin' } }),
      removeAccount: id => mgmt('DELETE', `/service_accounts/${id}`, { plane: 'iam' }),
    },
    // The console's own Cloud Identity Engine directory (a CIE Directory): its people and groups, as SCIM records.
    cie: {
      createDirectory: name => mgmt('POST', CIE_DIR, { plane: 'cie', body: { name } }),
      // Each person: id, email, names and groups. The list also answers with a password field, which stays here.
      async users(directoryId) {
        const rows = [];
        for (let page = 0; page < MAX_PAGES; page++) {
          const r = await mgmt('GET', `${CIE_DIR}/users`, { plane: 'cie', query: { directoryId, startIndex: rows.length + 1, count: 100 } });
          const got = Array.isArray(r.Resources) ? r.Resources : [];
          rows.push(...got.map(u => ({ id: u.id, email: String(u.emails?.find(e => e.primary)?.value || u.emails?.[0]?.value || u.userName || '').toLowerCase(),
            firstName: u.name?.givenName || '', lastName: u.name?.familyName || '', groups: (u.groups || []).map(x => ({ id: x.value, name: x.display })) })));
          if (!got.length || rows.length >= (Number(r.totalResults) || 0)) break;
        }
        return rows;
      },
      addUsers: (directoryId, users) => mgmt('POST', `${CIE_DIR}/users`, { plane: 'cie', body: { directoryId, users } }),
      // Each person by ID and email: an ID alone is refused (400 "users[0] must be of type object", then "email is required").
      deleteUsers: (directoryId, users) => mgmt('DELETE', `${CIE_DIR}/users`, { plane: 'cie', body: { directoryId, users: users.map(u => ({ id: u.id, email: u.email })) } }),
      createGroup: (directoryId, displayName) => mgmt('POST', `${CIE_DIR}/groups`, { plane: 'cie', body: { directoryId, displayName } }),
      findGroup: async (directoryId, name) => ((await mgmt('GET', `${CIE_DIR}/groupId`, { plane: 'cie', query: { directoryId, groupName: name } })).Resources || [])
        .find(x => x.displayName === name) || null,
      members: (directoryId, groupId, op, ids) => mgmt('PATCH', `${CIE_DIR}/groups/${groupId}`, { plane: 'cie',
        body: { directoryId, operations: [{ op, path: 'members', value: ids.map(value => ({ value })) }] } }),
      deleteGroup: (directoryId, groupId) => mgmt('DELETE', `${CIE_DIR}/groups/${groupId}`, { plane: 'cie', body: { directoryId } }),
    },
  };

  // scope 'mine': ws.gatewayUserId's user keys.  // scope 'mine': ws.gatewayUserId's user keys. 'users': every user key in the workspace (service keys come
  // from labelledServiceKeys, so a refused service list never hides people's keys).
  async function listKeys(ws, scope) {
    if (scope === 'users') return (await listType(ws, 'user')).map(toKey);
    // The list ignores ?user_id=, so filter here: a person sees only the user keys bound to them.
    if (!ws.gatewayUserId) return [];
    return (await listType(ws, 'user')).filter(k => k.user_id === ws.gatewayUserId).map(toKey);
  }

  /* ── Usage, from the logs list (the analytics routes are not served on /ai_gw/v2) ── */
  async function logs(ws, from, to) {
    const r = await mgmt('GET', '/logs', { query: { workspace_id: ws.id, timeOfGenerationMin: iso(from), timeOfGenerationMax: iso(to) }, seconds: LOGS_SECONDS });
    return { records: r.data?.records || [], total: num(r.data?.total), captured: num(r.data?.capturedTotal) };
  }
  // Field names follow the log record; several spellings are accepted until traffic confirms them. A live record
  // carries _user at the top level and its metadata as two arrays, metadataKey and metadataValue.
  const recKey = r => r.api_key_id ?? r.apiKeyId ?? r.api_key?.id;
  const recCost = r => num(r.cost ?? r.total_cost ?? r.cost_usd);
  const recMeta = (r, k) => r.metadata?.[k] ?? (Array.isArray(r.metadataKey) && r.metadataKey.includes(k) ? r.metadataValue?.[r.metadataKey.indexOf(k)] : undefined);
  const recUser = r => r._user ?? recMeta(r, '_user');
  const recTime = r => r.created_at ?? r.createdAt ?? r.time_of_generation ?? r.timeOfGeneration;

  // The person's own usage: records from their keys or tagged with their email. A JWT call has no key, and the
  // gateway names its caller by the part of the token's email_id before the @ (verified live), so a JWT record
  // counts when that part is the person's. Two people whose addresses differ only after the @ share those records.
  async function overview(ws, user) {
    const now = Date.now();
    const [cur, prev, mine] = await Promise.all([logs(ws, now - 30 * DAY, now), logs(ws, now - 60 * DAY, now - 30 * DAY), listKeys(ws, 'mine')]);
    const ids = new Set(mine.map(k => k.id));
    const local = user.email.split('@')[0];
    const pick = rs => rs.filter(r => ids.has(recKey(r)) || recUser(r) === user.email || (recMeta(r, 'auth_type') === 'JWT' && recUser(r) === local));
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
    tokenState: () => tokenState(token), lastAuthStatus: () => lastAuthStatus,
    cached, forget: key => cache.delete(key), allWorkspaces, freshWorkspaces, wsDetail, listKeys, toKey, logs, overview, catalog,
    membership, members, ownSealedKey, userKeys, userDirectory: cfg.userDirectory,
    labelledServiceKeys, sealedServiceKey, serviceKeys, serviceKeySettings: cfg.serviceKeys, orgKeys, tenant, onboard,
  };
}
