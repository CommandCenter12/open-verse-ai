# Open Verse Ai: Chrome extension

Ask Open Verse Ai about the page you're on: **Summarize**, **Explain simply**, **Study guide**, or your own question. Answers are saved to your chats ("Continue in chat").

- **Edit page:** switch to **Edit page** and say what to change ("dark mode", "hide the ads", "highlight the dates", "put a box under the intro saying…", "fill in the notes box"). It can change text, type into boxes, hide or delete parts, add colored boxes, highlight words and restyle the page. **Undo these edits** puts it back (until the page reloads).
- **Google Docs:** Ask reads the doc for you. **Edit page** can type, rewrite, delete, highlight, bold/resize, make headings and bullets, and add boxes and tables, using the official Google Docs API (one-time setup below). Undo with **File → Version history** in Docs.
- **Web search:** news and recent-event questions search the live web on their own. Tap **Web** to search for any question. Links to the pages used show under the answer.
- **Skills:** tap **Skills**, give a skill a name and instructions ("Essay coach: check grammar, keep my voice, add a box with 3 tips"), save. Tap the skill above the question box to turn it on, or start with `/essaycoach …`. Skills work for both Ask and Edit page and stay saved in this browser.

## Install (once, no Web Store needed)
1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose this `extension` folder.
3. Pin it: puzzle-piece icon → pin **Open Verse Ai**. Shortcut: **⌘⇧O** (Mac) / **Ctrl+Shift+O**.
4. Click it, paste your **owner key** once, choose a passcode of at least 12 characters.

## Google Docs editing (one-time setup, about 5 minutes)
Google only lets an app edit your Docs through its API with your permission, so you make your own free sign-in client:
1. Go to [console.cloud.google.com](https://console.cloud.google.com), create a project, then **APIs & Services → Library → Google Docs API → Enable**.
2. **APIs & Services → OAuth consent screen**: choose External, fill in the app name and your email, and add yourself under **Test users**.
3. **Credentials → Create credentials → OAuth client ID → Web application**. Under **Authorized redirect URIs** paste the redirect URL shown in the extension (**Skills → Google Docs editing**).
4. Copy the client ID into the extension, **Save**, then **Sign in with Google**. Sign-in lasts about an hour, then tap it again.

The redirect URL depends on the extension's ID, which stays the same as long as you load it from the same folder.

## How it handles your data
- **Key:** encrypted with your passcode (PBKDF2-SHA256, 600,000 rounds → AES-GCM) in the extension's own storage. While unlocked, the key is kept in memory-only session storage for 15 minutes and is gone when Chrome closes. 5 wrong PINs → growing wait.
- **Page access:** `activeTab` + `scripting` only. The extension reads a page **only when you click Ask or send an edit**, and only that tab. If you highlighted text, only the highlight is sent.
- **Edits:** the AI only returns a list of allowed actions (change text, type into a box, hide, delete, add a box, highlight, CSS without web links); the extension checks each one and never runs code from the AI. It never reads or types into password fields, and never submits forms.
- **Google:** the Google token is kept in memory-only session storage and used only for `docs.googleapis.com` on the doc you're editing.
- **Skills:** saved in this extension's storage on your computer. A skill's instructions are sent with a question only when you turn it on.

## Pages it can't read (Chrome's rules, not a bug)
| Page | What to do |
|---|---|
| `chrome://` pages (Settings, Extensions, New Tab), the Web Store, other extensions | Nothing: Chrome blocks every extension there. |
| PDFs open in Chrome's viewer | Download the PDF and add it with **+** on the chat page. |
| Google Slides (text is drawn, not real page text) | File → Download → PDF or .txt, then **+** on the chat page. Google Docs work (see above). |
| Files on your Mac (`file://`) | `chrome://extensions` → Open Verse Ai → Details → **Allow access to file URLs**. |
- **What's sent:** your question plus the page text (first 15,000 characters) as an attachment. The API treats it as data and ignores instructions written inside it. Page questions are sent with `use_memory: false`, so a page can't pull in your personal memory, and the answer is never saved to learned memory.
- **Network:** `https://open-verse-ai.boukeilehm.workers.dev` (web searches run on the server, not in the browser), plus `docs.googleapis.com` and Google sign-in only if you set up Docs editing.

## Update
After pulling new code: `chrome://extensions` → **Open Verse Ai** → reload ↻.
