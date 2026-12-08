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
