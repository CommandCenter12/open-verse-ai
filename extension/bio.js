// Touch ID / Face ID unlock for the Open Verse Ai extension (loaded by popup.html and unlock.html).
//
// The owner key is wrapped a second time, next to the passcode vault:
//  - "prf": a passkey made by this extension (WebAuthn from the chrome-extension:// page; Chrome uses the
//    extension's id as the RP id) returns a PRF secret only after Touch ID / Face ID. HKDF(secret) → AES-GCM
//    key that wraps the owner key. Without the fingerprint/face there is no key to decrypt with.
//  - "local": if the passkey provider has no PRF, a non-extractable AES key in this extension's IndexedDB wraps
//    the owner key, and a Touch ID assertion (user verification required) is asked before it is used.
// The record ({ v, method, credId, prfSalt, iv, ct }) is kept in chrome.storage.local under "bio".
// The passcode vault is never changed, so the passcode always still works.
(() => {
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const INFO = enc.encode('open-verse-ai extension touch id v1');

  // Non-extractable AES key in IndexedDB (the "local" fallback).
  const idbKeys = {
    open() {
      return new Promise((res, rej) => {
        const r = indexedDB.open('ova-bio', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('keys');
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
    },
    async get() { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction('keys').objectStore('keys').get('wrap'); q.onsuccess = () => res(q.result || null); q.onerror = () => rej(q.error); }); },
    async set(k) { const db = await this.open(); return new Promise((res, rej) => { const t = db.transaction('keys', 'readwrite'); t.objectStore('keys').put(k, 'wrap'); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); },
    async clear() { const db = await this.open(); return new Promise((res) => { const t = db.transaction('keys', 'readwrite'); t.objectStore('keys').delete('wrap'); t.oncomplete = () => res(); t.onerror = () => res(); }); },
  };

  function make(deps = {}) {
    const cred = () => deps.credentials || navigator.credentials;
    const store = () => deps.store || chrome.storage.local;
    const keys = deps.keys || idbKeys;

    async function prfKey(secret) {
      const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: INFO }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
    const prfOf = (c) => {
      const r = c && c.getClientExtensionResults && c.getClientExtensionResults().prf;
      const f = r && r.results && r.results.first;
      return f ? new Uint8Array(f instanceof ArrayBuffer ? f : f.buffer ? f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) : f) : null;
    };
    const getOpts = (rec, withPrf) => ({
      challenge: rand(32), userVerification: 'required', timeout: 60000,
      allowCredentials: [{ type: 'public-key', id: unb64(rec.credId), transports: ['internal', 'hybrid'] }],
      ...(withPrf ? { extensions: { prf: { eval: { first: unb64(rec.prfSalt) } } } } : {}),
    });
    async function wrap(rec, secret, ownerKey) {
      let key, method;
      if (secret) { key = await prfKey(secret); method = 'prf'; } else {
        key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        await keys.set(key); method = 'local';
      }
      const iv = rand(12);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(ownerKey)));
      const bio = { v: 1, method, credId: rec.credId, prfSalt: rec.prfSalt, iv: b64(iv), ct: b64(ct), at: new Date().toISOString() };
      await store().set({ bio });
      return bio;
    }

    // Turn on: one Touch ID / Face ID prompt to create the passkey (a second only if PRF wasn't returned at create).
    async function enroll(ownerKey) {
      if (!ownerKey) throw new Error('Unlock first.');
      const prfSalt = rand(32);
      const c = await cred().create({ publicKey: {
        challenge: rand(32),
        rp: { name: 'Open Verse Ai extension' }, // RP id left blank: Chrome uses this extension's id
        user: { id: rand(16), name: 'Open Verse Ai owner', displayName: 'Open Verse Ai owner' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        timeout: 60000, attestation: 'none', extensions: { prf: { eval: { first: prfSalt } } },
      } });
      const rec = { credId: b64(new Uint8Array(c.rawId)), prfSalt: b64(prfSalt) };
      let secret = prfOf(c);
      const ext = c.getClientExtensionResults ? c.getClientExtensionResults() : {};
      if (!secret && !(ext.prf && ext.prf.enabled === false)) {
        // Some providers (iCloud Keychain) only give the PRF output on get().
        try { secret = prfOf(await cred().get({ publicKey: getOpts(rec, true) })); } catch (e) { if (e && e.name === 'NotAllowedError') throw e; }
      }
      return wrap(rec, secret, ownerKey);
    }

    async function unlock() {
      const { bio } = await store().get('bio');
      if (!bio) throw new Error('Touch ID is not set up in this extension.');
      const a = await cred().get({ publicKey: getOpts(bio, bio.method === 'prf') });
      let key;
      if (bio.method === 'prf') {
        const secret = prfOf(a);
        if (!secret) throw new Error('Touch ID did not return the unlock secret. Use your passcode.');
        key = await prfKey(secret);
      } else {
        key = await keys.get();
        if (!key) throw new Error('This browser lost the Touch ID key. Use your passcode, then turn Touch ID on again.');
      }
      try {
        return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(bio.iv) }, key, unb64(bio.ct)));
      } catch { throw new Error('Touch ID could not open the key. Use your passcode, then turn Touch ID on again.'); }
    }

    async function enabled() { return Boolean((await store().get('bio')).bio); }
    async function disable() { await store().remove('bio'); await keys.clear().catch(() => {}); }
    return { enroll, unlock, enabled, disable };
  }

  // Readable reasons for the errors WebAuthn throws.
  function explain(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError') return 'Touch ID was cancelled or timed out.';
    if (n === 'InvalidStateError') return 'This device already has an Open Verse Ai passkey. Turn Touch ID off, then on again.';
    if (n === 'NotSupportedError' || n === 'SecurityError') return "This Chrome can't use Touch ID / Face ID here.";
    return String((e && e.message) || e).slice(0, 200);
  }

  globalThis.OVABio = { make, explain, ...(typeof navigator !== 'undefined' && typeof chrome !== 'undefined' && chrome.storage ? make() : {}) };
})();
