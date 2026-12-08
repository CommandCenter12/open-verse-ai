// The key portal's "Your owner key" card: masked by default, revealed only locally after the passcode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL(`../../site/${p}`, import.meta.url), 'utf8');
const card = read('assets/owner-key.js');
const lock = read('assets/lock.js');
const portal = read('portal.html');

function loadMask() {
  const ctx = {};
  ctx.globalThis = ctx;
  vm.runInNewContext(card, ctx);
  return ctx.OVAKeyMask;
}

test('mask shows only the last 4 characters of the owner key', () => {
  const mask = loadMask();
  const key = 'ova_' + 'A'.repeat(39) + 'wxyz';
  const m = mask(key);
  assert.ok(m.endsWith('wxyz'));
  assert.ok(m.startsWith('ova_'));
  assert.ok(!m.includes('AAAA'), 'masked form must not contain the hidden part of the key');
  assert.equal(mask(null), 'ova_••••••••');
  assert.equal(mask('short'), 'ova_••••••••');
});

test('owner key card never stores, sends or logs the key', () => {
  for (const bad of ['localStorage', 'sessionStorage', 'indexedDB', 'fetch(', 'XMLHttpRequest', 'console.', 'sendBeacon']) {
    assert.ok(!card.includes(bad), `owner-key.js must not use ${bad}`);
  }
  assert.match(card, /window\.OVA\.revealKey\(\)/, 'reveal must go through the passcode check in lock.js');
});

test('revealKey re-checks the passcode against the local vault with backoff', () => {
  const fn = lock.slice(lock.indexOf('async function revealKey'), lock.indexOf('window.OVA = {'));
  assert.ok(fn.length > 0, 'revealKey missing');
  assert.match(fn, /askPin\(/);
  assert.match(fn, /openVault\(pin\)/);
  assert.match(fn, /waitLeft\(\)/);
  assert.match(fn, /recordFail\(\)/);
  assert.ok(!fn.includes('fetch('), 'revealKey must not call the API');
  assert.match(lock, /revealKey,/);
});

test('portal shows the owner key card masked and loads it after lock.js', () => {
  assert.match(portal, /id="ownerkey"[^>]*>Locked</);
  assert.match(portal, /id="ownerkey-show" hidden/);
  assert.ok(portal.indexOf('assets/owner-key.js') > portal.indexOf('assets/lock.js'));
});
