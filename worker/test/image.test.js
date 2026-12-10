import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1 } from './helpers/d1.mjs';
import worker from '../src/index.js';
import { generateKey, sha256Hex } from '../src/keys.js';
import { validateImage, generateImage, imageProvider, FLUX_MODEL, validateOpenAiImage, openAiImageResponse } from '../src/image.js';

const fakeAI = { run: async (model, input) => ({ image: 'Zmx1eA==', model, input }) };

function setup(envExtra = {}) {
  const DB = d1();
  const env = { DB, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '', AI: fakeAI, ...envExtra };
  const call = async (key, body, path = '/v1/image') => {
    const res = await worker.fetch(new Request('http://api.test' + path, {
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

test('route: owner gets an image, daily limit applies', async () => {
  const s = setup({ IMAGES_PER_DAY: '2' });
  const owner = await key(s.DB, 'owner');
  const r = await s.call(owner.k, { prompt: 'a cell' });
  assert.equal(r.status, 200);
  assert.equal(r.body.provider, 'workers-ai');
  assert.equal(r.body.model, FLUX_MODEL);
  assert.equal((await s.call(owner.k, { prompt: 'a cell' })).status, 200);
  assert.equal((await s.call(owner.k, { prompt: 'a cell' })).status, 429);
  const nb = await s.call(owner.k, { prompt: 'a cell', provider: 'nano-banana' });
  assert.ok([429, 503].includes(nb.status));
});

test('route: public keys get FLUX with their own per-key and global image caps', async () => {
  const s = setup({ IMAGES_PUBLIC_PER_DAY: '2', IMAGES_PUBLIC_GLOBAL_PER_DAY: '3', GEMINI_API_KEY: 'k' });
  const a = await key(s.DB, 'public');
  const b = await key(s.DB, 'public');
  // Even with a Gemini key set, public keys never reach the paid model.
  const r = await s.call(a.k, { prompt: 'a cell' });
  assert.equal(r.status, 200);
  assert.equal(r.body.provider, 'workers-ai');
  assert.equal((await s.call(a.k, { prompt: 'a cell', provider: 'nano-banana' })).status, 403);
  assert.equal((await s.call(a.k, { prompt: 'a cell' })).status, 200);
  const over = await s.call(a.k, { prompt: 'a cell' });
  assert.equal(over.status, 429);
  assert.equal(over.body.error.code, 'image_limit');
  assert.equal((await s.call(b.k, { prompt: 'a cell' })).status, 200);
  const pool = await s.call(b.k, { prompt: 'a cell' });
  assert.equal(pool.status, 429);
  assert.equal(pool.body.error.code, 'service_image_limit');
});

test('route: invalid prompts are refused before any quota is spent', async () => {
  const s = setup({ IMAGES_PUBLIC_PER_DAY: '1' });
  const a = await key(s.DB, 'public');
  assert.equal((await s.call(a.k, { prompt: 'x' })).status, 400);
  assert.equal((await s.call(a.k, { prompt: 'a cell' })).status, 200);
});

test('OpenAI-compatible request mapping', () => {
  assert.deepEqual(validateOpenAiImage({ prompt: 'a cat', model: 'dall-e-3', size: '1792x1024' }),
    { prompt: 'a cat', aspect: '16:9', provider: 'auto', format: 'b64_json' });
  assert.equal(validateOpenAiImage({ prompt: 'a cat', model: 'flux' }).provider, 'workers-ai');
  assert.equal(validateOpenAiImage({ prompt: 'a cat', model: 'nano-banana' }).provider, 'nano-banana');
  assert.throws(() => validateOpenAiImage({ prompt: 'a cat', n: 2 }), { code: 'invalid_n' });
  assert.throws(() => validateOpenAiImage({ prompt: 'a cat', size: '999x1' }), { code: 'invalid_size' });
  assert.throws(() => validateOpenAiImage({ prompt: 'a cat', response_format: 'png' }), { code: 'invalid_response_format' });
  assert.throws(() => validateOpenAiImage({ prompt: 'a cat', model: 'midjourney' }), { code: 'invalid_model' });
  const out = { mime: 'image/jpeg', data: 'eA==', model: FLUX_MODEL };
  assert.deepEqual(openAiImageResponse(out, 'b64_json', 5000), { created: 5, model: FLUX_MODEL, data: [{ b64_json: 'eA==' }] });
  assert.equal(openAiImageResponse(out, 'url').data[0].url, 'data:image/jpeg;base64,eA==');
});

test('route: /v1/images/generations answers in OpenAI shape for a public key', async () => {
  const s = setup();
  const a = await key(s.DB, 'public');
  const r = await s.call(a.k, { prompt: 'a red bicycle', model: 'dall-e-3', size: '1024x1024' }, '/v1/images/generations');
  assert.equal(r.status, 200);
  assert.equal(r.body.data[0].b64_json, 'Zmx1eA==');
  assert.equal(typeof r.body.created, 'number');
});

test('OpenVerse+ spots picture requests and leaves other questions alone', async () => {
  const { imagePrompt } = await import('../src/image.js');
  assert.equal(imagePrompt('draw a cat on a skateboard'), 'draw a cat on a skateboard');
  assert.equal(imagePrompt('Generate an image of a volcano erupting'), 'Generate an image of a volcano erupting');
  assert.equal(imagePrompt('can you make me a cool logo for my team'), 'can you make me a cool logo for my team');
  assert.equal(imagePrompt('/image a red bicycle'), 'a red bicycle');
  assert.equal(imagePrompt('What is the capital of France?'), null);
  assert.equal(imagePrompt('Explain how images form in a mirror'), null);
  assert.equal(imagePrompt('make a study plan for physics'), null);
});

test('route: /v1/ask with model plus returns an image for a draw request, text otherwise', async () => {
  const s = setup({ IMAGES_PUBLIC_PER_DAY: '1' });
  const a = await key(s.DB, 'public');
  const r = await s.call(a.k, { question: 'draw a lighthouse at sunset', model: 'plus' }, '/v1/ask');
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'image');
  assert.equal(r.body.model, 'plus');
  assert.equal(r.body.image.provider, 'workers-ai');
  assert.equal(r.body.image.data, 'Zmx1eA==');
  // Same daily image cap as /v1/image.
  assert.equal((await s.call(a.k, { prompt: 'a cell' })).status, 429);
  // Without "plus", a draw request is a normal question.
  const t = await s.call(a.k, { question: 'draw a lighthouse at sunset' }, '/v1/ask');
  assert.notEqual(t.body.mode, 'image');
});
