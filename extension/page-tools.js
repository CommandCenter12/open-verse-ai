// Functions the extension runs INSIDE a web page (chrome.scripting.executeScript). Each one must be
// self-contained: Chrome copies the function's source into the page. They run in the extension's
// isolated world, so the page's own scripts can't see or call them, and the undo list survives
// between runs until the page reloads.
(function (root) {
  // Numbers the visible elements so the AI can point at them: "[12] p: Some text".
  function collectElements(max) {
    document.querySelectorAll('[data-ova-id]').forEach((e) => e.removeAttribute('data-ova-id'));
    const SEL = 'h1,h2,h3,h4,h5,h6,p,li,a,button,label,input,textarea,select,img,td,th,blockquote,figcaption,pre,' +
      'header,nav,aside,footer,section,article,main,form,iframe,dialog,[role=dialog],[role=banner],[role=complementary],[contenteditable=""],[contenteditable=true],' +
      'div[id*=ad i],div[class*=ad- i],div[class*=ads i],div[class*=banner i],div[class*=popup i],div[class*=modal i],div[class*=cookie i],div[class*=sidebar i],div[class*=overlay i]';
    const vh = window.innerHeight;
    const found = [];
    for (const el of document.querySelectorAll(SEL)) {
      if (el.closest('[data-ova-box]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      if (el.matches('input') && /^(password|hidden|file)$/i.test(el.type)) continue;
      found.push({ el, inView: r.bottom > 0 && r.top < vh });
    }
    // Keep what's on screen first when the page is huge, then put them back in page order.
    const keep = new Set([...found].sort((a, b) => Number(b.inView) - Number(a.inView)).slice(0, max).map((f) => f.el));
    const out = [];
    let id = 0;
    for (const { el } of found) {
      if (!keep.has(el)) continue;
      id++;
      el.setAttribute('data-ova-id', String(id));
      const cls = [...el.classList].slice(0, 2).map((c) => '.' + c).join('');
      const tag = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + cls;
      let text;
      if (el.matches('input,textarea,select')) text = `(${el.type || 'field'}) ${el.getAttribute('aria-label') || el.placeholder || el.name || ''}`.trim();
      else if (el.matches('img')) text = `(image) ${el.alt || ''}`;
      else if (el.matches('header,nav,aside,footer,section,article,main,form,dialog,div,iframe,[role]')) text = `(container) ${(el.innerText || '').replace(/\s+/g, ' ').slice(0, 100)}`;
      else text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').slice(0, 300);
      out.push({ id, tag: tag.slice(0, 60), text });
    }
    return { title: document.title, url: location.href, elements: out };
  }

  // Applies checked actions. Records how to undo each one.
  function applyActions(actions) {
    const U = (globalThis.__ovaUndo = globalThis.__ovaUndo || []);
    U.push({ k: 'run' });
    const FILL = { yellow: '#fff3b0', green: '#c9f2cf', blue: '#cfe3ff', pink: '#ffd1e3', orange: '#ffdcb0', purple: '#e3d4ff', red: '#ffc9c9', gray: '#e6e6e6' };
    const EDGE = { yellow: '#e0b800', green: '#2e9e4a', blue: '#2f7af5', pink: '#e0569a', orange: '#e08a00', purple: '#8a5cf5', red: '#d93636', gray: '#888' };
    const setValue = (el, v) => {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); // works with React-style inputs too
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const done = [], failed = [];
    for (const a of actions) {
      try {
        if (a.type === 'highlight') {
          const needle = a.phrase.toLowerCase();
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) =>
            n.parentElement && !n.parentElement.closest('script,style,textarea,input,select,noscript,mark[data-ova-mark]') && n.nodeValue.toLowerCase().includes(needle) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
          const nodes = [];
          while (walker.nextNode() && nodes.length < 300) nodes.push(walker.currentNode);
          let count = 0;
          for (let node of nodes) {
            let i;
            while ((i = node.nodeValue.toLowerCase().indexOf(needle)) >= 0) {
              const hit = node.splitText(i);
              node = hit.splitText(needle.length);
              const mark = document.createElement('mark');
              mark.setAttribute('data-ova-mark', '');
              mark.style.cssText = `background:${FILL[a.color] || FILL.yellow};color:#111;border-radius:2px;padding:0 1px;`;
              hit.replaceWith(mark); mark.appendChild(hit);
              U.push({ k: 'mark', el: mark }); count++;
            }
          }
          if (!count) throw new Error(`"${a.phrase}" isn't on the page`);
          done.push(a); continue;
        }
        const el = document.querySelector(`[data-ova-id="${Number(a.id)}"]`);
        if (!el) throw new Error('that part of the page is gone');
        const isField = el.matches('input,textarea,select');
        if (a.type === 'fill' || (a.type === 'text' && isField)) {
          if (el.matches('input') && /^(password|hidden|file)$/i.test(el.type)) throw new Error("won't type into password fields");
          if (isField) { U.push({ k: 'val', el, v: el.value }); setValue(el, a.text); }
          else if (el.isContentEditable) { U.push({ k: 'kids', el, kids: [...el.childNodes] }); el.textContent = a.text; el.dispatchEvent(new Event('input', { bubbles: true })); }
          else throw new Error("that's not a text box");
        } else if (a.type === 'text') {
          U.push({ k: 'kids', el, kids: [...el.childNodes] }); el.textContent = a.text;
        } else if (a.type === 'hide') {
          U.push({ k: 'style', el, v: el.getAttribute('style') }); el.style.setProperty('display', 'none', 'important');
        } else if (a.type === 'delete') {
          U.push({ k: 'node', el, parent: el.parentNode, next: el.nextSibling }); el.remove();
        } else if (a.type === 'box') {
          const box = document.createElement('div');
          box.setAttribute('data-ova-box', '');
          box.textContent = a.text;
          box.style.cssText = `all:initial;display:block;box-sizing:border-box;margin:10px 0;padding:10px 12px;border:2px solid ${EDGE[a.color] || EDGE.yellow};` +
            `background:${FILL[a.color] || FILL.yellow};color:#111;border-radius:10px;font:14px/1.45 system-ui,-apple-system,sans-serif;white-space:pre-wrap;`;
          if (a.position === 'before') el.before(box); else if (a.position === 'inside') el.append(box); else el.after(box);
          U.push({ k: 'add', el: box });
        } else throw new Error(`unknown action ${a.type}`);
        done.push(a);
      } catch (e) { failed.push({ type: a.type, why: String(e && e.message || e) }); }
    }
    return { done: done.length, failed };
  }

  // Undoes the most recent run of edits on this page.
  function undoLast() {
    const U = globalThis.__ovaUndo || [];
    let n = 0;
    while (U.length) {
      const u = U.pop();
      if (u.k === 'run') { if (n) break; continue; }
      n++;
      try {
        if (u.k === 'kids') u.el.replaceChildren(...u.kids);
        else if (u.k === 'val') {
          const proto = u.el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : u.el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(u.el, u.v);
          u.el.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (u.k === 'style') { if (u.v === null) u.el.removeAttribute('style'); else u.el.setAttribute('style', u.v); }
        else if (u.k === 'node') u.parent.insertBefore(u.el, u.next && u.next.parentNode === u.parent ? u.next : null);
        else if (u.k === 'add') u.el.remove();
        else if (u.k === 'mark') { const p = u.el.parentNode; if (p) { p.replaceChild(document.createTextNode(u.el.textContent), u.el); p.normalize(); } }
      } catch { /* the page changed underneath us: skip */ }
    }
    return { undone: n };
  }

  // Google Docs: the plain text of the open doc, via Docs' own export link (same site, your sign-in).
  async function readGoogleDocText(docId) {
    const r = await fetch(`/document/d/${docId}/export?format=txt`, { credentials: 'include' });
    if (!r.ok) throw new Error(`Google Docs said ${r.status}`);
    return { title: document.title.replace(/ - Google Docs$/, ''), url: location.href, text: (await r.text()).replace(/^﻿/, '') };
  }

  // ---------- page actions (list_controls / page_action) ----------
  // Numbers what can be clicked or filled, as [data-ova-ctl]. Password, card and one-time-code fields
  // are listed as (secret) so the AI knows they exist, but page_action never types into them.
  function listControls(max, filter) {
    document.querySelectorAll('[data-ova-ctl]').forEach((e) => e.removeAttribute('data-ova-ctl'));
    const SEL = 'a[href],button,input,textarea,select,summary,[role=button],[role=tab],[role=link],[role=menuitem],[role=menuitemcheckbox],' +
      '[role=menuitemradio],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=listbox],[role=textbox],[role=searchbox],' +
      '[role=spinbutton],[role=slider],[role=treeitem],[aria-expanded],[aria-haspopup],' +
      '[contenteditable=""],[contenteditable=true],[onclick],[tabindex="0"]';
    const SECRET = /pass(word|code)?|pwd|cc-|card|cvv|cvc|csc|security.?code|iban|routing|account.?num|ssn|social.?sec|one-time-code|otp|pin\b/i;
    const words = String(filter || '').toLowerCase().split(/\s+/).filter(Boolean);
    const clean = (t, n = 120) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
    const labelOf = (el) => {
      const byId = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      const wrap = el.closest('label');
      let wrapText = '';
      if (wrap) { const c = wrap.cloneNode(true); c.querySelectorAll('select,option,textarea').forEach((x) => x.remove()); wrapText = c.textContent; }
      const lab = el.getAttribute('aria-label') || (byId && byId.innerText) || wrapText.trim() ||
        el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '';
      const ref = el.getAttribute('aria-labelledby');
      const lb = ref ? ref.split(/\s+/).map((i) => document.getElementById(i)).filter(Boolean).map((x) => x.innerText).join(' ') : '';
      return clean(lab || lb || (el.matches('input,textarea,select') ? el.name : el.innerText || el.value || el.textContent), 120);
    };
    // Where a control sits: its table row and column, its fieldset/group, or the question text above it.
    const contextOf = (el, label) => {
      const cell = el.closest('td,th,[role=cell],[role=gridcell]');
      if (cell) {
        const row = cell.closest('tr,[role=row]');
        const cells = row ? [...row.children] : [];
        const first = cells[0] && cells[0] !== cell ? clean(cells[0].innerText, 50) : '';
        let col = '';
        const table = cell.closest('table');
        const idx = cells.indexOf(cell);
        if (table && idx >= 0) {
          const head = (table.tHead && table.tHead.rows[0]) || table.rows[0];
          if (head && head !== row && head.cells[idx]) col = clean(head.cells[idx].innerText, 50);
        }
        const t = [first, col].filter(Boolean).join(' / ');
        if (t) return t;
      }
      const group = el.closest('fieldset,[role=radiogroup],[role=group]');
      if (group) {
        const lg = group.querySelector('legend');
        const by = group.getAttribute('aria-labelledby');
        const byText = by ? by.split(/\s+/).map((i) => document.getElementById(i)).filter(Boolean).map((x) => x.innerText).join(' ') : '';
        const t = clean((lg && lg.innerText) || group.getAttribute('aria-label') || byText, 140);
        if (t && t !== label) return t;
      }
      // A blank inside a sentence: the sentence, with ___ where the boxes are.
      const par = el.parentElement;
      if (par && !par.matches('label,form,body,td,th') && el.matches('input,select,textarea,[role=combobox]')) {
        const c = par.cloneNode(true);
        c.querySelectorAll('input,select,textarea,[role=combobox]').forEach((x) => x.replaceWith('___'));
        const t = clean(c.textContent, 160);
        if (t.replace(/_+/g, '').trim().length > 3) return t;
      }
      // The nearest text just before the control's block (a question or prompt).
      let node = el;
      for (let up = 0; up < 4 && node && node !== document.body; up++, node = node.parentElement) {
        let prev = node.previousElementSibling;
        for (let k = 0; k < 3 && prev; k++, prev = prev.previousElementSibling) {
          const t = clean(prev.innerText, 140);
          if (t && t !== label && !prev.querySelector('input,select,textarea,button')) return t;
        }
      }
      return '';
    };
    const vh = window.innerHeight, out = [], seen = new Set();
    let id = 0;
    for (const el of document.querySelectorAll(SEL)) {
      if (out.length >= max) break;
      if (seen.has(el) || el.closest('[data-ova-box]') || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      if (el.matches('input[type=hidden]')) continue;
      // The editable inside a role=textbox we already listed: typing into the wrapper reaches it.
      if (el.parentElement && el.parentElement.closest('[role=textbox][data-ova-ctl]')) continue;
      // Skip a wrapper whose only job is to hold a control we already listed.
      if (el.matches('[tabindex="0"],[onclick]') && el.querySelector('a[href],button,input,select,textarea')) continue;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const hiddenInput = el.matches('input[type=checkbox],input[type=radio]') && (r.width < 2 || cs.opacity === '0');
      if (!hiddenInput && (r.width < 2 || r.height < 2 || cs.visibility === 'hidden' || cs.display === 'none')) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const role = el.getAttribute('role') || '';
      const kind = tag === 'a' ? 'link' : tag === 'select' ? 'dropdown' : tag === 'textarea' ? 'text box' :
        tag === 'input' ? (['checkbox', 'radio'].includes(type) ? type : ['submit', 'button', 'reset', 'image'].includes(type) ? 'button' : 'field:' + (type || 'text')) :
        el.isContentEditable ? 'text box' : role || (tag === 'summary' || tag === 'details' ? 'expandable' : tag === 'button' ? 'button' : 'clickable');
      const label = labelOf(el);
      if (words.length && !words.every((w) => (label + ' ' + kind).toLowerCase().includes(w))) continue;
      seen.add(el);
      id++;
      el.setAttribute('data-ova-ctl', String(id));
      const c = { ref: id, kind, label };
      if (role && role !== kind) c.role = role;
      // Where it is on screen (viewport px: x, y, width, height), for look_at_page and the cursor.
      c.box = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
      const where = contextOf(el, label);
      if (where) c.context = where;
      if (role === 'combobox' || el.hasAttribute('aria-haspopup') || (tag === 'input' && el.closest('[class*="select" i],[class*="dropdown" i]'))) {
        const bx = el.closest('[class*="container" i],[class*="control" i],[class*="select" i],[class*="dropdown" i]') || el;
        c.kind = 'dropdown';
        c.shows = clean(bx.innerText || el.value, 60) || '(empty)';
      }
      const auto = el.getAttribute('autocomplete') || '';
      const secret = type === 'password' || SECRET.test(auto) || (tag === 'input' && SECRET.test(`${el.name} ${el.id} ${label}`));
      if (secret) c.secret = true;
      else if (tag === 'select') { c.value = clean(el.selectedOptions[0] && el.selectedOptions[0].text, 60); c.options = [...el.options].slice(0, 25).map((o) => clean(o.text, 40)); }
      else if (['checkbox', 'radio'].includes(type) || ['checkbox', 'radio', 'switch', 'menuitemcheckbox'].includes(role)) c.checked = type ? el.checked : el.getAttribute('aria-checked') === 'true';
      else if (tag === 'input' || tag === 'textarea') { if (el.value) c.value = clean(el.value, 80); }
      else if (el.isContentEditable || ['textbox', 'searchbox', 'spinbutton', 'slider'].includes(role)) {
        const v = el.getAttribute('aria-valuetext') || el.getAttribute('aria-valuenow') || el.innerText;
        if (clean(v)) c.value = clean(v, 80);
      } else if (role === 'listbox') {
        const opts = [...el.querySelectorAll('[role=option]')];
        c.options = opts.slice(0, 25).map((o) => clean(o.innerText || o.getAttribute('aria-label'), 40));
        const sel = opts.filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => clean(o.innerText, 40));
        if (sel.length) c.value = sel.join(', ');
      }
      if (el.hasAttribute('aria-expanded')) c.expanded = el.getAttribute('aria-expanded') === 'true';
      if (tag === 'summary' && el.parentElement && el.parentElement.tagName === 'DETAILS') c.expanded = el.parentElement.open;
      if (['tab', 'option', 'treeitem', 'gridcell'].includes(role) && el.hasAttribute('aria-selected')) c.selected = el.getAttribute('aria-selected') === 'true';
      if (tag === 'a') { try { const u = new URL(el.href, location.href); c.to = u.host === location.host ? u.pathname.slice(0, 80) : u.host; } catch { /* skip */ } }
      if (!(r.bottom > 0 && r.top < vh)) c.offscreen = true;
      if (el.getAttribute('aria-invalid') === 'true' || (el.willValidate && el.value && !el.checkValidity())) {
        const ids = `${el.getAttribute('aria-errormessage') || ''} ${el.getAttribute('aria-describedby') || ''}`.trim().split(/\s+/).filter(Boolean);
        c.error = clean(ids.map((i) => document.getElementById(i)).filter(Boolean).map((x) => x.innerText).join(' ') || el.validationMessage || 'invalid', 120);
      }
      if (el.form && el.form.getAttribute('action')) { try { c.form_to = new URL(el.form.action, location.href).host; } catch { /* skip */ } }
      out.push(c);
    }
    // Headings and the visible text, so the agent knows what the page is about without a read_current_tab round-trip.
    function pageSummary(vh) {
      const tidy = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
      const seen = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh; };
      const headings = [...document.querySelectorAll('h1,h2,h3,[role="heading"],legend')]
        .filter(seen).map((h) => tidy(h.innerText, 100)).filter(Boolean);
      const lines = [];
      let total = 0;
      for (const el of document.querySelectorAll('h1,h2,h3,h4,p,li,label,legend,td,th,[role="heading"],[role="listitem"]')) {
        if (total > 1500) break;
        if (!seen(el) || el.closest('nav,footer,script,style,[aria-hidden="true"]')) continue;
        const t = tidy(el.innerText, 200);
        if (!t || lines.includes(t) || lines.some((l) => l.includes(t))) continue;
        lines.push(t); total += t.length;
      }
      return { headings: [...new Set(headings)].slice(0, 12), visible_text: tidy(lines.join(' | '), 1500) };
    }
    const below = out.filter((c) => c.offscreen && document.querySelector(`[data-ova-ctl="${c.ref}"]`).getBoundingClientRect().top >= vh).length;
    const doc = document.scrollingElement || document.documentElement;
    return {
      title: document.title, url: location.href, controls: out, more: out.length >= max,
      offscreen_below: below, offscreen_above: out.filter((c) => c.offscreen).length - below,
      page_continues_below: doc.scrollTop + window.innerHeight < doc.scrollHeight - 4,
      page: pageSummary(vh), // last, so a long control list is never cut to make room for it
    };
  }

  // What a numbered control is, so the extension can decide whether to ask the user first.
  function controlInfo(ref) {
    const el = document.querySelector(`[data-ova-ctl="${Number(ref)}"]`);
    if (!el) return null;
    const type = (el.getAttribute('type') || '').toLowerCase();
    const SECRET = /pass(word|code)?|pwd|cc-|card|cvv|cvc|csc|security.?code|iban|routing|account.?num|ssn|social.?sec|one-time-code|otp|pin\b/i;
    const byId = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const wrap = el.closest('label');
    let wrapText = '';
    if (wrap) { const c = wrap.cloneNode(true); c.querySelectorAll('select,option,textarea').forEach((x) => x.remove()); wrapText = c.textContent; }
    const label = String(el.getAttribute('aria-label') || (byId && byId.innerText) || wrapText.trim() || el.getAttribute('placeholder') ||
      (el.matches('input,textarea,select') ? '' : el.innerText) || el.value || el.getAttribute('title') || el.name || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const form = el.form || el.closest('form');
    return {
      tag: el.tagName.toLowerCase(), type, label,
      secret: type === 'password' || SECRET.test(el.getAttribute('autocomplete') || '') || (el.matches('input') && SECRET.test(`${el.name} ${el.id} ${label}`)),
      submits: (el.matches('button') && (!type || type === 'submit') && Boolean(form)) || (el.matches('input') && ['submit', 'image'].includes(type)),
      in_form: Boolean(form), form_label: form ? String(form.getAttribute('aria-label') || form.getAttribute('name') || '').slice(0, 60) : '',
      host: location.host,
    };
  }

  // Does one action on a numbered control, then checks that it took (verified: true/false) and tries
  // one other way if it didn't. Events are the ones a real click or typing would fire, so React/Vue
  // pages (including custom "Select..." menus) notice the change.
  async function doControl(a) {
    const el = (a.__el instanceof Element && a.__el) || (a.ref ? document.querySelector(`[data-ova-ctl="${Number(a.ref)}"]`) : null);
    if (!el) return { error: 'That control is gone (the page changed). Call list_controls again.' };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const visible = (x) => { const r = x.getBoundingClientRect(); const cs = getComputedStyle(x); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    // A visible cursor that glides to each control and pulses when it acts, so you can follow along.
    // It stays on screen for the whole run (the extension hides it when the turn ends; a 60 s safety
    // fade covers a run that never finishes) and follows its control while the page or a box scrolls.
    const cursorAt = async (node, pulse = true) => {
      let c = document.getElementById('ov-agent-cursor');
      if (!c) {
        c = document.createElement('div');
        c.id = 'ov-agent-cursor';
        c.setAttribute('data-ova-box', '');
        c.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;box-sizing:border-box;' +
          'background:radial-gradient(circle,#1a5fd6 0 3.5px,rgba(47,122,245,.28) 4.5px);border:3px solid #1a5fd6;' +
          'box-shadow:0 0 0 2px #fff,0 0 0 3px rgba(0,0,0,.45),0 3px 10px rgba(0,0,0,.4);z-index:2147483647;pointer-events:none;' +
          'opacity:0;transform:translate(-60px,-60px);transition:transform 160ms ease-out,opacity 250ms ease-out;';
        document.documentElement.appendChild(c);
      }
      const place = () => {
        const t = globalThis.__ovaCursorTarget;
        if (!t || !t.isConnected) return null;
        const r = t.getBoundingClientRect();
        const x = Math.round(Math.min(Math.max(r.left + r.width / 2, 4), window.innerWidth - 4));
        const y = Math.round(Math.min(Math.max(r.top + r.height / 2, 4), window.innerHeight - 4));
        c.style.transform = `translate(${x}px,${y}px)`;
        return { x, y };
      };
      if (!globalThis.__ovaCursorFollow) {
        // Capture phase sees scrolls of the page and of any inner scrolling box.
        let queued = false;
        globalThis.__ovaCursorFollow = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; place(); }); };
        window.addEventListener('scroll', globalThis.__ovaCursorFollow, { capture: true, passive: true });
        window.addEventListener('resize', globalThis.__ovaCursorFollow, { passive: true });
      }
      globalThis.__ovaCursorTarget = node;
      const { x, y } = place() || { x: 0, y: 0 };
      c.style.opacity = '1';
      clearTimeout(globalThis.__ovaCursorFade);
      globalThis.__ovaCursorFade = setTimeout(() => { c.style.opacity = '0'; globalThis.__ovaCursorTarget = null; }, 60000);
      await wait(170);
      if (!pulse) return;
      const ring = document.createElement('div');
      ring.setAttribute('data-ova-box', '');
      ring.style.cssText = `all:initial;position:fixed;left:${x}px;top:${y}px;width:12px;height:12px;margin:-6px 0 0 -6px;box-sizing:border-box;border:2px solid #2f7af5;` +
        'border-radius:50%;z-index:2147483647;pointer-events:none;opacity:1;transform:scale(1);transition:transform 420ms ease-out,opacity 420ms ease-out;';
      document.documentElement.appendChild(ring);
      requestAnimationFrame(() => { ring.style.transform = 'scale(4)'; ring.style.opacity = '0'; });
      setTimeout(() => ring.remove(), 480);
    };
    // Smooth-scroll the control to the middle of the screen and wait until it stops moving.
    const bringIntoView = async (node) => {
      const r0 = node.getBoundingClientRect();
      if (r0.top >= 40 && r0.bottom <= window.innerHeight - 40) return;
      try { node.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { node.scrollIntoView(); }
      let last = null;
      for (let i = 0; i < 12; i++) { await wait(60); const t = node.getBoundingClientRect().top; if (last !== null && Math.abs(t - last) < 1) break; last = t; }
    };
    await cursorAt(el, false); // glide there first, then ride along while the control scrolls into view
    await bringIntoView(el);
    if (a.action !== 'scroll') await cursorAt(el);
    const setValue = (node, v) => {
      const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, v);
      node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const press = (node, key, code = key) => { for (const type of ['keydown', 'keypress', 'keyup']) node.dispatchEvent(new KeyboardEvent(type, { key, code, keyCode: key === 'Enter' ? 13 : key === 'ArrowDown' ? 40 : 0, which: key === 'Enter' ? 13 : 0, bubbles: true, cancelable: true })); };
    const clickOn = (node) => {
      const fire = (type) => node.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, view: window, button: 0 }));
      if (node.focus) node.focus({ preventScroll: true });
      fire('pointerdown'); fire('mousedown'); fire('pointerup'); fire('mouseup'); node.click();
    };
    // The box a custom dropdown shows its current value in (react-select and similar).
    const box = (el.parentElement && el.parentElement.closest('[class*="container" i],[class*="control" i],[class*="select" i],[role=combobox],[aria-haspopup]')) || el;
    // What the dropdown shows, not what was typed into its search box.
    const shown = () => norm(box !== el ? box.innerText : el.value || el.innerText);
    const isChecked = (node) => (node.matches('input') ? node.checked : ['true', 'mixed'].includes(node.getAttribute('aria-checked')) || node.getAttribute('aria-selected') === 'true');
    const text = String(a.text ?? '');
    switch (a.action) {
      case 'scroll': return { ok: true };
      case 'click': {
        clickOn(el);
        await wait(150);
        if (el.tagName === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS') return { ok: true, expanded: el.parentElement.open };
        return { ok: true, ...(el.hasAttribute('aria-expanded') ? { expanded: el.getAttribute('aria-expanded') === 'true' } : {}) };
      }
      case 'check': case 'uncheck': case 'choose': {
        const want = a.action !== 'uncheck';
        if (isChecked(el) !== want || a.action === 'choose' && !el.matches('input,[role=radio],[role=checkbox],[role=switch],[role=option],[role=menuitemradio]')) clickOn(el);
        await wait(150);
        if (isChecked(el) !== want && el.matches('input') && el.labels && el.labels[0]) { clickOn(el.labels[0]); await wait(150); }
        if (isChecked(el) !== want && !el.matches('input')) {
          // Retry once the way a keyboard user would: focus it and press Space; then try its inner content.
          el.focus(); press(el, ' ', 'Space'); await wait(150);
          if (isChecked(el) !== want && el.firstElementChild) { clickOn(el.firstElementChild); await wait(150); }
        }
        const verifiable = el.matches('input[type=checkbox],input[type=radio],[role=radio],[role=checkbox],[role=switch],[role=option],[role=menuitemradio]');
        return { ok: true, checked: isChecked(el), verified: verifiable ? isChecked(el) === want : undefined };
      }
      case 'type': {
        // A role=textbox wrapper (custom editors): type into the real field or editable inside it.
        const field = el.matches('input,textarea') || el.isContentEditable ? el
          : el.querySelector('input:not([type=hidden]),textarea,[contenteditable=""],[contenteditable=true]');
        if (field && field !== el) return doControl({ ...a, ref: undefined, __el: field });
        if (el.matches('input,textarea')) {
          clickOn(el); el.focus(); setValue(el, text);
          if (el.value !== text) { el.select && el.select(); document.execCommand('insertText', false, text); }
          if (el.value !== text) { await wait(120); el.focus(); setValue(el, text); } // retry once (a page that reset it)
          el.blur(); // many forms validate and save on blur
          await wait(100);
          return { ok: true, verified: el.value === text, value_now: el.value.slice(0, 120) };
        }
        if (el.isContentEditable) {
          clickOn(el); el.focus(); document.execCommand('selectAll', false); document.execCommand('insertText', false, text);
          const took = () => norm(el.innerText).includes(norm(text).slice(0, 60));
          if (!took()) { // retry once by setting the text directly
            el.textContent = text;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
          }
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.blur();
          await wait(100);
          return { ok: true, verified: took() };
        }
        return { error: "That isn't a text field. For a dropdown use select; for a choice use choose." };
      }
      case 'select': {
        const want = norm(text);
        if (!want) return { error: 'Say which option to select (text).' };
        if (el.matches('select')) {
          const o = [...el.options].find((x) => norm(x.text) === want) || [...el.options].find((x) => norm(x.text).includes(want) || norm(x.value) === want);
          if (!o) return { error: `No option "${text}". Options: ${[...el.options].slice(0, 20).map((x) => x.text.trim()).join(', ')}` };
          el.focus(); setValue(el, o.value); el.blur();
          return { ok: true, chosen: o.text.trim(), verified: el.value === o.value };
        }
        // A listbox (options always showing): click the matching option inside it and check it is selected.
        if (el.matches('[role=listbox]')) {
          const opts = [...el.querySelectorAll('[role=option]')];
          const o = opts.find((x) => norm(x.innerText || x.getAttribute('aria-label')) === want) || opts.find((x) => norm(x.innerText || x.getAttribute('aria-label')).includes(want));
          if (!o) return { error: `No option "${text}". Options: ${opts.slice(0, 20).map((x) => x.innerText.trim()).join(', ')}` };
          const sel = () => o.getAttribute('aria-selected') === 'true' || o.getAttribute('aria-checked') === 'true';
          o.scrollIntoView({ block: 'nearest' });
          await cursorAt(o); clickOn(o); await wait(200);
          if (!sel()) { o.focus(); press(o, 'Enter'); await wait(200); }
          return { ok: true, chosen: o.innerText.trim(), verified: sel() };
        }
        // Custom dropdown: open it, find the option in the menu that appears, click it, check it shows.
        const OPT = '[role=option],[role=menuitem],[role=menuitemradio],[role=listbox] li,[class*="option" i],[class*="menu" i] li,[class*="dropdown" i] li';
        const find = () => {
          const all = [...document.querySelectorAll(OPT)].filter((x) => !x.contains(el) && !box.contains(x) || x.matches('[role=option]')).filter(visible)
            .filter((x) => norm(x.innerText).length <= 120);
          return all.find((x) => norm(x.innerText) === want) || all.find((x) => norm(x.innerText).startsWith(want)) || all.find((x) => norm(x.innerText).includes(want)) || null;
        };
        const seen = () => [...document.querySelectorAll(OPT)].filter(visible).map((x) => x.innerText.trim()).filter((t) => t && t.length < 60).slice(0, 15);
        const open = () => el.getAttribute('aria-expanded') === 'true' || box.getAttribute('aria-expanded') === 'true';
        const opener = (el.parentElement && el.parentElement.closest('[class*="control" i],[class*="trigger" i],[class*="toggle" i]')) || box;
        if (!open()) { clickOn(opener); if (!open() && opener !== el) clickOn(el); await wait(250); }
        let opt = find();
        if (!opt) { press(el, 'ArrowDown'); await wait(250); opt = find(); }
        let typed = false;
        if (!opt && el.matches('input')) { setValue(el, text); typed = true; await wait(350); opt = find(); }
        if (!opt) {
          const list = seen();
          if (typed) setValue(el, '');
          press(el, 'Escape', 'Escape');
          return { error: `Couldn't find "${text}" in that menu.${list.length ? ' Options showing: ' + list.join(', ') : ' No menu opened: try click, then list_controls.'}` }; }
        const chosen = opt.innerText.trim();
        await cursorAt(opt);
        clickOn(opt);
        await wait(300);
        let ok = shown().includes(norm(chosen));
        if (!ok && el.matches('input')) { el.focus(); setValue(el, chosen); await wait(300); press(el, 'Enter'); await wait(300); ok = shown().includes(norm(chosen)); }
        if (el.matches('input,textarea')) el.blur();
        return { ok: true, chosen, verified: ok, shows_now: (box.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 80) };
      }
      case 'press_enter': { el.focus(); press(el, 'Enter'); return { ok: true }; }
      case 'submit': {
        const form = el.form || el.closest('form');
        if (!form) { clickOn(el); return { ok: true, note: 'Not inside a form: clicked it instead.' }; }
        const by = el.form === form && el.matches('button:not([type]),button[type=submit],input[type=submit],input[type=image]') ? el : undefined;
        if (form.requestSubmit) form.requestSubmit(by); else form.submit();
        return { ok: true };
      }
    }
    return { error: `Unknown action ${a.action}` };
  }

  // Form validation messages on screen ("This is a required question", "Enter a valid email"), each with
  // the numbered control it belongs to when we can tell. Used after an action so the agent can fix them.
  function formErrors() {
    const clean = (t, n = 160) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
    const visible = (x) => { const r = x.getBoundingClientRect(); const cs = getComputedStyle(x); return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    const out = [], seen = new Set();
    const add = (msg, near) => {
      const m = clean(msg);
      if (!m || m.length < 3 || seen.has(m + '|' + (near && near.ref))) return;
      seen.add(m + '|' + (near && near.ref));
      out.push({ message: m, ...(near || {}) });
    };
    const refOf = (node) => {
      const c = node && (node.matches('[data-ova-ctl]') ? node : node.querySelector('[data-ova-ctl]'));
      return c ? { ref: Number(c.getAttribute('data-ova-ctl')) } : null;
    };
    // Fields the page marked invalid, with the message they point to.
    for (const el of document.querySelectorAll('[aria-invalid=true]')) {
      if (!visible(el) && !el.querySelector('[data-ova-ctl]')) continue;
      const ids = `${el.getAttribute('aria-errormessage') || ''} ${el.getAttribute('aria-describedby') || ''}`.trim().split(/\s+/).filter(Boolean);
      const msg = ids.map((i) => document.getElementById(i)).filter((x) => x && visible(x)).map((x) => x.innerText).join(' ');
      add(msg || 'Marked as invalid', refOf(el));
    }
    // Native browser checks (required, type=email, pattern) on fields the user/agent already touched.
    for (const el of document.querySelectorAll('input[data-ova-ctl],select[data-ova-ctl],textarea[data-ova-ctl]')) {
      if (el.willValidate && !el.checkValidity() && (el.value || el.matches(':user-invalid'))) add(el.validationMessage, { ref: Number(el.getAttribute('data-ova-ctl')) });
    }
    // Alert boxes and error text (Google Forms puts "This is a required question" in role=alert).
    for (const el of document.querySelectorAll('[role=alert],[aria-live=assertive],[class*="error" i]:not(input):not(form):not(body),[class*="invalid" i]:not(input)')) {
      if (!visible(el) || el.querySelector('[role=alert]')) continue;
      const t = clean(el.innerText);
      if (!t || t.length > 200) continue;
      // The question this message sits in: walk up to a block that holds a numbered control.
      let q = el, near = null;
      for (let i = 0; i < 6 && q && !near; i++, q = q.parentElement) near = q.querySelector && q.querySelector('[data-ova-ctl]') ? refOf(q) : null;
      add(t, near);
    }
    // Drop a bare "Marked as invalid" when the same field also has a real message.
    return out.filter((e) => e.message !== 'Marked as invalid' || !out.some((o) => o !== e && o.ref === e.ref)).slice(0, 20);
  }

  // page_action "scroll" without a control: down / up a screen, or to the top / bottom. Pages that
  // scroll inside a panel instead of the window (many apps, Google Forms in some layouts) scroll that panel.
  async function scrollPage(direction) {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const doc = document.scrollingElement || document.documentElement;
    let box = doc;
    if (doc.scrollHeight <= window.innerHeight + 4) {
      let best = null;
      for (const x of document.querySelectorAll('body *')) {
        if (x.scrollHeight > x.clientHeight + 40 && x.clientHeight > 200 && /(auto|scroll)/.test(getComputedStyle(x).overflowY) && (!best || x.clientHeight > best.clientHeight)) best = x;
      }
      if (best) box = best;
    }
    const view = box === doc ? window.innerHeight : box.clientHeight;
    const to = { down: box.scrollTop + view * 0.85, up: box.scrollTop - view * 0.85, top: 0, bottom: box.scrollHeight }[direction];
    if (to === undefined) return { error: 'direction must be down, up, top or bottom' };
    (box === doc ? window : box).scrollTo({ top: to, behavior: 'smooth' });
    let last = -1;
    for (let i = 0; i < 15; i++) { await wait(60); if (Math.abs(box.scrollTop - last) < 1) break; last = box.scrollTop; }
    return { ok: true, at_top: box.scrollTop <= 2, at_bottom: box.scrollTop + view >= box.scrollHeight - 4 };
  }

  // End of a run: fade the agent cursor out. Self-contained, since it runs through executeScript.
  function hideCursor() {
    const c = document.getElementById('ov-agent-cursor');
    clearTimeout(globalThis.__ovaCursorFade);
    globalThis.__ovaCursorTarget = null;
    if (!c) return false;
    globalThis.__ovaCursorFade = setTimeout(() => { c.style.opacity = '0'; }, 600);
    return true;
  }

  root.OVAPage = { collectElements, applyActions, undoLast, readGoogleDocText, listControls, controlInfo, doControl, formErrors, scrollPage, hideCursor };
})(typeof self !== 'undefined' ? self : globalThis);
