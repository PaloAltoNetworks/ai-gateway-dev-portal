// Draws the architecture diagrams in docs/architecture.html: inline SVG styled by docs/styles.css (.diagram), so
// they follow the site's light and dark tokens. Each diagram replaces the text between its markers:
//   <!-- diagram:NAME --> ... <!-- /diagram:NAME -->
// Run after changing a diagram here: node dev/diagrams.js   (it warns when a label may not fit)
//
// The system: an 800-wide canvas that renders close to 1:1 in the docs column, so 13px text reads at 13px.
// Boxes carry a title and at most one short line. Arrows carry one to three words. Only the two apps are blue.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PAGE = fileURLToPath(new URL('../docs/architecture.html', import.meta.url));
const warn = msg => console.warn(`warning: ${msg}`);

const W = 800, M = 32;
const TW = 7.2, SW = 6.5;   // rough widths of a 14px semibold and a 13px regular character

/* ── Shapes ── */
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const text = (x, y, s, cls, anchor = 'middle') => `<text x="${x}" y="${y}" class="${cls}"${anchor === 'start' ? '' : ` text-anchor="${anchor}"`}>${esc(s)}</text>`;
const marker = id => `<defs><marker id="${id}" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="ah"/></marker></defs>`;
const svg = (w, h, aria, body) => `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(aria)}">${body}</svg>`;

function box(x, y, w, h, title, sub, { acc = false } = {}) {
  if (title.length * TW > w - 16) warn(`box title "${title}" may not fit (${w})`);
  if (sub && sub.length * SW > w - 16) warn(`box line "${sub}" may not fit (${w})`);
  const cx = x + w / 2, mid = y + h / 2;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" class="b${acc ? ' acc' : ''}"/>`
    + (sub ? text(cx, mid - 4, title, 'bt') + text(cx, mid + 14, sub, 'bs') : text(cx, mid + 5, title, 'bt'));
}

// points run from the side that starts; the head stops 4 short of the box it points at.
function arrow(points, id, { label, at, anchor = 'middle', opt = false } = {}) {
  const pts = points.map(p => [...p]);
  const [a, b] = pts.slice(-2), len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  b[0] -= (b[0] - a[0]) / len * 4; b[1] -= (b[1] - a[1]) / len * 4;
  let out = `<polyline points="${pts.map(p => p.join(',')).join(' ')}" class="ln${opt ? ' opt' : ''}" marker-end="url(#${id})"/>`;
  if (label) {
    if (label.split(' ').length > 3) warn(`arrow label "${label}" has more than three words`);
    let pos = at;
    if (!pos) {
      const i = points.findIndex((p, k) => k > 0 && p[1] === points[k - 1][1]);
      const [p, q] = [points[i - 1], points[i]];
      if (label.length * SW > Math.abs(q[0] - p[0]) - 8) warn(`arrow label "${label}" is longer than its arrow`);
      pos = [(p[0] + q[0]) / 2, p[1] - 10];
    }
    out += text(pos[0], pos[1], label, 'lb', anchor);
  }
  return out;
}

/* ── 1. Where it runs ── */
const COL = [32, 308, 584], CW = 184, ROW = r => 32 + 104 * r;
function topology() {
  const id = 'ah-topology', b = [marker(id)];
  b.push(box(COL[0], ROW(0), CW, 56, 'Apps and agents', 'your code'));
  b.push(box(COL[1], ROW(0), CW, 56, 'AI Gateway', 'data plane'));
  b.push(box(COL[2], ROW(0), CW, 56, 'Models and tools', 'LLMs, MCP servers'));
  b.push(box(COL[0], ROW(1), CW, 56, 'Browser', 'people'));
  b.push(box(COL[1], ROW(1), CW, 56, 'User portal', 'your infrastructure', { acc: true }));
  b.push(box(COL[2], ROW(1), CW, 160, 'Strata Cloud Manager', 'AI Gateway control plane'));
  b.push(box(COL[0], ROW(2), CW, 56, 'Identity provider', 'sign-in, directory'));
  b.push(box(COL[1], ROW(2), CW, 56, 'Admin console', 'your computer', { acc: true }));
  b.push(box(COL[2], ROW(3), CW, 56, 'Cloud Identity Engine', 'Palo Alto Networks'));
  b.push(arrow([[216, 60], [308, 60]], id, { label: 'key or token', at: [262, 50] }));
  b.push(arrow([[492, 60], [584, 60]], id, { label: 'calls', at: [538, 50] }));
  b.push(arrow([[216, 164], [308, 164]], id, { label: 'HTTPS', at: [262, 154] }));
  b.push(arrow([[492, 164], [584, 164]], id, { label: 'reads', at: [538, 154] }));
  b.push(arrow([[492, 268], [584, 268]], id, { label: 'sets up', at: [538, 258] }));
  b.push(arrow([[100, 192], [100, 240]], id, { label: 'signs in', at: [110, 220], anchor: 'start' }));
  b.push(arrow([[308, 180], [262, 180], [262, 268], [216, 268]], id, { label: 'ID token', at: [252, 228], anchor: 'end' }));
  b.push(arrow([[124, 296], [124, 372], [584, 372]], id, { label: 'directory sync', at: [400, 362] }));
  b.push(arrow([[676, 344], [676, 296]], id, { label: 'members', at: [686, 324], anchor: 'start' }));
  return svg(W, 432, 'Where it runs: apps and agents call AI Gateway directly, and AI Gateway calls models and tools. Browsers reach the user portal over HTTPS and sign in with your identity provider, from which the user portal gets ID tokens. The user portal reads Strata Cloud Manager and the admin console sets it up. Your directory syncs through Cloud Identity Engine, which makes workspace members in Strata Cloud Manager.', b.join(''));
}

/* ── 2. The two apps ── */
function portals() {
  const id = 'ah-portals', b = [marker(id)];
  b.push(box(32, 32, 160, 264, 'Admin console', 'your computer', { acc: true }));
  b.push(box(308, 32, 184, 56, 'Deploy files', 'env, YAML, systemd'));
  b.push(box(308, 136, 184, 56, 'Strata Cloud Manager', 'AI Gateway control plane'));
  b.push(box(308, 240, 184, 56, 'Identity provider', 'your OIDC app'));
  b.push(box(608, 32, 160, 264, 'User portal', 'your infrastructure', { acc: true }));
  b.push(arrow([[192, 60], [308, 60]], id, { label: 'writes', at: [250, 50] }));
  b.push(arrow([[492, 60], [608, 60]], id, { label: 'you apply', at: [550, 50] }));
  b.push(arrow([[192, 164], [308, 164]], id, { label: 'account, keys', at: [250, 154] }));
  b.push(arrow([[608, 164], [492, 164]], id, { label: 'reads', at: [550, 154] }));
  b.push(arrow([[192, 268], [308, 268]], id, { label: 'checks', at: [250, 258] }));
  b.push(arrow([[608, 268], [492, 268]], id, { label: 'signs in', at: [550, 258] }));
  b.push(arrow([[112, 296], [112, 332], [688, 332], [688, 296]], id, { label: 'deploy check', at: [400, 322], opt: true }));
  return svg(W, 364, 'The two apps: the admin console writes the deploy files that you apply to the user portal, makes the portal\'s account and keys in Strata Cloud Manager, which the portal reads, and checks your identity provider, which signs people in to the portal. The only direct call is the console\'s read-only deploy check.', b.join(''));
}

/* ── 3. Flows, as short sequences ── */
// lanes: [key, title, sub, acc]. steps: { from, to, say, opt }.
function sequence(name, aria, lanes, steps) {
  const laneW = (W - 2 * M) / lanes.length, bw = Math.min(laneW - 12, 184);
  const cx = Object.fromEntries(lanes.map(([key], i) => [key, M + laneW * (i + 0.5)]));
  const id = `ah-${name}`, head = [marker(id)], body = [];
  const yOf = i => 136 + 48 * i, yLast = yOf(steps.length - 1);
  lanes.forEach(([key, title, sub, acc]) => head.push(box(cx[key] - bw / 2, 32, bw, 56, title, sub, { acc })));
  const lives = lanes.map(([key]) => `<line x1="${cx[key]}" y1="88" x2="${cx[key]}" y2="${yLast + 24}" class="life"/>`);
  steps.forEach((s, i) => {
    const y = yOf(i), a = cx[s.from], z = cx[s.to], dir = Math.sign(z - a);
    if (s.say.split(' ').length > 3) warn(`${name}: step ${i + 1} "${s.say}" has more than three words`);
    const pair = 26 + s.say.length * SW;
    if (pair > Math.abs(z - a) - 8) warn(`${name}: step ${i + 1} "${s.say}" is wider than its arrow`);
    const left = (a + z) / 2 - pair / 2;
    body.push(`<line x1="${a + dir * 4}" y1="${y}" x2="${z - dir * 4}" y2="${y}" class="ln${s.opt ? ' opt' : ''}" marker-end="url(#${id})"/>`);
    body.push(`<circle cx="${left + 10}" cy="${y - 14}" r="10" class="sc"/>`, text(left + 10, y - 10, i + 1, 'sn'), text(left + 26, y - 10, s.say, 'lb', 'start'));
  });
  return svg(W, yLast + 56, aria, [...head, ...lives, ...body].join(''));
}

const LANE = {
  idp: ['idp', 'Identity provider', 'sign-in, directory'],
  idpApp: ['idp', 'Identity provider', 'your OIDC app'],
  cie: ['cie', 'Cloud Identity Engine', 'Palo Alto Networks'],
  scm: ['scm', 'Strata Cloud Manager', 'AI Gateway control plane'],
  portal: ['portal', 'User portal', 'your infrastructure', true],
  console: ['console', 'Admin console', 'your computer', true],
  person: ['person', 'Person', 'the key\'s owner'],
  gw: ['gw', 'AI Gateway', 'settings, data plane'],
};

const people = () => sequence('people',
  'Who sees what: your identity provider syncs users and groups to Cloud Identity Engine, which makes the people in mapped groups workspace members in Strata Cloud Manager. At sign-in the user portal gets a verified email, finds that member in Strata Cloud Manager, and reads the keys and logs it shows them.',
  [LANE.idp, LANE.cie, LANE.scm, LANE.portal], [
    { from: 'idp', to: 'cie', say: 'users and groups' },
    { from: 'cie', to: 'scm', say: 'members' },
    { from: 'idp', to: 'portal', say: 'verified email' },
    { from: 'portal', to: 'scm', say: 'member by email' },
    { from: 'scm', to: 'portal', say: 'keys, logs' },
  ]);

const keys = () => sequence('keys',
  'Key delivery: the admin console makes a key in Strata Cloud Manager, receives its value once, and stores a copy sealed to the user portal. The user portal reads the keys; when the owner clicks Show key, it opens the sealed copy and shows the key once.',
  [LANE.console, LANE.scm, LANE.portal, LANE.person], [
    { from: 'console', to: 'scm', say: 'make key' },
    { from: 'scm', to: 'console', say: 'value, once' },
    { from: 'console', to: 'scm', say: 'sealed copy' },
    { from: 'portal', to: 'scm', say: 'read keys' },
    { from: 'person', to: 'portal', say: 'Show key' },
    { from: 'portal', to: 'person', say: 'the key, once' },
  ]);

const tokens = () => sequence('tokens',
  'Tokens: when AI Gateway does not trust your provider yet, the admin console reads the provider\'s public signing keys and adds them to AI Gateway\'s settings. The user portal gets a person\'s token from your provider and tests it against AI Gateway.',
  [LANE.console, LANE.idpApp, LANE.gw, LANE.portal], [
    { from: 'console', to: 'idp', say: 'public keys', opt: true },
    { from: 'console', to: 'gw', say: 'trust keys', opt: true },
    { from: 'portal', to: 'idp', say: 'get token' },
    { from: 'portal', to: 'gw', say: 'test token' },
  ]);

/* ── Write them into the page ── */
const DIAGRAMS = { topology, portals, people, keys, tokens };
let html = readFileSync(PAGE, 'utf8');
for (const [name, draw] of Object.entries(DIAGRAMS)) {
  const re = new RegExp(`(<!-- diagram:${name} -->)[\\s\\S]*?(<!-- /diagram:${name} -->)`);
  if (!re.test(html)) { console.error(`docs/architecture.html has no markers for ${name}`); process.exit(1); }
  html = html.replace(re, (_, open, close) => `${open}\n${draw()}\n${close}`);
}
writeFileSync(PAGE, html);
console.log(`Drew ${Object.keys(DIAGRAMS).length} diagrams into docs/architecture.html.`);
