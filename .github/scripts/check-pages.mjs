// Checks the GitHub Pages site in docs/ before it deploys:
// every page is well formed, every local link and #anchor resolves,
// and setup.html still covers the settings an admin must set.
// Run: node .github/scripts/check-pages.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const docs = join(root, 'docs');
const errors = [];
const fail = (file, msg) => errors.push(`${file}: ${msg}`);

const pages = readdirSync(docs).filter(f => f.endsWith('.html')).sort();
const html = Object.fromEntries(pages.map(p => [p, readFileSync(join(docs, p), 'utf8')]));
const ids = Object.fromEntries(pages.map(p => [p, new Set([...html[p].matchAll(/\sid="([^"]+)"/g)].map(m => m[1]))]));

const required = ['index.html', 'setup.html'];
for (const p of required) if (!pages.includes(p)) fail(p, 'page is missing');
for (const f of ['styles.css', 'site.js', '.nojekyll']) if (!existsSync(join(docs, f))) fail(f, 'file is missing');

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

  // Duplicate ids break anchors.
  const all = [...s.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  for (const d of new Set(all.filter((x, i) => all.indexOf(x) !== i))) fail(p, `duplicate id "${d}"`);

  // The top nav links Setup (the brand links home), and Setup marks itself as current.
  const nav = s.match(/<nav class="topnav"[\s\S]*?<\/nav>/)?.[0] || '';
  if (!nav.includes('href="setup.html"')) fail(p, 'top nav does not link setup.html');
  if (p === 'setup.html' && !nav.includes('href="setup.html" aria-current="page"')) fail(p, 'top nav does not mark Setup as current');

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
}

// Setup must cover every setting the server refuses to start without, plus the access settings.
const server = readFileSync(join(root, 'server.js'), 'utf8');
const startup = server.match(/for \(const v of \[([^\]]+)\]\) if \(!env\[v\]\)/)?.[1].match(/[A-Z_]+/g) || [];
const mustDocument = [...startup, 'SESSION_SECRET', 'PUBLIC_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'WORKSPACE_GROUPS', 'ADMIN_GROUPS', 'USER_DIRECTORY'];
if (startup.length < 4) fail('server.js', 'could not find the required settings check');
for (const v of mustDocument) {
  if (!server.includes(v)) fail('server.js', `${v} is no longer read; update this check`);
  if (!html['setup.html']?.includes(v)) fail('setup.html', `does not document ${v}`);
}

if (errors.length) {
  console.error(`Pages check failed (${errors.length}):\n` + errors.map(e => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log(`Pages check passed: ${pages.length} pages, ${mustDocument.length} settings.`);
