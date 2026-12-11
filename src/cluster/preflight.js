// ai-user-portal preflight: before anything is applied, says which of the hosted install's two files the current
// kubeconfig identity may apply, and what it is missing, by verb and kind. It only asks the cluster
// (SelfSubjectAccessReview, as kubectl auth can-i does), reads nothing and changes nothing, so it prints no value.
//
// kubectl apply reads each object (get), then creates it or patches it, so each object needs get, create and patch.
// A Role also needs its creator to hold every permission it grants, or escalate on roles; a RoleBinding needs its
// creator to hold the Role's permissions, or bind on that Role. Kubernetes refuses the apply otherwise.
//
// Exit codes: 0 both files; 3 the install file only (hand the permissions file to whoever owns RBAC); 1 not even the
// install file; 2 the check could not run.
import hostedYaml from '../../deploy/hosted.yaml' with { type: 'text' };
import rbacYaml from '../../deploy/rbac.yaml' with { type: 'text' };

export const APP_FILE = 'ai-user-portal-hosted.yaml';
export const RBAC_FILE = 'ai-user-portal-rbac.yaml';
const RBAC_GROUP = 'rbac.authorization.k8s.io';

// kind -> [API group, resource], for every kind the two files hold.
const RESOURCES = {
  ServiceAccount: ['', 'serviceaccounts'],
  ConfigMap: ['', 'configmaps'],
  Secret: ['', 'secrets'],
  Service: ['', 'services'],
  Deployment: ['apps', 'deployments'],
  NetworkPolicy: ['networking.k8s.io', 'networkpolicies'],
  Role: [RBAC_GROUP, 'roles'],
  RoleBinding: [RBAC_GROUP, 'rolebindings'],
};

// "create roles.rbac.authorization.k8s.io", "patch secrets/aiup-console-state": kubectl's way of naming them.
export const describe = a => `${a.verb} ${a.resource}${a.group ? `.${a.group}` : ''}${a.name ? `/${a.name}` : ''}`;

// What applying these objects needs: a list of { need, unless? }. Each is an access check; unless is the alternative
// that makes need unnecessary (escalate or bind, for what a Role grants).
export function requirements(objects, namespace) {
  const out = new Map();
  const add = (need, unless) => {
    const key = `${describe(need)}|${unless ? describe(unless) : ''}`;
    if (!out.has(key)) out.set(key, { need: { ...need, namespace }, ...(unless && { unless: { ...unless, namespace } }) });
  };
  const roles = new Map(objects.filter(o => o.kind === 'Role').map(o => [o.metadata.name, o]));
  for (const o of objects) {
    const [group, resource] = RESOURCES[o.kind] || (() => { throw new Error(`preflight does not know the kind ${o.kind}`); })();
    const name = o.metadata.name;
    add({ verb: 'get', group, resource, name });
    add({ verb: 'create', group, resource });
    add({ verb: 'patch', group, resource, name });
    // A Role grants its rules; a RoleBinding grants its Role's rules to someone.
    const granted = o.kind === 'Role' ? o : o.kind === 'RoleBinding' ? roles.get(o.roleRef?.name) : null;
    if (!granted) continue;
    const unless = o.kind === 'Role' ? { verb: 'escalate', group: RBAC_GROUP, resource: 'roles', name } : { verb: 'bind', group: RBAC_GROUP, resource: 'roles', name: granted.metadata.name };
    for (const rule of granted.rules || []) for (const g of rule.apiGroups) for (const res of rule.resources) for (const n of rule.resourceNames?.length ? rule.resourceNames : [undefined]) for (const verb of rule.verbs) {
      add({ verb, group: g, resource: res, ...(n && { name: n }) }, unless);
    }
  }
  return [...out.values()];
}

export const installObjects = () => ({ app: Bun.YAML.parse(hostedYaml), rbac: Bun.YAML.parse(rbacYaml) });

// can(attrs) -> boolean: kubeconfig.js clusterClient's can, or a stand-in. Returns { app, rbac, code }, each file with
// { ok, missing: [text] }.
export async function preflight({ can, namespace, objects = installObjects() }) {
  const check = async reqs => {
    const answers = await Promise.all(reqs.map(async r => (await can(r.need)) || (r.unless ? await can(r.unless) : false)));
    const missing = reqs.filter((_, i) => !answers[i]).map(r => describe(r.need) + (r.unless ? ` (or ${describe(r.unless)})` : ''));
    return { ok: missing.length === 0, missing };
  };
  const [app, rbac] = await Promise.all([check(requirements(objects.app, namespace)), check(requirements(objects.rbac, namespace))]);
  return { app, rbac, code: !app.ok ? 1 : rbac.ok ? 0 : 3 };
}

// The report, for a terminal. who: { context, cluster }.
export function report({ app, rbac, code }, { namespace, who }) {
  const lines = [`Preflight for namespace ${namespace}, as context ${who.context} (cluster ${who.cluster}). Nothing was changed.`, ''];
  for (const [file, r] of [[APP_FILE, app], [RBAC_FILE, rbac]]) {
    lines.push(`${file}: ${r.ok ? 'can apply' : 'cannot apply. Missing:'}`);
    for (const m of r.missing) lines.push(`  ${m}`);
  }
  lines.push('', code === 0 ? 'This identity can apply both files.'
    : code === 3 ? `This identity can apply ${APP_FILE} only. Hand ${RBAC_FILE} to whoever owns RBAC in the cluster; until it is applied, the console stops at startup.`
      : `This identity cannot apply ${APP_FILE}. Ask for the permissions above in namespace ${namespace}; Kubernetes' edit role, or GKE's container.developer, is enough.`);
  return lines.join('\n');
}
