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

test('prose before or after a call, and trailing commas, still become calls', () => {
  assert.deepEqual(textToolCalls('First, I\'ll search for the Doc: [search_docs(query="why dogs are the best"),]', ALL), [{ name: 'search_docs', args: { query: 'why dogs are the best' } }]);
  assert.deepEqual(textToolCalls('[read_current_tab, edit_page(request="x"),]', ALL), [{ name: 'read_current_tab', args: {} }, { name: 'edit_page', args: { request: 'x' } }]);
  assert.deepEqual(textToolCalls('Sure. [read_current_tab, edit_doc(request="Add a dogs section")] Done soon.', ALL), [{ name: 'read_current_tab', args: {} }, { name: 'edit_page', args: { request: 'Add a dogs section' } }]);
  assert.deepEqual(textToolCalls('Let me look: read_current_tab()', ALL), [{ name: 'read_current_tab', args: {} }]);
  // In prose, only tools actually offered count.
  assert.equal(textToolCalls('Try [run_shell(cmd="ls")] first.', ALL), null);
  assert.equal(textToolCalls('First: [search_docs(query="x")]', ['read_current_tab']), null);
});

test('ordinary answers are not mistaken for tool calls', () => {
  for (const t of ['Dogs are the best because they are loyal.', 'Hello', '[Yes]', '[1, 2, 3]', '{"price": 12}', 'web_search is a tool I have.', '']) {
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

test('"edit this doc" on an open Google Doc works on that doc, not search_docs', async () => {
  const DB = d1();
  const calls = [];
  const replies = [text('First, I\'ll search for the Doc: [search_docs(query="why dogs are the best"),]')];
  const AI = { run: async (model, input) => { calls.push({ model, input }); return replies[calls.length - 1] ?? text('done'); } };
  const env = { DB, AI, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '' };
  const k = generateKey();
  DB.raw.prepare('INSERT INTO api_keys (key_hash, prefix, created_at, scope, label) VALUES (?, ?, ?, ?, ?)').run(await sha256Hex(k), k.slice(0, 12), new Date().toISOString(), 'owner', null);
  const docUrl = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit';
  const post = async (body) => (await worker.fetch(new Request('http://api.test/v1/agent', { method: 'POST', headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil: () => {} })).json();
  const r = await post({ messages: [{ role: 'user', content: 'edit this doc: add why dogs are the best' }], client_tools: CLIENT_TOOL_NAMES, model: 'llama4', tab: { title: 'Dogs - Google Docs', url: docUrl } });
  assert.equal(r.done, false);
  assert.deepEqual(r.calls.map((c) => c.name), ['read_current_tab']);
  const sys = calls[0].input.messages[0].content;
  assert.match(sys, /current tab IS a Google Doc \(doc_id 1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789\)/);
  assert.match(sys, /Never search_docs for it/);
  // Asking for a different doc by name still searches.
  replies.push(text('[search_docs(query="biology notes")]'));
  const r2 = await post({ messages: [{ role: 'user', content: 'find my doc called biology notes' }], client_tools: CLIENT_TOOL_NAMES, model: 'llama4', tab: { title: 'Dogs', url: docUrl } });
  assert.deepEqual(r2.calls.map((c) => c.name), ['search_docs']);
});

async function ownerSetup(replies) {
  const DB = d1();
  const calls = [];
  const AI = { run: async (model, input) => { calls.push({ model, input }); const r = replies[calls.length - 1] ?? text('done'); return typeof r === 'function' ? r(model) : r; } };
  const env = { DB, AI, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '' };
  const k = generateKey();
  DB.raw.prepare('INSERT INTO api_keys (key_hash, prefix, created_at, scope, label) VALUES (?, ?, ?, ?, ?)').run(await sha256Hex(k), k.slice(0, 12), new Date().toISOString(), 'owner', null);
  const post = async (body) => (await worker.fetch(new Request('http://api.test/v1/agent', { method: 'POST', headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil: () => {} })).json();
  return { calls, post };
}
const DOC = '1zLYo8lx7QJ1p-NZ69qybxz84jXu9fT2Yrj8aHIXYNC4';
const docTab = { title: 'Dogs - Google Docs', url: `https://docs.google.com/document/d/${DOC}/edit` };
const msgs = [{ role: 'user', content: 'Write on the doc about why dogs are the best' }];

test('auto agent turns with page tools try fast Gemma first; without them Qwen goes first', async () => {
  let s = await ownerSetup([{ tool_calls: [{ name: 'read_current_tab', arguments: {} }] }]);
  let r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab });
  assert.equal(s.calls[0].model, '@cf/google/gemma-4-26b-a4b-it');
  assert.deepEqual(r.calls.map((c) => c.name), ['read_current_tab']);
  // Gemma fails: Qwen is the backup.
  s = await ownerSetup([() => { throw new Error('boom'); }, { tool_calls: [{ name: 'list_controls', arguments: {} }] }]);
  r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab });
  assert.deepEqual(s.calls.map((c) => c.model), ['@cf/google/gemma-4-26b-a4b-it', '@cf/qwen/qwen3.8-27b']);
  // Browser turns ask the fast model for fewer tokens; Qwen keeps room to think.
  assert.deepEqual(s.calls.map((c) => c.input.max_tokens), [2048, 4096]);
  assert.deepEqual(r.calls.map((c) => c.name), ['list_controls']);
  // No page tools on offer (an older extension, or docs-only): Qwen, which calls tools natively, first.
  s = await ownerSetup([{ tool_calls: [{ name: 'read_doc', arguments: { doc_id: DOC } }] }]);
  await s.post({ messages: msgs, client_tools: ['read_doc', 'edit_doc'], tab: docTab });
  assert.equal(s.calls[0].model, '@cf/qwen/qwen3.8-27b');
  assert.equal(s.calls[0].input.max_tokens, 4096);
});

test('a bare edit_doc(...) line followed by a fake "edit has been made" runs the edit', async () => {
  const { post } = await ownerSetup([text(`edit_doc(doc_id="${DOC}", text="Dogs are loyal.")\nThe edit has been made to the Google Doc.`)]);
  const r = await post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab, model: 'llama4' });
  assert.equal(r.done, false);
  assert.deepEqual(r.calls.map((c) => [c.name, c.args]), [['edit_doc', { doc_id: DOC, text: 'Dogs are loyal.', mode: 'append' }]]);
});

test('"I edited it" with no tool run is retried with Qwen, then never shown as done', async () => {
  // Retry works: Qwen calls the tool.
  let s = await ownerSetup([text('The edit has been made to the Google Doc.'), { tool_calls: [{ name: 'edit_doc', arguments: { text: 'Dogs are loyal.' } }] }]);
  let r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab, model: 'llama4' });
  assert.equal(s.calls[1].model, '@cf/qwen/qwen3.8-27b');
  assert.match(s.calls[1].input.messages[0].content, /NO tool ran/);
  assert.deepEqual(r.calls.map((c) => [c.name, c.args.mode]), [['edit_doc', 'append']]);
  // Still lying: the user gets an honest answer.
  s = await ownerSetup([text("I've added a section about dogs to your doc."), text('Done! The document has been updated.'), text('Done.'), text('The edit has been made.')]);
  r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab, model: 'llama4' });
  assert.equal(r.done, true);
  assert.match(r.answer, /didn't change anything/);
  // A real, successful edit this turn makes the same words true.
  s = await ownerSetup([text("I've added a section about dogs to your doc.")]);
  r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab, steps: [{ name: 'edit_doc', args: { mode: 'append', text: 'x' }, result: { edited: true } }] });
  assert.match(r.answer, /added a section/);
  // A failed edit doesn't count.
  s = await ownerSetup([text('The edit has been made.'), text('The edit has been made.'), text('x'), text('x')]);
  r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab, steps: [{ name: 'edit_doc', args: { mode: 'append', text: 'x' }, result: { error: 'Google sign-in expired.' } }] });
  assert.match(r.answer, /didn't change anything/);
});

test('the open doc id reaches the prompt from the tab URL, or from read_current_tab', async () => {
  const s = await ownerSetup([text('ok')]);
  await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, steps: [{ name: 'read_current_tab', args: {}, result: { kind: 'google_doc', doc_id: DOC, title: 'Dogs', text: 'hi' } }] });
  assert.match(s.calls[0].input.messages[0].content, new RegExp(`current tab IS a Google Doc \\(doc_id ${DOC}\\)`));
});

test('a quiet model after real tool steps reports what happened, not "couldn\'t finish"', async () => {
  const { summarizeSteps } = await import('../src/agent.js');
  assert.match(summarizeSteps([{ name: 'edit_doc', args: { mode: 'append', text: 'x' }, result: { edited: true, title: 'Dogs' } }]), /Done: I added to "Dogs"/);
  assert.match(summarizeSteps([{ name: 'edit_page', args: { request: 'x' }, result: { error: 'This page has no readable text.' } }]), /couldn't make the change: This page has no readable text/);
  assert.equal(summarizeSteps([{ name: 'read_current_tab', args: {}, result: { text: 'hi' } }]), '');
  const s = await ownerSetup([text(''), text(''), text(''), text('')]);
  const r = await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, tab: docTab, steps: [{ name: 'edit_doc', args: { mode: 'append', text: 'x' }, result: { edited: true, title: 'Dogs' } }] });
  assert.match(r.answer, /Done: I added to "Dogs"/);
  assert.equal(s.calls[0].input.max_tokens, 2048); // Gemma on a turn with page tools
  const sys = s.calls[0].input.messages[0].content;
  assert.match(sys, /becomes real Google Docs formatting/);
  assert.match(sys, /call edit_doc with mode "append"/);
});

test('a turned-on skill shapes the writing in docs too', async () => {
  const s = await ownerSetup([text('ok')]);
  await s.post({ messages: msgs, client_tools: CLIENT_TOOL_NAMES, skill: { name: 'Pirate', instructions: 'Write like a pirate, with numbered lists.' } });
  const sys = s.calls[0].input.messages[0].content;
  assert.match(sys, /It sets HOW you write/);
  assert.match(sys, /any text you put into a document/);
  assert.match(sys, /Write like a pirate/);
});
