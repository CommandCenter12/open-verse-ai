import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveAsk } from '../src/ask.js';
import { routeModel, modelChain } from '../src/general.js';

// Answers are slow when several models check the same question, so each question now goes
// to ONE model. "plus" (old Open Source+ merge) is still accepted and means Qwen alone.
const INDEX = JSON.parse(readFileSync(new URL('../src/knowledge-index.json', import.meta.url)));
const Q = '@cf/qwen/qwen3.8-27b', L = '@cf/meta/llama-4-scout-17b-16e-instruct';
const text = (t) => ({ choices: [{ message: { content: t } }] });
const ask = (AI, question, model = 'auto', extra = {}) => resolveAsk({ index: INDEX, question, topK: 3, sourcesOnly: false, model, log: { error() {} },
  env: { REPO_URL: 'x', AI }, reserveGeneral: async () => ({ ok: true }), ...extra });

test('plus now makes exactly one model call (Qwen), no combine step', async () => {
  const seen = [];
  const AI = { run: async (model, input) => { seen.push(model); assert.doesNotMatch(input.messages[0].content, /Open Source\+/); return text('Paris is the capital of France.'); } };
  const r = await ask(AI, 'What is the capital of France?', 'plus');
  assert.deepEqual(seen, [Q]);
  assert.equal(r.model, 'qwen3.8-27b');
  assert.equal(r.candidates, undefined);
  assert.equal(r.contributors, undefined);
});

test('auto: a plain fact question uses one fast model (Llama 4) and one call', async () => {
  const seen = [];
  const AI = { run: async (model) => { seen.push(model); return text('Paris.'); } };
  const r = await ask(AI, 'What is the capital of France?');
  assert.deepEqual(seen, [L]);
  assert.equal(r.route, 'general');
});

test('auto: numbers and reasoning go to Qwen alone', async () => {
  const seen = [];
  const AI = { run: async (model) => { seen.push(model); return text('L = 1.5 kg·m²/s'); } };
  const r = await ask(AI, 'A 2 kg mass spins at 3 rad/s on a 0.5 m radius. What is its angular momentum?');
  assert.ok(seen.every((m) => m === Q));
  assert.equal(r.route, 'reasoning');
});

test('trading-bot style verdict questions route to Qwen and keep the VERDICT first line', async () => {
  const AI = { run: async (model) => { assert.equal(model, Q); return text('VERDICT: REJECT\nRisk is too high.'); } };
  const r = await ask(AI, 'Should this trade be approved? Reply with VERDICT: APPROVE or VERDICT: REJECT on the first line.');
  assert.match(r.answer, /^VERDICT: REJECT/);
  assert.equal(r.model, 'qwen3.8-27b');
});

test('routing table', () => {
  assert.equal(routeModel('What is the capital of France?').key, 'llama4');
  assert.equal(routeModel('Write a short poem about rivers').key, 'llama4');
  assert.equal(routeModel('What is the weather in Paris today?').key, 'llama4');
  assert.equal(routeModel('Summarize this', { attachments: [{ name: 'a.txt', text: 'hi' }] }).key, 'llama4');
  assert.equal(routeModel('Solve x^2 - 4 = 0').key, 'qwen');
  assert.equal(routeModel('Explain why the sky is blue').key, 'qwen');
  // An operator override still wins for auto.
  assert.deepEqual(modelChain({ AI_MODEL: '@cf/x/y', AI_FALLBACK_MODEL: 'none' }, 'auto', 'hi'), ['@cf/x/y']);
});

test('a backup model is tried only when the first errors, at most 2 calls', async () => {
  const seen = [];
  const AI = { run: async (model) => { seen.push(model); throw new Error('down'); } };
  const r = await ask(AI, 'What is the capital of France?');
  assert.equal(seen.length, 2);
  assert.equal(r.answered, false);
  assert.equal(r.general_unavailable, 'error');
});
