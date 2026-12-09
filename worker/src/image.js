// Image generation (owner and priority keys only).
// Uses Google's Nano Banana (Gemini image models) when GEMINI_API_KEY is set,
// otherwise falls back to the free Workers AI FLUX.1 schnell model.
import { HttpError } from './http.js';

export const IMAGE_BODY_BYTES = 8 * 1024;
export const NANO_BANANA_DEFAULT = 'gemini-3.1-flash-image'; // "Nano Banana 2"
const NANO_BANANA_FALLBACK = 'gemini-2.5-flash-image';      // original "Nano Banana"
export const FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const ASPECTS = new Set(['1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16']);

export function imageProvider(env) {
  if (env.GEMINI_API_KEY) return 'nano-banana';
  if (env.AI && typeof env.AI.run === 'function') return 'workers-ai';
  return 'none';
}

export function validateImage(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'invalid_body', 'Send a JSON object.');
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (prompt.length < 3 || prompt.length > 2000) {
    throw new HttpError(400, 'invalid_prompt', '"prompt" must be a string of 3 to 2000 characters.');
  }
  let aspect = '1:1';
  if (body.aspect !== undefined) {
    if (!ASPECTS.has(body.aspect)) throw new HttpError(400, 'invalid_aspect', `"aspect" must be one of ${[...ASPECTS].join(', ')}.`);
    aspect = body.aspect;
  }
  let provider = 'auto';
  if (body.provider !== undefined) {
    if (!['auto', 'nano-banana', 'workers-ai'].includes(body.provider)) {
      throw new HttpError(400, 'invalid_provider', '"provider" must be auto, nano-banana or workers-ai.');
    }
    provider = body.provider;
  }
  return { prompt, aspect, provider };
}

async function nanoBanana(env, prompt, aspect, fetchImpl) {
  const models = env.IMAGE_MODEL ? [env.IMAGE_MODEL] : [NANO_BANANA_DEFAULT, NANO_BANANA_FALLBACK];
  let lastErr = null;
  for (const model of models) {
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: aspect } },
      }),
    });
    if (res.status === 404 && !env.IMAGE_MODEL) { lastErr = new Error(`model ${model} not found`); continue; }
    if (!res.ok) {
      // Never echo the upstream body: it can include request details.
      throw new HttpError(502, 'image_upstream_error', `Nano Banana returned HTTP ${res.status}.`);
    }
    const out = await res.json();
    const parts = out?.candidates?.[0]?.content?.parts || [];
    const img = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
    if (!img) throw new HttpError(502, 'no_image', 'Nano Banana answered without an image (it may have refused the prompt).');
    const d = img.inlineData || img.inline_data;
    const note = parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n').trim();
    return { provider: 'nano-banana', model, mime: d.mimeType || d.mime_type || 'image/png', data: d.data, ...(note ? { note } : {}) };
  }
  throw new HttpError(502, 'image_upstream_error', String(lastErr?.message || 'No Nano Banana model available.'));
}

async function flux(env, prompt) {
  const out = await env.AI.run(FLUX_MODEL, { prompt, steps: 6 });
  if (!out?.image) throw new HttpError(502, 'no_image', 'Workers AI returned no image.');
  return { provider: 'workers-ai', model: FLUX_MODEL, mime: 'image/jpeg', data: out.image };
}

export async function generateImage(env, { prompt, aspect, provider }, fetchImpl = fetch) {
  const available = imageProvider(env);
  const want = provider === 'auto' ? available : provider;
  if (want === 'nano-banana') {
    if (!env.GEMINI_API_KEY) throw new HttpError(503, 'nano_banana_not_configured', 'Set the GEMINI_API_KEY secret to use Nano Banana.');
    return nanoBanana(env, prompt, aspect, fetchImpl);
  }
  if (want === 'workers-ai') {
    if (!(env.AI && typeof env.AI.run === 'function')) throw new HttpError(503, 'ai_not_configured', 'Workers AI is not bound.');
    return flux(env, prompt);
  }
  throw new HttpError(503, 'image_not_configured', 'No image model is configured.');
}
