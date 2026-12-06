// Open Verse Ai Chrome extension popup.
// - Owner key encrypted with a passcode (12+ characters; older 8-digit PINs still unlock) (PBKDF2-SHA256 600k → AES-GCM), stored in chrome.storage.local.
// - While unlocked, the key sits in chrome.storage.session (memory only, gone when Chrome closes) for 15 minutes.
// - The page is read ONLY when you ask (activeTab + scripting), and sent as an attachment the API treats as data.
// - "Edit page" asks the API for a list of checked edit actions and applies them (background.js). Google Docs
//   are read through Docs' export link and edited through the Google Docs API (your own Google sign-in).
// - Skills: saved instructions (chrome.storage.local) sent with a question or edit when you turn one on.
(() => {
  const DEFAULT_API = 'https://open-verse-ai.boukeilehm.workers.dev';
  const CHAT_PAGE = 'https://commandcenter12.github.io/open-verse-ai/chat.html';
  const ITER = 600000, UNLOCK_MS = 15 * 60 * 1000, MAX_PAGE_CHARS = 15000;
  const KEY_RE = /^ova_[A-Za-z0-9_-]{43}$/;
  const $ = (s) => document.querySelector(s);
  const enc = new TextEncoder(), dec = new TextDecoder();
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const store = chrome.storage.local, session = chrome.storage.session;
  const status = (t, kind = '') => { $('#status').textContent = t; $('#status').className = 'status ' + kind; };
  let apiBase = DEFAULT_API, ownerKey = null, think = false, web = false, mode = 'ask', skills = [], activeSkill = null, editingSkill = null, tabNow = null;
  const MAX_SKILLS = 30;
  const send = (msg) => new Promise((resolve, reject) => chrome.runtime.sendMessage(msg, (r) => {
    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
    if (!r || !r.ok) return reject(new Error((r && r.error) || 'Something went wrong.'));
    resolve(r.result);
  }));

  // ---------- crypto (same scheme as the website lock screen) ----------
  async function pinKey(pin, salt, iter = ITER) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function saveVault(key, pin) {
    const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pinKey(pin, salt), enc.encode(key)));
    await store.set({ vault: { v: 1, iter: ITER, salt: b64(salt), iv: b64(iv), ct: b64(ct) }, fails: 0 });
  }
  async function openVault(pin) {
    const { vault } = await store.get('vault');
    const k = await pinKey(pin, unb64(vault.salt), vault.iter);
    return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(vault.iv) }, k, unb64(vault.ct))); // throws if wrong
  }

  // ---------- screens ----------
  function show(id) {
    for (const s of ['setup', 'locked', 'main', 'skills']) $('#' + s).hidden = s !== id;
    $('#lock').hidden = $('#skills-btn').hidden = id !== 'main' && id !== 'skills';
    const focus = { setup: '#key', locked: '#pin', main: '#question', skills: '#skill-name' }[id];
    setTimeout(() => $(focus) && $(focus).focus(), 30);
  }
  async function start() {
    const cfg = await store.get(['apiBase', 'vault']);
    if (cfg.apiBase) apiBase = cfg.apiBase; // only set for local testing
    if (!cfg.vault) return show('setup');
    const s = await session.get(['key', 'at']);
    if (s.key && Date.now() - (s.at || 0) < UNLOCK_MS) { ownerKey = s.key; await session.set({ at: Date.now() }); return enterMain(); }
    await session.remove(['key', 'at']);
    show('locked');
  }
  async function enterMain() {
    show('main');
    const tab = tabNow = await activeTab();
    $('#page-title').textContent = tab ? (tab.title || tab.url || 'This page') : 'No page';
    const why = tab && blockedReason(tab.url);
    if (why) { $('#page').classList.add('blocked'); $('#page-title').textContent = why; $('#use-page').checked = false; $('#mode-edit').disabled = true; }
    await loadSkills();
    setMode(mode);
    // The last edit on this tab (the popup may have closed while it ran).
    if (tab) {
      const k = 'last:' + tab.id, last = (await session.get(k))[k];
      if (last && Date.now() - last.at < 30 * 60 * 1000) showEditResult(last);
    }
  }

  // ---------- modes: Ask / Edit page ----------
  const isDoc = () => Boolean(tabNow && OVAGDocs.docIdFrom(tabNow.url));
  const QUICK = {
    ask: [['Summarize', 'Summarize this page in simple words.'], ['Explain simply', "Explain the main idea of this page simply, like I'm in 9th grade."], ['Study guide', 'Make a study guide from this page: key terms, main ideas, and 5 practice questions.']],
    web: [['Dark mode', 'Make this page dark mode with easy-to-read text.'], ['Hide ads & popups', 'Hide ads, cookie banners, popups and sidebars.'], ['Bigger text', 'Make the text bigger and easier to read.'], ['Highlight key points', 'Highlight the most important sentences in yellow.']],
    gdoc: [['Fix grammar', 'Fix spelling and grammar mistakes without changing my meaning.'], ['Highlight key points', 'Highlight the most important sentences in yellow.'], ['Add summary box', 'Add a box at the top with a 3-sentence summary of the document.'], ['Add headings', 'Turn the section titles into headings.']],
  };
  function setMode(m) {
    mode = m;
    $('#mode-ask').setAttribute('aria-selected', String(m === 'ask'));
    $('#mode-edit').setAttribute('aria-selected', String(m === 'edit'));
    $('#use-page-wrap').hidden = $('#save-chat-wrap').hidden = $('#think').hidden = $('#web').hidden = m === 'edit';
    $('#question').placeholder = m === 'edit' ? (isDoc() ? 'What should I change in this doc? e.g. "add a table of the dates"' : 'What should I change on this page?') : 'Ask about this page…';
    const set = QUICK[m === 'ask' ? 'ask' : isDoc() ? 'gdoc' : 'web'];
    $('#quick').replaceChildren(...set.map(([label, q]) => {
      const b = document.createElement('button');
      b.className = 'chip'; b.textContent = label;
      b.addEventListener('click', () => { $('#question').value = q; go(q); });
      return b;
    }));
  }
  $('#mode-ask').addEventListener('click', () => setMode('ask'));
  $('#mode-edit').addEventListener('click', () => setMode('edit'));
  const go = (q) => (mode === 'edit' ? editPage(q) : ask(q));

  // ---------- skills ----------
  async function loadSkills() {
    skills = (await store.get('skills')).skills || [];
    if (activeSkill && !skills.some((k) => k.id === activeSkill)) activeSkill = null;
    renderSkills();
  }
  async function saveSkills() { await store.set({ skills }); renderSkills(); }
  function renderSkills() {
    $('#skill-chips').hidden = !skills.length;
    $('#skill-chips').replaceChildren(...skills.map((k) => {
      const b = document.createElement('button');
      b.className = 'chip skill'; b.textContent = k.name; b.title = k.instructions.slice(0, 200);
      b.setAttribute('aria-pressed', String(k.id === activeSkill));
      b.addEventListener('click', () => { activeSkill = activeSkill === k.id ? null : k.id; renderSkills(); });
      return b;
    }));
    $('#skill-list').replaceChildren(...skills.map((k) => {
      const row = document.createElement('div'); row.className = 'skill-item';
      const name = document.createElement('div'); name.className = 'name'; name.textContent = k.name;
      const ed = document.createElement('button'); ed.className = 'ghost small'; ed.textContent = 'Edit';
      ed.addEventListener('click', () => { editingSkill = k.id; $('#skill-name').value = k.name; $('#skill-text').value = k.instructions; $('#skill-save').textContent = 'Save changes'; $('#skill-cancel').hidden = false; });
      const del = document.createElement('button'); del.className = 'ghost small'; del.textContent = 'Delete';
      del.addEventListener('click', async () => { if (!confirm(`Delete the skill "${k.name}"?`)) return; skills = skills.filter((x) => x.id !== k.id); await saveSkills(); });
      row.append(name, ed, del);
      return row;
    }));
    if (!skills.length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'No skills yet. Add your first one below.'; $('#skill-list').append(p); }
  }
  const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, '');
  // "/essaycoach fix my intro" turns on the "Essay coach" skill for this question.
  function pickSkill(question) {
    const m = /^\/(\S+)\s+([\s\S]+)$/.exec(question);
    if (m) {
      const k = skills.find((x) => slug(x.name) === slug(m[1])) || skills.find((x) => slug(x.name).startsWith(slug(m[1])));
      if (k) return { skill: k, question: m[2].trim() };
    }
    return { skill: skills.find((x) => x.id === activeSkill) || null, question };
  }
  const resetSkillForm = () => { editingSkill = null; $('#skill-name').value = $('#skill-text').value = ''; $('#skill-save').textContent = 'Save skill'; $('#skill-cancel').hidden = true; };
  $('#skill-save').addEventListener('click', async () => {
    const name = $('#skill-name').value.replace(/[\r\n<>"]/g, ' ').trim().slice(0, 60), instructions = $('#skill-text').value.trim();
    if (!name || !instructions) return status('Give the skill a name and instructions.', 'err');
    if (instructions.length > 4000) return status('Instructions can be up to 4,000 characters.', 'err');
    if (skills.some((x) => x.id !== editingSkill && slug(x.name) === slug(name))) return status('You already have a skill with that name.', 'err');
    if (editingSkill) skills = skills.map((x) => (x.id === editingSkill ? { ...x, name, instructions, updated: Date.now() } : x));
    else { if (skills.length >= MAX_SKILLS) return status(`You can save up to ${MAX_SKILLS} skills.`, 'err'); skills.push({ id: crypto.randomUUID(), name, instructions, updated: Date.now() }); }
    await saveSkills(); resetSkillForm(); status(`Saved "${name}".`, 'ok');
  });
  $('#skill-cancel').addEventListener('click', resetSkillForm);
  $('#skills-btn').addEventListener('click', async () => { if (!$('#skills').hidden) return enterMain(); show('skills'); status(''); await refreshGoogle(); });
  $('#skills-back').addEventListener('click', () => { resetSkillForm(); status(''); enterMain(); });

  // ---------- Google Docs setup ----------
  async function refreshGoogle() {
    const { googleClientId = '' } = await store.get('googleClientId');
    $('#gclient').value = googleClientId;
    try {
      const g = await send({ type: 'google-status' });
      $('#gredirect').textContent = g.redirect;
      $('#gsignin').hidden = g.signedIn; $('#gsignout').hidden = !g.signedIn;
    } catch (e) { status(e.message, 'err'); }
  }
  $('#gsave').addEventListener('click', async () => {
    const id = $('#gclient').value.trim();
    if (id && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id)) return status('That doesn\'t look like a Google OAuth client ID.', 'err');
    await store.set({ googleClientId: id }); status('Saved.', 'ok');
  });
  $('#gsignin').addEventListener('click', async () => {
    status('Opening Google sign-in…');
    try { await send({ type: 'google-signin' }); status('Signed in. You can edit Google Docs now.', 'ok'); } catch (e) { status(e.message, 'err'); }
    refreshGoogle();
  });
  $('#gsignout').addEventListener('click', async () => { await send({ type: 'google-signout' }); status('Signed out of Google.'); refreshGoogle(); });

  // ---------- editing the page ----------
  function showEditResult(r) {
    $('#answer').hidden = true;
    $('#edit-summary').textContent = r.summary || 'Done.';
    const failed = r.failed || [];
    const meta = [`${r.done || 0} change${r.done === 1 ? '' : 's'} made`];
    if (failed.length) meta.push(`${failed.length} skipped: ${failed.slice(0, 3).map((f) => f.why).join('; ')}`);
    $('#edit-meta').textContent = meta.join(' · ');
    $('#edit-meta').classList.toggle('failed', failed.length > 0 && !r.done);
    $('#undo').hidden = r.undo !== 'web' || !r.done;
    if (r.undo && r.undo !== 'web') $('#edit-meta').textContent += ' · ' + r.undo;
    $('#edit-result').hidden = false;
  }
  async function editPage(raw) {
    const { skill, question } = pickSkill(raw.trim());
    if (question.length < 3) return status('Say what to change.', 'err');
    if (question.length > 500) return status('Keep it under 500 characters.', 'err');
    if (!tabNow) return status('No open tab.', 'err');
    $('#ask').disabled = true; $('#edit-result').hidden = true; $('#answer').hidden = true;
    status((isDoc() ? 'Reading your doc and planning edits' : 'Reading the page and planning edits') + (skill ? ` with "${skill.name}"` : '') + '…');
    try {
      const r = await send({ type: 'edit', tabId: tabNow.id, request: question, skill: skill ? { name: skill.name, instructions: skill.instructions } : undefined });
      showEditResult(r); status('');
    } catch (e) { status(e.message, 'err'); } finally { $('#ask').disabled = false; }
  }
  $('#undo').addEventListener('click', async () => {
    try { const r = await send({ type: 'undo', tabId: tabNow.id }); $('#edit-result').hidden = true; status(r.undone ? 'Undone.' : 'Nothing to undo (the page may have reloaded).', 'ok'); } catch (e) { status(e.message, 'err'); }
  });

  // ---------- setup / unlock / lock ----------
  const MIN_NEW = 12, MIN_OLD = 8;
  const digits = (el) => el.addEventListener('input', () => { if (el.value.length > 64) el.value = el.value.slice(0, 64); });
  ['#pin1', '#pin2', '#pin'].forEach((s) => digits($(s)));
  $('#save').addEventListener('click', async () => {
    const key = $('#key').value.trim(), p1 = $('#pin1').value, p2 = $('#pin2').value;
    if (!KEY_RE.test(key)) return status("That doesn't look like an Open Verse Ai key.", 'err');
    if (p1.length < MIN_NEW) return status(`Use at least ${MIN_NEW} characters. A short phrase works well.`, 'err');
    if (p1 !== p2) return status("The passcodes don't match.", 'err');
    $('#save').disabled = true; status('Checking key…');
    try {
      const r = await fetch(apiBase + '/v1/me', { headers: { Authorization: 'Bearer ' + key } });
      const me = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((me.error && me.error.message) || `API returned ${r.status}`);
      if (me.scope !== 'owner') throw new Error('That is a public key. Use your owner key.');
      status('Encrypting…');
      await saveVault(key, p1);
      ownerKey = key; await session.set({ key, at: Date.now() });
      $('#key').value = $('#pin1').value = $('#pin2').value = '';
      status('Saved. Ask away!', 'ok'); enterMain();
    } catch (e) { status(e.message, 'err'); } finally { $('#save').disabled = false; }
  });
  async function unlock() {
    const { fails = 0, until = 0 } = await store.get(['fails', 'until']);
    if (until > Date.now()) return status(`Too many wrong tries. Try again in ${Math.ceil((until - Date.now()) / 1000)}s.`, 'err');
    const pin = $('#pin').value;
    if (pin.length < MIN_OLD) return status('Enter your passcode.', 'err');
    $('#unlock').disabled = true; status('Unlocking…');
    try {
      ownerKey = await openVault(pin);
      await store.set({ fails: 0, until: 0 }); await session.set({ key: ownerKey, at: Date.now() });
      $('#pin').value = ''; status(''); enterMain();
    } catch {
      const n = fails + 1;
      await store.set({ fails: n, until: n >= 5 ? Date.now() + Math.min(3600, 30 * 2 ** (n - 5)) * 1000 : 0 });
      $('#pin').value = ''; status(n >= 5 ? 'Wrong passcode. Wait 30s or more.' : 'Wrong passcode.', 'err');
    } finally { $('#unlock').disabled = false; }
  }
  $('#unlock').addEventListener('click', unlock);
  $('#pin').addEventListener('keydown', (e) => { if (e.key === 'Enter') unlock(); });
  $('#lock').addEventListener('click', async () => { ownerKey = null; await session.remove(['key', 'at']); $('#answer').hidden = true; status('Locked.'); show('locked'); });
  $('#forget').addEventListener('click', async () => {
    if (!confirm('Remove the saved key from this extension? You will need your owner key to set it up again.')) return;
    await store.remove(['vault', 'fails', 'until']); await session.remove(['key', 'at']); status(''); show('setup');
  });

  // ---------- reading the page ----------
  async function activeTab() { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); return t || null; }
  // Pages Chrome never lets extensions read. An unknown URL is NOT treated as blocked: we just try.
  function blockedReason(url) {
    if (!url) return null;
    if (/^(chrome|edge|about|devtools|view-source):/i.test(url)) return "Chrome's own pages (settings, extensions, new tab) can't be read by any extension.";
    if (/^chrome-extension:/i.test(url)) return url.includes('mhjfbmdgcfjbbpaeojofohoefgiehjai')
      ? "PDFs in Chrome's viewer can't be read by extensions. Download the PDF and add it with + in the chat page."
      : "Other extensions' pages can't be read.";
    if (/^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url)) return 'Chrome blocks extensions on the Web Store.';
    return null;
  }
  // Turns Chrome's error into a reason you can act on.
  function explain(err, url) {
    const m = String((err && err.message) || err);
    if (/^file:/i.test(url || '') || /file:\/\//i.test(m)) return 'To read files on your Mac: chrome://extensions → Open Verse Ai → Details → turn on "Allow access to file URLs".';
    if (/\.pdf($|\?)/i.test(url || '')) return "Chrome's PDF viewer can't be read by extensions. Download the PDF and add it with + in the chat page.";
    if (/Cannot access|cannot be scripted|extensions gallery|chrome:\/\//i.test(m)) return "Chrome doesn't allow extensions on this page.";
    if (/activeTab|permission/i.test(m)) return 'Click the Open Verse Ai icon (or press ⌘⇧O) on the page first, then ask.';
    return m;
  }
  async function readPage() {
    const tab = await activeTab();
    if (!tab) throw new Error('No open tab to read.');
    const why = blockedReason(tab.url);
    if (why) throw new Error(why);
    const docId = OVAGDocs.docIdFrom(tab.url);
    if (docId) {
      // Google Docs draws text on a canvas; its export link gives the real text (with your sign-in).
      let d;
      try { [{ result: d }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: OVAPage.readGoogleDocText, args: [docId] }); }
      catch (err) {
        try { d = { ...(await send({ type: 'gdoc-text', docId })), url: tab.url }; }
        catch { throw new Error("Couldn't read this doc. Sign in with Google under Skills → Google Docs, or use File → Download → .txt and add it with + in the chat page."); }
      }
      if (!d || !d.text.trim()) throw new Error('This doc is empty.');
      const clean = d.text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
      return { ...d, selection: false, text: clean.slice(0, MAX_PAGE_CHARS), cut: clean.length > MAX_PAGE_CHARS };
    }
    let res;
    try {
      [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      // Runs in the page: highlighted text if any, else the visible text of the page.
      func: () => {
        const sel = String(window.getSelection ? window.getSelection() : '').trim();
        const text = sel || (document.body ? document.body.innerText : '');
        return { title: document.title, url: location.href, selection: Boolean(sel), text };
      },
      });
    } catch (err) { throw new Error(explain(err, tab.url)); }
    const p = res && res.result;
    if (!p || !p.text || !p.text.trim()) {
      throw new Error(/docs\.google\.com\/(document|presentation)/i.test(tab.url || '')
        ? 'Google Docs draws its text in a way extensions can\'t read. Use File → Download → PDF or .txt, then add it with + in the chat page.'
        : 'This page has no readable text.');
    }
    const clean = p.text.replace(/\n{3,}/g, '\n\n').trim();
    return { ...p, text: clean.slice(0, MAX_PAGE_CHARS), cut: clean.length > MAX_PAGE_CHARS };
  }

  // ---------- asking ----------
  async function api(path, body) {
    const r = await fetch(apiBase + path, { method: 'POST', headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { await session.remove(['key', 'at']); show('locked'); throw new Error('Session ended. Unlock again.'); }
    if (!r.ok) throw new Error((d.error && d.error.message) || `Request failed (HTTP ${r.status}).`);
    return d;
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Tiny, safe formatter: escape first, then bold / code / bullets / headings / paragraphs.
  function format(text) {
    const lines = esc(text).split('\n');
    let html = '', inList = false;
    for (const raw of lines) {
      const line = raw.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
      const bullet = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (bullet) { if (!inList) { html += '<ul>'; inList = true; } html += `<li>${bullet[1]}</li>`; continue; }
      if (inList) { html += '</ul>'; inList = false; }
      const h = line.match(/^#{1,4}\s+(.*)$/);
      if (h) html += `<p><b>${h[1]}</b></p>`;
      else if (line.trim()) html += `<p>${line}</p>`;
    }
    return html + (inList ? '</ul>' : '');
  }
  async function ask(raw) {
    const { skill, question: q } = pickSkill(raw.trim());
    let question = q;
    if (!question) return status('Type a question or tap a button.', 'err');
    if (question.length > 500) return status('Questions can be up to 500 characters.', 'err');
    $('#ask').disabled = true; $('#answer').hidden = true;
    try {
      // Page text is untrusted: don't mix it with personal memory (and the server never learns from it).
      const body = { question, ...(think ? { model: 'plus' } : {}), ...(web ? { web: true } : {}), ...(skill ? { skill: { name: skill.name, instructions: skill.instructions } } : {}) };
      let page = null;
      if ($('#use-page').checked) {
        status('Reading the page…');
        page = await readPage();
        body.attachments = [{ name: `${page.selection ? 'Highlighted text from' : 'Web page'}: ${page.title || page.url || 'this page'}`.slice(0, 100), text: `${page.url ? `URL: ${page.url}\n\n` : ''}${page.text}` }];
        body.use_memory = false;
      }
      if ($('#save-chat').checked) {
        const c = await api('/v1/chats', {});
        body.chat_id = c.id;
      }
      $('#edit-result').hidden = true;
      status((think ? 'Thinking with Qwen + Llama + Gemma (up to a minute)' : 'Thinking') + (skill ? ` with "${skill.name}"` : '') + '…');
      const r = await api('/v1/ask', body);
      const who = r.model === 'plus' ? 'Open Source+' : r.model || (r.mode === 'docs' ? 'your docs' : '');
      $('#answer').innerHTML = format(r.answer || r.message || 'No answer.') +
        `<div class="meta">${esc([who && `Answered by ${who}`, r.skill && `skill: ${r.skill}`, page && `read ${page.selection ? 'your highlighted text' : 'this page'}${page.cut ? ' (first 15,000 characters)' : ''}`].filter(Boolean).join(' · '))}` +
        webLinks(r) +
        (r.chat_id ? ` · <a href="${CHAT_PAGE}?chat=${encodeURIComponent(r.chat_id)}" target="_blank" rel="noopener">Continue in chat</a>` : '') + '</div>';
      $('#answer').hidden = false; status('');
      await session.set({ at: Date.now() });
    } catch (e) { status(e.message, 'err'); } finally { $('#ask').disabled = false; }
  }
  $('#ask').addEventListener('click', () => go($('#question').value));
  $('#question').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); go($('#question').value); } });
  $('#web').addEventListener('click', () => { web = !web; $('#web').setAttribute('aria-pressed', String(web)); });
  // Links to the web pages a web search used (https only, escaped).
  function webLinks(r) {
    const hits = (r.live_data || []).filter((d) => d.tool === 'web_search' && d.data && Array.isArray(d.data.results)).flatMap((d) => d.data.results).slice(0, 5);
    if (!hits.length) return '';
    return '<div class="meta">Searched the web: ' + hits.filter((h) => /^https:\/\//.test(h.url))
      .map((h) => `<a href="${esc(h.url)}" target="_blank" rel="noopener noreferrer">${esc((h.title || h.url).slice(0, 60))}</a>`).join(' · ') + '</div>';
  }
  $('#think').addEventListener('click', () => { think = !think; $('#think').setAttribute('aria-pressed', String(think)); });

  start().catch((e) => status(e.message, 'err'));
})();
