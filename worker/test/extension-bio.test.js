// Touch ID / Face ID unlock for the extension (extension/bio.js), with WebAuthn and storage stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../extension/bio.js';

const B = globalThis.OVABio;
function memStore() {
  const m = {};
  return { m, get: async (k) => ({ [k]: m[k] }), set: async (o) => Object.assign(m, o), remove: async (k) => { delete m[k]; } };
}
function memKeys() { let k = null; return { get: async () => k, set: async (v) => { k = v; }, clear: async () => { k = null; } }; }
// A fake platform authenticator: PRF output = HMAC-ish of (secret, salt) so the same salt gives the same bytes.
function fakeAuth({ prfAtCreate = true, prfSupported = true, uv = true } = {}) {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const seen = [];
  const prf = async (salt) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...secret, ...new Uint8Array(salt)])));
  const res = (rawId, out) => ({ rawId, getClientExtensionResults: () => (prfSupported ? { prf: out ? { enabled: true, results: { first: out.buffer } } : { enabled: true } } : { prf: { enabled: false } }) });
  const rawId = crypto.getRandomValues(new Uint8Array(16)).buffer;
  return {
    seen,
    create: async ({ publicKey }) => { seen.push(['create', publicKey]); if (!uv) throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); return res(rawId, prfSupported && prfAtCreate ? await prf(publicKey.extensions.prf.eval.first) : null); },
    get: async ({ publicKey }) => { seen.push(['get', publicKey]); if (!uv) throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); const e = publicKey.extensions?.prf?.eval?.first; return res(rawId, prfSupported && e ? await prf(e) : null); },
  };
}
const KEY = 'ova_' + 'A'.repeat(43);

test('PRF passkey wraps the owner key; Touch ID unlocks it; nothing plain is stored', async () => {
  const auth = fakeAuth(), store = memStore();
  const bio = B.make({ credentials: auth, store, keys: memKeys() });
  const rec = await bio.enroll(KEY);
  assert.equal(rec.method, 'prf');
  assert.ok(!JSON.stringify(store.m).includes(KEY));
  const create = auth.seen[0][1];
  assert.equal(create.rp.id, undefined, 'RP id left to Chrome (the extension id)');
  assert.equal(create.authenticatorSelection.userVerification, 'required');
  assert.equal(await bio.unlock(), KEY);
  assert.equal(auth.seen.at(-1)[1].userVerification, 'required');
  assert.ok(await bio.enabled());
  await bio.disable();
  assert.equal(await bio.enabled(), false);
  await assert.rejects(bio.unlock(), /not set up/);
});

test('PRF only on get() (iCloud Keychain) still uses the passkey secret', async () => {
  const auth = fakeAuth({ prfAtCreate: false });
  const bio = B.make({ credentials: auth, store: memStore(), keys: memKeys() });
  assert.equal((await bio.enroll(KEY)).method, 'prf');
  assert.deepEqual(auth.seen.map((s) => s[0]), ['create', 'get']);
  assert.equal(await bio.unlock(), KEY);
});

test('no PRF: falls back to a browser-kept key, still behind a Touch ID check', async () => {
  const auth = fakeAuth({ prfSupported: false }), keys = memKeys();
  const bio = B.make({ credentials: auth, store: memStore(), keys });
  assert.equal((await bio.enroll(KEY)).method, 'local');
  assert.equal(await bio.unlock(), KEY);
  await keys.clear();
  await assert.rejects(bio.unlock(), /lost the Touch ID key/);
});

test('a cancelled Touch ID never unlocks, and errors read plainly', async () => {
  const store = memStore();
  await B.make({ credentials: fakeAuth(), store, keys: memKeys() }).enroll(KEY);
  const denied = B.make({ credentials: fakeAuth({ uv: false }), store, keys: memKeys() });
  await assert.rejects(denied.unlock(), { name: 'NotAllowedError' });
  // A different passkey's PRF output can't open the wrapped key.
  const other = B.make({ credentials: fakeAuth(), store, keys: memKeys() });
  await assert.rejects(other.unlock(), /could not open/);
  assert.match(B.explain({ name: 'NotAllowedError' }), /cancelled/);
  await assert.rejects(B.make({ credentials: fakeAuth(), store: memStore(), keys: memKeys() }).enroll(''), /Unlock first/);
});
