// The tenant scan end to end against a real tenant: the admin console saves the View Only service account, reads
// the tenant, and shows a track and its plan. Read-only: it checks that no call it made wrote anything, and that
// no secret from the organisation's auth settings reached the browser. Prints counts and kinds, never names,
// hosts or IDs.
//
//   SCM_CREDS_FILE=<View Only> bun dev/e2e/scan.js
//
// The creds file holds "Client ID: <name>@<tsg>.iam.panserviceaccount.com" and "Client Secret: <secret>".
// EXPECT_TRACK=ready|finish-sync|demo|activate-cie fails the run when the scan picks another track.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createAdminConsole } from '../../src/console/admin.js';

const env = process.env;
if (!env.SCM_CREDS_FILE) { console.error('Set SCM_CREDS_FILE.'); process.exit(2); }
const t = fs.readFileSync(env.SCM_CREDS_FILE.replace(/^~(?=\/)/, os.homedir()), 'utf8');
const clientId = t.match(/client\s*id\s*[:=]\s*(\S+)/i)?.[1], clientSecret = t.match(/client\s*secret\s*[:=]\s*(\S+)/i)?.[1];
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

// Every request the console makes, by method, to check the scan only read.
const methods = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => {
  const u = String(url instanceof Request ? url.url : url);
  if (!u.startsWith('http://127.0.0.1')) methods.push({ method: (opts.method || 'GET').toUpperCase(), token: u.includes('/oauth2/access_token') });
  return realFetch(url, opts);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-e2e-scan-'));
fs.chmodSync(dir, 0o700);
const port = 4193, code = crypto.randomBytes(32).toString('base64url');
const server = createAdminConsole({ configPath: path.join(dir, 'config.json'), port, token: code, docsBase: 'https://example.com/' });
await new Promise(r => server.listen(port, '127.0.0.1', r));
const CON = `http://127.0.0.1:${port}`;
const session = (await (await realFetch(`${CON}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CON }, body: JSON.stringify({ code }) })).json()).session;
const api = async (method, p, body) => {
  const r = await realFetch(CON + p, { method, headers: { authorization: `Bearer ${session}`, origin: CON, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text || 'null') };
};

try {
  const s = await api('POST', '/api/setup/scm', { clientId, clientSecret });
  check('the View Only service account is saved', s.status === 200, `${s.body?.workspaces?.length ?? 0} workspaces`);
  const before = methods.length;
  const t0 = Date.now();
  const r = await api('GET', '/api/setup/scan');
  const p = r.body;
  check('the scan answers', r.status === 200, `${((Date.now() - t0) / 1000).toFixed(1)} s`);
  check('every call it made was a read', methods.slice(before).every(m => m.method === 'GET' || m.token), `${methods.length - before} calls`);
  check('the account\'s role is read from IAM', p.account.viewOnly === true, p.account.roles.join(', '));
  check('the Cloud Identity Engine is found', p.cie.tenant === true, `${p.cie.directories.length} directories, ${p.cie.directories.filter(d => d.ready).length} ready, ${p.cie.directories.filter(d => d.waiting).length} waiting for a first sync`);
  check('directory sync is read', typeof p.sync.connected === 'string' || p.sync.connected === null,
    `${p.sync.connected ? 'connected' : 'off'}, attribute ${p.sync.attribute}, ${p.sync.mappedGroups} mappings, ${p.sync.syncedUsers} synced, ${p.sync.groups.length} groups`);
  check('mapped workspaces have member counts', p.sync.mappings.every(m => m.workspace.id in p.workspaces.members), Object.values(p.workspaces.members).join(', '));
  check('JWT trust is read', p.jwt && Array.isArray(p.jwt.kids), `${p.jwt.kids.length} static keys, ${p.jwt.outsideKids.length} not the console's, JWKS URL ${p.jwt.jwksKind || 'none'}, trust ${p.jwt.trust}`);
  check('nothing could not be read', !Object.keys(p.problems).length, JSON.stringify(p.problems));
  check('a track and a plan', ['ready', 'finish-sync', 'demo', 'activate-cie'].includes(p.track) && p.plan.steps.length > 0, `track ${p.track}: ${p.plan.steps.map(x => x.id).join(', ')}`);
  if (env.EXPECT_TRACK) check(`the track is ${env.EXPECT_TRACK}`, p.track === env.EXPECT_TRACK);
  check('no registry credentials or SCIM token in the answer', !/registry_credentials|scim_token|password/i.test(r.text));
} finally {
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(ok => !ok).length;
console.log(failed ? `${failed} of ${results.length} checks failed.` : `All ${results.length} checks passed.`);
process.exit(failed ? 1 : 0);
