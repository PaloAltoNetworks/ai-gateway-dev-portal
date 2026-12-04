// Mobile menu and copy buttons. The site works without this script.
document.addEventListener('DOMContentLoaded', () => {
  const toggle = document.querySelector('.nav-toggle');
  const nav = document.getElementById('topnav');
  if (toggle && nav) {
    toggle.addEventListener('click', () => {
      const open = nav.classList.toggle('open');
      toggle.setAttribute('aria-expanded', String(open));
    });
  }

  for (const block of document.querySelectorAll('.codeblock')) {
    const btn = block.querySelector('.copy-btn');
    const code = block.querySelector('pre');
    if (!btn || !code || !navigator.clipboard) { if (btn) btn.hidden = true; continue; }
    btn.addEventListener('click', () => {
      navigator.clipboard.writeText(code.innerText.trimEnd()).then(() => {
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
      });
    });
  }
});
