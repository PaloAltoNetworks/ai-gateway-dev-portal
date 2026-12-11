// Setup without a browser. `up` runs the admin console in this process, on a loopback port with a one-time code
// nothing else sees, and makes the calls the setup page makes, in its order. `down` takes back what the console
// made. Both print no secrets.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAdminConsole } from './admin.js';
import { directoryToConnect } from './plan.js';
import { DEMO_DIRECTORY } from './scan.js';
import { loadConfig, checkPrivateDir, writeAtomic } from './config.js';
import { DEMO_REALM } from './demo-idp.js';

// 0 set up; 1 failed; 2 bad arguments; 3 waiting on the admin: the output says what to do, then run it again.
export const EXIT = { done: 0, failed: 1, usage: 2, waiting: 3 };
export class Usage extends Error {}
class Stop extends Error {
  constructor(message, code = EXIT.failed) { super(message); this.code = code; }
}

const FLAGS = {
  up: { '--creds': 'creds', '--gateway': 'gateway', '--directory': 'directory', '--groups': 'groups', '--portal-url': 'portalUrl',
    '--sso-issuer': 'ssoIssuer', '--sso-creds': 'ssoCreds', '--target': 'target', '--out': 'out', '--wait': 'wait', '--config': 'config' },
  down: { '--config': 'config' },
};
const TARGETS = ['docker', 'kubernetes', 'linux'];

export function parseHeadlessArgs(cmd, args) {
  const o = { yes: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a, inline = eq > 0 ? a.slice(eq + 1) : undefined;
    if (flag === '--yes' && inline === undefined) { o.yes = true; continue; }
    const key = FLAGS[cmd][flag];
    if (!key) throw new Usage(`Unknown option for ${cmd}: ${a}`);
    const v = inline ?? args[++i];
    if (v === undefined || v === '') throw new Usage(`${flag} needs a value.`);
    o[key] = v;
  }
  if (cmd === 'up') {
    if (o.target && !TARGETS.includes(o.target)) throw new Usage('--target is docker, kubernetes or linux.');
    if (o.wait !== undefined && !(Number(o.wait) >= 0 && Number(o.wait) <= 24 * 60)) throw new Usage('--wait is a number of minutes, up to 1440.');
    const sso = ['portalUrl', 'ssoIssuer', 'ssoCreds'].filter(k => o[k]);
    if (sso.length && sso.length < 3) throw new Usage('Sign-in needs all three of --portal-url, --sso-issuer and --sso-creds.');
  }
  return o;
}

const home = p => p.replace(/^~(?=\/|$)/, os.homedir());
const tilde = p => (p.startsWith(os.homedir() + '/') ? `~${p.slice(os.homedir().length)}` : p);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hostOf = u => { try { return new URL(u).host; } catch { return u; } };

// A service account or a sign-in client, from a file: "Client ID: …" and "Client Secret: …" lines (as Strata Cloud
// Manager shows them), KEY=value lines (SCM_CLIENT_ID=…) or JSON ({"client_id": …}). A TSG ID line is optional.
export function readCreds(file, flag = '--creds') {
  let t;
  try { t = fs.readFileSync(home(file), 'utf8'); } catch (err) {
    throw new Stop(`${flag}: could not read ${file}${err.code === 'ENOENT' ? ', there is no such file' : `: ${err.message}`}.`);
  }
  const pick = name => t.match(new RegExp(`${name}"?\\s*[:=]\\s*"?([^\\s",]+)`, 'i'))?.[1];
  const clientId = pick('client[\\s_-]*id'), clientSecret = pick('client[\\s_-]*secret'), tsgId = pick('tsg[\\s_-]*id');
  if (!clientId || !clientSecret) throw new Stop(`${flag}: ${file} needs a client ID and a client secret, as "Client ID: …" and "Client Secret: …" lines.`);
  return { clientId, clientSecret, ...(tsgId && /^\d+$/.test(tsgId) && { tsgId }) };
}

// The console, here, for the length of one command. Its answers carry sentences, which become the output.
async function openConsole(configPath, opts) {
  const code = crypto.randomBytes(32).toString('base64url');
  const server = createAdminConsole({ configPath, token: code, ...opts });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let session = null;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { ...(session && { authorization: `Bearer ${session}` }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) throw Object.assign(new Stop(j.error || `The admin console answered HTTP ${r.status}.`), { body: j });
    return j;
  };
  session = (await call('POST', '/api/session', { code })).session;
  const close = () => { server.stopLocal(); server.closeAllConnections?.(); return new Promise(r => server.close(r)); };
  return { call, close };
}

function output(print, tty) {
  const m = tty ? { ok: '✓', warn: '!', fail: '✗', run: '…', dot: ' ' } : { ok: 'ok', warn: '!!', fail: 'xx', run: '..', dot: '  ' };
  const line = mark => (label, text) => print(`  ${mark} ${(label || '').padEnd(9)} ${text}`);
  return { ok: line(m.ok), warn: line(m.warn), fail: line(m.fail), run: line(m.run), note: line(m.dot), print };
}

// Follows one setup run, printing each step as it finishes, a step that waits on the admin once, and a step that
// runs longer than a few seconds once. Returns the run as it ended.
async function follow(c, out, job, pollMs) {
  const shown = new Map(), started = new Map();
  for (;;) {
    for (const st of job.steps) {
      if (st.state === 'running' && !started.has(st.id)) started.set(st.id, Date.now());
      const key = st.state === 'running' ? (Date.now() - started.get(st.id) > 5000 ? 'running' : null) : st.state;
      if (!key || key === 'todo' || shown.get(st.id) === key) continue;
      shown.set(st.id, key);
      const text = st.detail ? `${st.title}. ${st.detail}` : st.title;
      if (key === 'done' || key === 'skipped') out.ok('', text);
      else if (key === 'action' || key === 'waiting') out.warn('', text);
      else if (key === 'running') out.run('', st.title);
      else if (key === 'failed') out.fail('', st.title);
    }
    if (!job.running) return job;
    await sleep(pollMs);
    job = (await c.call('GET', '/api/setup/job')).job;
  }
}
// A run that failed stops `up`; one that stopped at a step (todo left after it) waits on the admin.
function after(job) {
  if (job.error) throw new Stop(job.error);
  if (job.steps.some(s => s.state === 'todo')) throw new Stop('Run the same command again once that is done.', EXIT.waiting);
}

export async function up(o, { print = console.log, tty = !!process.stdout.isTTY, startCommand = 'ai-user-portal admin', consoleOpts = {}, pollMs = 1000, rescanMs = 15_000 } = {}) {
  const out = output(print, tty);
  const configPath = o.configPath;
  const waitMs = (o.wait === undefined ? 30 : Number(o.wait)) * 60_000;
  let c;
  try {
    c = await openConsole(configPath, { cacheWait: { timeoutMs: waitMs }, ...consoleOpts });
    let state = await c.call('GET', '/api/setup');
    if (!o.creds && !state.steps.scm) throw new Usage('Give --creds the first time: a Strata Cloud Manager service account, Superuser or View Only.');
    if (!o.gateway && !state.steps.gateway) throw new Usage('Give --gateway the first time: your AI Gateway\'s address.');

    // 1. The service account. A Superuser stays here as the key admin and makes the user portal its own account.
    if (o.creds) {
      const r = await c.call('POST', '/api/setup/scm', readCreds(o.creds));
      out.ok('Account', r.account === 'superuser'
        ? `${r.portalAccount.made ? 'Made' : 'Kept'} ${r.portalAccount.name}, the user portal's View Only account. The Superuser stays on this computer.`
        : `View Only, reading ${plural(r.workspaces.length, 'workspace', 'workspaces')}. Setup cannot change the tenant with it.`);
    } else out.ok('Account', state.values.scm.portalAccount?.name || state.values.scm.clientId);

    // 2. AI Gateway. An address this computer cannot reach is saved anyway: the user portal may run where it can.
    if (o.gateway) {
      try { await c.call('POST', '/api/setup/gateway', { url: o.gateway }); out.ok('Gateway', hostOf(o.gateway)); } catch (err) {
        if (!err.body?.canSkip) throw err;
        await c.call('POST', '/api/setup/gateway', { url: o.gateway, skipCheck: true });
        out.warn('Gateway', `${hostOf(o.gateway)}, saved without a check. ${err.message}`);
      }
    } else out.ok('Gateway', hostOf(state.values.gateway.url));

    // 3. The tenant: what it has, and what setup does about it.
    state = await c.call('GET', '/api/setup');
    let p = await c.call('GET', '/api/setup/scan');
    const until = Date.now() + waitMs;
    if (p.track === 'activate-cie') {
      out.warn('Tenant', `${p.why.join(' ')} Activate it for this tenant in Strata Cloud Manager. Setup scans again every ${Math.round(rescanMs / 1000)} seconds and carries on when it is active.`);
      while (p.track === 'activate-cie') {
        if (Date.now() >= until) throw new Stop('The Cloud Identity Engine is not active yet. Run the same command again once it is.', EXIT.waiting);
        await sleep(rescanMs);
        p = await c.call('GET', '/api/setup/scan');
      }
    }
    if (!p.track) throw new Stop(p.why.join(' '));
    out[p.track === 'ready' ? 'ok' : 'note']('Tenant', p.why.join(' '));
    const canChange = () => {
      if (!state.values.keyAdmin.hasSecret) throw new Stop('Setup makes these changes with a Superuser account. Run again with --creds for a Superuser: it stays on this computer, and the user portal gets its own View Only account.');
    };
    // Changes to directory sync reach the whole organisation, so they wait for --yes.
    // With --yes the changes are listed too, so the log says what setup did to directory sync.
    const confirm = steps => {
      out.note('', o.yes ? 'Setup will:' : 'Setup would:');
      for (const s of steps) out.note('', `  ${s}`);
      if (o.yes) return;
      throw new Stop('These change directory sync for the whole organisation. Run the same command with --yes to make them.', EXIT.waiting);
    };
    if (p.track === 'finish-sync') {
      canChange();
      if (!p.sync.connected) {
        const usable = p.cie.directories.filter(d => d.ready && !d.demo && d.users > 0);
        const d = o.directory ? usable.find(x => x.name === o.directory) : directoryToConnect(p);
        if (!d) throw new Stop(`The Cloud Identity Engine has no directory named ${o.directory} with people in it. It has ${usable.map(x => x.name).join(', ')}.`);
        if (usable.length > 1 && !o.directory) out.note('', `Of ${usable.map(x => x.name).join(', ')}, setup takes ${d.name}, which has the most people. Choose another with --directory.`);
        confirm([`Connect AI Gateway to the ${d.name} directory, matching people by email address`, 'Map its groups to the workspaces with their names', 'Run a full sync and wait until people appear']);
        await c.call('POST', '/api/setup/connect', { directory: d.name, attribute: 'Mail', confirm: d.name });
        out.ok('', `Connect AI Gateway to ${d.name}.`);
        p = await c.call('GET', '/api/setup/scan');
      }
      const want = o.groups ? o.groups.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : null;
      const unknown = (want || []).filter(n => !p.suggestions.some(s => s.group.name.toLowerCase() === n));
      if (unknown.length) throw new Stop(`--groups: ${p.sync.connected} has no unmapped group named ${unknown.join(', ')}.${p.suggestions.length ? ` Its unmapped groups: ${p.suggestions.map(s => s.group.name).join(', ')}.` : ''}`);
      const chosen = p.suggestions.filter(s => (want ? want.includes(s.group.name.toLowerCase()) : !s.create));
      if (chosen.length > 50) throw new Stop('Setup maps up to 50 groups at a time. Choose them with --groups.');
      if (chosen.length) {
        confirm(chosen.map(s => `Map ${s.group.name} to ${s.create ? 'a new workspace, ' : ''}${s.workspace.name}`).concat('Run a full sync and wait until people appear'));
        const r = await c.call('POST', '/api/setup/map', { mappings: chosen.map(s => (s.create ? { groupId: s.group.id, group: s.group.name, name: s.workspace.name }
          : { groupId: s.group.id, group: s.group.name, workspaceId: s.workspace.id })) });
        after(await follow(c, out, r.job, pollMs));
      } else if (p.sync.mappedGroups) {
        confirm(['Run a full sync and wait until people appear']);
        const r = await c.call('POST', '/api/setup/sync', {});
        after(await follow(c, out, r.job, pollMs));
      } else if (p.suggestions.length) {
        throw new Stop(`No group of ${p.sync.connected} has a workspace with its name. Choose groups with --groups, for example --groups '${p.suggestions.slice(0, 2).map(s => s.group.name).join(',')}': setup makes a workspace for each.`, EXIT.waiting);
      } else throw new Stop(`The ${p.sync.connected} directory has no groups to map yet. Add groups to it, then run the same command again.`, EXIT.waiting);
    }
    if (p.track === 'demo') {
      canChange();
      if (p.demoTenant.docker === 'missing') throw new Stop('The demo signs people in with Keycloak, in Docker on this computer. Install Docker, start it, then run the same command again.');
      if (p.demoTenant.docker === 'stopped') throw new Stop('Docker is not running on this computer. Start it, then run the same command again.');
      const people = p.demoTenant.roster.people;
      out.note('', `A demo tenant: ${plural(people.length, 'person', 'people')} in ${p.demoTenant.roster.workspaces.join(' and ')}, who sign in with Keycloak on this computer.`);
      confirm(p.plan.steps.filter(s => s.kind !== 'input').map(s => s.title));
      const r = await c.call('POST', '/api/setup/demo', { roster: p.demoTenant.roster, confirm: DEMO_DIRECTORY });
      after(await follow(c, out, r.job, pollMs));
    }

    // 4. Sign-in.
    if (o.ssoIssuer) {
      const sso = readCreds(o.ssoCreds, '--sso-creds');
      const r = await c.call('POST', '/api/setup/sso', { publicUrl: o.portalUrl, issuer: o.ssoIssuer, clientId: sso.clientId, clientSecret: sso.clientSecret });
      out.ok('Sign-in', `${o.ssoIssuer}. Add ${r.redirectUri} to its redirect URIs.`);
      if (r.jwt?.outside?.trusted) out.ok('Tokens', 'AI Gateway takes this provider\'s tokens already, so the user portal leads with a token.');
    } else {
      state = await c.call('GET', '/api/setup');
      if (state.values.sso.demo) out.ok('Sign-in', 'The demo provider on this computer. Its people and passwords are on Demo in the admin console.');
      else if (state.steps.sso) out.ok('Sign-in', state.values.sso.issuer);
      else out.warn('Sign-in', 'Not set, so people cannot sign in to the user portal yet. Run again with --portal-url, --sso-issuer and --sso-creds, or add it in the admin console.');
    }

    // 5. Finish, and write the deployment files.
    await c.call('POST', '/api/setup/done', {});
    const target = o.target || 'docker';
    const d = await c.call('GET', `/api/deploy?target=${target}`);
    const dir = path.resolve(home(o.out || path.dirname(configPath)));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Secrets go only to a folder no other user can write to, as the setup file does.
    if (d.files.some(f => f.secret)) checkPrivateDir(dir, { what: 'output folder', flag: '--out' });
    for (const f of d.files) {
      const dest = path.join(dir, f.name);
      writeAtomic(dest, f.content, f.secret ? 0o600 : 0o644);
      out.ok('Files', `${tilde(dest)}${f.secret ? ', readable only by you' : ''}`);
    }
    print('');
    print(`  From ${tilde(dir)}:`);
    for (const cmd of d.commands) { print(`    # ${cmd.label}`); print(`    ${cmd.command}`); }
    print('');
    print(`  Keys, people and redeploys: ${startCommand}`);
    return EXIT.done;
  } catch (err) {
    if (err instanceof Usage) throw err;
    if (!(err instanceof Stop)) throw err;
    out[err.code === EXIT.waiting ? 'warn' : 'fail']('', err.message);
    return err.code;
  } finally {
    await c?.close();
  }
}

// What down takes back, from the saved setup: only what the console recorded making.
function takeBack(cfg) {
  const demo = !!(cfg.onboard?.demo?.at || cfg.onboard?.demo?.directoryId);
  const gone = [], kept = [];
  if (demo) gone.push(`The demo tenant: Keycloak on this computer and its JWT keys${cfg.onboard.connected === DEMO_DIRECTORY ? `, directory sync to ${DEMO_DIRECTORY}` : ''}, and the people and groups in that directory`);
  const demoJwt = demo && cfg.jwt?.enabled && String(cfg.jwt.issuer).endsWith(`/realms/${DEMO_REALM}`);
  if (cfg.jwt?.enabled && !demoJwt) gone.push(`The signing keys the console gave AI Gateway for ${cfg.jwt.issuer}`);
  else if (!cfg.jwt?.enabled && cfg.jwt?.kids?.length) gone.push('Signing keys the console gave AI Gateway in a JWT change that stopped part way');
  if (cfg.scm?.made) gone.push(`The user portal's service account, ${cfg.scm.made.name}`);
  for (const r of cfg.retired || []) gone.push(`${r.name}, a service account the console made for the user portal before`);
  if (cfg.onboard?.connected && cfg.onboard.connected !== DEMO_DIRECTORY) kept.push(`Directory sync to ${cfg.onboard.connected}, and its mappings: your people keep their workspaces`);
  if (cfg.onboard?.created?.workspaces?.length) kept.push('The workspaces setup made: Strata Cloud Manager cannot delete a workspace');
  return { demo, demoJwt, gone, kept };
}

export async function down(o, { print = console.log, tty = !!process.stdout.isTTY, consoleOpts = {}, pollMs = 1000 } = {}) {
  const out = output(print, tty);
  const configPath = o.configPath;
  if (!fs.existsSync(configPath)) { out.ok('', `There is no setup at ${tilde(configPath)}, so there is nothing to take back.`); return EXIT.done; }
  const plan = takeBack(loadConfig(configPath));
  if (!plan.gone.length) { out.ok('', 'The console made nothing in Strata Cloud Manager that is still there.'); return EXIT.done; }
  out.note('', 'This takes back:');
  for (const g of plan.gone) out.note('', `  ${g}`);
  if (plan.kept.length) {
    out.note('', 'It keeps:');
    for (const k of plan.kept) out.note('', `  ${k}`);
  }
  if (!o.yes) { out.warn('', 'Run the same command with --yes to take these back.'); return EXIT.waiting; }
  let c;
  try {
    c = await openConsole(configPath, consoleOpts);
    if (plan.demo) {
      const r = await c.call('POST', '/api/setup/demo/remove', { confirm: DEMO_DIRECTORY });
      after(await follow(c, out, r.job, pollMs));
    }
    // Removing the demo turned its own JWT off; what is still on, the console gave AI Gateway for another provider.
    const cfg = loadConfig(configPath);
    if (cfg.jwt.enabled || cfg.jwt.kids?.length) {
      if (!cfg.setupDone) out.warn('JWT', 'Still on. Turn it off under Settings in the admin console.');
      else { await c.call('POST', '/api/keys/jwt', { enabled: false }); out.ok('JWT', 'Off. AI Gateway no longer takes the console\'s signing keys.'); }
    }
    if (cfg.scm.made || cfg.retired?.length) {
      const r = await c.call('POST', '/api/setup/account/remove', {});
      out.ok('Account', `Deleted ${r.name}. A user portal still running with ${r.names?.length > 1 ? 'one of them' : 'it'} can no longer read AI Gateway: stop it too.`);
    }
    const left = loadConfig(configPath);
    if (left.keyAdmin?.clientSecret) out.note('', `The setup at ${tilde(configPath)} still holds the Superuser's secret. Delete it when you are done: rm ${tilde(configPath)}`);
    return EXIT.done;
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    out[err.code === EXIT.waiting ? 'warn' : 'fail']('', err.message);
    return err.code;
  } finally {
    await c?.close();
  }
}
