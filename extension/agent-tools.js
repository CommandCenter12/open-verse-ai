// Pure helpers for the extension's agent (background.js runs the loop). No Chrome APIs here, so
// they are tested in worker/test/extension-agent.test.js.
(function (root) {
  // Tools whose results contain text someone else wrote (web pages, docs, search results).
  // After one of these ran in a turn, anything the agent writes needs the user's click.
  const UNTRUSTED = new Set(['read_current_tab', 'read_doc', 'search_docs', 'web_search', 'list_controls', 'look_at_page']);
  const MAX_TEXT = 50000;
  const BIG_EDIT_CHARS = 2000;

  const tainted = (steps) => steps.some((s) => UNTRUSTED.has(s.name));

  // Drive search by title, Google Docs only. Quotes and backslashes are escaped for Drive's query language.
  function driveQuery(words) {
    const q = String(words || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const esc = q.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    return "mimeType='application/vnd.google-apps.document' and trashed=false" + (esc ? ` and name contains '${esc}'` : '');
  }

  // Markdown the agent writes (# headings, **bold**, *italic*, - bullets, 1. numbered) → plain text plus
  // Google Docs styling, so the doc gets real headings, bold and lists instead of literal # and **.
  const HEADINGS = ['HEADING_1', 'HEADING_2', 'HEADING_3', 'HEADING_4', 'HEADING_5', 'HEADING_6'];
  function parseMarkdown(md) {
    const lines = String(md || '').replace(/\r/g, '').split('\n');
    const paras = []; // { text, kind: 'p'|'h'|'bullet'|'number', level, spans: [{start,end,bold,italic}] }
    let inCode = false;
    for (let raw of lines) {
      if (/^\s*```/.test(raw)) { inCode = !inCode; continue; }
      if (inCode) { paras.push({ text: raw, kind: 'p', spans: [] }); continue; }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) continue; // horizontal rule
      let kind = 'p', level = 0, m;
      if ((m = /^\s*(#{1,6})\s+(.*)$/.exec(raw))) { kind = 'h'; level = m[1].length; raw = m[2].replace(/\s+#+\s*$/, ''); }
      else if ((m = /^(\s*)[-*•+]\s+(.*)$/.exec(raw))) { kind = 'bullet'; level = Math.min(2, Math.floor(m[1].length / 2)); raw = m[2]; }
      else if ((m = /^(\s*)\d{1,3}[.)]\s+(.*)$/.exec(raw))) { kind = 'number'; level = Math.min(2, Math.floor(m[1].length / 2)); raw = m[2]; }
      else if ((m = /^\s*>\s?(.*)$/.exec(raw))) raw = m[1];
      // Inline: **bold**, __bold__, *italic*, _italic_, `code`; [text](url) keeps the text.
      raw = raw.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1');
      let text = '';
      const spans = [];
      const re = /\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|__(.+?)__|(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])|(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?![\w_])|`([^`]+)`/g;
      let last = 0, t;
      while ((t = re.exec(raw))) {
        text += raw.slice(last, t.index);
        const inner = t[1] ?? t[2] ?? t[3] ?? t[4] ?? t[5] ?? t[6];
        const start = text.length;
        text += inner;
        const bold = t[1] !== undefined || t[2] !== undefined || t[3] !== undefined;
        const italic = t[1] !== undefined || t[4] !== undefined || t[5] !== undefined;
        if (bold || italic) spans.push({ start, end: text.length, bold, italic });
        last = re.lastIndex;
      }
      text += raw.slice(last);
      paras.push({ text, kind, level, spans });
    }
    while (paras.length && !paras[paras.length - 1].text.trim() && paras[paras.length - 1].kind === 'p') paras.pop();
    while (paras.length && !paras[0].text.trim() && paras[0].kind === 'p') paras.shift();
    return paras;
  }
  const looksLikeMarkdown = (s) => /(^|\n)\s*(#{1,6}\s|[-*•+]\s|\d{1,3}[.)]\s)|\*\*[^*\n]+\*\*|__[^_\n]+__/.test(String(s || ''));
  // Requests that insert `md` at `index`, styled. `lead` is text put before it (e.g. a newline), unstyled.
  // Returns { requests, text } where text is the plain text inserted.
  function formattedInsert(md, index, { lead = '', trail = '' } = {}) {
    if (!looksLikeMarkdown(md)) {
      const plain = lead + String(md) + trail;
      return { text: plain, requests: [{ insertText: { location: { index }, text: plain } }] };
    }
    const paras = parseMarkdown(md);
    const body = paras.map((p) => p.text).join('\n');
    const text = lead + body + trail;
    const base = index + lead.length;
    const reqs = [{ insertText: { location: { index }, text } }];
    const end = base + body.length;
    if (body.length) {
      // Start clean (inserted text inherits the style of where it lands), then apply the markdown.
      reqs.push({ updateParagraphStyle: { range: { startIndex: base, endIndex: end + 1 }, paragraphStyle: { namedStyleType: 'NORMAL_TEXT' }, fields: 'namedStyleType' } });
      reqs.push({ deleteParagraphBullets: { range: { startIndex: base, endIndex: end + 1 } } });
      reqs.push({ updateTextStyle: { range: { startIndex: base, endIndex: end }, textStyle: { bold: false, italic: false }, fields: 'bold,italic' } });
    }
    let at = base;
    const ranges = paras.map((p) => { const r = { p, start: at, end: at + p.text.length }; at = r.end + 1; return r; });
    for (const r of ranges) {
      if (r.p.kind === 'h' && r.end > r.start) reqs.push({ updateParagraphStyle: { range: { startIndex: r.start, endIndex: r.end + 1 }, paragraphStyle: { namedStyleType: HEADINGS[r.p.level - 1] }, fields: 'namedStyleType' } });
    }
    // Consecutive bullet / numbered paragraphs become one list (applied last, from the end backwards).
    const lists = [];
    for (const r of ranges) {
      const last = lists[lists.length - 1];
      if ((r.p.kind === 'bullet' || r.p.kind === 'number') && last && last.kind === r.p.kind && last.items[last.items.length - 1].end + 1 === r.start) last.items.push(r);
      else if (r.p.kind === 'bullet' || r.p.kind === 'number') lists.push({ kind: r.p.kind, items: [r] });
    }
    for (const r of ranges) for (const sp of r.p.spans) {
      reqs.push({ updateTextStyle: { range: { startIndex: r.start + sp.start, endIndex: r.start + sp.end }, textStyle: { bold: sp.bold, italic: sp.italic }, fields: 'bold,italic' } });
    }
    for (const l of lists.reverse()) {
      reqs.push({ createParagraphBullets: { range: { startIndex: l.items[0].start, endIndex: l.items[l.items.length - 1].end }, bulletPreset: l.kind === 'number' ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE' } });
    }
    return { text, requests: reqs };
  }
  // Plain text of markdown (for replace_text, where styling can't be targeted).
  const plainOf = (md) => (looksLikeMarkdown(md) ? parseMarkdown(md).map((p) => p.text).join('\n') : String(md));

  // Docs API requests for edit_doc / create_doc text. flat = OVAGDocs.flatten(doc) (needs .end and .text).
  function editRequests(flat, args) {
    const text = String(args.text ?? '').replace(/\r/g, '').slice(0, MAX_TEXT);
    const mode = args.mode;
    const endAt = Math.max(1, (flat.end || 2) - 1); // before the doc's final newline
    if (mode === 'append') {
      const sep = flat.text && flat.text.trim() && !flat.text.endsWith('\n\n') ? '\n' : ''; // an empty doc gets no blank first line
      if (!text.trim()) throw new Error('Nothing to add.');
      return formattedInsert(text, endAt, { lead: sep }).requests;
    }
    if (mode === 'prepend') {
      if (!text.trim()) throw new Error('Nothing to add.');
      return formattedInsert(text.replace(/\n+$/, ''), 1, { trail: '\n' }).requests;
    }
    if (mode === 'replace_text') {
      const find = String(args.find ?? '');
      if (!find.trim()) throw new Error('replace_text needs the text to find.');
      if (!flat.text.includes(find)) throw new Error(`"${find.slice(0, 60)}" isn't in the doc.`);
      return [{ replaceAllText: { containsText: { text: find, matchCase: true }, replaceText: plainOf(text) } }];
    }
    if (mode === 'replace_all') {
      const reqs = [];
      if (endAt > 1) reqs.push({ deleteContentRange: { range: { startIndex: 1, endIndex: endAt } } });
      if (text) reqs.push(...formattedInsert(text, 1).requests);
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

  // page_action: anything that could send, buy, post or delete something needs a click in the panel first.
  // Typing into password, card or one-time-code fields is refused outright (the user types those).
  const RISKY = /\b(submit|send|buy|purchase|pay|payment|order|checkout|check out|place|confirm|delete|remove|erase|post|publish|tweet|transfer|withdraw|deposit|sign ?up|register|subscribe|unsubscribe|book|reserve|donate|apply|save|log ?out|sign ?out|reply|share|invite|accept|agree|approve|decline|turn in|hand in|finish|complete|upload|install|uninstall|archive|trash|report|block|unfollow|grant|allow|authori[sz]e)\b/i;
  function confirmAction(call, info, steps) {
    const a = call.args || {};
    const action = String(a.action || '');
    if (action === 'open_tab') {
      let u;
      try { u = new URL(String(a.url || '')); } catch { return { refuse: 'open_tab needs a full https:// URL.' }; }
      if (u.protocol !== 'https:') return { refuse: 'Only https links can be opened.' };
      return tainted(steps) ? { title: 'Open this link in a new tab?', detail: u.href.slice(0, 300) } : null;
    }
    if (!info) return null;
    const where = info.host ? ` on ${info.host}` : '';
    const name = info.label ? `"${info.label.slice(0, 80)}"` : `this ${info.tag}`;
    if ((action === 'type' || action === 'select') && info.secret) return { refuse: "I don't fill in passwords, card numbers or codes. Please type that one yourself." };
    if (action === 'submit') return { title: `Submit the form${where}?`, detail: `Using ${name}${info.form_label ? ` (${info.form_label})` : ''}.` };
    if (action === 'press_enter' && info.in_form) return { title: `Press Enter in ${name}${where}?`, detail: 'This may submit the form.' };
    if (action === 'click' && (info.submits || RISKY.test(info.label || ''))) return { title: `Click ${name}${where}?`, detail: info.submits ? 'This sends the form.' : 'This could send, buy, post, save or delete something.' };
    return null;
  }

  // Which "page" a URL is, for clearing the chat when you move to a different one. A Google Doc is
  // the same page whatever comes after its id (/edit, #heading, ?tab=); elsewhere path + query count
  // and the #fragment doesn't.
  function pageKey(url) {
    let u;
    try { u = new URL(String(url || '')); } catch { return String(url || ''); }
    const doc = u.host === 'docs.google.com' && u.pathname.match(/^\/(document|spreadsheets|presentation|forms)\/(?:u\/\d+\/)?d\/(?:e\/)?([a-zA-Z0-9_-]{20,})/);
    if (doc) return `gdoc:${doc[1]}:${doc[2]}`;
    const q = new URLSearchParams(u.search);
    for (const k of [...q.keys()]) if (/^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$|si$|feature$)/i.test(k)) q.delete(k);
    q.sort();
    const qs = q.toString();
    return u.origin + (u.pathname.replace(/\/+$/, '') || '/') + (qs ? '?' + qs : '');
  }

  // What the side panel shows while a tool runs.
  const LABELS = {
    read_current_tab: 'Reading this page', save_memory: 'Saving to memory', search_docs: 'Searching your Google Docs', read_doc: 'Reading the doc',
    create_doc: 'Creating a Google Doc', edit_doc: 'Editing the doc', edit_page: 'Editing this page', web_search: 'Searching the web', get_portfolio_status: 'Checking your portfolio',
    get_stock_quote: 'Getting a quote', get_weather: 'Checking the weather', calculate: 'Calculating', list_controls: 'Looking at the buttons and fields', look_at_page: 'Looking at the screen',
  };
  const ACTIONS = { click: 'Clicking', type: 'Typing into', select: 'Choosing in', choose: 'Picking', check: 'Ticking', uncheck: 'Unticking', submit: 'Submitting', press_enter: 'Pressing Enter in', scroll: 'Scrolling to' };
  const label = (name, args = {}) => name === 'page_action'
    ? (Array.isArray(args.actions) ? `Filling in ${args.actions.length} field${args.actions.length === 1 ? '' : 's'}` : args.action === 'scroll' && !args.ref ? `Scrolling ${args.direction || 'down'}` : args.action === 'open_tab' ? `Opening ${String(args.url || 'a tab').slice(0, 60)}` : `${ACTIONS[args.action] || 'Using'} #${Number(args.ref) || '?'}`)
    : (LABELS[name] || name) + (name === 'web_search' && args.query ? `: ${String(args.query).slice(0, 60)}` : name === 'search_docs' && args.query ? `: ${String(args.query).slice(0, 60)}` : '');

  // AI usage for one agent turn, summed over its /v1/agent requests (each returns a usage block).
  function addUsage(total, u) {
    if (!u) return total;
    const t = total || { calls: 0, total_tokens: 0, models: [] };
    t.calls += Number(u.calls) || 0;
    t.total_tokens += Number(u.total_tokens) || 0;
    for (const m of u.models || (u.model ? [u.model] : [])) if (m && !t.models.includes(m)) t.models.push(m);
    if (u.model) t.model = u.model;
    if (u.ai_today != null) { t.ai_today = u.ai_today; t.ai_limit = u.ai_limit; }
    return t;
  }
  // "Llama 3.3 70B · 2 AI calls · 4.2k tokens · today 37/400"
  function usageLine(u) {
    if (!u || !u.calls) return '';
    const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));
    return [
      (u.models && u.models.length ? u.models : [u.model]).filter(Boolean).join(' + '),
      `${u.calls} AI call${u.calls === 1 ? '' : 's'}`,
      u.total_tokens ? `${k(u.total_tokens)} tokens` : '',
      u.ai_today != null ? `today ${u.ai_today}/${u.ai_limit}` : '',
    ].filter(Boolean).join(' · ');
  }

  root.OVAAgent = { UNTRUSTED, tainted, driveQuery, editRequests, formattedInsert, parseMarkdown, confirmFor, confirmDocPlan, confirmAction, pageKey, label, addUsage, usageLine, BIG_EDIT_CHARS };
})(typeof self !== 'undefined' ? self : globalThis);
