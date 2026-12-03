// Copy-to-clipboard enhancement. Any element with class="copyable" gets a
// copy button; clicking the button OR the element itself copies its text
// (or data-copy when set), flashes a check for a moment, and shows a toast.
(() => {
  'use strict';

  const COPY_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const CHECK_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

  const toast = document.createElement('div');
  toast.className = 'copy-toast';
  toast.setAttribute('role', 'status');
  toast.textContent = 'Copied to clipboard';
  document.body.appendChild(toast);
  let toastTimer;

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  }

  document.querySelectorAll('.copyable').forEach((el) => {
    const isBlock = el.tagName === 'PRE' || el.tagName === 'UL' || el.classList.contains('block');
    const wrap = document.createElement(isBlock ? 'div' : 'span');
    wrap.className = 'copy-wrap' + (isBlock ? '' : ' inline');
    el.parentNode.insertBefore(wrap, el);
    wrap.appendChild(el);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.title = 'Copy to clipboard';
    btn.setAttribute('aria-label', 'Copy to clipboard');
    btn.innerHTML = COPY_ICON;
    wrap.appendChild(btn);

    let revertTimer;
    const doCopy = async () => {
      const text = (el.dataset.copy || el.innerText || el.textContent || '').trim();
      if (!text) return;
      await copyText(text);
      btn.innerHTML = CHECK_ICON;
      btn.classList.add('copied');
      toast.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toast.classList.remove('show'), 1600);
      clearTimeout(revertTimer);
      revertTimer = setTimeout(() => {
        btn.innerHTML = COPY_ICON;
        btn.classList.remove('copied');
      }, 1200);
    };

    btn.addEventListener('click', doCopy);
    el.addEventListener('click', doCopy);
    el.classList.add('copy-clickable');
  });
})();
