// Checks the GitHub Pages site in docs/ before it deploys:
// the pages are well formed, every local link and #anchor resolves, every anchor the apps link to exists,
// the top bar holds only Docs, Changelog and the GitHub mark, the homepage stays short, the redirect stubs for old
// links work, the installer is in place, the docs cover every setting the user portal reads, and the text
// follows the writing rules.
// Run: node .github/scripts/check-pages.mjs
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const docs = join(root, 'docs');
const errors = [];
const fail = (file, msg) => errors.push(`${file}: ${msg}`);
const read = f => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');

const INSTALL_CMD = 'curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh';
const REPO = 'https://github.com/PaloAltoNetworks/ai-user-portal';

// The admin console links to these anchors, so each page must define them and list them in its sidebar.
const ANCHORS = {
  'install.html': ['install', 'service-account', 'tenant', 'gateway', 'sso', 'people', 'key-admin', 'service-keys', 'jwt', 'demo', 'update', 'troubleshooting'],
  'deploy.html': ['hosted', 'docker', 'kubernetes', 'linux', 'check', 'scale', 'reference'],
  'architecture.html': ['topology', 'data-flow', 'portals'],
};
const PAGES = ['index.html', ...Object.keys(ANCHORS), 'changelog.html'];
// Earlier releases link to these pages; they redirect and stay out of every nav.
const STUBS = { 'setup.html': 'install.html', 'scale.html': 'deploy.html' };
const ALL = [...PAGES, ...Object.keys(STUBS)];

const html = {};
for (const p of ALL) {
  if (!existsSync(join(docs, p))) { fail(p, 'page is missing'); continue; }
  html[p] = readFileSync(join(docs, p), 'utf8');
}
for (const f of ['styles.css', 'site.js', '.nojekyll', 'install.sh', 'favicon.svg', 'icon.svg', 'changelog.json']) if (!existsSync(join(docs, f))) fail(f, 'file is missing');
const ids = Object.fromEntries(Object.entries(html).map(([p, s]) => [p, new Set([...s.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]))]));
if (existsSync(join(docs, 'changelog.json'))) {
  try {
    const data = JSON.parse(readFileSync(join(docs, 'changelog.json'), 'utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.entries) || !data.entries.length) {
      fail('changelog.json', 'must contain a non-empty entries array');
    } else {
      for (const e of data.entries) {
        const anchor = typeof e.url === 'string' && e.url.includes('#') ? e.url.split('#')[1] : '';
        if (!anchor || !ids['changelog.html']?.has(anchor)) fail('changelog.json', `entry ${e.version} url anchor #${anchor} does not exist in changelog.html`);
      }
    }
  } catch (err) {
    fail('changelog.json', `invalid JSON: ${err.message}`);
  }
}
const resolves = (from, url) => {
  const [path, hash] = url.split('#');
  const target = path || from;
  if (path && !existsSync(join(docs, path))) return 'points to a missing file';
  if (hash && target.endsWith('.html') && !ids[target]?.has(hash)) return 'points to a missing anchor';
  return '';
};
const visible = s => s.replace(/<(script|style|pre|code|svg)[\s\S]*?<\/\1>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&[a-z]+;|&#\d+;/g, ' ').replace(/\s+/g, ' ').trim();
const words = s => visible(s).split(' ').filter(Boolean).length;

for (const [p, s] of Object.entries(html)) {
  if (!s.startsWith('<!DOCTYPE html>')) fail(p, 'does not start with <!DOCTYPE html>');
  if (!/<html lang="en">/.test(s)) fail(p, 'missing <html lang="en">');
  if (!/<meta name="viewport"/.test(s)) fail(p, 'missing viewport meta');
  if (!/<title>[^<]+<\/title>/.test(s)) fail(p, 'missing <title>');
  if (!/<meta name="description" content="[^"]+">/.test(s)) fail(p, 'missing description meta');
  const h1 = (s.match(/<h1[\s>]/g) || []).length;
  if (h1 !== 1) fail(p, `has ${h1} <h1> elements, want 1`);
  if (!/<\/html>\s*$/.test(s)) fail(p, 'does not end with </html>');
  if (/<script\s[^>]*src="https?:/.test(s)) fail(p, 'loads an external script');

  const all = [...s.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  for (const d of new Set(all.filter((x, i) => all.indexOf(x) !== i))) fail(p, `duplicate id "${d}"`);

  for (const [, attr, url] of s.matchAll(/\s(href|src)="([^"]+)"/g)) {
    if (/^(https?:|mailto:|data:)/.test(url)) continue;
    const why = resolves(p, url);
    if (why) fail(p, `${attr}="${url}" ${why}`);
  }
  for (const [, url] of s.matchAll(/href="(http:\/\/[^"]+)"/g)) if (!url.startsWith('http://localhost')) fail(p, `insecure link ${url}`);

  // Design rules: no eyebrow labels, the product's names, no em dashes.
  if (/class="[^"]*(kicker|eyebrow)/i.test(s)) fail(p, 'has an eyebrow or kicker element');
  if (/developer portal/i.test(s)) fail(p, 'says "developer portal"; the apps are the admin console and the user portal');
  if (/wizard/i.test(s)) fail(p, 'says "wizard"; the console\'s first run is "Setup"');
  if (s.includes('—')) fail(p, 'contains an em dash');
  if (s.includes('ADMIN_GROUPS')) fail(p, 'mentions ADMIN_GROUPS, which the user portal does not read');
}

// The top bar on every page: the brand, then exactly "Docs", "Changelog" and an icon-only GitHub link.
for (const p of PAGES) {
  const s = html[p];
  if (!s) continue;
  if (!/<a class="brand" href="index.html">/.test(s)) fail(p, 'top bar brand does not link index.html');
  const nav = s.match(/<nav class="nav" aria-label="Main">([\s\S]*?)<\/nav>/)?.[1];
  if (!nav) { fail(p, 'has no top nav (<nav class="nav" aria-label="Main">)'); continue; }
  const links = [...nav.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, inner]) => ({ attrs, inner }));
  if (links.length !== 3) fail(p, `top nav has ${links.length} links, want 3 (Docs, Changelog and GitHub)`);
  const [docsLink, logLink, gh] = links;
  if (!logLink || !/href="changelog.html"/.test(logLink.attrs) || visible(logLink.inner) !== 'Changelog') fail(p, 'second top nav link must be "Changelog" to changelog.html');
  if (!docsLink || !/href="install.html"/.test(docsLink.attrs) || visible(docsLink.inner) !== 'Docs') fail(p, 'first top nav link must be "Docs" to install.html');
  if (!gh || !gh.attrs.includes(`href="${REPO}"`) || !/aria-label="GitHub"/.test(gh.attrs)) fail(p, 'third top nav link must go to GitHub with aria-label="GitHub"');
  else if (visible(gh.inner) || !/<svg/.test(gh.inner)) fail(p, 'the GitHub link must be the mark alone, with no visible text');
  if (/href="(setup|scale)\.html/.test(s)) fail(p, 'links a redirect stub; link install.html or deploy.html');
}

// Doc pages: the sidebar lists both pages and every anchor.
for (const [p, list] of Object.entries(ANCHORS)) {
  const s = html[p];
  if (!s) continue;
  const side = s.match(/<nav class="side"[\s\S]*?<\/nav>/)?.[0];
  if (!side) { fail(p, 'has no sidebar (<nav class="side">)'); continue; }
  if (!side.includes(`href="${p}" aria-current="page"`)) fail(p, 'sidebar does not mark this page as current');
  for (const [q, qa] of Object.entries(ANCHORS)) {
    if (!side.includes(`href="${q}"`)) fail(p, `sidebar does not link ${q}`);
    for (const a of qa) {
      if (!side.includes(`href="${q === p ? '' : q}#${a}"`)) fail(p, `sidebar does not link ${q}#${a}`);
    }
  }
  for (const a of list) if (!ids[p]?.has(a)) fail(p, `missing anchor #${a}`);
}

// The install command: the centre of the homepage and the first thing on install.html.
for (const p of ['index.html', 'install.html']) {
  const s = html[p] || '';
  if (!s.includes(`data-copy="${INSTALL_CMD}"`)) fail(p, 'does not show the install command with a Copy button');
}
{
  const s = html['install.html'] || '';
  const main = s.split('<main')[1] || '';
  if (main.indexOf('class="cmd"') < 0 || main.indexOf('class="cmd"') > main.indexOf('<h2')) fail('install.html', 'the install command must come before the first section');
  if ((html['index.html'] || '').split('<section class="hero"')[1]?.split('</section>')[0]?.includes('class="cmd"') !== true) fail('index.html', 'the install command must be in the hero');
}

// The homepage stays short: one line under the name, at most four tiles of one short sentence, no implementation detail.
{
  const s = html['index.html'] || '';
  const lede = s.match(/<p class="lede">([\s\S]*?)<\/p>/)?.[1];
  if (!lede) fail('index.html', 'has no hero line (<p class="lede">)');
  else if (words(lede) > 15) fail('index.html', `hero line has ${words(lede)} words, want at most 15`);
  const tiles = [...s.matchAll(/<section class="tile[^"]*">([\s\S]*?)<\/section>/g)].map(m => m[1]);
  if (tiles.length > 4) fail('index.html', `has ${tiles.length} tiles, want at most 4`);
  for (const t of tiles) {
    const ps = [...t.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => m[1]);
    if (ps.length > 1) fail('index.html', 'a tile has more than one sentence');
    if (ps[0] && words(ps[0]) > 14) fail('index.html', `tile text "${visible(ps[0])}" is over 14 words`);
    if (/<a\s/.test(t)) fail('index.html', 'a tile has a link');
  }
  const text = visible(s);
  for (const detail of ['SHA256SUMS', '127.0.0.1', 'localhost', ':4100', ':3000', '~/', '.json', '.yaml', 'AIUP_', 'checksum']) {
    if (text.includes(detail)) fail('index.html', `shows implementation detail "${detail}"`);
  }
}

// Redirect stubs: each maps old anchors to anchors that exist.
for (const [p, to] of Object.entries(STUBS)) {
  const s = html[p];
  if (!s) continue;
  if (!s.includes(`location.replace('${to}'`)) fail(p, `does not redirect to ${to}`);
  if (!/<noscript>[\s\S]*<\/noscript>/.test(s) || !s.includes(`<a href="${to}`)) fail(p, `needs a noscript fallback and a link to ${to}`);
  const map = s.match(/var map = \{([^}]*)\}/)?.[1];
  if (!map) { fail(p, 'has no anchor map'); continue; }
  for (const [, from, a] of map.matchAll(/'([\w-]+)':\s*'([\w-]+)'/g)) if (!ids[to]?.has(a)) fail(p, `maps #${from} to ${to}#${a}, which does not exist`);
}
// Old anchors on pages that kept their name are mapped in site.js.
{
  const js = read('docs/site.js');
  const legacy = js.match(/const LEGACY = \{([\s\S]*?)\n {2}\};/)?.[1];
  if (!legacy) fail('site.js', 'has no LEGACY map of old anchors');
  else for (const [, page, body] of legacy.matchAll(/'([\w-]+\.html)':\s*\{([^}]*)\}/g)) {
    for (const [, from, to] of body.matchAll(/'?([\w-]+)'?:\s*'([\w.#-]+)'/g)) {
      const why = resolves(page, to.includes('.html') ? to : `#${to}`);
      if (why) fail('site.js', `maps ${page}#${from} to ${to}, which ${why}`);
    }
  }
}

// The installer: POSIX sh, strict mode, verified download, then the admin console.
const sh = read('docs/install.sh');
if (sh) {
  if (!sh.startsWith('#!/bin/sh\n')) fail('install.sh', 'does not start with #!/bin/sh');
  if (!/^set -eu$/m.test(sh)) fail('install.sh', 'does not run with set -eu');
  if (!sh.includes(REPO)) fail('install.sh', 'does not download from the GitHub releases');
  if (!sh.includes('SHA256SUMS')) fail('install.sh', 'does not verify SHA256SUMS');
  if (!/^cmd=admin$/m.test(sh) || !/exec "\$bin" "\$cmd" "\$@"/.test(sh)) fail('install.sh', 'does not exec the admin console, or up, with the arguments');
  if (/[^\x00-\x7F]/.test(sh.replace(/^#.*$/gm, ''))) fail('install.sh', 'prints non-ASCII characters');
}

// The docs cover every setting the user portal refuses to start without, plus the ones the admin console
// writes, in deploy.html#reference.
const source = ['src/portal/server.js', 'src/shared/gateway.js', 'src/console/config.js'].map(read).join('\n');
const startup = source.match(/for \(const v of \[([^\]]+)\]\) if \(!env\[v\]\)/)?.[1].match(/[A-Z_]+/g) || [];
if (startup.length < 4) fail('src/portal/server.js', 'could not find the required settings check; update this check');
const written = ['SESSION_SECRET', 'PUBLIC_URL', 'PORTAL_NAME', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'USER_DIRECTORY', 'SERVICE_KEY_METADATA', 'SERVICE_KEY_OWNERS', 'JWT_AUTH', 'JWT_SCOPES', 'DECISIONS_ENABLED', 'DECISIONS_MODEL', 'DECISIONS_API_KEY'];
const mustDocument = [...new Set([...startup, ...written])];
const reference = (html['deploy.html'] || '').split('id="reference"')[1]?.split('</main>')[0] || '';
for (const v of mustDocument) {
  if (!source.includes(v)) fail('src/portal/server.js', `${v} is no longer read; update this check`);
  if (!reference.includes(v)) fail('deploy.html', `#reference does not document ${v}`);
}
for (const [, v] of read('src/portal/server.js').matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) {
  if (!['ADMIN_GROUPS', 'ADMIN_CONSOLE_NAME', 'ADMIN_CONSOLE_URL'].includes(v) && !reference.includes(v)) fail('deploy.html', `#reference does not document ${v}, which server.js reads`);
}

// Writing rules for every word a reader sees: no exclamation marks or filler words.
const BANNED = ['seamless', 'seamlessly', 'effortless', 'effortlessly', 'powerful', 'robust', 'unlock', 'empower', 'leverage',
  'delve', 'streamline', 'simply', 'just', 'easily', 'comprehensive', 'cutting-edge', 'game-changer', 'in just a few clicks',
  'in a few clicks', 'under the hood', 'out of the box', 'best-in-class', 'single pane of glass'];
for (const [p, s] of [...Object.entries(html), ['install.sh', sh.replace(/^#.*$/gm, '')]]) {
  const text = p.endsWith('.html') ? visible(s) : s;
  if (p.endsWith('.html') && text.includes('!')) fail(p, 'contains an exclamation mark');
  if (p === 'install.sh' && text.includes('—')) fail(p, 'contains an em dash');
  for (const w of BANNED) if (new RegExp(`\\b${w}\\b`, 'i').test(text)) fail(p, `uses "${w}"`);
}

if (errors.length) {
  console.error(`Pages check failed (${errors.length}):\n` + errors.map(e => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log(`Pages check passed: ${PAGES.length} pages, ${Object.keys(STUBS).length} redirects, ${Object.values(ANCHORS).flat().length} anchors, ${mustDocument.length} settings.`);
