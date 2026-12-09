// Checks the GitHub Pages site in docs/ before it deploys:
// every page is well formed, every local link and #anchor resolves, every anchor the apps link to
// exists, the installer is in place, the docs cover the settings the developer portal reads, and the
// text follows the writing rules (no em dashes, no filler words).
// Run: node .github/scripts/check-pages.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const docs = join(root, 'docs');
const errors = [];
const fail = (file, msg) => errors.push(`${file}: ${msg}`);
const read = f => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');

const INSTALL_CMD = 'curl -fsSL https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.sh | sh';

// The admin console and the setup wizard link to these anchors, so each page must define them.
const ANCHORS = {
  'install.html': ['run', 'what-it-does', 'config', 'update', 'uninstall', 'manual', 'troubleshooting'],
  'setup.html': ['service-account', 'gateway', 'sso', 'access', 'people', 'finish'],
  'deploy.html': ['docker', 'kubernetes', 'linux', 'try-locally', 'check', 'tls', 'reference', 'update'],
  'scale.html': ['how', 'replicas', 'autoscale', 'availability', 'limits', 'secrets', 'monitoring'],
};
const NAV = ['install.html', 'setup.html', 'deploy.html', 'scale.html', 'https://github.com/PaloAltoNetworks/ai-gateway-dev-portal'];

const pages = readdirSync(docs).filter(f => f.endsWith('.html')).sort();
const html = Object.fromEntries(pages.map(p => [p, readFileSync(join(docs, p), 'utf8')]));
const ids = Object.fromEntries(pages.map(p => [p, new Set([...html[p].matchAll(/\sid="([^"]+)"/g)].map(m => m[1]))]));

for (const p of ['index.html', ...Object.keys(ANCHORS)]) if (!pages.includes(p)) fail(p, 'page is missing');
for (const f of ['styles.css', 'site.js', '.nojekyll', 'install.sh']) if (!existsSync(join(docs, f))) fail(f, 'file is missing');

for (const p of pages) {
  const s = html[p];
  if (!s.startsWith('<!DOCTYPE html>')) fail(p, 'does not start with <!DOCTYPE html>');
  if (!/<html lang="en">/.test(s)) fail(p, 'missing <html lang="en">');
  if (!/<meta name="viewport"/.test(s)) fail(p, 'missing viewport meta');
  if (!/<title>[^<]+<\/title>/.test(s)) fail(p, 'missing <title>');
  if (!/<meta name="description" content="[^"]+">/.test(s)) fail(p, 'missing description meta');
  const h1 = (s.match(/<h1[\s>]/g) || []).length;
  if (h1 !== 1) fail(p, `has ${h1} <h1> elements, want 1`);
  if (!/<\/html>\s*$/.test(s)) fail(p, 'does not end with </html>');
  if (/<script\s[^>]*src="https?:/.test(s)) fail(p, 'loads an external script');

  // Duplicate ids break anchors.
  const all = [...s.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  for (const d of new Set(all.filter((x, i) => all.indexOf(x) !== i))) fail(p, `duplicate id "${d}"`);

  // The top nav links every page and GitHub (the brand links home); a doc page marks itself as current.
  const nav = s.match(/<nav class="topnav"[\s\S]*?<\/nav>/)?.[0] || '';
  for (const href of NAV) if (!nav.includes(`href="${href}"`)) fail(p, `top nav does not link ${href}`);
  if (ANCHORS[p] && !nav.includes(`href="${p}" aria-current="page"`)) fail(p, 'top nav does not mark this page as current');

  // Doc pages have an in-page nav that lists every anchor the apps link to.
  if (ANCHORS[p]) {
    const toc = s.match(/<nav class="toc"[\s\S]*?<\/nav>/)?.[0];
    if (!toc) fail(p, 'has no in-page nav (<nav class="toc">)');
    for (const a of ANCHORS[p]) {
      if (!ids[p].has(a)) fail(p, `missing anchor #${a}`);
      if (toc && !toc.includes(`href="#${a}"`)) fail(p, `in-page nav does not link #${a}`);
    }
  }

  for (const [, attr, url] of s.matchAll(/\s(href|src)="([^"]+)"/g)) {
    if (/^(https?:|mailto:|data:)/.test(url)) continue;
    const [path, hash] = url.split('#');
    const target = path || p;
    if (path && !existsSync(join(docs, path))) { fail(p, `${attr}="${url}" points to a missing file`); continue; }
    if (hash && target.endsWith('.html') && !ids[target]?.has(hash)) fail(p, `${attr}="${url}" points to a missing anchor`);
  }
  for (const [, url] of s.matchAll(/href="(http:\/\/[^"]+)"/g)) {
    if (!url.startsWith('http://localhost')) fail(p, `insecure link ${url}`);
  }
  // The admin portal moved out of the developer portal; its settings must not come back into the docs.
  if (s.includes('ADMIN_GROUPS')) fail(p, 'mentions ADMIN_GROUPS, which the developer portal no longer reads');
}

// The landing page and the install guide show the one install command, exactly.
for (const p of ['index.html', 'install.html']) if (html[p] && !html[p].includes(INSTALL_CMD)) fail(p, 'does not show the install command');

// The installer: POSIX sh, strict mode, verified download, then the admin console.
const sh = read('docs/install.sh');
if (sh) {
  if (!sh.startsWith('#!/bin/sh\n')) fail('install.sh', 'does not start with #!/bin/sh');
  if (!/^set -eu$/m.test(sh)) fail('install.sh', 'does not run with set -eu');
  if (!sh.includes('https://github.com/PaloAltoNetworks/ai-gateway-dev-portal')) fail('install.sh', 'does not download from the GitHub releases');
  if (!sh.includes('SHA256SUMS')) fail('install.sh', 'does not verify SHA256SUMS');
  if (!/exec "\$bin" admin "\$@"/.test(sh)) fail('install.sh', 'does not exec the admin console with the arguments');
  if (/[^\x00-\x7F]/.test(sh.replace(/^#.*$/gm, ''))) fail('install.sh', 'prints non-ASCII characters');
}

// The docs must cover every setting the developer portal refuses to start without, plus the ones the
// admin console writes. deploy.html#reference is the full table; setup.html names what each step writes.
const source = ['server.js', 'gateway.js', 'config.js'].map(read).join('\n');
const startup = source.match(/for \(const v of \[([^\]]+)\]\) if \(!env\[v\]\)/)?.[1].match(/[A-Z_]+/g) || [];
if (startup.length < 4) fail('server.js', 'could not find the required settings check; update this check');
const written = ['SESSION_SECRET', 'PUBLIC_URL', 'PORTAL_NAME', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_GROUPS_CLAIM', 'WORKSPACE_GROUPS', 'USER_DIRECTORY'];
const mustDocument = [...new Set([...startup, ...written])];
const reference = (html['deploy.html'] || '').split('id="reference"')[1]?.split('<h2 ')[0] || '';
for (const v of mustDocument) {
  if (!source.includes(v)) fail('server.js', `${v} is no longer read; update this check`);
  if (!reference.includes(v)) fail('deploy.html', `#reference does not document ${v}`);
  if (!html['setup.html']?.includes(v)) fail('setup.html', `does not name ${v}`);
}
// Every variable the portal reads appears in the reference table.
for (const [, v] of read('server.js').matchAll(/env\.([A-Z][A-Z0-9_]+)/g)) {
  if (!['ADMIN_GROUPS', 'ADMIN_CONSOLE_NAME', 'ADMIN_CONSOLE_URL'].includes(v) && !reference.includes(v)) fail('deploy.html', `#reference does not document ${v}, which server.js reads`);
}

// Writing rules for every word a reader sees: no em dashes, exclamation marks or filler words.
const BANNED = ['seamless', 'seamlessly', 'effortless', 'effortlessly', 'powerful', 'robust', 'unlock', 'empower', 'leverage',
  'delve', 'streamline', 'simply', 'just', 'easily', 'comprehensive', 'cutting-edge', 'game-changer', 'in just a few clicks',
  'under the hood', 'out of the box', 'best-in-class', 'single pane of glass'];
const visible = s => s.replace(/<(script|style|pre|code)[\s\S]*?<\/\1>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;|&#\d+;/g, ' ');
for (const [p, s] of [...Object.entries(html), ['install.sh', sh.replace(/^#.*$/gm, '')]]) {
  if (s.includes('—')) fail(p, 'contains an em dash');
  const text = p.endsWith('.html') ? visible(s) : s;
  if (p.endsWith('.html') && text.includes('!')) fail(p, 'contains an exclamation mark');
  for (const w of BANNED) if (new RegExp(`\\b${w}\\b`, 'i').test(text)) fail(p, `uses "${w}"`);
}

if (errors.length) {
  console.error(`Pages check failed (${errors.length}):\n` + errors.map(e => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log(`Pages check passed: ${pages.length} pages, ${Object.values(ANCHORS).flat().length} anchors, ${mustDocument.length} settings.`);
