// Deploy to Kubernetes from the admin console on the operator's computer (Mode B), with their kubeconfig.
//
// The objects are the user portal's half of the hosted install (deploy/hosted.yaml: its service account, Show key
// ConfigMap, settings Secret, Deployment and Service; deploy/rbac.yaml: its Role and RoleBinding), moved to the namespace the operator confirms, plus an
// Ingress for the portal's address. One source, so the two modes cannot drift. The image is the console's own version,
// pinned by the digest the registry gives for it. Nothing is cluster-scoped: the namespace must exist.
//
// plan(): server-side dry run of every object, and what would change: create, update or unchanged, and for the
// Secret, whether its settings change. Never a value. apply(): the same objects, applied with the console's field
// manager, skipping the unchanged ones, so a later change re-applies only the Secret.
import hostedYaml from '../../deploy/hosted.yaml' with { type: 'text' };
import rbacYaml from '../../deploy/rbac.yaml' with { type: 'text' };
import { IMAGE, basePathOf } from '../console/config.js';
import { PORTAL_SECRET, PORTAL_KEY, b64, unb64 } from './kube.js';
import { ClusterError } from './kubeconfig.js';
import net from 'node:net';

const PORTAL_NAMES = new Set(['aiup-portal', 'aiup-portal-reveals', PORTAL_SECRET]);
const PORTAL_KINDS = new Set(['ServiceAccount', 'ConfigMap', 'Role', 'RoleBinding', 'Secret', 'Deployment', 'Service']);

// The registry's digest for the console's image tag, read without credentials (the image is public). A tag can be
// moved; the digest cannot, so the cluster runs exactly the image this release names.
export async function resolveImage(image = IMAGE, { fetchImpl = fetch } = {}) {
  const m = image.match(/^([^/]+)\/(.+):([^:@]+)$/);
  if (!m) throw new ClusterError(`Cannot read the image name ${image}.`);
  const [, host, repo, tag] = m;
  try {
    const t = await (await fetchImpl(`https://${host}/token?scope=repository:${repo}:pull`, { signal: AbortSignal.timeout(10_000) })).json();
    const r = await fetchImpl(`https://${host}/v2/${repo}/manifests/${tag}`, { method: 'HEAD', signal: AbortSignal.timeout(10_000), headers: {
      authorization: `Bearer ${t.token}`,
      accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' } });
    const digest = r.headers.get('docker-content-digest');
    if (r.ok && /^sha256:[0-9a-f]{64}$/.test(digest || '')) return `${image}@${digest}`;
    throw new Error(`HTTP ${r.status}`);
  } catch (err) {
    throw new ClusterError(`Could not look up the digest of ${image} (${err.message}). The console deploys only an image pinned by digest. Check this computer can reach ${host}, then try again.`);
  }
}

// The objects to apply. image: name@sha256:… doc: the settings file for the Secret ({ revision, settings }).
// resourceVersion: the Secret's, when it exists, so a write based on an old read fails.
export function portalObjects({ namespace, image, replicas = 2, publicUrl, ingressClass, doc, resourceVersion }) {
  const out = [...Bun.YAML.parse(hostedYaml), ...Bun.YAML.parse(rbacYaml)].filter(o => PORTAL_KINDS.has(o.kind) && PORTAL_NAMES.has(o.metadata?.name)).map(o => {
    const x = structuredClone(o);
    x.metadata.namespace = namespace;
    if (x.kind === 'RoleBinding') x.subjects = x.subjects.map(s => ({ ...s, namespace }));
    if (x.kind === 'Deployment') {
      x.spec.replicas = replicas;
      for (const c of x.spec.template.spec.containers) c.image = image;
    }
    return x;
  });
  const secret = out.find(o => o.kind === 'Secret');
  secret.data = { [PORTAL_KEY]: b64(JSON.stringify(doc)) };
  if (resourceVersion) secret.metadata.resourceVersion = resourceVersion;
  out.push(ingress({ namespace, publicUrl, ingressClass }));
  return out;
}

function ingress({ namespace, publicUrl, ingressClass }) {
  const u = new URL(publicUrl), host = u.hostname;
  // An Ingress host must be a DNS name: an IP address or localhost gets a rule with no host and no TLS.
  const named = !(net.isIP(host.replace(/^\[|\]$/g, '')) || host === 'localhost');
  return {
    apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { name: 'aiup-portal', namespace },
    spec: {
      ...(ingressClass && { ingressClassName: ingressClass }),
      ...(named && { tls: [{ hosts: [host], secretName: 'aiup-portal-tls' }] }),
      rules: [{ ...(named && { host }), http: { paths: [{ path: basePathOf(publicUrl) || '/', pathType: 'Prefix', backend: { service: { name: 'aiup-portal', port: { number: 80 } } } }] } }],
    },
  };
}

// The parts of an object that its apply sets, to compare what is there with what a dry run says it would be.
const shape = o => o && JSON.stringify({ labels: o.metadata?.labels || {}, spec: o.spec, data: o.data, rules: o.rules, subjects: o.subjects, roleRef: o.roleRef, type: o.type });
const settingsOf = data => { try { return JSON.stringify(JSON.parse(unb64(data?.[PORTAL_KEY])).settings); } catch { return null; } };

// For each object: { kind, name, action: create | update | unchanged }, and for the Secret, settings: changed |
// unchanged | new. Runs a server-side dry run of each, which also checks the operator may apply it.
export async function planObjects(client, objects) {
  const out = [];
  for (const o of objects) {
    const now = await client.get(o.kind, o.metadata.namespace, o.metadata.name);
    const { metadata: { resourceVersion, ...meta }, ...rest } = o;
    const would = await client.apply({ ...rest, metadata: meta }, { dryRun: true });
    const item = { kind: o.kind, name: o.metadata.name, action: !now ? 'create' : shape(now) === shape(would) ? 'unchanged' : 'update' };
    if (o.kind === 'Secret') {
      const was = settingsOf(now?.data), is = settingsOf(o.data);
      item.settings = !now || was === null ? 'new' : was === is ? 'unchanged' : 'changed';
      item.action = !now ? 'create' : item.settings === 'unchanged' ? 'unchanged' : 'update';
    }
    out.push(item);
  }
  return out;
}

// A publish.js sink over the operator's cluster: the settings Secret, written by server-side apply with its
// resourceVersion. serviceUrl: the portal's public address, since this computer is outside the cluster.
export function clusterSink(client, { namespace, publicUrl }) {
  return {
    name: PORTAL_SECRET, serviceUrl: publicUrl, namespace,
    label: `Secret ${PORTAL_SECRET} in namespace ${namespace} of cluster ${client.cluster}`,
    async read() {
      const secret = await client.get('Secret', namespace, PORTAL_SECRET);
      let doc = null;
      try { doc = secret?.data?.[PORTAL_KEY] ? JSON.parse(unb64(secret.data[PORTAL_KEY])) : null; } catch { doc = null; }
      return { secret, doc };
    },
    write: (prev, doc) => client.apply({ apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
      metadata: { name: PORTAL_SECRET, namespace, ...(prev.secret && { resourceVersion: prev.secret.metadata.resourceVersion }) },
      data: { [PORTAL_KEY]: b64(JSON.stringify(doc)) } }),
  };
}
