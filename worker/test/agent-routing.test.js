// Extension agent routing: Llama 3.3 (Workers AI) for fast text/tool turns, Nemotron 3.5 Super VL
// (NVIDIA's API) for turns that need sight or detail, and the usage block the side panel shows.
// The NVIDIA call is always a stub: tests never touch the network.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { agentStep, wantsDetail, CLIENT_TOOL_NAMES } from '../src/agent.js';
import { lookAt } from '../src/vision.js';
import { NEMOTRON_VL_MODEL } from '../src/nemotron.js';

const LLAMA33 = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const KEY = 'nvapi-test-not-a-real-key';
const okJson = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
afterEach(() => { delete globalThis.__fetchStub; });

function stubNvidia(reply) {
  const calls = [];
  globalThis.__fetchStub = async (url, init) => {
    assert.match(url, /^https:\/\/integrate\.api\.nvidia\.com\/v1\/chat\/completions$/);
    const body = JSON.parse(init.body);
    calls.push(body);
    return reply(body, calls.length);
  };
  return calls;
}
const workers = (reply) => { const seen = []; return { seen, AI: { run: async (model, input) => { seen.push({ model, input }); return reply(model, input); } } }; };
const step = (env, q, extra = {}) => agentStep(env, {
  messages: [{ role: 'user', content: q }], clientTools: CLIENT_TOOL_NAMES, steps: [], model: 'auto', profile: null, tab: null, skill: null, ...extra,
}, { reserve: async () => ({ ok: true, used: 7, limit: 400 }) });

test('wantsDetail: pictures, look_at_page and big or table forms need the vision model', () => {
  const m = (t) => [{ role: 'user', content: t }];
  assert.equal(wantsDetail(m('fill in this form')), false);
  assert.equal(wantsDetail(m('what does the chart on this page show?')), true);
  assert.equal(wantsDetail(m('fill in the table')), true);
  assert.equal(wantsDetail(m('go on'), [{ name: 'look_at_page', args: {}, result: { description: 'x' } }]), true);
  const ctl = (n, context) => Array.from({ length: n }, (_, i) => ({ ref: i + 1, kind: 'radio', label: 'x', ...(context ? { context } : {}) }));
  assert.equal(wantsDetail(m('go on'), [{ name: 'list_controls', args: {}, result: { controls: ctl(5) } }]), false);
  assert.equal(wantsDetail(m('go on'), [{ name: 'list_controls', args: {}, result: { controls: ctl(25) } }]), true);
  assert.equal(wantsDetail(m('go on'), [{ name: 'list_controls', args: {}, result: { controls: ctl(6, 'Monday / Lunch') } }]), true);
});

test('with an NVIDIA key: plain tool turns go to Llama 3.3, detail turns to Nemotron VL', async () => {
  const nv = stubNvidia(() => okJson({ choices: [{ message: { content: '', tool_calls: [{ type: 'function', function: { name: 'look_at_page', arguments: '{"question":"chart"}' } }] } }], usage: { prompt_tokens: 900, completion_tokens: 40 } }));
  const w = workers(() => ({ tool_calls: [{ name: 'list_controls', arguments: {} }], usage: { prompt_tokens: 800, completion_tokens: 20 } }));
  const env = { AI: w.AI, NVIDIA_API_KEY: KEY };
  let r = await step(env, 'fill in this sign-up form');
  assert.equal(w.seen[0].model, LLAMA33);
  assert.equal(nv.length, 0);
  assert.deepEqual(r.calls.map((c) => c.name), ['list_controls']);
  assert.deepEqual(r.usage, { model: 'Llama 3.3 70B', provider: 'Workers AI', models: ['Llama 3.3 70B'], calls: 1, prompt_tokens: 800, completion_tokens: 20, total_tokens: 820, ai_today: 7, ai_limit: 400 });
  r = await step(env, 'what does the chart show?');
  assert.equal(nv.length, 1);
  assert.equal(nv[0].model, NEMOTRON_VL_MODEL);
  assert.deepEqual(nv[0].chat_template_kwargs, { enable_thinking: false });
  assert.ok(nv[0].tools.some((t) => t.function.name === 'page_action'));
  assert.deepEqual(r.calls.map((c) => c.name), ['look_at_page']);
  assert.equal(r.usage.model, 'Nemotron 3.5 Super VL');
  assert.equal(r.usage.provider, 'NVIDIA');
  assert.equal(r.usage.total_tokens, 940);
});

test('Nemotron VL failing falls back to Llama 3.3, and the other way round', async () => {
  stubNvidia(() => new Response('{}', { status: 429 }));
  let w = workers(() => ({ response: 'It is a bar chart of sales.' }));
  let r = await step({ AI: w.AI, NVIDIA_API_KEY: KEY }, 'what does the chart show?');
  assert.equal(r.answer, 'It is a bar chart of sales.');
  assert.equal(r.usage.model, 'Llama 3.3 70B');
  const nv = stubNvidia(() => okJson({ choices: [{ message: { content: 'Paris.' } }] }));
  w = workers(() => { throw new Error('Workers AI timed out'); });
  r = await step({ AI: w.AI, NVIDIA_API_KEY: KEY }, 'what is the capital of France?');
  assert.equal(r.answer, 'Paris.');
  assert.equal(nv.length, 1);
});

test('only Llama 3.3 and Nemotron VL run on auto agent turns', async () => {
  stubNvidia(() => okJson({ choices: [{ message: { content: 'ok' } }] }));
  const w = workers(() => ({ response: '' })); // quiet model: the loop asks again
  await step({ AI: w.AI, NVIDIA_API_KEY: KEY }, 'hello');
  assert.ok(w.seen.every((c) => c.model === LLAMA33));
  const w2 = workers(() => ({ response: 'hi' }));
  await step({ AI: w2.AI }, 'hello');
  assert.deepEqual(w2.seen.map((c) => c.model), [LLAMA33]);
});

test('look_at_page reads screenshots with Nemotron VL, falling back to Llama 4 Scout', async () => {
  const img = 'data:image/png;base64,' + 'A'.repeat(100);
  const nv = stubNvidia(() => okJson({ choices: [{ message: { content: 'A form with three questions.' } }], usage: { prompt_tokens: 1000, completion_tokens: 10 } }));
  let r = await lookAt({ AI: { run: async () => { throw new Error('should not run'); } }, NVIDIA_API_KEY: KEY }, { image: img, question: 'What is on screen?' });
  assert.equal(r.model, 'Nemotron 3.5 Super VL');
  assert.equal(r.usage.total_tokens, 1010);
  assert.deepEqual(nv[0].messages[1].content[1], { type: 'image_url', image_url: { url: img } });
  stubNvidia(() => new Response('{}', { status: 500 }));
  r = await lookAt({ AI: { run: async () => ({ response: 'A table.' }) }, NVIDIA_API_KEY: KEY }, { image: img, question: 'x' });
  assert.equal(r.model, 'Llama 4 Scout 17B');
  r = await lookAt({ AI: { run: async () => ({ response: 'A table.' }) } }, { image: img, question: 'x' });
  assert.equal(r.model, 'Llama 4 Scout 17B');
});

test('model failures become clear errors, not a bare "Something went wrong"', async () => {
  // Workers AI daily allowance (error 4006): no backup is tried, and the caller gets the daily-limit error.
  let w = workers(() => { throw new Error('AiError: 4006: you have used up your daily free allocation of 10,000 neurons'); });
  await assert.rejects(step({ AI: w.AI }, 'hello'), (e) => e.code === 'ai_daily_limit');
  assert.equal(w.seen.length, 1);
  // Any other failure: Qwen is tried as the backup, then a 502 that says what happened.
  w = workers(() => { throw new Error('AiError: 5021: The input is too long for the context window'); });
  await assert.rejects(step({ AI: w.AI }, 'hello'), (e) => e.status === 502 && /more page text than it can read/.test(e.message));
  assert.deepEqual(w.seen.map((c) => c.model), [LLAMA33, '@cf/qwen/qwen3.8-27b']);
});

test('Llama 3.3 gets a smaller tool-result budget, and older control lists shrink to a note', async () => {
  const big = { controls: Array.from({ length: 60 }, (_, i) => ({ ref: i + 1, kind: 'field:text', label: 'Question number ' + i + ' '.padEnd(200, 'x') })) };
  const steps = [
    { name: 'list_controls', args: {}, result: big },
    { name: 'page_action', args: { action: 'click', ref: 1 }, result: { ok: true } },
    { name: 'list_controls', args: {}, result: big },
  ];
  const w = workers(() => ({ response: 'done' }));
  await step({ AI: w.AI }, 'go on', { steps });
  const sys = w.seen[0].input.messages[0].content;
  assert.match(sys, /Older control list, replaced by a newer list_controls below/);
  assert.ok(sys.length < 9146 + 28000 + 3000, `system prompt ${sys.length} chars`);
});

test('Workers AI daily allowance used up: Nemotron (own NVIDIA allowance) answers when its key is set', async () => {
  const nv = stubNvidia(() => okJson({ choices: [{ message: { content: 'Here you go.' } }] }));
  const w = workers(() => { throw new Error('AiError: 4006: you have used up your daily free allocation of 10,000 neurons'); });
  const r = await step({ AI: w.AI, NVIDIA_API_KEY: KEY }, 'hello');
  assert.equal(r.answer, 'Here you go.');
  assert.equal(r.usage.provider, 'NVIDIA');
  assert.equal(w.seen.length, 1);
  assert.equal(nv.length, 1);
});

test('the daily-limit message says how long until the reset', async () => {
  const { untilReset, dailyLimitMessage } = await import('../src/ratelimit.js');
  assert.equal(untilReset(new Date('2026-12-13T07:50:00Z')).text, 'about 16 h 10 min');
  assert.equal(untilReset(new Date('2026-12-13T21:58:00Z')).text, 'about 2 hours');
  assert.equal(untilReset(new Date('2026-12-13T23:40:00Z')).text, 'about 20 minutes');
  assert.match(dailyLimitMessage(new Date('2026-12-13T21:00:00Z')), /resets in about 3 hours \(00:00 UTC\)/);
});
