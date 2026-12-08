// Open Verse Ai Chrome extension side panel (popup.html is loaded as the side panel).
// - Agent mode: a chat whose tool loop runs in background.js (/v1/agent). It can read this tab, search the
//   web, check the trading bot's portfolio, save memory and work in Google Docs, and asks you before
//   overwriting a doc or saving memory after it read outside text.
// - Owner key encrypted with a passcode (5+ characters) (PBKDF2-SHA256 600k → AES-GCM), stored in chrome.storage.local.
// - While unlocked, the key sits in chrome.storage.session (memory only, gone when Chrome closes) for 15 minutes.
// - The page is read ONLY when you ask (activeTab + scripting), and sent as an attachment the API treats as data.
// - "Edit page" asks the API for a list of checked edit actions and applies them (background.js). Google Docs
//   are read through Docs' export link and edited through the Google Docs API (your own Google sign-in).
// - Skills: saved instructions (chrome.storage.local, synced with the chat page via /v1/skills) sent with a question or edit when you turn one on.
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
  let apiBase = DEFAULT_API, ownerKey = null, think = false, web = false, mode = 'agent', skills = [], activeSkill = null, editingSkill = null, tabNow = null;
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
    for (const s of ['setup', 'locked', 'main', 'skills', 'memory']) $('#' + s).hidden = s !== id;
    $('#lock').hidden = $('#skills-btn').hidden = $('#memory-btn').hidden = !['main', 'skills', 'memory'].includes(id);
    const focus = { setup: '#key', locked: '#pin', main: '#question', skills: '#skill-name', memory: '#pf-about' }[id];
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
    showTab(tab);
    await loadSkills();
    setMode(mode);
    await loadChat();
    // The last edit on this tab (the popup may have closed while it ran).
    if (tab) {
      const k = 'last:' + tab.id, last = (await session.get(k))[k];
      if (last && Date.now() - last.at < 30 * 60 * 1000) showEditResult(last);
    }
  }

  // The side panel stays open while you switch tabs: keep the tab line current.
  function showTab(tab) {
    tabNow = tab;
    $('#page').classList.remove('blocked'); $('#mode-edit').disabled = false; $('#use-page').checked = true;
    $('#page-title').textContent = tab ? (tab.title || tab.url || 'This page') : 'No page';
    const why = tab && blockedReason(tab.url);
    if (why) { $('#page').classList.add('blocked'); $('#page-title').textContent = why; $('#use-page').checked = false; $('#mode-edit').disabled = true; if (mode === 'edit') setMode('agent'); }
    else if (mode !== 'agent') setMode(mode);
  }
  const refreshTab = async () => { if (!$('#main').hidden) showTab(await activeTab()); };
  chrome.tabs.onActivated.addListener(refreshTab);
  chrome.tabs.onUpdated.addListener((id, info) => { if (tabNow && id === tabNow.id && (info.title || info.url)) refreshTab(); });

  // ---------- modes: Agent / Ask / Edit page ----------
  const isDoc = () => Boolean(tabNow && OVAGDocs.docIdFrom(tabNow.url));
  const QUICK = {
    agent: [['My P&L today', 'How much money am I up or down today and overall? Include open positions and days left.'], ['Summarize this tab', 'Summarize the page I have open.'], ['News on my positions', 'Check my portfolio, then search the web for news on my open positions.']],
    ask: [['Summarize', 'Summarize this page in simple words.'], ['Explain simply', "Explain the main idea of this page simply, like I'm in 9th grade."], ['Study guide', 'Make a study guide from this page: key terms, main ideas, and 5 practice questions.']],
    web: [['Dark mode', 'Make this page dark mode with easy-to-read text.'], ['Hide ads & popups', 'Hide ads, cookie banners, popups and sidebars.'], ['Bigger text', 'Make the text bigger and easier to read.'], ['Highlight key points', 'Highlight the most important sentences in yellow.']],
    gdoc: [['Fix grammar', 'Fix spelling and grammar mistakes without changing my meaning.'], ['Highlight key points', 'Highlight the most important sentences in yellow.'], ['Add summary box', 'Add a box at the top with a 3-sentence summary of the document.'], ['Add headings', 'Turn the section titles into headings.']],
  };
  function setMode(m) {
    mode = m;
    $('#mode-agent').setAttribute('aria-selected', String(m === 'agent'));
    $('#mode-ask').setAttribute('aria-selected', String(m === 'ask'));
    $('#chat').hidden = $('#agent-bar').hidden = m !== 'agent' || !chat.length;
    if (m === 'agent') { $('#answer').hidden = $('#edit-result').hidden = true; }
    $('#mode-edit').setAttribute('aria-selected', String(m === 'edit'));
    $('#use-page-wrap').hidden = $('#save-chat-wrap').hidden = $('#think').hidden = $('#web').hidden = m !== 'ask';
    $('#question').placeholder = m === 'agent' ? 'Ask anything. "Remember that…" saves to memory.' : m === 'edit' ? (isDoc() ? 'What should I change in this doc? e.g. "add a table of the dates"' : 'What should I change on this page?') : 'Ask about this page…';
    const set = QUICK[m === 'agent' ? 'agent' : m === 'ask' ? 'ask' : isDoc() ? 'gdoc' : 'web'];
    $('#quick').replaceChildren(...set.map(([label, q]) => {
      const b = document.createElement('button');
      b.className = 'chip'; b.textContent = label;
      b.addEventListener('click', () => { $('#question').value = q; go(q); });
      return b;
    }));
  }
  $('#mode-agent').addEventListener('click', () => setMode('agent'));
  $('#mode-ask').addEventListener('click', () => setMode('ask'));
  $('#mode-edit').addEventListener('click', () => setMode('edit'));
  const go = (q) => (mode === 'edit' ? editPage(q) : mode === 'agent' ? agentTurn(q) : ask(q));

  // ---------- agent chat (loop runs in background.js) ----------
  const MAX_TURNS = 20;
  let chat = [], running = false, pendingConfirm = null;
  const chatKey = async () => 'agentChat:' + (await chrome.windows.getCurrent()).id;
  async function loadChat() { const k = await chatKey(); chat = (await session.get(k))[k] || []; renderChat(); }
  async function saveChat() { await session.set({ [await chatKey()]: chat.slice(-MAX_TURNS) }); }
  function sourcesHtml(list) {
    const ok = (list || []).filter((x) => /^https:\/\//.test(x.url)).slice(0, 6);
    return ok.length ? 'Sources: ' + ok.map((x) => `<a href="${esc(x.url)}" target="_blank" rel="noopener noreferrer">${esc(String(x.title || x.url).slice(0, 60))}</a>`).join(' · ') : '';
  }
  function msgEl(m) {
    const d = document.createElement('div');
    d.className = 'msg ' + (m.role === 'user' ? 'user' : 'bot');
    if (m.role === 'user') d.textContent = m.content;
    else {
      const meta = [m.steps && m.steps.length ? `Used: ${[...new Set(m.steps)].join(', ')}` : '', m.model ? `by ${esc(m.model)}` : ''].filter(Boolean).join(' · ');
      const src = sourcesHtml(m.sources);
      d.innerHTML = format(m.content) + (meta || src ? `<div class="meta">${[esc(meta), src].filter(Boolean).join('<br>')}</div>` : '');
    }
    return d;
  }
  function renderChat() {
    $('#chat').replaceChildren(...chat.map(msgEl));
    $('#chat').hidden = $('#agent-bar').hidden = mode !== 'agent' || !chat.length;
    $('#chat').scrollTop = $('#chat').scrollHeight;
  }
  function askConfirm(m, port) {
    pendingConfirm = { id: m.id, port };
    $('#confirm-title').textContent = m.title; $('#confirm-detail').textContent = m.detail || '';
    $('#confirm').hidden = false; $('#confirm-yes').focus();
  }
  function answerConfirm(ok) {
    if (!pendingConfirm) return;
    try { pendingConfirm.port.postMessage({ type: 'confirm-reply', id: pendingConfirm.id, ok }); } catch { /* port closed */ }
    pendingConfirm = null; $('#confirm').hidden = true;
  }
  $('#confirm-yes').addEventListener('click', () => answerConfirm(true));
  $('#confirm-no').addEventListener('click', () => answerConfirm(false));
  $('#new-chat').addEventListener('click', async () => { if (running) return; chat = []; await saveChat(); renderChat(); status(''); });
  async function agentTurn(raw) {
    const text = raw.trim();
    if (!text) return status('Type a message or tap a button.', 'err');
    if (text.length > 4000) return status('Messages can be up to 4,000 characters.', 'err');
    if (running) return;
    running = true; $('#ask').disabled = true; $('#question').value = '';
    chat.push({ role: 'user', content: text }); renderChat();
    const stepsEl = document.createElement('div'); stepsEl.className = 'steps';
    $('#chat').append(stepsEl); status('Thinking…');
    const port = chrome.runtime.connect({ name: 'agent' });
    const finish = async () => { running = false; $('#ask').disabled = false; answerConfirm(false); try { port.disconnect(); } catch { /* gone */ } await saveChat(); await session.set({ at: Date.now() }); };
    port.onMessage.addListener(async (m) => {
      if (m.type === 'step') {
        if (m.done || !m.running) { const last = stepsEl.lastElementChild; if (last && last.dataset.running && m.done) last.remove(); }
        const line = document.createElement('div'); line.textContent = (m.error ? '✗ ' : m.running ? '… ' : '✓ ') + m.label;
        if (m.error) line.className = 'err';
        if (m.running) line.dataset.running = '1';
        stepsEl.append(line); $('#chat').scrollTop = $('#chat').scrollHeight; status(m.running ? m.label + '…' : 'Thinking…');
      } else if (m.type === 'confirm') { status('Waiting for you to confirm…'); askConfirm(m, port); }
      else if (m.type === 'done') { chat.push({ role: 'assistant', content: m.answer || 'No answer.', sources: m.sources, model: m.model, steps: m.steps }); status(''); await finish(); renderChat(); }
      else if (m.type === 'error') { chat.pop(); status(m.error, 'err'); $('#question').value = text; await finish(); renderChat(); if (/Unlock again|Locked/.test(m.error)) { await session.remove(['key', 'at']); show('locked'); } }
    });
    port.onDisconnect.addListener(() => { if (running) { status('The agent stopped. Try again.', 'err'); running = false; $('#ask').disabled = false; } });
    const windowId = (await chrome.windows.getCurrent()).id;
    port.postMessage({ type: 'run', windowId, messages: chat.slice(-MAX_TURNS).map((x) => ({ role: x.role, content: x.content.slice(0, 4000) })) });
  }

  // ---------- memory: profile + saved facts ----------
  const PROFILE_PARTS = [['about', 'About me'], ['projects', 'My trading bot / Command Center'], ['prefs', 'How I like answers']];
  async function openMemory() {
    show('memory'); status('');
    const { profileParts = {} } = await store.get('profileParts');
    for (const [k] of PROFILE_PARTS) $('#pf-' + k).value = profileParts[k] || '';
    loadFacts();
  }
  $('#pf-save').addEventListener('click', async () => {
    const parts = Object.fromEntries(PROFILE_PARTS.map(([k]) => [k, $('#pf-' + k).value.trim()]));
    const profile = PROFILE_PARTS.filter(([k]) => parts[k]).map(([k, label]) => `${label}:\n${parts[k]}`).join('\n\n').slice(0, 4000);
    await store.set({ profileParts: parts, profile }); status('Profile saved. The agent uses it from your next message.', 'ok');
  });
  async function apiCall(path, method) {
    const r = await fetch(apiBase + path, { method, headers: { Authorization: 'Bearer ' + ownerKey } });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { await session.remove(['key', 'at']); show('locked'); throw new Error('Session ended. Unlock again.'); }
    if (!r.ok) throw new Error((d.error && d.error.message) || `Request failed (HTTP ${r.status}).`);
    return d;
  }
  async function loadFacts() {
    try {
      const { facts = [] } = await apiCall('/v1/memory/facts', 'GET');
      $('#facts').replaceChildren(...facts.slice(0, 100).map((f) => {
        const row = document.createElement('div'); row.className = 'skill-item';
        const t = document.createElement('div'); t.className = 'name'; t.style.whiteSpace = 'normal'; t.textContent = (f.kind === 'fact' ? '' : f.kind + ': ') + f.text;
        const del = document.createElement('button'); del.className = 'ghost small'; del.textContent = 'Forget';
        del.addEventListener('click', async () => { try { await apiCall('/v1/memory/facts/' + encodeURIComponent(f.id), 'DELETE'); row.remove(); } catch (e) { status(e.message, 'err'); } });
        row.append(t, del); return row;
      }));
      if (!facts.length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'Nothing saved yet. Tell the agent "remember that…".'; $('#facts').append(p); }
    } catch (e) { status(e.message, 'err'); }
  }
  $('#facts-refresh').addEventListener('click', loadFacts);
  $('#memory-btn').addEventListener('click', () => (!$('#memory').hidden ? enterMain() : openMemory()));
  $('#memory-back').addEventListener('click', () => { status(''); enterMain(); });

  // ---------- read any tab (optional host permission) ----------
  const ALL = { origins: ['<all_urls>'] };
  async function refreshTabAccess() { const on = await chrome.permissions.contains(ALL); $('#all-tabs').hidden = on; $('#all-tabs-off').hidden = !on; }
  $('#all-tabs').addEventListener('click', async () => { try { status((await chrome.permissions.request(ALL)) ? 'The agent can read the tab you are on when you ask.' : 'Not changed.', 'ok'); } catch (e) { status(e.message, 'err'); } refreshTabAccess(); });
  $('#all-tabs-off').addEventListener('click', async () => { await chrome.permissions.remove(ALL); status('Turned off.'); refreshTabAccess(); });

  // ---------- skills ----------
  // Synced with the chat page through /v1/skills (owner key). Local storage is the offline copy;
  // if the API can't be reached, the next save uploads the list again.
  const skillBody = () => JSON.stringify({ skills: skills.map(({ id, name, instructions, enabled }) => ({ id, name, instructions, enabled: enabled !== false })) });
  async function pushSkills() {
    try {
      const r = await fetch(apiBase + '/v1/skills', { method: 'POST', headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' }, body: skillBody() });
      if (r.ok) { skills = (await r.json()).skills; await store.set({ skills }); }
    } catch { /* offline: kept locally */ }
  }
  async function loadSkills() {
    skills = (await store.get('skills')).skills || [];
    try {
      const r = await fetch(apiBase + '/v1/skills', { headers: { Authorization: 'Bearer ' + ownerKey } });
      if (r.ok) {
        const remote = (await r.json()).skills || [];
        if (remote.length || !skills.length) { skills = remote; await store.set({ skills }); } else await pushSkills();
      }
    } catch { /* offline: use the local copy */ }
    if (activeSkill && !skills.some((k) => k.id === activeSkill)) activeSkill = null;
    renderSkills();
  }
  async function saveSkills() { await store.set({ skills }); renderSkills(); await pushSkills(); renderSkills(); }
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
  $('#skills-btn').addEventListener('click', async () => { if (!$('#skills').hidden) return enterMain(); show('skills'); status(''); await refreshGoogle(); await refreshTabAccess(); });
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
  const MIN_NEW = 5, MIN_OLD = 5;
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
        catch { throw new Error("Couldn't read this doc. Sign in with Google under Settings → Google Docs, or use File → Download → .txt and add it with + in the chat page."); }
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
