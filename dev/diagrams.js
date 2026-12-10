// Draws the architecture diagrams in docs/architecture.html: inline SVG styled by docs/styles.css (.diagram), so
// they follow the site's light and dark tokens. Each diagram replaces the text between its markers:
//   <!-- diagram:NAME --> ... <!-- /diagram:NAME -->
// Run after changing a diagram here: node dev/diagrams.js   (it also warns when a label may not fit)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PAGE = fileURLToPath(new URL('../docs/architecture.html', import.meta.url));
const warn = msg => console.warn(`warning: ${msg}`);

/* ── Text ── */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// `code` in a label is set in the mono face.
const rich = s => String(s).split('`').map((part, i) => (i % 2 ? `<tspan class="m">${esc(part)}</tspan>` : esc(part))).join('');
// Rough width at the drawn size: sans at 12px, mono at 11px. Only used to place notes and warn about overlaps.
const textWidth = (s, size = 12) => String(s).split('`').reduce((w, part, i) => w + part.length * (i % 2 ? 6.6 : 6.1) * size / 12, 0);
const text = (x, y, s, cls, anchor = 'start') => `<text x="${x}" y="${y}" class="${cls}"${anchor === 'start' ? '' : ` text-anchor="${anchor}"`}>${rich(s)}</text>`;

/* ── Shapes ── */
const marker = id => `<defs><marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="ah"/></marker></defs>`;
const zone = (x, y, w, h, label) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" class="z"/>${text(x + 12, y + 20, label, 'zt')}`;
// A component: a title and up to a few short lines. acc marks this product's two apps.
function box(x, y, w, h, title, lines = [], { acc = false } = {}) {
  const out = [`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" class="b${acc ? ' acc' : ''}"/>`, text(x + 12, y + 20, title, 'bt')];
  lines.forEach((l, i) => {
    if (textWidth(l, 11.5) > w - 20) warn(`"${l}" may not fit its box (${w}px)`);
    out.push(text(x + 12, y + 37 + i * 15, l, 'bs'));
  });
  if (28 + lines.length * 15 > h) warn(`box "${title}" is too short for its lines`);
  return out.join('');
}
const line = (pts, id, { opt = false } = {}) => `<polyline points="${pts.map(p => p.join(',')).join(' ')}" class="ln${opt ? ' opt' : ''}" marker-end="url(#${id})"/>`;
const badge = (x, y, n) => `<circle cx="${x}" cy="${y}" r="9" class="bdg"/><text x="${x}" y="${y + 3.5}" class="bdn" text-anchor="middle">${n}</text>`;
const label = (x, y, s, anchor = 'middle') => text(x, y, s, 'lb', anchor);
const svg = (w, h, aria, body) => `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(aria)}">${body}</svg>`;

/* ── 1. Topology ── */
function topology() {
  const id = 'ah-topology', b = [marker(id)];
  // Where things run.
  b.push(zone(16, 16, 200, 224, "People's devices"));
  b.push(zone(16, 368, 200, 256, 'Your identity provider'));
  b.push(zone(264, 112, 240, 256, 'Your infrastructure'));
  b.push(zone(264, 408, 240, 216, 'Your computer, loopback only'));
  b.push(zone(552, 16, 248, 608, 'Palo Alto Networks cloud'));
  b.push(zone(824, 16, 160, 176, 'AI resources'));
  // What runs there.
  b.push(box(32, 48, 168, 48, 'Apps and agents', ['SDKs, IDEs, CLIs']));
  b.push(box(32, 142, 168, 48, 'Browser', ['people using the portal']));
  b.push(box(32, 400, 168, 44, 'Sign-in (OIDC)', ['sign-in, tokens']));
  b.push(box(32, 480, 168, 44, 'Signing keys (JWKS)', ['public keys for tokens']));
  b.push(box(32, 560, 168, 44, 'Directory', ['users and groups']));
  b.push(box(280, 144, 208, 44, 'HTTPS proxy or ingress', ['TLS ends here, `:443` to `:3000`']));
  b.push(box(280, 216, 208, 60, 'User portal', ['`ai-user-portal`, port `3000`', 'one or more replicas'], { acc: true }));
  b.push(box(280, 308, 148, 44, 'Reveal store', ['volume or ConfigMap']));
  b.push(box(280, 440, 208, 96, 'Admin console', ['`ai-user-portal admin`', '`127.0.0.1:4100`, `config.json`', 'Superuser, the key admin,', 'or a View Only account'], { acc: true }));
  b.push(box(280, 560, 208, 44, 'Demo Keycloak', ['Docker, `127.0.0.1:8180`']));
  b.push(box(568, 48, 216, 58, 'AI Gateway data plane', ['`GATEWAY_URL`', 'hosted, or self-hosted']));
  b.push(box(568, 168, 216, 184, 'Strata Cloud Manager', []));
  [['`auth.apps…/oauth2`', 'service account tokens'], ['`api.apps…/ai_gw`', 'AI Gateway control plane'],
    ['`api.sase…/airs/workspace`', 'workspaces'], ['`api.sase…/iam`', 'IAM'], ['`api.sase…/cie`', 'Cloud Identity Engine API']]
    .forEach(([host, what], i) => { b.push(text(580, 210 + i * 29, host, 'bs')); b.push(text(580, 224 + i * 29, what, 'bs dim')); });
  b.push(box(568, 560, 216, 44, 'Cloud Identity Engine', ['directories, synced to AI Gateway']));
  b.push(box(840, 48, 128, 44, 'LLM providers', ['model APIs']));
  b.push(box(840, 112, 128, 44, 'MCP servers', ['tools for agents']));
  // Who connects to whom. Numbers match the table under the figure.
  b.push(line([[200, 72], [568, 72]], id), label(384, 64, 'HTTPS, API key or JWT'), badge(232, 72, 1));
  b.push(line([[784, 70], [840, 70]], id), line([[784, 92], [812, 92], [812, 134], [840, 134]], id), badge(812, 70, 2));
  b.push(line([[200, 166], [280, 166]], id), badge(240, 166, 3));
  b.push(line([[384, 188], [384, 216]], id), badge(366, 202, 4), label(394, 206, 'HTTP `:3000`', 'start'));
  b.push(line([[340, 276], [340, 308]], id), badge(322, 292, 5));
  b.push(line([[488, 248], [568, 248]], id), badge(528, 248, 6));
  b.push(line([[280, 260], [240, 260], [240, 422], [200, 422]], id), badge(240, 330, 7));
  b.push(line([[116, 190], [116, 400]], id), badge(116, 300, 8), label(130, 304, 'sign-in redirect', 'start'));
  b.push(line([[488, 226], [536, 226], [536, 96], [568, 96]], id, { opt: true }), badge(536, 160, 9));
  b.push(line([[488, 464], [528, 464], [528, 330], [568, 330]], id), badge(528, 400, 10));
  b.push(line([[488, 520], [540, 520], [540, 582], [568, 582]], id), badge(540, 551, 11));
  b.push(line([[280, 502], [200, 502]], id, { opt: true }), badge(240, 502, 12));
  b.push(line([[384, 536], [384, 560]], id, { opt: true }), badge(366, 548, 13));
  b.push(line([[640, 168], [640, 106]], id), label(632, 141, 'config, keys', 'end'));
  b.push(line([[728, 106], [728, 168]], id), label(736, 141, 'logs', 'start'), badge(684, 137, 14));
  b.push(line([[116, 604], [116, 644], [676, 644], [676, 604]], id), badge(396, 644, 15), label(470, 658, 'directory sync', 'start'));
  b.push(line([[676, 560], [676, 352]], id), badge(676, 456, 16), label(692, 452, 'people in', 'start'), label(692, 466, 'mapped groups', 'start'));
  // What a dashed line means.
  b.push(`<line x1="840" y1="590" x2="872" y2="590" class="ln opt"/>`, text(880, 594, 'only with JWT', 'bs'), text(880, 609, 'or demo mode', 'bs'));
  return svg(1000, 668, 'Topology: developers reach the user portal through your HTTPS proxy and call AI Gateway directly; the user portal and the admin console call Strata Cloud Manager; your identity provider signs people in and feeds the Cloud Identity Engine, which syncs people into AI Gateway; AI Gateway calls LLM providers and MCP servers.', b.join(''));
}

/* ── 2. Sequence diagrams ── */
// lanes: [key, title, sub, acc]. steps: { from, to, say, opt } | { note, at } | { phase }.
function sequence(name, aria, lanes, steps) {
  const W = 1000, M = 16, gap = (W - 2 * M) / lanes.length, half = Math.min(gap / 2 - 8, 84);
  const cx = Object.fromEntries(lanes.map(([key], i) => [key, Math.round(M + gap * (i + 0.5))]));
  const id = `ah-${name}`, head = [marker(id)], body = [];
  lanes.forEach(([key, title, sub, acc]) => {
    const x = cx[key];
    head.push(`<rect x="${x - half}" y="16" width="${half * 2}" height="48" rx="8" class="b${acc ? ' acc' : ''}"/>`);
    head.push(text(x, 36, title, 'bt', 'middle'), text(x, 53, sub, 'bs', 'middle'));
    if (textWidth(title, 13) > half * 2 - 12) warn(`${name}: lane title "${title}" may not fit`);
  });
  let y = 76, n = 0;
  for (const s of steps) {
    if (s.phase) {
      y += 30;
      body.push(`<line x1="${M}" y1="${y + 8}" x2="${W - M}" y2="${y + 8}" class="rule"/>`, text(M + 4, y, s.phase, 'ph'));
      y += 6;
    } else if (s.note) {
      y += 30;
      const w = textWidth(s.note) + 20, x = cx[s.at];
      body.push(`<rect x="${x - w / 2}" y="${y - 15}" width="${w}" height="22" rx="6" class="note"/>`, text(x, y, s.note, 'bs', 'middle'));
    } else {
      y += 34;
      n += 1;
      const a = cx[s.from], z = cx[s.to], mid = (a + z) / 2, dir = Math.sign(z - a);
      const words = `${n}  ${s.say}`, w = textWidth(words);
      let lx = mid;
      if (lx - w / 2 < M) lx = M + w / 2;
      if (lx + w / 2 > W - M) lx = W - M - w / 2;
      if (w > Math.abs(z - a) + gap * 0.9) warn(`${name}: step ${n} "${s.say}" is wider than its arrow`);
      body.push(`<line x1="${a + dir * 4}" y1="${y}" x2="${z - dir * 4}" y2="${y}" class="ln${s.opt ? ' opt' : ''}" marker-end="url(#${id})"/>`);
      body.push(`<text x="${lx}" y="${y - 7}" class="lb" text-anchor="middle"><tspan class="num">${n}</tspan>  ${rich(s.say)}</text>`);
    }
  }
  y += 24;
  const lives = lanes.map(([key]) => `<line x1="${cx[key]}" y1="64" x2="${cx[key]}" y2="${y}" class="life"/>`);
  return svg(W, y + 8, aria, [...head, ...lives, ...body].join(''));
}

const L = {
  directory: ['directory', 'Your directory', 'Okta, Entra ID, AD'],
  cie: ['cie', 'Cloud Identity Engine', 'Palo Alto Networks'],
  scm: ['scm', 'Strata Cloud Manager', 'AI Gateway control plane'],
  console: ['console', 'Admin console', 'your computer', true],
  browser: ['browser', 'Browser', 'a person'],
  portal: ['portal', 'User portal', 'your infrastructure', true],
  idp: ['idp', 'Identity provider', 'your OIDC app'],
  store: ['store', 'Reveal store', 'volume or ConfigMap'],
  dp: ['dp', 'AI Gateway', 'data plane'],
  app: ['app', 'App or agent', 'your code'],
  llm: ['llm', 'LLM provider', 'model API'],
  mcp: ['mcp', 'MCP server', 'tools'],
};

const members = () => sequence('members',
  'Setup: with a Superuser, the admin console makes the user portal its own View Only account in IAM; then your directory feeds the Cloud Identity Engine; setup connects AI Gateway to that directory and maps groups to workspaces; AI Gateway then syncs the people in mapped groups as workspace members.',
  [L.directory, L.cie, L.scm, L.console], [
    { phase: 'The portal\'s account (Superuser)' },
    { from: 'console', to: 'scm', say: '`POST /iam/v1/service_accounts`: `ai-user-portal-…`', opt: true },
    { from: 'console', to: 'scm', say: '`POST /iam/v1/access_policies`: `view_only_admin`, tenant', opt: true },
    { note: 'waits until it signs in', at: 'console' },
    { phase: 'Your directory' },
    { from: 'directory', to: 'cie', say: 'users and groups, by its connector' },
    { phase: 'Setup reads the tenant' },
    { from: 'console', to: 'scm', say: '`GET /directory-sync`, `/status`, `/group-workspace-mappings`' },
    { from: 'console', to: 'cie', say: '`GET /cie/directory-sync/v1/domains`' },
    { phase: 'Setup connects it (Superuser)' },
    { from: 'console', to: 'scm', say: '`PUT /directory-sync`: one directory, never switched', opt: true },
    { from: 'console', to: 'scm', say: '`POST /group-workspace-mappings`', opt: true },
    { from: 'console', to: 'scm', say: '`POST /force-sync`', opt: true },
    { phase: 'AI Gateway syncs' },
    { from: 'cie', to: 'scm', say: 'people in the mapped groups' },
    { note: 'dp-members: id, email, workspace', at: 'scm' },
  ]);

const signin = () => sequence('signin',
  'Sign-in and reads: the user portal signs a person in with your identity provider, then reads Strata Cloud Manager with its View Only account and keeps only what belongs to that person.',
  [L.browser, L.portal, L.idp, L.scm], [
    { from: 'browser', to: 'portal', say: '`GET /auth/login`' },
    { from: 'portal', to: 'browser', say: 'redirect: code flow, PKCE, state, nonce' },
    { from: 'browser', to: 'idp', say: 'the person signs in' },
    { from: 'idp', to: 'browser', say: 'redirect to `/auth/callback` with a code' },
    { from: 'browser', to: 'portal', say: '`GET /auth/callback`' },
    { from: 'portal', to: 'idp', say: 'code, verifier, client secret' },
    { from: 'idp', to: 'portal', say: 'ID token: email, email_verified' },
    { from: 'portal', to: 'browser', say: 'signed session cookie, 8 hours' },
    { phase: 'Every page' },
    { from: 'browser', to: 'portal', say: '`GET /api/me`' },
    { from: 'portal', to: 'scm', say: 'client credentials: token for 15 minutes' },
    { from: 'portal', to: 'scm', say: '`GET /workspaces`' },
    { from: 'portal', to: 'scm', say: '`GET /dp-members?search=<email>`, each workspace' },
    { note: 'a member only where the email matches exactly', at: 'portal' },
    { from: 'browser', to: 'portal', say: '`GET /api/w/<id>/keys`, `/catalog`, `/overview`' },
    { from: 'portal', to: 'scm', say: '`GET` keys, models, MCP servers, logs' },
    { note: 'keeps this person\'s keys only, caches up to a minute', at: 'portal' },
    { from: 'portal', to: 'browser', say: 'the page\'s data' },
  ]);

const keys = () => sequence('keys',
  'A key reaches its owner: the admin console makes a key, seals its value to the user portal and stores it in the key description; the user portal opens it once for its owner.',
  [L.console, L.scm, L.store, L.portal, L.browser], [
    { phase: 'Admin console, key admin only' },
    { from: 'console', to: 'scm', say: '`POST /api-keys/user`, user ID from dp-members', opt: true },
    { from: 'scm', to: 'console', say: 'the full value, once', opt: true },
    { note: 'seal to the portal\'s delivery key', at: 'console' },
    { from: 'console', to: 'scm', say: '`PUT` description: `aiup1.…` sealed', opt: true },
    { phase: 'User portal, View Only' },
    { from: 'browser', to: 'portal', say: 'API keys page' },
    { from: 'portal', to: 'scm', say: '`GET /api-keys/user`' },
    { from: 'scm', to: 'portal', say: 'masked key, sealed description' },
    { from: 'browser', to: 'portal', say: '`POST …/keys/<id>/reveal`' },
    { from: 'portal', to: 'store', say: 'claim workspace/key/seal' },
    { from: 'store', to: 'portal', say: 'first time: yes' },
    { note: 'opens it with `KEY_DELIVERY_KEY`', at: 'portal' },
    { from: 'portal', to: 'browser', say: 'the key, shown once' },
  ]);

const jwt = () => sequence('jwt',
  'Tokens in place of keys: the admin console copies your identity provider\'s public signing keys into Strata Cloud Manager; the user portal gets a token for the signed-in person and asks AI Gateway whether it takes it.',
  [L.console, L.idp, L.scm, L.dp, L.portal, L.browser], [
    { phase: 'Admin console, key admin: trust the sign-in provider' },
    { from: 'console', to: 'idp', say: '`/.well-known/openid-configuration`, `jwks_uri`', opt: true },
    { from: 'idp', to: 'console', say: 'public signing keys', opt: true },
    { from: 'console', to: 'scm', say: '`PUT /auth-settings` static `jwks`, read back', opt: true },
    { from: 'scm', to: 'dp', say: 'the organisation\'s keys' },
    { phase: 'User portal: Get a token' },
    { from: 'browser', to: 'portal', say: '`GET /auth/token`' },
    { from: 'portal', to: 'idp', say: 'authorize, `prompt=none`, through the browser' },
    { from: 'idp', to: 'portal', say: 'code, then an access token' },
    { note: 'checks RS256, organisation_id, email_id, scope', at: 'portal' },
    { from: 'portal', to: 'dp', say: '`GET /models` with the token' },
    { from: 'dp', to: 'portal', say: '200, or the gateway\'s reason' },
    { from: 'portal', to: 'browser', say: 'the token, shown once' },
  ]);

const request = () => sequence('request',
  'A request through AI Gateway: an app calls the data plane with a key or a token; the data plane checks it, applies the workspace policies, calls the LLM provider or MCP server, and logs the call for the user portal to read.',
  [L.app, L.dp, L.llm, L.mcp, L.scm, L.portal], [
    { from: 'scm', to: 'dp', say: 'config and keys; self-hosted pulls every minute' },
    { phase: 'A model call' },
    { from: 'app', to: 'dp', say: '`POST …/chat/completions`, key or JWT' },
    { note: 'checks the key or token, picks the workspace', at: 'dp' },
    { note: 'applies policies, guardrails, limits', at: 'dp' },
    { from: 'dp', to: 'llm', say: 'with the workspace\'s provider credentials' },
    { from: 'llm', to: 'dp', say: 'completion' },
    { from: 'dp', to: 'app', say: 'response' },
    { phase: 'A tool call' },
    { from: 'app', to: 'dp', say: 'MCP request to the gateway\'s MCP URL' },
    { from: 'dp', to: 'mcp', say: 'with the server\'s own auth' },
    { from: 'mcp', to: 'dp', say: 'result' },
    { from: 'dp', to: 'app', say: 'result' },
    { phase: 'Usage' },
    { from: 'dp', to: 'scm', say: 'request log: user, key, model, tokens' },
    { from: 'portal', to: 'scm', say: '`GET /logs` for Overview' },
  ]);

/* ── 3. Admin console and user portal ── */
function portals() {
  const id = 'ah-portals', b = [marker(id)];
  b.push(zone(16, 16, 248, 488, 'Your computer'));
  b.push(zone(736, 16, 248, 488, 'Your infrastructure'));
  b.push(box(32, 48, 216, 440, 'Admin console', ['`ai-user-portal admin`', '`127.0.0.1:4100`, one-time link', '`config.json`: setup, secrets', 'Superuser, the key admin,', 'or a View Only account', 'makes `KEY_DELIVERY_KEY`'], { acc: true }));
  b.push(box(752, 48, 216, 440, 'User portal', ['`ai-user-portal`', 'port `3000`, behind your HTTPS', 'its own View Only account', 'opens with `KEY_DELIVERY_KEY`', 'reveal store, session cookies'], { acc: true }));
  // 1. Deploy files: one way, carried by the admin.
  b.push(box(392, 72, 216, 80, 'Deploy files', ['`portal.env`, `portal.yaml`, `.service`', 'the portal account, OIDC secret,', '`SESSION_SECRET`, `KEY_DELIVERY_KEY`']));
  b.push(line([[248, 112], [392, 112]], id), label(320, 104, 'Deploy page writes'));
  b.push(line([[608, 112], [752, 112]], id), label(680, 104, 'you apply'), label(680, 128, 'Docker, k8s, systemd'));
  // 2. Strata Cloud Manager: written by one, read by the other.
  b.push(box(392, 196, 216, 112, 'Strata Cloud Manager', ['IAM: the portal\'s account', 'keys: masked value, and a', 'description holding it, sealed', 'auth-settings: signing keys', 'workspaces, dp-members']));
  b.push(line([[248, 236], [392, 236]], id), label(320, 228, 'Superuser makes:'), label(320, 252, 'account, keys, JWT'));
  b.push(line([[752, 236], [608, 236]], id), label(680, 228, 'reads, View Only'), label(680, 252, 'GET only'));
  // 3. Checks: the console asks the deployed portal, never the other way.
  b.push(line([[248, 368], [752, 368]], id), label(500, 360, 'Check your deployment, over HTTPS'));
  b.push(label(500, 386, '`GET /healthz`: version, phase, delivery key fingerprint'), label(500, 404, '`GET /auth/login`: redirects to your provider'));
  // 4. The identity provider both of them use.
  b.push(box(392, 436, 216, 48, 'Identity provider', ['your OIDC app, or demo Keycloak']));
  b.push(line([[248, 460], [392, 460]], id), label(320, 452, 'checks issuer, JWKS'));
  b.push(line([[752, 460], [608, 460]], id), label(680, 452, 'sign-in, tokens'));
  return svg(1000, 520, 'The admin console and the user portal share no connection at run time except the console\'s checks: the console makes the portal\'s View Only account, writes deploy files that you apply, writes keys and signing keys into Strata Cloud Manager that the portal reads, and both use your identity provider.', b.join(''));
}

/* ── Write them into the page ── */
const DIAGRAMS = { topology, members, signin, keys, jwt, request, portals };
let html = readFileSync(PAGE, 'utf8');
for (const [name, draw] of Object.entries(DIAGRAMS)) {
  const re = new RegExp(`(<!-- diagram:${name} -->)[\\s\\S]*?(<!-- /diagram:${name} -->)`);
  if (!re.test(html)) { console.error(`docs/architecture.html has no markers for ${name}`); process.exit(1); }
  html = html.replace(re, (_, open, close) => `${open}\n${draw()}\n${close}`);
}
writeFileSync(PAGE, html);
console.log(`Drew ${Object.keys(DIAGRAMS).length} diagrams into docs/architecture.html.`);
