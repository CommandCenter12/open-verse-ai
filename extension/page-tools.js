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

  root.OVAPage = { collectElements, applyActions, undoLast, readGoogleDocText };
})(typeof self !== 'undefined' ? self : globalThis);
