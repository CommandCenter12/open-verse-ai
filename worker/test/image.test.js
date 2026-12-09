import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1 } from './helpers/d1.mjs';
import worker from '../src/index.js';
import { generateKey, sha256Hex } from '../src/keys.js';
import { validateImage, generateImage, imageProvider, FLUX_MODEL } from '../src/image.js';

const fakeAI = { run: async (model, input) => ({ image: 'Zmx1eA==', model, input }) };

function setup(envExtra = {}) {
  const DB = d1();
  const env = { DB, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '', AI: fakeAI, ...envExtra };
  const call = async (key, body) => {
    const res = await worker.fetch(new Request('http://api.test/v1/image', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), env, { waitUntil: () => {} });
    return { status: res.status, body: await res.json() };
  };
  return { DB, env, call };
}
async function key(DB, scope) {
  const k = generateKey();
  const hash = await sha256Hex(k);
  DB.raw.prepare('INSERT INTO api_keys (key_hash, prefix, created_at, scope) VALUES (?, ?, ?, ?)').run(hash, k.slice(0, 12), new Date().toISOString(), scope);
  return { k, hash };
}

test('validates prompt, aspect and provider', () => {
  assert.deepEqual(validateImage({ prompt: ' a cell ' }), { prompt: 'a cell', aspect: '1:1', provider: 'auto' });
  assert.throws(() => validateImage({ prompt: 'x' }), { code: 'invalid_prompt' });
  assert.throws(() => validateImage({ prompt: 'a cell', aspect: '5:1' }), { code: 'invalid_aspect' });
  assert.throws(() => validateImage({ prompt: 'a cell', provider: 'dalle' }), { code: 'invalid_provider' });
});

test('picks Nano Banana when a Gemini key is set, else Workers AI', () => {
  assert.equal(imageProvider({ AI: fakeAI }), 'workers-ai');
  assert.equal(imageProvider({ AI: fakeAI, GEMINI_API_KEY: 'k' }), 'nano-banana');
  assert.equal(imageProvider({}), 'none');
});

test('Nano Banana call sends the key in a header and returns the inline image', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: 'cG5n' } }] } }] }), { status: 200 });
  };
  const out = await generateImage({ GEMINI_API_KEY: 'secret-k' }, { prompt: 'a lever', aspect: '16:9', provider: 'auto' }, fetchImpl);
  assert.equal(out.provider, 'nano-banana');
  assert.equal(out.data, 'cG5n');
  assert.equal(out.mime, 'image/png');
  assert.ok(!seen.url.includes('secret-k'), 'key must not be in the URL');
  assert.equal(seen.init.headers['x-goog-api-key'], 'secret-k');
  assert.equal(JSON.parse(seen.init.body).generationConfig.imageConfig.aspectRatio, '16:9');
});

test('falls back to the older Nano Banana model on 404, and hides upstream error bodies', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return url.includes('3.1') ? new Response('nope', { status: 404 }) : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: 'eA==' } }] } }] })); };
  const out = await generateImage({ GEMINI_API_KEY: 'k' }, { prompt: 'a lever', aspect: '1:1', provider: 'auto' }, fetchImpl);
  assert.equal(out.model, 'gemini-2.5-flash-image');
  assert.equal(urls.length, 2);
  await assert.rejects(generateImage({ GEMINI_API_KEY: 'k' }, { prompt: 'a lever', aspect: '1:1', provider: 'auto' }, async () => new Response('secret detail', { status: 400 })),
    (e) => e.code === 'image_upstream_error' && !String(e.message).includes('secret detail'));
});

test('route: owner gets an image, public keys are refused, daily limit applies', async () => {
  const s = setup({ IMAGES_PER_DAY: '2' });
  const owner = await key(s.DB, 'owner');
  const pub = await key(s.DB, 'public');
  assert.equal((await s.call(pub.k, { prompt: 'a cell' })).status, 403);
  const r = await s.call(owner.k, { prompt: 'a cell' });
  assert.equal(r.status, 200);
  assert.equal(r.body.provider, 'workers-ai');
  assert.equal(r.body.model, FLUX_MODEL);
  assert.equal((await s.call(owner.k, { prompt: 'a cell' })).status, 200);
  assert.equal((await s.call(owner.k, { prompt: 'a cell' })).status, 429);
  const nb = await s.call(owner.k, { prompt: 'a cell', provider: 'nano-banana' });
  assert.ok([429, 503].includes(nb.status));
});
