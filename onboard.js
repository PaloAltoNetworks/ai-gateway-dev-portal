// Setup's changes to the tenant, made with the console's Superuser client (ONBOARD_ROUTES). Each one first checks
// whether it is done already, so running it again changes nothing, and reads back what it wrote. They throw
// OnboardError with a sentence for the admin; anything else is Strata Cloud Manager's own error, which admin.js
// words. What each call does live is in API-FINDINGS.md.

export class OnboardError extends Error {}
const refuse = msg => { throw new OnboardError(msg); };
export const ATTRIBUTES = ['Mail', 'User Principal Name'];
const norm = s => String(s || '').trim().toLowerCase();

// Connect AI Gateway to one Cloud Identity Engine directory. Never switches: switching removes every synced person
// and every mapping, so a tenant that syncs from another directory is refused.
export async function connectDirectory(g, { domain, attribute = 'Mail' }) {
  if (!ATTRIBUTES.includes(attribute)) refuse('Match people by Mail or User Principal Name.');
  const now = await g.tenant.sync();
  const current = Array.isArray(now.domains) ? now.domains[0] : null;
  if (current === domain) return { changed: false, domain };
  if (current) refuse(`AI Gateway already syncs from the ${current} directory. Setup never changes that: switching would remove every synced person and mapping.`);
  const listed = (await g.tenant.syncDomains()).domains || [];
  if (!listed.some(d => d.domain === domain)) refuse(`The Cloud Identity Engine has no directory named ${domain}.`);
  await g.onboard.connect(domain, attribute);
  const back = await g.tenant.sync();
  if (back.domains?.[0] !== domain) refuse('AI Gateway did not keep the connection. Try again, or connect the directory in Strata Cloud Manager.');
  return { changed: true, domain };
}

// A scope name for a new workspace: letters, digits and underscores only, not taken yet.
export function scopeNameFor(name, taken) {
  const base = `aiup_${norm(name).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'workspace'}`;
  let n = base;
  for (let i = 2; taken.has(n); i++) n = `${base}_${i}`;
  return n;
}

// The workspace with this name (ignoring case), or a new one. A workspace needs a scope of its own, made first.
// Strata Cloud Manager cannot delete a workspace, so a later run reuses it by name.
export async function ensureWorkspace(g, name, description = 'Made by AI User Portal setup.') {
  const hit = (await g.freshWorkspaces()).find(w => norm(w.name) === norm(name));
  if (hit) return { id: hit.id, name: hit.name, created: false };
  const scope = scopeNameFor(name, new Set((await g.onboard.scopes()).map(s => s.name)));
  await g.onboard.createScope(scope, `AI User Portal: the ${name} workspace`);
  const w = await g.onboard.createWorkspace(name, description, scope);
  if (!w?.id) refuse(`Strata Cloud Manager did not say which workspace it made for ${name}.`);
  return { id: w.id, name: w.name || name, scope, created: true };
}

// Map one group of the connected directory to one workspace. AI Gateway takes any group ID, even one that does not
// exist, so the group is checked against the directory first.
export async function mapGroup(g, { groupId, workspaceId }, { groups, mappings } = {}) {
  groups ??= await g.tenant.syncGroups();
  mappings ??= await g.tenant.mappings();
  const group = groups.find(x => x.unique_identifier === groupId);
  if (!group) refuse('That group is not in the directory AI Gateway syncs from. Scan again.');
  const have = mappings.find(m => m.group?.unique_identifier === groupId);
  if (have?.workspace?.id === workspaceId) return { changed: false, id: have.id, group: group.name };
  if (have) refuse(`The ${group.name} group is already mapped to ${have.workspace?.name || 'another workspace'}. A group maps to one workspace.`);
  const m = await g.onboard.addMapping(groupId, workspaceId);
  return { changed: true, id: m?.id, group: group.name };
}

// Start a full sync and wait until AI Gateway has run one. Done when the last run is a new full sync that
// succeeded; a sync already running is followed by the full one. Not done in time: { done: false } (AI Gateway
// also syncs every 15 minutes, so people still arrive).
export async function syncAndWait(g, wsIds, { timeoutMs = 180_000, pollMs = 5_000, onProgress = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const lastRun = st => st?.sync_types?.[0] || null;
  const before = lastRun(await g.tenant.syncStatus())?.last_sync_run || null;
  await g.onboard.forceSync();
  const started = Date.now();
  for (;;) {
    const st = await g.tenant.syncStatus();
    const run = lastRun(st);
    const members = Object.fromEntries(await Promise.all(wsIds.map(async id => [id, await g.tenant.memberCount(id).catch(() => null)])));
    const done = !!run && run.last_sync_run !== before && run.last_strategy === 'full' && /success/.test(run.sync_status || '');
    onProgress({ synced: Number(st.total_synced_users) || 0, members, status: run?.sync_status || null });
    if (done) return { done: true, synced: Number(st.total_synced_users) || 0, members, failure: null };
    if (/fail/.test(run?.sync_status || '') && run.last_sync_run !== before) return { done: false, synced: Number(st.total_synced_users) || 0, members, failure: run.failure_reason || 'AI Gateway says the sync failed.' };
    if (Date.now() - started >= timeoutMs) return { done: false, synced: Number(st.total_synced_users) || 0, members, failure: null };
    await sleep(pollMs);
  }
}
