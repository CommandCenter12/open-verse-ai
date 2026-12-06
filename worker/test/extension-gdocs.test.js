// The Chrome extension's Google Docs helpers (extension/gdocs.js): text ↔ document index mapping and
// the Docs API requests built for each edit action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../extension/gdocs.js';

const G = globalThis.OVAGDocs;
// "Title\n" (1-7), "Hello world. The cell is small.\n" (7-39), then a 1x1 table, then "End\n".
const run = (startIndex, content) => ({ startIndex, endIndex: startIndex + content.length, textRun: { content } });
const doc = { title: 'T', body: { content: [
  { startIndex: 0, endIndex: 1, sectionBreak: {} },
  { startIndex: 1, endIndex: 7, paragraph: { elements: [run(1, 'Title\n')] } },
  { startIndex: 7, endIndex: 39, paragraph: { elements: [run(7, 'Hello world. '), run(20, 'The cell is small.\n')] } },
  { startIndex: 39, endIndex: 47, table: { rows: 1, columns: 1, tableRows: [{ tableCells: [{ content: [{ startIndex: 41, endIndex: 45, paragraph: { elements: [run(41, 'Box\n')] } }] }] }] } },
  { startIndex: 47, endIndex: 51, paragraph: { elements: [run(47, 'End\n')] } },
] } };

test('doc ids come from Google Docs URLs only', () => {
  assert.equal(G.docIdFrom('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit'), '1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
  assert.equal(G.docIdFrom('https://docs.google.com/document/u/1/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit'), '1AbCdEfGhIjKlMnOpQrStUvWxYz012345');
  assert.equal(G.docIdFrom('https://evil.test/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345'), null);
});

test('flatten maps text to document indices, including table cells', () => {
  const f = G.flatten(doc);
  assert.equal(f.text, 'Title\nHello world. The cell is small.\nBox\nEnd\n');
  assert.equal(f.end, 51);
  assert.deepEqual(G.findAll(f, 'The cell'), [{ start: 20, end: 28 }]);
  assert.deepEqual(G.findAll(f, 'Box'), [{ start: 41, end: 44 }]);
  assert.deepEqual(G.findAll(f, 'HELLO   world'), [{ start: 7, end: 18 }]); // case and spaces forgiven
  assert.equal(G.findAll(f, 'l').length, 8);
});

test('each action becomes the right Docs API requests', () => {
  assert.deepEqual(G.requestsFor(doc, { type: 'insert', text: 'New para', at: 'end' }).requests, [{ insertText: { location: { index: 50 }, text: '\nNew para' } }]);
  assert.deepEqual(G.requestsFor(doc, { type: 'insert', text: 'Intro', at: 'start' }).requests, [{ insertText: { location: { index: 1 }, text: 'Intro\n' } }]);
  // after the whole paragraph -> a new paragraph; mid-sentence -> inline
  assert.equal(G.requestsFor(doc, { type: 'insert', text: 'x', after: 'is small.' }).requests[0].insertText.text, '\nx');
  assert.deepEqual(G.requestsFor(doc, { type: 'insert', text: ' big', after: 'Hello' }).requests[0].insertText, { location: { index: 12 }, text: ' big' });
  assert.deepEqual(G.requestsFor(doc, { type: 'replace', find: 'world', text: 'there' }).requests, [
    { deleteContentRange: { range: { startIndex: 13, endIndex: 18 } } }, { insertText: { location: { index: 13 }, text: 'there' } }]);
  assert.deepEqual(G.requestsFor(doc, { type: 'delete', find: 'Hello ' }).requests, [{ deleteContentRange: { range: { startIndex: 7, endIndex: 13 } } }]);
  const hl = G.requestsFor(doc, { type: 'highlight', find: 'small', color: 'green' }).requests[0].updateTextStyle;
  assert.deepEqual(hl.range, { startIndex: 32, endIndex: 37 });
  assert.equal(hl.fields, 'backgroundColor');
  const st = G.requestsFor(doc, { type: 'style', find: 'Title', bold: true, size: 20 }).requests[0].updateTextStyle;
  assert.deepEqual(st.textStyle, { bold: true, fontSize: { magnitude: 20, unit: 'PT' } });
  assert.equal(st.fields, 'bold,fontSize');
  assert.equal(G.requestsFor(doc, { type: 'heading', find: 'Title', level: 'title' }).requests[0].updateParagraphStyle.paragraphStyle.namedStyleType, 'TITLE');
  assert.deepEqual(G.requestsFor(doc, { type: 'bullets', find: 'Hello', until: 'End', numbered: true }).requests[0].createParagraphBullets.range, { startIndex: 7, endIndex: 50 });
  assert.throws(() => G.requestsFor(doc, { type: 'delete', find: 'not here' }), /couldn't find/);
});

test('boxes and tables are inserted, then their cells are filled last-first', () => {
  const box = G.requestsFor(doc, { type: 'box', text: 'Summary', at: 'end' });
  assert.deepEqual(box.requests, [{ insertTable: { rows: 1, columns: 1, endOfSegmentLocation: {} } }]);
  const tbl = G.requestsFor(doc, { type: 'table', rows: 1, cols: 1, cells: [['Box']], after: 'small.' });
  assert.deepEqual(tbl.requests[0].insertTable.location, { index: 38 });
  // Pretend the table above is the new one: its single cell gets the text, then the box styling.
  const fill = G.fillRequests(doc, { near: 38, cells: [['Hi']], box: true, rows: 1, cols: 1 });
  assert.deepEqual(fill[0], { insertText: { location: { index: 41 }, text: 'Hi' } });
  assert.equal(fill[1].updateTableCellStyle.tableRange.tableCellLocation.tableStartLocation.index, 39);
});
