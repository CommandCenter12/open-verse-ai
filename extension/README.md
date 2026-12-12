# Open Verse Ai: Chrome extension

Open Verse Ai opens as a **side panel** for the tab you're on (click the icon or press ⌘⇧O). The panel belongs to that tab: switch to another tab and it stays behind, with its own chat, and the agent keeps working on its own tab. Open it on another tab to get a separate panel there.

- **One Ask box, no modes:** type anything. It answers directly, or uses tools on its own: read the tab you're on, check your trading bot (P&L today and overall, positions, investor votes, days left), search the live web with source links, save things you tell it to remember, find/read/create Google Docs, and **edit the page or Google Doc you're on** ("fix the grammar", "highlight the dates", "hide the ads"). It chains them, e.g. "summarize this article and add it to my Research doc". It asks you first before overwriting or deleting text in a doc, and before saving memory once it has read a page, a doc or web results. Quick-action chips sit above the box; **Fix grammar / Add summary / Highlight key points** appear when you're on a Google Doc.
- **Memory:** tap **Memory** to write your profile (about you, your trading bot / Command Center, how you like answers). It's sent with every Agent message. The same screen lists the facts the agent saved, with **Forget** buttons.

- **Editing pages:** just say what to change ("dark mode", "hide the ads", "highlight the dates", "put a box under the intro saying…", "fill in the notes box"). It can change text, type into boxes, hide or delete parts, add colored boxes, highlight words and restyle the page. **Undo these edits** puts it back (until the page reloads).
- **Doing things on a page:** ask it to open a tab, menu or box, click a button, pick an option, tick a box, or fill in and submit a form ("answer the questions on this form", "open the Part 2 tab"). It lists the page's buttons and fields, then acts one step at a time. It asks you first before anything that submits, sends, buys, pays, posts, saves or deletes, and it never types passwords, card numbers or codes (you type those).
- **Seeing the page:** for pictures, diagrams, charts or confusing layouts it takes a screenshot of the visible part of the tab and has a vision model read it (`look_at_page`). It only does this when your message needs it.
- **Fast, visible form filling:** it fills every field it can see in one go (a batch of steps), with a blue cursor that glides to each field and pulses as it acts, scrolls smoothly to fields further down, and fires the same events typing would (input, change, blur) so app-style pages register each answer. It always does the filling on the page, not just in the chat, and stops before the final Submit/Send for you to confirm.
- **Dropdowns, choices and blanks:** it handles normal and custom "Select..." menus, multiple-choice buttons and fill-in-the-blank boxes, and it lists each one with its row/column or the sentence it sits in. After every action it checks the page actually took the change and tries another way once if it didn't.
- **Error alerts:** when something goes wrong (a click that didn't take, a page it couldn't read, a failed request) you get a Mac notification. Turn it off in **Settings → Error alerts**; if nothing shows, allow Google Chrome in System Settings → Notifications.
- **Schoolwork:** on graded tests, quizzes and checkpoints it explains and gives hints instead of filling in or submitting the answers for you.
- **A new page starts a new chat:** when the tab moves to a different page (a new link, a new doc, another tab), the chat clears. Staying on the same Google Doc keeps it, and pages the agent itself clicked through to keep the chat too. **New chat** still clears it any time.
- **Google Docs:** it reads the open doc for you, and can type, rewrite, delete, highlight, bold/resize, make headings and bullets, and add boxes and tables, using the official Google Docs API (one-time setup below). Undo with **File → Version history** in Docs.
- **Web search:** it searches the live web when a question needs it (or when you say "search…"). Links to the pages used show under the answer.
- **Skills:** tap **Settings**, give a skill a name and instructions ("Essay coach: check grammar, keep my voice, add a box with 3 tips"), save. Tap the skill above the question box to turn it on, or start with `/essaycoach …`. Skills work for questions and edits and stay saved in this browser.

## Install (once, no Web Store needed)
1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose this `extension` folder.
3. Pin it: puzzle-piece icon → pin **Open Verse Ai**. Shortcut: **⌘⇧O** (Mac) / **Ctrl+Shift+O**.
4. Click it, paste your **owner key** once, choose a passcode of at least 5 characters (longer is safer).

## Google Docs (one-time setup, about 5 minutes)
Google only lets an app read and edit your Docs through its API with your permission, so you make your own free sign-in client:
1. Go to [console.cloud.google.com](https://console.cloud.google.com), create a project, then **APIs & Services → Library**: enable **Google Docs API** and **Google Drive API** (Drive is only used to find Docs by title).
2. **APIs & Services → OAuth consent screen**: choose External, fill in the app name and your email, and add yourself under **Test users**.
   Under **Data access / Scopes** add `.../auth/documents` and `.../auth/drive.metadata.readonly`.
3. **Credentials → Create credentials → OAuth client ID → Web application**. Under **Authorized redirect URIs** paste the redirect URL shown in the extension (**Settings → Google Docs**).
4. Copy the client ID into the extension, **Save**, then **Sign in with Google**. Sign-in lasts about an hour, then tap it again. If you set this up before version 0.3.0, sign out and in once so Google asks for the new Drive permission.

The redirect URL depends on the extension's ID, which stays the same as long as you load it from the same folder.

## How it handles your data
- **Key:** encrypted with your passcode (PBKDF2-SHA256, 600,000 rounds → AES-GCM) in the extension's own storage. While unlocked, the key is kept in memory-only session storage until you press **Lock** (it is also gone when Chrome quits). 5 wrong PINs → growing wait.
- **Touch ID / Face ID:** Settings → Touch ID / Face ID → Turn on. The extension makes its own passkey (WebAuthn works on `chrome-extension://` pages; the RP id is the extension's id) and wraps the owner key with the passkey's PRF secret, so only your fingerprint or face can open it. If your passkey provider has no PRF, it falls back to a non-extractable key in the extension's IndexedDB, used only after a Touch ID check. If the Touch ID sheet doesn't appear over the side panel, click "Unlock in a tab": one click there unlocks and the tab closes. Your passcode always still works.
- **Page access:** `activeTab` + `scripting`. The extension reads a page **only when you ask** (Ask, an edit, or when the agent calls `read_current_tab` for your message), and only the tab you're on. If you highlighted text, only the highlight is sent. Optional: **Settings → Read any tab** lets the agent read the tab you switched to without clicking the icon there first.
- **Agent:** your profile, your saved facts and the agent's tool results go to the Worker for each step. Page and doc text is marked as data, and agent chats are never saved to learned memory. The chat itself stays in memory-only session storage for this window.
- **Portfolio:** comes from the Worker (`/v1/portfolio`, owner key only), which the trading bot pushes to. Nothing is public.
- **Edits:** the AI only returns a list of allowed actions (change text, type into a box, hide, delete, add a box, highlight, CSS without web links); the extension checks each one and never runs code from the AI. It never reads or types into password fields, and never submits forms.
- **Google:** the Google token is kept in memory-only session storage and used only for `docs.googleapis.com` and Drive file search (titles only).
- **Skills:** saved in this extension's storage on your computer. A skill's instructions are sent with a question only when you turn it on.

## Pages it can't read (Chrome's rules, not a bug)
| Page | What to do |
|---|---|
| `chrome://` pages (Settings, Extensions, New Tab), the Web Store, other extensions | Nothing: Chrome blocks every extension there. |
| PDFs open in Chrome's viewer | Download the PDF and add it with **+** on the chat page. |
| Google Slides (text is drawn, not real page text) | File → Download → PDF or .txt, then **+** on the chat page. Google Docs work (see above). |
| Files on your Mac (`file://`) | `chrome://extensions` → Open Verse Ai → Details → **Allow access to file URLs**. |
- **What's sent:** your question plus the page text (first 15,000 characters) as an attachment. The API treats it as data and ignores instructions written inside it. Page questions are sent with `use_memory: false`, so a page can't pull in your personal memory, and the answer is never saved to learned memory.
- **Network:** `https://open-verse-ai.boukeilehm.workers.dev` (web searches run on the server, so search API keys never reach the browser), plus `docs.googleapis.com`, `www.googleapis.com/drive/v3` and Google sign-in only if you set up Google Docs.

## Update
After pulling new code: `chrome://extensions` → **Open Verse Ai** → reload ↻.
