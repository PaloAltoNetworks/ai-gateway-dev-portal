// A demo tenant end to end against a real tenant, in two parts, because the Full Sync of a Cloud Identity
// Engine directory has no API and someone has to click it.
//
// Part 1 (default): the console's directory. Makes or reuses ai-user-portal-demo, writes the default people and
// groups, checks the directory holds exactly them, that a second write changes nothing, and that a list with one
// person fewer removes them (the full list is written again after), and reads whether its
// cache is built. When AI Gateway syncs from another directory, it also checks that the console refuses to build a
// demo there and writes nothing. Then it says whether the Full Sync is still needed.
//
// Part 2 (FULL=1): once the directory's cache is built, the whole build through the console. A tenant that syncs
// from another directory has it saved and disconnected first (FULL=1 is for a tenant you may change). The console
// builds the demo (workspaces, connect, map, sync, Keycloak in Docker, sign-in, JWT); the run checks the people are
// members of their workspaces and that AI Gateway accepts a demo person's token at GATEWAY_URL; then the console
// removes the demo, and the run connects the saved directory and mappings again. Prints counts and kinds, never
// names, hosts or IDs.
//
//   SCM_CREDS_FILE=<View Only> KEY_ADMIN_CREDS_FILE=<Superuser> bun dev/e2e/demo-tenant.js
//   FULL=1 GATEWAY_URL=<gateway>/v1 ... bun dev/e2e/demo-tenant.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../../src/console/admin.js';
import { createGateway, gatewayConfigFromEnv, ONBOARD_ROUTES, DEFAULT_ENDPOINTS } from '../../src/shared/gateway.js';
import { DEMO_DIRECTORY, DEFAULT_ROSTER, groupName, ensureDirectory, syncRoster, directoryCache } from '../../src/console/onboard.js';

const env = process.env;
if (!env.SCM_CREDS_FILE || !env.KEY_ADMIN_CREDS_FILE) { console.error('Set SCM_CREDS_FILE and KEY_ADMIN_CREDS_FILE.'); process.exit(2); }
const creds = f => {
  const t = fs.readFileSync(f.replace(/^~(?=\/)/, os.homedir()), 'utf8');
  const clientId = t.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret = t.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
  return { clientId, clientSecret, tsgId: clientId?.match(/@(\d+)\./)?.[1] };
};
const viewOnly = creds(env.SCM_CREDS_FILE), keyAdmin = creds(env.KEY_ADMIN_CREDS_FILE);
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const done = () => {
  const failed = results.filter(ok => !ok).length;
  console.log(failed ? `${failed} of ${results.length} checks failed.` : `All ${results.length} checks passed.`);
  process.exit(failed ? 1 : 0);
};
const realFetch = globalThis.fetch;
const g = createGateway(gatewayConfigFromEnv({ SCM_CLIENT_ID: keyAdmin.clientId, SCM_CLIENT_SECRET: keyAdmin.clientSecret, SCM_TSG_ID: keyAdmin.tsgId }), { routes: ONBOARD_ROUTES });

// Every call the console makes to Strata Cloud Manager, to count its writes.
const calls = [];
globalThis.fetch = (url, opts = {}) => {
  const u = new URL(String(url instanceof Request ? url.url : url));
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') calls.push({ method: (opts.method || 'GET').toUpperCase(), path: u.pathname });
  return realFetch(url, opts);
};
const writes = from => calls.slice(from).filter(c => c.method !== 'GET' && !c.path.endsWith('/access_token'));

async function startConsole(dir) {
  const port = 4195, code = crypto.randomBytes(32).toString('base64url');
  const server = createAdminConsole({ configPath: path.join(dir, 'config.json'), port, token: code, docsBase: 'https://example.com/', cacheWait: { timeoutMs: 60_000, pollMs: 5000 } });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  const CON = `http://127.0.0.1:${port}`;
  const session = (await (await realFetch(`${CON}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CON }, body: JSON.stringify({ code }) })).json()).session;
  const api = async (method, p, body) => {
    const r = await realFetch(CON + p, { method, headers: { authorization: `Bearer ${session}`, origin: CON, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const finished = async (seconds = 900) => {
    for (let i = 0; i < seconds; i++) {
      const { body } = await api('GET', '/api/setup/job');
      if (body?.job && !body.job.running) return body.job;
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('the run did not finish');
  };
  const close = async () => { server.closeAllConnections?.(); await new Promise(r => server.close(r)); };
  check('the console takes both accounts', (await api('POST', '/api/setup/scm', viewOnly)).status === 200 && (await api('POST', '/api/setup/keyadmin', keyAdmin)).status === 200);
  return { api, finished, close };
}

/* ── Part 1: the directory ── */
const dir = await ensureDirectory(g);
check('the console\'s directory is there', !!dir.id, dir.created ? 'created' : 'reused');
const pw = () => `${crypto.randomBytes(18).toString('base64url')}-Aa9!`;
const first = await syncRoster(g, dir.id, DEFAULT_ROSTER, { password: pw, before: DEFAULT_ROSTER.workspaces.map(groupName) });
const users = await g.onboard.cie.users(dir.id);
const want = DEFAULT_ROSTER.people.map(p => p.email).sort();
check('it holds exactly the listed people', JSON.stringify(users.map(u => u.email).sort()) === JSON.stringify(want), `${users.length} people, ${first.changed ? 'written' : 'already there'}`);
check('no password left the client', users.every(u => !('password' in u)));
const inGroup = (w) => users.filter(u => u.groups.some(x => x.id === first.groups[groupName(w)])).map(u => u.email).sort();
check('each group has its people', DEFAULT_ROSTER.workspaces.every(w => JSON.stringify(inGroup(w)) === JSON.stringify(DEFAULT_ROSTER.people.filter(p => p.workspaces.includes(w)).map(p => p.email).sort())),
  DEFAULT_ROSTER.workspaces.map(w => inGroup(w).length).join(' and '));
check('writing the list again changes nothing', (await syncRoster(g, dir.id, DEFAULT_ROSTER, { password: pw, before: DEFAULT_ROSTER.workspaces.map(groupName) })).changed === false);
// Removing a person: a list without the last one deletes them from the directory, and the full list brings them back.
const fewer = { ...DEFAULT_ROSTER, people: DEFAULT_ROSTER.people.slice(0, -1) };
await syncRoster(g, dir.id, fewer, { password: pw, before: DEFAULT_ROSTER.workspaces.map(groupName) });
const left = (await g.onboard.cie.users(dir.id)).map(u => u.email).sort();
check('a list with one person fewer removes them', JSON.stringify(left) === JSON.stringify(fewer.people.map(p => p.email).sort()), `${left.length} people`);
await syncRoster(g, dir.id, DEFAULT_ROSTER, { password: pw, before: DEFAULT_ROSTER.workspaces.map(groupName) });
const back = (await g.onboard.cie.users(dir.id)).map(u => u.email).sort();
check('the full list brings them back', JSON.stringify(back) === JSON.stringify(want), `${back.length} people`);
const cache = await directoryCache(g, dir.id);
console.log(`      cache: ${cache.built ? `built, ${cache.users} people, ${cache.groups} groups` : 'not built yet'}`);

const sync = await g.tenant.sync();
const current = sync.domains?.[0] || null;
if (current && current !== DEMO_DIRECTORY && !env.FULL) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-demo-'));
  const c = await startConsole(tmp);
  const from = calls.length;
  const r = await c.api('POST', '/api/setup/demo', { roster: DEFAULT_ROSTER, confirm: DEMO_DIRECTORY });
  check('on a tenant that syncs another directory, the console refuses and writes nothing', r.status === 400 && /Setup never changes that/.test(r.body?.error || '') && !writes(from).length);
  await c.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (!env.FULL) {
  if (!cache.built || users.length > cache.users) console.log(`Next: in Cloud Identity Engine, choose Full Sync for ${DEMO_DIRECTORY}, then run with FULL=1.`);
  done();
}

/* ── Part 2: the whole build through the console ── */
if (!cache.ready && !(cache.built && cache.users >= users.length)) { check('the directory\'s cache is built', false, `choose Full Sync for ${DEMO_DIRECTORY} in Cloud Identity Engine first`); done(); }
const ADMIN = `${DEFAULT_ENDPOINTS.apiBase}/admin/v2`;
const su = async (method, p, body) => {
  const t = await (await realFetch(DEFAULT_ENDPOINTS.authUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded',
    authorization: `Basic ${Buffer.from(`${keyAdmin.clientId}:${keyAdmin.clientSecret}`).toString('base64')}` }, body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${keyAdmin.tsgId}` }) })).json();
  const r = await realFetch(ADMIN + p, { method, headers: { authorization: `Bearer ${t.access_token}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} answered ${r.status}`);
  const text = await r.text();
  return text ? JSON.parse(text) : {};
};
let saved = null;
if (current && current !== DEMO_DIRECTORY) {
  const m = await su('GET', '/directory-sync/group-workspace-mappings');
  saved = { domain: current, attribute: sync.user_identity_attr || 'Mail', maps: (m.mappings || []).map(x => ({ group: x.group.unique_identifier, workspace: x.workspace.id })) };
  const file = path.join(os.tmpdir(), 'aiup-e2e-demo-saved.json');
  fs.writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  await su('DELETE', '/directory-sync');
  check('the tenant\'s own directory sync is saved and turned off', !(await g.tenant.sync()).domains?.length, `${saved.maps.length} mappings saved`);
}
// Someone may have connected AI Gateway to the console's directory already. Remove then leaves that connection on, as
// the console did not make it, and takes out only the demo's mappings.
const connectedBefore = current === DEMO_DIRECTORY;
const mapsBefore = connectedBefore ? (await g.tenant.mappings()).length : 0;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-demo-'));
const c = await startConsole(tmp);
try {
  if (env.GATEWAY_URL) await c.api('POST', '/api/setup/gateway', { url: env.GATEWAY_URL, portalName: 'AI User Portal', skipCheck: true });
  const scan = (await c.api('GET', '/api/setup/scan')).body;
  check('the scan offers a demo tenant', scan.track === 'demo' || scan.track === 'finish-sync', `track ${scan.track}, Docker ${scan.demoTenant?.docker}`);
  const t0 = Date.now();
  const r = await c.api('POST', '/api/setup/demo', { roster: DEFAULT_ROSTER, confirm: DEMO_DIRECTORY });
  check('the build starts', r.status === 200, r.body?.error || '');
  const job = await c.finished();
  check('every step is done', !job.error && job.steps.every(s => s.state === 'done' || s.state === 'skipped'),
    job.error || `${job.steps.map(s => `${s.id} ${s.state}`).join(', ')}; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  const after = (await c.api('GET', '/api/setup/scan')).body;
  check('the tenant is ready', after.track === 'ready', `track ${after.track}, ${after.sync.syncedUsers} synced`);
  const members = after.sync.mappings.map(m => after.workspaces.members[m.workspace.id]);
  check('each demo workspace has its people', DEFAULT_ROSTER.workspaces.every(w => {
    const m = after.sync.mappings.find(x => x.group.name?.toLowerCase() === groupName(w).toLowerCase());
    return m && after.workspaces.members[m.workspace.id] >= DEFAULT_ROSTER.people.filter(p => p.workspaces.includes(w)).length;
  }), members.join(' and '));
  if (env.GATEWAY_URL) {
    // A demo token is a Demo page call, which answers once setup is finished.
    await c.api('POST', '/api/setup/done', {});
    // A key AI Gateway was just given can take minutes to reach the hosted gateway: a new token every 15 s, for up to 10 minutes.
    const t1 = Date.now();
    let tok;
    for (;;) {
      tok = (await c.api('POST', '/api/demo/token', { email: DEFAULT_ROSTER.people[0].email })).body;
      if (tok?.gateway?.code !== 'unknown_key' || Date.now() - t1 > 600_000) break;
      await new Promise(r => setTimeout(r, 15_000));
    }
    check('AI Gateway accepts a demo person\'s token', tok?.gateway?.ok === true,
      `${tok?.gateway?.code || tok?.gateway?.text || tok?.error || 'accepted'}, after ${Math.round((Date.now() - t1) / 1000)} s`);
  }
  const rm = await c.api('POST', '/api/setup/demo/remove', { confirm: DEMO_DIRECTORY });
  check('remove starts', rm.status === 200, rm.body?.error || '');
  const gone = await c.finished();
  check('the demo is removed', !gone.error && gone.steps.every(s => s.state === 'done'), gone.error || gone.steps.map(s => `${s.id} ${s.state}`).join(', '));
  const syncNow = await g.tenant.sync(), emptied = !(await g.onboard.cie.users(dir.id)).length;
  if (connectedBefore) check('directory sync stays as it was, without the demo\'s mappings, and the directory is empty',
    syncNow.domains?.[0] === DEMO_DIRECTORY && (await g.tenant.mappings()).length === mapsBefore && emptied);
  else check('directory sync is off and the directory is empty', !syncNow.domains?.length && emptied);
} catch (err) {
  check('the run finished', false, err.message);
} finally {
  await c.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  if (saved) {
    try {
      const now = await g.tenant.sync();
      if (now.domains?.[0] && now.domains[0] !== saved.domain) await su('DELETE', '/directory-sync');
      if (now.domains?.[0] !== saved.domain) await su('PUT', '/directory-sync', { domains: [saved.domain], user_identity_attr: saved.attribute });
      const have = (await su('GET', '/directory-sync/group-workspace-mappings')).mappings || [];
      for (const m of saved.maps) if (!have.some(x => x.group.unique_identifier === m.group)) await su('POST', '/directory-sync/group-workspace-mappings', { group_unique_identifier: m.group, workspace_id: m.workspace });
      await su('POST', '/directory-sync/force-sync', {});
      const back = await su('GET', '/directory-sync/group-workspace-mappings');
      check('the tenant\'s own directory sync is back', (await g.tenant.sync()).domains?.[0] === saved.domain && saved.maps.every(m => back.mappings.some(x => x.group.unique_identifier === m.group && x.workspace.id === m.workspace)));
    } catch (err) { check('the tenant\'s own directory sync is back', false, err.message); }
  }
}
done();
