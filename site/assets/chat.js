// Open Verse Ai chat page: saved chats (D1 via the Worker), folders, pins, model choice,
// memory toggle, markdown/code/math rendering. Needs the unlocked owner key from lock.js.
// Side panel views: Chats (by date), Search, Library (pinned + folders) and Skills (saved
// instructions synced with the Chrome extension through /v1/skills, cached in localStorage).
(() => {
  const API = window.OVA_CONFIG.API_BASE.replace(/\/$/, '');
  const $ = (s, r = document) => r.querySelector(s);
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids) if (k != null) n.append(k);
    return n;
  };
  const LS = { sideOpen: 'ova.chat.sideOpen', view: 'ova.chat.view', closedFolders: 'ova.chat.closedFolders', model: 'ova.chat.model', memory: 'ova.chat.memory', skills: 'ova.chat.skills' };
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };

  const MODEL_NAMES = {
    'qwen3.8-27b': 'Qwen 3.8 27B', 'gemma-4-26b-a4b-it': 'Gemma 4 26B', 'llama-4-scout-17b-16e-instruct': 'Llama 4 Scout',
    'llama-3.3-70b-instruct-fp8-fast': 'Llama 3.3 70B', 'mistral-small-3.1-24b-instruct': 'Mistral Small 3.1',
    'nemotron-3-ultra-550b-a55b': 'Nemotron 3 Ultra', plus: 'OpenVerse+',
  };
  const prettyModel = (m) => MODEL_NAMES[m] || m || '';

  const VIEWS = { chats: 'Chats', search: 'Search', library: 'Library', skills: 'Skills' };
  const state = { folders: [], chats: [], activeId: null, pendingFolder: null, busy: false, closed: new Set(lsGet(LS.closedFolders, [])), query: '', files: [], think: false, image: false,
    view: VIEWS[lsGet(LS.view, 'chats')] ? lsGet(LS.view, 'chats') : 'chats', skills: lsGet(LS.skills, []), skillsSynced: false, skillsNote: '', editing: null };
  const MAX_SKILLS = 30, MAX_SKILL_NAME = 60, MAX_SKILL_CHARS = 4000;
  const app = $('#app');
  const MAX_FILE_CHARS = 15000, MAX_TOTAL_CHARS = 40000, MAX_FILES = 5, MAX_PDF_PAGES = 40;

  // ---------- API ----------
  async function api(path, { method = 'GET', body } = {}) {
    const key = window.OVA && window.OVA.key();
    if (!key) { window.OVA && window.OVA.lock(); throw new Error('Locked'); }
    let res;
    try {
      res = await fetch(API + path, { method, headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    } catch { throw new Error('Could not reach the Open Verse Ai API.'); }
    const data = await res.json().catch(() => null);
    if (res.status === 401) { window.OVA.lock(); throw new Error('Session ended. Unlock again.'); }
    if (!res.ok) {
      let msg = (data && data.error && data.error.message) || `Request failed (HTTP ${res.status}).`;
      const retry = res.headers.get('Retry-After');
      if (res.status === 429 && retry) msg += ` Try again in ${retry}s.`;
      throw new Error(msg);
    }
    return data;
  }

  // ---------- sidebar ----------
  function dayGroup(iso) {
    const d = new Date(iso); const t = new Date(); t.setHours(0, 0, 0, 0);
    const diff = (t - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000;
    if (diff <= 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff < 7) return 'Previous 7 Days';
    if (diff < 30) return 'Previous 30 Days';
    return 'Older';
  }
  const dots = () => el('span', { 'aria-hidden': 'true', text: '⋯' });
  function chatItem(c) {
    const item = el('div', { class: 'item' + (c.id === state.activeId ? ' active' : ''), role: 'button', tabindex: '0', 'data-id': c.id, title: c.title },
      c.pinned ? el('span', { 'aria-hidden': 'true', text: '📌' }) : null,
      el('span', { class: 't', text: c.title }),
      el('button', { class: 'icon-btn more', 'aria-label': `Options for ${c.title}`, onclick: (e) => { e.stopPropagation(); chatMenu(c, e.currentTarget); } }, dots()));
    item.addEventListener('click', () => openChat(c.id));
    item.addEventListener('keydown', (e) => { if (e.key === 'Enter') openChat(c.id); });
    return item;
  }
  function section(title, kids, action) {
    return el('div', { class: 'sec' }, el('div', { class: 'sec-head' }, el('span', { text: title }), action || null), ...kids);
  }
  const note = (text) => el('div', { class: 'empty-note', text });
  function folderNode(f, kids) {
    const closed = state.closed.has(f.id);
    const head = el('div', { class: 'item', role: 'button', tabindex: '0', 'aria-expanded': String(!closed) },
      el('svg', { class: 'chev', width: '12', height: '12', viewBox: '0 0 24 24' }),
      el('span', { 'aria-hidden': 'true', text: '📁' }),
      el('span', { class: 't', text: f.name }),
      el('button', { class: 'icon-btn more', title: `New chat in ${f.name}`, 'aria-label': `New chat in ${f.name}`, onclick: (e) => { e.stopPropagation(); newChat(f.id); } }, el('span', { text: '+' })),
      el('button', { class: 'icon-btn more', 'aria-label': `Options for folder ${f.name}`, onclick: (e) => { e.stopPropagation(); folderMenu(f, e.currentTarget); } }, dots()));
    head.querySelector('.chev').innerHTML = '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
    const toggle = () => { closed ? state.closed.delete(f.id) : state.closed.add(f.id); lsSet(LS.closedFolders, [...state.closed]); renderSidebar(); };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => { if (e.key === 'Enter') toggle(); });
    return el('div', { class: 'folder' + (closed ? ' closed' : '') }, head,
      el('div', { class: 'kids' }, ...(kids.length ? kids.map(chatItem) : [note('No chats yet')])));
  }
  // Chats: every chat, newest first, grouped by day.
  function chatsView(list) {
    const groups = new Map();
    for (const c of state.chats) { const g = dayGroup(c.updated_at); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(c); }
    const kids = [];
    for (const [g, cs] of groups) kids.push(el('div', { class: 'group-label', text: g }), ...cs.map(chatItem));
    list.append(kids.length ? el('div', { class: 'sec' }, ...kids) : note('Your chats will show up here.'));
  }
  // Search: chat titles and folder names.
  function searchView(list) {
    if (!state.query) { list.append(note('Type to search your chats by title or folder.')); return; }
    const q = state.query.toLowerCase();
    const folderHits = new Set(state.folders.filter((f) => f.name.toLowerCase().includes(q)).map((f) => f.id));
    const hits = state.chats.filter((c) => c.title.toLowerCase().includes(q) || folderHits.has(c.folder_id));
    list.append(section(`${hits.length} result${hits.length === 1 ? '' : 's'} for "${state.query}"`, hits.length ? hits.map(chatItem) : [note('No chats match.')]));
  }
  // Library: what you kept, pinned chats and folders.
  function libraryView(list) {
    const pinned = state.chats.filter((c) => c.pinned);
    list.append(section('Pinned', pinned.length ? pinned.map(chatItem) : [note('Pin a chat from its ⋯ menu to keep it here.')]));
    const folders = state.folders.map((f) => folderNode(f, state.chats.filter((c) => c.folder_id === f.id)));
    list.append(section('Folders', folders.length ? folders : [note('Make folders like "Math" to group chats.')],
      el('button', { class: 'link-btn', onclick: () => createFolder().catch(toastErr) }, el('span', { text: '+ New folder' }))));
  }
  function renderSidebar() {
    const list = $('#side-list');
    list.replaceChildren();
    const v = state.view;
    $('#side-title').textContent = VIEWS[v];
    $('#search-box').hidden = v !== 'search';
    $('#new-chat').hidden = v === 'skills';
    const open = app.classList.contains('side-open');
    document.querySelectorAll('[data-view]').forEach((b) => {
      const on = b.dataset.view === v && (open || b.closest('.side-tabs'));
      b.classList.toggle('on', Boolean(on));
      if (b.getAttribute('role') === 'tab') b.setAttribute('aria-selected', String(b.dataset.view === v));
    });
    if (v === 'search') searchView(list);
    else if (v === 'library') libraryView(list);
    else if (v === 'skills') skillsView(list);
    else chatsView(list);
  }

  // ---------- skills ----------
  // Same format as the extension: { id, name, instructions, enabled }. Turned-on skills are sent with
  // every question as the owner-only "skill" field of /v1/ask; "/name question" uses one skill once.
  const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '');
  const newSkillId = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
  const cleanName = (t) => String(t || '').replace(/[\r\n<>"]/g, ' ').trim().slice(0, MAX_SKILL_NAME);
  async function loadSkills() {
    try {
      const d = await api('/v1/skills');
      const local = state.skills;
      if (!d.skills.length && local.length) {
        // First sync from this browser: upload what was saved here before.
        const r = await api('/v1/skills', { method: 'POST', body: { skills: local } });
        state.skills = r.skills;
      } else state.skills = d.skills;
      state.skillsSynced = true; state.skillsNote = '';
    } catch (err) {
      state.skillsSynced = false;
      state.skillsNote = `Saved in this browser only (${err.message})`;
    }
    lsSet(LS.skills, state.skills);
    renderSkillsOn(); if (state.view === 'skills') renderSidebar();
  }
  async function storeSkills(next) {
    const prev = state.skills;
    state.skills = next; lsSet(LS.skills, next); renderSkillsOn(); renderSidebar();
    try {
      const r = await api('/v1/skills', { method: 'POST', body: { skills: next.map(({ id, name, instructions, enabled }) => ({ id, name, instructions, enabled })) } });
      state.skills = r.skills; state.skillsSynced = true; state.skillsNote = '';
    } catch (err) {
      if (/^(Locked|Session ended)/.test(err.message)) { state.skills = prev; lsSet(LS.skills, prev); throw err; }
      // Not reachable (or the API is older): keep it in this browser and sync on the next save.
      state.skillsSynced = false; state.skillsNote = `Saved in this browser only (${err.message})`;
    }
    lsSet(LS.skills, state.skills); renderSkillsOn(); renderSidebar();
  }
  function skillForm(k) {
    const name = el('input', { class: 'sk-name', maxlength: String(MAX_SKILL_NAME), placeholder: 'Name, e.g. Essay coach', 'aria-label': 'Skill name', value: k ? k.name : '' });
    const text = el('textarea', { class: 'sk-text', rows: '6', maxlength: String(MAX_SKILL_CHARS), placeholder: 'Instructions, e.g. Give feedback on structure first, then grammar. Keep it under 200 words.', 'aria-label': 'Skill instructions' });
    text.value = k ? k.instructions : '';
    const count = el('span', { class: 'sk-count', text: `${text.value.length}/${MAX_SKILL_CHARS}` });
    text.addEventListener('input', () => { count.textContent = `${text.value.length}/${MAX_SKILL_CHARS}`; });
    const err = el('div', { class: 'sk-err', role: 'alert' });
    const save = async () => {
      const n = cleanName(name.value), ins = text.value.trim();
      if (!n || !ins) { err.textContent = 'Give the skill a name and instructions.'; return; }
      if (state.skills.some((x) => x.id !== (k && k.id) && slug(x.name) === slug(n))) { err.textContent = 'You already have a skill with that name.'; return; }
      let next;
      if (k) next = state.skills.map((x) => (x.id === k.id ? { ...x, name: n, instructions: ins } : x));
      else {
        if (state.skills.length >= MAX_SKILLS) { err.textContent = `You can save up to ${MAX_SKILLS} skills.`; return; }
        next = [...state.skills, { id: newSkillId(), name: n, instructions: ins, enabled: true }];
      }
      state.editing = null;
      try { await storeSkills(next); } catch (e) { toastErr(e); }
    };
    setTimeout(() => name.focus(), 0);
    return el('div', { class: 'sk-form' }, name, text,
      el('div', { class: 'sk-actions' }, count,
        el('button', { type: 'button', class: 'ghost', onclick: () => { state.editing = null; renderSidebar(); } }, el('span', { text: 'Cancel' })),
        el('button', { type: 'button', onclick: save }, el('span', { text: k ? 'Save changes' : 'Save skill' }))), err);
  }
  function skillsView(list) {
    list.append(el('p', { class: 'sk-help', text: 'Skills are instructions you save once. Turned-on skills are used for every message; type /name at the start of a message to use one just once.' }));
    const rows = state.skills.map((k) => {
      if (state.editing === k.id) return skillForm(k);
      const sw = el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(k.enabled !== false), 'aria-label': `Use ${k.name}`, title: k.enabled !== false ? 'On' : 'Off',
        onclick: () => storeSkills(state.skills.map((x) => (x.id === k.id ? { ...x, enabled: x.enabled === false } : x))).catch(toastErr) }, el('i'));
      return el('div', { class: 'item skill' + (k.enabled !== false ? ' on' : '') , title: k.instructions.slice(0, 300) },
        sw, el('span', { class: 't', text: k.name }),
        el('button', { class: 'icon-btn more', 'aria-label': `Options for ${k.name}`, onclick: (e) => { e.stopPropagation(); skillMenu(k, e.currentTarget); } }, dots()));
    });
    list.append(section('Your skills', rows.length ? rows : [note('No skills yet.')],
      state.editing === 'new' ? null : el('button', { class: 'link-btn', onclick: () => { state.editing = 'new'; renderSidebar(); } }, el('span', { text: '+ New skill' }))));
    if (state.editing === 'new') list.append(skillForm(null));
    list.append(el('div', { class: 'sk-sync' + (state.skillsSynced ? ' ok' : ''), text: state.skillsSynced ? '✓ Synced with your account and the extension' : (state.skillsNote || 'Not synced yet') }));
  }
  function skillMenu(k, anchor) {
    openMenu(anchor, [
      mItem('Edit', () => { state.editing = k.id; renderSidebar(); }),
      mItem(k.enabled !== false ? 'Turn off' : 'Turn on', () => storeSkills(state.skills.map((x) => (x.id === k.id ? { ...x, enabled: x.enabled === false } : x)))),
      mItem('Use once in next message', () => { input.value = `/${slug(k.name)} ` + input.value.replace(/^\/\S+\s*/, ''); autosize(); input.focus(); }),
      el('hr'),
      mItem('Delete', async () => { if (!confirm(`Delete the skill "${k.name}"?`)) return; await storeSkills(state.skills.filter((x) => x.id !== k.id)); }, 'danger'),
    ]);
  }
  // The chips above the composer show which skills are on; × turns one off.
  function renderSkillsOn() {
    const on = state.skills.filter((k) => k.enabled !== false);
    const box = $('#skills-on');
    box.hidden = !on.length;
    box.replaceChildren(...on.map((k) => el('span', { class: 'chip skill-chip', title: k.instructions.slice(0, 200) },
      el('span', { text: '✦' }), el('span', { class: 'n', text: k.name }),
      el('button', { type: 'button', 'aria-label': `Turn off ${k.name}`, onclick: () => storeSkills(state.skills.map((x) => (x.id === k.id ? { ...x, enabled: false } : x))).catch(toastErr) }, el('span', { text: '×' })))));
  }
  // Picks the skill for a message: "/name rest" uses that skill once; otherwise all turned-on skills, merged.
  function pickSkill(text) {
    const m = /^\/(\S+)\s+([\s\S]+)$/.exec(text);
    if (m) {
      const k = state.skills.find((x) => slug(x.name) === slug(m[1])) || state.skills.find((x) => slug(x.name).startsWith(slug(m[1])));
      if (k) return { skill: { name: k.name, instructions: k.instructions }, text: m[2].trim() };
    }
    const on = state.skills.filter((k) => k.enabled !== false);
    if (!on.length) return { skill: null, text };
    if (on.length === 1) return { skill: { name: on[0].name, instructions: on[0].instructions }, text };
    const instructions = on.map((k) => `## ${k.name}\n${k.instructions}`).join('\n\n');
    if (instructions.length > MAX_SKILL_CHARS) throw new Error(`Your turned-on skills are ${instructions.length.toLocaleString()} characters together; the limit is ${MAX_SKILL_CHARS.toLocaleString()}. Turn some off in Skills.`);
    return { skill: { name: cleanName(on.map((k) => k.name).join(' + ')), instructions }, text };
  }

  // ---------- menus + modal ----------
  const menu = $('#menu');
  function openMenu(anchor, entries) {
    menu.replaceChildren(...entries);
    menu.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = Math.min(r.left, innerWidth - w - 8) + 'px';
    menu.style.top = (r.bottom + h + 8 > innerHeight ? Math.max(8, r.top - h - 4) : r.bottom + 4) + 'px';
    setTimeout(() => menu.querySelector('button') && menu.querySelector('button').focus(), 0);
  }
  const closeMenu = () => { menu.hidden = true; };
  document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenu(); closeModal(null); } });
  const mItem = (label, fn, cls) => el('button', { class: cls || '', role: 'menuitem', onclick: async () => { closeMenu(); try { await fn(); } catch (err) { toastErr(err); } } }, el('span', { text: label }));

  let modalResolve = null;
  function prompt(label, value = '') {
    $('#modal-label').textContent = label;
    $('#modal-input').value = value;
    $('#modal').hidden = false;
    setTimeout(() => { $('#modal-input').focus(); $('#modal-input').select(); }, 0);
    return new Promise((res) => { modalResolve = res; });
  }
  function closeModal(v) { if ($('#modal').hidden) return; $('#modal').hidden = true; const r = modalResolve; modalResolve = null; r && r(v); }
  $('#modal-ok').onclick = () => closeModal($('#modal-input').value.trim() || null);
  $('#modal-cancel').onclick = () => closeModal(null);
  $('#modal-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); closeModal($('#modal-input').value.trim() || null); } });

  function chatMenu(c, anchor) {
    const entries = [
      mItem(c.pinned ? 'Unpin' : 'Pin', async () => { await api(`/v1/chats/${c.id}`, { method: 'PATCH', body: { pinned: !c.pinned } }); await loadList(); }),
      mItem('Rename', async () => { const t = await prompt('Rename chat', c.title); if (!t) return; await api(`/v1/chats/${c.id}`, { method: 'PATCH', body: { title: t } }); await loadList(); }),
      el('hr'), el('div', { class: 'sub-label', text: 'Move to folder' }),
      ...state.folders.filter((f) => f.id !== c.folder_id).map((f) => mItem('📁 ' + f.name, async () => { await api(`/v1/chats/${c.id}`, { method: 'PATCH', body: { folder_id: f.id } }); await loadList(); })),
      c.folder_id ? mItem('No folder', async () => { await api(`/v1/chats/${c.id}`, { method: 'PATCH', body: { folder_id: null } }); await loadList(); }) : null,
      mItem('+ New folder…', async () => { const f = await createFolder(); if (f) { await api(`/v1/chats/${c.id}`, { method: 'PATCH', body: { folder_id: f.id } }); await loadList(); } }),
      el('hr'),
      mItem('Delete', async () => {
        if (!confirm(`Delete "${c.title}"? This can't be undone.`)) return;
        await api(`/v1/chats/${c.id}`, { method: 'DELETE' });
        if (state.activeId === c.id) newChat();
        await loadList();
      }, 'danger'),
    ].filter(Boolean);
    openMenu(anchor, entries);
  }
  function folderMenu(f, anchor) {
    openMenu(anchor, [
      mItem('New chat in folder', () => newChat(f.id)),
      mItem('Rename', async () => { const n = await prompt('Rename folder', f.name); if (!n) return; await api(`/v1/folders/${f.id}`, { method: 'PATCH', body: { name: n } }); await loadList(); }),
      mItem('Delete folder', async () => {
        if (!confirm(`Delete folder "${f.name}"? Its chats are kept and moved to Recent.`)) return;
        await api(`/v1/folders/${f.id}`, { method: 'DELETE' }); await loadList();
      }, 'danger'),
    ]);
  }
  async function createFolder() {
    const name = await prompt('New folder name (e.g. Math)');
    if (!name) return null;
    const f = await api('/v1/folders', { method: 'POST', body: { name } });
    await loadList();
    return f;
  }

  // ---------- rendering ----------
  const thread = $('#thread');
  const main = $('.main');
  function setEmpty(on) { main.classList.toggle('empty', on); }
  // Model output can be steered by text in attached files or memory. Anything that loads a URL by
  // itself (images, media, frames, forms) could leak private data in that URL, so only plain
  // formatting and links survive; links show their real address and open only on a click.
  const SANITIZE = {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['img', 'picture', 'source', 'video', 'audio', 'track', 'iframe', 'frame', 'object', 'embed', 'form', 'input', 'button', 'style', 'link', 'meta', 'base'],
    FORBID_ATTR: ['style', 'srcset', 'background', 'poster', 'formaction', 'ping'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
  };
  if (window.DOMPurify && window.DOMPurify.addHook) {
    window.DOMPurify.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A' && node.getAttribute('href')) node.setAttribute('title', node.getAttribute('href'));
    });
  }
  function renderMarkdown(container, text) {
    const html = window.marked ? window.marked.parse(String(text || ''), { breaks: true, gfm: true }) : null;
    if (html && window.DOMPurify) container.innerHTML = window.DOMPurify.sanitize(html, SANITIZE);
    else container.textContent = String(text || '');
    container.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    container.querySelectorAll('pre').forEach((pre) => {
      const code = pre.querySelector('code');
      if (code && window.hljs) { try { window.hljs.highlightElement(code); } catch { /* ignore */ } }
      pre.append(el('button', { class: 'copy-code', type: 'button', onclick: async (e) => {
        try { await navigator.clipboard.writeText(code ? code.innerText : pre.innerText); e.target.textContent = 'Copied'; setTimeout(() => (e.target.textContent = 'Copy'), 1200); } catch { /* ignore */ }
      } }, el('span', { text: 'Copy' })));
    });
    if (window.renderMathInElement) {
      try { window.renderMathInElement(container, { delimiters: [{ left: '$$', right: '$$', display: true }, { left: '\\[', right: '\\]', display: true }, { left: '\\(', right: '\\)', display: false }], throwOnError: false }); } catch { /* ignore */ }
    }
  }
  function userMsg(text, files = []) {
    return el('div', { class: 'msg user' },
      files.length ? el('div', { class: 'att' }, ...files.map((n) => el('span', { class: 'chip' }, el('span', { text: '📄' }), el('span', { class: 'n', text: n })))) : null,
      el('div', { class: 'bubble', text }));
  }
  function aiMsg(text, meta) {
    meta = meta || {};
    const content = el('div', { class: 'content' });
    renderMarkdown(content, text);
    const row = el('div', { class: 'meta-row' });
    const badge = (t, cls) => row.append(el('span', { class: 'badge ' + (cls || ''), text: t }));
    if (meta.mode === 'docs') badge('From your docs' + (meta.style === 'simple' ? ' · simplified' : ''));
    else if (meta.mode === 'math') badge('Calculator');
    else if (meta.mode === 'live') badge('Live data');
    else if (meta.mode === 'memory') badge('Memory');
    if (meta.model) badge(prettyModel(meta.model));
    if (meta.skill) badge('Skill: ' + meta.skill, 'mem');
    if (meta.fallback_from) badge(`Backup: ${prettyModel(meta.fallback_from)} was unavailable`, 'backup');
    if (meta.contributors) badge(meta.contributors.map((c) => `${prettyModel(c.model).split(' ')[0]} ${c.ok ? '✓' : '✗'}`).join(' · '));
    if (meta.calculations && meta.calculations.length) badge('Numbers computed exactly');
    const extras = [];
    const toggle = (label, build) => {
      let box = null;
      row.append(el('button', { class: 'link-btn', type: 'button', onclick: () => {
        if (box) { box.remove(); box = null; return; }
        box = build(); extras.push(box); body.append(box);
      } }, el('span', { text: label })));
    };
    if (meta.candidates && meta.candidates.length) toggle(`Compare the ${meta.candidates.length} answers`, () => el('div', { class: 'extra' },
      ...meta.candidates.map((c) => { const box = el('div', { class: 'content', style: 'margin-bottom:10px' }); renderMarkdown(box, `**${prettyModel(c.model)}:** ${c.answer}`); return box; })));
    if (meta.original_answer) toggle('Show original wording', () => el('div', { class: 'extra', text: meta.original_answer }));
    if (meta.sources && meta.sources.length) toggle(`Sources (${meta.sources.length})`, () => el('div', { class: 'extra' }, el('ol', {}, ...meta.sources.map((s) =>
      el('li', {}, s.url && /^https:\/\//.test(s.url) ? el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', text: `${s.title} › ${s.section}` }) : el('span', { text: `${s.title} › ${s.section}` }))))));
    if (meta.calculations && meta.calculations.length) toggle(`Calculations (${meta.calculations.length})`, () => el('div', { class: 'extra' }, ...meta.calculations.map((c) => el('div', { text: `${c.expression} = ${c.error ? 'error: ' + c.error : c.result}` }))));
    if (meta.live_data && meta.live_data.length) toggle('Live data sources', () => el('div', { class: 'extra' }, ...meta.live_data.flatMap((d) =>
      // A web search lists every page it found; other tools link their one source.
      d.tool === 'web_search' && d.data && Array.isArray(d.data.results)
        ? d.data.results.filter((h) => /^https:\/\//.test(h.url)).map((h) => el('div', {}, el('a', { href: h.url, target: '_blank', rel: 'noopener noreferrer', text: h.title || h.url }), el('span', { text: ` (${d.source})` })))
        : [el('div', {}, d.url && /^https:\/\//.test(d.url) ? el('a', { href: d.url, target: '_blank', rel: 'noopener noreferrer', text: d.source || d.tool }) : el('span', { text: d.source || d.tool }), d.error ? el('span', { text: ' (error: ' + d.error + ')' }) : null)])));
    if (meta.memory_sources && meta.memory_sources.length) {
      const used = meta.memory_sources.map((m) => m.title).slice(0, 3).join(' · ');
      row.append(el('span', { class: 'badge mem', title: used, text: `Used memory: ${used.length > 60 ? used.slice(0, 60) + '…' : used}` }));
    }
    const body = el('div', { class: 'body' }, content, row, meta.disclaimer ? el('div', { class: 'disclaimer', text: meta.disclaimer }) : null);
    return el('div', { class: 'msg ai' }, body);
  }
  // A generated image shown inline, with a download link. Only known image types become a data: URL.
  function imageMsg(prompt, r) {
    const mime = /^image\/(png|jpeg|webp)$/.test(r.mime) ? r.mime : 'image/png';
    const src = `data:${mime};base64,${String(r.data || '').replace(/[^A-Za-z0-9+/=]/g, '')}`;
    const ext = mime.split('/')[1].replace('jpeg', 'jpg');
    const row = el('div', { class: 'meta-row gen-img-actions' },
      el('span', { class: 'badge', text: r.provider === 'nano-banana' ? 'Nano Banana' : 'FLUX.1 schnell' }),
      el('a', { class: 'link-btn', href: src, download: `open-verse-image.${ext}`, text: 'Download' }),
      el('span', { class: 'badge', title: 'Images are not stored on the server', text: 'Not saved to this chat' }));
    const body = el('div', { class: 'body' }, el('img', { class: 'gen-img', src, alt: prompt }), row,
      r.note ? el('div', { class: 'disclaimer', text: r.note }) : null);
    return el('div', { class: 'msg ai' }, body);
  }
  async function sendImage(prompt) {
    if (state.busy) return;
    if (prompt.length < 3) { alert('Describe the image in at least 3 characters.'); return; }
    state.busy = true; $('#send').disabled = true;
    setEmpty(false);
    thread.append(userMsg('🎨 ' + prompt));
    const typing = el('div', { class: 'msg ai' }, el('div', { class: 'typing', 'aria-label': 'Drawing' }, el('i'), el('i'), el('i')));
    thread.append(typing); scrollDown();
    try {
      const r = await api('/v1/image', { method: 'POST', body: { prompt } });
      typing.replaceWith(imageMsg(prompt, r));
    } catch (err) {
      typing.replaceWith(el('div', { class: 'msg ai' }, el('div', { class: 'err-text', text: err.message })));
    } finally {
      state.busy = false; $('#send').disabled = false; scrollDown();
    }
  }
  const scrollDown = () => { thread.scrollTop = thread.scrollHeight; };

  // ---------- chat flow ----------
  async function loadList() {
    const d = await api('/v1/chats');
    state.folders = d.folders; state.chats = d.chats;
    renderSidebar();
    const c = state.chats.find((x) => x.id === state.activeId);
    $('#chat-title').textContent = c ? c.title : '';
  }
  function newChat(folderId = null) {
    state.activeId = null; state.pendingFolder = folderId;
    thread.replaceChildren();
    const f = state.folders.find((x) => x.id === folderId);
    $('#chat-title').textContent = f ? `New chat in ${f.name}` : '';
    setEmpty(true); renderSidebar(); closeSide();
    $('#input').focus();
  }
  async function openChat(id) {
    closeSide();
    state.activeId = id; state.pendingFolder = null;
    renderSidebar();
    thread.replaceChildren(el('div', { class: 'msg ai' }, el('div', { class: 'typing' }, el('i'), el('i'), el('i'))));
    setEmpty(false);
    try {
      const d = await api(`/v1/chats/${id}`);
      if (state.activeId !== id) return;
      $('#chat-title').textContent = d.chat.title;
      thread.replaceChildren(...d.messages.map((m) => (m.role === 'user' ? userMsg(m.content, (m.meta && m.meta.attachments) || []) : aiMsg(m.content, m.meta))));
      if (!d.messages.length) setEmpty(true);
      scrollDown();
    } catch (err) { thread.replaceChildren(el('div', { class: 'msg ai' }, el('div', { class: 'err-text', text: err.message }))); }
  }
  async function send(raw) {
    if (state.busy || !raw.trim()) return;
    let picked;
    try { picked = pickSkill(raw.trim()); } catch (err) { alert(err.message); return; }
    const { skill } = picked, text = picked.text;
    state.busy = true; $('#send').disabled = true;
    setEmpty(false);
    const files = state.files.filter((f) => !f.loading);
    thread.append(userMsg(text, files.map((f) => f.name)));
    clearFiles();
    const typing = el('div', { class: 'msg ai' }, el('div', { class: 'typing', 'aria-label': 'Thinking' }, el('i'), el('i'), el('i')));
    thread.append(typing); scrollDown();
    try {
      if (!state.activeId) {
        const c = await api('/v1/chats', { method: 'POST', body: state.pendingFolder ? { folder_id: state.pendingFolder } : {} });
        state.activeId = c.id; state.pendingFolder = null;
      }
      const model = state.think ? 'qwen' : $('#model').value; // Think = the strongest reasoner alone
      const body = { question: text.slice(0, 500), chat_id: state.activeId, use_memory: $('#use-memory').checked, ...(model !== 'auto' ? { model } : {}),
        ...(files.length ? { attachments: files.map((f) => ({ name: f.name, text: f.text })) } : {}), ...(skill ? { skill } : {}) };
      const r = await api('/v1/ask', { method: 'POST', body });
      // OpenVerse+ answers a picture request with an image.
      typing.replaceWith(r.mode === 'image' && r.image ? imageMsg(text, r.image) : aiMsg(r.answer || r.message || 'No answer.', r));
      await loadList();
    } catch (err) {
      typing.replaceWith(el('div', { class: 'msg ai' }, el('div', { class: 'err-text', text: err.message })));
    } finally {
      state.busy = false; $('#send').disabled = false; scrollDown();
    }
  }
  function toastErr(err) { alert(err.message || String(err)); }

  // ---------- composer ----------
  const input = $('#input');
  const autosize = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, innerHeight * 0.4) + 'px'; };
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); }
  });
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    let text = input.value.trim();
    if (!text && state.files.length) text = 'Summarize the attached file' + (state.files.length > 1 ? 's.' : '.');
    if (!text) return;
    if (state.files.some((f) => f.loading)) { alert('Still reading your file. Try again in a moment.'); return; }
    // Image button on, or "/image …" / "/draw …": make a picture instead of an answer.
    const cmd = /^\/(?:image|draw|img)\s+([\s\S]+)$/i.exec(text);
    if (state.image || cmd) {
      const prompt = (cmd ? cmd[1] : text).trim();
      if (prompt.length > 2000) { alert('Image prompts can be up to 2,000 characters.'); return; }
      input.value = ''; autosize();
      sendImage(prompt);
      return;
    }
    if (text.length > 500) { alert('Questions can be up to 500 characters.'); return; }
    input.value = ''; autosize();
    send(text);
  });
  // Your name is kept only in this browser (never in the public repo):
  // localStorage.setItem('ova.name', JSON.stringify('Your name'))
  { const name = String(lsGet('ova.name', '') || '').trim().slice(0, 40);
    if (name) { $('#hello-title').textContent = `What's up, ${name}?`; $('#avatar').textContent = name[0].toUpperCase(); $('#avatar').title = name; } }
  $('#model').value = lsGet(LS.model, 'auto');
  $('#model').addEventListener('change', () => lsSet(LS.model, $('#model').value));
  $('#use-memory').checked = lsGet(LS.memory, true);
  $('#use-memory').addEventListener('change', () => lsSet(LS.memory, $('#use-memory').checked));
  $('#new-chat').addEventListener('click', () => newChat());

  // ---------- panel open/close (rail on desktop, slide-over on phones) ----------
  const mobile = () => matchMedia('(max-width: 820px)').matches;
  function openSide(view) {
    if (view && VIEWS[view]) { state.view = view; lsSet(LS.view, view); }
    app.classList.add('side-open');
    if (mobile()) $('#scrim').hidden = false; else lsSet(LS.sideOpen, true);
    renderSidebar();
    if (state.view === 'search') setTimeout(() => { $('#search').focus(); $('#search').select(); }, 50);
  }
  function closeSide(force = false) {
    if (!mobile() && !force) return;
    app.classList.remove('side-open'); $('#scrim').hidden = true;
    if (!mobile()) lsSet(LS.sideOpen, false);
    renderSidebar();
  }
  // Each rail icon opens its own view; clicking the icon of the view that is open closes the panel.
  function railView(view) {
    if (app.classList.contains('side-open') && state.view === view) closeSide(true);
    else openSide(view);
  }
  $('#collapse').addEventListener('click', () => closeSide(true));
  $('#open-side').addEventListener('click', () => openSide());
  $('#scrim').addEventListener('click', () => closeSide(true));
  $('#rail-new').addEventListener('click', () => newChat());
  document.querySelectorAll('.rail-btn[data-view]').forEach((b) => b.addEventListener('click', () => railView(b.dataset.view)));
  document.querySelectorAll('.side-tabs [data-view]').forEach((b) => b.addEventListener('click', () => openSide(b.dataset.view)));
  $('#search').addEventListener('input', () => { state.query = $('#search').value.trim(); renderSidebar(); });
  if (lsGet(LS.sideOpen, false) && !mobile()) app.classList.add('side-open');
  renderSidebar(); renderSkillsOn();

  // ---------- + menu: files and memory ----------
  $('#plus').addEventListener('click', (e) => {
    e.stopPropagation();
    const mem = $('#use-memory').checked;
    openMenu(e.currentTarget, [
      mItem('📎  Add photos & files…', () => $('#file').click()),
      mItem(`${state.image ? '✓' : '  '}  Create an image`, () => $('#image-mode').click()),
      el('hr'),
      mItem(`${mem ? '✓' : '  '}  Use past chats as memory`, () => { $('#use-memory').checked = !mem; lsSet(LS.memory, !mem); }),
    ]);
  });
  $('#file').addEventListener('change', () => { addFiles([...$('#file').files]); $('#file').value = ''; });
  // drag & drop files onto the composer
  $('#pill').addEventListener('dragover', (e) => { e.preventDefault(); });
  $('#pill').addEventListener('drop', (e) => { e.preventDefault(); addFiles([...e.dataTransfer.files]); });

  const fmt = (n) => (n < 1000 ? `${n} chars` : `${Math.round(n / 1000)}k chars`);
  function renderChips() {
    const box = $('#chips');
    box.hidden = !state.files.length;
    box.replaceChildren(...state.files.map((f) => el('span', { class: 'chip' + (f.loading ? ' loading' : ''), title: f.note || f.name },
      el('span', { text: f.name.toLowerCase().endsWith('.pdf') ? '📕' : '📄' }), el('span', { class: 'n', text: f.name }),
      el('span', { class: 's', text: f.loading ? 'reading…' : fmt(f.text.length) + (f.note ? ' · cut' : '') }),
      el('button', { type: 'button', 'aria-label': `Remove ${f.name}`, onclick: () => { state.files = state.files.filter((x) => x !== f); renderChips(); } }, el('span', { text: '×' })))));
  }
  function clearFiles() { state.files = []; renderChips(); }
  let pdfjs = null;
  async function pdfText(file) {
    if (!pdfjs) {
      pdfjs = await import('../vendor/pdfjs/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
    }
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const pages = [];
    for (let i = 1; i <= Math.min(doc.numPages, MAX_PDF_PAGES); i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      pages.push(`[Page ${i}]\n` + tc.items.map((it) => it.str + (it.hasEOL ? '\n' : ' ')).join('').trim());
    }
    if (doc.numPages > MAX_PDF_PAGES) pages.push(`[Only the first ${MAX_PDF_PAGES} of ${doc.numPages} pages were read.]`);
    return pages.join('\n\n');
  }
  async function addFiles(list) {
    for (const file of list) {
      if (state.files.length >= MAX_FILES) { alert(`You can attach up to ${MAX_FILES} files.`); break; }
      if (/^image\//.test(file.type)) { alert(`${file.name}: images aren't supported yet. Text, code and PDF files work.`); continue; }
      if (file.size > 15 * 1024 * 1024) { alert(`${file.name} is larger than 15 MB.`); continue; }
      const entry = { name: file.name, text: '', loading: true };
      state.files.push(entry); renderChips();
      try {
        let text = /\.pdf$/i.test(file.name) || file.type === 'application/pdf' ? await pdfText(file) : await file.text();
        if (!text.trim()) throw new Error(/\.pdf$/i.test(file.name) ? 'no readable text (a scanned PDF?)' : 'the file is empty');
        if (/\u0000/.test(text.slice(0, 2000))) throw new Error("this doesn't look like a text file");
        if (text.length > MAX_FILE_CHARS) { entry.note = `Only the first ${MAX_FILE_CHARS.toLocaleString()} characters are sent.`; text = text.slice(0, MAX_FILE_CHARS); }
        const used = state.files.reduce((n, f) => n + (f === entry ? 0 : f.text.length), 0);
        if (used + text.length > MAX_TOTAL_CHARS) { text = text.slice(0, Math.max(0, MAX_TOTAL_CHARS - used)); entry.note = 'Cut to fit the size limit for all files together.'; }
        entry.text = text; entry.loading = false;
      } catch (err) {
        state.files = state.files.filter((x) => x !== entry);
        alert(`Couldn't read ${file.name}: ${err.message}`);
      }
      renderChips();
    }
  }

  // ---------- Think, mic, suggestions ----------
  $('#image-mode').addEventListener('click', () => {
    state.image = !state.image;
    $('#image-mode').setAttribute('aria-pressed', String(state.image));
    input.placeholder = state.image ? 'Describe an image to create' : 'Ask Open Verse Ai';
    input.focus();
  });
  $('#think').addEventListener('click', () => {
    state.think = !state.think;
    $('#think').setAttribute('aria-pressed', String(state.think));
  });
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const mic = $('#mic'); mic.hidden = false;
    let rec = null;
    mic.addEventListener('click', () => {
      if (rec) { rec.stop(); return; }
      rec = new SR(); rec.lang = navigator.language || 'en-US'; rec.interimResults = true; rec.continuous = false;
      const base = input.value ? input.value.replace(/\s*$/, ' ') : '';
      rec.onresult = (e) => { input.value = base + [...e.results].map((r) => r[0].transcript).join(''); autosize(); };
      rec.onend = () => { rec = null; mic.classList.remove('rec'); input.focus(); };
      rec.onerror = () => { rec = null; mic.classList.remove('rec'); };
      mic.classList.add('rec'); rec.start();
    });
  }
  document.querySelectorAll('#suggest button').forEach((b) => b.addEventListener('click', () => { input.value = b.dataset.prompt; autosize(); input.focus(); }));

  // ---------- start once unlocked ----------
  setEmpty(true);
  addEventListener('load', () => {
    window.OVA.onUnlock(() => {
      loadList().catch((err) => $('#side-list').replaceChildren(el('div', { class: 'empty-note', text: err.message })));
      loadSkills();
      // chat.html?chat=<id> opens that chat (used by the Chrome extension's "Continue in chat").
      const wanted = new URLSearchParams(location.search).get('chat');
      if (wanted && /^[a-f0-9]{16}$/.test(wanted)) openChat(wanted); else input.focus();
    });
  });
})();
