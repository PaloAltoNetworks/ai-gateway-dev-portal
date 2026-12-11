// The component kit gallery: every kit component in every state, on the real styles, compiled and served
// the way the user portal serves its page (same CSP, a nonce per response). For building and reviewing UI.
//   bun --watch dev/kit.js      then open http://localhost:3030 (#doorway and #sheet show those two)
// The files are read on every request, so an edit shows on reload.
import http from 'node:http';
import fs from 'node:fs';
import { compilePage, newNonce } from '../src/portal/server.js';

const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const csp = nonce => ["default-src 'self'", `script-src 'self' 'nonce-${nonce}' https://cdn.jsdelivr.net`,
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com data:',
  "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'"].join('; ');

const port = Number(process.env.PORT) || 3030;
http.createServer((req, res) => {
  if (req.url !== '/' && !req.url.startsWith('/?')) { res.writeHead(404).end(); return; }
  try {
    const html = read('./kit.html').replace('/* @app-css */', () => read('../src/ui/app.css')).replace('/* @shared */', () => read('../src/ui/shared.jsx'));
    const nonce = newNonce();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-security-policy': csp(nonce) });
    res.end(compilePage(html, 'dev/kit.html')(nonce));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' }).end(String(err.message || err));
  }
}).listen(port, '127.0.0.1', () => console.log(`Kit gallery: http://localhost:${port}`));
