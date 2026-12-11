// What the console would do for a scanned tenant, in order: plan(profile) → { track, steps }. Pure.
// Each step: { id, title, detail, kind }, where kind is
//   write   the console changes something in Strata Cloud Manager (tenant: true for organisation-wide changes)
//   manual  someone does it in Strata Cloud Manager; the console waits and checks
//   input   the admin answers in the console
// The admin sees the plan before anything runs.
import { DEMO_DIRECTORY } from './scan.js';

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// The directory that finishing sync connects: the only usable one, else the one with the most people.
export const directoryToConnect = p => p.cie.directories.filter(d => d.ready && !d.demo && d.users > 0).sort((a, b) => b.users - a.users)[0] || null;

// For each group of the connected directory that is not mapped yet: the workspace with the same name (ignoring
// case, spaces and punctuation), or a new workspace named after the group. A group the Cloud Identity Engine
// makes for every directory ("Everyone") is left out: mapping it would let the whole directory into one workspace.
export function suggestMappings(p) {
  const mapped = new Set(p.sync.mappings.map(m => m.group.id));
  const taken = new Set(p.sync.mappings.map(m => m.workspace.id));
  return p.sync.groups.filter(g => !mapped.has(g.id) && norm(g.name) !== 'everyone').map(g => {
    const ws = p.workspaces.list.find(w => norm(w.name) === norm(g.name) && !taken.has(w.id));
    return { group: g, workspace: ws ? { id: ws.id, name: ws.name } : { id: null, name: g.name }, create: !ws };
  });
}

const signIn = p => ({
  id: 'sign-in', kind: 'input', title: 'Connect your sign-in provider',
  detail: p.jwt.issuer?.issuer
    ? `Your organisation already trusts tokens from ${p.jwt.issuer.provider || 'an identity provider'} (${p.jwt.issuer.issuer}). People can sign in with the same provider.`
    : 'People sign in to the user portal with your identity provider. You enter its issuer, client ID and secret.',
});
const jwtFirst = p => (p.jwt.trust ? [{
  id: 'jwt-first', kind: 'write', title: 'Lead with tokens in the user portal',
  detail: 'Your organisation already trusts tokens from an identity provider, so the user portal offers a token first and keeps personal keys behind a link.',
}] : []);
const fullSync = { id: 'full-sync', kind: 'write', tenant: true, title: 'Run a full sync and wait until people appear', detail: 'AI Gateway syncs every 15 minutes. The console starts a full sync now and checks every few seconds.' };

export function plan(p, { track = p.track } = {}) {
  if (track === 'ready') return { track, steps: [...jwtFirst(p), signIn(p)] };

  if (track === 'finish-sync') {
    const steps = [];
    if (!p.sync.connected) {
      const d = directoryToConnect(p);
      steps.push({ id: 'connect', kind: 'write', tenant: true, title: d ? `Connect AI Gateway to the ${d.name} directory` : 'Connect AI Gateway to a directory',
        detail: `AI Gateway matches people by their email address (Mail).${d ? ` ${d.name} has ${plural(d.users, 'person', 'people')} in ${plural(d.groups, 'group', 'groups')}.` : ''}` });
      steps.push({ id: 'map', kind: 'input', title: 'Choose a workspace for each group', detail: 'After connecting, the console lists the directory\'s groups and suggests the workspace with the same name.' });
    } else {
      const s = suggestMappings(p);
      const creates = s.filter(x => x.create).length;
      steps.push({ id: 'map', kind: 'write', tenant: true, title: s.length ? `Map ${plural(s.length, 'group', 'groups')} to workspaces` : 'Map groups to workspaces',
        detail: s.length ? `${s.map(x => `${x.group.name} → ${x.workspace.name}${x.create ? ' (new)' : ''}`).join(', ')}.${creates ? ` The console creates ${plural(creates, 'workspace', 'workspaces')}.` : ''} You can change each one first.`
          : 'Every group of this directory is mapped already. Add people to a mapped group in your directory.' });
    }
    steps.push(fullSync, ...jwtFirst(p), signIn(p));
    return { track, steps };
  }

  // C, and D once the Cloud Identity Engine is active: a demo tenant built from one list of people.
  const demoDir = p.cie.directories.find(d => d.demo);
  const steps = [];
  if (track === 'activate-cie') steps.push({ id: 'activate-cie', kind: 'manual', title: 'Activate the Cloud Identity Engine', detail: 'In Strata Cloud Manager. The console checks every 10 seconds and carries on when it is active.' });
  steps.push(
    { id: 'people', kind: 'input', title: 'Choose the demo people and their groups', detail: 'Filled in for you: two workspaces with a few people each, and one person in no workspace. Each group becomes a workspace.' },
    demoDir ? { id: 'directory', kind: 'write', title: `Use the ${demoDir.name} directory`, detail: 'The console made it for an earlier demo. Its people and groups are replaced with the new list.' }
      : { id: 'directory', kind: 'write', title: `Create the ${DEMO_DIRECTORY} directory in the Cloud Identity Engine`, detail: 'A directory the console keeps the demo people and groups in. Strata Cloud Manager cannot delete a directory, so later demos reuse it.' },
  );
  // Changes to the directory reach AI Gateway only through a full sync in Cloud Identity Engine, which has no API.
  steps.push({ id: 'first-sync', kind: 'manual', title: demoDir?.ready ? 'Run a full sync of the directory, if its people changed' : 'Run a full sync of the directory',
    detail: `${demoDir?.ready ? 'Only if the list of people changed. ' : ''}After the console writes the people and groups: in Cloud Identity Engine, choose Full Sync for the directory. There is no API for it. The console checks until it is done.` });
  steps.push(
    { id: 'workspaces', kind: 'write', title: 'Create a workspace for each group', detail: 'Workspaces with the same name are reused. Strata Cloud Manager cannot delete a workspace, so they stay after the demo.' },
    // Someone may have connected AI Gateway to the demo directory already.
    ...(p.sync.demo ? [] : [{ id: 'connect', kind: 'write', tenant: true, title: 'Connect AI Gateway to the demo directory', detail: 'Matching people by email address. Only when AI Gateway syncs from no other directory.' }]),
    { id: 'map', kind: 'write', tenant: true, title: 'Map each group to its workspace' },
    fullSync,
    { id: 'keycloak', kind: 'write', title: 'Start the demo sign-in provider', detail: 'Keycloak in Docker on this computer, with the same people. The user portal signs them in with it.' },
    { id: 'jwt', kind: 'write', tenant: true, title: 'Let AI Gateway accept its tokens', detail: 'The console copies Keycloak\'s public signing keys to AI Gateway.' },
  );
  return { track, steps };
}
