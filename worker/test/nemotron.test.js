// Nemotron 3 Ultra (NVIDIA API) for attached documents, writing and coding, with fallback to
// the Workers AI chain. The NVIDIA call is always a stub here: tests never touch the network.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveAsk } from '../src/ask.js';
import { nemotronIntent, NEMOTRON_MODEL } from '../src/nemotron.js';
import { generateKey, sha256Hex } from '../src/keys.js';
import { d1 } from './helpers/d1.mjs';
import worker from '../src/index.js';

const INDEX = JSON.parse(readFileSync(new URL('../src/knowledge-index.json', import.meta.url)));
const KEY = 'nvapi-test-not-a-real-key';
const Q = '@cf/qwen/qwen3.8-27b', L = '@cf/meta/llama-4-scout-17b-16e-instruct', G = '@cf/google/gemma-4-26b-a4b-it';
const text = (t) => ({ choices: [{ message: { content: t } }] });
const okJson = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

// Records every NVIDIA call; `reply` decides the response.
function stubNvidia(reply) {
  const calls = [];
  globalThis.__fetchStub = async (url, init) => {
    assert.match(url, /^https:\/\/integrate\.api\.nvidia\.com\/v1\/chat\/completions$/);
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    return reply(body, calls.length);
  };
  return calls;
}
afterEach(() => { delete globalThis.__fetchStub; });

const workersAI = (seen = []) => ({ run: async (model, input) => {
  seen.push(model);
  if (/You are Open Source\+/.test(input.messages[0].content)) return text('Combined answer. Models: agreed.');
  return text(`answer from ${model}`);
} });

const ask = (question, { env = {}, AI = workersAI(), ...rest } = {}) => resolveAsk({
  index: INDEX, question, topK: 3, sourcesOnly: false, log: { error() {} },
  env: { REPO_URL: 'x', AI, ...env }, reserveGeneral: async () => ({ ok: true }), ...rest,
});

test('intent detection: documents, coding, writing, and everything else', () => {
  assert.equal(nemotronIntent('What does this say?', [{ name: 'a.txt', text: 'hi' }]), 'documents');
  assert.equal(nemotronIntent('Write a Python function that reverses a list'), 'coding');
  assert.equal(nemotronIntent('Why does my JavaScript throw undefined is not a function?'), 'coding');
  assert.equal(nemotronIntent('Fix this:\n```\nfor i in range(3) print(i)\n```'), 'coding');
  assert.equal(nemotronIntent('Draft a cover letter for an internship'), 'writing');
  assert.equal(nemotronIntent('Can you write a short report on stepper motors?'), 'writing');
  assert.equal(nemotronIntent('What is the capital of France?'), null);
  assert.equal(nemotronIntent('How does a PID controller work?'), null);
  assert.equal(nemotronIntent('A 2 kg mass spins at 3 rad/s. What is its angular momentum?'), null);
});

test('no NVIDIA key: coding questions use the Workers AI chain exactly as before', async () => {
  const seen = [];
  const r = await ask('Write a Python function that reverses a list', { AI: workersAI(seen) });
  assert.deepEqual(seen, [Q]);
  assert.equal(r.model, 'qwen3.8-27b');
  assert.equal(r.route, 'reasoning'); // coding goes to the one reasoning model
});

test('coding question goes to Nemotron with a long-form prompt; code keeps its backslashes', async () => {
  const calls = stubNvidia(() => okJson(text('```python\nprint("a\\\\(b\\\\)")\n```\nThis prints a string.')));
  const seen = [];
  const r = await ask('Write a Python function that prints a regex', { env: { NVIDIA_API_KEY: KEY }, AI: workersAI(seen) });
  assert.equal(calls.length, 1);
  assert.deepEqual(seen, [], 'Workers AI not used');
  const { body, headers } = calls[0];
  assert.equal(body.model, NEMOTRON_MODEL);
  assert.equal(headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(body.max_tokens, 4096);
  assert.match(body.messages[0].content, /coding request: give complete, correct, working code/);
  assert.doesNotMatch(body.messages[0].content, /at most 150 words/);
  assert.equal(r.answered, true);
  assert.equal(r.mode, 'general');
  assert.equal(r.model, 'nemotron-3-ultra-550b-a55b');
  assert.equal(r.route, 'coding');
  assert.match(r.answer, /a\\\\\(b\\\\\)/, 'LaTeX clean-up not applied to code');
  assert.match(r.note, /NVIDIA's API/);
  assert.ok(!JSON.stringify(r).includes(KEY), 'key never appears in the response');
});

test('writing requests go to Nemotron and may be longer than 2,000 characters', async () => {
  const long = 'Dear hiring manager, '.repeat(200);
  const calls = stubNvidia(() => okJson(text(long)));
  const r = await ask('Draft a cover letter for a mechatronics internship', { env: { NVIDIA_API_KEY: KEY } });
  assert.equal(calls.length, 1);
  assert.equal(r.route, 'writing');
  assert.match(calls[0].body.messages[0].content, /write the complete piece/);
  assert.ok(r.answer.length > 2000);
});

test('attached documents go to Nemotron with the files in the message', async () => {
  const calls = stubNvidia(() => okJson(text('The memo says the launch moved to May (memo.txt).')));
  const r = await ask('When is the launch?', { env: { NVIDIA_API_KEY: KEY }, attachments: [{ name: 'memo.txt', text: 'Launch moved to May.' }] });
  assert.equal(r.route, 'documents');
  assert.match(calls[0].body.messages.at(-1).content, /<file name="memo.txt">\nLaunch moved to May\./);
  assert.match(r.answer, /May/);
});

test('Nemotron rate limit falls back to the normal Workers AI chain and says so', async () => {
  const calls = stubNvidia(() => new Response('{"error":"Too Many Requests"}', { status: 429 }));
  const seen = [];
  const r = await ask('Write a Python function that reverses a list', { env: { NVIDIA_API_KEY: KEY }, AI: workersAI(seen) });
  assert.equal(calls.length, 1);
  assert.deepEqual(seen, [Q]);
  assert.equal(r.model, 'qwen3.8-27b');
  assert.equal(r.fallback_from, 'nemotron-3-ultra-550b-a55b');
  assert.match(r.fallback_reason, /: rate_limited/);
  assert.ok(!JSON.stringify(r).includes(KEY));
});

test('Nemotron network error or bad response also falls back', async () => {
  globalThis.__fetchStub = async () => { throw new Error('connection reset'); };
  let r = await ask('Debug this bash script for me', { env: { NVIDIA_API_KEY: KEY } });
  assert.equal(r.model, 'qwen3.8-27b');
  assert.match(r.fallback_reason, /: error/);
  globalThis.__fetchStub = async () => okJson({ nope: true });
  r = await ask('Debug this bash script for me', { env: { NVIDIA_API_KEY: KEY } });
  assert.equal(r.model, 'qwen3.8-27b');
});

test('Workers AI daily limit is still reported when Nemotron also failed', async () => {
  stubNvidia(() => new Response('{}', { status: 429 }));
  const AI = { run: async () => { throw new Error('4006: you have used up your daily free allocation'); } };
  const r = await ask('Write a Python function that reverses a list', { env: { NVIDIA_API_KEY: KEY }, AI });
  assert.equal(r.general_unavailable, 'ai_daily_limit');
});

test('ordinary questions never call NVIDIA, even with the key set', async () => {
  const calls = stubNvidia(() => { throw new Error('should not be called'); });
  const r = await ask('What is the capital of France?', { env: { NVIDIA_API_KEY: KEY } });
  assert.equal(calls.length, 0);
  assert.equal(r.model, 'llama-4-scout-17b-16e-instruct'); // plain facts: the one fast model
});

test('NEMOTRON_ENABLED=false turns it off', async () => {
  const calls = stubNvidia(() => { throw new Error('should not be called'); });
  const r = await ask('Write a Python function', { env: { NVIDIA_API_KEY: KEY, NEMOTRON_ENABLED: 'false' } });
  assert.equal(calls.length, 0);
  assert.equal(r.model, 'qwen3.8-27b'); // coding: the one reasoning model
});

test('explicit model "nemotron" uses it for any question; without a key it falls back quietly', async () => {
  const calls = stubNvidia(() => okJson(text('Paris.')));
  let r = await ask('What is the capital of France?', { env: { NVIDIA_API_KEY: KEY }, model: 'nemotron' });
  assert.equal(calls.length, 1);
  assert.equal(r.model, 'nemotron-3-ultra-550b-a55b');
  assert.match(calls[0].body.messages[0].content, /at most 150 words/, 'normal prompt when no long-form intent');
  r = await ask('What is the capital of France?', { model: 'nemotron' });
  assert.equal(r.model, 'llama-4-scout-17b-16e-instruct');
  assert.equal(r.nemotron_unavailable, 'not_configured');
});

test('trading-bot style requests stay off Nemotron: VERDICT prompts and autoNemotron:false', async () => {
  const calls = stubNvidia(() => { throw new Error('should not be called'); });
  const q = 'Review this trade plan written in Python and answer with VERDICT: APPROVE or VERDICT: REJECT on the first line.';
  let r = await ask(q, { env: { NVIDIA_API_KEY: KEY } });
  assert.equal(r.model, 'qwen3.8-27b');
  r = await ask('Write a Python function that reverses a list', { env: { NVIDIA_API_KEY: KEY }, autoNemotron: false });
  assert.equal(r.model, 'qwen3.8-27b');
  assert.equal(calls.length, 0);
});

test('a key labelled "trading-bot" keeps the Workers AI path end to end', async () => {
  const calls = stubNvidia(() => { throw new Error('should not be called'); });
  const DB = d1();
  const key = generateKey();
  DB.raw.prepare("INSERT INTO api_keys (key_hash, prefix, label, created_at) VALUES (?, ?, 'trading-bot', ?)")
    .run(await sha256Hex(key), key.slice(0, 12), new Date().toISOString());
  const seen = [];
  const env = { DB, IP_SALT: 't', REPO_URL: 'x', AI: workersAI(seen), NVIDIA_API_KEY: KEY };
  const res = await worker.fetch(new Request('http://api.test/v1/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ question: 'Write a Python script to size this position', attachments: [{ name: 'chart.txt', text: 'AAPL up 2%' }] }),
  }), env, { waitUntil() {} });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(calls.length, 0);
  assert.deepEqual(seen, [Q]);
  assert.equal(body.model, 'qwen3.8-27b');
});

test('plus no longer merges models: one Qwen answer, Nemotron not called even with the key set', async () => {
  const calls = stubNvidia(() => okJson(text('Paris is the capital of France.')));
  const seen = [];
  const r = await ask('What is the capital of France?', { env: { NVIDIA_API_KEY: KEY }, AI: workersAI(seen), model: 'plus' });
  assert.equal(calls.length, 0);
  assert.deepEqual(seen, [Q]);
  assert.equal(r.model, 'qwen3.8-27b');
  assert.equal(r.contributors, undefined);
});

test('/v1/models and /v1/health report Nemotron', async () => {
  const env = { DB: d1(), IP_SALT: 't', AI: workersAI(), NVIDIA_API_KEY: KEY };
  const get = async (path, e) => (await worker.fetch(new Request(`http://api.test${path}`), e, { waitUntil() {} })).json();
  let m = await get('/v1/models', env);
  assert.equal(m.nemotron.available, true);
  assert.equal(m.nemotron.id, NEMOTRON_MODEL);
  assert.deepEqual(m.combined.members, ['qwen']); // plus = one model now
  assert.ok(!JSON.stringify(m).includes(KEY));
  m = await get('/v1/models', { ...env, NVIDIA_API_KEY: undefined });
  assert.equal(m.nemotron.available, false);
  assert.deepEqual(m.combined.members, ['qwen']);
  const h = await get('/v1/health', env);
  assert.equal(h.nemotron.enabled, true);
});
