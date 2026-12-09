// Copy buttons on code blocks. The site works without this script.
document.addEventListener('DOMContentLoaded', () => {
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
