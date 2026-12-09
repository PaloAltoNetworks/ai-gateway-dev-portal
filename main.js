// One binary, two apps:
//   ai-developer-portal [serve]   the developer portal, configured by environment variables (Docker CMD, systemd)
//   ai-developer-portal admin     the admin console on this machine: setup, admin portal, deployment files
import crypto from 'node:crypto';
import pkg from './package.json' with { type: 'json' };
import { createApp } from './server.js';
import { createAdminConsole, DOCS_BASE } from './admin.js';
import { defaultConfigPath } from './config.js';

const HELP = `AI Developer Portal ${pkg.version}

Usage:
  ai-developer-portal admin [--port N] [--no-open] [--config PATH]
      Start the admin console on this machine (http://127.0.0.1:4100 by default).
      Use it to set up the portal and to get the files that deploy the
      developer portal on your servers.
        --port N        Use port N. Without it, the first free port from 4100 to 4199.
        --no-open       Do not open the browser. AIDP_NO_OPEN=1 does the same.
        --config PATH   Where to save the setup. Default: $AIDP_CONFIG, else
                        ~/.ai-developer-portal/config.json

  ai-developer-portal [serve]
      Start the developer portal. It reads its settings from environment variables,
      which the admin console generates.

  ai-developer-portal --version
  ai-developer-portal help

Guide: ${DOCS_BASE}install.html
`;

const die = (msg, code = 1) => { console.error(msg); process.exit(code); };
// How to start this console again: the compiled binary's own path, or bun from a source checkout.
const SELF = /\$bunfs|~BUN/.test(import.meta.url) ? process.execPath : 'bun main.js';

function parseAdminArgs(args) {
  const o = { open: process.env.AIDP_NO_OPEN !== '1' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i], [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a];
    const value = () => inline ?? args[++i] ?? die(`${flag} needs a value.\n\n${HELP}`, 2);
    if (flag === '--port') {
      o.port = Number(value());
      if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) die('--port must be a number from 1 to 65535.', 2);
    } else if (flag === '--no-open') o.open = false;
    else if (flag === '--config') o.config = value();
    else die(`Unknown option: ${a}\n\n${HELP}`, 2);
  }
  return o;
}

const listen = (server, port, host) => new Promise(resolve => {
  server.once('error', err => resolve(err));
  server.listen(port, host, () => resolve(null));
});

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
  if (!cmd) return;
  try { Bun.spawn([cmd, url], { stdio: ['ignore', 'ignore', 'ignore'] }).exited.catch(() => {}); } catch {}
}

function onStop(stop) {
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
    if (stopping) process.exit(1);
    stopping = true;
    stop();
    process.exit(0);
  });
}

async function admin(args) {
  const o = parseAdminArgs(args);
  const configPath = o.config || defaultConfigPath();
  const token = crypto.randomBytes(32).toString('base64url');
  const startCommand = `${SELF} admin${o.config ? ` --config ${/^[\w./~-]+$/.test(o.config) ? o.config : `'${o.config.replace(/'/g, `'\\''`)}'`}` : ''}`;
  let server, port;
  for (const p of o.port ? [o.port] : Array.from({ length: 100 }, (_, i) => 4100 + i)) {
    try { server = createAdminConsole({ configPath, port: p, token, docsBase: DOCS_BASE, startCommand }); } catch (err) { die(err.message); }
    const err = await listen(server, p, '127.0.0.1');
    if (!err) { port = p; break; }
    if (err.code !== 'EADDRINUSE' || o.port) die(err.code === 'EADDRINUSE' ? `Port ${p} is in use. Choose another with --port.` : `Could not start the admin console: ${err.message}`);
  }
  if (!port) die('Ports 4100 to 4199 are all in use. Choose a free port with --port.');
  const link = code => `http://127.0.0.1:${port}/?k=${code}`;
  // The link works once, so a copy left in a process list or browser history is useless after use.
  // With a terminal to read from, Enter prints a fresh one (for another browser, or after a cleared session).
  const interactive = !!process.stdin.isTTY;
  console.log(`AI Developer Portal admin console ${pkg.version}

Open this link in your browser to use the console:

  ${link(token)}

The link works once. ${interactive ? 'To open the console in another browser, press Enter here for a new link.'
    : 'For a new link, stop the console and start it again.'}
Your setup is saved in ${configPath}
Keep this terminal open while you use the console. Press Ctrl+C to stop it.
To start it again later, run: ${startCommand}`);
  if (interactive) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', () => console.log(`\nNew link. It works once, and the previous unused link no longer works:\n\n  ${link(server.newLaunchCode())}\n`));
  }
  if (o.open) openBrowser(link(token));
  onStop(() => { console.log('\nStopping the admin console.'); server.stopLocal(); server.close(); });
}

async function serve() {
  let server;
  try { server = createApp(process.env); } catch (err) { die(`The developer portal cannot start: ${err.message}`); }
  const port = Number(process.env.PORT) || 3000;
  const err = await listen(server, port);
  if (err) die(`The developer portal cannot listen on port ${port}: ${err.message}`);
  console.log(`Developer portal ${pkg.version} listening on :${port}`);
  onStop(() => server.close());
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === '--version' || cmd === '-v' || cmd === 'version') console.log(pkg.version);
else if (cmd === 'help' || cmd === '--help' || cmd === '-h') console.log(HELP);
else if (cmd === 'admin') await admin(rest);
else if (cmd === undefined || cmd === 'serve') await serve();
else die(`Unknown command: ${cmd}\n\n${HELP}`, 2);
