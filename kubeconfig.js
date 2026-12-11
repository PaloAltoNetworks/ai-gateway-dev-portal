// The operator's kubeconfig, for Deploy to Kubernetes from the admin console on their computer (Mode B). It is read
// from $KUBECONFIG or ~/.kube/config into memory for one request and never written anywhere: not to config.json, not
// to a log, not to an answer. Answers name the context, cluster, server and namespace, never a credential.
//
// Authentication as kubectl does it: a bearer token (or tokenFile), a client certificate, or an exec plugin (GKE,
// EKS and AKS use one). The server's certificate is always verified: insecure-skip-tls-verify is refused.
//
// Only namespaced objects of the kinds in KINDS can be read or applied. A Namespace, a ClusterRole or anything else
// cluster-scoped is refused before any request is made.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class ClusterError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
const no = (msg, status) => { throw new ClusterError(msg, status); };

export const FIELD_MANAGER = 'ai-user-portal';
// kind -> [API path prefix, resource]. All namespaced.
export const KINDS = {
  ServiceAccount: ['api/v1', 'serviceaccounts'],
  ConfigMap: ['api/v1', 'configmaps'],
  Secret: ['api/v1', 'secrets'],
  Service: ['api/v1', 'services'],
  Role: ['apis/rbac.authorization.k8s.io/v1', 'roles'],
  RoleBinding: ['apis/rbac.authorization.k8s.io/v1', 'rolebindings'],
  Deployment: ['apis/apps/v1', 'deployments'],
  Ingress: ['apis/networking.k8s.io/v1', 'ingresses'],
};
export const isName = v => typeof v === 'string' && /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(v);

export const kubeconfigPaths = (env = process.env) => (env.KUBECONFIG ? env.KUBECONFIG.split(path.delimiter).filter(Boolean) : [path.join(os.homedir(), '.kube', 'config')]);

// The merged kubeconfig ({ contexts, clusters, users, current, dir }), or null when there is none. As kubectl
// merges: for each name, the first file that has it wins.
export function loadKubeconfig(paths = kubeconfigPaths()) {
  const out = { contexts: new Map(), clusters: new Map(), users: new Map(), current: null, dirs: new Map() };
  let any = false;
  for (const p of paths) {
    let text;
    try { text = fs.readFileSync(p, 'utf8'); } catch { continue; }
    let doc;
    try { doc = Bun.YAML.parse(text); } catch { no(`The kubeconfig at ${p} is not valid YAML.`); }
    if (!doc || typeof doc !== 'object') continue;
    any = true;
    const dir = path.dirname(path.resolve(p));
    for (const [list, key] of [['contexts', 'context'], ['clusters', 'cluster'], ['users', 'user']]) {
      for (const e of Array.isArray(doc[list]) ? doc[list] : []) {
        if (e?.name && !out[list].has(e.name)) { out[list].set(e.name, e[key] || {}); out.dirs.set(`${list}/${e.name}`, dir); }
      }
    }
    out.current ||= doc['current-context'] || null;
  }
  return any ? out : null;
}

// What the page may show: each context with its cluster, server and default namespace. No credential.
export function contextsOf(kc) {
  if (!kc) return [];
  return [...kc.contexts].map(([name, c]) => ({ name, cluster: c.cluster || null, server: kc.clusters.get(c.cluster)?.server || null, namespace: c.namespace || 'default', current: name === kc.current }));
}

const readRel = (kc, list, name, file) => fs.readFileSync(path.resolve(kc.dirs.get(`${list}/${name}`) || '.', file), 'utf8');
const pem = (kc, list, name, data, file) => (data ? Buffer.from(data, 'base64').toString('utf8') : file ? readRel(kc, list, name, file) : undefined);

// A client for one context: { context, cluster, server, namespace, get(kind, ns, name), apply(obj, { dryRun, force }) }.
// exec: runs an exec plugin (for tests, a stand-in).
export function clusterClient(kc, contextName, { exec = runExec, timeoutMs = 15_000 } = {}) {
  if (!kc) no('There is no kubeconfig on this computer. Set KUBECONFIG, or sign in to your cluster with its CLI first.');
  const ctx = kc.contexts.get(contextName) || no(`Your kubeconfig has no context named ${contextName}.`);
  const cl = kc.clusters.get(ctx.cluster) || no(`Context ${contextName} names the cluster ${ctx.cluster}, which your kubeconfig does not have.`);
  const userName = ctx.user, user = kc.users.get(userName) || {};
  if (cl['insecure-skip-tls-verify']) no(`Cluster ${ctx.cluster} skips checking the server's certificate (insecure-skip-tls-verify). The console will not send your credentials to a server it cannot verify.`);
  let server;
  try { server = new URL(cl.server); } catch { no(`Cluster ${ctx.cluster} has no valid server address.`); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname);
  if (server.protocol !== 'https:' && !(server.protocol === 'http:' && loopback)) no(`Cluster ${ctx.cluster} is at ${server.origin}, which is not https.`);
  if (user['auth-provider']) no(`User ${userName} signs in with an auth-provider, which kubectl no longer supports. Update your kubeconfig with your cloud's CLI (for GKE: gke-gcloud-auth-plugin).`);
  if (user.username || user.password) no(`User ${userName} signs in with a user name and password, which the console does not send. Use a token, a certificate or your cloud's sign-in plugin.`);
  const tls = {
    ca: pem(kc, 'clusters', ctx.cluster, cl['certificate-authority-data'], cl['certificate-authority']),
    cert: pem(kc, 'users', userName, user['client-certificate-data'], user['client-certificate']),
    key: pem(kc, 'users', userName, user['client-key-data'], user['client-key']),
    ...(cl['tls-server-name'] && { serverName: cl['tls-server-name'] }),
  };
  let cached = null;   // { token, until } from an exec plugin
  async function bearer() {
    if (user.token) return user.token;
    if (user.tokenFile) return readRel(kc, 'users', userName, user.tokenFile).trim();
    if (user.exec) {
      if (cached && cached.until > Date.now() + 30_000) return cached.token;
      const cred = await exec(user.exec, server.origin);
      if (cred.clientCertificateData) { tls.cert = cred.clientCertificateData; tls.key = cred.clientKeyData; }
      if (cred.token) cached = { token: cred.token, until: cred.expirationTimestamp ? Date.parse(cred.expirationTimestamp) : Date.now() + 5 * 60_000 };
      return cred.token || null;
    }
    return null;
  }
  const base = server.origin + server.pathname.replace(/\/+$/, '');
  const urlOf = (kind, ns, name, q = '') => {
    const k = KINDS[kind] || no(`The console applies only namespaced objects of known kinds, not ${kind}.`);
    if (!isName(ns) || !isName(name)) no('Names must be lowercase letters, digits and dashes.');
    return `${base}/${k[0]}/namespaces/${ns}/${k[1]}/${name}${q}`;
  };
  async function call(method, kind, ns, name, { body, q, contentType } = {}) {
    const token = await bearer();
    let r;
    try {
      r = await fetch(urlOf(kind, ns, name, q), { method, tls, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), body,
        headers: { accept: 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...(contentType && { 'content-type': contentType }) } });
    } catch (err) { no(`Could not reach cluster ${ctx.cluster} at ${server.origin}: ${err.name === 'TimeoutError' ? 'no answer in time' : err.message}.`); }
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    if (r.status === 404 && method === 'GET') return null;
    const said = typeof j.message === 'string' ? ` Kubernetes said: ${j.message.slice(0, 300)}` : '';
    const verb = method === 'GET' ? 'read' : 'apply';
    if (r.status === 404 && /namespaces? "?[^"]*"? not found/i.test(j.message || '')) no(`Namespace ${ns} does not exist in cluster ${ctx.cluster}. The console creates nothing cluster-wide: create it with kubectl create namespace ${ns}, then try again.`, 404);
    if (r.status === 401) no(`Cluster ${ctx.cluster} refused your credentials. Sign in again with your cloud's CLI, then try again.${said}`, 401);
    if (r.status === 403) no(`Your kubeconfig's user may not ${verb} ${kind} ${name} in namespace ${ns}.${said}`, 403);
    if (r.status === 409) no(`${kind} ${name} changed while the console was applying it, or another tool owns its fields. Try again.${said}`, 409);
    no(`Cluster ${ctx.cluster} answered HTTP ${r.status} for ${kind} ${name}.${said}`, r.status);
  }
  // A SelfSubjectAccessReview, as kubectl auth can-i asks it: may this identity do verb on resource (in group, in
  // namespace, optionally by name)? Asks only; changes nothing. Every identity may ask about itself.
  async function can({ verb, group = '', resource, namespace, name }) {
    const token = await bearer();
    const body = JSON.stringify({ apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { verb, group, resource, namespace, ...(name && { name }) } } });
    let r;
    try {
      r = await fetch(`${base}/apis/authorization.k8s.io/v1/selfsubjectaccessreviews`, { method: 'POST', tls, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), body,
        headers: { accept: 'application/json', 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) } });
    } catch (err) { no(`Could not reach cluster ${ctx.cluster} at ${server.origin}: ${err.name === 'TimeoutError' ? 'no answer in time' : err.message}.`); }
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j.status?.allowed === true;
    const said = typeof j.message === 'string' ? ` Kubernetes said: ${j.message.slice(0, 300)}` : '';
    if (r.status === 401) no(`Cluster ${ctx.cluster} refused your credentials. Sign in again with your cloud's CLI, then try again.${said}`, 401);
    no(`Cluster ${ctx.cluster} answered HTTP ${r.status} to a permission check.${said}`, r.status);
  }
  return {
    context: contextName, cluster: ctx.cluster, server: server.origin, namespace: ctx.namespace || 'default',
    can,
    get: (kind, ns, name) => call('GET', kind, ns, name),
    // Server-side apply with the console's field manager. force: take over fields another manager set (as GitOps
    // tools do), so a re-apply after a kubectl edit puts the console's values back.
    apply: async (obj, { dryRun = false, force = true } = {}) => {
      if (!KINDS[obj.kind]) no(`The console applies only namespaced objects of known kinds, not ${obj.kind}.`);
      return call('PATCH', obj.kind, obj.metadata.namespace, obj.metadata.name, { body: JSON.stringify(obj), contentType: 'application/apply-patch+yaml',
        q: `?fieldManager=${FIELD_MANAGER}${force ? '&force=true' : ''}${dryRun ? '&dryRun=All' : ''}` });
    },
  };
}

// Runs a kubeconfig exec plugin as kubectl does, and returns its ExecCredential status.
async function runExec(spec, server) {
  const cmd = String(spec.command || '');
  if (!cmd) no('The kubeconfig\'s exec plugin names no command.');
  const env = { ...process.env, ...Object.fromEntries((spec.env || []).map(e => [e.name, e.value])),
    KUBERNETES_EXEC_INFO: JSON.stringify({ apiVersion: spec.apiVersion || 'client.authentication.k8s.io/v1', kind: 'ExecCredential', spec: { interactive: false, cluster: { server } } }) };
  let p;
  try { p = Bun.spawn([cmd, ...(spec.args || []).map(String)], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }); } catch {
    no(`Your kubeconfig signs in with ${path.basename(cmd)}, which is not installed or not on PATH.${spec.installHint ? ` ${String(spec.installHint).split('\n')[0]}` : ''}`);
  }
  const timer = setTimeout(() => p.kill(), 60_000);
  const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
  clearTimeout(timer);
  if (code !== 0) no(`${path.basename(cmd)} could not sign you in to the cluster (exit ${code}). Run it, or your cloud's sign-in, in a terminal first.`);
  let j; try { j = JSON.parse(out); } catch { no(`${path.basename(cmd)} did not print a credential.`); }
  return j.status || {};
}
