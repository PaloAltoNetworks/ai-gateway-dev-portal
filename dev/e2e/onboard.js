// Finishing directory sync, end to end against a real tenant: setup finishes directory sync. The tenant must sync from a directory
// with groups mapped. The run saves that, disconnects directory sync, and then the admin console, with
// its key admin account, connects the same directory again, maps the same groups to the same workspaces, runs a
// full sync and waits for people. It checks the refusals (no typed confirmation, a group mapped elsewhere) write
// nothing, and that a second run changes nothing. It leaves the tenant as it found it, and restores what differs
// if a step fails. Disconnecting removes every synced person until the sync brings them back, so run it only on
// a tenant you may change. Prints counts and kinds, never names, hosts or IDs.
//
//   SCM_CREDS_FILE=<View Only> KEY_ADMIN_CREDS_FILE=<Superuser> bun dev/e2e/onboard.js
//   RESTORE=1 ... bun dev/e2e/onboard.js     restores from the saved state and stops
//
// Each creds file holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>". The
// state before the run is saved (mode 600) to SAVE_FILE, by default in the temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../../src/console/admin.js';
import { DEFAULT_ENDPOINTS } from '../../src/shared/gateway.js';

const env = process.env;
if (!env.SCM_CREDS_FILE || !env.KEY_ADMIN_CREDS_FILE) { console.error('Set SCM_CREDS_FILE and KEY_ADMIN_CREDS_FILE.'); process.exit(2); }
const creds = f => {
  const t = fs.readFileSync(f.replace(/^~(?=\/)/, os.homedir()), 'utf8');
  const clientId = t.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret = t.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
  return { clientId, clientSecret, tsgId: clientId?.match(/@(\d+)\./)?.[1] };
};
const viewOnly = creds(env.SCM_CREDS_FILE), keyAdmin = creds(env.KEY_ADMIN_CREDS_FILE);
const SAVE = env.SAVE_FILE || path.join(os.tmpdir(), 'aiup-e2e-onboard-saved.json');
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
const wait = ms => new Promise(r => setTimeout(r, ms));
const realFetch = globalThis.fetch;

// The run's own Superuser calls, to save, disconnect and restore. Not through the console.
const ADMIN = `${DEFAULT_ENDPOINTS.apiBase}/admin/v2`;
let bearer = null;
async function su(method, p, body) {
  if (!bearer) {
    const r = await realFetch(DEFAULT_ENDPOINTS.authUrl, { method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${keyAdmin.clientId}:${keyAdmin.clientSecret}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: `tsg_id:${keyAdmin.tsgId}` }) });
    if (!r.ok) throw new Error(`the key admin account could not sign in (${r.status})`);
    bearer = (await r.json()).access_token;
  }
  const r = await realFetch(ADMIN + p, { method, headers: { authorization: `Bearer ${bearer}`, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p.split('/').slice(0, 3).join('/')} answered ${r.status}`);
  return text ? JSON.parse(text) : {};
}
const state = async () => {
  const [s, m, st] = await Promise.all([su('GET', '/directory-sync'), su('GET', '/directory-sync/group-workspace-mappings'), su('GET', '/directory-sync/status')]);
  return { domain: s.domains?.[0] || null, attribute: s.user_identity_attr || 'Mail', synced: Number(st.total_synced_users) || 0,
    maps: (m.mappings || []).map(x => ({ group: x.group.unique_identifier, name: x.group.name, workspace: x.workspace.id })) };
};
const sameMaps = (a, b) => JSON.stringify(a.map(x => `${x.group}>${x.workspace}`).sort()) === JSON.stringify(b.map(x => `${x.group}>${x.workspace}`).sort());

// Puts back what differs from the saved state: the connection, the attribute, then each missing mapping.
async function restore(saved) {
  let now = await state();
  if (now.domain && now.domain !== saved.domain) throw new Error('directory sync is connected to another directory; restore it by hand');
  if (now.domain !== saved.domain || now.attribute !== saved.attribute) await su('PUT', '/directory-sync', { domains: [saved.domain], user_identity_attr: saved.attribute });
  for (const m of saved.maps) if (!now.maps.some(x => x.group === m.group)) await su('POST', '/directory-sync/group-workspace-mappings', { group_unique_identifier: m.group, workspace_id: m.workspace });
  now = await state();
  if (!sameMaps(now.maps, saved.maps)) await su('POST', '/directory-sync/force-sync', {});
  return state();
}

if (env.RESTORE) {
  const saved = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
  const now = await restore(saved);
  console.log(now.domain === saved.domain && sameMaps(now.maps, saved.maps) ? 'Restored.' : 'Not restored: check directory sync by hand.');
  process.exit(0);
}

// Every call the console makes to Strata Cloud Manager, by method and path, to count its writes.
const calls = [];
globalThis.fetch = (url, opts = {}) => {
  const u = new URL(String(url instanceof Request ? url.url : url));
  if (u.hostname !== '127.0.0.1') calls.push({ method: (opts.method || 'GET').toUpperCase(), path: u.pathname });
  return realFetch(url, opts);
};
const writes = from => calls.slice(from).filter(c => c.method !== 'GET' && !c.path.endsWith('/access_token'));

const saved = await state();
if (!saved.domain || !saved.maps.length) { console.error('The tenant must sync from a directory with groups mapped.'); process.exit(2); }
fs.writeFileSync(SAVE, JSON.stringify(saved), { mode: 0o600 });
console.log(`Saved: connected, ${saved.maps.length} mappings, ${saved.synced} synced. RESTORE=1 puts it back.`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-onboard-'));
fs.chmodSync(dir, 0o700);
const port = 4194, code = crypto.randomBytes(32).toString('base64url');
const server = createAdminConsole({ configPath: path.join(dir, 'config.json'), port, token: code, docsBase: 'https://example.com/' });
await new Promise(r => server.listen(port, '127.0.0.1', r));
const CON = `http://127.0.0.1:${port}`;
const session = (await (await realFetch(`${CON}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CON }, body: JSON.stringify({ code }) })).json()).session;
const api = async (method, p, body) => {
  const r = await realFetch(CON + p, { method, headers: { authorization: `Bearer ${session}`, origin: CON, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
async function finished(seconds = 240) {
  for (let i = 0; i < seconds; i++) {
    const { body } = await api('GET', '/api/setup/job');
    if (body?.job && !body.job.running) return body.job;
    await wait(1000);
  }
  throw new Error('the run did not finish');
}

try {
  check('the View Only service account is saved', (await api('POST', '/api/setup/scm', viewOnly)).status === 200);
  const ka = await api('POST', '/api/setup/keyadmin', keyAdmin);
  check('the key admin account is saved', ka.status === 200, ka.body?.error || '');

  await su('DELETE', '/directory-sync');
  check('directory sync is disconnected', !(await state()).domain);

  let scan = (await api('GET', '/api/setup/scan')).body;
  const listed = scan.cie.directories.find(d => d.name === saved.domain);
  check('the scan offers to finish sync and offers the directory', scan.track === 'finish-sync' && !scan.sync.connected && !!listed?.ready && listed.users > 0,
    `track ${scan.track}, ${scan.plan.steps.map(s => s.id).join(', ')}`);

  let mark = calls.length;
  const wrong = await api('POST', '/api/setup/connect', { directory: saved.domain, attribute: saved.attribute, confirm: 'not it' });
  check('connecting without the typed name is refused and writes nothing', wrong.status === 400 && !writes(mark).length);

  mark = calls.length;
  const t0 = Date.now();
  const con = await api('POST', '/api/setup/connect', { directory: saved.domain, attribute: saved.attribute, confirm: saved.domain });
  check('the console connects the directory', con.status === 200 && con.body.changed === true, con.body?.error || `${((Date.now() - t0) / 1000).toFixed(1)} s, ${writes(mark).length} write`);
  const back = await state();
  check('AI Gateway syncs from it, matching by the same attribute', back.domain === saved.domain && back.attribute === saved.attribute);

  mark = calls.length;
  check('connecting again changes nothing', (await api('POST', '/api/setup/connect', { directory: saved.domain, confirm: saved.domain })).body?.changed === false && !writes(mark).length);

  scan = (await api('GET', '/api/setup/scan')).body;
  const offered = saved.maps.filter(m => scan.suggestions.some(s => s.group.id === m.group));
  check('the scan suggests each group that was mapped', offered.length === saved.maps.length, `${scan.suggestions.length} suggestions`);

  mark = calls.length;
  const t1 = Date.now();
  const started = await api('POST', '/api/setup/map', { mappings: saved.maps.map(m => ({ groupId: m.group, group: m.name, workspaceId: m.workspace })) });
  check('mapping starts', started.status === 200, started.body?.error || '');
  let job = await finished();
  check('the groups are mapped and a full sync ran', !job.error && job.steps.map(s => s.state).join() === 'done,done',
    job.error || `${job.steps.map(s => `${s.id} ${s.state}`).join(', ')}; ${((Date.now() - t1) / 1000).toFixed(0)} s`);
  check('it wrote one mapping per group and one sync', writes(mark).length === saved.maps.length + 1, writes(mark).map(w => w.method).join(' '));
  let now = await state();
  check('the mappings are the ones there were', sameMaps(now.maps, saved.maps));
  check('people are synced again', now.synced > 0, `${now.synced} now, ${saved.synced} before`);

  scan = (await api('GET', '/api/setup/scan')).body;
  check('the scan says the tenant is ready', scan.track === 'ready', `track ${scan.track}`);

  mark = calls.length;
  await api('POST', '/api/setup/map', { mappings: saved.maps.map(m => ({ groupId: m.group, group: m.name, workspaceId: m.workspace })) });
  job = await finished();
  check('mapping again only runs a sync', !job.error && writes(mark).map(w => w.path.split('/').pop()).join() === 'force-sync', job.error || '');

  if (saved.maps.length > 1 && saved.maps[0].workspace !== saved.maps[1].workspace) {
    mark = calls.length;
    await api('POST', '/api/setup/map', { mappings: [{ groupId: saved.maps[0].group, group: saved.maps[0].name, workspaceId: saved.maps[1].workspace }] });
    job = await finished();
    check('a group mapped elsewhere stops the run and writes nothing', /already mapped/.test(job.error || '') && !writes(mark).length);
  }

  const audit = fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l).audit);
  check('every change is in the audit log', ['onboard.connect', 'onboard.map', 'onboard.sync'].every(e => audit.includes(e)), audit.filter(e => e.startsWith('onboard.')).join(', '));
} catch (err) {
  check('the run finished', false, err.message);
} finally {
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
  const end = await restore(saved).catch(err => ({ error: err.message }));
  check('the tenant is as it was', !end.error && end.domain === saved.domain && end.attribute === saved.attribute && sameMaps(end.maps, saved.maps),
    end.error || `${end.synced} synced`);
}
const failed = results.filter(ok => !ok).length;
console.log(failed ? `${failed} of ${results.length} checks failed.` : `All ${results.length} checks passed.`);
process.exit(failed ? 1 : 0);
