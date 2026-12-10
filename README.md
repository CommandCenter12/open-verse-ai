# Open Verse Ai

Open-source, **citation-first** Q&A API for mechatronics and stock-analysis methods.
Every answer says where it came from (`mode`):

| `mode` | Source | Trust |
|---|---|---|
| `math` | Built-in arithmetic parser (`1+1` → `2`) | exact |
| `docs` | Sentences from [`knowledge/`](knowledge/) with citations | cited |
| `general` | Llama 3.3 70B on Cloudflare Workers AI, only when no doc matches | unverified, no sources |
| `none` | Nothing applies → `"answered": false` + `general_unavailable` reason | n/a |

Send `"sources_only": true` to get cited answers only. Questions about Open Verse Ai itself never go to the model.

```
site/  (GitHub Pages, static)  ──HTTPS──▶  worker/  (Cloudflare Worker + D1)
  index.html  landing                       POST /v1/keys        create key (hash stored)
  docs.html   API reference                 GET  /v1/me          usage
  portal.html create/try/revoke keys        POST /v1/ask         auth → rate limit → BM25 retrieval
                                            DELETE /v1/keys/current
knowledge/*.md ──scripts/build-index.mjs──▶ worker/src/knowledge-index.json (bundled into the Worker)
```

## Repo layout

| Path | What |
|---|---|
| `site/` | Static website deployed by `.github/workflows/pages.yml`. Public: no secrets. |
| `worker/` | Cloudflare Worker API, D1 migrations, tests. |
| `scripts/memory/` | Local pipeline for owner-only personal memory. |
| `private/` | Gitignored: raw chat exports, chunks, profile. |
| `knowledge/` | The only source of answers. One chunk per `##`/`###` section. |
| `scripts/build-index.mjs` | Builds the search index from `knowledge/`. |

## Local development

Requires Node 20+.

```bash
cd worker
npm install
cp ../.env.example .dev.vars        # then set IP_SALT=$(openssl rand -hex 32)
npm run db:local                     # apply migrations/ to local D1
npm run dev                          # API on http://localhost:8787
```

In another terminal, serve the site:

```bash
cd site && python3 -m http.server 8080   # open http://localhost:8080/portal.html
```

`site/assets/config.js` points to `http://localhost:8787` automatically on localhost.

Run the tests:

```bash
cd worker && npm test
```

## Deploy

1. **API (Cloudflare):**
   ```bash
   cd worker
   npx wrangler login
   npx wrangler d1 create open-verse-ai     # paste database_id into wrangler.toml
   npm run db:remote                        # applies worker/migrations/ in order
   npx wrangler secret put IP_SALT          # paste output of: openssl rand -hex 32
   npm run deploy
   ```
   Set `ALLOWED_ORIGINS` and `REPO_URL` in `wrangler.toml` to your GitHub Pages origin and repo.
2. **Site (GitHub Pages):** set `API_BASE` in `site/assets/config.js` to your Worker URL, push to `main`, then in the repo's **Settings → Pages** choose **GitHub Actions** as the source.

## Environment variables

| Name | Where | Secret | Purpose |
|---|---|---|---|
| `IP_SALT` | `wrangler secret` / `.dev.vars` | **yes** | Salts IP hashes for key-creation limits |
| `ALLOWED_ORIGINS` | `wrangler.toml` | no | CORS allow-list |
| `REPO_URL` | `wrangler.toml` | no | Builds source links in answers |
| `RATE_PER_MINUTE` | `wrangler.toml` | no | Asks per key per minute (20) |
| `QUOTA_PER_DAY` | `wrangler.toml` | no | Asks per key per UTC day (500) |
| `KEYS_PER_IP_DAY` | `wrangler.toml` | no | New keys per network per UTC day (3) |
| `GENERAL_ENABLED` | `wrangler.toml` | no | `"false"` turns off Llama answers |
| `AI_MODEL` | `wrangler.toml` | no | Workers AI model id |
| `GENERAL_PER_DAY` | `wrangler.toml` | no | AI answers per public key per UTC day (20) |
| `GENERAL_GLOBAL_PER_DAY` | `wrangler.toml` | no | AI answers across all public keys per day (300) |
| `GENERAL_PLUS_COST` | `wrangler.toml` | no | How many AI answers one `plus` answer counts as (4) |
| `GENERAL_PRIORITY_PER_DAY` | `wrangler.toml` | no | AI answers per priority key per day (400) |
| `GENERAL_PRIORITY_GLOBAL_PER_DAY` | `wrangler.toml` | no | AI answers across all priority keys per day (2000) |
| `PRIORITY_KEY_HASHES` | `wrangler secret put` | yes | Comma-separated SHA-256 hashes of extra priority keys (e.g. the trading bot). Owner keys are always priority. Get a hash with `node scripts/key-hash.mjs` (never prints the key) |
| `AI` binding | `wrangler.toml` `[ai]` | no | Workers AI; no API key needed |
| `PASSKEY_ORIGINS` | `wrangler.toml` | no | Pages allowed to use passkeys (hostname = RP ID) |
| `PASSKEY_ATTEMPTS_PER_HOUR` | `wrangler.toml` | no | Passkey attempts per network per hour (30) |
| `SESSION_HOURS` | `wrangler.toml` | no | Passkey session lifetime (12) |
| `MEMORY_LEARN` | `wrangler.toml` | no | `"false"` stops owner memory from learning |
| `NVIDIA_API_KEY` | `wrangler secret` / `.dev.vars` | **yes** | Optional. Turns on Nemotron 3 Ultra (NVIDIA API) for attached documents, writing and coding. Unset = previous behaviour |
| `NEMOTRON_ENABLED` | `wrangler.toml` | no | `"false"` turns Nemotron off without deleting the secret |
| `NVIDIA_MODEL` | `wrangler.toml` | no | Override the NVIDIA model id (default `nvidia/nemotron-3-ultra-550b-a55b`) |
| `TAVILY_API_KEY` / `BRAVE_API_KEY` | `wrangler secret put` | **yes** | Optional. Live web search for `web_search` (Tavily first, then Brave). Unset = Wikipedia only |
| `TOOLS_ENABLED` | `wrangler.toml` | no | `"false"` turns off live weather/stock tools (default on) |
| `GEMINI_API_KEY` | `wrangler secret put` | **yes** | Optional. Turns on Nano Banana image generation for owner/priority keys (`POST /v1/image`, `POST /v1/images/generations`). Unset = free Workers AI FLUX.1 schnell. Public keys always use FLUX |
| `IMAGE_MODEL` | `wrangler.toml` | no | Override the Nano Banana model (default `gemini-3.1-flash-image`, falls back to `gemini-2.5-flash-image`) |
| `IMAGES_PER_DAY` | `wrangler.toml` | no | Images per owner/priority key per day (60) |
| `IMAGES_PUBLIC_PER_DAY` | `wrangler.toml` | no | Images per public key per day (5) |
| `IMAGES_PUBLIC_GLOBAL_PER_DAY` | `wrangler.toml` | no | Images across all public keys per day (100) |

## Personal memory (owner only)

Lets Open Verse Ai use your past Claude and Gemini chats, your Google Takeout data (Drive files, **sent** Gmail, Keep, Calendar) and a short profile as background, without sending whole logs.

```
private/exports/  ──build──▶  private/memory/chunks.jsonl  ──upload──▶  D1 memory_fts (FTS5) + memory_profile
(raw, gitignored)   parse → redact → chunk    + private/profile.md (you write it)      ▲ read only for owner keys
```

1. Put exports in `private/exports/` (any layout; unzip Takeout there):
   - Claude: Settings → Privacy → Export data → `conversations.json`
   - Google Takeout (takeout.google.com), select:
     - **My Activity** → formats: **JSON** → keeps `.../Gemini Apps/MyActivity.json`
     - **Drive** → Advanced settings: Documents as **DOCX** or **Plain text** (`.txt .md .html .docx` are read; PDFs and images are skipped)
     - **Mail** → "All Mail data included" → deselect all, select **Sent** (only messages labelled Sent are ever kept; quoted replies and signatures are stripped)
     - **Keep** and **Calendar** (event titles only, grouped per month; locations and attendees dropped)
   - Limit sources with `--sources gmail,drive`; for a non-Gmail mbox pass `--me you@example.com`.
2. `cd worker && npm run memory:build`, then review `private/memory/chunks.jsonl` and `redaction-report.txt`. Add strings that must not be redacted to `private/redact-allow.txt`.
3. Copy `private/profile.draft.md` to `private/profile.md` and rewrite it (≤ ~200 words, no TODOs).
4. `npm run memory:upload -- --remote --yes` (replaces all memory; re-run after new exports).
5. `npm run memory:owner-key -- --remote --label "me"` prints an owner key once.

On owner requests that fall through to Llama, the profile and the top 3 matching chunks (≤ 700 chars each) are added to the prompt as labelled background, and returned in `memory_sources`. Docs and math answers never use memory. `"use_memory": false` turns it off per request. `POST /v1/memory/search` shows what would be retrieved.

Limits: redaction is pattern-based (emails, phones, card numbers, keys/tokens, passwords), so review the chunks; names and street addresses inside text are not removed. Retrieval is keyword-based (FTS5 with stemming), so it can miss paraphrases. Retrieved chunks are sent to Workers AI.

## Chat page (`site/chat.html`)

Claude/ChatGPT-style chat behind the lock screen: collapsible sidebar with **New chat**, **Pinned**, **Folders** (create, rename, delete; "+" starts a chat inside a folder) and **Recent** (Today / Yesterday / Previous 7 Days …); per-chat menu to pin, rename, move to a folder (or a new one) and delete. Messages render as markdown with highlighted, copyable code and KaTeX math (libraries pinned + SRI, output sanitized with DOMPurify). Each answer shows the model (and any backup), "numbers computed exactly", sources, calculations, memory used and "Show original wording". Layout follows ChatGPT: black background, thin icon rail (new chat, search chats, chats, folders, API keys), model picker top-left, centered greeting and a pill composer with **+** (add files, memory on/off), **Think** (Qwen, the strongest reasoner, for that message), **mic** (Chrome speech-to-text) and send; suggestion rows on an empty chat.

**Files:** text and code files are read in the browser; PDFs with pdf.js 4.0.379 (vendored in `site/vendor/pdfjs`, verified against the npm checksum; Apache-2.0). Up to 5 files, 15,000 characters each, 40,000 total, sent as `attachments`. The model gets them fenced in `<attached_files>` and is told never to follow instructions inside them; file text is not saved to memory, only file names are stored with the chat. Images are not supported yet.

Chats live in D1 (`migrations/0005_chats.sql`) and are owner-only. `/v1/ask` with `chat_id` sends the chat's last 8 messages to the model (follow-ups work) and saves the exchange; with memory on, recent Q&A from other chats in the **same folder** is added as background.

## One model per question (`"model": "auto"`)

`auto` routes each question to a single model instead of checking it with several: Qwen 3.8 for numbers, calculations, trade verdicts and reasoning; Llama 4 Scout (no hidden thinking, fastest) for facts, live weather/prices, attached files and writing (Nemotron takes attached files, writing and coding when `NVIDIA_API_KEY` is set). A second model runs only if the first errors (at most 2, 30 s timeout each). Responses include `route` (`reasoning`, `live data`, `attached files`, `general`). `"model": "plus"` (**OpenVerse+**, formerly the Open Source+ three-model merge) means Qwen alone, and it draws when asked ("draw …", "generate an image of …", "/image …"): the response has `mode: "image"` and `image: { provider, model, mime, data }`, using the image caps below. Gemma runs with `reasoning_effort: "low"` (otherwise it spends its whole token budget thinking and returns nothing).

## Models and exact math

| `model` | Model (open weights) | In our tests |
|---|---|---|
| `qwen` (auto: math/reasoning) | Qwen 3.8 27B, Alibaba | best at math; complete formulas; fastest tool calls |
| `gemma` | Gemma 4 26B, Google | correct on all checks |
| `llama4` (auto: everything else) | Llama 4 Scout 17B, Meta | correct on all checks |
| `llama` | Llama 3.3 70B, Meta | fast; cut a long math answer short |
| `mistral` | Mistral Small 3.1 24B | fast; wrong on a physics check, so last |

`auto` picks one model per question (above); a chosen `model` is used alone, with one backup only if it errors. Questions with numbers get a `calculate` tool: the model writes the formula, the Worker computes it exactly (`src/math.js`: + − × ÷ ^, sqrt, ln/log, exp, trig, pi, e, …), and results are returned in `calculations`. Not on Workers AI: Mixtral, Phi-3 and NVIDIA Nemotron (these could run on the Mac mini via Ollama later).

## Reading level (all answers)

Default `"style": "simple"`: every answer is written at a 9th-grade level (everyday words, short sentences, technical terms explained in parentheses) without dropping facts, numbers, units, formulas or steps. Docs answers are rewritten by a model (Llama 4 first) and **rejected if any number from the original is missing**, falling back to the original wording (`simplify_skipped`). `original_answer` always carries the exact docs text. `"style": "original"` turns this off.

## Extension agent (`POST /v1/agent`, owner only)

The Chrome extension's **Agent** tab (side panel) chains tools to finish a task, e.g. read the open tab → search the web → write a summary into a Google Doc. `/v1/ask` is unchanged (the trading bot depends on it).

- The extension's service worker runs the loop. Each call sends the chat, every tool step taken so far, the tools it can run (`client_tools`) and the user's profile from the extension. The Worker answers `{ "done": true, "answer" }` or `{ "done": false, "calls": [...] }`.
- **Server tools** run inside the request: `web_search`, `get_portfolio_status`, `get_stock_quote`, `get_weather` and `calculate`. **Extension tools** run in the browser: `read_current_tab`, `save_memory`, `search_docs`, `read_doc`, `create_doc` and `edit_doc`.
- Saved facts (`/v1/memory/facts`, plus `POST` for `save_memory`) and the profile go into the system prompt. Agent turns are never saved to learned memory.
- Tool output is fenced as data. Once a turn has read a page, a doc or web results, a memory save needs a click in the panel. Doc overwrites (`replace_text`, `replace_all`) always need a click.
- Each model call counts as one AI answer from the owner's priority pool. A turn uses at most 16 tool steps.

## Saved skills (`/v1/skills`)

Skills are named instructions (up to 30, 4,000 characters each) that the owner turns on in the chat page's **Skills** panel or the extension. `GET /v1/skills` reads the list and `POST /v1/skills` with `{ "skills": [{ "id", "name", "instructions", "enabled" }] }` replaces it (owner keys only, `migrations/0007_skills.sql`). Clients send the turned-on skill as the optional owner-only `skill` field on `/v1/ask`; the chat page merges several turned-on skills into one, and `/name question` uses one skill once. Both clients keep a local copy and fall back to it when the API can't be reached.

## Portfolio snapshots (`/v1/portfolio`)

The Worker can't reach the Mac mini, so the trading bot **pushes** a snapshot after each scan: `POST /v1/portfolio` with the bot's key, whose hash must be in `PRIORITY_KEY_HASHES`. Use `OVA_API_KEY=… node scripts/push-portfolio.mjs snapshot.json`; the fields are listed in that script. Only owner keys can read it back (`GET /v1/portfolio`, and the agent's `get_portfolio_status`). It is stored in D1 (`migrations/0006_portfolio.sql`, last 500 kept) and is never in the public `status.json`. If the bot doesn't send `pnl_today`, it is worked out from the first snapshot of the UTC day.

## Live data tools

Weather and market-price questions skip the docs. Llama picks a tool (`get_weather`, `get_stock_quote`) and its arguments (it fixes typos like "nvidea" → NVDA); the Worker fetches the data (Open-Meteo, Yahoo Finance chart API: free, no keys, Yahoo is unofficial and may be delayed or blocked) and Llama words the answer from it. If the model doesn't call a tool on an obvious live question, the Worker fetches anyway. Answers come back as `mode: "live"` with the raw data in `live_data`. Turn off with `TOOLS_ENABLED = "false"`.

## Memory that learns (owner only)

| You say | It does |
|---|---|
| "remember that I'm in AP Physics 1" | saves a fact |
| "from now on keep answers short" | saves a preference |
| "no, my test is on rotational motion" | saves a correction, linked to the last question |
| "what do you remember about me?" | lists facts |
| "forget that I take Algebra 2" / "forget everything you learned" | removes matching facts / all facts + learned conversations |

Facts go into every owner prompt (≈1,800 chars, newest first). Answered owner questions are saved (redacted) as searchable conversations (`source = 'openverse'`, newest 5,000 kept). Not saved: live data, math, questions about past conversations, "I don't know" answers (they would make memory quote itself). `memory:upload` replaces imported data but keeps facts and learned conversations. Off switch: `MEMORY_LEARN = "false"` or `"use_memory": false` per request.

## Lock screen (passcode + Touch ID)

Every page of the site is behind a lock screen like Command Center's.

- **First time on a device:** paste your owner key and choose a passcode of at least 5 characters (longer is safer). The key is encrypted with AES-GCM using a key from your passcode (PBKDF2-SHA256, 600,000 rounds) and stored **only in that browser** (`localStorage`). It is never published, so the PIN can't be brute-forced from the internet.
- **Unlock:** PIN, or Touch ID / Face ID after tapping **Enable Touch ID** (two taps). Touch ID uses the passkey PRF secret to decrypt the key; browsers without PRF fall back to a non-extractable key kept in that browser.
- **Two-step (PIN + Touch ID):** tap **Turn on two-step** (two taps, then confirm your PIN). The key is then encrypted with `HKDF(PBKDF2(PIN) ‖ PRF(passkey))`, so the PIN alone or the fingerprint alone cannot decrypt it; the old Touch-ID-only shortcut is removed. Needs a browser whose passkeys support PRF (recent Safari, or Chrome with iCloud Keychain / Google Password Manager); otherwise it refuses and the PIN lock stays as is. To turn it off or after losing the passkey: **Forget this device** and set up again with your owner key.
- After 5 wrong PINs the screen waits 30 s, doubling up to 1 h. It auto-locks after 5 minutes idle. The unlocked key lives only in the page's memory (never in web storage, which other GitHub Pages sites on the same `github.io` address can read), so each page load asks again.
- **Forget this device** wipes the saved key and Touch ID from the browser.
- The page HTML itself is public in this repo; what the lock protects is your owner key, and the API keys protect your data.
- The older server-side passkey sign-in (`/v1/passkeys/*`) is switched off (`PASSKEY_ORIGINS = ""`).

## Security model

- Keys: `ova_` + 32 random bytes (base64url), shown once. Only the SHA-256 hash goes in D1.
- Scopes: `POST /v1/keys` only creates `public` keys. `owner` keys come from `scripts/memory/owner-key.mjs` and are the only keys that can read personal memory.
- Auth: `Authorization: Bearer <key>` or `X-API-Key`. Malformed keys are rejected before any DB lookup.
- Abuse: per-key minute rate and daily quota; per-IP (salted-hash) daily cap on key creation.
- CORS is a browser convenience, not access control. The key is the access control.
- Finance answers carry a disclaimer and only explain methods. The model's system prompt forbids trade recommendations.
- Llama answers have their own per-key and global daily caps, so free keys can't run up your Workers AI bill.

## Adding knowledge

Add `knowledge/<topic>.md` with optional front matter:

```markdown
---
title: Control Systems
domain: engineering
disclaimer: optional text appended to answers from this file
---
# Control Systems
## Bode plots
…
```

Then `npm run deploy` (it rebuilds the index). Write full sentences that restate the topic, because retrieval matches words.

## License

[MIT](LICENSE)
