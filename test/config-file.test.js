// The user portal reading its settings from a file (--config-file): the allowlist schema, hot reload that keeps
// the last good settings, configRevision on /healthz, and no value from the file in any log or response.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockMgmtPlane } from '../dev/mock-mgmt-plane.js';
import { CONFIG_KEYS, DEPLOYMENT_ENV, fileEnv, parseConfigFile, revisionOf } from '../src/shared/portal-config.js';
import { createConfigRuntime } from '../src/portal/portal-runtime.js';
import { newDeliveryKey } from '../src/shared/seal.js';

let mock, dir;
const servers = [];
const SCM_SECRET = `scm-${crypto.randomBytes(16).toString('hex')}`;
const OIDC_SECRET = `oidc-${crypto.randomBytes(16).toString('hex')}`;
const SESSION = crypto.randomBytes(32).toString('base64url');
const DELIVERY = newDeliveryKey();
const SECRETS = [SCM_SECRET, OIDC_SECRET, SESSION, DELIVERY];

before(async () => {
  mock = await startMockMgmtPlane({ clientSecret: SCM_SECRET });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-cfgfile-'));
});
after(async () => { for (const s of servers) s.close(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const settings = (over = {}) => ({
  ...mock.env, GATEWAY_URL: 'https://gateway.example.com/v1', PUBLIC_URL: 'https://portal.example.com',
  SESSION_SECRET: SESSION, OIDC_ISSUER: 'https://idp.example.com/realms/acme', OIDC_CLIENT_ID: 'portal', OIDC_CLIENT_SECRET: OIDC_SECRET,
  KEY_DELIVERY_KEY: DELIVERY, ...over,
});
const doc = (revision, over) => ({ revision, settings: settings(over) });
const rejects = (d, re, opts = { allowHttp: true }) => assert.throws(() => parseConfigFile(JSON.stringify(d), opts), re);

/* ── The schema ── */

test('a good file parses, with a revision of counter and 8-character hash', () => {
  const p = parseConfigFile(JSON.stringify(doc(3)), { allowHttp: true });
  assert.equal(p.revision, 3);
  assert.match(p.label, /^3-[0-9a-f]{8}$/);
  assert.equal(p.label, revisionOf(3, p.settings));
  // The same settings in another key order hash the same.
  const shuffled = Object.fromEntries(Object.entries(settings()).reverse());
  assert.equal(parseConfigFile(JSON.stringify({ settings: shuffled, revision: 3 }), { allowHttp: true }).label, p.label);
});

test('unknown keys are refused, so no file can set NODE_OPTIONS, LD_PRELOAD or PORT', () => {
  for (const k of ['NODE_OPTIONS', 'LD_PRELOAD', 'PORT', 'DEV_LOGIN_EMAIL', 'NODE_ENV', 'REVEAL_STORE', 'BUN_OPTIONS', '__proto__x']) {
    rejects(doc(1, { [k]: 'x' }), new RegExp(`Unknown settings: ${k}`));
  }
  rejects({ ...doc(1), extra: 1 }, /unknown top-level key: extra/);
  for (const k of DEPLOYMENT_ENV) assert.ok(!CONFIG_KEYS.includes(k), `${k} is the deployment's, not the file's`);
});

test('addresses must be https; http://localhost only with the dev flag', () => {
  for (const k of ['PUBLIC_URL', 'GATEWAY_URL', 'OIDC_ISSUER']) {
    rejects(doc(1, { [k]: 'http://portal.example.com' }), new RegExp(`${k} must start with https://`));
    const real = { SCM_AUTH_URL: '', AIGW_API_BASE_URL: '', WORKSPACE_API_URL: '' };   // the mock's own addresses are http
    rejects(doc(1, { ...real, [k]: 'http://localhost:3000' }), new RegExp(`${k} must start with https://`), {});
    assert.ok(parseConfigFile(JSON.stringify(doc(1, { [k]: 'http://localhost:3000' })), { allowHttp: true }));
  }
  rejects(doc(1, { OIDC_ISSUER: 'https://u:p@idp.example.com' }), /OIDC_ISSUER cannot contain a user name/);
});

test('secrets have minimum lengths, required settings must be there, values are text with no control characters', () => {
  rejects(doc(1, { SESSION_SECRET: 'x'.repeat(31) }), /SESSION_SECRET must be at least 32/);
  rejects(doc(1, { OIDC_CLIENT_SECRET: 'short' }), /OIDC_CLIENT_SECRET must be at least 16/);
  rejects(doc(1, { SCM_CLIENT_SECRET: 'short' }), /SCM_CLIENT_SECRET must be at least 16/);
  rejects(doc(1, { KEY_DELIVERY_KEY: 'x'.repeat(43) }), /KEY_DELIVERY_KEY must be 32 bytes/);
  rejects(doc(1, { OIDC_CLIENT_ID: '' }), /OIDC_CLIENT_ID is required/);
  rejects(doc(1, { PORTAL_NAME: 1 }), /PORTAL_NAME must be text/);
  rejects(doc(1, { PORTAL_NAME: 'a\nb' }), /PORTAL_NAME cannot contain a line break/);
  rejects({ revision: 0, settings: settings() }, /revision must be a whole number/);
  rejects({ revision: '2', settings: settings() }, /revision must be a whole number/);
  assert.throws(() => parseConfigFile('{nope'), /not valid JSON/);
  assert.throws(() => parseConfigFile('x'.repeat(1024 * 1024 + 1)), /larger than 1 MB/);
});

test('no rejection message carries a value from the file', () => {
  for (const bad of [{ SESSION_SECRET: SESSION.slice(0, 20) }, { OIDC_CLIENT_SECRET: OIDC_SECRET.slice(0, 10) }, { KEY_DELIVERY_KEY: `${DELIVERY}x` }, { NODE_OPTIONS: SCM_SECRET }]) {
    try { parseConfigFile(JSON.stringify(doc(1, bad)), { allowHttp: true }); assert.fail('should refuse'); } catch (err) {
      for (const v of Object.values(bad)) assert.ok(!err.message.includes(v), err.message);
    }
  }
});

test('the env the portal runs on: the deployment\'s variables, then the file, and nothing else from the process', () => {
  const env = fileEnv({ SCM_CLIENT_ID: 'from-file' }, { PORT: '8080', REVEAL_STORE: 'kubernetes', SCM_CLIENT_ID: 'from-env', NODE_OPTIONS: '--require x', LD_PRELOAD: '/x.so', DEV_LOGIN_EMAIL: 'a@b.c' });
  assert.deepEqual(env, { PORT: '8080', REVEAL_STORE: 'kubernetes', SCM_CLIENT_ID: 'from-file', NODE_ENV: 'production' });
});

/* ── The runtime: waiting, reload, keeping the last good ── */

function runtime(name, extra = {}) {
  const file = path.join(dir, name, 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [];
  const server = createConfigRuntime({ file, allowHttp: true, processEnv: {}, log: l => lines.push(l), ...extra });
  servers.push(server);
  return { file, lines, server, write: d => fs.writeFileSync(file, typeof d === 'string' ? d : JSON.stringify(d)) };
}
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
const get = async (base, p) => { const r = await fetch(base + p, { redirect: 'manual' }); return { status: r.status, text: await r.text() }; };

test('with no file yet the portal waits: /healthz says awaiting_config and every page is 503', async () => {
  const rt = runtime('waiting');
  const base = await listen(rt.server);
  const h = await get(base, '/healthz');
  assert.equal(h.status, 503);
  assert.deepEqual(JSON.parse(h.text), { ok: false, app: 'user-portal', version: JSON.parse(fs.readFileSync('package.json')).version, phase: 'awaiting_config', configRevision: null, rejectedRevision: null });
  assert.equal((await get(base, '/')).status, 503);
  assert.equal((await get(base, '/api/me')).status, 503);
  assert.match(rt.lines.join('\n'), /Waiting for settings at/);
  // A bad first file: still nothing served, and /healthz says why in one word.
  rt.write({ revision: 1, settings: { NODE_OPTIONS: 'x' } });
  rt.server.reload();
  const j = JSON.parse((await get(base, '/healthz')).text);
  assert.equal(j.phase, 'config_rejected');
  assert.equal((await get(base, '/')).status, 503);
});

test('a good file is used; a changed one replaces it; a bad one keeps the last good and says config_rejected', async () => {
  const rt = runtime('reload');
  rt.write(doc(1));
  rt.server.reload();
  const base = await listen(rt.server);
  let h = JSON.parse((await get(base, '/healthz')).text);
  const first = revisionOf(1, parseConfigFile(JSON.stringify(doc(1)), { allowHttp: true }).settings);
  assert.equal(h.configRevision, first);
  assert.equal(h.ok, true);
  assert.ok(!('rejectedRevision' in h));
  assert.equal((await get(base, '/')).status, 200);

  rt.write(doc(2, { PORTAL_NAME: 'Acme AI' }));
  assert.equal(rt.server.reload(), true);
  h = JSON.parse((await get(base, '/healthz')).text);
  assert.match(h.configRevision, /^2-[0-9a-f]{8}$/);
  assert.match((await get(base, '/')).text, /<title>Acme AI<\/title>/);
  const good = h.configRevision;

  // Passes the schema, but the portal refuses it (SESSION_HOURS out of range): the old one keeps serving.
  rt.write(doc(3, { PORTAL_NAME: 'Broken', SESSION_HOURS: '9999' }));
  assert.equal(rt.server.reload(), false);
  h = JSON.parse((await get(base, '/healthz')).text);
  assert.equal(h.configRevision, good);
  assert.equal(h.phase, 'config_rejected');
  assert.match(h.rejectedRevision, /^3-[0-9a-f]{8}$/);
  assert.match((await get(base, '/')).text, /<title>Acme AI<\/title>/);
  assert.match(rt.server.state().reason, /SESSION_HOURS/);

  // Not JSON at all: the same.
  rt.write('{half a file');
  rt.server.reload();
  h = JSON.parse((await get(base, '/healthz')).text);
  assert.equal(h.configRevision, good);
  assert.equal(h.phase, 'config_rejected');
  assert.equal(h.rejectedRevision, null);

  // Fixed: back to normal.
  rt.write(doc(4));
  rt.server.reload();
  h = JSON.parse((await get(base, '/healthz')).text);
  assert.match(h.configRevision, /^4-/);
  assert.notEqual(h.phase, 'config_rejected');

  // Gone (the Secret emptied): keep serving, say so.
  fs.rmSync(rt.file);
  rt.server.reload();
  h = JSON.parse((await get(base, '/healthz')).text);
  assert.match(h.configRevision, /^4-/);
  assert.equal(h.phase, 'config_rejected');
});

test('the file is checked again on its own every few seconds, as kubelet swaps a mounted Secret', async () => {
  const rt = runtime('poll', { pollMs: 30, build: (env, opts) => {
    const s = { onRequest: (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: env.PORTAL_NAME, ...opts.health() })); } };
    return s;
  } });
  rt.write(doc(1, { PORTAL_NAME: 'one' }));
  rt.server.reload();
  const base = await listen(rt.server);
  await rt.server.warm();
  // kubelet writes a new folder and swaps a symlink; a plain rename does the same to a reader by path.
  const tmp = `${rt.file}.new`;
  fs.writeFileSync(tmp, JSON.stringify(doc(2, { PORTAL_NAME: 'two' })));
  fs.renameSync(tmp, rt.file);
  let name;
  for (let i = 0; i < 100 && name !== 'two'; i++) { await new Promise(r => setTimeout(r, 20)); name = JSON.parse((await get(base, '/x')).text).name; }
  assert.equal(name, 'two');
});

test('no secret from the file appears in any log line, /healthz, page or error answer', async () => {
  // The app's own console lines count too.
  const captured = [], orig = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => captured.push(a.map(x => (x instanceof Error ? x.stack : String(x))).join(' '));
  try { await leakRun(captured); } finally { Object.assign(console, orig); }
});
async function leakRun(captured) {
  const rt = runtime('leak');
  const base = await listen(rt.server);
  const bodies = [(await get(base, '/healthz')).text];
  rt.write(doc(1)); rt.server.reload();
  for (const p of ['/healthz', '/', '/api/me', '/auth/login', '/nope']) bodies.push((await get(base, p)).text);
  // Every way of being refused, each with secrets in the file.
  for (const bad of [doc(2, { SESSION_HOURS: '0' }), doc(3, { USER_DIRECTORY: '{not json' }), doc(4, { JWT_AUTH: 'maybe' }), doc(5, { NODE_OPTIONS: SESSION }),
    doc(6, { OIDC_BACKCHANNEL_URL: `http://u:${OIDC_SECRET}@x` }), { revision: 7, settings: { SCM_CLIENT_SECRET: SCM_SECRET } }]) {
    rt.write(bad); rt.server.reload();
    bodies.push((await get(base, '/healthz')).text, JSON.stringify(rt.server.state()));
  }
  const everything = [...rt.lines, ...captured, ...bodies].join('\n');
  for (const s of SECRETS) assert.ok(!everything.includes(s), 'a secret leaked into a log or a response');
  assert.ok(rt.lines.some(l => /rejected/.test(l)));
  assert.ok(captured.some(l => /sign-in outcome/.test(l)), 'the app logged through the captured console');
}

test('serve --config-file refuses to start when its folder does not exist', async () => {
  const p = Bun.spawn(['bun', 'src/main.js', 'serve', '--config-file', path.join(dir, 'no-such-folder', 'config.json')], { stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(await p.exited, 1);
  assert.match(await new Response(p.stderr).text(), /folder of --config-file .* does not exist/);
});
