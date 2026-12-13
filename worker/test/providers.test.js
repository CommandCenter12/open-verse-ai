// Google Gemini and Groq (OpenAI-compatible APIs) for the extension agent: routing order, fallbacks,
// tool calls, usage and screenshots. The HTTP calls are always stubs: tests never touch the network.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { agentStep, CLIENT_TOOL_NAMES } from '../src/agent.js';
import { lookAt } from '../src/vision.js';
import { providerModelName, providerOf } from '../src/providers.js';

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const LLAMA33 = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const keys = { GEMINI_API_KEY: 'gem-test-not-real', GROQ_API_KEY: 'gsk-test-not-real' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const toolReply = (name, args = {}, usage = { prompt_tokens: 1000, completion_tokens: 30 }) =>
  json({ choices: [{ message: { content: null, tool_calls: [{ id: 'x', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }], usage });
afterEach(() => { delete globalThis.__fetchStub; });

// replies: { [url]: (body, n) => Response }
function stub(replies) {
  const calls = [];
  globalThis.__fetchStub = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.Authorization });
    const r = replies[url];
    if (!r) throw new Error('unexpected ' + url);
    return r(body, calls.filter((c) => c.url === url).length);
  };
  return calls;
}
const workers = (reply = () => ({ response: 'from cloudflare' })) => { const seen = []; return { seen, AI: { run: async (model, input) => { seen.push(model); return reply(model, input); } } }; };
const step = (env, q, extra = {}) => agentStep(env, {
  messages: [{ role: 'user', content: q }], clientTools: CLIENT_TOOL_NAMES, steps: [], model: 'auto', profile: null, tab: null, skill: null, ...extra,
}, { reserve: async () => ({ ok: true, used: 3, limit: 400 }) });

test('model names and ids', () => {
  assert.equal(providerModelName('gemini:gemini-2.5-flash'), 'Gemini 2.5 Flash');
  assert.equal(providerModelName('groq:openai/gpt-oss-120b'), 'GPT-OSS 120B (Groq)');
  assert.equal(providerOf('@cf/meta/llama-3.3-70b-instruct-fp8-fast'), null);
  assert.equal(providerOf('groq:x'), 'groq');
});

test('Gemini answers tool turns first, with native tool calls, no thinking, and usage', async () => {
  const calls = stub({ [GEMINI_URL]: () => toolReply('list_controls') });
  const w = workers();
  const r = await step({ AI: w.AI, ...keys }, 'fill in this form');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'gemini-2.5-flash');
  assert.equal(calls[0].body.reasoning_effort, 'none');
  assert.equal(calls[0].auth, 'Bearer gem-test-not-real');
  assert.ok(calls[0].body.tools.some((t) => t.type === 'function' && t.function.name === 'page_action'));
  assert.equal(calls[0].body.tool_choice, 'auto');
  assert.deepEqual(r.calls.map((c) => c.name), ['list_controls']);
  assert.equal(w.seen.length, 0);
  assert.equal(r.usage.model, 'Gemini 2.5 Flash');
  assert.equal(r.usage.provider, 'Google Gemini');
  assert.equal(r.usage.total_tokens, 1030);
});

test('Gemini rate-limited (429): Groq answers; all down: the exact upstream errors, no Cloudflare', async () => {
  let calls = stub({ [GEMINI_URL]: () => json({ error: 'quota' }, 429), [GROQ_URL]: () => toolReply('list_controls', {}, { prompt_tokens: 500, completion_tokens: 10 }) });
  let r = await step({ AI: workers().AI, ...keys }, 'fill in this form');
  assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL, GROQ_URL]);
  assert.equal(calls[1].body.model, 'openai/gpt-oss-120b');
  assert.equal(calls[1].body.reasoning_effort, 'low');
  assert.equal(r.usage.provider, 'Groq');
  assert.equal(r.usage.model, 'GPT-OSS 120B (Groq)');
  stub({
    [GEMINI_URL]: () => json([{ error: { code: 429, message: 'You exceeded your current quota for gemini-2.5-flash.', status: 'RESOURCE_EXHAUSTED' } }], 429),
    [GROQ_URL]: () => json({ error: { message: 'Invalid API Key gsk-test-not-real', type: 'invalid_request_error' } }, 401),
  });
  const w = workers();
  await assert.rejects(step({ AI: w.AI, ...keys }, 'what is the capital of France?'), (e) => {
    assert.equal(e.status, 502);
    assert.match(e.message, /Google Gemini rate limit \(HTTP 429\): You exceeded your current quota for gemini-2\.5-flash\./);
    assert.match(e.message, /Groq HTTP 401: Invalid API Key \[key\]/);
    assert.doesNotMatch(e.message, /gsk-test-not-real/);
    return true;
  });
  assert.deepEqual(w.seen, []); // Cloudflare is skipped when outside keys are set
});

test('Cerebras and OpenRouter are extra fallbacks after Gemini and Groq', async () => {
  const CEREBRAS_URL = 'https://api.cerebras.ai/v1/chat/completions', OR_URL = 'https://openrouter.ai/api/v1/chat/completions';
  const calls = stub({
    [GEMINI_URL]: () => json({}, 503), [GROQ_URL]: () => json({}, 429),
    [CEREBRAS_URL]: () => json({}, 500),
    [OR_URL]: () => json({ choices: [{ message: { content: 'from openrouter' } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
  });
  const r = await step({ AI: workers().AI, ...keys, CEREBRAS_API_KEY: 'csk-test', OPENROUTER_API_KEY: 'sk-or-test' }, 'hello');
  assert.equal(r.answer, 'from openrouter');
  assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL, GROQ_URL, CEREBRAS_URL, OR_URL]);
  assert.equal(calls[2].body.model, 'gpt-oss-120b');
  assert.equal(calls[3].body.model, 'openrouter/free');
  assert.equal(r.usage.model, 'OpenRouter free model');
  assert.equal(r.usage.provider, 'OpenRouter');
});

test('picture turns: Gemini, then Nemotron VL, then Groq; plain turns never need NVIDIA first', async () => {
  const calls = stub({
    [GEMINI_URL]: () => json({}, 503),
    [NVIDIA_URL]: () => json({ choices: [{ message: { content: 'A bar chart.' } }] }),
    [GROQ_URL]: () => json({ choices: [{ message: { content: 'groq' } }] }),
  });
  const r = await step({ AI: workers().AI, ...keys, NVIDIA_API_KEY: 'nvapi-test' }, 'what does the chart show?');
  assert.equal(r.answer, 'A bar chart.');
  assert.deepEqual(calls.map((c) => c.url), [GEMINI_URL, NVIDIA_URL]);
});

test('only Groq set: Groq alone, never Cloudflare', async () => {
  stub({ [GROQ_URL]: () => json({ error: { message: 'Service unavailable' } }, 503) });
  const w = workers();
  await assert.rejects(step({ AI: w.AI, GROQ_API_KEY: 'gsk-test' }, 'hello'), /Groq HTTP 503: Service unavailable/);
  assert.deepEqual(w.seen, []);
});

test('look_at_page: Gemini reads the screenshot first', async () => {
  const img = 'data:image/png;base64,' + 'A'.repeat(100);
  const calls = stub({ [GEMINI_URL]: () => json({ choices: [{ message: { content: 'A form.' } }], usage: { prompt_tokens: 300, completion_tokens: 5 } }) });
  const r = await lookAt({ AI: workers().AI, ...keys }, { image: img, question: 'What is on screen?' });
  assert.equal(r.model, 'Gemini 2.5 Flash');
  assert.equal(r.usage.total_tokens, 305);
  assert.deepEqual(calls[0].body.messages[1].content[1], { type: 'image_url', image_url: { url: img } });
  assert.equal(calls[0].body.tools, undefined);
});

test('no Gemini or Groq key: the agent behaves as before (Llama 3.3, Qwen if it errors)', async () => {
  const w = workers((m) => { if (m === LLAMA33) throw new Error('boom'); return { response: 'qwen here' }; });
  const r = await step({ AI: w.AI }, 'hello');
  assert.equal(r.answer, 'qwen here');
  assert.deepEqual(w.seen, [LLAMA33, '@cf/qwen/qwen3.8-27b']);
});
