// In-memory stand-in for the Prisma AIRS management APIs, for local dev and tests. It copies what
// the live API does (see dev/management-api.md), including what it refuses:
//   POST /oauth2/access_token      SCM auth service (client_credentials, scope tsg_id:<id>)
//   /ai_gw/v2/...                  control plane; API keys only with the type in the path
//   /ai_gw/admin/v2/...            admin plane: the organisation's auth settings (JWT signing keys)
//   /airs/workspace/v1/...         Workspace Service
//   /cie/...                       Cloud Identity Engine: its directories
//   /iam/v1/...                    IAM: who holds which role
//   /v1/models, /v1/chat/completions  AI Gateway itself, for JWTs only: checks a token as the gateway does
// Every API call needs `Authorization: Bearer <token>` with a token this mock issued. Routes SCM's
// authorization layer refuses on the live tenant answer 403 {"error":{"code":"AUTHZ_DENIED"}} here too.
import http from 'node:http';
import crypto from 'node:crypto';

const DAY = 86_400_000;

function seed(orgId) {
  const now = new Date().toISOString();
  const key = (id, name, ws, user_id, user, extra = {}) => ({
    id, name, key: `sk-${id.slice(0, 2)}*******${id.slice(-2)}`, type: user_id ? 'workspace-user' : 'workspace-service',
    organisation_id: orgId, workspace_id: ws, user_id, status: 'active', created_at: now, creation_mode: 'api',
    rate_limits: [{ type: 'requests', unit: 'rpm', value: 60 }], expires_at: null, last_rotated_at: null,
    defaults: { metadata: { environment: 'Development', ...(user && { _user: user }) }, config_id: null }, ...extra,
  });
  const budget = credit_limit => ({ type: 'cost', credit_limit, periodic_reset: 'monthly' });
  const member = (id, email, first_name, last_name, role = 'member') => ({ object: 'workspace-user', id, email, first_name, last_name, role, status: 'active' });
  return {
    workspaces: [
      { id: 'ws-quant', slug: 'ws-quant-1a2b', name: 'Quant Research', scope_name: 'ws_quant_research',
        users: [member('u-sarah', 'sarah.chen@example.com', 'Sarah', 'Chen'), member('u-marco', 'marco.ruiz@example.com', 'Marco', 'Ruiz', 'manager')] },
      { id: 'ws-data', slug: 'ws-data-3c4d', name: 'Data Platform', scope_name: 'ws_data_platform',
        users: [member('u-sarah', 'sarah.chen@example.com', 'Sarah', 'Chen', 'manager'), member('u-diane', 'diane.kowalski@example.com', 'Diane', 'Kowalski')],
        // People synced from the customer's directory who are not in the detail's users[] (live, the detail
        // lists none) and may have no SCM identity at all. Found only through /dp-members.
        people: [member('gu-ana', 'ana.lee@example.com', 'Ana', 'Lee')] },
    ],
    // SCM identities in the tenant. The gateway accepts any of these as a user key's user_id, member or not.
    scmUsers: ['u-sarah', 'u-marco', 'u-diane', 'u-priya', 'u-tom', 'gu-ana', 'gu-diana'],
    settings: { user_api_key_count: 3, user_api_key_rotation_period: 30, user_api_key_ttl: 0, user_api_key_max_ttl: 90, user_key_metadata: 1 },
    keys: [
      key('k1a2', 'notebook-experiments', 'ws-quant', 'u-sarah', 'sarah.chen@example.com', { usage_limits: budget(30) }),
      key('k3b4', 'prod-ingestion', 'ws-quant', 'u-sarah', 'sarah.chen@example.com', { defaults: { metadata: { environment: 'Production', _user: 'sarah.chen@example.com' } } }),
      key('k5c6', 'marco-sandbox', 'ws-quant', 'u-marco', 'marco.ruiz@example.com'),
      key('k7d8', 'pipeline-dev', 'ws-data', 'u-sarah', 'sarah.chen@example.com'),
      key('k9e0', 'batch-backfill', 'ws-data', 'u-diane', 'diane.kowalski@example.com', { status: 'exhausted', usage_limits: budget(20) }),
      // Service keys labelled with an owner in their default metadata: a team name, and an email.
      key('kaf1', 'etl-service', 'ws-data', null, null, { usage_limits: budget(200), defaults: { metadata: { environment: 'Production', service_owner: 'team-data' }, config_id: null } }),
      key('ksv2', 'risk-scoring', 'ws-quant', null, null, { defaults: { metadata: { environment: 'Production', service_owner: 'sarah.chen@example.com' }, config_id: null } }),
      // Made in the admin console for an SCM user who is not in the gateway's member list.
      key('kb02', 'tom-console-key', 'ws-quant', 'u-tom', null),
    ],
    providers: [
      { id: 'prov-anthropic', slug: 'anthropic-prod', name: 'Anthropic', integration_id: 'int-anthropic', status: 'active' },
      { id: 'prov-openai', slug: 'openai-prod', name: 'OpenAI', integration_id: 'int-openai', status: 'active' },
    ],
    integrations: [
      { id: 'int-anthropic', slug: 'anthropic', name: 'Anthropic', ai_provider_id: 'anthropic' },
      { id: 'int-openai', slug: 'openai', name: 'OpenAI', ai_provider_id: 'openai' },
    ],
    models: {
      anthropic: [['claude-sonnet-5', 3, 15], ['claude-opus-5-5', 15, 75], ['claude-haiku-4-5', 1, 5]],
      openai: [['gpt-4o', 2.5, 10], ['gpt-4o-mini', 0.15, 0.6, false]],
    },
    mcpServers: [
      { id: 'mcp-docs', slug: 'internal-docs', name: 'Internal Docs Search', auth_type: 'oauth', status: 'active', description: 'Search the internal knowledge base.', url: 'https://gateway.example.com/internal-docs/mcp' },
      { id: 'mcp-market', slug: 'market-data', name: 'Market Data', auth_type: 'headers', status: 'active', description: 'Real-time and historical market data tools.', url: 'https://gateway.example.com/market-data/mcp' },
    ],
    // Integrations are organisation-level: a workspace role gets 403 on their model list (live, 2026-12-09).
    // Tests set this to true to act as an org-level role that can read prices.
    orgRole: false,
    calls: [],
    // The organisation's auth settings, as the admin plane answers them: credentials included, which the
    // console must never pass on. jwks_url is the platform's own, on paloaltonetworks.com, as on the live tenant.
    auth: { jwks: null, jwks_url: 'https://keys.paloaltonetworks.com/mock-tenant/jwks', ch_db: 'mock', allowed_registries: [],
      registry_credentials: { username: 'mock', password: 'mock-registry-password' }, scim_token: 'mock-scim-token' },
    // Calls made with a JWT, as they show in the logs: { ws, user (the part of email_id before the @), at }.
    jwtCalls: [],
    // The Cloud Identity Engine (null: the tenant has none) and its directories. status: cache_applied once a
    // directory's cache is built, waiting_initial_sync before its first full sync. users and groups are the
    // cache, which AI Gateway reads; a CIE Directory's SCIM records (scim) reach it only with a full sync.
    cie: {
      tenantId: 'cie-mock-tenant', region: 'americas',
      directories: [{ directoryId: 'dir-corp', domain: 'corp.example.com', provider: 'okta', status: 'cache_applied', cacheAt: 1796882400,
        users: ['ana.lee@example.com', 'diana.prince@example.com', 'sarah.chen@example.com'],
        groups: [{ id: 'grp-data', name: 'Data Platform', members: ['ana.lee@example.com'] }, { id: 'grp-quant', name: 'Quant Research', members: [] },
          { id: 'grp-all', name: 'Everyone', members: ['ana.lee@example.com', 'diana.prince@example.com', 'sarah.chen@example.com'] }] }],
    },
    // AI Gateway's directory sync: the connected directory (null: none) and its group → workspace mappings.
    // syncHangs: a forced sync never finishes; syncFails: it fails with this reason.
    sync: { domain: 'corp.example.com', attribute: 'Mail', mappings: [{ id: 'map-data', group: 'grp-data', workspace: 'ws-data', created_at: '2026-12-01T00:00:00Z' }],
      lastRun: '2026-12-10T06:00:00Z', lastStatus: 'delta_sync_success', lastStrategy: 'delta', failure: null, syncHangs: false, syncFails: null },
    // IAM scopes by name. Each workspace has its own.
    scopes: ['ws_quant_research', 'ws_data_platform'],
  };
}

// Deterministic log records: one per key per day, a little cost each, plus the calls made with a JWT. Shaped as
// live: _user at the top level, metadata as two arrays, and a JWT call's key ID all zeros.
const NO_KEY = '00000000-0000-0000-0000-000000000000';
const record = (id, t, keyId, meta) => ({ id, created_at: new Date(t).toISOString(), api_key_id: keyId, cost: 0.25,
  ...(meta._user && { _user: meta._user }), metadataKey: Object.keys(meta), metadataValue: Object.values(meta) });
function logRecords(s, wsId, from, to) {
  const out = [];
  for (let t = Math.floor(from / DAY) * DAY; t <= to; t += DAY) {
    for (const k of s.keys.filter(k => k.workspace_id === wsId)) {
      if (t < from) continue;
      out.push(record(`${k.id}-${t}`, t, k.id, k.defaults?.metadata || {}));
    }
  }
  s.jwtCalls.filter(c => c.ws === wsId && c.at >= from && c.at <= to).forEach((c, i) =>
    out.push(record(`jwt-${i}`, c.at, NO_KEY, { auth_type: 'JWT', organisation_id: s.orgId, _user: c.user, workspace_slug: c.slug })));
  return out;
}

// What AI Gateway answers a JWT, from live: the signature against the organisation's static keys or the keys at its
// JWKS URL (urlKeys, read by the caller), exp, the
// organisation, a scope, then the workspace (a workspace_slug claim, or a workspace the email_id is a member of;
// the x-portkey-workspace header picks one, and must name a workspace they are a member of).
const failure = (status, message) => [status, { status: 'failure', message, error: { message } }];
function gatewayAuth(s, req, urlKeys = []) {
  const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const parts = token.split('.');
  let head, claims;
  try { head = JSON.parse(Buffer.from(parts[0], 'base64url')); claims = JSON.parse(Buffer.from(parts[1], 'base64url')); } catch { return failure(401, 'Invalid API key. Error Code: 03'); }
  if (head.alg !== 'RS256') return failure(401, 'JWT verification failed: unsupported algorithm. Error Code: 03');
  const jwk = [...(s.auth.jwks?.keys || []), ...urlKeys].find(k => k.kid === head.kid);
  if (!jwk) return failure(401, `JWT verification failed: No matching key found for kid: ${head.kid}. Error Code: 03`);
  const good = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2] || '', 'base64url'));
  if (!good) return failure(401, 'JWT verification failed: signature verification failed. Error Code: 03');
  if (!(claims.exp * 1000 > Date.now())) return failure(401, 'JWT verification failed: Token has expired. Error Code: 03');
  if (claims.organisation_id !== s.orgId) return failure(401, 'JWT verification failed: organisation not found. Error Code: 03');
  const scopes = Array.isArray(claims.scopes) ? claims.scopes : String(claims.scopes ?? claims.scope ?? '').split(' ');
  if (!scopes.includes('completions.write')) return failure(403, 'No valid scopes in JWT token. Error Code: 033');
  const email = String(claims.email_id || '').toLowerCase();
  const member = w => [...w.users, ...(w.people || [])].some(u => u.email === email);
  const asked = req.headers['x-portkey-workspace'];
  const ws = claims.workspace_slug ? s.workspaces.find(w => w.slug === claims.workspace_slug)
    : asked ? s.workspaces.find(w => (w.slug === asked || w.id === asked) && member(w))
    : s.workspaces.find(member);
  if (!ws) return failure(403, 'No workspace could be resolved for this token. Error Code: 033');
  return { ws, user: email.split('@')[0] || claims.sub };
}

const PLANES = [['control', '/ai_gw/v2'], ['admin', '/ai_gw/admin/v2'], ['workspace', '/airs/workspace/v1'], ['cie', '/cie'], ['iam', '/iam/v1']];
const DENIED = { error: { code: 'AUTHZ_DENIED', message: 'Access denied.' } };
const backend = (message, errorCode) => ({ success: false, data: { message, errorCode } });

// Two service accounts: clientId is View Only, as the user portal's; keysClientId is a Superuser, as the
// admin console's optional key admin. Only the Superuser may write keys; View Only gets 403, as live.
export function startMockMgmtPlane({ port = 0, clientId = 'mock-client', clientSecret = 'mock-secret', keysClientId = 'mock-keys', keysClientSecret = 'mock-keys-secret',
  tsgId = '1000000001', expiresIn = 900, orgId = 'org-mock' } = {}) {
  const s = seed(orgId);
  s.orgId = orgId;
  s.tokens = new Set();
  s.writers = new Set();   // tokens issued to the Superuser
  s.tokenRequests = 0;
  s.raw = [];   // every request that arrives, before any check, for the security tests
  const policy = (principal, role) => ({ id: crypto.randomUUID(), principal, principal_type: 'service_account', principal_display_name: principal.split('@')[0], resource: `prn:${tsgId}::::`, role, inherited_from: tsgId });
  s.policies = [policy(clientId, 'view_only_admin'), policy(keysClientId, 'superuser'), policy('someone@example.com', 'superuser')];
  // Service accounts made through IAM: { id, name, client_id, client_secret }. They sign in at once (live: 7 s), and
  // write only with a Superuser policy. s.accountsDenied: the caller may not make one. s.grantDenied: nor give one a
  // role. s.accountsAsleep: made accounts do not sign in yet.
  s.accounts = [];
  const page = (rows, q) => {
    const size = Number(q.get('page_size')) || rows.length || 1, cur = Number(q.get('current_page')) || 0;
    return { object: 'list', total: rows.length, data: rows.slice(cur * size, cur * size + size) };
  };
  const ws = id => s.workspaces.find(w => w.id === id);
  const wsRecord = w => ({ id: w.id, name: w.name, description: null, scope_name: w.scope_name, is_default: false,
    status: 'active', tsg_id: tsgId, created_at: '2026-01-01T00:00:00Z', updated_at: null, created_by: 'mock' });
  const wsDetail = w => ({ id: w.id, name: w.name, slug: w.slug, scope_name: w.scope_name, organisation_id: orgId,
    settings: s.settings, security_settings: {}, users: w.users, object: 'workspace' });
  const dir = domain => s.cie?.directories.find(d => d.domain === domain);
  const groupOf = id => s.cie?.directories.flatMap(d => d.groups.map(g => ({ ...g, domain: d.domain }))).find(g => g.id === id);
  // A CIE Directory by ID, and its full sync: the SCIM records become the cache AI Gateway reads. s.cieAutoSyncMs:
  // a full sync runs that long after each change, as if the admin clicked Full Sync (null: only s.cieFullSync does).
  const scimDir = id => s.cie?.directories.find(d => d.directoryId === id && d.scim);
  const joi = message => ({ statusCode: 400, error: 'Bad Request', message, validation: { source: 'payload', keys: [] } });
  const timers = new Map();
  const cieFullSync = domain => {
    const d = dir(domain);
    if (!d?.scim) return false;
    const email = id => d.scim.users.find(u => u.id === id)?.email;
    d.users = d.scim.users.map(u => u.email);
    d.groups = d.scim.groups.map(g => ({ id: g.id, name: g.displayName, members: g.members.map(email).filter(Boolean) }));
    d.status = 'cache_applied';
    d.cacheAt = Date.now() / 1000;   // live: whole seconds; exact here, so a change right after a sync is not taken as synced
    return true;
  };
  const cieChanged = d => {
    if (s.cieAutoSyncMs == null) return;
    clearTimeout(timers.get(d.directoryId));
    timers.set(d.directoryId, setTimeout(() => cieFullSync(d.domain), s.cieAutoSyncMs).unref());
  };
  s.cieFullSync = cieFullSync;
  // Each mapped workspace's synced people: the members of its groups in the connected directory, once its cache is built.
  const person = email => {
    const [first, last = ''] = email.split('@')[0].split('.');
    const cap = v => v.charAt(0).toUpperCase() + v.slice(1);
    return { object: 'workspace-user', id: `gu-${first}`, email, first_name: cap(first), last_name: cap(last), role: 'member', status: 'active' };
  };
  const resync = () => {
    const d = s.sync.domain && dir(s.sync.domain);
    for (const w of s.workspaces) {
      const emails = d && d.status === 'cache_applied' ? new Set(s.sync.mappings.filter(m => m.workspace === w.id)
        .flatMap(m => d.groups.find(g => g.id === m.group)?.members || [])) : new Set();
      w.people = [...emails].map(e => (w.people || []).find(u => u.email === e) || person(e));
    }
  };
  const synced = () => s.sync.domain ? new Set(s.sync.mappings.flatMap(m => [...(ws(m.workspace)?.users || []), ...(ws(m.workspace)?.people || [])]).map(u => u.email)).size : 0;
  const findKey = (type, id, q) => s.keys.find(k => k.id === id && k.workspace_id === q.get('workspace_id') && k.type === `workspace-${type}`);
  const fresh = () => `sk-mock-${crypto.randomBytes(12).toString('hex')}`;

  // [plane, method, path, handler(query, params, body)] → object | 404 | 403 | [status, body]
  const routes = [
    // s.workspacesDown: the Workspace Service fails, to test the portal's stale copy of the list.
    ['workspace', 'GET', /^\/workspaces$/, (q) => {
      if (s.workspacesDown) return [503, { message: 'Service unavailable' }];
      const limit = Number(q.get('limit')) || 20, offset = Number(q.get('offset')) || 0;
      return { workspaces: s.workspaces.slice(offset, offset + limit).map(wsRecord), total_count: s.workspaces.length, limit, offset };
    }],
    ['workspace', 'GET', /^\/workspaces\/([^/]+)$/, (q, [id]) => ws(id) ? wsRecord(ws(id)) : 404],
    // A new workspace, on a scope that exists and has no workspace yet.
    ['workspace', 'POST', /^\/workspaces$/, (q, p, b = {}) => {
      if (!s.scopes.includes(b.scope_name)) return [400, { message: 'scope_name does not exist in this tenant' }];
      if (s.workspaces.some(w => w.scope_name === b.scope_name)) return [409, { message: 'A workspace already exists for this scope' }];
      const id = `ws-${crypto.randomBytes(4).toString('hex')}`;
      const w = { id, slug: `${id}-new`, name: b.name, scope_name: b.scope_name, users: [], people: [] };
      s.workspaces.push(w);
      return [201, wsRecord(w)];
    }],
    // s.unreadable: a workspace the Workspace Service lists but whose detail SCM refuses (no role on its scope).
    ['control', 'GET', /^\/workspaces\/([^/]+)$/, (q, [id]) => id === s.unreadable ? [403, { error: { code: 'AUTHZ_DENIED', message: 'Access denied.' } }]
      : ws(id) && q.get('workspace_id') === id ? wsDetail(ws(id)) : [403, backend('You do not have enough permissions to execute this request', 'AB03')]],
    // Refused by SCM's authorization layer on the live tenant.
    ['control', 'GET', /^\/api-keys$/, () => 403],
    ['control', '*', /^\/api-keys\/[0-9a-z-]{4,}(\/rotate)?$/, (q, p, b, m, path) => /^\/api-keys\/(user|service)$/.test(path) ? undefined : 403],
    ['control', 'GET', /^\/admin\/users$/, () => 403],
    ['control', 'GET', /^\/analytics\//, () => [404, 'Cannot GET']],
    // Key routes with the type in the path: what works.
    // s.keysDenied: a workspace whose keys SCM refuses to list (no role on its scope).
    ['control', 'GET', /^\/api-keys\/(user|service)$/, (q) => q.get('workspace_id') === s.keysDenied ? 403 : undefined],
    // s.serviceKeysDenied: a workspace whose service keys SCM refuses to list.
    ['control', 'GET', /^\/api-keys\/service$/, (q) => q.get('workspace_id') === s.serviceKeysDenied ? 403 : undefined],
    ['control', 'GET', /^\/api-keys\/(user|service)$/, (q, [type]) => page(s.keys.filter(k => k.workspace_id === q.get('workspace_id') && k.type === `workspace-${type}`), q)],
    ['control', 'POST', /^\/api-keys\/(user|service)$/, (q, [type], body) => {
      const w = ws(q.get('workspace_id'));
      if (!w) return [403, backend('You do not have enough permissions to execute this request', 'AB03')];
      if (body.workspace_id !== w.id) return [404, backend('Invalid request', 'AB08')];
      if (type === 'user' && !body.user_id) return [400, backend('Invalid request. Please check and try again.', 'AB01')];
      if (type === 'user' && !s.scmUsers.includes(body.user_id)) return [403, backend('Invalid user_id', 'AB03')];
      if (!Array.isArray(body.scopes) || !body.scopes.length) return [400, { success: false, data: { message: 'Validation failed: undefined: Invalid value', errorCode: 'AB01', error_details: [{ msg: 'Invalid value', param: 'scopes', location: 'body' }] } }];
      const full = fresh(), id = crypto.randomUUID();
      s.keys.push({ ...body, id, key: `${full.slice(0, 2)}*****${full.slice(-2)}`, type: `workspace-${type}`, organisation_id: orgId,
        workspace_id: w.id, status: 'active', created_at: new Date().toISOString(), user_id: body.user_id ?? null });
      return { id, key: full, object: type };
    }],
    ['control', 'GET', /^\/api-keys\/(user|service)\/([^/]+)$/, (q, [type, id]) => findKey(type, id, q) || [404, backend('Resource not found. Please try again.', 'AB08')]],
    ['control', 'PUT', /^\/api-keys\/(user|service)\/([^/]+)$/, (q, [type, id], body) => {
      const k = findKey(type, id, q); if (!k) return 404;
      if (body.expires_at && Date.parse(body.expires_at) <= Date.now()) return [400, backend('API key expiry date must be in the future', 'AB01')];
      if (s.failPut) return [500, backend('Something went wrong', 'AB00')];
      Object.assign(k, body); return {};
    }],
    ['control', 'DELETE', /^\/api-keys\/(user|service)\/([^/]+)$/, (q, [type, id]) => {
      const k = findKey(type, id, q); if (!k) return 404; s.keys = s.keys.filter(x => x !== k); return {};
    }],
    ['control', 'POST', /^\/api-keys\/(user|service)\/([^/]+)\/rotate$/, (q, [type, id]) => {
      const k = findKey(type, id, q); if (!k) return 404;
      if (k.transitionUntil > Date.now()) return [400, backend('Cannot rotate: a previous key version is still active', 'AB01')];
      const full = fresh(); k.key = `${full.slice(0, 2)}*****${full.slice(-2)}`; k.last_rotated_at = new Date().toISOString();
      k.transitionUntil = Date.now() + 1_800_000;
      return { id, key: full, key_transition_expires_at: new Date(k.transitionUntil).toISOString(), object: type };
    }],
    ['control', 'GET', /^\/logs$/, (q) => {
      const from = Date.parse(q.get('timeOfGenerationMin')), to = Date.parse(q.get('timeOfGenerationMax'));
      if (!from || !to) return [400, backend('Validation failed', 'AB01')];
      const records = logRecords(s, q.get('workspace_id'), from, to);
      // s.logsBeyondPage: requests that exist but are not on the returned page, as on a busy workspace.
      const total = records.length + (s.logsBeyondPage || 0);
      return { success: true, data: { records, total, isQuotaExceeded: false, capturedTotal: total } };
    }],
    ['control', 'GET', /^\/providers$/, (q) => page(s.providers, q)],
    ['control', 'GET', /^\/integrations$/, (q) => page(s.integrations, q)],
    ['control', 'GET', /^\/integrations\/([^/]+)\/models$/, (q, [slug]) => {
      if (!s.orgRole) return [403, { success: false, data: { message: 'You do not have enough permissions to execute this request' } }];
      const models = (s.models[slug] || []).map(([m, input, output, enabled = true]) => ({
        slug: m, name: m, enabled,
        pricing_config: { type: 'static', pay_as_you_go: { request_token: { price: input / 10_000 }, response_token: { price: output / 10_000 } } },
      }));
      return { total: models.length, models };
    }],
    // The workspace's models, each pointing at its provider by id. Disabled models are not listed.
    ['control', 'GET', /^\/providers\/models$/, (q) => page(s.providers.flatMap(p => {
      const integ = s.integrations.find(i => i.id === p.integration_id);
      return (s.models[integ?.slug] || []).filter(([, , , enabled = true]) => enabled).map(([m]) => ({
        slug: m, base_model_slug: null, provider_count: 1, supported_providers: null,
        provider_details: { id: p.id, ai_provider_id: integ.ai_provider_id, integration_id: integ.id }, object: 'provider',
      }));
    }), q)],
    ['control', 'GET', /^\/mcp-servers$/, (q) => page(s.mcpServers, q)],
    // The organisation's auth settings. Only { settings: { jwks } } changes the keys (null clears them); a JWKS
    // URL on a host the organisation does not allow is refused; every other shape is answered 200 and changes
    // nothing, as live. s.ignoreKeyWrites: the write is answered 200 and dropped, as for a wrong shape.
    ['admin', 'GET', /^\/organisations\/([^/]+)\/auth-settings$/, (q, [org]) => (org === orgId
      ? { success: true, data: { auth_settings: s.auth, domains: [], encryption_settings: null, scim_settings: null } }
      : [403, backend('You do not have enough permissions to execute this request', 'AB03')])],
    ['admin', 'PUT', /^\/organisations\/([^/]+)\/auth-settings$/, (q, [org], body) => {
      if (org !== orgId) return [403, backend('You do not have enough permissions to execute this request', 'AB03')];
      const set = body?.settings;
      if (set && 'jwks_url' in set) return [400, backend(`Invalid or unsafe custom host: ${String(set.jwks_url).slice(0, 80)} is not in your organisation's allowed hosts`, 'AB01')];
      if (set && 'jwks' in set && !s.ignoreKeyWrites) {
        if (set.jwks !== null && !Array.isArray(set.jwks?.keys)) return [400, backend('Invalid request. Please check and try again.', 'AB01')];
        s.auth.jwks = set.jwks;
      }
      return { success: true, data: {} };
    }],
    // AI Gateway's directory sync, as the admin plane answers it (View Only reads it). No Cloud Identity Engine:
    // 404, as a guess; the console treats any failure as "could not tell".
    ['admin', 'GET', /^\/directory-sync$/, () => (!s.cie ? [404, backend('Directory sync is not available for this organisation', 'AB08')] : {
      status: s.sync.domain ? 'active' : 'not_configured', tenant_id: s.cie.tenantId, region: s.cie.region, domains: s.sync.domain ? [s.sync.domain] : [],
      user_identity_attr: s.sync.domain ? s.sync.attribute : null, settings: {}, object: 'directory-sync' })],
    ['admin', 'GET', /^\/directory-sync\/status$/, () => (!s.cie ? 404 : {
      domains: s.sync.domain ? [s.sync.domain] : [], total_mapped_groups: s.sync.domain ? s.sync.mappings.length : 0, total_synced_users: synced(),
      sync_types: s.sync.domain ? [{ type: 'membership', domain: s.sync.domain, sync_status: s.sync.lastStatus, last_successful_sync: s.sync.lastRun, last_failed_sync: null,
        last_sync_run: s.sync.lastRun, last_strategy: s.sync.lastStrategy, consecutive_failures: s.sync.failure ? 1 : 0, failure_reason: s.sync.failure }] : [], object: 'directory-sync' })],
    // Connecting: a partial update, validated as live. Another directory removes every mapping and synced person.
    ['admin', 'PUT', /^\/directory-sync$/, (q, p, b = {}) => {
      if (!s.cie) return [404, backend('Directory sync is not available for this organisation', 'AB08')];
      if ('user_identity_attr' in b && !['Mail', 'User Principal Name'].includes(b.user_identity_attr)) return [400, backend('user_identity_attr must be "User Principal Name" or "Mail"', 'AB01')];
      if ('domains' in b && !Array.isArray(b.domains)) return [400, backend('domains must be an array', 'AB01')];
      if (Array.isArray(b.domains) && (b.domains[0] || null) !== s.sync.domain) {
        s.sync.domain = b.domains[0] || null;
        s.sync.mappings = [];
        for (const w of s.workspaces) w.people = [];
      }
      if (b.user_identity_attr) s.sync.attribute = b.user_identity_attr;
      return { status: s.sync.domain ? 'active' : 'not_configured', domains: s.sync.domain ? [s.sync.domain] : [], user_identity_attr: s.sync.attribute, settings: {}, object: 'directory-sync' };
    }],
    // Mappings. AI Gateway does not check the group; it checks the workspace and that the group is mapped once.
    ['admin', 'POST', /^\/directory-sync\/group-workspace-mappings$/, (q, p, b = {}) => {
      if (!ws(b.workspace_id)) return [404, backend('Workspace not found', 'AB08')];
      if (s.sync.mappings.some(m => m.group === b.group_unique_identifier)) return [409, backend('This group is already mapped to another workspace', 'AB09')];
      const m = { id: `map-${crypto.randomBytes(4).toString('hex')}`, group: b.group_unique_identifier, workspace: b.workspace_id, created_at: new Date().toISOString() };
      s.sync.mappings.push(m);
      return { id: m.id, group: { unique_identifier: m.group, name: groupOf(m.group)?.name ?? m.group }, workspace_id: m.workspace };
    }],
    ['admin', 'DELETE', /^\/directory-sync\/group-workspace-mappings\/([^/]+)$/, (q, [id]) => {
      const m = s.sync.mappings.find(x => x.id === id);
      if (!m) return [404, backend('Mapping not found', 'AB08')];
      s.sync.mappings = s.sync.mappings.filter(x => x !== m);
      const before = ws(m.workspace)?.people?.length || 0;
      resync();
      return { status: 'archived', group: m.group, workspace_id: m.workspace, workspace_name: ws(m.workspace)?.name, users_removed: before - (ws(m.workspace)?.people?.length || 0) };
    }],
    // A full sync runs at once: each mapped workspace gets the people of its groups (a directory's cache must be built).
    ['admin', 'POST', /^\/directory-sync\/force-sync$/, () => {
      if (!s.sync.domain) return [400, backend('Directory sync is not configured', 'AB01')];
      if (s.sync.syncHangs) return { message: 'Sync already in progress, full sync will follow' };
      s.sync.lastRun = new Date().toISOString();
      s.sync.lastStrategy = 'full';
      if (s.sync.syncFails) { s.sync.lastStatus = 'full_sync_failed'; s.sync.failure = s.sync.syncFails; }
      else { resync(); s.sync.lastStatus = 'full_sync_success'; s.sync.failure = null; }
      return { message: 'Full sync enqueued', job_id: crypto.randomUUID() };
    }],
    ['admin', 'GET', /^\/directory-sync\/domains$/, () => (!s.cie ? 404 : {
      domains: s.cie.directories.map(d => ({ domain: d.domain, provider: d.provider, count: d.status === 'cache_applied' ? { group: d.groups.length, user: d.users.length } : { group: 0, user: 0 } })), object: 'directory-sync' })],
    ['admin', 'GET', /^\/directory-sync\/groups$/, (q) => {
      const d = s.sync.domain && dir(s.sync.domain);
      const rows = d && d.status === 'cache_applied' ? d.groups.map(g => ({ unique_identifier: g.id, name: g.name, domain: d.domain })) : [];
      const page = Number(q.get('page')) || 1, size = Number(q.get('page_size')) || 50;
      return { groups: rows.slice((page - 1) * size, page * size), total: rows.length, page, page_size: size, object: 'directory-sync' };
    }],
    ['admin', 'GET', /^\/directory-sync\/group-workspace-mappings$/, () => ({
      mappings: (s.sync.domain ? s.sync.mappings : []).map(m => ({ id: m.id, group: { id: `g-${m.group}`, unique_identifier: m.group, name: groupOf(m.group)?.name ?? m.group },
        workspace: { id: m.workspace, name: ws(m.workspace)?.name }, status: 'active', created_at: m.created_at })), object: 'group-workspace-mapping' })],
    // The Cloud Identity Engine's directories.
    ['cie', 'GET', /^\/directory-sync\/v1\/domains$/, () => ({ success: true, result: (s.cie?.directories || []).map(d => ({
      directoryId: d.directoryId, domain: d.domain, provider: d.provider, sync_state: { state: 'IDLE', timestamp: null },
      status: { description: d.status, warning: d.status === 'waiting_initial_sync' ? [{ message: 'The initial full sync not completed', attention: 'customer', pseverity: 'blocker' }] : [],
        resource: d.status === 'cache_applied' ? { user: { status: 'cache_applied', ts: d.cacheAt }, group: { status: 'cache_applied', ts: d.cacheAt } } : {} },
      count: d.status === 'cache_applied' ? { group: d.groups.length, user: d.users.length } : [] })) })],
    // The console's own CIE Directory: SCIM people and groups. Every person is in the Everyone group.
    ['cie', 'POST', /^\/directory-sync\/v1\/cie-directory$/, (q, p, b = {}) => {
      if (!s.cie) return 403;
      if (typeof b.name !== 'string' || !b.name) return [400, joi('"name" is required')];
      if (dir(b.name)) return [409, { message: 'A directory with this name exists' }];
      const everyone = { id: crypto.randomUUID(), displayName: 'Everyone', members: [] };
      const d = { directoryId: crypto.randomUUID(), domain: b.name, provider: 'cie_directory', status: 'waiting_initial_sync', users: [], groups: [], scim: { users: [], groups: [everyone] } };
      s.cie.directories.push(d);
      return { directoryId: d.directoryId, tenantId: s.cie.tenantId, group: { displayName: 'Everyone', id: everyone.id } };
    }],
    ['cie', 'GET', /^\/directory-sync\/v1\/cie-directory\/users$/, (q) => {
      const d = scimDir(q.get('directoryId'));
      if (!d) return [400, joi('"directoryId" is not valid')];
      const start = Number(q.get('startIndex')) || 1, count = Number(q.get('count')) || 25;
      const rows = d.scim.users.slice(start - 1, start - 1 + count).map(u => ({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], id: u.id, userName: u.email,
        name: { givenName: u.first, familyName: u.last || '' }, emails: [{ type: 'work', primary: true, value: u.email }], password: '********', active: true,
        groups: d.scim.groups.filter(g => g.members.includes(u.id)).map(g => ({ value: g.id, display: g.displayName })) }));
      return { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], startIndex: start, itemsPerPage: count, totalResults: d.scim.users.length, Resources: rows };
    }],
    ['cie', 'POST', /^\/directory-sync\/v1\/cie-directory\/users$/, (q, p, b = {}) => {
      const d = scimDir(b.directoryId);
      if (!d) return [400, joi('"directoryId" is not valid')];
      const users = Array.isArray(b.users) ? b.users : [];
      for (const [i, u] of users.entries()) for (const k of ['firstName', 'email', 'password']) if (!u?.[k]) return [400, joi(`"users[${i}].${k}" is required`)];
      const ops = users.map(u => {
        const row = { id: crypto.randomUUID(), email: u.email.toLowerCase(), first: u.firstName, last: u.lastName || '' };
        d.scim.users.push(row);
        d.scim.groups.find(g => g.displayName === 'Everyone').members.push(row.id);
        return { method: 'POST', bulkId: row.id, status: '201', location: `/Users/${row.id}` };
      });
      cieChanged(d);
      return { schemas: ['urn:ietf:params:scim:api:messages:2.0:BulkResponse'], Operations: ops };
    }],
    ['cie', 'DELETE', /^\/directory-sync\/v1\/cie-directory\/users$/, (q, p, b = {}) => {
      const d = scimDir(b.directoryId);
      if (!d) return [400, joi('"directoryId" is not valid')];
      // Each person as { id, email }, as live: a bare ID is refused.
      const users = Array.isArray(b.users) ? b.users : [];
      for (const [i, u] of users.entries()) {
        if (!u || typeof u !== 'object') return [400, joi(`"users[${i}]" must be of type object`)];
        for (const k of ['id', 'email']) if (!u[k]) return [400, joi(`"users[${i}].${k}" is required`)];
      }
      const ids = new Set(users.map(u => u.id));
      d.scim.users = d.scim.users.filter(u => !ids.has(u.id));
      for (const g of d.scim.groups) g.members = g.members.filter(id => !ids.has(id));
      cieChanged(d);
      return { success: true };
    }],
    ['cie', 'POST', /^\/directory-sync\/v1\/cie-directory\/groups$/, (q, p, b = {}) => {
      const d = scimDir(b.directoryId);
      if (!d) return [400, joi('"directoryId" is not valid')];
      if (!/^[a-zA-Z0-9]+$/.test(b.displayName || '')) return [400, joi('"displayName" with value "' + b.displayName + '" fails to match the required pattern: /^[a-zA-Z0-9]+$/')];
      const g = { id: crypto.randomUUID(), displayName: b.displayName, members: [] };
      d.scim.groups.push(g);
      cieChanged(d);
      return [201, { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], id: g.id, displayName: g.displayName, members: [] }];
    }],
    ['cie', 'GET', /^\/directory-sync\/v1\/cie-directory\/groupId$/, (q) => {
      const d = scimDir(q.get('directoryId'));
      if (!d || !q.get('groupName')) return [400, joi('"groupName" is required')];
      const rows = d.scim.groups.filter(g => g.displayName === q.get('groupName')).map(g => ({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], id: g.id, displayName: g.displayName }));
      return { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], startIndex: 1, itemsPerPage: 100, Resources: rows };
    }],
    ['cie', 'PATCH', /^\/directory-sync\/v1\/cie-directory\/groups\/([^/]+)$/, (q, [id], b = {}) => {
      const d = scimDir(b.directoryId);
      const g = d?.scim.groups.find(x => x.id === id);
      if (!g) return [404, { message: 'insert or update on table violates foreign key constraint' }];
      for (const op of b.operations || []) {
        const ids = (op.value || []).map(v => v.value);
        if (op.op === 'add') g.members.push(...ids.filter(x => !g.members.includes(x) && d.scim.users.some(u => u.id === x)));
        if (op.op === 'remove') g.members = g.members.filter(x => !ids.includes(x));
      }
      cieChanged(d);
      return [204];
    }],
    ['cie', 'DELETE', /^\/directory-sync\/v1\/cie-directory\/groups\/([^/]+)$/, (q, [id], b = {}) => {
      const d = scimDir(b.directoryId);
      if (d) { d.scim.groups = d.scim.groups.filter(g => g.id !== id); cieChanged(d); }
      return [204];
    }],
    // Disconnecting: every mapping and synced person goes.
    ['admin', 'DELETE', /^\/directory-sync$/, () => {
      if (!s.sync.domain) return [404, backend('Directory sync is not configured', 'AB08')];
      const domain = s.sync.domain, groups = s.sync.mappings.length, users = synced();
      s.sync.domain = null;
      s.sync.mappings = [];
      for (const w of s.workspaces) w.people = [];
      return { message: 'Directory sync disabled and data archived', domain, groups_archived: groups, users_removed: users };
    }],
    // IAM scopes: a workspace needs one of its own, made first.
    ['iam', 'GET', /^\/scopes$/, () => ({ count: s.scopes.length, items: s.scopes.map(n => ({ id: `${n}:${tsgId}`, name: n, description: '', resources: [], tsg_id: tsgId })) })],
    ['iam', 'POST', /^\/scopes$/, (q, p, b = {}) => {
      if (!/^[A-Za-z0-9_]+$/.test(b.name || '')) return [400, { message: 'name must contain only letters, digits and underscores' }];
      if (s.scopes.includes(b.name)) return [409, { message: 'Scope already exists' }];
      s.scopes.push(b.name);
      return [201, { id: `${b.name}:${tsgId}`, name: b.name, description: b.description, resources: [] }];
    }],
    // IAM: every access policy in the tenant, as View Only reads them.
    // s.policiesAnswer stands in for an IAM that refuses, fails or answers in another shape (a status or [status, body]).
    ['iam', 'GET', /^\/access_policies$/, () => s.policiesAnswer ?? ({ count: s.policies.length, items: s.policies })],
    ['iam', 'POST', /^\/service_accounts$/, (q, p, b = {}) => {
      if (s.accountsDenied) return 403;
      if (!b.name) return [400, { _errors: [{ message: 'name is required' }] }];
      const a = { id: crypto.randomUUID(), name: b.name, tsg_id: tsgId, description: b.description || '', type: 'service_account',
        client_id: `${b.name}@${tsgId}.iam.panserviceaccount.com`, client_secret: crypto.randomBytes(18).toString('hex') };
      s.accounts.push(a);
      return [201, a];
    }],
    ['iam', 'POST', /^\/access_policies$/, (q, p, b = {}) => {
      if (s.grantDenied) return 403;
      if (!b.principal || !b.role || b.resource !== `prn:${tsgId}::::`) return [400, { _errors: [{ message: 'principal, role and resource are required' }] }];
      const row = policy(b.principal, b.role);
      s.policies.push(row);
      return [201, row];
    }],
    ['iam', 'DELETE', /^\/service_accounts\/([^/]+)$/, (q, p) => {
      const a = s.accounts.find(x => x.id === p[0]);
      if (!a) return 404;
      s.accounts = s.accounts.filter(x => x !== a);
      s.policies = s.policies.filter(x => x.principal !== a.client_id);
      return [200, { id: a.id }];
    }],
    // The workspace's directory-provisioned members, each with their email and gateway user ID. search is a
    // case-insensitive substring match over email and names, '_' and '%' literal, as live. No workspace_id: 404.
    ['control', 'GET', /^\/dp-members$/, (q) => {
      const w = ws(q.get('workspace_id'));
      if (!w) return 404;
      const term = (q.get('search') || '').toLowerCase();
      const rows = [...w.users, ...(w.people || [])].filter(u => [u.email, u.first_name, u.last_name].some(v => String(v || '').toLowerCase().includes(term)));
      return page(rows.map(u => ({ id: u.id, email: u.email, first_name: u.first_name, last_name: u.last_name,
        cie_unique_identifier: `cie-${u.id}`, workspace_role: u.role, object: 'dp-member' })), q);
    }],
  ];

  const server = http.createServer((req, res) => {
    s.raw.push({ method: req.method, url: req.url });
    let raw = '';
    req.on('data', c => { raw += c; });
    // s.hold: a promise that holds every answer until it settles, to test what waits on the management plane.
    req.on('end', () => (s.hold ? s.hold.then(answer) : answer()));
    async function answer() {
      const url = new URL(req.url, 'http://mock');
      const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(status === 204 ? undefined : JSON.stringify(data)); };

      if (req.method === 'POST' && url.pathname === '/oauth2/access_token') {
        s.tokenRequests++;
        const form = new URLSearchParams(raw);
        const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
        const made = s.accounts.find(a => req.headers.authorization === basic(a.client_id, a.client_secret));
        const writer = req.headers.authorization === basic(keysClientId, keysClientSecret)
          || (made && s.policies.some(x => x.principal === made.client_id && x.role === 'superuser'));
        if (made && s.accountsAsleep) return send(401, { error: 'invalid_client' });
        if (!writer && !made && req.headers.authorization !== basic(clientId, clientSecret)) return send(401, { error: 'invalid_client' });
        if (form.get('grant_type') !== 'client_credentials' || form.get('scope') !== `tsg_id:${tsgId}`) return send(400, { error: 'invalid_scope' });
        if (s.tokenBody) return send(200, s.tokenBody);   // s.tokenBody: a 200 that is not a usable token
        const access_token = `mock-token-${crypto.randomBytes(8).toString('hex')}`;
        s.tokens.add(access_token);
        if (writer && !s.keysReadOnly) s.writers.add(access_token);   // s.keysReadOnly: the Superuser was given View Only
        return send(200, { access_token, token_type: 'Bearer', expires_in: expiresIn });
      }

      // AI Gateway /v1/decisions stand-in for local dev and integration tests.
      // Supports configurable overrides via s.decisionsHandler(body, req) or s.decisionsUnavailable.
      if (req.method === 'POST' && url.pathname === '/v1/decisions') {
        if (s.decisionsUnavailable) return send(404, { error: { message: 'Route /v1/decisions not found', type: 'not_found' } });
        const auth = String(req.headers.authorization || '');
        if (!auth.startsWith('Bearer ') || auth.length < 10) return send(401, { error: { message: 'Invalid API key' } });
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: { message: 'Invalid JSON' } }); }
        if (typeof s.decisionsHandler === 'function') {
          const out = await s.decisionsHandler(body, req);
          if (Array.isArray(out)) return send(out[0], out[1]);
          return send(200, out);
        }
        const qs = body.questions && typeof body.questions === 'object' ? body.questions : {};
        const stateText = typeof body.state === 'string'
          ? body.state.toLowerCase()
          : typeof body.state?.question === 'string'
            ? body.state.question.toLowerCase()
            : JSON.stringify(body.state || '').toLowerCase();
        const answers = {};
        for (const [id, q] of Object.entries(qs)) {
          if (q.type === 'choice') {
            const keys = Array.isArray(q.criteria) ? q.criteria : Object.keys(q.criteria || {});
            let pick = keys[0] || 'other';
            if (id === 'recommended_model') {
              if (/fast|low[- ]?latency|routing|triage/.test(stateText)) pick = keys.find(k => /haiku|mini|flash/i.test(k)) || pick;
              else if (/cod|debug|refactor|sql/.test(stateText)) pick = keys.find(k => /sonnet|gpt-4o/i.test(k)) || pick;
              else if (/document|legal|research|analysis/.test(stateText)) pick = keys.find(k => /opus|sonnet/i.test(k)) || pick;
            } else if (id === 'route') {
              if (/guardrail|block|pii|redact|policy|446/.test(stateText)) pick = 'guardrail_troubleshooting';
              else if (/key|token|jwt|rotate|access|401|403/.test(stateText)) pick = 'access_key_request';
              else if (/admin|budget|sso|oidc|escalat|billing/.test(stateText)) pick = 'admin_escalation';
              else pick = 'quickstart_sdk';
            }
            const probs = Object.fromEntries(keys.map(k => [k, k === pick ? 0.88 : Number(((0.12) / Math.max(1, keys.length - 1)).toFixed(3))]));
            answers[id] = { type: 'choice', choice: pick, probabilities: probs, confidence: 0.88 };
          } else if (q.type === 'score') {
            const high = /pii|ssn|hipaa|sensitive|customer|patient|financial/.test(stateText);
            const med = /prod|production|external|support/.test(stateText);
            const score = high ? 1.85 : med ? 1.05 : 0.2;
            answers[id] = { type: 'score', score, confidence: 0.82, probabilities: { '0': high ? 0.05 : 0.7, '1': med ? 0.7 : 0.2, '2': high ? 0.85 : 0.1 } };
          } else if (q.type === 'noul') {
            let p = 0.15;
            if (id === 'needs_pii_protection') p = /pii|ssn|hipaa|sensitive|patient|customer data|confidential/.test(stateText) ? 0.94 : 0.12;
            else if (id === 'needs_guardrails') p = /pii|sensitive|prod|production|external|customer|public/.test(stateText) ? 0.91 : 0.2;
            else if (id === 'missing_budget_cap') p = body.state?.activeKeySummary && body.state.activeKeySummary.withBudgetCap < body.state.activeKeySummary.total ? 0.92 : 0.08;
            else if (id === 'missing_guardrail_policy') p = !Object.keys(body.state?.securitySettings || {}).length ? 0.95 : 0.07;
            else if (id === 'missing_key_expiry') p = body.state?.activeKeySummary && body.state.activeKeySummary.total > 0 && body.state.activeKeySummary.withExpiry === 0 ? 0.86 : 0.1;
            else if (id === 'sso_not_ready') p = (!body.state?.ssoConfigured || body.state?.demoSignIn) ? 0.93 : 0.05;
            else if (id === 'needs_escalation') p = /admin|budget|sso|outage|incident|urgent|escalat/.test(stateText) ? 0.89 : 0.14;
            answers[id] = { type: 'noul', noul: p };
          }
        }
        return send(200, { model: body.model || 'jev-latest', answers, usage: { input_tokens: 96, output_tokens: 0 }, provider: 'typesafe' });
      }

      // AI Gateway itself, called with a JWT: the portal's token check, and anyone trying a token locally.
      if (url.pathname === '/v1/models' || (req.method === 'POST' && url.pathname === '/v1/chat/completions')) {
        // A JWKS URL off the platform's own host is a provider someone set up in Strata Cloud Manager: read it.
        let urlKeys = [];
        try { if (!/(^|\.)paloaltonetworks\.com$/.test(new URL(s.auth.jwks_url).hostname)) urlKeys = (await (await fetch(s.auth.jwks_url)).json()).keys || []; } catch { /* none */ }
        const r = gatewayAuth(s, req, urlKeys);
        if (Array.isArray(r)) return send(r[0], r[1]);
        if (url.pathname === '/v1/models') return send(200, { object: 'list', data: s.models.anthropic.map(([m]) => ({ id: m, object: 'model' })) });
        s.jwtCalls.push({ ws: r.ws.id, slug: r.ws.slug, user: r.user, at: Date.now() });
        return send(200, { id: 'msg-mock', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }] });
      }

      const [plane, prefix] = PLANES.find(([, pre]) => url.pathname.startsWith(pre + '/')) || [];
      if (!plane) return send(403, DENIED);
      const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!s.tokens.has(bearer)) return send(401, { message: 'Invalid or expired access token' });
      const path = url.pathname.slice(prefix.length);
      const body = raw ? JSON.parse(raw) : undefined;
      s.calls.push({ plane, method: req.method, path, query: Object.fromEntries(url.searchParams), body });
      if (req.method !== 'GET' && !s.writers.has(bearer)) return send(403, DENIED);
      for (const [p, method, re, fn] of routes) {
        const m = p === plane && (method === '*' || req.method === method) && path.match(re);
        if (!m) continue;
        const out = fn(url.searchParams, m.slice(1), body, req.method, path);
        if (out === undefined) continue;
        if (out === 404) return send(404, backend('Resource not found. Please try again.', 'AB08'));
        if (out === 403) return send(403, DENIED);
        if (Array.isArray(out)) return send(out[0], out[1]);
        return send(200, out);
      }
      send(403, DENIED);   // anything else: not on SCM's allow-list
    }
  });

  return new Promise(resolve => server.listen(port, () => {
    const url = `http://localhost:${server.address().port}`;
    resolve({
      url,
      // The portal settings that point at this mock instead of the real Palo Alto Networks hosts.
      env: {
        SCM_CLIENT_ID: clientId, SCM_CLIENT_SECRET: clientSecret, SCM_TSG_ID: tsgId,
        SCM_AUTH_URL: `${url}/oauth2/access_token`, AIGW_API_BASE_URL: `${url}/ai_gw`, WORKSPACE_API_URL: `${url}/airs/workspace/v1`,
      },
      // The console's endpoints (cfg.endpoints) that point at this mock.
      endpoints: { authUrl: `${url}/oauth2/access_token`, controlUrl: `${url}/ai_gw`, workspaceUrl: `${url}/airs/workspace/v1`, cieUrl: `${url}/cie`, iamUrl: `${url}/iam/v1` },
      keyAdmin: { clientId: keysClientId, clientSecret: keysClientSecret, tsgId },
      state: s,
      close: () => new Promise(r => server.close(r)),
    });
  }));
}

// A stand-in OIDC identity provider, for the admin console's setup check and for trying the user portal
// locally. Discovery, an authorize endpoint that signs everyone in as `email` at once, a token endpoint, and the
// keys it signs access tokens with. A web app's client_credentials request is answered the way real IdPs do:
// invalid_client for a wrong ID or secret, unauthorized_client for the right ones. `style: 'keycloak'` answers
// both with unauthorized_client and tells them apart only in error_description, as Keycloak 26 does. ID tokens
// are unsigned, which the portal accepts because it reads them straight from the token endpoint (OIDC Core
// 3.1.3.7). Access tokens are RS256 JWTs carrying the claims AI Gateway reads (organisation_id, email_id, scope).
// Its JWKS also lists a 1024-bit RSA key and an EC key, which AI Gateway would not accept.
//   state.silentError: what a prompt=none request is answered with (login_required, say)
//   state.scopeError: answer a request for completions.write with invalid_scope
//   state.tokenEmail: sign the token request in as someone else
//   state.accessClaims: claims to add to (or, set to undefined, remove from) the access token
//   state.opaque: hand out an access token that is not a JWT
//   state.rotate(): sign with a new key from now on (the old one stays listed); state.retire(): drop the oldest
//   state.calls: every request it answered, as 'METHOD /path' under its path
//   state.discoveryIssuer: the issuer its discovery document names, in place of its own
//   state.idIss: the iss of the ID tokens it hands out, in place of its issuer
// path: serve under a path (/idp/realms/x), answering nothing outside it. publicIssuer: the issuer it calls itself
// and builds its endpoints on, as a provider behind a public address does, while it answers at url (its own address).
export function startStubIdp({ port = 0, clientId = 'portal', clientSecret = 'portal-secret', email = 'sarah.chen@example.com', groups = [], style = 'rfc', orgId = 'org-mock', path = '', publicIssuer = null } = {}) {
  const rsa = bits => crypto.generateKeyPairSync('rsa', { modulusLength: bits });
  const signing = [];
  let made = 0;
  const addKey = () => { const { privateKey, publicKey } = rsa(2048); signing.push({ kid: `stub-${++made}`, privateKey, publicKey }); };
  addKey();
  const weak = rsa(1024).publicKey.export({ format: 'jwk' });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const state = { tokenRequests: 0, authorizeRequests: [], calls: [], email, groups, orgId, accessClaims: {},
    rotate: addKey, retire: () => signing.shift(), kids: () => signing.map(k => k.kid) };
  let issuer, url;
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = claims => {
    const key = signing[signing.length - 1];
    const data = `${enc({ alg: 'RS256', typ: 'JWT', kid: key.kid })}.${enc(claims)}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url')}`;
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      const full = new URL(req.url, 'http://stub');
      if (path && full.pathname !== path && !full.pathname.startsWith(`${path}/`)) return send(404, { error: 'not_found' });
      const url = new URL(full.pathname.slice(path.length) + full.search, 'http://stub');
      state.calls.push(`${req.method} ${url.pathname}`);
      if (url.pathname === '/.well-known/openid-configuration') {
        return send(200, { issuer: state.discoveryIssuer || issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
          response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['none'] });
      }
      if (url.pathname === '/keys') {
        return send(200, { keys: [...signing.map(k => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' })),
          { ...weak, kid: 'stub-weak', use: 'sig', alg: 'RS256' }, { ...ec, kid: 'stub-ec', use: 'sig', alg: 'ES256' }] });
      }
      if (url.pathname === '/authorize') {
        if (url.searchParams.get('client_id') !== clientId) return send(400, { error: 'invalid_client' });
        const q = Object.fromEntries(url.searchParams);
        state.authorizeRequests.push(q);
        const back = new URL(url.searchParams.get('redirect_uri'));
        back.searchParams.set('state', url.searchParams.get('state') || '');
        const scope = q.scope || '';
        const refused = q.prompt === 'none' && state.silentError ? state.silentError
          : state.scopeError && scope.split(' ').includes('completions.write') ? 'invalid_scope' : null;
        if (refused) back.searchParams.set('error', refused);
        else back.searchParams.set('code', enc({ nonce: q.nonce, scope, email: state.tokenEmail || state.email }));
        res.writeHead(302, { Location: String(back) });
        return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        state.tokenRequests++;
        const form = new URLSearchParams(raw);
        const [id, secret] = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
        const kc = style === 'keycloak';
        if (id !== clientId || secret !== clientSecret) {
          return send(401, kc ? { error: 'unauthorized_client', error_description: 'Invalid client or Invalid client credentials' } : { error: 'invalid_client' });
        }
        if (form.get('grant_type') !== 'authorization_code') {
          return send(400, kc ? { error: 'unauthorized_client', error_description: 'Client not enabled to retrieve service account' } : { error: 'unauthorized_client' });
        }
        let code;
        try { code = JSON.parse(Buffer.from(form.get('code') || '', 'base64url')); } catch { return send(400, { error: 'invalid_grant' }); }
        const who = code.email || state.email, now = Math.floor(Date.now() / 1000);
        const claims = { iss: state.idIss || issuer, aud: clientId, sub: who, email: who, email_verified: true, name: who,
          groups: state.groups, nonce: code.nonce, exp: now + 300 };
        const access = state.opaque ? `opaque-${crypto.randomBytes(16).toString('hex')}` : sign({ iss: issuer, aud: 'ai-gateway', sub: who, iat: now, exp: now + 3600,
          scope: code.scope, email_id: who, organisation_id: state.orgId, ...state.accessClaims });
        return send(200, { id_token: `${enc({ alg: 'none' })}.${enc(claims)}.`, access_token: access, token_type: 'Bearer', expires_in: 3600 });
      }
      send(404, { error: 'not_found' });
    });
  });
  return new Promise(resolve => server.listen(port, () => {
    url = `http://localhost:${server.address().port}${path}`;
    issuer = publicIssuer ? publicIssuer.replace(/\/+$/, '') : url;
    resolve({ issuer, url, clientId, clientSecret, state, close: () => new Promise(r => server.close(r)) });
  }));
}
