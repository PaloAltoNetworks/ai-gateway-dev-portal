// Live probe of the Prisma AIRS management APIs for the developer portal design (GATEWA-13, GATEWA-25).
//
// Answers, with real responses: can user API keys be created, listed, fetched, filtered and rotated
// per user through the SCM API; what identity endpoints exist; how analytics and policy filters
// behave; and (phase "jwt") whether the gateway accepts portal-issued JWTs.
//
// Safety:
//   - Writes only inside PROBE_WORKSPACE_ID. Everything outside it is GET only.
//   - Everything it creates is named "probe-<run>-..." and deleted at the end, even on failure.
//   - Key cleanup uses the typed routes (/api-keys/{user|service}/{id}): SCM refuses the untyped ones.
//     The untyped list/get/update/rotate calls below are kept on purpose, as the record of what was
//     tried; see API-FINDINGS.md for the routes that work.
//   - Secrets (key values, tokens, client secrets) never reach stdout or the results file:
//     they are replaced by a descriptor such as {len: 40, masked: false, head: "sk-a", tail: "9f"}.
//
// Usage:
//   SCM_TOKEN_FILE=<file> PROBE_WORKSPACE_ID=<uuid> bun dev/probe-live.js
//   (or SCM_CLIENT_ID / SCM_CLIENT_SECRET / SCM_TSG_ID instead of a token file, so it can mint its own)
//   Optional: GATEWAY_URL=https://<gateway>/v1 to test created keys against the gateway.
//   Phase JWT: bun dev/probe-live.js jwt-setup   (prints a JWKS to register, keeps the private key locally)
//              bun dev/probe-live.js jwt-test    (mints portal-style JWTs and calls the gateway)
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const env = process.env;
const RUN = `probe-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
const OUT = path.resolve(import.meta.dir, '..', 'probe-results');
fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
const API = (env.AIGW_API_BASE_URL || 'https://api.apps.paloaltonetworks.com/ai_gw').replace(/\/$/, '');
const PLANES = {
  control: `${API}/v2`,
  admin: `${API}/admin/v2`,
  workspace: (env.WORKSPACE_API_URL || 'https://api.sase.paloaltonetworks.com/airs/workspace/v1').replace(/\/$/, ''),
  iam: 'https://api.strata.paloaltonetworks.com/iam/v1',
  gateway: (env.GATEWAY_URL || '').replace(/\/$/, ''),
};
let WS = env.PROBE_WORKSPACE_ID;
const WS_SLUG = env.PROBE_WORKSPACE_SLUG;
const home = p => p?.replace(/^~(?=\/)/, os.homedir());

/* ── Secrets ── */
const secrets = new Set();
const describe = v => typeof v !== 'string' ? v
  : { len: v.length, masked: /\*/.test(v), head: v.slice(0, 4), tail: v.slice(-2) };
const SECRET_FIELDS = /^(key|access_token|id_token|client_secret|secret|token|password)$/i;
function redact(x) {
  if (Array.isArray(x)) return x.map(redact);
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) =>
    // A field named key is a secret unless it is a short identifier such as a policy's "metadata._user".
    [k, SECRET_FIELDS.test(k) && typeof v === 'string' && !/^[a-z_]+(\.[\w-]+)*$/.test(v) ? describe(v) : redact(v)]));
  if (typeof x === 'string') { let s = x; for (const t of secrets) if (t.length > 8) s = s.split(t).join('<redacted>'); return s; }
  return x;
}

/* ── Token ── */
// SCM_CREDS_FILE: "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>" lines.
// The TSG ID is read from the client ID unless SCM_TSG_ID is set.
if (env.SCM_CREDS_FILE) {
  const text = fs.readFileSync(home(env.SCM_CREDS_FILE), 'utf8');
  const field = re => text.match(re)?.[1]?.trim();
  env.SCM_CLIENT_ID = field(/client\s*id\s*[:=]\s*(\S+)/i);
  env.SCM_CLIENT_SECRET = field(/client\s*secret\s*[:=]\s*(\S+)/i);
  env.SCM_TSG_ID ||= env.SCM_CLIENT_ID?.match(/@(\d+)\./)?.[1];
  if (!env.SCM_CLIENT_ID || !env.SCM_CLIENT_SECRET || !env.SCM_TSG_ID) throw new Error('Could not read client ID, secret and TSG ID from SCM_CREDS_FILE');
}
let token = env.SCM_TOKEN_FILE ? fs.readFileSync(home(env.SCM_TOKEN_FILE), 'utf8').trim() : env.SCM_TOKEN;
async function mint() {
  const r = await fetch(env.SCM_AUTH_URL || 'https://auth.apps.paloaltonetworks.com/oauth2/access_token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + Buffer.from(`${env.SCM_CLIENT_ID}:${env.SCM_CLIENT_SECRET}`).toString('base64') },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${env.SCM_TSG_ID}` }),
  });
  if (!r.ok) throw new Error(`token request failed: ${r.status}`);
  token = (await r.json()).access_token;
}
const claims = t => { try { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url')); } catch { return null; } };

/* ── Recording ── */
const log = [], findings = [];
const finding = (q, answer, evidence) => { findings.push({ q, answer, evidence }); console.log(`\n▶ ${q}\n  ${answer}`); };

async function call(step, plane, method, p, { query, body, headers, auth = 'scm' } = {}) {
  const url = new URL(PLANES[plane] + p);
  for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : v);
  const h = { ...(body && { 'content-type': 'application/json' }), ...headers };
  if (auth === 'scm') h.authorization = `Bearer ${token}`;
  let status, json, text;
  try {
    const r = await fetch(url, { method, headers: h, body: body && JSON.stringify(body) });
    status = r.status; text = await r.text();
    try { json = JSON.parse(text); } catch { json = null; }
    if (status === 401 && auth === 'scm' && env.SCM_CLIENT_ID && !call.retried) { call.retried = true; await mint(); return call(step, plane, method, p, { query, body, headers, auth }); }
  } catch (e) { status = 0; text = String(e.message); }
  call.retried = false;
  const entry = { step, method, plane, path: url.pathname, query: Object.fromEntries(url.searchParams), body: redact(body),
    status, response: redact(json ?? (text || '').slice(0, 500)) };
  log.push(entry);
  console.log(`${String(status).padEnd(3)} ${method.padEnd(6)} ${plane.padEnd(9)} ${url.pathname}${url.search ? '?' + redact(url.searchParams.toString()) : ''}  [${step}]`);
  return { status, json, ok: status >= 200 && status < 300 };
}

/* ── Cleanup registry ── */
// Delete a key through the typed route; with no type known, try user then service.
async function deleteKey(label, id, type) {
  for (const t of type ? [type] : ['user', 'service']) {
    const r = await call(label, 'control', 'DELETE', `/api-keys/${t}/${id}`, { query: { workspace_id: WS } });
    if (r.ok) return r;
  }
}
const created = [];   // { kind, id }
async function cleanup() {
  for (const c of created.reverse()) {
    if (c.kind === 'key') await deleteKey('cleanup', c.id, c.type);
    if (c.kind === 'usage-policy') await call('cleanup', 'control', 'DELETE', `/policies/usage-limits/${c.id}`, { query: { workspace_id: WS } });
    if (c.kind === 'rate-policy') await call('cleanup', 'control', 'DELETE', `/policies/rate-limits/${c.id}`, { query: { workspace_id: WS } });
  }
}

const rows = r => r.json?.data || r.json?.workspaces || [];
const keyBody = (name, extra = {}) => ({
  name: `${RUN}-${name}`, scopes: ['completions.write'], workspace_id: WS,
  rate_limits: [{ type: 'requests', unit: 'rpm', value: 10 }],
  usage_limits: { type: 'cost', credit_limit: 1, periodic_reset: 'monthly' }, ...extra,
});

/* ════════════════ Phase 1: management API ════════════════ */
async function probe() {
  if (!token && env.SCM_CLIENT_ID) await mint();
  if (!token) throw new Error('Set SCM_CREDS_FILE, SCM_TOKEN_FILE, SCM_TOKEN or SCM_CLIENT_ID/SECRET/TSG_ID');
  secrets.add(token);
  if (env.SCM_CLIENT_SECRET) secrets.add(env.SCM_CLIENT_SECRET);
  if (!WS && env.PROBE_WORKSPACE_NAME) {
    const r = await call('0 find workspace', 'workspace', 'GET', '/workspaces', { query: { exact_name: env.PROBE_WORKSPACE_NAME } });
    let matches = (r.json?.workspaces || []).filter(w => w.name === env.PROBE_WORKSPACE_NAME);
    if (!matches.length) {
      const all = await call('0 find workspace', 'workspace', 'GET', '/workspaces', { query: { limit: 100 } });
      console.log(`Workspace Service lists ${all.json?.total_count} workspaces: ${(all.json?.workspaces || []).map(w => `${w.name} (${w.scope_name})`).join(', ')}`);
      matches = (all.json?.workspaces || []).filter(w => [w.name, w.scope_name].includes(env.PROBE_WORKSPACE_NAME) || w.scope_name === env.PROBE_SCOPE_NAME);
    }
    if (matches.length !== 1) throw new Error(`Expected one workspace named ${env.PROBE_WORKSPACE_NAME}, found ${matches.length} (status ${r.status})`);
    WS = matches[0].id;
    console.log(`Workspace ${env.PROBE_WORKSPACE_NAME} = ${WS} (scope_name ${matches[0].scope_name})`);
  }
  if (!/^[0-9a-f-]{36}$/i.test(WS || '')) throw new Error('Set PROBE_WORKSPACE_ID (UUID) or PROBE_WORKSPACE_NAME');
  const c = claims(token);
  finding('What does the SCM token carry?', c ? `tsg_id=${c.tsg_id ?? c.scope}, exp in ${Math.round((c.exp * 1000 - Date.now()) / 60000)} min, claim names: ${Object.keys(c).join(', ')}` : 'not a JWT',
    c && { tsg_id: c.tsg_id, scope: c.scope, access: c.access, sub: c.sub ? '<present>' : undefined, roles: c.roles });

  /* 0. Leftovers from an earlier run */
  for (const id of (env.PROBE_DELETE_KEYS || '').split(',').filter(Boolean)) {
    await deleteKey('0 delete leftover key', id);
  }

  /* A. Workspace */
  const ws = await call('A workspace', 'workspace', 'GET', `/workspaces/${WS}`);
  const wsList = await call('A workspace', 'workspace', 'GET', '/workspaces', { query: { limit: 100 } });
  finding('Is the workspace visible, and does it have a slug?', ws.ok ? `yes: name="${ws.json?.name}", fields: ${Object.keys(ws.json || {}).join(', ')}` : `no (${ws.status})`, { total_workspaces: wsList.json?.total_count });

  /* B. Identity endpoints: GET only, everywhere */
  const idProbes = [
    ['control', '/admin/users'], ['control', `/admin/workspaces/${WS}/users`], ['control', '/admin/workspaces'],
    ['control', '/users'], ['control', `/workspaces/${WS}/users`], ['control', `/workspaces/${WS}/members`], ['control', '/me'],
    ['admin', '/users'], ['admin', '/admin/users'], ['admin', `/workspaces/${WS}/users`], ['admin', '/organisation/users'],
    ['workspace', `/workspaces/${WS}/users`], ['workspace', `/workspaces/${WS}/members`],
    ['iam', '/access_policies'], ['iam', '/service_accounts'], ['iam', '/sso_users'],
  ];
  const idRes = [];
  for (const [plane, p] of idProbes) {
    const r = await call('B identity', plane, 'GET', p, { query: plane === 'iam' ? {} : { workspace_id: WS } });
    idRes.push({ plane, path: p, status: r.status, count: rows(r).length || r.json?.total });
  }
  finding('Which user/identity endpoints exist?', idRes.filter(r => r.status === 200).map(r => `${r.plane}${r.path}`).join(', ') || 'none returned 200', idRes);

  /* C. Baseline key list */
  const list0 = await call('C list', 'control', 'GET', '/api-keys', { query: { workspace_id: WS, page_size: 100 } });
  const noWs = await call('C list', 'control', 'GET', '/api-keys', { query: { page_size: 5 } });
  finding('Is workspace_id required on GET /api-keys?', noWs.ok ? `no: without it, ${rows(noWs).length} keys returned (types: ${[...new Set(rows(noWs).map(k => k.type))].join(',')})` : `yes (${noWs.status})`, { with_ws: rows(list0).length });

  /* D. Discover any real user ids */
  const userIds = new Set();
  for (const k of [...rows(list0), ...rows(noWs)]) if (k.user_id) userIds.add(k.user_id);
  const mcp = await call('D user ids', 'control', 'GET', '/mcp-servers', { query: { workspace_id: WS } });
  for (const s of rows(mcp).slice(0, 3)) {
    const ua = await call('D user ids', 'control', 'GET', `/mcp-servers/${s.id}/user-access`, { query: { workspace_id: WS } });
    for (const u of ua.json?.data || ua.json?.user_access || []) if (u.user_id) userIds.add(u.user_id);
  }
  const groupsUsers = await call('D user ids', 'control', 'GET', '/analytics/groups/users', { query: analyticsWindow() });
  finding('Can we find any gateway user_id values?', userIds.size ? `yes: ${userIds.size} distinct (from existing keys / MCP user-access)` : 'none found', { analytics_groups_users_status: groupsUsers.status });

  /* E. Create keys: every way a "user key" might be made */
  const variants = [
    ['user-no-userid', 'user', keyBody('user-no-userid', { defaults: { metadata: { _user: 'probe-a@example.com', probe: RUN } } })],
    ['user-random-userid', 'user', keyBody('user-random-userid', { user_id: crypto.randomUUID() })],
    ...[...userIds].slice(0, 1).map(id => ['user-real-userid', 'user', keyBody('user-real-userid', { user_id: id, defaults: { metadata: { probe: RUN } } })]),
    ['user-email-as-userid', 'user', keyBody('user-email-as-userid', { user_id: 'probe-a@example.com' })],
    ['service', 'service', keyBody('service', { defaults: { metadata: { probe: RUN } } })],
  ];
  const keys = {};
  for (const [label, sub, body] of variants) {
    const r = await call(`E create ${label}`, 'control', 'POST', `/api-keys/${sub}`, { query: { workspace_id: WS }, body });
    if (r.json?.key) secrets.add(r.json.key);
    if (r.ok && r.json?.id) { created.push({ kind: 'key', id: r.json.id, type: sub }); keys[label] = { id: r.json.id, full: r.json.key }; }
  }
  // Also the old Portkey path, in case it is still routed.
  const legacy = await call('E create legacy path', 'control', 'POST', '/api-keys/workspace/user', { query: { workspace_id: WS }, body: keyBody('legacy-path') });
  if (legacy.ok && legacy.json?.id) { created.push({ kind: 'key', id: legacy.json.id, type: 'user' }); secrets.add(legacy.json.key); }
  finding('Which user-key create variants succeed?', variants.map(([l]) => `${l}: ${keys[l] ? 'created' : 'refused'}`).join('; ') + `; legacy /workspace/user path: ${legacy.status}`,
    log.filter(e => e.step.startsWith('E create')).map(e => ({ step: e.step, status: e.status, response: e.response })));

  /* F. GET each created key: type, user_id, metadata, and is the key masked? */
  const got = {};
  for (const [label, k] of Object.entries(keys)) {
    const r = await call(`F get ${label}`, 'control', 'GET', `/api-keys/${k.id}`, { query: { workspace_id: WS } });
    got[label] = r.json;
  }
  const anyKey = Object.entries(keys)[0];
  if (anyKey) {
    const [label, k] = anyKey, g = got[label]?.key;
    finding('Does GET /api-keys/{id} return the full key?', g == null ? 'no key field' : g === k.full ? 'YES: identical to the create response' : `no: ${JSON.stringify(describe(g))} vs created ${JSON.stringify(describe(k.full))}`, null);
  }
  finding('What does each created key look like on GET?', 'see evidence',
    Object.fromEntries(Object.entries(got).map(([l, g]) => [l, g && { type: g.type, user_id: g.user_id, defaults: g.defaults, creation_mode: g.creation_mode, status: g.status }])));

  /* G. List filters: does any parameter actually narrow the list? */
  const all = await call('G filter baseline', 'control', 'GET', '/api-keys', { query: { workspace_id: WS, page_size: 100 } });
  const base = rows(all).length;
  const target = got['user-random-userid'] || got['user-real-userid'] || got['user-no-userid'];
  const filterTries = [
    ['user_id', target?.user_id], ['type', 'workspace-user'], ['key_type', 'workspace-user'], ['sub_type', 'user'],
    ['name', `${RUN}-service`], ['search', `${RUN}-service`], ['metadata', { _user: 'probe-a@example.com' }],
    ['metadata._user', 'probe-a@example.com'], ['created_by', target?.user_id], ['owner', target?.user_id],
  ];
  const filterRes = [];
  for (const [p, v] of filterTries) {
    if (v == null) continue;
    const r = await call(`G filter ${p}`, 'control', 'GET', '/api-keys', { query: { workspace_id: WS, page_size: 100, [p]: v } });
    filterRes.push({ param: p, status: r.status, returned: rows(r).length, baseline: base, narrowed: r.ok && rows(r).length < base });
  }
  finding('Does any list parameter filter keys per user?', filterRes.filter(f => f.narrowed).map(f => `${f.param} (${f.returned}/${f.baseline})`).join(', ') || `none: every variant returned the full list of ${base} or an error`, filterRes);

  /* H. Update and rotate a user key */
  const uk = keys['user-random-userid'] || keys['user-real-userid'] || keys['user-no-userid'];
  if (uk) {
    const upd = await call('H update', 'control', 'PUT', `/api-keys/${uk.id}`, { query: { workspace_id: WS },
      body: { rate_limits: [{ type: 'requests', unit: 'rpm', value: 5 }], defaults: { metadata: { _user: 'probe-b@example.com', probe: RUN } } } });
    const afterUpd = await call('H update', 'control', 'GET', `/api-keys/${uk.id}`, { query: { workspace_id: WS } });
    finding('Can an admin change limits and metadata on a user key?', `PUT ${upd.status}; now rate=${JSON.stringify(afterUpd.json?.rate_limits)}, metadata=${JSON.stringify(afterUpd.json?.defaults?.metadata)}`, null);
    const rot = await call('H rotate', 'control', 'POST', `/api-keys/${uk.id}/rotate`, { query: { workspace_id: WS }, body: { key_transition_period_ms: 1_800_000 } });
    if (rot.json?.key) secrets.add(rot.json.key);
    const rot2 = await call('H rotate again', 'control', 'POST', `/api-keys/${uk.id}/rotate`, { query: { workspace_id: WS }, body: { key_transition_period_ms: 1_800_000 } });
    if (rot2.json?.key) secrets.add(rot2.json.key);
    finding('How does rotation behave?', `rotate ${rot.status} (same id: ${rot.json?.id === uk.id}, new key differs: ${rot.json?.key && rot.json.key !== uk.full}, transition until ${rot.json?.key_transition_expires_at}); second rotate during transition: ${rot2.status}`, null);

    /* I. Gateway: do old and new secrets work? */
    if (PLANES.gateway) {
      for (const [label, secret] of [['created', uk.full], ['rotated', rot.json?.key]]) {
        if (!secret) continue;
        await call(`I gateway ${label} key`, 'gateway', 'GET', '/models', { auth: 'none', headers: { authorization: `Bearer ${secret}` } });
      }
      finding('Do the original and rotated secrets authenticate at the gateway?', log.filter(e => e.step.startsWith('I gateway')).map(e => `${e.step}: ${e.status}`).join('; '), null);
    }
  }

  /* J. Analytics filter encodings */
  const encodings = [
    ['metadata JSON', { metadata: { _user: 'probe-a@example.com' } }],
    ['metadata bracket', { 'metadata[_user]': 'probe-a@example.com' }],
    ['api_key_ids single', { api_key_ids: uk?.id }],
    ['api_key_ids comma', { api_key_ids: Object.values(keys).map(k => k.id).join(',') }],
    ['no slug', { workspace_slug: undefined }],
    ['slug = name', { workspace_slug: ws.json?.name }],
    ['slug = given slug', { workspace_slug: WS_SLUG }],
    ['slug = scope_name', { workspace_slug: ws.json?.scope_name }],
  ];
  const aRes = [];
  for (const [label, extra] of encodings) {
    const r = await call(`J analytics ${label}`, 'control', 'GET', '/analytics/graphs/requests', { query: { ...analyticsWindow(), ...extra } });
    aRes.push({ label, status: r.status, error: r.ok ? undefined : redact(r.json?.message || r.json) });
  }
  const noId = await call('J analytics without workspace_id', 'control', 'GET', '/analytics/graphs/requests', { query: { ...analyticsWindow(), workspace_id: undefined } });
  aRes.push({ label: 'without workspace_id', status: noId.status });
  finding('Which analytics filter encodings are accepted?', aRes.map(a => `${a.label}: ${a.status}`).join('; '), aRes);

  /* K. Per-user budget policy */
  const pol = await call('K usage policy create', 'control', 'POST', '/policies/usage-limits', { query: { workspace_id: WS },
    body: { name: `${RUN}-per-user`, conditions: [{ key: 'metadata._user', value: '*' }], group_by: [{ key: 'metadata._user' }], type: 'cost', credit_limit: 1, periodic_reset: 'monthly', workspace_id: WS } });
  const polId = pol.json?.id;
  if (polId) {
    created.push({ kind: 'usage-policy', id: polId });
    await call('K usage policy read', 'control', 'GET', `/policies/usage-limits/${polId}`, { query: { workspace_id: WS, include_usage: true } });
    await call('K usage policy entities', 'control', 'GET', `/policies/usage-limits/${polId}/entities`, { query: { workspace_id: WS } });
  }
  const rpol = await call('K rate policy create', 'control', 'POST', '/policies/rate-limits', { query: { workspace_id: WS },
    body: { name: `${RUN}-per-user-rate`, conditions: [{ key: 'metadata._user', value: '*' }], group_by: [{ key: 'metadata._user' }], type: 'requests', unit: 'rpm', value: 30, workspace_id: WS } });
  if (rpol.json?.id) created.push({ kind: 'rate-policy', id: rpol.json.id });
  finding('Can per-user (metadata._user) budget and rate policies be created and read?', `usage policy ${pol.status}${polId ? ' (read back with include_usage)' : ''}; rate policy ${rpol.status}`, null);

  /* M. Where does analytics live? The spec's /ai_gw/v2/analytics returned 404 "Cannot GET". */
  const aq = { ...analyticsWindow() };
  const aPaths = [
    [`${API}/v2/analytics/graphs/requests`], [`${API}/admin/v2/analytics/graphs/requests`], [`${API}/v1/analytics/graphs/requests`],
    [`${API}/analytics/graphs/requests`], [`${API}/v2/analytics/summary/cache`], [`${API}/v2/analytics/groups/ai-models`],
  ];
  const aFound = [];
  for (const [u] of aPaths) {
    PLANES.probe = u.replace(/\/analytics.*$/, '');
    const r = await call('M analytics location', 'probe', 'GET', u.slice(PLANES.probe.length), { query: aq });
    aFound.push(`${u.replace(API, '<api>')}: ${r.status}`);
  }
  finding('Where is the analytics API served?', aFound.join('; '), null);

  /* L. Catalog reads */
  await call('L catalog', 'control', 'GET', '/providers', { query: { workspace_id: WS } });
  await call('L catalog', 'admin', 'GET', '/integrations', { query: { workspace_id: WS } });
  await call('L catalog', 'control', 'GET', '/policies/usage-limits', { query: { workspace_id: WS } });
}

function analyticsWindow(slug) {
  const now = Date.now();
  return { workspace_id: WS, workspace_slug: slug ?? WS_SLUG, time_of_generation_min: new Date(now - 7 * 864e5).toISOString().slice(0, 19) + 'Z', time_of_generation_max: new Date(now).toISOString().slice(0, 19) + 'Z' };
}

/* ════════════════ Phase 2: JWT ════════════════ */
const JWT_KEY = path.join(OUT, 'jwt-private.pem');
function jwtSetup() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(JWT_KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const kid = `portal-${RUN}`;
  fs.writeFileSync(path.join(OUT, 'jwt-kid.txt'), kid);
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }] };
  fs.writeFileSync(path.join(OUT, 'jwks.json'), JSON.stringify(jwks, null, 2));
  console.log(`Public JWKS (safe to share) written to probe-results/jwks.json:\n${JSON.stringify(jwks, null, 2)}`);
}
function signJwt(payload) {
  const kid = fs.readFileSync(path.join(OUT, 'jwt-kid.txt'), 'utf8');
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${enc({ alg: 'RS256', typ: 'JWT', kid })}.${enc(payload)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(data), fs.readFileSync(JWT_KEY, 'utf8')).toString('base64url');
  return `${data}.${sig}`;
}
async function jwtTest() {
  if (!PLANES.gateway) throw new Error('Set GATEWAY_URL for the JWT test');
  const org = env.PROBE_ORG_ID, slug = WS_SLUG || WS;
  const now = Math.floor(Date.now() / 1000);
  const base = { iat: now, exp: now + 600, email_id: 'probe-a@example.com', sub: 'probe-a@example.com', scope: ['completions.write'],
    defaults: { metadata: { _user: 'probe-a@example.com', probe: RUN } } };
  const variants = [
    ['portkey_oid + portkey_workspace', { ...base, portkey_oid: org, portkey_workspace: slug }],
    ['organisation_id + workspace_slug', { ...base, organisation_id: org, workspace_slug: slug }],
    ['workspace via header', { ...base, portkey_oid: org }, { 'x-portkey-workspace': slug }],
    ['bare IdP-style token', { iat: now, exp: now + 600, sub: 'probe-a@example.com', email: 'probe-a@example.com' }],
  ];
  for (const [label, payload, headers = {}] of variants) {
    const t = signJwt(payload); secrets.add(t);
    await call(`JWT ${label}`, 'gateway', 'GET', '/models', { auth: 'none', headers: { authorization: `Bearer ${t}`, ...headers } });
  }
  finding('Does the gateway accept portal-issued JWTs?', log.filter(e => e.step.startsWith('JWT')).map(e => `${e.step}: ${e.status}`).join('; '), log.filter(e => e.step.startsWith('JWT')));
}

/* ════════════════ Main ════════════════ */
const mode = process.argv[2] || 'probe';
try {
  if (mode === 'jwt-setup') jwtSetup();
  else if (mode === 'jwt-test') await jwtTest();
  else await probe();
} catch (e) {
  console.error(`\nProbe stopped: ${redact(e.message)}`);
} finally {
  if (mode === 'probe') await cleanup().catch(e => console.error('cleanup failed', redact(e.message)));
  if (mode !== 'jwt-setup') {
    const leftover = created.filter(c => !log.some(e => e.step === 'cleanup' && e.path.endsWith(c.id) && e.status < 300));
    const file = path.join(OUT, `${RUN}-${mode}.json`);
    fs.writeFileSync(file, JSON.stringify(redact({ run: RUN, mode, workspace_id: WS, findings, leftover, log }), null, 2), { mode: 0o600 });
    console.log(`\nResults: ${file}${leftover.length ? `\nNOT CLEANED UP: ${JSON.stringify(leftover)}` : '\nEverything created was deleted.'}`);
  }
}
