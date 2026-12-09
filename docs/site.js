// Copy buttons on code blocks and the in-page nav highlight. The site works without this script.
document.addEventListener('DOMContentLoaded', () => {
  const copy = (btn, text) => navigator.clipboard.writeText(text.trimEnd()).then(() => {
    const was = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = was; }, 1500);
  });
  for (const block of document.querySelectorAll('.codeblock, .copybox')) {
    const btn = block.querySelector('.copy-btn');
    const code = block.querySelector('pre');
    if (!btn || !code) continue;
    if (!navigator.clipboard) { btn.hidden = true; continue; }
    btn.addEventListener('click', () => copy(btn, code.innerText));
  }

  // Mark the section being read in the left nav.
  const links = [...document.querySelectorAll('.toc a[href^="#"]')];
  const sections = links.map(a => document.getElementById(a.getAttribute('href').slice(1))).filter(Boolean);
  if (!sections.length) return;
  const mark = () => {
    // The current section is the last heading that has scrolled past the top third of the window.
    const line = window.innerHeight / 3;
    let cur = sections[0];
    for (const s of sections) if (s.getBoundingClientRect().top <= line) cur = s;
    links.forEach(a => a.classList.toggle('active', a.getAttribute('href') === '#' + cur.id));
  };
  let queued = false;
  window.addEventListener('scroll', () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; mark(); });
  }, { passive: true });
  mark();
});
