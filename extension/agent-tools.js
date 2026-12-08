// Pure helpers for the extension's agent (background.js runs the loop). No Chrome APIs here, so
// they are tested in worker/test/extension-agent.test.js.
(function (root) {
  // Tools whose results contain text someone else wrote (web pages, docs, search results).
  // After one of these ran in a turn, anything the agent writes needs the user's click.
  const UNTRUSTED = new Set(['read_current_tab', 'read_doc', 'search_docs', 'web_search']);
  const MAX_TEXT = 50000;
  const BIG_EDIT_CHARS = 2000;

  const tainted = (steps) => steps.some((s) => UNTRUSTED.has(s.name));

  // Drive search by title, Google Docs only. Quotes and backslashes are escaped for Drive's query language.
  function driveQuery(words) {
    const q = String(words || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const esc = q.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    return "mimeType='application/vnd.google-apps.document' and trashed=false" + (esc ? ` and name contains '${esc}'` : '');
  }

  // Docs API requests for edit_doc / create_doc text. flat = OVAGDocs.flatten(doc) (needs .end and .text).
  function editRequests(flat, args) {
    const text = String(args.text ?? '').replace(/\r/g, '').slice(0, MAX_TEXT);
    const mode = args.mode;
    const endAt = Math.max(1, (flat.end || 2) - 1); // before the doc's final newline
    if (mode === 'append') {
      const sep = flat.text && !flat.text.endsWith('\n\n') ? '\n' : '';
      if (!text.trim()) throw new Error('Nothing to add.');
      return [{ insertText: { location: { index: endAt }, text: sep + text } }];
    }
    if (mode === 'prepend') {
      if (!text.trim()) throw new Error('Nothing to add.');
      return [{ insertText: { location: { index: 1 }, text: text.endsWith('\n') ? text : text + '\n' } }];
    }
    if (mode === 'replace_text') {
      const find = String(args.find ?? '');
      if (!find.trim()) throw new Error('replace_text needs the text to find.');
      if (!flat.text.includes(find)) throw new Error(`"${find.slice(0, 60)}" isn't in the doc.`);
      return [{ replaceAllText: { containsText: { text: find, matchCase: true }, replaceText: text } }];
    }
    if (mode === 'replace_all') {
      const reqs = [];
      if (endAt > 1) reqs.push({ deleteContentRange: { range: { startIndex: 1, endIndex: endAt } } });
      if (text) reqs.push({ insertText: { location: { index: 1 }, text } });
      return reqs;
    }
    throw new Error(`Unknown edit mode "${mode}".`);
  }

  // Does this call need a click in the side panel first? Returns the question to ask, or null.
  //  - save_memory: when the turn already read a page, doc or web results (they could have planted it).
  //  - edit_doc: always for replace_text / replace_all (overwrites); for append/prepend when the text is
  //    big or the turn read outside text.
  function confirmFor(call, steps, docTitle) {
    const a = call.args || {};
    const doc = docTitle ? `"${docTitle}"` : 'this Google Doc';
    if (call.name === 'save_memory') {
      return tainted(steps) ? { title: 'Save this to your memory?', detail: String(a.text || '').slice(0, 500) } : null;
    }
    if (call.name === 'edit_doc') {
      const text = String(a.text || '');
      if (a.mode === 'replace_all') return { title: `Replace ALL the text in ${doc}?`, detail: text.slice(0, 600) + (text.length > 600 ? '…' : '') };
      if (a.mode === 'replace_text') return { title: `Replace every "${String(a.find || '').slice(0, 60)}" in ${doc}?`, detail: `With: ${text.slice(0, 400)}` };
      if (text.length > BIG_EDIT_CHARS || tainted(steps)) return { title: `${a.mode === 'prepend' ? 'Add to the start of' : 'Add to the end of'} ${doc}?`, detail: text.slice(0, 600) + (text.length > 600 ? '…' : '') };
    }
    return null;
  }

  // edit_page on a Google Doc: ask before anything that overwrites or deletes text, or before any edit
  // once the turn has read outside text. Web page edits stay on screen only (Undo puts them back).
  const OVERWRITES = new Set(['replace', 'delete']);
  function confirmDocPlan(actions, steps, docTitle) {
    if (!actions.length) return null;
    if (!actions.some((a) => OVERWRITES.has(a.type)) && !tainted(steps)) return null;
    const line = (a) => {
      const find = a.find ? ` "${String(a.find).slice(0, 50)}"` : '';
      const text = a.text ? `${a.type === 'replace' ? ' → ' : ': '}${String(a.text).slice(0, 90)}` : '';
      return `• ${a.type}${find}${text}`;
    };
    return {
      title: `Make ${actions.length} change${actions.length === 1 ? '' : 's'} to ${docTitle ? `"${docTitle}"` : 'this Google Doc'}?`,
      detail: actions.slice(0, 12).map(line).join('\n') + (actions.length > 12 ? `\n…and ${actions.length - 12} more` : ''),
    };
  }

  // What the side panel shows while a tool runs.
  const LABELS = {
    read_current_tab: 'Reading this page', save_memory: 'Saving to memory', search_docs: 'Searching your Google Docs', read_doc: 'Reading the doc',
    create_doc: 'Creating a Google Doc', edit_doc: 'Editing the doc', edit_page: 'Editing this page', web_search: 'Searching the web', get_portfolio_status: 'Checking your portfolio',
    get_stock_quote: 'Getting a quote', get_weather: 'Checking the weather', calculate: 'Calculating',
  };
  const label = (name, args = {}) => (LABELS[name] || name) + (name === 'web_search' && args.query ? `: ${String(args.query).slice(0, 60)}` : name === 'search_docs' && args.query ? `: ${String(args.query).slice(0, 60)}` : '');

  root.OVAAgent = { UNTRUSTED, tainted, driveQuery, editRequests, confirmFor, confirmDocPlan, label, BIG_EDIT_CHARS };
})(typeof self !== 'undefined' ? self : globalThis);
