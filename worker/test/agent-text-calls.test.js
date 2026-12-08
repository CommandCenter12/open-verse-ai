import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1 } from './helpers/d1.mjs';
import worker from '../src/index.js';
import { generateKey, sha256Hex } from '../src/keys.js';
import { textToolCalls } from '../src/tools.js';
import { CLIENT_TOOL_NAMES } from '../src/agent.js';

const ALL = ['web_search', 'get_weather', 'get_stock_quote', 'calculate', 'get_portfolio_status', ...CLIENT_TOOL_NAMES];

test('Llama-style [tool(...)] text becomes real calls', () => {
  assert.deepEqual(textToolCalls('[read_current_tab, edit_doc(request="Write about why dogs are the best")]', ALL), [
    { name: 'read_current_tab', args: {} },
    { name: 'edit_page', args: { request: 'Write about why dogs are the best' } },
  ]);
  assert.deepEqual(textToolCalls('<|python_start|>web_search(query="NVDA earnings date")<|python_end|>', ALL), [{ name: 'web_search', args: { query: 'NVDA earnings date' } }]);
  assert.deepEqual(textToolCalls("[get_stock_quote('AAPL')]", ALL), [{ name: 'get_stock_quote', args: { symbol: 'AAPL' } }]);
  assert.deepEqual(textToolCalls('[edit_doc(mode="append", text="Dogs are loyal.\\nThe end.")]', ALL), [{ name: 'edit_doc', args: { mode: 'append', text: 'Dogs are loyal.\nThe end.' } }]);
  assert.deepEqual(textToolCalls('{"name": "web_search", "parameters": {"query": "rates"}}', ALL), [{ name: 'web_search', args: { query: 'rates' } }]);
  assert.deepEqual(textToolCalls('[{"name":"read_current_tab","arguments":"{}"}]', ALL), [{ name: 'read_current_tab', args: {} }]);
  assert.deepEqual(textToolCalls('<function=calculate>{"expression":"2+2"}</function>', ALL), [{ name: 'calculate', args: { expression: '2+2' } }]);
  assert.deepEqual(textToolCalls('```python\nread_current_tab()\n```', ALL), [{ name: 'read_current_tab', args: {} }]);
});

test('edit_doc(request=…) stays edit_doc only when it has real text; unknown tools are dropped', () => {
  assert.deepEqual(textToolCalls('[edit_doc(request="x y z")]', ['edit_doc']), [{ name: 'edit_doc', args: { request: 'x y z' } }]);
  assert.deepEqual(textToolCalls('[run_shell(cmd="rm -rf /")]', ALL), []);
});

test('ordinary answers are not mistaken for tool calls', () => {
  for (const t of ['Dogs are the best because they are loyal.', 'Hello', '[Yes]', 'Use read_current_tab() to read it, then edit.', '[1, 2, 3]', '{"price": 12}', 'web_search is a tool I have.', '']) {
    assert.equal(textToolCalls(t, ALL), null, t);
  }
});

const text = (t) => ({ response: t });
test('/v1/agent runs tool calls that Llama printed as text instead of showing them', async () => {
  const DB = d1();
  const calls = [];
  const replies = [text('[read_current_tab, edit_doc(request="Write about why dogs are the best")]'), text('Done: I added a section on why dogs are the best.')];
  const AI = { run: async (model, input) => { calls.push({ model, input }); return replies[calls.length - 1] ?? text('done'); } };
  const env = { DB, AI, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '' };
  const k = generateKey();
  DB.raw.prepare('INSERT INTO api_keys (key_hash, prefix, created_at, scope, label) VALUES (?, ?, ?, ?, ?)').run(await sha256Hex(k), k.slice(0, 12), new Date().toISOString(), 'owner', null);
  const post = async (body) => {
    const res = await worker.fetch(new Request('http://api.test/v1/agent', { method: 'POST', headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil: () => {} });
    return res.json();
  };
  const messages = [{ role: 'user', content: 'Write on the doc google about why dogs are the best' }];
  const r1 = await post({ messages, client_tools: CLIENT_TOOL_NAMES, model: 'llama4' });
  assert.equal(r1.done, false);
  assert.deepEqual(r1.calls.map((c) => [c.name, c.args]), [['read_current_tab', {}], ['edit_page', { request: 'Write about why dogs are the best' }]]);
  assert.equal(calls[0].model, '@cf/meta/llama-4-scout-17b-16e-instruct');
  const steps = r1.calls.map((c) => ({ name: c.name, args: c.args, result: { ok: true } }));
  const r2 = await post({ messages, steps, client_tools: CLIENT_TOOL_NAMES, model: 'llama4' });
  assert.equal(r2.done, true);
  assert.match(r2.answer, /dogs are the best/);
  assert.doesNotMatch(r2.answer, /edit_doc\(/);
});
