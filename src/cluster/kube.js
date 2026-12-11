// The admin console's narrow way into Kubernetes: get, update and patch of named Secrets in one namespace, and
// nothing else. In hosted mode the console's Role allows exactly that, on exactly two Secrets (resourceNames),
// which the install creates empty. So this file never creates, deletes or lists anything.
//
// Every write carries the resourceVersion it read, so a write based on an old read fails with a conflict (409)
// instead of overwriting someone else's change.
import fs from 'node:fs';
import path from 'node:path';

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';

export class KubeError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// The pod's own API address, token and namespace. The token is read on every call: Kubernetes rotates it.
export function inClusterKube(env = process.env, { saDir = SA } = {}) {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) throw new KubeError('Hosted mode runs only inside Kubernetes: KUBERNETES_SERVICE_HOST is not set.');
  const read = f => { try { return fs.readFileSync(path.join(saDir, f), 'utf8').trim(); } catch { throw new KubeError(`Hosted mode needs the pod's service account token, and ${saDir}/${f} is missing. Check that the Deployment does not set automountServiceAccountToken: false.`); } };
  const namespace = env.AIUP_NAMESPACE || read('namespace');
  const ca = read('ca.crt');
  read('token');
  return kubeClient({ base: `https://${host.includes(':') ? `[${host}]` : host}:${env.KUBERNETES_SERVICE_PORT || 443}`, namespace, token: () => read('token'), tls: { ca } });
}

// base: the API server's address. token(): a bearer token. tls: Bun's fetch TLS options (the cluster CA).
export function kubeClient({ base, namespace, token, tls }) {
  const url = (name, q = '') => `${base}/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}${q}`;
  const what = name => `Secret ${name} in namespace ${namespace}`;
  const verbOf = { GET: 'get', PUT: 'update', PATCH: 'patch' };
  async function call(method, name, body, { dryRun = false, contentType = 'application/json' } = {}) {
    let r;
    try {
      r = await fetch(url(name, dryRun ? '?dryRun=All' : ''), {
        method, tls, redirect: 'error', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body),
        headers: { authorization: `Bearer ${token()}`, accept: 'application/json', ...(body && { 'content-type': contentType }) },
      });
    } catch (err) { throw new KubeError(`The Kubernetes API did not answer for ${what(name)}: ${err.name === 'TimeoutError' ? 'no answer in 10 seconds' : err.message}.`); }
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    // Kubernetes' own message names the service account and the verb; it never holds a Secret's data.
    const said = typeof j.message === 'string' ? ` Kubernetes said: ${j.message.slice(0, 300)}` : '';
    if (r.status === 404) throw new KubeError(`${what(name)} does not exist. The install creates it, empty; the console cannot create it. Install again, or create it with kubectl -n ${namespace} create secret generic ${name}.`, 404);
    if (r.status === 403) throw new KubeError(`The console's service account may not ${verbOf[method]} ${what(name)}. Its Role must allow get, update and patch on that Secret by name.${said}`, 403);
    if (r.status === 401) throw new KubeError(`The Kubernetes API refused the console's service account token for ${what(name)}.${said}`, 401);
    if (r.status === 409) throw new KubeError(`${what(name)} changed since the console read it.`, 409);
    throw new KubeError(`The Kubernetes API answered HTTP ${r.status} for ${what(name)}.${said}`, r.status);
  }
  return {
    namespace,
    get: name => call('GET', name),
    // secret: the object as read, with new data. Its metadata.resourceVersion makes the write fail if it is stale.
    update: (secret, opts) => call('PUT', secret.metadata.name, secret, opts),
    // A JSON merge patch with the resourceVersion in it, so it too fails on a stale read.
    patch: (name, resourceVersion, data, opts) => call('PATCH', name, { metadata: { resourceVersion }, data }, { ...opts, contentType: 'application/merge-patch+json' }),
  };
}

export const b64 = s => Buffer.from(s, 'utf8').toString('base64');
export const unb64 = s => Buffer.from(String(s || ''), 'base64').toString('utf8');

// The user portal's settings Secret, as the console publishes it: one entry, config.json, holding
// { revision, settings } (portal-config.js). The portal mounts the Secret read-only as a volume.
export const PORTAL_SECRET = 'aiup-portal-config';
export const PORTAL_KEY = 'config.json';
// serviceUrl: where the console reaches the portal inside the cluster, for its checks (http://aiup-portal).
export function portalSink({ kube, name = PORTAL_SECRET, serviceUrl }) {
  return {
    name, serviceUrl, namespace: kube.namespace,
    label: `Secret ${name} (namespace ${kube.namespace})`,
    // { secret, doc }: doc is null while the Secret is empty, or holds something that is not a settings file.
    async read() {
      const secret = await kube.get(name);
      let doc = null;
      try { doc = secret.data?.[PORTAL_KEY] ? JSON.parse(unb64(secret.data[PORTAL_KEY])) : null; } catch { doc = null; }
      return { secret, doc };
    },
    // Writes doc over what read() returned, failing with 409 if the Secret changed since.
    write: (prev, doc) => kube.update({ ...prev.secret, data: { ...prev.secret.data, [PORTAL_KEY]: b64(JSON.stringify(doc)) } }),
    // Server-side dry runs: the console may update and patch the Secret, without writing it.
    async check() {
      const s = await kube.get(name);
      await kube.update(s, { dryRun: true });
      await kube.patch(name, s.metadata.resourceVersion, {}, { dryRun: true });
    },
  };
}
