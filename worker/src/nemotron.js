// NVIDIA Nemotron 3 Ultra through NVIDIA's OpenAI-compatible API (build.nvidia.com).
// Used only for reading attached documents, writing/drafting, and coding questions,
// and as an extra voice in Open Source+. It is not the base model: the free NVIDIA key
// is rate-limited and the model is slower, so any error falls back to Workers AI.
// With no NVIDIA_API_KEY secret, nothing here runs and /v1/ask behaves as before.

export const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const NEMOTRON_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
export const NEMOTRON = {
  key: 'nemotron',
  name: 'Nemotron 3 Ultra',
  maker: 'NVIDIA',
  note: 'Used automatically for attached documents, writing and coding. Rate-limited free key; falls back to Workers AI on any error.',
  used_for: ['documents', 'writing', 'coding'],
};
const TIMEOUT_MS = 40000;

// Nemotron 3.5 Super VL: NVIDIA's vision-language model (images + text, tool calls). The extension
// agent uses it for turns that need sight or detail, and look_at_page uses it to read screenshots.
// Same key and endpoint as above; override the id with NVIDIA_VL_MODEL.
export const NEMOTRON_VL_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const NEMOTRON_VL = { key: 'nemotron_vl', id: NEMOTRON_VL_MODEL, name: 'Nemotron 3.5 Super VL', maker: 'NVIDIA' };
export function nemotronVLModel(env) {
  return (env && env.NVIDIA_VL_MODEL) || NEMOTRON_VL_MODEL;
}

export function nemotronConfigured(env) {
  return Boolean(env && env.NVIDIA_API_KEY) && env.NEMOTRON_ENABLED !== 'false';
}

export function nemotronModel(env) {
  return (env && env.NVIDIA_MODEL) || NEMOTRON_MODEL;
}

export function isNemotron(env, model) {
  return model === nemotronModel(env);
}
export function isNemotronVL(env, model) {
  return model === nemotronVLModel(env);
}

const CODE_RE = new RegExp(
  [
    '```',
    '\\b(code|coding|program(ming)?|debug\\w*|refactor\\w*|compil(e|er|ing)|stack ?trace|traceback|syntax error|unit tests?|regex|regular expression)\\b',
    '\\b(python|javascript|typescript|java|kotlin|swift|rust|golang|c\\+\\+|c#|php|ruby|sql|bash|shell script|powershell|html|css|react|node\\.?js|npm|git|docker|json|yaml|arduino|matlab|verilog|vhdl|plc|ladder logic)\\b',
    '\\b(write|fix|make|build|create|implement)\\b.{0,40}\\b(function|script|program|class|method|query|app|endpoint|loop)\\b',
  ].join('|'),
  'i'
);
const WRITING_RE = new RegExp(
  [
    '\\b(write|draft|compose|rewrite|re-write|proofread|polish|edit|improve|summari[sz]e|outline)\\b.{0,60}\\b(essay|letter|e-?mail|report|document|doc|memo|proposal|article|blog|post|cover letter|resume|cv|speech|story|paragraph|summary|readme|documentation|press release|announcement|bio|statement|policy|contract|agenda|minutes|newsletter|plan|spec|guide|manual|introduction|conclusion)\\b',
    '^\\s*(please\\s+)?(draft|compose)\\b',
  ].join('|'),
  'i'
);

// Which of Nemotron's jobs a question is, or null. Attached files win (reading documents).
export function nemotronIntent(question, attachments = []) {
  if (attachments.length) return 'documents';
  if (CODE_RE.test(question)) return 'coding';
  if (WRITING_RE.test(question)) return 'writing';
  return null;
}

// Workers AI style tools ({ name, description, parameters }) → OpenAI style.
function openAiTools(tools) {
  return tools.map((t) => (t.type === 'function' ? t : { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

// One chat completion. Returns the OpenAI-shaped JSON ({ choices: [...] }), which textOf()
// and parseToolCalls() already read. Throws on HTTP errors, rate limits and timeouts.
// Error messages never contain the key.
export async function runNemotron(env, input, timeoutMs = Number(env.NEMOTRON_TIMEOUT_MS) || TIMEOUT_MS) {
  if (!nemotronConfigured(env)) throw new Error('Nemotron is not configured');
  const body = {
    model: input.model || nemotronModel(env),
    messages: input.messages,
    max_tokens: input.max_tokens || 1500,
    temperature: input.temperature ?? 0.2,
    top_p: 0.95,
    stream: false,
    // Hidden reasoning off: much faster, and answers can't be eaten by the thinking budget.
    chat_template_kwargs: { enable_thinking: false },
    ...(input.tools && input.tools.length ? { tools: openAiTools(input.tools), tool_choice: 'auto' } : {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${env.NVIDIA_BASE_URL || NVIDIA_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${env.NVIDIA_API_KEY}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(controller.signal.aborted ? 'Nemotron timed out' : `Nemotron request failed: ${String((err && err.message) || err).slice(0, 80)}`);
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 429) throw new Error('Nemotron rate limit (HTTP 429)');
  if (!res.ok) throw new Error(`Nemotron HTTP ${res.status}`);
  let out;
  try { out = await res.json(); } catch { throw new Error('Nemotron returned invalid JSON'); }
  if (!out || !Array.isArray(out.choices)) throw new Error('Nemotron returned no choices');
  return out;
}
