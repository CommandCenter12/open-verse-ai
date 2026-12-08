// Open Verse Ai extension service worker. Page edits, Google sign-in and the agent's tool loop run here,
// so they keep going while you click around the page.
importScripts('page-tools.js', 'gdocs.js', 'agent-tools.js');

const DEFAULT_API = 'https://open-verse-ai.boukeilehm.workers.dev';
const UNLOCK_MS = 15 * 60 * 1000, MAX_ELEMENTS = 400, MAX_DOC_CHARS = 30000;
const DOCS_API = 'https://docs.googleapis.com/v1/documents/';
// Docs: read and edit your Docs. Drive metadata (read-only): find a Doc by its title (search_docs).
const SCOPE = 'https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.metadata.readonly';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const MAX_TAB_CHARS = 15000, MAX_AGENT_REQUESTS = 8;

// Clicking the toolbar icon (or ⌘⇧O) opens the side panel.
const panelOnClick = () => chrome.sidePanel && chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(panelOnClick);
chrome.runtime.onStartup.addListener(panelOnClick);
panelOnClick();
const session = chrome.storage.session, store = chrome.storage.local;

async function ownerKey() {
  const s = await session.get(['key', 'at']);
  if (!s.key || Date.now() - (s.at || 0) > UNLOCK_MS) throw new Error('Locked. Open the extension and unlock first.');
  await session.set({ at: Date.now() });
  return s.key;
}
async function apiBase() { return (await store.get('apiBase')).apiBase || DEFAULT_API; }

// ---------- Google sign-in (your own OAuth client ID, set in Settings → Google Docs) ----------
async function googleToken() {
  const s = await session.get(['gtoken', 'gexp']);
  return s.gtoken && Date.now() < (s.gexp || 0) - 60000 ? s.gtoken : null;
}
async function googleSignIn() {
  const { googleClientId } = await store.get('googleClientId');
  if (!googleClientId) throw new Error('Add your Google OAuth client ID first (Settings → Google Docs).');
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: googleClientId, response_type: 'token', redirect_uri: chrome.identity.getRedirectURL(), scope: SCOPE, prompt: 'consent',
  });
  const back = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
  const p = new URLSearchParams(new URL(back).hash.slice(1));
  if (!p.get('access_token')) throw new Error(p.get('error') || 'Google sign-in was cancelled.');
  await session.set({ gtoken: p.get('access_token'), gexp: Date.now() + Number(p.get('expires_in') || 3600) * 1000 });
  return true;
}
async function docsFetch(path, init = {}, base = DOCS_API) {
  const token = await googleToken();
  if (!token) throw new Error('Sign in with Google to use Docs (Settings → Google Docs).');
  const r = await fetch(base + path, { ...init, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { await session.remove(['gtoken', 'gexp']); throw new Error('Google sign-in expired. Sign in again.'); }
  if (r.status === 403 && base === DRIVE_API) throw new Error('Google Drive search needs the Drive API turned on and a fresh sign-in (Settings → Google Docs).');
  if (!r.ok) throw new Error((d.error && d.error.message) || `Google API returned ${r.status}.`);
  return d;
}
const getDoc = (id) => docsFetch(encodeURIComponent(id));
const batch = (id, requests) => docsFetch(encodeURIComponent(id) + ':batchUpdate', { method: 'POST', body: JSON.stringify({ requests }) });

// ---------- planning (Open Verse Ai) ----------
async function plan(request, page, skill) {
  const key = await ownerKey();
  const r = await fetch((await apiBase()) + '/v1/page/edit', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ request, page, ...(skill ? { skill } : {}) }),
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { await session.remove(['key', 'at']); throw new Error('Session ended. Unlock again.'); }
  if (!r.ok) throw new Error((d.error && d.error.message) || `Request failed (HTTP ${r.status}).`);
  return d;
}

// ---------- edits ----------
// approve(plan, title) → Promise<boolean>: lets the agent ask before changing the doc.
async function editGoogleDoc(tab, docId, request, skill, approve) {
  const doc = await getDoc(docId);
  const text = OVAGDocs.flatten(doc).text;
  if (text.length > MAX_DOC_CHARS) throw new Error('This doc is too long to edit in one go (over 30,000 characters).');
  const p = await plan(request, { kind: 'gdoc', url: tab.url, title: doc.title || tab.title, text }, skill);
  if (approve && !(await approve(p, doc.title))) return { ...p, done: 0, failed: [], declined: true, undo: null };
  let done = 0;
  const failed = [];
  for (const a of p.actions) {
    try {
      // Re-read before each action: earlier ones moved the text around.
      const { requests, fill } = OVAGDocs.requestsFor(await getDoc(docId), a);
      if (requests.length) await batch(docId, requests);
      if (fill) { const more = OVAGDocs.fillRequests(await getDoc(docId), fill); if (more.length) await batch(docId, more); }
      done++;
    } catch (e) { failed.push({ type: a.type, why: e.message }); }
  }
  return { ...p, done, failed, undo: 'In Google Docs, use File → Version history to go back.' };
}

async function editWebPage(tab, request, skill) {
  const target = { tabId: tab.id };
  const [{ result: page }] = await chrome.scripting.executeScript({ target, func: OVAPage.collectElements, args: [MAX_ELEMENTS] });
  if (!page || !page.elements.length) throw new Error('Nothing on this page can be edited.');
  const p = await plan(request, { kind: 'web', ...page }, skill);
  const css = p.actions.filter((a) => a.type === 'css').map((a) => a.css);
  const rest = p.actions.filter((a) => a.type !== 'css');
  for (const c of css) await chrome.scripting.insertCSS({ target, css: c });
  const [{ result }] = await chrome.scripting.executeScript({ target, func: OVAPage.applyActions, args: [rest] });
  // Remember this run's CSS so Undo can take it off again.
  const k = 'undo:' + tab.id;
  const runs = (await session.get(k))[k] || [];
  runs.push({ css });
  await session.set({ [k]: runs.slice(-20) });
  return { ...p, done: result.done + css.length, failed: result.failed, undo: 'web' };
}

async function edit({ tabId, request, skill, approve }) {
  const tab = await chrome.tabs.get(tabId);
  const docId = OVAGDocs.docIdFrom(tab.url);
  const result = docId ? await editGoogleDoc(tab, docId, request, skill, approve) : await editWebPage(tab, request, skill);
  if (result.declined) return result;
  await session.set({ ['last:' + tabId]: { request, summary: result.summary, done: result.done, failed: result.failed, undo: result.undo, at: Date.now() } });
  return result;
}

async function undo({ tabId }) {
  const k = 'undo:' + tabId;
  const runs = (await session.get(k))[k] || [];
  const last = runs.pop();
  if (last) for (const css of last.css) await chrome.scripting.removeCSS({ target: { tabId }, css }).catch(() => {});
  await session.set({ [k]: runs });
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func: OVAPage.undoLast });
  await session.remove('last:' + tabId);
  return { undone: result.undone + (last ? last.css.length : 0) };
}

// ---------- agent (side panel → /v1/agent, tool loop here) ----------
const API_TIMEOUT_MS = 100000;
async function apiPost(path, body) {
  const key = await ownerKey();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  let r;
  try {
    r = await fetch((await apiBase()) + path, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? 'Open Verse Ai took too long to answer. Try again.' : "Couldn't reach Open Verse Ai. Check your internet connection and try again.");
  } finally { clearTimeout(timer); }
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { await session.remove(['key', 'at']); throw new Error('Session ended. Unlock again.'); }
  if (!r.ok) throw new Error((d.error && d.error.message) || `Request failed (HTTP ${r.status}).`);
  return d;
}
async function currentTab(windowId) {
  const [t] = await chrome.tabs.query(windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true });
  return t || null;
}
const BLOCKED = /^(chrome|edge|about|devtools|view-source|chrome-extension):|^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i;

async function readCurrentTab(windowId) {
  const tab = await currentTab(windowId);
  if (!tab) return { error: 'No open tab.' };
  // Without access to a tab, Chrome hides its URL too.
  if (!tab.url) return { error: 'No permission to read this tab. Click the Open Verse Ai icon while on the page, or turn on "Read any tab" in Settings.' };
  if (BLOCKED.test(tab.url)) return { error: "Chrome doesn't let extensions read this page (Chrome settings, extensions, Web Store or the PDF viewer).", url: tab.url };
  const docId = OVAGDocs.docIdFrom(tab.url);
  try {
    if (docId) {
      let d;
      if (await googleToken()) { const doc = await getDoc(docId); d = { title: doc.title, text: OVAGDocs.flatten(doc).text }; }
      else [{ result: d }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: OVAPage.readGoogleDocText, args: [docId] });
      const text = d.text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
      return { kind: 'google_doc', doc_id: docId, title: d.title, url: tab.url, text: text.slice(0, MAX_TAB_CHARS), cut: text.length > MAX_TAB_CHARS };
    }
    const [{ result: p }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const sel = String(window.getSelection ? window.getSelection() : '').trim();
        return { title: document.title, url: location.href, selection: Boolean(sel), text: sel || (document.body ? document.body.innerText : '') };
      },
    });
    const text = String((p && p.text) || '').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) return { error: 'This page has no readable text.', url: tab.url };
    return { kind: 'web_page', title: p.title, url: p.url, highlighted_only: p.selection, text: text.slice(0, MAX_TAB_CHARS), cut: text.length > MAX_TAB_CHARS };
  } catch (e) {
    const m = String((e && e.message) || e);
    if (/Cannot access|permission|activeTab/i.test(m)) return { error: 'No permission to read this tab. Click the Open Verse Ai icon while on the page, or turn on "Read any tab" in Settings.', url: tab.url };
    return { error: m.slice(0, 200), url: tab.url };
  }
}

async function docIdOrCurrent(args, windowId) {
  if (args.doc_id) {
    const id = OVAGDocs.docIdFrom(String(args.doc_id)) || String(args.doc_id);
    if (!/^[a-zA-Z0-9_-]{20,}$/.test(id)) throw new Error('That is not a Google Doc id.');
    return id;
  }
  const tab = await currentTab(windowId);
  const id = tab && OVAGDocs.docIdFrom(tab.url);
  if (!id) throw new Error('No Google Doc is open in this tab. Give a doc_id from search_docs.');
  return id;
}

// Runs one tool the server handed back. ctx: { windowId, steps, confirm(question) → Promise<boolean> }
async function runClientTool(call, ctx) {
  const a = call.args || {};
  try {
    switch (call.name) {
      case 'read_current_tab': return await readCurrentTab(ctx.windowId);
      case 'edit_page': {
        const tab = await currentTab(ctx.windowId);
        if (!tab || !tab.url) return { error: 'No permission to edit this tab. Click the Open Verse Ai icon while on the page, or turn on "Read any tab" in Settings.' };
        if (BLOCKED.test(tab.url)) return { error: "Chrome doesn't let extensions change this page." };
        const request = String(a.request || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
        if (request.length < 3) return { error: 'Say what to change.' };
        const approve = async (p, title) => {
          const q = OVAAgent.confirmDocPlan(p.actions || [], ctx.steps, title);
          return q ? ctx.confirm(q) : true;
        };
        const r = await edit({ tabId: tab.id, request, skill: ctx.skill, approve });
        if (r.declined) return { error: 'The user said no: the doc was not changed.' };
        ctx.edited = { tabId: tab.id, web: r.undo === 'web' && r.done > 0 };
        return { edited: true, summary: r.summary, changes_made: r.done, skipped: (r.failed || []).slice(0, 5), undo: r.undo === 'web' ? 'Undo button in the panel (until the page reloads)' : r.undo };
      }
      case 'save_memory': {
        const q = OVAAgent.confirmFor(call, ctx.steps);
        if (q && !(await ctx.confirm(q))) return { error: 'The user said no: not saved.' };
        const r = await apiPost('/v1/memory/facts', { text: String(a.text || ''), kind: a.kind });
        return { saved: true, text: r.text, kind: r.kind };
      }
      case 'search_docs': {
        const d = await docsFetch('?' + new URLSearchParams({ q: OVAAgent.driveQuery(a.query), pageSize: '10', orderBy: 'modifiedTime desc', fields: 'files(id,name,modifiedTime,webViewLink)' }), {}, DRIVE_API);
        return { docs: (d.files || []).map((f) => ({ doc_id: f.id, title: f.name, modified: f.modifiedTime, url: f.webViewLink })) };
      }
      case 'read_doc': {
        const id = await docIdOrCurrent(a, ctx.windowId);
        const doc = await getDoc(id);
        const text = OVAGDocs.flatten(doc).text;
        return { doc_id: id, title: doc.title, url: `https://docs.google.com/document/d/${id}/edit`, text: text.slice(0, MAX_DOC_CHARS), cut: text.length > MAX_DOC_CHARS };
      }
      case 'create_doc': {
        const doc = await docsFetch('', { method: 'POST', body: JSON.stringify({ title: String(a.title || 'Untitled').slice(0, 200) }) });
        if (a.text) await batch(doc.documentId, [{ insertText: { location: { index: 1 }, text: String(a.text).slice(0, 50000) } }]);
        return { created: true, doc_id: doc.documentId, title: doc.title, url: `https://docs.google.com/document/d/${doc.documentId}/edit` };
      }
      case 'edit_doc': {
        const id = await docIdOrCurrent(a, ctx.windowId);
        const doc = await getDoc(id);
        const requests = OVAAgent.editRequests(OVAGDocs.flatten(doc), a);
        const q = OVAAgent.confirmFor(call, ctx.steps, doc.title);
        if (q && !(await ctx.confirm(q))) return { error: 'The user said no: the doc was not changed.' };
        if (requests.length) await batch(id, requests);
        return { edited: true, doc_id: id, title: doc.title, mode: a.mode, url: `https://docs.google.com/document/d/${id}/edit`, undo: 'File → Version history in Google Docs' };
      }
    }
  } catch (e) { return { error: String((e && e.message) || e).slice(0, 300) }; }
  return { error: `Unknown tool ${call.name}` };
}

// Tools the extension can offer right now (Docs tools only once Google sign-in is set up).
async function clientTools() {
  const base = ['read_current_tab', 'save_memory', 'edit_page'];
  return (await googleToken()) ? [...base, 'search_docs', 'read_doc', 'create_doc', 'edit_doc'] : base;
}

// One user turn: call /v1/agent until it answers, running the tools it asks for in between.
async function runAgent({ messages, windowId, model, skill }, post, confirm) {
  const { profile = '' } = await store.get('profile');
  const steps = [];
  const tab = await currentTab(windowId);
  const tabInfo = tab && !BLOCKED.test(tab.url || '') ? { title: tab.title || '', url: tab.url || '' } : undefined;
  const tools = await clientTools();
  const ctx = { windowId, steps, confirm, skill, edited: null };
  for (let i = 0; i < MAX_AGENT_REQUESTS; i++) {
    const r = await apiPost('/v1/agent', { messages, steps, client_tools: tools, profile, ...(tabInfo ? { tab: tabInfo } : {}), ...(model ? { model } : {}), ...(skill ? { skill } : {}) });
    for (const s of r.steps || []) { steps.push(s); post({ type: 'step', label: OVAAgent.label(s.name, s.args), error: Boolean(s.result && s.result.error) }); }
    if (r.done) return { answer: r.answer, sources: r.sources || [], model: r.model, steps: steps.map((s) => s.name), edited: ctx.edited || null };
    for (const c of r.calls || []) {
      post({ type: 'step', label: OVAAgent.label(c.name, c.args), running: true });
      const result = await runClientTool(c, ctx);
      steps.push({ name: c.name, args: c.args, result });
      post({ type: 'step', label: OVAAgent.label(c.name, c.args), error: Boolean(result && result.error), done: true });
    }
  }
  return { answer: 'That took too many steps. Try a narrower request.', sources: [], steps: steps.map((s) => s.name) };
}

// The side panel talks to the agent over a port, so the loop can ask for confirmation clicks.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'agent' || (port.sender && port.sender.id !== chrome.runtime.id)) return;
  const waiting = new Map();
  let closed = false;
  port.onDisconnect.addListener(() => { closed = true; for (const res of waiting.values()) res(false); waiting.clear(); });
  const post = (m) => { if (!closed) port.postMessage(m); };
  const confirm = (q) => new Promise((resolve) => {
    if (closed) return resolve(false);
    const id = crypto.randomUUID();
    waiting.set(id, resolve);
    post({ type: 'confirm', id, title: q.title, detail: q.detail });
  });
  port.onMessage.addListener(async (msg) => {
    if (!msg) return;
    if (msg.type === 'confirm-reply' && waiting.has(msg.id)) { waiting.get(msg.id)(msg.ok === true); waiting.delete(msg.id); return; }
    if (msg.type !== 'run') return;
    // Chrome stops an idle service worker after ~30 s, and a slow /v1/agent call (a model that thinks,
    // then a second step) doesn't count as activity. That killed the port ("The agent stopped").
    // Calling an extension API resets the idle timer, so tick one while the turn runs.
    const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo(() => {}); post({ type: 'alive' }); }, 15000);
    try { post({ type: 'done', ...(await runAgent(msg, post, confirm)) }); }
    catch (e) { post({ type: 'error', error: String((e && e.message) || e) }); }
    finally { clearInterval(keepAlive); }
  });
});

const HANDLERS = {
  edit,
  // Fallback for reading a Google Doc when its export link doesn't work: the Docs API (needs sign-in).
  'gdoc-text': async ({ docId }) => { const doc = await getDoc(docId); return { title: doc.title, text: OVAGDocs.flatten(doc).text }; },
  undo,
  'google-signin': googleSignIn,
  'google-signout': async () => { await session.remove(['gtoken', 'gexp']); return true; },
  'google-status': async () => ({ signedIn: Boolean(await googleToken()), redirect: chrome.identity.getRedirectURL() }),
};
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !msg || !HANDLERS[msg.type]) return false;
  HANDLERS[msg.type](msg).then((r) => reply({ ok: true, result: r }), (e) => reply({ ok: false, error: String((e && e.message) || e) }));
  return true; // answer asynchronously
});
