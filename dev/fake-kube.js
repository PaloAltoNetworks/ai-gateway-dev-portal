// A stand-in Kubernetes API for tests: Secrets in namespaces, with resourceVersion conflicts (409), server-side dry
// runs, JSON merge patches, and RBAC by verb and Secret name, the way a Role with resourceNames grants it.
//   allow(verb, namespace, name) -> boolean   (default: everything)
// Every request is recorded in calls, so a test can check what the console did, and did not, do.
import http from 'node:http';

export async function startFakeKube({ namespace = 'aiup', secrets = {}, allow = () => true } = {}) {
  const store = new Map();   // "ns/name" -> Secret object
  let rv = 100;
  const put = (ns, name, data = {}, extra = {}) => store.set(`${ns}/${name}`, { apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
    metadata: { name, namespace: ns, resourceVersion: String(++rv), ...extra }, data });
  for (const [name, data] of Object.entries(secrets)) put(namespace, name, data);
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const m = u.pathname.match(/^\/api\/v1\/namespaces\/([^/]+)\/secrets\/([^/]+)$/);
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const dryRun = u.searchParams.get('dryRun') === 'All';
      const verb = { GET: 'get', PUT: 'update', PATCH: 'patch' }[req.method];
      calls.push({ method: req.method, path: u.pathname, dryRun, auth: req.headers.authorization });
      if (!m || !verb) return send(404, { kind: 'Status', message: 'the server could not find the requested resource', code: 404 });
      const [ns, name] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
      if (!allow(verb, ns, name)) return send(403, { kind: 'Status', code: 403, message: `secrets "${name}" is forbidden: User "system:serviceaccount:${ns}:aiup-console" cannot ${verb} resource "secrets" in API group "" in the namespace "${ns}"` });
      const cur = store.get(`${ns}/${name}`);
      if (!cur) return send(404, { kind: 'Status', code: 404, message: `secrets "${name}" not found` });
      if (verb === 'get') return send(200, structuredClone(cur));
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { message: 'bad json' }); }
      const want = body.metadata?.resourceVersion;
      if (want && want !== cur.metadata.resourceVersion) return send(409, { kind: 'Status', code: 409, message: `Operation cannot be fulfilled on secrets "${name}": the object has been modified; please apply your changes to the latest version and try again` });
      const next = verb === 'update' ? { ...structuredClone(body), metadata: { ...cur.metadata } }
        : { ...structuredClone(cur), data: Object.fromEntries(Object.entries({ ...cur.data, ...(body.data || {}) }).filter(([, v]) => v !== null)) };
      if (dryRun) return send(200, next);
      next.metadata.resourceVersion = String(++rv);
      store.set(`${ns}/${name}`, next);
      send(200, structuredClone(next));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, namespace, calls, store,
    secret: (name, ns = namespace) => store.get(`${ns}/${name}`),
    // Someone else writes the Secret (kubectl, another console), moving its resourceVersion on.
    touch: (name, data, ns = namespace) => { const cur = store.get(`${ns}/${name}`); put(ns, name, data ?? cur.data); },
    close: () => new Promise(r => server.close(r)),
  };
}
