// Google Docs editing for the Open Verse Ai extension, through the official Google Docs API.
// Google Docs draws text on a canvas, so a web page edit can't touch it; the API can.
// Pure helpers live here (tested in worker/test/extension-gdocs.test.js); background.js does the fetching.
(function (root) {
  const COLORS = {
    yellow: { red: 1, green: 0.95, blue: 0.4 }, green: { red: 0.72, green: 0.94, blue: 0.72 }, blue: { red: 0.68, green: 0.85, blue: 1 },
    pink: { red: 1, green: 0.75, blue: 0.86 }, orange: { red: 1, green: 0.8, blue: 0.55 }, purple: { red: 0.85, green: 0.76, blue: 1 },
    red: { red: 0.9, green: 0.2, blue: 0.2 }, gray: { red: 0.85, green: 0.85, blue: 0.85 }, black: { red: 0, green: 0, blue: 0 },
  };
  const TEXT_COLORS = { ...COLORS, yellow: { red: 0.75, green: 0.6, blue: 0 }, green: { red: 0.1, green: 0.55, blue: 0.2 }, blue: { red: 0.1, green: 0.35, blue: 0.85 }, gray: { red: 0.4, green: 0.4, blue: 0.4 } };
  const BOX_FILL = { red: 0.93, green: 0.96, blue: 1 };

  function docIdFrom(url) {
    const m = /^https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{20,})/.exec(url || '');
    return m ? m[1] : null;
  }

  // The document body as one string, with each character's index in the document.
  // Also lists paragraphs and tables (with their ranges), used to place inserts and fill tables.
  function flatten(doc) {
    let text = '';
    const idx = [], paragraphs = [], tables = [];
    const walk = (content) => {
      for (const el of content || []) {
        if (el.paragraph) {
          paragraphs.push({ start: el.startIndex, end: el.endIndex });
          for (const pe of el.paragraph.elements || []) {
            const run = pe.textRun;
            if (!run || typeof run.content !== 'string') continue;
            for (let i = 0; i < run.content.length; i++) { text += run.content[i]; idx.push(pe.startIndex + i); }
          }
        } else if (el.table) {
          tables.push({ start: el.startIndex, end: el.endIndex, table: el.table });
          for (const row of el.table.tableRows || []) for (const cell of row.tableCells || []) walk(cell.content);
        } else if (el.tableOfContents) walk(el.tableOfContents.content);
      }
    };
    const content = (doc && doc.body && doc.body.content) || [];
    walk(content);
    const last = content[content.length - 1];
    return { text, idx, paragraphs, tables, end: last ? last.endIndex : 1 };
  }

  // Every place `needle` appears: exact first, then ignoring case, then with spaces squeezed.
  function findAll(flat, needle, max = 200) {
    if (!needle) return [];
    const toRanges = (hay, n) => {
      const out = [];
      for (let i = hay.indexOf(n); i >= 0 && out.length < max; i = hay.indexOf(n, i + n.length)) {
        out.push({ start: flat.idx[i], end: flat.idx[i + n.length - 1] + 1 });
      }
      return out;
    };
    let r = toRanges(flat.text, needle);
    if (!r.length) r = toRanges(flat.text.toLowerCase(), needle.toLowerCase());
    if (!r.length) {
      // Squeeze runs of whitespace in both (keeping a map back to the original positions).
      const map = [];
      let squeezed = '';
      for (let i = 0; i < flat.text.length; i++) {
        if (/\s/.test(flat.text[i]) && /\s/.test(squeezed[squeezed.length - 1] || '')) continue;
        squeezed += /\s/.test(flat.text[i]) ? ' ' : flat.text[i].toLowerCase(); map.push(i);
      }
      const n = needle.replace(/\s+/g, ' ').trim().toLowerCase();
      for (let i = squeezed.indexOf(n); n && i >= 0 && r.length < max; i = squeezed.indexOf(n, i + n.length)) {
        r.push({ start: flat.idx[map[i]], end: flat.idx[map[i + n.length - 1]] + 1 });
      }
    }
    return r;
  }
  const paragraphAt = (flat, index) => flat.paragraphs.find((p) => index >= p.start && index < p.end) || null;

  class EditError extends Error {}
  const mustFind = (flat, find) => {
    const r = findAll(flat, find);
    if (!r.length) throw new EditError(`couldn't find "${find.slice(0, 60)}" in the document`);
    return r;
  };

  // Where an insert goes: after some text (at the end of its paragraph for blocks), or at the start/end.
  function insertPoint(flat, a, block) {
    if (a.after) {
      const [m] = mustFind(flat, a.after);
      const p = paragraphAt(flat, m.end - 1);
      if (block && p) return { index: p.end - 1, newParagraph: true };
      return { index: m.end, newParagraph: Boolean(p && m.end === p.end - 1) };
    }
    if (a.at === 'start') return { index: 1, newParagraph: false, atStart: true };
    return { index: Math.max(1, flat.end - 1), newParagraph: flat.text.trim().length > 0 };
  }

  // Requests for one action against the current document. Tables and boxes return `fill`, which
  // background.js runs after re-reading the document (cells only get indices once they exist).
  function requestsFor(doc, a) {
    const flat = flatten(doc);
    switch (a.type) {
      case 'insert': {
        const p = insertPoint(flat, a, false);
        let text = a.text;
        if (p.newParagraph && !text.startsWith('\n')) text = '\n' + text;
        if (p.atStart && !text.endsWith('\n')) text += '\n';
        return { requests: [{ insertText: { location: { index: p.index }, text } }] };
      }
      case 'replace': case 'delete': {
        // Every match, last first so earlier indices stay valid. The new text takes the old text's style.
        const text = a.type === 'delete' ? '' : a.text;
        const reqs = [];
        for (const r of mustFind(flat, a.find).sort((x, y) => y.start - x.start)) {
          reqs.push({ deleteContentRange: { range: { startIndex: r.start, endIndex: r.end } } });
          if (text) reqs.push({ insertText: { location: { index: r.start }, text } });
        }
        return { requests: reqs };
      }
      case 'highlight':
        return { requests: mustFind(flat, a.find).map((r) => ({ updateTextStyle: { range: { startIndex: r.start, endIndex: r.end }, textStyle: { backgroundColor: { color: { rgbColor: COLORS[a.color] || COLORS.yellow } } }, fields: 'backgroundColor' } })) };
      case 'style': {
        const style = {}, fields = [];
        for (const k of ['bold', 'italic', 'underline', 'strikethrough']) if (typeof a[k] === 'boolean') { style[k] = a[k]; fields.push(k); }
        if (a.size) { style.fontSize = { magnitude: a.size, unit: 'PT' }; fields.push('fontSize'); }
        if (a.color) { style.foregroundColor = { color: { rgbColor: TEXT_COLORS[a.color] } }; fields.push('foregroundColor'); }
        return { requests: mustFind(flat, a.find).map((r) => ({ updateTextStyle: { range: { startIndex: r.start, endIndex: r.end }, textStyle: style, fields: fields.join(',') } })) };
      }
      case 'heading': {
        const [m] = mustFind(flat, a.find);
        const named = a.level === 'title' ? 'TITLE' : a.level === 0 ? 'NORMAL_TEXT' : `HEADING_${a.level}`;
        return { requests: [{ updateParagraphStyle: { range: { startIndex: m.start, endIndex: m.end }, paragraphStyle: { namedStyleType: named }, fields: 'namedStyleType' } }] };
      }
      case 'bullets': {
        const [first] = mustFind(flat, a.find);
        const last = a.until ? findAll(flat, a.until).find((r) => r.start >= first.start) || first : first;
        return { requests: [{ createParagraphBullets: { range: { startIndex: first.start, endIndex: last.end }, bulletPreset: a.numbered ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE' } }] };
      }
      case 'box': case 'table': {
        const p = insertPoint(flat, a, true);
        const rows = a.type === 'box' ? 1 : a.rows, cols = a.type === 'box' ? 1 : a.cols;
        const cells = a.type === 'box' ? [[a.text]] : a.cells;
        const location = p.atStart ? { location: { index: 1 } } : a.after ? { location: { index: p.index } } : { endOfSegmentLocation: {} };
        return { requests: [{ insertTable: { rows, columns: cols, ...location } }], fill: { near: p.atStart ? 1 : a.after ? p.index : flat.end, cells, box: a.type === 'box', rows, cols } };
      }
      default: throw new EditError(`unknown action "${a.type}"`);
    }
  }

  // After a table was inserted: put text in its cells (last cell first so indices don't shift).
  function fillRequests(doc, fill) {
    const flat = flatten(doc);
    const t = flat.tables.filter((x) => x.start >= fill.near - 2 && (x.table.rows === fill.rows || (x.table.tableRows || []).length === fill.rows))[0]
      || flat.tables[flat.tables.length - 1];
    if (!t) return [];
    const reqs = [];
    (t.table.tableRows || []).forEach((row, r) => (row.tableCells || []).forEach((cell, c) => {
      const text = fill.cells[r] && fill.cells[r][c];
      const at = cell.content && cell.content[0] && cell.content[0].startIndex;
      if (text && Number.isInteger(at)) reqs.push({ at, req: { insertText: { location: { index: at }, text } } });
    }));
    reqs.sort((x, y) => y.at - x.at);
    const out = reqs.map((x) => x.req);
    if (fill.box) {
      out.push({ updateTableCellStyle: {
        tableRange: { tableCellLocation: { tableStartLocation: { index: t.start }, rowIndex: 0, columnIndex: 0 }, rowSpan: 1, columnSpan: 1 },
        tableCellStyle: { backgroundColor: { color: { rgbColor: BOX_FILL } }, paddingTop: { magnitude: 6, unit: 'PT' }, paddingBottom: { magnitude: 6, unit: 'PT' }, paddingLeft: { magnitude: 8, unit: 'PT' }, paddingRight: { magnitude: 8, unit: 'PT' } },
        fields: 'backgroundColor,paddingTop,paddingBottom,paddingLeft,paddingRight',
      } });
    }
    return out;
  }

  root.OVAGDocs = { docIdFrom, flatten, findAll, requestsFor, fillRequests, EditError, COLORS };
})(typeof self !== 'undefined' ? self : globalThis);
