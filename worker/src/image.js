// Image generation for every API key (with its own daily caps, see imageLimits).
// Uses Google's Nano Banana (Gemini image models) when GEMINI_API_KEY is set (owner and
// priority keys only, since it is paid), otherwise the free Workers AI FLUX.1 schnell model.
import { HttpError } from './http.js';
import { hit, undo, intVar, windows, isPriority } from './ratelimit.js';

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

// Images cost far more than text answers, so they have their own caps:
// priority keys (owner, trading bot) IMAGES_PER_DAY each; public keys IMAGES_PUBLIC_PER_DAY each
// and IMAGES_PUBLIC_GLOBAL_PER_DAY across all public keys, so free keys can't drain the allowance.
export function imageLimits(row, env) {
  return isPriority(row, env)
    ? { pool: 'prio', perKey: intVar(env.IMAGES_PER_DAY, 60), global: null }
    : { pool: 'all', perKey: intVar(env.IMAGES_PUBLIC_PER_DAY, 5), global: intVar(env.IMAGES_PUBLIC_GLOBAL_PER_DAY, 100) };
}

// Counts one image against the caller's caps; rejected calls are rolled back.
export async function reserveImage(db, row, env) {
  const { pool, perKey, global } = imageLimits(row, env);
  const w = windows();
  const kBucket = `img:${row.key_hash}:${w.day}`;
  const retry = { 'Retry-After': String(w.secsToNextDay) };
  if ((await hit(db, kBucket, 2 * 86400)) > perKey) {
    await undo(db, kBucket);
    throw new HttpError(429, 'image_limit', `At most ${perKey} images a day for this key. Resets at 00:00 UTC.`, retry);
  }
  if (global) {
    const gBucket = `img:${pool}:${w.day}`;
    if ((await hit(db, gBucket, 2 * 86400)) > global) {
      await undo(db, gBucket);
      await undo(db, kBucket);
      throw new HttpError(429, 'service_image_limit', "Today's free image allowance for public keys is used up. Resets at 00:00 UTC.", retry);
    }
  }
}

export async function imageUsage(db, row, env) {
  const { perKey } = imageLimits(row, env);
  const r = await db.prepare('SELECT count FROM counters WHERE bucket = ?').bind(`img:${row.key_hash}:${windows().day}`).first();
  return { used: Math.min(perKey, r ? r.count : 0), limit: perKey };
}

// Public keys never reach the paid provider.
export function providerFor(row, env, provider) {
  if (isPriority(row, env)) return provider;
  if (provider === 'nano-banana') throw new HttpError(403, 'priority_only', 'Nano Banana needs the owner key or a priority key. Public keys use the free model.');
  return 'workers-ai';
}

// ---- OpenAI-compatible POST /v1/images/generations ----
// Accepts { prompt, model?, n?, size?, response_format? } and answers
// { created, data: [{ b64_json }] } (or { url: "data:…" } with response_format "url"),
// so OpenAI SDKs work with base_url set to this API.
const SIZES = {
  '256x256': '1:1', '512x512': '1:1', '1024x1024': '1:1', auto: '1:1',
  '1792x1024': '16:9', '1024x1792': '9:16', '1536x1024': '3:2', '1024x1536': '2:3',
};
export const OPENAI_IMAGE_MODELS = ['auto', 'flux', 'flux-1-schnell', 'nano-banana', 'dall-e-2', 'dall-e-3', 'gpt-image-1'];

export function validateOpenAiImage(body) {
  if (!body || typeof body !== 'object') throw new HttpError(400, 'invalid_body', 'Send a JSON object.');
  if (body.n !== undefined && body.n !== 1) throw new HttpError(400, 'invalid_n', '"n" must be 1.');
  let aspect = '1:1';
  if (body.size !== undefined && body.size !== null) {
    if (!SIZES[body.size]) throw new HttpError(400, 'invalid_size', `"size" must be one of ${Object.keys(SIZES).join(', ')}.`);
    aspect = SIZES[body.size];
  }
  const format = body.response_format ?? 'b64_json';
  if (!['b64_json', 'url'].includes(format)) throw new HttpError(400, 'invalid_response_format', '"response_format" must be b64_json or url.');
  let provider = 'auto';
  if (body.model !== undefined && body.model !== null) {
    if (!OPENAI_IMAGE_MODELS.includes(body.model)) throw new HttpError(400, 'invalid_model', `"model" must be one of ${OPENAI_IMAGE_MODELS.join(', ')}.`);
    if (body.model === 'nano-banana') provider = 'nano-banana';
    else if (body.model.startsWith('flux')) provider = 'workers-ai';
  }
  const { prompt } = validateImage({ prompt: body.prompt });
  return { prompt, aspect, provider, format };
}

export function openAiImageResponse(out, format, now = Date.now()) {
  const item = format === 'url' ? { url: `data:${out.mime};base64,${out.data}` } : { b64_json: out.data };
  if (out.note) item.revised_prompt = out.note;
  return { created: Math.floor(now / 1000), model: out.model, data: [item] };
}

// OpenVerse+ ("model": "plus") also makes pictures: a question that asks for an image
// ("draw a cat", "generate an image of …", "/image …") returns one instead of a text answer.
const IMAGE_NOUNS = '(?:image|picture|pic|photo|drawing|illustration|painting|sketch|logo|icon|poster|wallpaper|art(?:work)?)';
const IMAGE_ASK = new RegExp(
  `^\\s*(?:/(?:image|draw|img)\\s+|(?:please\\s+|can you\\s+|could you\\s+)?(?:draw|paint|sketch)\\b|` +
  `(?:please\\s+|can you\\s+|could you\\s+)?(?:generate|create|make|design|render|show me)\\s+(?:me\\s+)?(?:an?\\s+|the\\s+)?(?:\\w+\\s+){0,2}${IMAGE_NOUNS}s?\\b)`, 'i');
export function imagePrompt(question) {
  const q = String(question || '').trim();
  if (!IMAGE_ASK.test(q)) return null;
  const p = q.replace(/^\s*\/(?:image|draw|img)\s+/i, '').trim();
  return p.length >= 3 ? p.slice(0, 2000) : null;
}
