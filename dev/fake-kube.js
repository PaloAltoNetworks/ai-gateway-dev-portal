// A stand-in Kubernetes API for tests: namespaced objects of any kind, with resourceVersion conflicts (409), server-side
// dry runs, JSON merge patches, server-side apply (create or update, field manager required), namespaces that must
// exist, and RBAC by verb and name, the way a Role with resourceNames grants it.
//   allow(verb, namespace, name, resource, group) -> boolean   (default: everything; also answers
//   SelfSubjectAccessReviews, as kubectl auth can-i asks them)
//   token: when set, requests must carry it as a bearer token.
// Every request is recorded in calls, so a test can check what the console did, and did not, do.
import http from 'node:http';

export async function startFakeKube({ namespace = 'aiup', namespaces = [namespace], secrets = {}, allow = () => true, token = null } = {}) {
  const store = new Map();   // "resource/ns/name" -> object
  const spaces = new Set(namespaces);
  let rv = 100;
  const put = (res, ns, name, obj) => store.set(`${res}/${ns}/${name}`, { ...obj, metadata: { ...obj.metadata, name, namespace: ns, resourceVersion: String(++rv) } });
  for (const [name, data] of Object.entries(secrets)) put('secrets', namespace, name, { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: {}, data });
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const m = u.pathname.match(/^\/(api\/v1|apis\/[^/]+\/[^/]+)\/namespaces\/([^/]+)\/([^/]+)\/([^/]+)$/);
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const dryRun = u.searchParams.get('dryRun') === 'All';
      const type = String(req.headers['content-type'] || '');
      const apply = req.method === 'PATCH' && type.startsWith('application/apply-patch');
      const verb = { GET: 'get', PUT: 'update', PATCH: 'patch' }[req.method];
      calls.push({ method: req.method, path: u.pathname, dryRun, apply, auth: req.headers.authorization, fieldManager: u.searchParams.get('fieldManager'), force: u.searchParams.get('force') });
      if (token && req.headers.authorization !== `Bearer ${token}`) return send(401, { kind: 'Status', code: 401, message: 'Unauthorized' });
      if (req.method === 'POST' && u.pathname === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { message: 'bad json' }); }
        const a = body.spec?.resourceAttributes || {};
        return send(201, { ...body, status: { allowed: !!allow(a.verb, a.namespace, a.name || '', a.resource, a.group || '') } });
      }
      if (!m || !verb) return send(404, { kind: 'Status', message: 'the server could not find the requested resource', code: 404 });
      const [ns, resource, name] = [decodeURIComponent(m[2]), decodeURIComponent(m[3]), decodeURIComponent(m[4])];
      if (!allow(verb, ns, name, resource)) return send(403, { kind: 'Status', code: 403, message: `${resource} "${name}" is forbidden: User "system:serviceaccount:${ns}:aiup-console" cannot ${verb} resource "${resource}" in API group "" in the namespace "${ns}"` });
      const key = `${resource}/${ns}/${name}`, cur = store.get(key);
      if (verb === 'get') return cur ? send(200, structuredClone(cur)) : send(404, { kind: 'Status', code: 404, message: `${resource} "${name}" not found` });
      if (!spaces.has(ns)) return send(404, { kind: 'Status', code: 404, message: `namespaces "${ns}" not found` });
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { message: 'bad json' }); }
      if (apply && !u.searchParams.get('fieldManager')) return send(400, { message: 'fieldManager is required for apply patch' });
      if (!cur && !apply) return send(404, { kind: 'Status', code: 404, message: `${resource} "${name}" not found` });
      const want = body.metadata?.resourceVersion;
      if (want && want !== cur?.metadata.resourceVersion) return send(409, { kind: 'Status', code: 409, message: `Operation cannot be fulfilled on ${resource} "${name}": the object has been modified; please apply your changes to the latest version and try again` });
      let next;
      if (verb === 'update') next = { ...structuredClone(body), metadata: { ...cur.metadata } };
      else if (apply) {
        const { resourceVersion, ...meta } = body.metadata || {};
        next = { ...structuredClone(cur || {}), ...structuredClone(body), metadata: { ...(cur?.metadata || {}), ...meta, name, namespace: ns } };
        if (cur?.data || body.data) next.data = { ...(cur?.data || {}), ...(body.data || {}) };
      } else next = { ...structuredClone(cur), data: Object.fromEntries(Object.entries({ ...cur.data, ...(body.data || {}) }).filter(([, v]) => v !== null)) };
      if (dryRun) return send(cur ? 200 : 201, next);
      next.metadata.resourceVersion = String(++rv);
      store.set(key, next);
      send(cur ? 200 : 201, structuredClone(next));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, namespace, calls, store,
    object: (resource, name, ns = namespace) => store.get(`${resource}/${ns}/${name}`),
    secret: (name, ns = namespace) => store.get(`secrets/${ns}/${name}`),
    // Someone else writes the Secret (kubectl, another console), moving its resourceVersion on.
    touch: (name, data, ns = namespace) => { const cur = store.get(`secrets/${ns}/${name}`); put('secrets', ns, name, { ...cur, data: data ?? cur.data }); },
    close: () => new Promise(r => server.close(r)),
  };
}
