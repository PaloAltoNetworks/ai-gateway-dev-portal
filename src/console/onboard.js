// Setup's changes to the tenant, made with the console's Superuser client (ONBOARD_ROUTES). Each one first checks
// whether it is done already, so running it again changes nothing, and reads back what it wrote. They throw
// OnboardError with a sentence for the admin; anything else is Strata Cloud Manager's own error, which admin.js
// words. What each call does live is in dev/management-api.md.

import { DEMO_DIRECTORY } from './scan.js';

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
// reuse: whether a workspace found by name may be used; one it refuses stops setup, to be renamed.
export async function ensureWorkspace(g, name, description = 'Made by AI User Portal setup.', { reuse = () => true } = {}) {
  const hit = (await g.freshWorkspaces()).find(w => norm(w.name) === norm(name));
  if (hit && !reuse(hit)) refuse(`A workspace named ${hit.name} exists, and setup did not make it. Give the demo's workspace another name.`);
  if (hit) return { id: hit.id, name: hit.name, created: false };
  const scope = scopeNameFor(name, new Set((await g.onboard.scopes()).map(s => s.name)));
  await g.onboard.createScope(scope, `AI User Portal: the ${name} workspace`);
  const w = await g.onboard.createWorkspace(name, description, scope);
  if (!w?.id) refuse(`Strata Cloud Manager did not say which workspace it made for ${name}.`);
  return { id: w.id, name: w.name || name, scope, created: true };
}

// Map one group of the connected directory to one workspace. AI Gateway takes any group ID, even one that does not
// exist, so the group is checked against the directory first.
// AI Gateway learns of a new workspace a few seconds after Strata Cloud Manager makes it, and until then answers
// 404 "Workspace not found". So that answer is tried again for up to waitMs before setup gives up.
export async function mapGroup(g, { groupId, workspaceId }, { groups, mappings, waitMs = 60_000, pollMs = 3_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  groups ??= await g.tenant.syncGroups();
  mappings ??= await g.tenant.mappings();
  const group = groups.find(x => x.unique_identifier === groupId);
  if (!group) refuse('That group is not in the directory AI Gateway syncs from. Scan again.');
  const have = mappings.find(m => m.group?.unique_identifier === groupId);
  if (have?.workspace?.id === workspaceId) return { changed: false, id: have.id, group: group.name };
  if (have) refuse(`The ${group.name} group is already mapped to ${have.workspace?.name || 'another workspace'}. A group maps to one workspace.`);
  const until = Date.now() + waitMs;
  let m;
  for (;;) {
    try { m = await g.onboard.addMapping(groupId, workspaceId); break; }
    catch (err) {
      if (err?.status !== 404 || !/workspace not found/i.test(err.detail || '')) throw err;
      if (Date.now() >= until) refuse(`AI Gateway does not know the workspace for the ${group.name} group yet. Wait a minute, then try again.`);
      await sleep(pollMs);
    }
  }
  if (!m?.id) refuse(`AI Gateway did not say which mapping it made for the ${group.name} group. Scan again.`);
  return { changed: true, id: m.id, group: group.name };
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

/* ── A demo tenant: one list of people drives the console's own Cloud Identity Engine directory ── */
// Each workspace in the list becomes a group in the directory and a workspace in Strata Cloud Manager; each person
// is a member of the groups of their workspaces. Keycloak signs the same people in (admin.js).
export { DEMO_DIRECTORY };
export const DEFAULT_ROSTER = Object.freeze({
  workspaces: ['Demo Research', 'Demo Support'],
  people: [
    { name: 'Priya Raman', email: 'priya.raman@example.com', workspaces: ['Demo Research', 'Demo Support'] },
    { name: 'Marcus Lee', email: 'marcus.lee@example.com', workspaces: ['Demo Research'] },
    { name: 'Sofia Garcia', email: 'sofia.garcia@example.com', workspaces: ['Demo Support'] },
    { name: 'Tom Okafor', email: 'tom.okafor@example.com', workspaces: ['Demo Support'] },
  ],
});
// A group's name in the directory: the workspace name with letters and digits only (the directory allows no other).
export const groupName = workspace => String(workspace).replace(/[^A-Za-z0-9]/g, '');
const EMAIL = /^[^\s@'"<>,;]+@[^\s@'"<>,;]+\.[^\s@'"<>,;]+$/;

// The list as the admin edited it, checked and tidied: 1 to 5 workspaces, 1 to 25 people, each in at least one of
// them. `reserved`: emails that may not be on it (the outsider, who is in no workspace).
export function checkRoster(r, { reserved = [] } = {}) {
  const workspaces = (Array.isArray(r?.workspaces) ? r.workspaces : []).map(w => String(w ?? '').trim().replace(/\s+/g, ' '));
  if (!workspaces.length || workspaces.length > 5) refuse('Give the demo 1 to 5 workspaces.');
  const keys = new Set();
  for (const w of workspaces) {
    if (!w || w.length > 60) refuse('Give each workspace a name of up to 60 characters.');
    if (!groupName(w)) refuse(`${w} needs a letter or digit in its name.`);
    if (keys.has(groupName(w).toLowerCase())) refuse(`Two workspaces would have the same group name, ${groupName(w)}. Rename one.`);
    keys.add(groupName(w).toLowerCase());
  }
  const list = Array.isArray(r?.people) ? r.people : [];
  if (!list.length || list.length > 25) refuse('Give the demo 1 to 25 people.');
  const seen = new Set();
  const people = list.map(p => {
    const name = String(p?.name ?? '').trim().replace(/\s+/g, ' ');
    const email = String(p?.email ?? '').trim().toLowerCase();
    if (!name || name.length > 80) refuse('Give each person a name of up to 80 characters.');
    if (!EMAIL.test(email) || email.length > 254) refuse(`${email || name}: enter an email address.`);
    if (reserved.includes(email)) refuse(`${email} is the person in no workspace. Use another email.`);
    if (seen.has(email)) refuse(`${email} is on the list twice.`);
    seen.add(email);
    const ws = [...new Set((Array.isArray(p.workspaces) ? p.workspaces : []).map(w => String(w).trim().replace(/\s+/g, ' ')))];
    const unknown = ws.find(w => !workspaces.includes(w));
    if (unknown) refuse(`${name} is in ${unknown}, which is not one of the demo's workspaces.`);
    if (!ws.length) refuse(`Put ${name} in at least one workspace.`);
    return { name, email, workspaces: ws };
  });
  return { workspaces, people };
}

// The console's directory: found by name, or made. Strata Cloud Manager cannot delete a directory, so a later demo
// reuses it.
export async function ensureDirectory(g, name = DEMO_DIRECTORY) {
  const hit = (await g.tenant.cieDirectories()).find(d => d.domain === name);
  if (hit) return { id: hit.directoryId, created: false };
  const made = await g.onboard.cie.createDirectory(name);
  if (!made?.directoryId) refuse('The Cloud Identity Engine did not say which directory it made.');
  return { id: made.directoryId, created: true };
}

// Makes the directory hold exactly the list: adds and removes people, makes groups, sets each group's members, and
// deletes groups the console made earlier that left the list. `before`: group names the console made earlier.
// `password`: a password for each new person (they never use it: Keycloak signs them in). Answers whether anything
// changed (the directory then needs a full sync), and the IDs of the people and groups.
export async function syncRoster(g, directoryId, roster, { before = [], password, onProgress = () => {} } = {}) {
  const cie = g.onboard.cie;
  let users = await cie.users(directoryId);
  let changed = false;
  const want = new Map(roster.people.map(p => [p.email, p]));
  const missing = roster.people.filter(p => !users.some(u => u.email === p.email));
  if (missing.length) {
    await cie.addUsers(directoryId, missing.map(p => {
      const [first, ...rest] = p.name.split(' ');
      return { firstName: first, ...(rest.length && { lastName: rest.join(' ') }), email: p.email, password: password() };
    }));
    changed = true;
    onProgress(`${missing.length} added.`);
  }
  const extra = users.filter(u => !want.has(u.email));
  if (extra.length) { await cie.deleteUsers(directoryId, extra); changed = true; onProgress(`${extra.length} removed.`); }
  if (missing.length || extra.length) users = await cie.users(directoryId);
  const absent = roster.people.filter(p => !users.some(u => u.email === p.email));
  if (absent.length) refuse(`The Cloud Identity Engine did not keep ${absent.map(p => p.email).join(', ')}.`);
  const idOf = Object.fromEntries(users.map(u => [u.email, u.id]));

  const groups = {};
  for (const w of roster.workspaces) {
    const name = groupName(w);
    let grp = await cie.findGroup(directoryId, name);
    if (!grp) { grp = await cie.createGroup(directoryId, name); changed = true; }
    if (!grp?.id) refuse(`The Cloud Identity Engine did not say which group it made for ${w}.`);
    groups[name] = grp.id;
    const should = new Set(roster.people.filter(p => p.workspaces.includes(w)).map(p => idOf[p.email]));
    const has = new Set(users.filter(u => u.groups.some(x => x.id === grp.id)).map(u => u.id));
    const add = [...should].filter(id => !has.has(id)), drop = [...has].filter(id => !should.has(id));
    if (add.length) { await cie.members(directoryId, grp.id, 'add', add); changed = true; }
    if (drop.length) { await cie.members(directoryId, grp.id, 'remove', drop); changed = true; }
  }
  for (const name of before) {
    if (groups[name] || name.toLowerCase() === 'everyone') continue;
    const old = await cie.findGroup(directoryId, name);
    if (old) { await cie.deleteGroup(directoryId, old.id); changed = true; }
  }
  return { changed, users: idOf, groups };
}

// Whether the directory's cache holds what was last written to it: built (cache_applied) after `since` (ms).
// AI Gateway reads people and groups from that cache, which only a full sync in Cloud Identity Engine builds.
export async function directoryCache(g, directoryId, since = 0) {
  const d = (await g.tenant.cieDirectories()).find(x => x.directoryId === directoryId);
  if (!d) return { found: false, ready: false };
  const ts = Object.values(d.status?.resource || {}).map(x => Number(x?.ts) || 0);
  const at = ts.length ? Math.max(...ts) * 1000 : 0;
  const built = d.status?.description === 'cache_applied';
  return { found: true, built, ready: built && at >= since, at: at || null, users: Number(d.count?.user) || 0, groups: Number(d.count?.group) || 0 };
}
