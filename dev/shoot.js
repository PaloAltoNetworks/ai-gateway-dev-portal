// Screenshot pages of the local dev servers with headless Chrome, so you can see a UI change in light
// and dark, at desktop and phone width. For the dev servers and their mock data only.
//   bun dev/shoot.js OUT_DIR URL [URL...]
// Each URL is shot at WIDTHS (default 1440,390) in SCHEMES (default light,dark), as
// OUT_DIR/<n>-<slug>-<width>-<scheme>.png. A URL prefixed with "visit:" is opened before every shot
// and not shot itself (to sign in, say). A URL may end with "#click=<css selector>" to click that
// element after load, then shoot; repeat it ("#click=a#click=b") to click several in turn. "#click=fill:<selector>|<text>"
// types text into that input (or picks that option of a select) instead, as a person would (React sees it). Every shot gets a fresh browser, and a shot that hangs is tried once
// more, then reported. Prints horizontal overflow and page errors. CHROME overrides the browser path.
// Keep each session short: with these flags a CDP session can stop answering a few seconds after load on
// any page, even a blank one, so a stall in a long scripted run says nothing about the page.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [out, ...args] = process.argv.slice(2);
if (!out || !args.length) { console.error('usage: bun dev/shoot.js OUT_DIR URL [URL...]'); process.exit(2); }
fs.mkdirSync(out, { recursive: true });
const chrome = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find(p => fs.existsSync(p));
if (!chrome) { console.error('No Chrome found; set CHROME.'); process.exit(2); }
const visits = args.filter(a => a.startsWith('visit:')).map(a => a.slice(6));
const targets = args.filter(a => !a.startsWith('visit:'));
const widths = (process.env.WIDTHS || '1440,390').split(',').map(Number);
const schemes = (process.env.SCHEMES || 'light,dark').split(',');
const wait = ms => new Promise(r => setTimeout(r, ms));

async function browser() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'aiup-shoot-'));
  const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    proc.stderr.on('data', d => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/\S+)/); if (m) resolve(m[1]); });
    setTimeout(() => reject(new Error('Chrome did not start')), 15000);
  });
  const ws = new WebSocket(wsUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const pending = new Map(), errors = [];
  let session;
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); }
    if (m.sessionId !== session) return;
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' '));
  });
  // Every call gives up after 15 s, so a stuck page fails instead of hanging the run.
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params, sessionId: session }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} timed out`)); }, 15000);
  });
  const { targetInfos } = await send('Target.getTargets');
  const { sessionId } = await send('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'page').targetId, flatten: true });
  session = sessionId;
  await send('Page.enable'); await send('Runtime.enable');
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  // Navigate, wait for the load to finish (up to 8 s), then give React a moment to render.
  const go = async url => {
    await send('Page.navigate', { url });
    for (const t = Date.now(); Date.now() - t < 8000;) { await wait(150); if (await evaluate('document.readyState').catch(() => '') === 'complete') break; }
    await wait(1200);
  };
  const close = () => { ws.close(); proc.kill(); fs.rmSync(profile, { recursive: true, force: true }); };
  return { send, evaluate, go, close, errors };
}

// Runs in the page: sets an input's value through the native setter, so React's onChange fires.
const fill = (sel, text) => {
  const el = document.querySelector(sel);
  if (!el) return;
  el.focus();
  // A select takes the value of one of its options; React hears a select's change event.
  Object.getOwnPropertyDescriptor(el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, text);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
};
async function shoot(url, clicks, width, scheme, file) {
  const b = await browser();
  try {
    const metrics = height => b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await metrics(width < 600 ? 844 : 900);
    await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    for (const v of visits) await b.go(v);
    await b.go(url);
    for (const click of clicks) {
      const [, sel, text] = click.match(/^fill:(.*?)\|(.*)$/) || [];
      await b.evaluate(sel ? `(${fill})(${JSON.stringify(sel)}, ${JSON.stringify(text)})` : `document.querySelector(${JSON.stringify(click)})?.click()`);
      await wait(clicks.length > 1 ? 600 : 1200);
    }
    const [sw, iw, sh] = JSON.parse(await b.evaluate('JSON.stringify([document.documentElement.scrollWidth, innerWidth, document.documentElement.scrollHeight])'));
    if (sw > iw) console.log(`  overflow: ${path.basename(file)} is ${sw}px wide at ${iw}px`);
    await metrics(Math.min(Math.max(sh, width < 600 ? 844 : 900), 4000));   // the whole page, up to 4000px
    await wait(300);
    fs.writeFileSync(file, Buffer.from((await b.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    return b.errors;
  } finally { b.close(); }
}

const allErrors = new Set();
let n = 0;
for (const target of targets) {
  const [url, ...clicks] = target.split('#click=');
  const click = clicks.at(-1) || '';
  const slug = (new URL(url).pathname.replace(/\W+/g, '-').replace(/^-|-$/g, '') || 'home') + (click ? '-' + click.replace(/\W+/g, '').slice(-16) : '');
  n++;
  for (const scheme of schemes) for (const width of widths) {
    const file = path.join(out, `${String(n).padStart(2, '0')}-${slug}-${width}-${scheme}.png`);
    let done = false;
    for (let attempt = 1; attempt <= 2 && !done; attempt++) {
      try { (await shoot(url, clicks, width, scheme, file)).forEach(e => allErrors.add(e)); console.log(file); done = true; }
      catch (e) { console.log(`  ${attempt === 1 ? 'retrying' : 'FAILED'}: ${path.basename(file)}: ${e.message}`); }
    }
  }
}
if (allErrors.size) console.log('page errors:\n  ' + [...allErrors].join('\n  '));
