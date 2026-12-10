// Copy buttons, the sidebar highlight and old anchors from earlier releases. The site works without it.
(() => {
  // Links from earlier releases of the apps point to anchors that moved.
  const LEGACY = {
    'install.html': { run: 'install', 'what-it-does': 'install', config: 'install', manual: 'install', uninstall: 'update' },
    'deploy.html': { overview: 'docker', tls: 'reference', update: 'reference', troubleshooting: 'install.html#troubleshooting' },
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

    // Mark the section being read in the sidebar.
    const links = [...(document.querySelector('.side a[aria-current]')?.closest('li').querySelectorAll('ul a') || [])];
    const sections = links.map(a => document.getElementById(a.hash.slice(1))).filter(Boolean);
    if (!sections.length) return;
    const mark = () => {
      const line = innerHeight / 3;
      let cur = sections[0];
      for (const s of sections) if (s.getBoundingClientRect().top <= line) cur = s;
      for (const a of links) a.classList.toggle('active', a.hash === '#' + cur.id);
    };
    let queued = false;
    addEventListener('scroll', () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; mark(); });
    }, { passive: true });
    mark();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
})();
