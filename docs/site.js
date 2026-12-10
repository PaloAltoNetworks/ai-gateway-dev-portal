// Copy buttons, the sidebar, and old anchors from earlier releases. The site works without it.
(() => {
  // Links from earlier releases of the apps point to anchors that moved.
  const LEGACY = {
    'install.html': { run: 'install', 'what-it-does': 'install', config: 'install', manual: 'install', uninstall: 'update' },
    'deploy.html': { overview: 'docker', tls: 'reference', update: 'reference', troubleshooting: 'install.html#troubleshooting' },
    'architecture.html': { 'flow-request': 'topology' },
  };
  const here = location.pathname.split('/').pop() || 'index.html';
  const to = (LEGACY[here] || {})[location.hash.slice(1)];
  if (to) {
    if (to.includes('.html')) location.replace(to);
    else history.replaceState(null, '', '#' + to);
  }

  const flash = (btn, label, text) => {
    btn.classList.add('done');
    if (label) label.textContent = text;
    setTimeout(() => { btn.classList.remove('done'); if (label) label.textContent = 'Copy'; }, 1600);
  };

  const ready = () => {
    if (to && !to.includes('.html')) document.getElementById(to)?.scrollIntoView();

    // The install command: the button carries the exact text.
    for (const btn of document.querySelectorAll('.copy[data-copy]')) {
      btn.addEventListener('click', async () => {
        const label = btn.querySelector('span');
        try { await navigator.clipboard.writeText(btn.dataset.copy); flash(btn, label, 'Copied'); }
        catch { getSelection().selectAllChildren(btn.parentElement.querySelector('pre')); flash(btn, label, /Mac|iPhone|iPad/.test(navigator.platform) ? 'Press ⌘C' : 'Press Ctrl+C'); }
      });
    }
    // Code blocks in the docs: copy the block's text.
    for (const btn of document.querySelectorAll('.code .copy-icon')) {
      const pre = btn.parentElement.querySelector('pre');
      if (!navigator.clipboard) { btn.hidden = true; continue; }
      btn.addEventListener('click', () => navigator.clipboard.writeText(pre.innerText.trimEnd()).then(() => flash(btn)));
    }

    // The sidebar: pages open and close, are remembered for the session, and the section being read is marked.
    const side = document.querySelector('.side');
    if (!side) return;
    const KEY = 'aiup-side';
    const pages = [...side.querySelectorAll('.pg')];
    const hrefOf = pg => pg.querySelector('.page').getAttribute('href');
    const load = () => { try { return JSON.parse(sessionStorage.getItem(KEY)) || []; } catch { return []; } };
    const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(pages.filter(p => !p.classList.contains('current') && p.classList.contains('open')).map(hrefOf))); } catch {} };
    const setOpen = (pg, on) => {
      pg.classList.toggle('open', on);
      pg.querySelector('.pg-toggle').setAttribute('aria-expanded', String(on));
      pg.querySelector('.pg-body').inert = !on;
    };
    side.classList.add('instant');
    const saved = load();
    for (const pg of pages) {
      setOpen(pg, pg.classList.contains('current') || saved.includes(hrefOf(pg)));
      pg.querySelector('.pg-toggle').addEventListener('click', () => { setOpen(pg, !pg.classList.contains('open')); save(); });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => side.classList.remove('instant')));

    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    const desk = matchMedia('(min-width: 961px)');
    const bar = side.querySelector('.side-bar'), barSec = side.querySelector('.side-bar-sec'), panel = side.querySelector('.pages');
    // Scrolls only the sidebar or the phone panel, never the page.
    const keepInView = (box, a) => {
      const r = a.getBoundingClientRect(), b = box.getBoundingClientRect();
      if (r.top < b.top + 8 || r.bottom > b.bottom - 8) box.scrollTop += r.top - b.top - b.height / 3;
    };
    const menu = on => {
      side.classList.toggle('menu-open', on);
      bar.setAttribute('aria-expanded', String(on));
      const a = side.querySelector('a[aria-current="location"]');
      if (on && a) keepInView(panel, a);
    };
    bar.addEventListener('click', () => menu(!side.classList.contains('menu-open')));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && side.classList.contains('menu-open')) { menu(false); bar.focus(); } });
    document.addEventListener('click', e => { if (!side.contains(e.target)) menu(false); });

    // The current page's title goes back to its top instead of reloading.
    side.querySelector('.page[aria-current="page"]')?.addEventListener('click', e => {
      e.preventDefault();
      menu(false);
      scrollTo({ top: 0, behavior: reduce.matches ? 'auto' : 'smooth' });
      history.replaceState(null, '', location.pathname);
    });

    // The section being read: the last heading above a third of the window, or the last one at the page's end.
    const links = [...side.querySelectorAll('.pg.current .pg-body a')];
    const targets = links.map(a => [a, document.getElementById(a.hash.slice(1))]).filter(t => t[1])
      .sort((x, y) => (x[1].compareDocumentPosition(y[1]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    let lock = 0;
    const setActive = a => {
      for (const l of links) { if (l === a) l.setAttribute('aria-current', 'location'); else l.removeAttribute('aria-current'); }
      barSec.textContent = a ? a.textContent : '';
      if (a && desk.matches) keepInView(side, a);
    };
    const mark = () => {
      if (!targets.length || Date.now() < lock) return;
      let cur = targets[0];
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) cur = targets[targets.length - 1];
      else for (const t of targets) if (t[1].getBoundingClientRect().top <= innerHeight / 3) cur = t;
      setActive(cur[0]);
    };
    for (const a of side.querySelectorAll('.pg-body a')) a.addEventListener('click', () => { if (links.includes(a)) { setActive(a); lock = Date.now() + 400; } menu(false); });
    let queued = false;
    addEventListener('scroll', () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; mark(); }); }, { passive: true });
    mark();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
})();
