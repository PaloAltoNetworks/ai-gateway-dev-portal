// The user portal in file mode (--config-file PATH): one listening server, and behind it the app built from the
// latest good settings file (portal-config.js). Every few seconds the file is read again; a changed file is
// parsed, checked and built into a new app, which then takes over in one assignment. A file that fails any of
// that changes nothing: the portal keeps running the last good settings and /healthz says config_rejected.
//
// Kubernetes updates a mounted Secret by swapping a symlink, so the file is read by path each time. A subPath
// mount never updates, which is why the install mounts the whole volume.
import fs from 'node:fs';
import http from 'node:http';
import pkg from '../../package.json' with { type: 'json' };
import { createApp } from './server.js';
import { ConfigFileError, SECRET_KEYS, fileEnv, parseConfigFile } from '../shared/portal-config.js';

export const POLL_MS = 5000;

// file: the settings file. build(env, opts): makes the app (createApp; a stand-in in tests). log: one line per event,
// never a value.
export function createConfigRuntime({ file, processEnv = process.env, allowHttp = false, pollMs = POLL_MS, build = createApp, log = console.error } = {}) {
  let current = null;    // { app, label }: what serves requests
  let rejected = null;   // { label, reason }: the newest file, when it failed
  let seen = null;       // the bytes last looked at, good or not, so an unchanged file is not checked again
  let waitingLogged = false;
  let timer = null;      // set once watching starts (after listen); an app that arrives after that is warmed at once
  const health = () => ({ configRevision: current?.label ?? null,
    ...(rejected && { phase: 'config_rejected', rejectedRevision: rejected.label }) });

  // A reason for the log and the console, with any value from the file taken out (createApp's messages name
  // settings, but a reason must never carry one even if a message someday quotes it).
  const scrub = (reason, settings) => {
    let s = String(reason).split('\n')[0].slice(0, 300);
    for (const k of SECRET_KEYS) if (settings?.[k]) s = s.split(settings[k]).join('[hidden]');
    return s;
  };

  function reload() {
    let raw;
    try { raw = fs.readFileSync(file); } catch (err) {
      if (err.code !== 'ENOENT') { log(`Cannot read the settings file: ${err.code || err.message}`); return false; }
      if (!current) {
        if (!waitingLogged) log(`Waiting for settings at ${file}. The admin console publishes them.`);
        waitingLogged = true;
        return false;
      }
      if (seen !== 'missing') { seen = 'missing'; rejected = { label: null, reason: 'The settings file is gone.' }; log(`The settings file is gone. Still running revision ${current.label}.`); }
      return false;
    }
    if (seen && seen !== 'missing' && raw.equals(seen)) return false;
    seen = raw;
    let parsed = null;
    try {
      parsed = parseConfigFile(raw, { allowHttp });
      if (current && parsed.label === current.label) { rejected = null; return false; }
      const app = build(fileEnv(parsed.settings, processEnv), { health });
      const was = current?.label;
      current = { app, label: parsed.label };
      rejected = null;
      log(was ? `Settings revision ${parsed.label} in use (was ${was}).` : `Settings revision ${parsed.label} in use.`);
      if (timer) app.warm?.();
      return true;
    } catch (err) {
      const reason = err instanceof ConfigFileError ? err.message : scrub(err.message, parsed?.settings);
      rejected = { label: parsed?.label ?? null, reason };
      log(`Settings${parsed ? ` revision ${parsed.label}` : ''} rejected: ${reason.replace(/\.?$/, '.')}${current ? ` Still running revision ${current.label}.` : ''}`);
      return false;
    }
  }

  const notReady = (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    const path = new URL(req.url, 'http://x').pathname;
    res.end(JSON.stringify(path.endsWith('/healthz')
      ? { ok: false, app: 'user-portal', version: pkg.version, phase: rejected ? 'config_rejected' : 'awaiting_config', configRevision: null, rejectedRevision: rejected?.label ?? null }
      : { error: 'The portal is not set up yet. Ask your admin.', code: 'NOT_CONFIGURED' }));
  };

  reload();
  const server = http.createServer((req, res) => (current ? current.app.onRequest(req, res) : notReady(req, res)));
  // Call after listen: starts watching the file and warms the app in use.
  server.warm = async () => {
    if (!timer) { timer = setInterval(reload, pollMs); timer.unref?.(); }
    await current?.app.warm?.();
  };
  server.on('close', () => { clearInterval(timer); timer = null; });
  server.reload = reload;
  server.state = () => ({ ...health(), reason: rejected?.reason ?? null });
  return server;
}
