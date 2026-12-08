// "Your owner key" card on the key portal.
// - By default only the last 4 characters are shown (ova_••••…abcd).
// - "Show" asks for the passcode again (plus Touch ID when two-step is on) and decrypts the key
//   from this browser's own vault (lock.js). It is never fetched from the API, sent anywhere,
//   logged, or written to storage. It hides itself after 30 seconds, on Hide, and on Lock.
(() => {
  const SHOW_MS = 30 * 1000;
  // Masked form: prefix and last 4 characters only.
  const mask = (key) => (typeof key === 'string' && key.length >= 12 ? 'ova_' + '•'.repeat(8) + '…' + key.slice(-4) : 'ova_' + '•'.repeat(8));
  globalThis.OVAKeyMask = mask;
  if (typeof document === 'undefined') return;

  const $ = (id) => document.getElementById(id);
  const box = $('ownerkey');
  if (!box || !window.OVA) return;
  const show = $('ownerkey-show'); const hide = $('ownerkey-hide'); const copy = $('ownerkey-copy'); const st = $('ownerkey-status');
  let shown = null; let timer = null;
  const status = (t, kind = '') => { st.textContent = t; st.className = 'status ' + kind; };

  function masked() {
    clearTimeout(timer);
    shown = null;
    const k = window.OVA.key();
    box.textContent = k ? mask(k) : 'Locked';
    show.hidden = !k; hide.hidden = true; copy.hidden = true;
  }

  show.addEventListener('click', async () => {
    show.disabled = true; status('');
    try {
      const k = await window.OVA.revealKey();
      if (!k) return;
      shown = k;
      box.textContent = k;
      show.hidden = true; hide.hidden = false; copy.hidden = false;
      status('Shown on this screen only. It hides again in 30 seconds. Never paste it into a website, chat or repo.', 'warn');
      timer = setTimeout(() => { masked(); status(''); }, SHOW_MS);
    } catch (e) { status(e.message, 'err'); }
    finally { show.disabled = false; }
  });
  hide.addEventListener('click', () => { masked(); status(''); });
  copy.addEventListener('click', async () => {
    if (!shown) return;
    try { await navigator.clipboard.writeText(shown); status('Copied. Clear your clipboard when you are done.', 'ok'); }
    catch { status('Copy failed. Select the key and copy it manually.', 'warn'); }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden && shown) { masked(); status(''); } });

  window.OVA.onUnlock(masked);
  window.OVA.onLock(() => { masked(); status(''); });
  masked();
})();
