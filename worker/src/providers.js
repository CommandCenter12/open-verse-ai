// Google Gemini and Groq through their OpenAI-compatible chat completions APIs. The extension agent
// uses them first (Gemini, then Groq), with Cloudflare Workers AI as the last resort. Each runs only
// when its key secret is set (GEMINI_API_KEY, GROQ_API_KEY); without keys nothing here runs.
// Error messages never contain a key.

export const PROVIDERS = {
  gemini: {
    label: 'Google Gemini',
    base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyVar: 'GEMINI_API_KEY', modelVar: 'GEMINI_MODEL',
    model: 'gemini-2.5-flash',
    vision: true,
    // 2.5 Flash thinks by default; off is much faster for tool turns. Newer ids keep their default.
    extra: (model) => (/^gemini-2\.5-flash/.test(model) ? { reasoning_effort: 'none' } : {}),
  },
  groq: {
    label: 'Groq',
    base: 'https://api.groq.com/openai/v1',
    keyVar: 'GROQ_API_KEY', modelVar: 'GROQ_MODEL',
    // Groq retired llama-3.3-70b-versatile on 2026-08-16; gpt-oss-120b is its suggested replacement.
    model: 'openai/gpt-oss-120b',
    vision: false,
    extra: (model) => (/gpt-oss/.test(model) ? { reasoning_effort: 'low' } : {}),
  },
};
const TIMEOUT_MS = 30000;

export const providerConfigured = (env, key) => Boolean(env && env[PROVIDERS[key].keyVar]);
const modelOf = (env, key) => (env && env[PROVIDERS[key].modelVar]) || PROVIDERS[key].model;
// Model ids are "gemini:<model>" / "groq:<model>", so they never collide with Workers AI ids.
export const providerModelId = (env, key) => `${key}:${modelOf(env, key)}`;
export function providerOf(id) {
  const k = typeof id === 'string' ? id.split(':')[0] : '';
  return Object.hasOwn(PROVIDERS, k) && id.includes(':') ? k : null;
}
// "Gemini 2.5 Flash", "GPT-OSS 120B (Groq)"
export function providerModelName(id) {
  const key = providerOf(id);
  if (!key) return id;
  const m = id.slice(key.length + 1);
  if (key === 'gemini') return m.replace(/^gemini-/, 'Gemini ').replace(/-/g, ' ').replace(/\b([a-z])/g, (c) => c.toUpperCase());
  const short = m.split('/').pop().replace(/^gpt-oss-/, 'GPT-OSS ').replace(/(\d+)b\b/i, '$1B');
  return `${short} (Groq)`;
}
export const providerLabel = (id) => (providerOf(id) ? PROVIDERS[providerOf(id)].label : null);

function openAiTools(tools) {
  return tools.map((t) => (t.type === 'function' ? t : { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

// One chat completion. Returns OpenAI-shaped JSON ({ choices, usage }), which textOf() and
// parseToolCalls() already read. Throws on HTTP errors (429 says "rate limit"), timeouts and bad JSON.
export async function runProvider(env, id, input, timeoutMs = TIMEOUT_MS) {
  const key = providerOf(id);
  if (!key || !providerConfigured(env, key)) throw new Error(`${key || 'provider'} is not configured`);
  const p = PROVIDERS[key];
  const model = id.slice(key.length + 1);
  const body = {
    model,
    messages: input.messages,
    max_tokens: input.max_tokens || 1500,
    temperature: input.temperature ?? 0.2,
    stream: false,
    ...p.extra(model),
    ...(input.tools && input.tools.length ? { tools: openAiTools(input.tools), tool_choice: 'auto' } : {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${p.base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${env[p.keyVar]}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(controller.signal.aborted ? `${p.label} timed out` : `${p.label} request failed: ${String((err && err.message) || err).slice(0, 80)}`);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 429) throw new Error(`${p.label} rate limit (HTTP 429)`);
  if (!res.ok) throw new Error(`${p.label} HTTP ${res.status}`);
  let out;
  try { out = await res.json(); } catch { throw new Error(`${p.label} returned invalid JSON`); }
  if (!out || !Array.isArray(out.choices)) throw new Error(`${p.label} returned no choices`);
  return out;
}
