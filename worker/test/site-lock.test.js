// Site lock screen (site/assets/lock.js): stay unlocked across pages without ever writing the
// plaintext owner key to web storage, and Touch ID setup/unlock that works in Chrome on macOS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL(`../../site/${p}`, import.meta.url), 'utf8');
const lock = read('assets/lock.js');
const PAGES = ['index.html', 'docs.html', 'portal.html', 'chat.html'];
const between = (a, b) => {
  const i = lock.indexOf(a); const j = lock.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `section not found: ${a}`);
  return lock.slice(i, j);
};

// Minimal in-memory IndexedDB that can hold CryptoKey objects (like the real one).
function fakeIndexedDB() {
  const data = new Map();
  const later = (fn) => setTimeout(fn, 0);
  const db = {
    transaction() {
      const tx = {};
      tx.objectStore = () => ({
        get(k) { const q = {}; later(() => { q.result = data.get(k); q.onsuccess && q.onsuccess(); }); return q; },
        put(v, k) { data.set(k, v); later(() => tx.oncomplete && tx.oncomplete()); },
        delete(k) { data.delete(k); later(() => tx.oncomplete && tx.oncomplete()); },
      });
      return tx;
    },
    createObjectStore() {},
  };
  return { data, open() { const r = { result: db }; later(() => { r.onupgradeneeded && r.onupgradeneeded(); r.onsuccess(); }); return r; } };
}

function loadSession() {
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const idb = fakeIndexedDB();
  const ctx = { crypto, TextEncoder, TextDecoder, btoa, atob, Uint8Array, JSON, Error, Object, Promise, setTimeout, localStorage, indexedDB: idb };
  const src = [
    between('const ITER', 'const SS ='),
    between('const KEY_RE', '// Older versions'),
    between('// ---------- crypto', 'async function createVault'),
    between('function idb()', 'async function localWrapKey'),
    between('async function saveDeviceSession', '// ---------- session ----------'),
    'globalThis.api = { saveDeviceSession, resumeDeviceSession, clearDeviceSession, LS };',
  ].join('\n');
  vm.runInNewContext(src, ctx);
  return { ...ctx.api, store, idb };
}

const OWNER = 'ova_' + 'K'.repeat(39) + 'abcd';

test('unlocked session survives a page change and the plaintext key is never stored', async () => {
  const s = loadSession();
  s.store.set('ova.vault', JSON.stringify({ v: 1, createdAt: '2026-12-08T00:00:00.000Z' }));
  await s.saveDeviceSession(OWNER);
  for (const v of s.store.values()) assert.ok(!v.includes(OWNER) && !v.includes('abcd'), 'plaintext owner key in localStorage');
  const k = s.idb.data.get('device');
  assert.equal(k.extractable, false, 'device key must be non-extractable');
  assert.equal(await s.resumeDeviceSession(), OWNER);
});

test('Lock / Forget ends the device session', async () => {
  const s = loadSession();
  s.store.set('ova.vault', JSON.stringify({ v: 1, createdAt: 'a' }));
  await s.saveDeviceSession(OWNER);
  await s.clearDeviceSession();
  assert.equal(s.store.get('ova.device'), undefined);
  assert.equal(s.idb.data.get('device'), undefined);
  assert.equal(await s.resumeDeviceSession(), null);
});

test('a device session from an older vault (new passcode or owner key) is dropped', async () => {
  const s = loadSession();
  s.store.set('ova.vault', JSON.stringify({ v: 1, createdAt: 'old' }));
  await s.saveDeviceSession(OWNER);
  s.store.set('ova.vault', JSON.stringify({ v: 1, createdAt: 'new' }));
  assert.equal(await s.resumeDeviceSession(), null);
  assert.equal(s.store.get('ova.device'), undefined);
});

test('the ciphertext alone (without the IndexedDB key) opens nothing', async () => {
  const s = loadSession();
  s.store.set('ova.vault', JSON.stringify({ v: 1, createdAt: 'a' }));
  await s.saveDeviceSession(OWNER);
  s.idb.data.delete('device');
  assert.equal(await s.resumeDeviceSession(), null);
});

test('stays unlocked until Lock: no idle auto-lock, boot resumes the device session', () => {
  assert.ok(!/IDLE_MS|idleTimer/.test(lock), 'idle auto-lock should be gone');
  assert.match(between('async function boot', '\n  }'), /resumeDeviceSession\(\)/);
  assert.match(between('function lock(', 'addEventListener(\'storage\''), /clearDeviceSession\(\)/);
  assert.ok(!/sessionStorage\.setItem/.test(lock), 'never write the key to sessionStorage');
});

test('Touch ID: rpId is the page host, no transports hint, setup can be redone', () => {
  assert.match(lock, /const RP_ID = location\.hostname;/);
  assert.ok(!/transports:/.test(lock), 'transports hints can hide Chrome/iCloud passkeys');
  assert.match(lock, /Set up Touch ID/);
  assert.match(between('function bioReady', 'async function bioUnlock'), /vaultAt/);
});

test('every page loads the same lock.js / lock.css version', () => {
  const versions = new Set();
  for (const p of PAGES) {
    const html = read(p);
    const js = html.match(/assets\/lock\.js\?v=(\d+)"/); const css = html.match(/assets\/lock\.css\?v=(\d+)"/);
    assert.ok(js && css, `${p} must load lock.js and lock.css with ?v=`);
    versions.add(js[1]); versions.add(css[1]);
  }
  assert.equal(versions.size, 1);
});
