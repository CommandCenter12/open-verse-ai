// Open Verse Ai lock screen (same model as Command Center).
// - The owner key is encrypted with AES-GCM; the key comes from your passcode via
//   PBKDF2-SHA256 (600,000 rounds). The encrypted blob lives ONLY in this browser
//   (localStorage) and is never published, so the PIN can't be brute-forced from the web.
// - Touch ID / Face ID wraps the same owner key with a passkey PRF secret (or, if the
//   browser lacks PRF, a non-extractable key kept in this browser's IndexedDB).
// - Staying unlocked: once unlocked, the owner key is re-encrypted with a fresh random AES key
//   that is generated as NON-EXTRACTABLE and kept in IndexedDB (scripts can use it, nobody can
//   read its bytes). Only that ciphertext goes to localStorage, so every page of the site
//   (portal, chat, docs) opens unlocked, and the plaintext key is never written to web storage.
//   "Lock" or "Forget this device" deletes both halves, in every open tab.
//   This site shares its origin with other GitHub Pages sites of the same account: a script on
//   one of those could also use the IndexedDB key while you are unlocked, so press Lock on a
//   shared computer.
(() => {
  const ITER = 600000;
  const LS = { vault: 'ova.vault', bio: 'ova.bio', fails: 'ova.fails', twostep: 'ova.twostep', device: 'ova.device' };
  const SS = 'ova.session';
  const KEY_RE = /^ova_[A-Za-z0-9_-]{43}$/;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const $ = (s, r = document) => r.querySelector(s);

  const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const lsGet = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
  const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
  // Older versions kept the unlocked key in sessionStorage; this only ever clears it.
  const ssClear = () => { try { sessionStorage.removeItem(SS); } catch { /* ignore */ } };

  // ---------- crypto ----------
  async function pinKey(pin, salt, iter = ITER) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function seal(key, plaintext) {
    const iv = rand(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext)));
    return { iv: b64u(iv), ct: b64u(ct) };
  }
  async function open(key, box) {
    return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(box.iv) }, key, unb64u(box.ct))); // throws if wrong
  }
  async function createVault(ownerKey, pin, prefix) {
    const salt = rand(16);
    const box = await seal(await pinKey(pin, salt), JSON.stringify({ key: ownerKey }));
    lsSet(LS.vault, { v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: b64u(salt), ...box, createdAt: new Date().toISOString() });
  }
  async function openVault(pin) {
    const v = lsGet(LS.vault);
    if (!v) throw new Error('No saved key on this device.');
    if (v.v === 2) return openVault2(pin);
    return JSON.parse(await open(await pinKey(pin, unb64u(v.salt), v.iter), v)).key;
  }

  // ---------- Two-step (vault v2): PIN AND Touch ID, combined into ONE key ----------
  // key = HKDF( PBKDF2(PIN) || PRF(passkey) ). Neither factor alone can decrypt, so
  // knowing the PIN without the finger (or the finger without the PIN) gets nothing.
  async function pinBits(pin, salt, iter) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, 256));
  }
  async function comboKey(pin, salt, iter, prfSecret) {
    const a = await pinBits(pin, salt, iter);
    const ikm = new Uint8Array(a.length + prfSecret.length);
    ikm.set(a); ikm.set(prfSecret, a.length);
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('ova-two-step-v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const noPrf = () => Object.assign(new Error('This browser can\'t do two-step: its passkeys don\'t support the PRF feature. Use recent Safari, or Chrome with iCloud Keychain or Google Password Manager.'), { name: 'NoPrfError' });
  async function prfSecretFor(credId, prfSalt) {
    const a = await navigator.credentials.get({ publicKey: {
      challenge: rand(32), rpId: RP_ID, userVerification: 'required', timeout: 60000,
      allowCredentials: [{ type: 'public-key', id: unb64u(credId) }],
      extensions: { prf: { eval: { first: unb64u(prfSalt) } } },
    } });
    const r = a.getClientExtensionResults && a.getClientExtensionResults().prf;
    if (!r || !r.results || !r.results.first) throw noPrf();
    return new Uint8Array(r.results.first);
  }
  async function openVault2(pin) {
    const v = lsGet(LS.vault);
    const secret = await prfSecretFor(v.credId, v.prfSalt); // Touch ID first, while the tap still counts as a user action
    return JSON.parse(await open(await comboKey(pin, unb64u(v.salt), v.iter, secret), v)).key;
  }
  async function twoStepStep1() {
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: rand(32),
      rp: { name: 'Open Verse Ai', id: RP_ID },
      user: { id: rand(16), name: 'owner-two-step', displayName: 'Open Verse Ai two-step' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      timeout: 60000, attestation: 'none', extensions: { prf: {} },
    } });
    const ext = (cred.getClientExtensionResults && cred.getClientExtensionResults()) || {};
    if (ext.prf && ext.prf.enabled === false) throw noPrf();
    lsSet(LS.twostep, { credId: b64u(new Uint8Array(cred.rawId)), prfSalt: b64u(rand(32)), pending: true });
  }
  async function twoStepStep2(pin) {
    const p = lsGet(LS.twostep);
    if (!p || !p.credId) throw new Error('Start two-step setup first.');
    const ownerKeyChecked = await openVault(pin); // proves the PIN before changing anything (throws if wrong)
    const secret = await prfSecretFor(p.credId, p.prfSalt);
    const salt = rand(16);
    const box = await seal(await comboKey(pin, salt, ITER, secret), JSON.stringify({ key: ownerKeyChecked }));
    lsSet(LS.vault, { v: 2, mode: 'pin+touchid', kdf: 'PBKDF2-SHA256+PRF/HKDF', iter: ITER, salt: b64u(salt), credId: p.credId, prfSalt: p.prfSalt, ...box, createdAt: new Date().toISOString() });
    lsSet(LS.bio, null);      // remove the old "Touch ID alone" shortcut
    lsSet(LS.twostep, null);
    await saveDeviceSession(ownerKeyChecked); // the vault changed: keep this device unlocked
  }

  // ---------- Touch ID / Face ID (WebAuthn, local to this site) ----------
  const RP_ID = location.hostname;
  async function hkdfKey(secret) {
    const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('ova-bio-wrap-v1'), info: enc.encode('owner-key') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  function idb() {
    return new Promise((res, rej) => { const r = indexedDB.open('ova-keys', 1); r.onupgradeneeded = () => r.result.createObjectStore('keys'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  }
  async function idbGet(name) {
    const db = await idb();
    return new Promise((res, rej) => { const q = db.transaction('keys').objectStore('keys').get(name); q.onsuccess = () => res(q.result || null); q.onerror = () => rej(q.error); });
  }
  async function idbPut(name, val) {
    const db = await idb();
    return new Promise((res, rej) => { const tx = db.transaction('keys', 'readwrite'); val == null ? tx.objectStore('keys').delete(name) : tx.objectStore('keys').put(val, name); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
  }
  const newAesKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']); // non-extractable
  async function localWrapKey(create) {
    let k = await idbGet('wrap');
    if (!k && create) { k = await newAesKey(); await idbPut('wrap', k); }
    if (!k) throw Object.assign(new Error('The Touch ID key is missing in this browser.'), { name: 'BioStale' });
    return k;
  }
  async function bioAvailable() {
    try { return !!(window.PublicKeyCredential && window.isSecureContext) && (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); }
    catch { return false; }
  }
  // Setup. Chrome lets the page ask for the passkey right after creating it, so setup is one
  // click there; Safari allows one WebAuthn prompt per tap, so it may need a second click
  // ("Finish Touch ID setup"). The wrap is tied to this device's vault (vaultAt), so a
  // Touch ID record left over from an older vault or owner key is detected and redone.
  // No transports hint on allowCredentials: Chrome on macOS keeps passkeys in its own profile,
  // iCloud Keychain or Google Password Manager, and a wrong hint can hide the passkey.
  const bioOpts = (rec, withPrf) => {
    const o = { challenge: rand(32), rpId: RP_ID, userVerification: 'required', timeout: 60000, allowCredentials: [{ type: 'public-key', id: unb64u(rec.credId) }] };
    if (withPrf) o.extensions = { prf: { eval: { first: unb64u(rec.prfSalt) } } };
    return o;
  };
  const prfFirst = (cred) => {
    const r = cred && cred.getClientExtensionResults && cred.getClientExtensionResults().prf;
    return r && r.results && r.results.first ? new Uint8Array(r.results.first) : null;
  };
  async function bioWrap(rec, secret, key) {
    const method = secret ? 'prf' : 'local';
    const box = await seal(secret ? await hkdfKey(secret) : await localWrapKey(true), JSON.stringify({ key }));
    const vault = lsGet(LS.vault) || {};
    lsSet(LS.bio, { v: 2, credId: rec.credId, prfSalt: rec.prfSalt, pending: false, method, vaultAt: vault.createdAt || null, ...box, enrolledAt: new Date().toISOString() });
    return method;
  }
  async function bioEnrollStep1(key) {
    const prfSalt = rand(32);
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: rand(32),
      rp: { name: 'Open Verse Ai', id: RP_ID },
      user: { id: rand(16), name: 'owner', displayName: 'Open Verse Ai owner' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      timeout: 60000, attestation: 'none', extensions: { prf: { eval: { first: prfSalt } } },
    } });
    const rec = { credId: b64u(new Uint8Array(cred.rawId)), prfSalt: b64u(prfSalt) };
    const atCreate = prfFirst(cred); // Chrome + iCloud Keychain / Google Password Manager can return it here
    if (atCreate) return bioWrap(rec, atCreate, key);
    lsSet(LS.bio, { v: 2, ...rec, pending: true });
    try { // Chrome: ask once more right away (still the same click). Safari refuses: finish on the next tap.
      const a = await navigator.credentials.get({ publicKey: bioOpts(rec, true) });
      return await bioWrap(rec, prfFirst(a), key);
    } catch (e) { if (e.name === 'NotAllowedError') return 'pending'; throw e; }
  }
  async function bioEnrollStep2(key) {
    const rec = lsGet(LS.bio);
    if (!rec || !rec.credId) throw new Error('Start Touch ID setup first.');
    const a = await navigator.credentials.get({ publicKey: bioOpts(rec, true) });
    return bioWrap(rec, prfFirst(a), key);
  }
  // A finished Touch ID record that belongs to this device's current vault.
  function bioReady() {
    const rec = lsGet(LS.bio);
    const vault = lsGet(LS.vault);
    if (!rec || rec.pending || !rec.ct || !vault || vault.v === 2) return null;
    if (rec.vaultAt && rec.vaultAt !== vault.createdAt) return null; // left over from an older vault
    return rec;
  }
  async function bioUnlock() {
    const rec = bioReady();
    if (!rec) throw Object.assign(new Error('Touch ID is not set up on this device yet.'), { name: 'BioStale' });
    const a = await navigator.credentials.get({ publicKey: bioOpts(rec, rec.method === 'prf') });
    let wrapKey;
    if (rec.method === 'prf') {
      const secret = prfFirst(a);
      if (!secret) throw Object.assign(new Error('This browser did not return the Touch ID key.'), { name: 'BioStale' });
      wrapKey = await hkdfKey(secret);
    } else wrapKey = await localWrapKey(false);
    try { return JSON.parse(await open(wrapKey, rec)).key; }
    catch { throw Object.assign(new Error('Touch ID could not open the saved key.'), { name: 'BioStale' }); }
  }

  // ---------- wrong-PIN backoff (5 free tries, then 30 s, 60 s, … up to 1 h) ----------
  function waitLeft() { const f = lsGet(LS.fails); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0; }
  function recordFail() {
    const f = lsGet(LS.fails) || { n: 0, until: 0 };
    f.n += 1;
    f.until = f.n >= 5 ? Date.now() + Math.min(3600, 30 * 2 ** (f.n - 5)) * 1000 : 0;
    lsSet(LS.fails, f);
  }

  // ---------- device session: stay unlocked on every page until Lock / Forget ----------
  async function saveDeviceSession(key) {
    try {
      const k = await newAesKey(); // fresh on every unlock, non-extractable
      await idbPut('device', k);
      const vault = lsGet(LS.vault) || {};
      lsSet(LS.device, { v: 1, vaultAt: vault.createdAt || null, ...(await seal(k, JSON.stringify({ key }))), at: new Date().toISOString() });
    } catch { /* no IndexedDB (private window): this page stays unlocked, others ask again */ }
  }
  async function resumeDeviceSession(clearIfBad = true) {
    const rec = lsGet(LS.device);
    if (!rec) return null;
    const vault = lsGet(LS.vault);
    try {
      if (!vault || rec.vaultAt !== (vault.createdAt || null)) throw new Error('stale');
      const k = await idbGet('device');
      if (!k) throw new Error('missing');
      const key = JSON.parse(await open(k, rec)).key;
      if (!KEY_RE.test(key)) throw new Error('bad');
      return key;
    } catch { if (clearIfBad) await clearDeviceSession(); return null; }
  }
  async function clearDeviceSession() {
    lsSet(LS.device, null);
    try { await idbPut('device', null); } catch { /* ignore */ }
  }

  // ---------- session ----------
  let ownerKey = null;
  const listeners = [];
  const lockListeners = [];
  function startSession(key, { persist = true } = {}) {
    ownerKey = key;
    lsSet(LS.fails, null);
    if (persist) saveDeviceSession(key);
    document.documentElement.classList.remove('ova-locked');
    const ov = $('#ova-lock');
    if (ov) { ov.classList.add('hide'); setTimeout(() => { ov.hidden = true; ov.classList.remove('hide'); }, 250); }
    renderNav();
    listeners.forEach((fn) => { try { fn(key); } catch { /* ignore */ } });
  }
  // Lock this page; also ends the device session unless another tab already did (fromOtherTab).
  function lock(fromOtherTab) {
    if (fromOtherTab !== true) clearDeviceSession();
    ownerKey = null;
    document.documentElement.classList.add('ova-locked');
    lockListeners.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    render();
  }
  // Lock or Forget in another tab removes ova.device: lock this tab too.
  addEventListener('storage', (e) => {
    if (e.key !== LS.device && e.key !== null) return;
    if (!e.newValue && ownerKey) lock(true);
    else if (e.newValue && !ownerKey) resumeDeviceSession(false).then((key) => { if (key && !ownerKey) startSession(key, { persist: false }); });
  });

  // ---------- UI ----------
  function overlay() {
    let ov = $('#ova-lock');
    if (!ov) { ov = document.createElement('div'); ov.id = 'ova-lock'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'Open Verse Ai login'); document.body.prepend(ov); }
    ov.hidden = false;
    return ov;
  }
  const header = (sub) => `
    <div class="ova-brand"><span class="ova-mark" aria-hidden="true">OV</span><div><div class="ova-title">Open Verse Ai</div><div class="ova-sub">${sub}</div></div></div>
    <div class="ova-clock"><span class="t" id="ova-time"></span><span id="ova-date"></span></div>`;
  function tick() {
    const t = $('#ova-time'); const d = $('#ova-date'); const now = new Date();
    if (t) t.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d) d.textContent = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  }
  setInterval(tick, 15000);
  const hint = (msg, kind = '') => { const h = $('#ova-hint'); if (h) { h.textContent = msg; h.className = 'ova-hint ' + kind; } };
  const shake = () => { const c = $('.ova-card'); if (c) { c.classList.remove('ova-shake'); void c.offsetWidth; c.classList.add('ova-shake'); } };
  // Passcode: at least 5 characters (owner's choice, 2026-12-08). A short passcode can be guessed
  // offline if the encrypted vault is ever copied off this device; a longer one, mixing letters,
  // digits and symbols, is much slower to crack. The wrong-try lockout only covers this screen.
  const MIN_NEW = 5, MIN_OLD = 5, MAX_LEN = 64;
  const digits = (el) => el.addEventListener('input', () => { if (el.value.length > MAX_LEN) el.value = el.value.slice(0, MAX_LEN); });

  function render() {
    const ov = overlay();
    const vault = lsGet(LS.vault);
    if (!vault) return renderSetup(ov);
    const bio = bioReady();
    const twoStep = vault.v === 2;
    ov.innerHTML = `<div class="ova-card">${header(twoStep ? 'Private portal · two-step' : 'Private portal')}
      <label class="ova-label" for="ova-pin">${twoStep ? 'Step 1: enter your passcode' : 'Enter your passcode'}</label>
      <input id="ova-pin" class="ova-input text" type="password" autocomplete="off" maxlength="64" aria-label="Passcode">
      <button type="button" class="ova-btn" id="ova-unlock">${twoStep ? 'Step 2: Touch ID' : 'Unlock'}</button>
      <div class="ova-or" id="ova-or" hidden><span>or</span></div>
      <button type="button" class="ova-btn ghost" id="ova-bio" hidden>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 11v3M8.5 7.5a5 5 0 0 1 8.5 3.5v2a9 9 0 0 1-1 4M7 12a5 5 0 0 1 .3-1.7M7 15.5a12 12 0 0 0 .9 3.5M10 20.5A13 13 0 0 1 9 14v-3a3 3 0 0 1 6 0v1M4 9a9 9 0 0 1 14.5-3.4M20.6 12a9 9 0 0 1 .1 1.3M3.3 13a9 9 0 0 0 .2 2"/></svg>
        <span>Unlock with Touch ID / Face ID</span></button>
      <div class="ova-hint" id="ova-hint" aria-live="polite"></div>
      <button type="button" class="ova-link" id="ova-forget">Forget this device</button>
    </div>`;
    tick();
    const pin = $('#ova-pin');
    digits(pin);
    const go = async () => {
      const left = waitLeft();
      if (left) { hint(`Too many wrong PINs. Try again in ${left}s.`, 'err'); return; }
      if (pin.value.length < MIN_OLD) { hint('Enter your passcode.', 'err'); shake(); return; }
      const b = $('#ova-unlock'); b.disabled = true; hint(twoStep ? 'Now touch the sensor…' : 'Unlocking…');
      try { startSession(await openVault(pin.value)); }
      catch (e) {
        if (twoStep && e.name === 'NotAllowedError') { hint('Touch ID was cancelled. Both steps are needed to unlock.', 'err'); }
        else if (e.name === 'NoPrfError') { hint(e.message, 'err'); }
        else { recordFail(); pin.value = ''; shake(); const l = waitLeft(); hint((twoStep ? 'Passcode or fingerprint didn\'t match.' : 'Wrong passcode.') + (l ? ` Wait ${l}s.` : ''), 'err'); pin.focus(); }
      }
      finally { b.disabled = false; }
    };
    $('#ova-unlock').onclick = go;
    pin.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    if (bio) {
      bioAvailable().then((ok) => { if (!ok) return; $('#ova-bio').hidden = false; $('#ova-or').hidden = false; });
      $('#ova-bio').onclick = async () => {
        const btn = $('#ova-bio'); btn.disabled = true;
        hint('Waiting for Touch ID…');
        try { startSession(await bioUnlock()); }
        catch (e) {
          if (e.name === 'NotAllowedError') hint('Touch ID was cancelled or timed out. Try again, or use your passcode.', 'err');
          else if (e.name === 'BioStale' || e.name === 'OperationError' || e.name === 'InvalidStateError') {
            // The saved Touch ID setup no longer matches this browser: drop it so it can be redone.
            lsSet(LS.bio, null);
            btn.hidden = true; $('#ova-or').hidden = true; shake();
            hint('Touch ID needs to be set up again on this browser. Unlock with your passcode, then click "Set up Touch ID" at the top of the page.', 'err');
          } else hint(`Touch ID failed (${e.name || 'error'}). Use your passcode.`, 'err');
        } finally { btn.disabled = false; }
      };
    }
    $('#ova-forget').onclick = () => {
      if (!confirm('Remove the saved key and Touch ID from this browser? You will need your owner key to set it up again.')) return;
      lsSet(LS.vault, null); lsSet(LS.bio, null); lsSet(LS.twostep, null); lsSet(LS.fails, null);
      clearDeviceSession(); idbPut('wrap', null).catch(() => {}); render();
    };
    setTimeout(() => pin.focus(), 50);
  }

  function renderSetup(ov) {
    ov.innerHTML = `<div class="ova-card">${header('Set up this device')}
      <p class="ova-sub" style="margin:0">Paste your owner key once. It is encrypted with your PIN and stored only in this browser, never on the website.</p>
      <label class="ova-label" for="ova-key">Owner key</label>
      <input id="ova-key" class="ova-input text" type="password" autocomplete="off" spellcheck="false" placeholder="ova_…">
      <label class="ova-label" for="ova-pin1">Choose a passcode (at least 5 characters)</label>
      <input id="ova-pin1" class="ova-input text" type="password" autocomplete="new-password" maxlength="64">
      <label class="ova-label" for="ova-pin2">Repeat passcode</label>
      <input id="ova-pin2" class="ova-input text" type="password" autocomplete="new-password" maxlength="64">
      <button type="button" class="ova-btn" id="ova-save">Encrypt and lock</button>
      <div class="ova-hint" id="ova-hint" aria-live="polite"></div>
    </div>`;
    tick();
    digits($('#ova-pin1')); digits($('#ova-pin2'));
    $('#ova-save').onclick = async () => {
      const key = $('#ova-key').value.trim(); const p1 = $('#ova-pin1').value; const p2 = $('#ova-pin2').value;
      if (!KEY_RE.test(key)) return hint('That doesn\'t look like an Open Verse Ai key (ova_ + 43 characters).', 'err');
      if (p1.length < MIN_NEW) return hint(`Use at least ${MIN_NEW} characters. A short phrase works well.`, 'err');
      if (p1 !== p2) return hint('The passcodes don\'t match.', 'err');
      const b = $('#ova-save'); b.disabled = true; hint('Checking key…');
      try {
        const api = window.OVA_CONFIG.API_BASE.replace(/\/$/, '');
        const r = await fetch(api + '/v1/me', { headers: { Authorization: 'Bearer ' + key } });
        const me = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((me.error && me.error.message) || `API returned ${r.status}`);
        if (me.scope !== 'owner') throw new Error('That is a public key. Use your owner key.');
        hint('Encrypting…');
        await createVault(key, p1, me.prefix);
        startSession(key);
      } catch (e) { hint(e.message, 'err'); } finally { b.disabled = false; }
    };
    setTimeout(() => $('#ova-key').focus(), 50);
  }

  // Header buttons once unlocked: Lock, and Touch ID setup if not done yet.
  async function renderNav() {
    const wrap = $('header.nav .wrap');
    if (!wrap) return;
    let box = $('#ova-nav');
    if (!box) { box = document.createElement('span'); box.id = 'ova-nav'; box.style.display = 'flex'; box.style.gap = '8px'; wrap.append(box); }
    box.innerHTML = '';
    const vault = lsGet(LS.vault);
    if (vault && vault.v === 2) {
      const on = document.createElement('span');
      on.className = 'ova-nav-btn'; on.style.cursor = 'default'; on.textContent = '🔒 Two-step on';
      on.title = 'Unlocking needs your PIN and Touch ID together';
      box.append(on);
    } else if (await bioAvailable()) {
      if (!bioReady()) {
        const half = lsGet(LS.bio);
        const sb = document.createElement('button');
        sb.className = 'ova-nav-btn';
        sb.textContent = half && half.pending ? 'Finish Touch ID setup' : 'Set up Touch ID';
        sb.title = 'Unlock this browser with Touch ID / Face ID instead of typing your passcode';
        sb.onclick = async () => {
          if (!ownerKey) return;
          sb.disabled = true;
          try {
            const cur = lsGet(LS.bio);
            const r = cur && cur.pending ? await bioEnrollStep2(ownerKey) : await bioEnrollStep1(ownerKey);
            if (r === 'pending') { sb.textContent = 'Finish Touch ID setup'; alert('Almost done: click "Finish Touch ID setup" and touch the sensor once more.'); return; }
            alert('Touch ID is on for this browser. Next time, click "Unlock with Touch ID / Face ID".');
            renderNav();
          } catch (e) {
            if (e.name === 'NotAllowedError') alert('Touch ID setup was cancelled or timed out. Nothing changed.');
            else { lsSet(LS.bio, null); alert(`Touch ID setup failed (${e.name}: ${e.message}). Nothing changed.`); renderNav(); }
          } finally { sb.disabled = false; }
        };
        box.append(sb);
      }
      const pending = lsGet(LS.twostep);
      const tb = document.createElement('button');
      tb.className = 'ova-nav-btn';
      tb.textContent = pending && pending.pending ? 'Finish two-step setup' : 'Turn on two-step';
      tb.title = 'Require PIN + Touch ID to unlock';
      tb.onclick = async () => {
        try {
          if (!lsGet(LS.twostep)) {
            await twoStepStep1();
            tb.textContent = 'Finish two-step setup';
            alert('Step 1 done. Now tap "Finish two-step setup", enter your PIN, and touch the sensor once more.');
            return;
          }
          const pin = await askPin('Enter your PIN to finish two-step setup');
          if (!pin) return;
          await twoStepStep2(pin);
          alert('Two-step is on. From now on, unlocking needs your PIN and Touch ID together.');
          renderNav();
        } catch (e) {
          if (e.name === 'NoPrfError') { lsSet(LS.twostep, null); alert(e.message); renderNav(); }
          else if (e.name === 'NotAllowedError') alert('Touch ID was cancelled. Nothing changed.');
          else if (e.name === 'OperationError') alert('That PIN is not correct. Nothing changed.');
          else alert('Two-step setup failed: ' + e.message + '. Nothing changed.');
        }
      };
      box.append(tb);
    }
    const lb = document.createElement('button');
    lb.className = 'ova-nav-btn'; lb.textContent = 'Lock'; lb.onclick = lock;
    box.append(lb);
  }

  // Small PIN dialog (masked input), used to confirm the PIN when turning on two-step.
  function askPin(title) {
    return new Promise((resolve) => {
      const d = document.createElement('div');
      d.id = 'ova-lock'; d.className = 'ova-ask'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
      d.style.background = 'rgba(0,0,0,.45)';
      d.innerHTML = `<div class="ova-card"><div class="ova-title" style="font-size:17px">${title}</div>
        <input class="ova-input text" type="password" autocomplete="off" maxlength="64" aria-label="Passcode">
        <button type="button" class="ova-btn">Continue</button>
        <button type="button" class="ova-link">Cancel</button></div>`;
      const existing = $('#ova-lock'); if (existing) existing.id = 'ova-lock-hidden';
      document.body.append(d);
      const input = d.querySelector('input'); digits(input);
      const done = (v) => { d.remove(); const h = $('#ova-lock-hidden'); if (h) h.id = 'ova-lock'; resolve(v); };
      d.querySelector('.ova-btn').onclick = () => { if (input.value.length >= MIN_OLD) done(input.value); else input.focus(); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && input.value.length >= MIN_OLD) done(input.value); if (e.key === 'Escape') done(null); });
      d.querySelector('.ova-link').onclick = () => done(null);
      setTimeout(() => input.focus(), 30);
    });
  }

  // "Show owner key" on the portal: asks for the passcode again (and Touch ID too when two-step
  // is on) and decrypts the key from this browser's own vault. Nothing is sent anywhere, and the
  // same wrong-try backoff as the lock screen applies. Resolves to the key, or null if cancelled.
  async function revealKey() {
    if (!ownerKey) throw new Error('Unlock first.');
    const left = waitLeft();
    if (left) throw new Error(`Too many wrong passcodes. Try again in ${left}s.`);
    const twoStep = (lsGet(LS.vault) || {}).v === 2;
    const pin = await askPin(twoStep ? 'Enter your passcode, then touch the sensor, to show your owner key' : 'Enter your passcode to show your owner key');
    if (!pin) return null;
    try {
      const key = await openVault(pin);
      lsSet(LS.fails, null);
      return key;
    } catch (e) {
      if (e.name === 'NotAllowedError') throw new Error('Touch ID was cancelled. The key stays hidden.');
      if (e.name === 'NoPrfError') throw e;
      recordFail();
      const l = waitLeft();
      throw new Error((twoStep ? 'Passcode or fingerprint didn\'t match.' : 'Wrong passcode.') + (l ? ` Wait ${l}s.` : ''));
    }
  }

  window.OVA = {
    key: () => ownerKey, lock, revealKey,
    onUnlock: (fn) => { listeners.push(fn); if (ownerKey) fn(ownerKey); },
    onLock: (fn) => { lockListeners.push(fn); },
  };

  async function boot() {
    ssClear();
    const key = lsGet(LS.vault) ? await resumeDeviceSession() : null;
    if (key) startSession(key, { persist: false }); else render();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
