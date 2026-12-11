// The admin console's scan: what the tenant already has, and which way setup should go from there.
// scanTenant() only reads, with the console's own account (CONSOLE_ROUTES), so View Only is enough. classify(),
// jwksKind() and issuerFromJwks() are pure. What each read returns live is in dev/management-api.md.

// The Cloud Identity Engine directory the console makes for a demo tenant, and finds again by this name. There is
// no API to delete a directory, so a later demo reuses it.
export const DEMO_DIRECTORY = 'ai-user-portal-demo';

const settle = p => p.then(value => ({ value }), error => ({ error }));
const reason = err => (err?.upstream ? `HTTP ${err.upstream}` : err?.status ? `HTTP ${err.status}` : err?.message || 'no answer');

// One directory as the Cloud Identity Engine lists it. ready: its cache is built, so AI Gateway can sync from it.
// A new directory waits for its first full sync, which only a person can start, in Cloud Identity Engine.
export function directoryOf(d, demoName = DEMO_DIRECTORY) {
  const status = d?.status?.description || null;
  return {
    id: d.directoryId, name: d.domain, type: d.provider || null,
    users: Number(d.count?.user) || 0, groups: Number(d.count?.group) || 0,
    status, ready: status === 'cache_applied', waiting: status === 'waiting_initial_sync',
    demo: d.domain === demoName,
  };
}

// Keys hosted on paloaltonetworks.com are the platform's own, not a provider the customer set up.
export function jwksKind(url) {
  if (!url) return null;
  try { const h = new URL(url).hostname; return h === 'paloaltonetworks.com' || h.endsWith('.paloaltonetworks.com') ? 'platform' : 'custom'; } catch { return null; }
}

// The issuer a JWKS URL most likely belongs to, by the provider's own URL pattern. Only a guess: setup confirms it
// against the issuer's discovery document before using it.
export function issuerFromJwks(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const p = u.pathname.replace(/\/+$/, '');
  let m;
  if (u.hostname === 'login.microsoftonline.com' && (m = p.match(/^\/([^/]+)\/discovery\/v2\.0\/keys$/))) return { provider: 'Entra ID', issuer: `https://login.microsoftonline.com/${m[1]}/v2.0` };
  if (u.hostname === 'login.microsoftonline.com' && (m = p.match(/^\/([^/]+)\/discovery\/keys$/))) return { provider: 'Entra ID', issuer: `https://sts.windows.net/${m[1]}/` };
  if (/\.(okta|oktapreview|okta-emea)\.com$/.test(u.hostname)) {
    if ((m = p.match(/^\/oauth2\/([^/]+)\/v1\/keys$/))) return { provider: 'Okta', issuer: `${u.origin}/oauth2/${m[1]}` };
    if (p === '/oauth2/v1/keys') return { provider: 'Okta', issuer: u.origin };
  }
  if ((m = p.match(/^(.*\/realms\/[^/]+)\/protocol\/openid-connect\/certs$/))) return { provider: 'Keycloak', issuer: `${u.origin}${m[1]}` };
  if (u.hostname === 'www.googleapis.com' && /^\/oauth2\/v3\/certs$/.test(p)) return { provider: 'Google', issuer: 'https://accounts.google.com' };
  if (/\.auth0\.com$/.test(u.hostname) && p === '/.well-known/jwks.json') return { provider: 'Auth0', issuer: `${u.origin}/` };
  if (p.endsWith('/.well-known/jwks.json')) return { provider: null, issuer: `${u.origin}${p.slice(0, -'/.well-known/jwks.json'.length)}` || u.origin };
  return null;
}

// Reads everything the scan needs, at the same time. Each part that could not be read says why, and the rest of
// the profile still fills in. consoleKids: the signing key IDs the console copied to AI Gateway itself.
export async function scanTenant(g, { clientId, consoleKids = [], demoName = DEMO_DIRECTORY, orgId, demoBuilt = false } = {}) {
  const t = g.tenant;
  const [workspaces, sync, status, groups, mappings, directories, policies] = await Promise.all([
    settle(g.freshWorkspaces()), settle(t.sync()), settle(t.syncStatus()), settle(t.syncGroups()), settle(t.mappings()),
    settle(t.cieDirectories()), settle(t.accessPolicies()),
  ]);
  const problems = {};
  const note = (part, r) => { if (r.error) problems[part] = reason(r.error); return r.value; };

  const wsList = (note('workspaces', workspaces) || []).map(w => ({ id: w.id, name: w.name }));
  const roles = (note('account', policies) || []).filter(p => p.principal === clientId).map(p => p.role);
  const account = { roles: [...new Set(roles)], superuser: roles.some(r => r === 'superuser' || r === 'msp_superuser'), viewOnly: roles.includes('view_only_admin') };

  const dirs = (note('directories', directories) || []).map(d => directoryOf(d, demoName));
  const s = note('sync', sync);
  const st = note('status', status);
  const connected = s && Array.isArray(s.domains) && s.domains.length && s.status !== 'inactive' ? s.domains[0] : null;
  const maps = (note('mappings', mappings) || []).map(m => ({ id: m.id, group: { id: m.group?.unique_identifier, name: m.group?.name }, workspace: { id: m.workspace?.id, name: m.workspace?.name }, status: m.status }));
  const last = st?.sync_types?.find(x => x.domain === connected) || st?.sync_types?.[0] || null;

  // How many people are in each mapped workspace (up to 100 each).
  const counts = await Promise.all([...new Set(maps.map(m => m.workspace.id).filter(Boolean))].map(async id => [id, await t.memberCount(id).catch(() => null)]));

  let jwt = { kids: [], consoleKids, outsideKids: [], jwksUrl: null, jwksKind: null, issuer: null, trust: false };
  if (orgId) {
    const r = await settle(t.jwtTrust(orgId));
    const trust = note('jwt', r);
    if (trust) {
      const outsideKids = trust.kids.filter(k => !consoleKids.includes(k));
      const kind = jwksKind(trust.jwksUrl);
      jwt = { kids: trust.kids, consoleKids, outsideKids, jwksUrl: kind === 'custom' ? trust.jwksUrl : null, jwksKind: kind,
        issuer: kind === 'custom' ? issuerFromJwks(trust.jwksUrl) : null, trust: kind === 'custom' || outsideKids.length > 0 };
    }
  }

  const profile = {
    account,
    // The Cloud Identity Engine is there when AI Gateway names its tenant, or when it lists a directory.
    cie: { tenant: s?.tenant_id ? true : dirs.length ? true : (sync.error && directories.error ? null : false), region: s?.region || null, directories: dirs },
    sync: {
      connected, attribute: connected ? s.user_identity_attr || null : null,
      mappedGroups: maps.length, syncedUsers: Number(st?.total_synced_users) || 0,
      groups: (note('groups', groups) || []).map(x => ({ id: x.unique_identifier, name: x.name })),
      mappings: maps,
      last: last ? { status: last.sync_status || null, at: last.last_sync_run || last.last_successful_sync || null, failure: last.failure_reason || null } : null,
      demo: !!connected && connected === demoName,
    },
    workspaces: { total: wsList.length, list: wsList, members: Object.fromEntries(counts) },
    jwt,
    problems,
  };
  return { ...profile, ...classify(profile, { demoBuilt }) };
}

// Which way setup goes, and why, in a sentence each:
//   ready         Ready: directory sync is connected, groups are mapped and people are synced.
//   finish-sync   Finish sync: a directory is there, but sync is off, nothing is mapped, or no one is synced yet.
//   demo          Demo tenant: the Cloud Identity Engine has no directory with people the console could connect, or AI Gateway
//                 syncs from the console's own directory and this setup has not built the demo there (so its sign-in provider and
//                 tokens are missing). demoBuilt: this setup built it.
//   activate-cie  Activate the Cloud Identity Engine first, in Strata Cloud Manager.
// null: the scan could not tell (both directory reads failed).
export function classify(p, { demoBuilt = false } = {}) {
  const why = [];
  if (p.cie.tenant === null) return { track: null, why: ['Strata Cloud Manager did not answer the directory reads, so the console cannot tell what this tenant has.'] };
  if (!p.cie.tenant) return { track: 'activate-cie', why: ['This tenant has no Cloud Identity Engine. AI Gateway gets its people from it.'] };
  const s = p.sync;
  if (s.connected) {
    const ready = s.mappedGroups && s.syncedUsers;
    if (s.demo && !(ready && demoBuilt)) {
      why.push(`AI Gateway syncs from ${s.connected}, the console's demo directory, ${!s.mappedGroups ? 'but no group is mapped to a workspace yet.'
        : !s.syncedUsers ? 'but no one is synced yet.' : 'but this setup has not started its sign-in provider.'}`);
      return { track: 'demo', why };
    }
    if (ready) {
      why.push(`AI Gateway syncs people from the ${s.connected} directory: ${s.mappedGroups} ${s.mappedGroups === 1 ? 'group is' : 'groups are'} mapped to workspaces and ${s.syncedUsers} ${s.syncedUsers === 1 ? 'person is' : 'people are'} synced.`);
      return { track: 'ready', why };
    }
    why.push(s.mappedGroups ? `AI Gateway is connected to the ${s.connected} directory and groups are mapped, but no one is synced yet.`
      : `AI Gateway is connected to the ${s.connected} directory, but no group is mapped to a workspace yet.`);
    return { track: 'finish-sync', why };
  }
  const usable = p.cie.directories.filter(d => d.ready && !d.demo && d.users > 0);
  if (usable.length) {
    why.push(usable.length === 1 ? `The Cloud Identity Engine has the ${usable[0].name} directory, but AI Gateway does not sync from it yet.`
      : `The Cloud Identity Engine has ${usable.length} directories, but AI Gateway does not sync from any of them yet.`);
    return { track: 'finish-sync', why };
  }
  why.push(p.cie.directories.length ? 'The Cloud Identity Engine has no directory with people that AI Gateway could sync from.' : 'The Cloud Identity Engine has no directory yet.');
  return { track: 'demo', why };
}
