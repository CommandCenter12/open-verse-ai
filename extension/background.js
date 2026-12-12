// Open Verse Ai extension service worker. Page edits, Google sign-in and the agent's tool loop run here,
// so they keep going while you click around the page.
importScripts('page-tools.js', 'gdocs.js', 'agent-tools.js');

const DEFAULT_API = 'https://open-verse-ai.boukeilehm.workers.dev';
const MAX_ELEMENTS = 400, MAX_DOC_CHARS = 30000;
const DOCS_API = 'https://docs.googleapis.com/v1/documents/';
// Docs: read and edit your Docs. Drive metadata (read-only): find a Doc by its title (search_docs).
const SCOPE = 'https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/drive.metadata.readonly';
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const MAX_TAB_CHARS = 15000, MAX_AGENT_REQUESTS = 12, MAX_CONTROLS = 150;

// Clicking the toolbar icon (or ⌘⇧O) opens the side panel for THIS tab only: it stays with the tab you
// opened it on (with that tab's own chat) instead of following you to other tabs.
const PER_TAB = Boolean(chrome.sidePanel && chrome.sidePanel.open);
const panelSetup = () => {
  if (!chrome.sidePanel) return;
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: !PER_TAB }).catch(() => {});
  if (PER_TAB) chrome.sidePanel.setOptions({ enabled: false }).catch(() => {}); // no panel on tabs you didn't open it on
};
chrome.runtime.onInstalled.addListener(panelSetup);
chrome.runtime.onStartup.addListener(panelSetup);
panelSetup();
if (PER_TAB) {
  chrome.action.onClicked.addListener((tab) => {
    // Both calls go out in this same tick, so Chrome still counts the click as the user's gesture.
    chrome.sidePanel.setOptions({ tabId: tab.id, path: `popup.html?tab=${tab.id}`, enabled: true }).catch(() => {});
    chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
  });
}
// A closed tab's chat goes with it.
chrome.tabs.onRemoved.addListener((tabId) => { chrome.storage.session.remove([`agentChat:tab:${tabId}`, `agentChat:tab:${tabId}:page`]).catch(() => {}); });
const session = chrome.storage.session, store = chrome.storage.local;

async function ownerKey() {
  const s = await session.get(['key', 'at']);
  if (!s.key) throw new Error('Locked. Open the extension and unlock first.'); // stays unlocked until Lock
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
// The tab the agent works on: the panel's own tab when it has one (where.tabId), else the active tab.
async function currentTab(where) {
  const w = typeof where === 'object' && where ? where : { windowId: where };
  if (w.tabId) return chrome.tabs.get(w.tabId).catch(() => null);
  const windowId = w.windowId;
  const [t] = await chrome.tabs.query(windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true });
  return t || null;
}
const BLOCKED = /^(chrome|edge|about|devtools|view-source|chrome-extension):|^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i;

async function readCurrentTab(where) {
  const tab = await currentTab(where);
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

async function docIdOrCurrent(args, where) {
  if (args.doc_id) {
    const id = OVAGDocs.docIdFrom(String(args.doc_id)) || String(args.doc_id);
    if (!/^[a-zA-Z0-9_-]{20,}$/.test(id)) throw new Error('That is not a Google Doc id.');
    return id;
  }
  const tab = await currentTab(where);
  const id = tab && OVAGDocs.docIdFrom(tab.url);
  if (!id) throw new Error('No Google Doc is open in this tab. Give a doc_id from search_docs.');
  return id;
}

// ---------- page actions (list_controls / page_action) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(tabId, ms = 8000) {
  await sleep(700); // let the click's own scripts run (menus open, SPA routes change)
  const until = Date.now() + ms;
  for (;;) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || t.status === 'complete' || Date.now() > until) return t;
    await sleep(250);
  }
}
const NO_ACCESS = 'No permission to use this tab. Click the Open Verse Ai icon while on the page, or turn on "Read any tab" in Settings.';
async function usableTab(where) {
  const tab = await currentTab(where);
  if (!tab || !tab.url) return { error: NO_ACCESS };
  if (BLOCKED.test(tab.url)) return { error: "Chrome doesn't let extensions use this page (Chrome settings, extensions or the Web Store)." };
  return { tab };
}
const inPage = async (tabId, func, args) => (await chrome.scripting.executeScript({ target: { tabId }, func, args }))[0].result;

async function listControls(a, ctx) {
  const { tab, error } = await usableTab(ctx);
  if (error) return { error };
  const t = (await settle(tab.id, 5000)) || tab;
  const r = await inPage(t.id, OVAPage.listControls, [MAX_CONTROLS, String(a.filter || '').slice(0, 60)]);
  ctx.controlsFor = { tabId: t.id, url: t.url };
  if (!r.controls.length) return { title: r.title, url: r.url, page: r.page, controls: [], note: a.filter ? 'Nothing matches that filter. Try without it.' : 'Nothing on this page can be clicked or filled.' };
  return { ...r, note: 'Use page_action with a ref number. Refs stay valid until the page changes.' };
}

const MAX_BATCH = 25, BATCH_STEP_MS = 120;
const pageNote = (errors, r, changed) => errors.length ? 'The form shows errors (form_errors). Fix those fields (their ref numbers are given when known), then try again. If you cannot tell what is wanted, ask the user.'
  : r && r.verified === false ? "It didn't take: the page doesn't show the new value. Try another way (select, choose, or click then list_controls), or look_at_page to see why."
  : changed ? 'The page changed: call list_controls (or read_current_tab) before the next action.' : 'Same page. Call list_controls again if the click opened something new (a menu, box or dialog).';

// One action on the panel's tab. fast: a step inside a batch (short pause instead of waiting for the page).
async function oneAction(a, ctx, fast) {
  const action = String(a.action || '');
  const call = { name: 'page_action', args: a };
  if (action === 'open_tab') {
    const v = OVAAgent.confirmAction(call, null, ctx.steps);
    if (v && v.refuse) return { error: v.refuse };
    if (v && !(await ctx.confirm(v))) return { error: 'The user said no: the tab was not opened.' };
    const t = await chrome.tabs.create({ url: new URL(a.url).href, active: true, windowId: ctx.windowId || undefined });
    ctx.navigated = true;
    if (ctx.tabId) { ctx.tabId = t.id; await settle(t.id); } // keep working in the tab it just opened
    return { done: true, opened: true, url: a.url, tab_id: t.id, page_changed: true, note: 'Opened and switched to the new tab. Call list_controls or read_current_tab to work on it.' };
  }
  const { tab, error } = await usableTab(ctx);
  if (error) return { error };
  if (action === 'scroll' && !a.ref) {
    const r = await inPage(tab.id, OVAPage.scrollPage, [String(a.direction || a.text || 'down').toLowerCase()]);
    return r.error ? { error: r.error } : { done: true, action, direction: a.direction || 'down', ...r, note: 'Call list_controls to see what is on screen now.' };
  }
  if (!ctx.controlsFor || ctx.controlsFor.tabId !== tab.id || ctx.controlsFor.url !== tab.url) return { error: 'The page changed since the last list (or none was made). Call list_controls first, then use its numbers.' };
  const info = await inPage(tab.id, OVAPage.controlInfo, [Number(a.ref)]);
  if (!info) return { error: `No control #${a.ref} on this page. Call list_controls again.` };
  const v = OVAAgent.confirmAction(call, info, ctx.steps);
  if (v && v.refuse) return { error: v.refuse };
  if (v && !(await ctx.confirm(v))) return { error: `The user said no: ${info.label ? `"${info.label}"` : 'it'} was not ${action === 'submit' ? 'submitted' : 'clicked'}.` };
  let r;
  try { r = await inPage(tab.id, OVAPage.doControl, [{ action, ref: Number(a.ref), text: String(a.text ?? '').slice(0, 5000) }]); }
  catch (e) {
    // A click that navigates can tear the page down before the script answers: that is a success.
    if (!/Frame|removed|closed|navigat|No tab/i.test(String((e && e.message) || e))) throw e;
    r = { ok: true };
  }
  if (r && r.error) return { error: r.error, ref: a.ref };
  ctx.acted = true;
  let now;
  if (fast) { await sleep(BATCH_STEP_MS); now = (await currentTab(ctx)) || tab; if (now.url !== tab.url) now = (await settle(now.id)) || now; }
  else { const after = (await settle(tab.id)) || tab; now = (await currentTab(ctx)) || after; }
  const changed = now.id !== tab.id || now.url !== tab.url;
  if (changed) ctx.controlsFor = null;
  return { done: true, action, ref: a.ref, control: info.label || info.tag, ...r, url: now.url, title: now.title, page_changed: changed, _tab: now.id };
}

// page_action: one action, or a batch ("actions": [...]) run in order with a short visible pause between
// steps, so a whole form fills in one round trip. A batch stops at the first error, "no", or page change.
async function pageAction(call, ctx) {
  const a = call.args || {};
  const batch = Array.isArray(a.actions) && a.actions.length ? a.actions.slice(0, MAX_BATCH) : null;
  if (!batch) {
    const r = await oneAction(a, ctx, false);
    if (r.error || r.opened || r.direction) return r;
    let errors = [];
    if (!r.page_changed) { try { errors = await inPage(r._tab, OVAPage.formErrors, []); } catch { /* page busy */ } }
    delete r._tab;
    return { ...(errors.length ? { form_errors: errors } : {}), ...r, note: pageNote(errors, r, r.page_changed) };
  }
  const results = [];
  let stopped = null, lastTab = null;
  for (const step of batch) {
    if (!step || typeof step !== 'object') { stopped = 'A batch step was not an object.'; break; }
    if (step.action === 'open_tab') { stopped = 'open_tab can\'t be part of a batch: call it on its own.'; break; }
    const r = await oneAction(step, ctx, true);
    if (r._tab) lastTab = r._tab;
    delete r._tab;
    results.push(r);
    if (r.error) { stopped = `Stopped at step ${results.length}: ${r.error}`; break; }
    if (r.page_changed) { stopped = `The page changed after step ${results.length}; the rest were not run.`; break; }
  }
  let errors = [];
  if (lastTab && !results.some((r) => r.page_changed)) { try { errors = await inPage(lastTab, OVAPage.formErrors, []); } catch { /* page busy */ } }
  const unverified = results.filter((r) => r.verified === false).map((r) => r.ref);
  return {
    done: !stopped, ran: results.length, of: batch.length, results,
    ...(unverified.length ? { not_verified: unverified } : {}),
    ...(errors.length ? { form_errors: errors } : {}),
    ...(stopped ? { stopped, ...(results.some((r) => r.error) ? { error: stopped } : {}) } : {}),
    note: errors.length ? pageNote(errors) : unverified.length ? `Steps for ${unverified.map((x) => '#' + x).join(', ')} didn't take: try those another way.`
      : stopped ? 'Call list_controls, then carry on from where it stopped.' : 'All steps done. Check the form_errors (none means none showed), then continue.',
  };
}

// look_at_page: a screenshot of the visible part of the tab, read by the vision model (/v1/vision).
async function lookAtPage(a, ctx) {
  const { tab, error } = await usableTab(ctx);
  if (error) return { error };
  if (!tab.active) return { error: "That tab isn't on screen right now, so I can't look at it. Switch back to it and ask again." };
  let image;
  try { image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 }); }
  catch (e) { return { error: /permission|activeTab|<all_urls>/i.test(String(e && e.message)) ? NO_ACCESS : 'Could not take a screenshot of this tab: ' + String((e && e.message) || e).slice(0, 150) }; }
  const r = await apiPost('/v1/vision', { image, question: String(a.question || 'Describe what is on this screen, reading all text exactly.').slice(0, 1000) });
  if (r.usage) ctx.usage = OVAAgent.addUsage(ctx.usage, { ...r.usage, calls: 1 });
  return { title: tab.title, url: tab.url, what_is_visible: r.description, note: 'Only the visible part of the page. Scroll with page_action "scroll" to see more.' };
}

// A macOS (system) notification when a turn hits an error, so you see it with the panel closed.
async function notifyError(title, message) {
  try {
    const { notifyErrors = true } = await store.get('notifyErrors');
    if (!notifyErrors || !chrome.notifications) return;
    chrome.notifications.create('ova-' + Date.now(), { type: 'basic', iconUrl: 'icons/icon128.png', title: String(title).slice(0, 80), message: String(message).slice(0, 240), priority: 1 });
  } catch { /* notifications off */ }
}

// Runs one tool the server handed back. ctx: { windowId, steps, confirm(question) → Promise<boolean> }
async function runClientTool(call, ctx) {
  const a = call.args || {};
  try {
    switch (call.name) {
      case 'read_current_tab': return await readCurrentTab(ctx);
      case 'edit_page': {
        const tab = await currentTab(ctx);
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
      case 'look_at_page': return await lookAtPage(a, ctx);
      case 'list_controls': return await listControls(a, ctx);
      case 'page_action': return await pageAction(call, ctx);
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
        const id = await docIdOrCurrent(a, ctx);
        const doc = await getDoc(id);
        const text = OVAGDocs.flatten(doc).text;
        return { doc_id: id, title: doc.title, url: `https://docs.google.com/document/d/${id}/edit`, text: text.slice(0, MAX_DOC_CHARS), cut: text.length > MAX_DOC_CHARS };
      }
      case 'create_doc': {
        const doc = await docsFetch('', { method: 'POST', body: JSON.stringify({ title: String(a.title || 'Untitled').slice(0, 200) }) });
        if (a.text) await batch(doc.documentId, OVAAgent.formattedInsert(String(a.text).slice(0, 50000), 1).requests);
        return { created: true, doc_id: doc.documentId, title: doc.title, url: `https://docs.google.com/document/d/${doc.documentId}/edit` };
      }
      case 'edit_doc': {
        const id = await docIdOrCurrent(a, ctx);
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
  const base = ['read_current_tab', 'save_memory', 'edit_page', 'look_at_page', 'list_controls', 'page_action'];
  return (await googleToken()) ? [...base, 'search_docs', 'read_doc', 'create_doc', 'edit_doc'] : base;
}

// One user turn: call /v1/agent until it answers, running the tools it asks for in between.
async function runAgent({ messages, windowId, tabId, model, skill }, post, confirm) {
  const { profile = '' } = await store.get('profile');
  const steps = [];
  const tab = await currentTab({ windowId, tabId });
  const tabInfo = tab && !BLOCKED.test(tab.url || '') ? { title: tab.title || '', url: tab.url || '' } : undefined;
  let tools = await clientTools();
  const ctx = { windowId, tabId: Number(tabId) || null, steps, confirm, skill, edited: null, controlsFor: null, acted: false, navigated: false };
  let usage = null;
  try { return await agentLoop(); }
  finally {
    // The agent cursor stays visible for the whole run; fade it out now that the turn is over.
    const id = (ctx.controlsFor && ctx.controlsFor.tabId) || ctx.tabId;
    if (ctx.acted && id) chrome.scripting.executeScript({ target: { tabId: id }, func: OVAPage.hideCursor }).catch(() => {});
  }
  async function agentLoop() {
  for (let i = 0; i < MAX_AGENT_REQUESTS; i++) {
    const body = () => ({ messages, steps, client_tools: tools, profile, ...(tabInfo ? { tab: tabInfo } : {}), ...(model ? { model } : {}), ...(skill ? { skill } : {}) });
    let r;
    try { r = await apiPost('/v1/agent', body()); }
    catch (e) {
      // An older Worker that doesn't know a newer tool yet: carry on with the tools it lists.
      const m = String(e.message).match(/client_tools" may list only: (.+?)\.?$/);
      if (!m) throw e;
      const known = m[1].split(/,\s*/);
      tools = tools.filter((t) => known.includes(t));
      r = await apiPost('/v1/agent', body());
    }
    usage = OVAAgent.addUsage(usage, r.usage);
    if (ctx.usage) { usage = OVAAgent.addUsage(usage, ctx.usage); ctx.usage = null; } // look_at_page calls
    if (usage) session.set({ lastUsage: usage }).catch(() => {});
    for (const s of r.steps || []) { steps.push(s); post({ type: 'step', label: OVAAgent.label(s.name, s.args), error: Boolean(s.result && s.result.error) }); }
    if (r.done) {
      const failed = steps.filter((s) => s.result && (s.result.error || s.result.verified === false) && !/The user said no/.test(s.result.error || ''));
      if (failed.length) notifyError('Open Verse Ai ran into a problem', `${OVAAgent.label(failed[0].name, failed[0].args)}: ${failed[0].result.error || "it didn't take"}${failed.length > 1 ? ` (+${failed.length - 1} more)` : ''}`);
    }
    if (r.done && r.needs_input) notifyError('Open Verse Ai needs your answer', r.answer);
    if (r.done) return { answer: r.answer, needs_input: Boolean(r.needs_input), sources: r.sources || [], model: r.model, steps: steps.map((s) => s.name), edited: ctx.edited || null, acted: Boolean(ctx.acted || ctx.navigated), usage };
    for (const c of r.calls || []) {
      post({ type: 'step', label: OVAAgent.label(c.name, c.args), running: true });
      const result = await runClientTool(c, ctx);
      steps.push({ name: c.name, args: c.args, result });
      post({ type: 'step', label: OVAAgent.label(c.name, c.args), error: Boolean(result && result.error), done: true });
    }
  }
  return { answer: 'That took too many steps. Try a narrower request.', sources: [], steps: steps.map((s) => s.name), usage };
  }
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
    catch (e) { const m = String((e && e.message) || e); post({ type: 'error', error: m }); notifyError('Open Verse Ai stopped', m); }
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
