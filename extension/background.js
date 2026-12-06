// Open Verse Ai extension service worker. Page edits run here, not in the popup, so they finish even
// if the popup closes (it closes as soon as you click the page). Google sign-in runs here for the same reason.
importScripts('page-tools.js', 'gdocs.js');

const DEFAULT_API = 'https://open-verse-ai.boukeilehm.workers.dev';
const UNLOCK_MS = 15 * 60 * 1000, MAX_ELEMENTS = 400, MAX_DOC_CHARS = 30000;
const DOCS_API = 'https://docs.googleapis.com/v1/documents/';
const SCOPE = 'https://www.googleapis.com/auth/documents';
const session = chrome.storage.session, store = chrome.storage.local;

async function ownerKey() {
  const s = await session.get(['key', 'at']);
  if (!s.key || Date.now() - (s.at || 0) > UNLOCK_MS) throw new Error('Locked. Open the extension and unlock first.');
  await session.set({ at: Date.now() });
  return s.key;
}
async function apiBase() { return (await store.get('apiBase')).apiBase || DEFAULT_API; }

// ---------- Google sign-in (your own OAuth client ID, set in Skills → Google Docs) ----------
async function googleToken() {
  const s = await session.get(['gtoken', 'gexp']);
  return s.gtoken && Date.now() < (s.gexp || 0) - 60000 ? s.gtoken : null;
}
async function googleSignIn() {
  const { googleClientId } = await store.get('googleClientId');
  if (!googleClientId) throw new Error('Add your Google OAuth client ID first (Skills → Google Docs).');
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: googleClientId, response_type: 'token', redirect_uri: chrome.identity.getRedirectURL(), scope: SCOPE, prompt: 'consent',
  });
  const back = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
  const p = new URLSearchParams(new URL(back).hash.slice(1));
  if (!p.get('access_token')) throw new Error(p.get('error') || 'Google sign-in was cancelled.');
  await session.set({ gtoken: p.get('access_token'), gexp: Date.now() + Number(p.get('expires_in') || 3600) * 1000 });
  return true;
}
async function docsFetch(path, init = {}) {
  const token = await googleToken();
  if (!token) throw new Error('Sign in with Google to edit Docs (Skills → Google Docs).');
  const r = await fetch(DOCS_API + path, { ...init, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401) { await session.remove(['gtoken', 'gexp']); throw new Error('Google sign-in expired. Sign in again.'); }
  if (!r.ok) throw new Error((d.error && d.error.message) || `Google Docs API returned ${r.status}.`);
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
async function editGoogleDoc(tab, docId, request, skill) {
  const doc = await getDoc(docId);
  const text = OVAGDocs.flatten(doc).text;
  if (text.length > MAX_DOC_CHARS) throw new Error('This doc is too long to edit in one go (over 30,000 characters).');
  const p = await plan(request, { kind: 'gdoc', url: tab.url, title: doc.title || tab.title, text }, skill);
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

async function edit({ tabId, request, skill }) {
  const tab = await chrome.tabs.get(tabId);
  const docId = OVAGDocs.docIdFrom(tab.url);
  const result = docId ? await editGoogleDoc(tab, docId, request, skill) : await editWebPage(tab, request, skill);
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
