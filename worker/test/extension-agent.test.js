// The Chrome extension's agent helpers (extension/agent-tools.js): confirmation rules, Docs edit
// requests and the Drive title search query.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../extension/agent-tools.js';

const A = globalThis.OVAAgent;
const flat = { text: 'Title\nHello world.\n', end: 20 };

test('memory saves need a click only after the turn read outside text', () => {
  const save = { name: 'save_memory', args: { text: 'Prefers bullets' } };
  assert.equal(A.confirmFor(save, []), null);
  assert.equal(A.confirmFor(save, [{ name: 'get_portfolio_status' }]), null);
  assert.match(A.confirmFor(save, [{ name: 'read_current_tab' }]).title, /memory/);
  assert.ok(A.confirmFor(save, [{ name: 'web_search' }]));
});

test('doc overwrites always need a click; small appends only after outside text', () => {
  assert.match(A.confirmFor({ name: 'edit_doc', args: { mode: 'replace_all', text: 'x' } }, [], 'Essay').title, /Replace ALL.*"Essay"/);
  assert.ok(A.confirmFor({ name: 'edit_doc', args: { mode: 'replace_text', find: 'a', text: 'b' } }, []));
  assert.equal(A.confirmFor({ name: 'edit_doc', args: { mode: 'append', text: 'short note' } }, []), null);
  assert.ok(A.confirmFor({ name: 'edit_doc', args: { mode: 'append', text: 'x'.repeat(A.BIG_EDIT_CHARS + 1) } }, []));
  assert.ok(A.confirmFor({ name: 'edit_doc', args: { mode: 'append', text: 'summary' } }, [{ name: 'read_current_tab' }]));
  assert.equal(A.confirmFor({ name: 'create_doc', args: { title: 't', text: 'x' } }, [{ name: 'web_search' }]), null);
});

test('edit requests for each mode', () => {
  assert.deepEqual(A.editRequests(flat, { mode: 'append', text: 'More' }), [{ insertText: { location: { index: 19 }, text: '\nMore' } }]);
  assert.deepEqual(A.editRequests(flat, { mode: 'prepend', text: 'Top' }), [{ insertText: { location: { index: 1 }, text: 'Top\n' } }]);
  assert.deepEqual(A.editRequests(flat, { mode: 'replace_text', find: 'world', text: 'there' }), [{ replaceAllText: { containsText: { text: 'world', matchCase: true }, replaceText: 'there' } }]);
  assert.throws(() => A.editRequests(flat, { mode: 'replace_text', find: 'missing', text: 'x' }), /isn't in the doc/);
  assert.deepEqual(A.editRequests(flat, { mode: 'replace_all', text: 'New' }), [
    { deleteContentRange: { range: { startIndex: 1, endIndex: 19 } } }, { insertText: { location: { index: 1 }, text: 'New' } }]);
  assert.deepEqual(A.editRequests({ text: '\n', end: 2 }, { mode: 'replace_all', text: 'New' }), [{ insertText: { location: { index: 1 }, text: 'New' } }]);
  assert.throws(() => A.editRequests(flat, { mode: 'explode', text: 'x' }), /Unknown edit mode/);
});

test('Drive query escapes quotes and only finds Google Docs', () => {
  assert.equal(A.driveQuery("Bob's \\ plan"), "mimeType='application/vnd.google-apps.document' and trashed=false and name contains 'Bob\\'s \\\\ plan'");
  assert.equal(A.driveQuery(''), "mimeType='application/vnd.google-apps.document' and trashed=false");
});

test('edit_page on a Google Doc asks before overwrites, or after outside text', () => {
  assert.equal(A.confirmDocPlan([{ type: 'style', find: 'x', bold: true }, { type: 'insert', text: 'Hi' }], []), null);
  const q = A.confirmDocPlan([{ type: 'replace', find: 'teh', text: 'the' }, { type: 'insert', text: 'Summary' }], [], 'Essay');
  assert.match(q.title, /Make 2 changes to "Essay"/);
  assert.match(q.detail, /replace "teh" → the/);
  assert.ok(A.confirmDocPlan([{ type: 'insert', text: 'x' }], [{ name: 'web_search' }]));
  assert.equal(A.confirmDocPlan([], [{ name: 'web_search' }]), null);
});

test('markdown in edit_doc text becomes real Google Docs headings, bold and lists', () => {
  const md = '# Why Dogs Win\n\nDogs are **loyal** and *fun*.\n\n## Reasons\n- They love you\n- They protect you\n\n1. Walks\n2. Tricks';
  const reqs = A.editRequests({ text: '\n', end: 2 }, { mode: 'append', text: md });
  const ins = reqs[0].insertText;
  assert.equal(ins.location.index, 1);
  assert.equal(ins.text, 'Why Dogs Win\n\nDogs are loyal and fun.\n\nReasons\nThey love you\nThey protect you\n\nWalks\nTricks', 'no # or ** left, no blank first line');
  const at = (t) => 1 + ins.text.indexOf(t);
  const heads = reqs.filter((r) => r.updateParagraphStyle && r.updateParagraphStyle.paragraphStyle.namedStyleType.startsWith('HEADING'));
  assert.deepEqual(heads.map((r) => [r.updateParagraphStyle.range.startIndex, r.updateParagraphStyle.paragraphStyle.namedStyleType]), [[at('Why Dogs Win'), 'HEADING_1'], [at('Reasons'), 'HEADING_2']]);
  const bold = reqs.find((r) => r.updateTextStyle && r.updateTextStyle.textStyle.bold === true);
  assert.deepEqual(bold.updateTextStyle.range, { startIndex: at('loyal'), endIndex: at('loyal') + 5 });
  const ital = reqs.find((r) => r.updateTextStyle && r.updateTextStyle.textStyle.italic === true && !r.updateTextStyle.textStyle.bold);
  assert.equal(ital.updateTextStyle.range.startIndex, at('fun'));
  const lists = reqs.filter((r) => r.createParagraphBullets).map((r) => [r.createParagraphBullets.range.startIndex, r.createParagraphBullets.bulletPreset]);
  assert.deepEqual(lists, [[at('Walks'), 'NUMBERED_DECIMAL_ALPHA_ROMAN'], [at('They love you'), 'BULLET_DISC_CIRCLE_SQUARE']]);
  // Lists come last so the text style ranges above stay valid.
  assert.ok(reqs.findIndex((r) => r.createParagraphBullets) > reqs.findLastIndex((r) => r.updateTextStyle));
});

test('plain text is still inserted as-is; replace_text drops markdown symbols', () => {
  assert.deepEqual(A.editRequests({ text: 'Hi\n', end: 4 }, { mode: 'append', text: 'Just a note.' }), [{ insertText: { location: { index: 3 }, text: '\nJust a note.' } }]);
  assert.equal(A.editRequests({ text: 'old words\n', end: 11 }, { mode: 'replace_text', find: 'old', text: '**new**' })[0].replaceAllText.replaceText, 'new');
  assert.equal(A.parseMarkdown('Price is 5 * 3 = 15').length, 1);
  assert.equal(A.parseMarkdown('Price is 5 * 3 = 15')[0].text, 'Price is 5 * 3 = 15');
  assert.equal(A.parseMarkdown('snake_case_name here')[0].spans.length, 0);
});

test('page actions: risky clicks and submits need a click, secrets are refused', () => {
  const call = (action, extra = {}) => ({ name: 'page_action', args: { action, ref: 3, ...extra } });
  const info = (o) => ({ tag: 'button', type: '', label: 'Next', host: 'example.com', in_form: false, submits: false, secret: false, ...o });
  assert.equal(A.confirmAction(call('click'), info(), []), null);
  assert.equal(A.confirmAction(call('click'), info({ label: 'Show more' }), [{ name: 'list_controls' }]), null);
  assert.match(A.confirmAction(call('click'), info({ label: 'Place order' }), []).title, /Click "Place order" on example.com/);
  assert.ok(A.confirmAction(call('click'), info({ label: 'Delete account' }), []));
  assert.ok(A.confirmAction(call('click'), info({ label: 'Go', submits: true, in_form: true }), []));
  assert.match(A.confirmAction(call('submit'), info({ in_form: true }), []).title, /Submit the form/);
  assert.ok(A.confirmAction(call('press_enter'), info({ tag: 'input', in_form: true }), []));
  assert.equal(A.confirmAction(call('press_enter'), info({ tag: 'input' }), []), null);
  assert.equal(A.confirmAction(call('type', { text: 'hi' }), info({ tag: 'input', label: 'Email' }), []), null);
  assert.match(A.confirmAction(call('type', { text: 'x' }), info({ tag: 'input', secret: true }), []).refuse, /passwords/);
  assert.match(A.confirmAction(call('open_tab', { url: 'http://x.com' }), null, []).refuse, /https/);
  assert.match(A.confirmAction(call('open_tab', { url: 'nope' }), null, []).refuse, /https/);
  assert.equal(A.confirmAction(call('open_tab', { url: 'https://x.com' }), null, []), null);
  assert.ok(A.confirmAction(call('open_tab', { url: 'https://x.com/?q=1' }), null, [{ name: 'read_current_tab' }]));
  assert.ok(A.tainted([{ name: 'list_controls' }]));
  assert.equal(A.label('page_action', { action: 'click', ref: 4 }), 'Clicking #4');
});

test('chat page key: same Google Doc stays, new link or new doc is a new page', () => {
  const doc = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
  assert.equal(A.pageKey(doc + '/edit'), A.pageKey(doc + '/edit?tab=t.0#heading=h.1'));
  assert.equal(A.pageKey(doc + '/edit'), A.pageKey('https://docs.google.com/document/u/1/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/preview'));
  assert.notEqual(A.pageKey(doc + '/edit'), A.pageKey('https://docs.google.com/document/create'));
  assert.notEqual(A.pageKey(doc + '/edit'), A.pageKey('https://docs.google.com/document/d/9ZyXwVuTsRqPoNmLkJiHgFeDcBa98765/edit'));
  assert.equal(A.pageKey('https://site.com/a/#top'), A.pageKey('https://site.com/a'));
  assert.equal(A.pageKey('https://site.com/a?utm_source=x&id=2'), A.pageKey('https://site.com/a?id=2'));
  assert.notEqual(A.pageKey('https://www.youtube.com/watch?v=1'), A.pageKey('https://www.youtube.com/watch?v=2'));
  assert.notEqual(A.pageKey('https://site.com/a'), A.pageKey('https://site.com/b'));
});

test('labels for the new page tools', () => {
  assert.equal(A.label('page_action', { action: 'choose', ref: 2 }), 'Picking #2');
  assert.equal(A.label('look_at_page'), 'Looking at the screen');
  assert.ok(A.tainted([{ name: 'look_at_page' }]));
});

test('labels for batches and page scrolls', () => {
  assert.equal(A.label('page_action', { actions: [{}, {}, {}] }), 'Filling in 3 fields');
  assert.equal(A.label('page_action', { action: 'scroll', direction: 'bottom' }), 'Scrolling bottom');
});

test('AI usage: summed over a turn and shown as one compact line', () => {
  let u = A.addUsage(null, { model: 'Llama 3.3 70B', models: ['Llama 3.3 70B'], calls: 1, total_tokens: 820, ai_today: 7, ai_limit: 400 });
  u = A.addUsage(u, { model: 'Nemotron 3.5 Super VL', models: ['Nemotron 3.5 Super VL'], calls: 2, total_tokens: 3400, ai_today: 9, ai_limit: 400 });
  u = A.addUsage(u, undefined); // an older Worker sends no usage
  assert.equal(u.calls, 3);
  assert.equal(A.usageLine(u), 'Llama 3.3 70B + Nemotron 3.5 Super VL · 3 AI calls · 4.2k tokens · today 9/400');
  assert.equal(A.usageLine(null), '');
  assert.equal(A.usageLine(A.addUsage(null, { model: 'Llama 3.3 70B', calls: 1 })), 'Llama 3.3 70B · 1 AI call');
});
