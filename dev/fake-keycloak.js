// A stand-in for the demo provider, for tests and dev: the parts of Keycloak's admin API and OpenID endpoints that
// demo-idp.js and the console use, and a docker CLI that "runs" it. Tokens are real RS256 JWTs carrying the claims
// the client's mappers add, so the mock AI Gateway checks them as it would Keycloak's.
//   const kc = await startFakeKeycloak();
//   createAdminConsole({ ..., demo: { docker: kc.docker, baseUrl: kc.url } })
// kc.state.docker: 'ok' | 'missing' | 'stopped'. kc.state.image: whether the image is already downloaded.
// A Keycloak that runs on its own, as next to a console in a pod: startFakeKeycloak({ adminPassword, path: '/idp',
// hostname }) answers at once under path, with that admin, and issues tokens as hostname (Keycloak's KC_HOSTNAME,
// default kc.url). kc.restart() empties it, as a Keycloak without a database that starts again.
import http from 'node:http';
import crypto from 'node:crypto';

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

export async function startFakeKeycloak({ port = 0, path = '', hostname = null, adminUser = 'admin', adminPassword = null } = {}) {
  let sig, kid;
  // A new realm signs with a new key, as Keycloak makes one per realm.
  const rotate = () => { sig = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }); kid = crypto.randomBytes(16).toString('base64url'); };
  rotate();
  const enc = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const state = {
    docker: 'ok', image: false, container: adminPassword ? 'running' : 'missing', adminPassword, runs: [], calls: [],
    realms: {},   // name → { rep, clients: [], scopes: [], users: [], events: [] }
  };
  let url, origin;
  const pub = () => hostname || url;
  const ids = () => crypto.randomUUID();
  const realmOf = name => state.realms[name];

  function sign(claims) {
    const head = b64({ alg: 'RS256', typ: 'JWT', kid });
    const body = b64(claims);
    return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), sig.privateKey).toString('base64url')}`;
  }
  // The access token Keycloak would give this person from this client: its default scopes in scope, and the
  // claims its protocol mappers add.
  function accessToken(name, client, user) {
    const r = realmOf(name), now = Math.floor(Date.now() / 1000);
    const scopes = ['openid', 'email', 'profile', ...client.defaultScopes.map(id => r.scopes.find(s => s.id === id)?.name).filter(Boolean)];
    const claims = { exp: now + (r.rep.accessTokenLifespan || 300), iat: now, jti: ids(), iss: `${pub()}/realms/${name}`, sub: user.id, typ: 'Bearer',
      azp: client.clientId, scope: scopes.join(' '), email: user.email, preferred_username: user.username };
    for (const m of client.mappers) {
      if (m.protocolMapper === 'oidc-hardcoded-claim-mapper') claims[m.config['claim.name']] = m.config['claim.value'];
      if (m.protocolMapper === 'oidc-usermodel-property-mapper') claims[m.config['claim.name']] = user[m.config['user.attribute']];
    }
    return sign(claims);
  }

  const server = http.createServer(async (req, res) => {
    const full = new URL(req.url, origin);
    // Keycloak under a relative path (KC_HTTP_RELATIVE_PATH) answers nothing outside it.
    if (path && full.pathname !== path && !full.pathname.startsWith(`${path}/`)) { res.writeHead(404); res.end(); return; }
    const u = new URL(full.pathname.slice(path.length) + full.search, origin);
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status, data, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(data === undefined ? '' : JSON.stringify(data)); };
    if (state.container !== 'running') { res.socket.destroy(); return; }
    const form = () => Object.fromEntries(new URLSearchParams(raw));
    const json = () => (raw ? JSON.parse(raw) : undefined);
    state.calls.push({ method: req.method, path: u.pathname });
    let m;

    // OpenID endpoints
    if ((m = u.pathname.match(/^\/realms\/([^/]+)\/\.well-known\/openid-configuration$/))) {
      if (m[1] !== 'master' && !realmOf(m[1])) return send(404, { error: 'Realm does not exist' });
      const iss = `${pub()}/realms/${m[1]}`;
      return send(200, { issuer: iss, authorization_endpoint: `${iss}/protocol/openid-connect/auth`, token_endpoint: `${iss}/protocol/openid-connect/token`,
        jwks_uri: `${iss}/protocol/openid-connect/certs`, end_session_endpoint: `${iss}/protocol/openid-connect/logout` });
    }
    if ((m = u.pathname.match(/^\/realms\/([^/]+)\/protocol\/openid-connect\/certs$/))) {
      return send(200, { keys: [
        { ...sig.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' },
        { ...enc.publicKey.export({ format: 'jwk' }), kid: `${kid}-enc`, use: 'enc', alg: 'RSA-OAEP' },
      ] });
    }
    if ((m = u.pathname.match(/^\/realms\/([^/]+)\/protocol\/openid-connect\/token$/)) && req.method === 'POST') {
      const f = form();
      if (m[1] === 'master') {
        if (f.client_id === 'admin-cli' && f.username === adminUser && f.password === state.adminPassword) return send(200, { access_token: 'mock-admin-token', expires_in: 60 });
        return send(401, { error: 'invalid_grant', error_description: 'Invalid user credentials' });
      }
      const r = realmOf(m[1]);
      if (!r) return send(404, { error: 'Realm does not exist' });
      const [id, secret] = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString().split(':').map(decodeURIComponent);
      const client = r.clients.find(c => c.clientId === id);
      if (!client || client.secret !== secret) return send(401, { error: 'unauthorized_client', error_description: 'Invalid client or Invalid client credentials' });
      if (f.grant_type !== 'password' || !client.directAccessGrantsEnabled) return send(400, { error: 'unauthorized_client' });
      const user = r.users.find(x => x.username === String(f.username).toLowerCase());
      const event = (type, extra) => r.events.unshift({ time: Date.now(), type, clientId: id, userId: user?.id, details: { username: f.username, grant_type: 'password' }, ...extra });
      if (!user || user.password !== f.password) { event('LOGIN_ERROR', { error: 'invalid_user_credentials' }); return send(401, { error: 'invalid_grant', error_description: 'Invalid user credentials' }); }
      event('LOGIN');
      return send(200, { access_token: accessToken(m[1], client, user), expires_in: r.rep.accessTokenLifespan, token_type: 'Bearer' });
    }

    // Admin API
    if (!u.pathname.startsWith('/admin/realms')) return send(404, { error: 'Not found' });
    if (req.headers.authorization !== 'Bearer mock-admin-token') return send(401, { error: 'HTTP 401 Unauthorized' });
    const p = u.pathname.slice('/admin/realms'.length);
    const created = (list, item, where) => { list.push(item); return send(201, undefined, { location: `${url}/admin/realms${where}/${item.id}` }); };
    if (p === '' && req.method === 'POST') { const rep = json(); rotate(); state.realms[rep.realm] = { rep, clients: [], scopes: [], users: [], events: [] }; return send(201); }
    if (!(m = p.match(/^\/([^/]+)(\/.*)?$/))) return send(404, {});
    const r = realmOf(m[1]), rest = m[2] || '';
    if (!r) return send(404, { error: 'Realm not found.' });
    const R = `/${m[1]}`;
    if (rest === '') {
      if (req.method === 'GET') return send(200, r.rep);
      if (req.method === 'PUT') { r.rep = json(); return send(204); }
      if (req.method === 'DELETE') { delete state.realms[m[1]]; return send(204); }
    }
    if (rest === '/clients' && req.method === 'GET') return send(200, r.clients.filter(c => !u.searchParams.get('clientId') || c.clientId === u.searchParams.get('clientId')));
    if (rest === '/clients' && req.method === 'POST') return created(r.clients, { ...json(), id: ids(), defaultScopes: [], mappers: [] }, `${R}/clients`);
    let c;
    if ((c = rest.match(/^\/clients\/([^/]+)(\/.*)?$/))) {
      const client = r.clients.find(x => x.id === c[1]);
      if (!client) return send(404, { error: 'Could not find client' });
      const sub = c[2] || '';
      if (sub === '' && req.method === 'PUT') { Object.assign(client, json(), { id: client.id }); return send(204); }
      if ((m = sub.match(/^\/default-client-scopes\/([^/]+)$/)) && req.method === 'PUT') { if (!client.defaultScopes.includes(m[1])) client.defaultScopes.push(m[1]); return send(204); }
      if (sub === '/protocol-mappers/models' && req.method === 'GET') return send(200, client.mappers);
      if (sub === '/protocol-mappers/models' && req.method === 'POST') return created(client.mappers, { ...json(), id: ids() }, `${R}/clients/${client.id}/protocol-mappers/models`);
      if ((m = sub.match(/^\/protocol-mappers\/models\/([^/]+)$/)) && req.method === 'PUT') {
        const i = client.mappers.findIndex(x => x.id === m[1]);
        client.mappers[i] = { ...json(), id: m[1] };
        return send(204);
      }
    }
    if (rest === '/client-scopes' && req.method === 'GET') return send(200, r.scopes);
    if (rest === '/client-scopes' && req.method === 'POST') return created(r.scopes, { ...json(), id: ids() }, `${R}/client-scopes`);
    if (rest === '/users' && req.method === 'GET') return send(200, r.users.map(({ password: _p, ...x }) => x));
    if (rest === '/users' && req.method === 'POST') {
      const rep = json();
      if (r.users.some(x => x.username === rep.username.toLowerCase())) return send(409, { errorMessage: 'User exists with same username' });
      return created(r.users, { ...rep, username: rep.username.toLowerCase(), email: rep.email?.toLowerCase(), id: ids() }, `${R}/users`);
    }
    if ((m = rest.match(/^\/users\/([^/]+)(\/reset-password)?$/))) {
      const i = r.users.findIndex(x => x.id === m[1]);
      if (i < 0) return send(404, { error: 'User not found' });
      if (m[2] && req.method === 'PUT') { r.users[i].password = json().value; return send(204); }
      if (req.method === 'PUT') { r.users[i] = { ...r.users[i], ...json(), id: m[1], password: r.users[i].password }; return send(204); }
      if (req.method === 'DELETE') { r.users.splice(i, 1); return send(204); }
    }
    if (rest === '/events' && req.method === 'GET') return send(200, r.events.slice(0, Number(u.searchParams.get('max')) || 100));
    return send(404, { error: 'Not found' });
  });
  await new Promise(resolve => server.listen(port, resolve));
  origin = `http://localhost:${server.address().port}`;
  url = origin + path;

  // docker as the console calls it, acting on this fake: run and start bring it up, stop and rm take it down.
  const ok = (out = '') => ({ code: 0, out, err: '' });
  const no = err => ({ code: 1, out: '', err });
  const docker = async (args, { env = {} } = {}) => {
    if (state.docker === 'missing') throw Object.assign(new Error('Docker is not installed'), { code: 'NO_DOCKER' });
    if (state.docker === 'stopped') return no('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
    const [cmd, ...rest] = args;
    const gone = () => no('Error response from daemon: No such container: ai-user-portal-demo-idp');
    switch (cmd) {
      case 'version': return ok('27.3.1');
      case 'inspect': return state.container === 'missing' ? gone() : ok(state.container);
      case 'image': return state.image ? ok('sha256:fake') : no('Error response from daemon: No such image');
      case 'pull': state.image = true; return ok('Status: Downloaded newer image');
      case 'run': {
        if (state.container !== 'missing') return no('Error response from daemon: Conflict. The container name "/ai-user-portal-demo-idp" is already in use');
        state.runs.push({ args, env });
        state.adminPassword = env.KC_BOOTSTRAP_ADMIN_PASSWORD;
        state.realms = {};
        state.container = 'running';
        return ok('fakecontainerid');
      }
      case 'start': if (state.container === 'missing') return gone(); state.container = 'running'; return ok();
      case 'stop': if (state.container === 'missing') return gone(); state.container = 'exited'; return ok();
      case 'rm': if (state.container === 'missing') return gone(); state.container = 'missing'; state.realms = {}; return ok();
      case 'logs': return ok('Keycloak stopped');
      default: return no(`unknown command ${cmd} ${rest.join(' ')}`);
    }
  };
  const restart = () => { state.realms = {}; rotate(); };
  return { url, state, docker, restart, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}
