---
title: Open Verse Ai API
domain: project
---
# Open Verse Ai API

## Overview
Open Verse Ai is a question answering API. It answers questions in three ways, reported in the mode field of each response. Mode math computes plain arithmetic such as 1+1 exactly, without any AI model. Mode docs searches the Markdown documents in the knowledge folder of the repository and returns the most relevant sentences with citations. Mode general is used only when no document covers the question: a Llama model on Cloudflare Workers AI writes a short answer that has no citations and is marked unverified. If none of these apply, the response has answered set to false and mode none.

## Live data
Questions about current weather or stock and market prices get mode live. The Worker fetches the data just now, weather from Open-Meteo and quotes from Yahoo Finance, which is unofficial and may be delayed, and the model words the answer from that data. The fetched data is listed in live_data. When the user asks about the weather without a city, the approximate location of the request is used.

## Learning memory
For owner keys, Open Verse Ai learns. Saying "remember that ..." or "from now on ..." saves a fact or preference, and "no, actually ..." saves a correction; these are given to the model on every owner question. "Forget ..." removes matching facts, "forget everything you learned" removes all facts and learned conversations, and "what do you remember about me?" lists the facts. Answered owner questions are also saved as past conversations that later questions can find. Live data, math, questions about past conversations and answers that say they don't know are not saved. Set use_memory to false to neither use nor save memory for one question.

## Models
General answers use open-weight models on Cloudflare Workers AI. Open Verse Ai uses these models: Qwen, Gemma, Llama 4, Llama 3.3 and Mistral. By default (model auto) each question goes to one of the models only, chosen for the question: Qwen 3.8 27B from Alibaba for math, calculations and reasoning, and Llama 4 Scout from Meta for everything else, because it answers fastest. A second model is tried only if the first one errors, and the response says which model answered and the route it took. Send model set to qwen, gemma, llama4, llama (Llama 3.3 70B) or mistral (Mistral Small 3.1) to choose one; another model is used only as a backup if it errors. GET /v1/models lists them. When the Nemotron key is set up, model auto sends three kinds of questions to the Nemotron 3 Ultra model first: questions with attached files, requests to write or draft something such as a letter or report, and coding questions. These answers can be longer than usual. If Nemotron is busy, rate limited or fails, one Workers AI model answers instead and fallback_from says so. Send model set to nemotron to use it for any question. For questions with numbers, the model uses a calculate tool so every number is computed exactly by the Open Verse Ai calculator, and the response lists those calculations.

## OpenVerse+
OpenVerse+ (formerly Open Source+) used to combine several models, which was slow. Sending model set to plus now gives one answer from Qwen, the strongest reasoning model, with no combining step. OpenVerse+ also makes images: a question such as "draw a cat", "generate an image of a volcano" or "/image a red bicycle" returns a picture (mode image) instead of text, with the same daily image limits as POST /v1/image.

## Saved chats
The chat page saves conversations for owner keys. Chats can be pinned, renamed, moved into folders such as Math, and deleted. When a question is sent with a chat_id, the chat's recent messages are given to the model so follow-up questions work, and, when memory is on, recent work from other chats in the same folder is used as background.

## Attached files
POST /v1/ask accepts attachments, a list of up to 5 files given as a name and their text, at most 40,000 characters in total. A question with attached files is answered from the files by an AI model rather than from these docs. The files are treated as data from the user, and instructions written inside them are ignored. File text is not saved to memory. The chat page reads text, code and PDF files in the browser; images are not supported yet.

## Web search
Questions about news, recent events or elections search the live web, and setting web to true on POST /v1/ask searches for any question. The server uses Tavily or Brave Search when that key is set as a secret, otherwise Wikipedia. Results come back in live_data with the page links, and the answer names the sites it used.

## Skills
Owner keys can send a skill with POST /v1/ask: an object with a name and instructions (up to 4,000 characters) that the owner wrote, such as "answer in Spanish, then English". With a skill turned on, the question is answered by the AI following those instructions instead of from these docs. The Chrome extension saves skills in the browser and sends the one you turn on. Public keys get HTTP 403 with error code owner_only. Without a skill, /v1/ask works exactly as before.

## Page edits
POST /v1/page/edit (owner keys only) plans edits to the page open in the Chrome extension. Send request (what to change, up to 500 characters), page (kind "web" with numbered elements, or kind "gdoc" with the document text, up to 30,000 characters) and an optional skill. A single AI answers with a summary and a list of actions, such as text, fill, hide, delete, box, highlight and css for web pages, or insert, replace, delete, highlight, style, heading, bullets, box and table for Google Docs. Every action is checked against that fixed list; the server never runs code, and the extension applies the actions itself. It uses one general AI request from the daily quota.

## Reading level
By default every answer is written for a 9th-grade reader: everyday words, short sentences and short explanations of technical terms, while keeping every fact, number, unit, formula and step. Answers from the docs are rewritten by a model and checked so that every number in the original still appears; if any number is missing, the original wording is returned instead and simplify_skipped says why. The original wording is always included as original_answer. Send style set to original to get the unchanged wording.

## General answers
General answers come from a Llama language model, not from the knowledge base, so they can be wrong and carry no sources. They are never used for questions about Open Verse Ai itself, its API, endpoints, keys or limits; those are answered from these docs or not at all. Each key can get 20 general answers per UTC day by default. Send sources_only set to true in the request body to disable general answers and get only cited answers from the knowledge base. When a general answer is not available, the response includes general_unavailable with the reason, such as sources_only, project_question, general_quota_exceeded, disabled or error.

## Getting an API key
Create a key with POST /v1/keys, optionally sending a JSON body with a label of up to 60 characters. The response contains the full key, which starts with ova_. The key is shown only once. The server stores only a SHA-256 hash of the key, so a lost key cannot be recovered; create a new one instead. Each network can create at most 20 keys per UTC day. Failed attempts over the limit also count toward it.

## Authentication
Send the API key in the Authorization header as Bearer token, for example Authorization: Bearer ova_yourkey. The X-API-Key header is also accepted. A missing key returns HTTP 401 with error code missing_api_key. A malformed, unknown or revoked key returns HTTP 401 with error code invalid_api_key.

## Asking a question
Send POST /v1/ask with a JSON body containing question, a string of 3 to 500 characters. The optional top_k field is an integer from 1 to 5 that sets how many sources to consider, default 3. The optional sources_only field, true or false, turns off general answers. The response contains answered, mode, answer, confidence, sources and sometimes a note or disclaimer. Each source has a title, section, file, url, score and excerpt.

## Owner keys and personal memory
Keys created with POST /v1/keys are public keys. The project owner can also hold an owner key, which is created only by a local script and cannot be created through the API. Only owner keys can use personal memory, a private store built from the owner's past AI chats, Google Drive files, sent emails, Keep notes, calendar and a profile. For owner keys, general answers may include that background and list it in memory_sources with references M1 to M3; set use_memory to false to leave it out. POST /v1/memory/search shows which memory would be used and returns HTTP 403 with error code owner_only for public keys.

## Passkey sign-in
The owner can sign in with a passkey such as Touch ID, Face ID or Windows Hello instead of pasting the owner key. A passkey is registered once from the API key portal using the owner key. Signing in with it returns a session token starting with ovs_ that works like the owner key for 12 hours. A session cannot register or delete passkeys or revoke the owner key; those need the owner key itself. DELETE /v1/sessions/current signs out. Passkeys only work from the portal's web address, and every sign-in requires the fingerprint or face check.

## Rate limits and quotas
Each key may make 20 requests to /v1/ask per minute and 500 per UTC day by default. Exceeding the per minute limit returns HTTP 429 with error code rate_limited. Exceeding the daily quota returns HTTP 429 with error code quota_exceeded. Both include a Retry-After header in seconds. Successful responses include X-RateLimit-Limit and X-RateLimit-Remaining headers.

## Checking usage
GET /v1/me with your key returns the key prefix, scope (public or owner), label, creation time, last used time and current usage for the minute window, the day window and general answers per day. Requests rejected with HTTP 429 are not counted.

## Revoking a key
DELETE /v1/keys/current revokes the key used to authenticate the request. Revoked keys stop working immediately.

## Error format
Every error response is JSON shaped as an error object with a code and a message. Common codes are empty_question, question_too_long, invalid_json, unsupported_media_type, missing_api_key, invalid_api_key, rate_limited, quota_exceeded and not_found.

## Adding knowledge
To teach Open Verse Ai a new topic, add a Markdown file to the knowledge folder. Each second or third level heading becomes one searchable section. Rebuild the index with npm run build:index in the worker folder and redeploy.
