// Show key opens a key's value once, the way Strata Cloud Manager shows a new key once. The value stays sealed
// in the key's description (seal.js), and the user portal cannot change keys, so the portal remembers which
// sealed values it has shown, somewhere every copy of it reads:
//   file        STATE_DIR (or systemd's STATE_DIRECTORY): one server, or one container with a volume
//   kubernetes  REVEAL_STORE=kubernetes: a ConfigMap the portal may read and update, so every replica agrees
//   memory      REVEAL_STORE=memory, or local development: forgotten on restart, for trying the portal out
// Without one, a production portal does not show keys (null), rather than show one twice.
//
// An entry is `<workspace>/<key>/<seal>`, where seal is a hash of the sealed value: a rotated key carries a new
// sealed value, so it can be shown once again. Entries for sealed values no longer on any key go when someone in
// that workspace opens a key, so the log stays as small as the number of keys. They go in two steps (retire,
// then drop), because the list of keys a claim prunes by was read before the claim: see prune() below and the
// model in spec/Reveals.tla.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FILE = 'reveals.json';
const KEY = 'reveals.json';          // the ConfigMap's data key
const MAX_BYTES = 900_000;           // a ConfigMap holds at most 1 MiB
const SA = '/var/run/secrets/kubernetes.io/serviceaccount';

// The log's interface, whichever the store:
//   kind              'file' | 'kubernetes' | 'memory'
//   shown()           a Set of the entries shown, for listing keys (may be a few seconds old)
//   claim(id, prune)  records id and resolves true; resolves false if it was already there. Rejects when it
//                     could not record (nothing shown then). prune = { gone, since }: the claimer read the keys
//                     at since (ms), and gone(entry) is true for an entry of its workspace on none of them.
//   check()           rejects when the store cannot be used, with a reason for the log
// now: a clock in ms, for tests.
export function createRevealLog(env, { kube, now = Date.now } = {}) {
  const store = env.REVEAL_STORE;
  if (store && !['file', 'kubernetes', 'memory'].includes(store)) throw new Error('REVEAL_STORE must be file, kubernetes or memory');
  const dir = env.STATE_DIR || env.STATE_DIRECTORY;
  const withEntry = (cur, id, p) => prune(cur, id, p, Math.floor(now() / 1000));
  if (store === 'kubernetes') return kubeLog(kube || inCluster(env), withEntry);
  if (store === 'file' || (!store && dir)) {
    if (!dir) throw new Error('REVEAL_STORE=file needs STATE_DIR');
    return fileLog(dir, withEntry);
  }
  if (store === 'memory' || env.NODE_ENV !== 'production') return memoryLog(withEntry);
  return null;
}

// A request that took longer than this from reading the keys to recording its claim reads its key again before it
// shows the value (server.js revealKey). SKEW_S bounds how far two replicas' clocks may differ.
export const LATE_MS = 60_000;
const SKEW_S = 60;
const DROP_AFTER_S = LATE_MS / 1000 + 2 * SKEW_S;

// The log after a claim adds id (now, in seconds). A value is `at` (when it was written) or, once retired,
// { at, retired }. An entry the claimer's keys say is gone is retired only if it was written before those keys
// were read: one written after may be a rotation the read missed, and dropping it would let its value be shown
// again. A retired entry stays for DROP_AFTER_S, because a request that read the keys before the rotation may
// still claim it; past that, such a request is late and finds the value is no longer on its key.
export function prune(cur, id, { gone, since }, now) {
  const read = Math.floor(since / 1000);
  const next = {};
  for (const [entry, value] of Object.entries(cur)) {
    const at = typeof value === 'number' ? value : value?.at;
    const retired = typeof value === 'object' && value ? value.retired : 0;
    if (!gone(entry) || !(at < read - SKEW_S)) next[entry] = value;
    else if (!retired) next[entry] = { at, retired: now };
    else if (now - retired <= DROP_AFTER_S) next[entry] = value;
  }
  next[id] = now;
  return next;
}

function memoryLog(withEntry) {
  const data = {};
  return {
    kind: 'memory',
    shown: async () => new Set(Object.keys(data)),
    claim: async (id, p) => {
      if (data[id]) return false;
      const next = withEntry(data, id, p);
      for (const k of Object.keys(data)) delete data[k];
      Object.assign(data, next);
      return true;
    },
    check: async () => {},
  };
}

// One process owns the file, so claims run one at a time. Each write goes to a new file, which is synced and
// then renamed over the old one, so a crash leaves either the old log or the new, never half of one.
function fileLog(dir, withEntry) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.accessSync(dir, fs.constants.W_OK); } catch (e) {
    throw new Error(`STATE_DIR (${dir}) is not a folder the portal can write: ${e.code || e.message}`);
  }
  const file = path.join(dir, FILE);
  let data = null;
  const load = () => {
    if (data) return data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`Could not read ${file}: ${e.message}`);
      data = {};
    }
    return data;
  };
  const save = next => {
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    data = next;
  };
  let queue = Promise.resolve();
  const serial = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
  return {
    kind: 'file',
    shown: async () => new Set(Object.keys(load())),
    claim: (id, p) => serial(() => {
      const cur = load();
      if (cur[id]) return false;
      save(withEntry(cur, id, p));
      return true;
    }),
    check: async () => { load(); },
  };
}

/* ── Kubernetes: one ConfigMap, updated with its resourceVersion so two replicas cannot both claim an entry ── */
// The generated manifest makes the ConfigMap and a Role that may only get and update it.
function inCluster(env) {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) throw new Error('REVEAL_STORE=kubernetes works only inside Kubernetes (KUBERNETES_SERVICE_HOST is not set)');
  const read = f => { try { return fs.readFileSync(path.join(SA, f), 'utf8').trim(); } catch { throw new Error(`REVEAL_STORE=kubernetes needs the pod's service account token (${SA}/${f} is missing)`); } };
  const ns = env.REVEAL_NAMESPACE || read('namespace');
  const name = env.REVEAL_CONFIGMAP || 'ai-user-portal-reveals';
  const ca = read('ca.crt');
  const at = `https://${host.includes(':') ? `[${host}]` : host}:${env.KUBERNETES_SERVICE_PORT || 443}`;
  return {
    url: `${at}/api/v1/namespaces/${encodeURIComponent(ns)}/configmaps/${encodeURIComponent(name)}`,
    token: () => read('token'),   // read each time: Kubernetes rotates it
    tls: { ca },
    name: `${ns}/${name}`,
  };
}

function kubeLog(kube, withEntry) {
  const call = async (method, body) => {
    let r;
    try {
      r = await fetch(kube.url, {
        method, body: body && JSON.stringify(body), tls: kube.tls, signal: AbortSignal.timeout(5_000),
        headers: { authorization: `Bearer ${kube.token()}`, accept: 'application/json', ...(body && { 'content-type': 'application/json' }) },
      });
    } catch (err) { throw new Error(`The Kubernetes API did not answer for ConfigMap ${kube.name}: ${err.message}`); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 409) return { conflict: true };
    if (!r.ok) throw new Error(`The Kubernetes API answered ${r.status} for ConfigMap ${kube.name}${j.message ? `: ${j.message}` : ''}`);
    return j;
  };
  const parse = cm => { try { return JSON.parse(cm.data?.[KEY] || '{}'); } catch { throw new Error(`ConfigMap ${kube.name} holds a ${KEY} that is not JSON`); } };
  // Listing keys reads the log at most every 5 seconds; a claim always reads it fresh.
  let recent = null;
  return {
    kind: 'kubernetes',
    shown: () => {
      if (recent && recent.at > Date.now() - 5_000) return recent.value;
      const value = call('GET').then(cm => new Set(Object.keys(parse(cm))));
      recent = { at: Date.now(), value };
      value.catch(() => { if (recent?.value === value) recent = null; });
      return value;
    },
    claim: async (id, p) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const cm = await call('GET');
        const cur = parse(cm);
        if (cur[id]) return false;
        const text = JSON.stringify(withEntry(cur, id, p));
        if (text.length > MAX_BYTES) throw new Error(`ConfigMap ${kube.name} is full`);
        const put = await call('PUT', { ...cm, data: { ...cm.data, [KEY]: text } });
        if (put.conflict) continue;   // another replica wrote first: read again
        recent = null;
        return true;
      }
      throw new Error(`ConfigMap ${kube.name} kept changing; gave up after 5 tries`);
    },
    check: async () => { parse(await call('GET')); },
  };
}
