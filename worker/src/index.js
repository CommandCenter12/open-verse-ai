// Open Verse Ai API: Cloudflare Worker entry point.
import { HttpError, json, errorResponse, readJson, corsHeaders, withHeaders, MAX_ASK_BODY_BYTES } from './http.js';
import { createKey, authenticate, touchKey, revokeKey, sha256Hex } from './keys.js';
import { enforceAsk, usage, hit, intVar, windows, cleanup, reserveGeneral, generalCost, isPriority, dailyLimitMessage } from './ratelimit.js';
import { validateQuestion } from './qa.js';
import { resolveAsk } from './ask.js';
import { aiConfigured, DEFAULT_MODEL, MODELS, MODEL_ORDER, modelChain, PLUS } from './general.js';
import { NEMOTRON, nemotronConfigured, nemotronModel } from './nemotron.js';
import { providerConfigured } from './providers.js';
import { loadMemory } from './memory.js';
import { webProvider } from './tools.js';
import { validatePageEdit, planPageEdit, PAGE_EDIT_BODY_BYTES } from './pageedit.js';
import { validateAgent, agentStep, AGENT_BODY_BYTES } from './agent.js';
import { validateVision, lookAt, VISION_BODY_BYTES } from './vision.js';
import { validateSnapshot, saveSnapshot, latestPortfolio, PORTFOLIO_BODY_BYTES } from './portfolio.js';
import { validateSkills, listSkills, saveSkills, SKILLS_BODY_BYTES } from './skills.js';
import { validateImage, generateImage, imageProvider, IMAGE_BODY_BYTES, reserveImage, imageUsage, providerFor, validateOpenAiImage, openAiImageResponse, imagePrompt } from './image.js';
import { handleChats, chatHistory, saveExchange, folderMemory } from './chats.js';
import { parseCommand, handleCommand, shouldLearn, saveConversation, pruneLearned, LEARNED_SOURCE } from './learn.js';
import {
  passkeyContext, limitPasskeyAttempts, registrationOptions, registerPasskey,
  authenticationOptions, signIn, listPasskeys, deletePasskey, cleanupPasskeys,
} from './passkeys.js';

// Owner API key presented directly (not a session). Used for actions a stolen
// session must not be able to do: adding/removing passkeys, revoking the key.
function requireOwnerKey(row) {
  if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'This endpoint requires an owner key.');
  if (row.via !== 'key') throw new HttpError(403, 'owner_key_required', 'Use your owner API key for this, not a passkey session.');
}
import INDEX from './knowledge-index.json';

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (path === '/' || path === '/v1/health') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
    return json({
      ok: true,
      service: 'open-verse-ai',
      index: { chunks: INDEX.N, built_at: INDEX.builtAt },
      general: { enabled: aiConfigured(env), model: env.AI_MODEL || DEFAULT_MODEL },
      nemotron: { enabled: nemotronConfigured(env) },
      providers: { gemini: { enabled: providerConfigured(env, 'gemini') }, groq: { enabled: providerConfigured(env, 'groq') } },
      web_search: { provider: webProvider(env) },
      image: { provider: imageProvider(env) },
    });
  }

  if (path === '/v1/models') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
    return json({
      default: 'auto',
      auto_order: modelChain(env, 'auto'),
      auto_routing: env.AI_MODEL ? `always ${env.AI_MODEL}` : 'One model per question: Qwen for math, calculations and reasoning; Llama 4 Scout for everything else. A second model is tried only if the first errors.',
      models: MODEL_ORDER.map((k) => ({ key: k, ...MODELS[k] })),
      combined: { key: PLUS.key, name: PLUS.name, members: PLUS.members, note: PLUS.note },
      nemotron: { ...NEMOTRON, id: nemotronModel(env), available: nemotronConfigured(env) },
      image: { provider: imageProvider(env), endpoints: ['POST /v1/image', 'POST /v1/images/generations (OpenAI-compatible)'] },
    });
  }

  if (path === '/v1/keys') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    if (!env.IP_SALT) throw new Error('IP_SALT secret is not configured');
    const body = await readJson(request);
    let label = null;
    if (body.label !== undefined) {
      if (typeof body.label !== 'string' || body.label.trim().length > 60) {
        throw new HttpError(400, 'invalid_label', '"label" must be a string of at most 60 characters.');
      }
      label = body.label.trim() || null;
    }
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await sha256Hex(`${env.IP_SALT}:${ip}`);
    const limit = intVar(env.KEYS_PER_IP_DAY, 3);
    const w = windows();
    const n = await hit(env.DB, `keys:ip:${ipHash}:${w.day}`, 2 * 86400);
    if (n > limit) {
      throw new HttpError(429, 'key_limit', `At most ${limit} new keys per day from one network.`, {
        'Retry-After': String(w.secsToNextDay),
      });
    }
    const created = await createKey(env.DB, label);
    return json({ ...created, note: 'Store this key now. It is shown only once and cannot be recovered.' }, 201);
  }

  if (path === '/v1/keys/current') {
    if (method !== 'DELETE') throw new HttpError(405, 'method_not_allowed', 'Use DELETE.');
    const row = await authenticate(request, env.DB);
    if (row.via === 'session') {
      throw new HttpError(403, 'owner_key_required', 'A passkey session cannot revoke the owner key. Use DELETE /v1/sessions/current to sign out.');
    }
    await revokeKey(env.DB, row.id);
    return json({ revoked: true, prefix: row.prefix });
  }

  if (path === '/v1/me') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
    const row = await authenticate(request, env.DB);
    return json({
      prefix: row.prefix,
      scope: row.scope,
      via: row.via,
      ...(row.via === 'session' ? { session_expires_at: new Date(row.session_expires_at * 1000).toISOString() } : {}),
      label: row.label,
      created_at: row.created_at,
      last_used_at: row.last_used_at,
      usage: { ...(await usage(env.DB, row, env)), images_day: await imageUsage(env.DB, row, env) },
    });
  }

  if (path === '/v1/ask') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const row = await authenticate(request, env.DB);
    const body = await readJson(request, MAX_ASK_BODY_BYTES); // validate before spending quota
    const { question, topK, sourcesOnly, useMemory, model, style, attachments, skill, web } = validateQuestion(body);
    // A skill is an instruction channel into the system prompt: owner keys only.
    if (skill && row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Skills need an owner key.');
    // Optional saved chat (owner only): its recent messages give the model context, and the
    // exchange is saved back to it.
    let chat = null;
    let history = [];
    if (body.chat_id !== undefined) {
      if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Saved chats need an owner key.');
      if (typeof body.chat_id !== 'string') throw new HttpError(400, 'invalid_chat_id', '"chat_id" must be a string.');
      ({ chat, history } = await chatHistory(env.DB, body.chat_id));
    }
    // OpenVerse+ ("plus") draws when asked for a picture, with the same image caps as /v1/image.
    const drawPrompt = model === 'plus' && attachments.length === 0 ? imagePrompt(question) : null;
    const drawProvider = drawPrompt ? providerFor(row, env, 'auto') : null;
    const rl = await enforceAsk(env.DB, row.key_hash, env);
    ctx.waitUntil(touchKey(env.DB, row.id));
    if (drawPrompt) {
      await reserveImage(env.DB, row, env);
      const img = await generateImage(env, { prompt: drawPrompt, aspect: '1:1', provider: drawProvider });
      const result = { answered: true, mode: 'image', model: 'plus', answer: `Here is your image of: ${drawPrompt}`, image: img };
      // The picture itself is not stored with the saved chat (only this text line is).
      if (chat) { await saveExchange(env.DB, chat, question, result, history.length === 0, []); result.chat_id = chat.id; }
      return json(result, 200, rl);
    }
    const learning = row.scope === 'owner' && useMemory && env.MEMORY_LEARN !== 'false';
    const finish = async (result) => {
      if (chat) { await saveExchange(env.DB, chat, question, result, history.length === 0, attachments.map((a) => a.name)); result.chat_id = chat.id; }
      return json(result, 200, rl);
    };
    if (learning) {
      const cmd = parseCommand(question);
      if (cmd) return finish(await handleCommand(env.DB, cmd, question));
    }
    const result = await resolveAsk({
      index: INDEX,
      question,
      topK,
      sourcesOnly,
      env,
      reserveGeneral: (cost = 1) => reserveGeneral(env.DB, row, env, cost),
      generalCost: generalCost(model, env),
      model,
      style,
      attachments,
      skill,
      web,
      // The trading bot keeps today's Workers AI behaviour unless it asks for model "nemotron".
      autoNemotron: !/trading[-_\s]?bot/i.test(row.label || ''),
      // Personal memory is only ever read for owner keys.
      loadMemory: row.scope === 'owner' && useMemory
        ? async () => {
            const m = await loadMemory(env.DB, question);
            const folder = await folderMemory(env.DB, chat).catch(() => []);
            return { ...m, chunks: [...folder, ...m.chunks].slice(0, 5) };
          }
        : null,
      history,
      // Approximate location of the caller (from Cloudflare), only for "weather" with no city.
      where: request.cf && request.cf.latitude ? { latitude: request.cf.latitude, longitude: request.cf.longitude, city: request.cf.city, country: request.cf.country } : null,
    });
    // Answers about attached files or web pages are not learned: text inside them could
    // otherwise plant lasting instructions in memory.
    if (learning && attachments.length === 0 && shouldLearn(result)) {
      ctx.waitUntil(saveConversation(env.DB, question, result).catch((e) => console.error('learn failed', e.message)));
      result.learned = true;
    }
    return finish(result);
  }

  // Owner-only: the Chrome extension asks for a plan of edits to the page on screen (it applies them itself).
  if (path === '/v1/page/edit') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Editing pages needs an owner key.');
    const input = validatePageEdit(await readJson(request, PAGE_EDIT_BODY_BYTES));
    if (!aiConfigured(env)) throw new HttpError(503, 'ai_disabled', 'AI answers are turned off on this server.');
    const rl = await enforceAsk(env.DB, row.key_hash, env);
    ctx.waitUntil(touchKey(env.DB, row.id));
    const reserved = await reserveGeneral(env.DB, row, env, 1);
    if (!reserved.ok) throw new HttpError(429, 'general_quota', `AI quota used up (${reserved.reason}). Try again later.`);
    try {
      return json(await planPageEdit(env, input), 200, rl);
    } catch (err) {
      if (err && err.code === 'ai_daily_limit') throw new HttpError(429, 'ai_daily_limit', dailyLimitMessage());
      throw err;
    }
  }

  // Owner-only: one step of the extension's tool-calling agent (see src/agent.js). /v1/ask is unchanged.
  if (path === '/v1/agent') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'The agent needs an owner key.');
    const input = validateAgent(await readJson(request, AGENT_BODY_BYTES));
    if (!aiConfigured(env)) throw new HttpError(503, 'ai_disabled', 'AI answers are turned off on this server.');
    const rl = await enforceAsk(env.DB, row.key_hash, env);
    ctx.waitUntil(touchKey(env.DB, row.id));
    try {
      // Agent turns are never saved to learned memory: they mix in page and web text.
      return json(await agentStep(env, input, {
        loadMemory: (q) => loadMemory(env.DB, q),
        reserve: () => reserveGeneral(env.DB, row, env, 1),
        where: request.cf && request.cf.latitude ? { latitude: request.cf.latitude, longitude: request.cf.longitude, city: request.cf.city, country: request.cf.country } : null,
      }), 200, rl);
    } catch (err) {
      if (err && err.code === 'ai_daily_limit') throw new HttpError(429, 'ai_daily_limit', dailyLimitMessage());
      throw err;
    }
  }

  // Owner-only: the extension's look_at_page tool (a screenshot of the tab + a question → what's on it).
  if (path === '/v1/vision') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Looking at the page needs an owner key.');
    const input = validateVision(await readJson(request, VISION_BODY_BYTES));
    if (!aiConfigured(env)) throw new HttpError(503, 'ai_disabled', 'AI answers are turned off on this server.');
    const rl = await enforceAsk(env.DB, row.key_hash, env);
    ctx.waitUntil(touchKey(env.DB, row.id));
    const reserved = await reserveGeneral(env.DB, row, env, 1);
    if (!reserved.ok) throw new HttpError(429, 'general_quota', `AI quota used up (${reserved.reason}). Try again later.`);
    try {
      return json(await lookAt(env, input), 200, rl);
    } catch (err) {
      if (err && err.code === 'ai_daily_limit') throw new HttpError(429, 'ai_daily_limit', dailyLimitMessage());
      throw err;
    }
  }

  // Private portfolio snapshots: the trading bot pushes (owner or priority key), only owner keys read.
  // Image generation: every key, with image caps of its own (src/image.js imageLimits).
  // Nano Banana (paid, when GEMINI_API_KEY is set) is for owner/priority keys; public keys get FLUX.
  if (path === '/v1/image' || path === '/v1/images/generations') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const row = await authenticate(request, env.DB);
    const body = await readJson(request, IMAGE_BODY_BYTES);
    const openai = path === '/v1/images/generations';
    const req = openai ? validateOpenAiImage(body) : validateImage(body);
    req.provider = providerFor(row, env, req.provider);
    const rl = await enforceAsk(env.DB, row.key_hash, env);
    await reserveImage(env.DB, row, env);
    ctx.waitUntil(touchKey(env.DB, row.id));
    const out = await generateImage(env, req);
    return json(openai ? openAiImageResponse(out, req.format) : out, 200, rl);
  }

  if (path === '/v1/portfolio') {
    const row = await authenticate(request, env.DB);
    if (method === 'GET') {
      if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Reading the portfolio needs an owner key.');
      return json(await latestPortfolio(env.DB));
    }
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use GET or POST.');
    if (!isPriority(row, env)) throw new HttpError(403, 'priority_only', 'Only the owner key or a priority key (the trading bot) can push portfolio snapshots.');
    const snap = validateSnapshot(await readJson(request, PORTFOLIO_BODY_BYTES));
    const lim = await hit(env.DB, `pf:${row.key_hash}:${windows().minute}`, 120);
    if (lim > 30) throw new HttpError(429, 'rate_limited', 'Too many snapshots. At most 30 a minute.');
    ctx.waitUntil(touchKey(env.DB, row.id));
    return json({ saved: true, id: await saveSnapshot(env.DB, snap), as_of: snap.as_of }, 201);
  }

  // Owner-only: saved chats and folders for the chat page.
  if (path === '/v1/chats' || path.startsWith('/v1/chats/') || path === '/v1/folders' || path.startsWith('/v1/folders/')) {
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Saved chats need an owner key.');
    const [status, body] = await handleChats(request, env, path, method, readJson);
    return json(body, status);
  }

  // Owner-only: saved skills, shared by the chat page and the extension. POST replaces the whole list.
  if (path === '/v1/skills') {
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'Skills need an owner key.');
    if (method === 'GET') return json({ skills: await listSkills(env.DB) });
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use GET or POST.');
    const skills = validateSkills(await readJson(request, SKILLS_BODY_BYTES));
    return json({ saved: true, skills: await saveSkills(env.DB, skills) });
  }

  // Owner-only: saved facts.
  if (path === '/v1/memory/facts' || path.startsWith('/v1/memory/facts/')) {
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'This endpoint requires an owner key.');
    if (path === '/v1/memory/facts' && method === 'POST') {
      // The extension agent's save_memory tool: same rules as "remember that …" (redacted, capped).
      const body = await readJson(request);
      const text = typeof body.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
      if (text.length < 3) throw new HttpError(400, 'invalid_fact', '"text" must be at least 3 characters.');
      const kind = ['fact', 'preference', 'correction'].includes(body.kind) ? body.kind : 'fact';
      const r = await handleCommand(env.DB, { kind: 'remember', fact: kind, text }, text);
      if (r.memory_action.action === 'full') throw new HttpError(409, 'memory_full', r.answer);
      const saved = await env.DB.prepare('SELECT id, kind, text FROM memory_facts WHERE id = ?').bind(r.memory_action.id).first();
      return json({ saved: true, ...saved }, 201);
    }
    if (path === '/v1/memory/facts') {
      if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET or POST.');
      const { results } = await env.DB.prepare('SELECT id, kind, text, context, created_at FROM memory_facts ORDER BY id DESC').all();
      const learned = await env.DB.prepare('SELECT count(*) AS n FROM memory_fts WHERE source = ?').bind(LEARNED_SOURCE).first();
      return json({ facts: results || [], learned_conversations: learned ? learned.n : 0 });
    }
    if (method !== 'DELETE') throw new HttpError(405, 'method_not_allowed', 'Use DELETE.');
    const id = Number(path.slice('/v1/memory/facts/'.length));
    const r = await env.DB.prepare('DELETE FROM memory_facts WHERE id = ? RETURNING id').bind(id).first();
    if (!r) throw new HttpError(404, 'not_found', 'No such fact.');
    return json({ deleted: true, id });
  }

  // Owner-only: see exactly which memory would be retrieved, without calling the model.
  if (path === '/v1/memory/search') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'This endpoint requires an owner key.');
    const body = await readJson(request);
    const { question } = validateQuestion(body);
    const rl = await enforceAsk(env.DB, row.key_hash, env);
    const memory = await loadMemory(env.DB, question);
    return json({ question, profile_present: Boolean(memory.profile), facts: memory.facts, chunks: memory.chunks }, 200, rl);
  }

  // ---------- Passkeys (Touch ID) ----------
  if (path === '/v1/passkeys/register/options' || path === '/v1/passkeys/register/verify') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const ctx = passkeyContext(request, env);
    const row = await authenticate(request, env.DB);
    requireOwnerKey(row);
    await limitPasskeyAttempts(request, env);
    if (path.endsWith('/options')) return json(await registrationOptions(env.DB, row, ctx));
    return json(await registerPasskey(env.DB, row, ctx, await readJson(request)), 201);
  }
  if (path === '/v1/passkeys/login/options' || path === '/v1/passkeys/login/verify') {
    if (method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST.');
    const ctx = passkeyContext(request, env);
    await limitPasskeyAttempts(request, env);
    if (path.endsWith('/options')) return json(await authenticationOptions(env.DB, ctx));
    return json(await signIn(env.DB, ctx, await readJson(request), env));
  }
  if (path === '/v1/passkeys') {
    if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET.');
    const row = await authenticate(request, env.DB);
    if (row.scope !== 'owner') throw new HttpError(403, 'owner_only', 'This endpoint requires an owner key.');
    return json({ passkeys: await listPasskeys(env.DB, row.id) });
  }
  if (path.startsWith('/v1/passkeys/')) {
    if (method !== 'DELETE') throw new HttpError(405, 'method_not_allowed', 'Use DELETE.');
    const row = await authenticate(request, env.DB);
    requireOwnerKey(row);
    let id;
    try { id = decodeURIComponent(path.slice('/v1/passkeys/'.length)); } catch { throw new HttpError(400, 'invalid_id', 'Malformed passkey id.'); }
    return json(await deletePasskey(env.DB, row.id, id));
  }
  if (path === '/v1/sessions/current') {
    if (method !== 'DELETE') throw new HttpError(405, 'method_not_allowed', 'Use DELETE.');
    const row = await authenticate(request, env.DB);
    if (row.via !== 'session') throw new HttpError(400, 'not_a_session', 'Send the session token (ovs_…) to sign out.');
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(row.session_hash).run();
    return json({ signed_out: true });
  }

  throw new HttpError(404, 'not_found', `No route for ${method} ${path}.`);
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let response;
    try {
      response = await route(request, env, ctx);
    } catch (err) {
      response = errorResponse(err);
    }
    return withHeaders(response, cors);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(Promise.all([cleanup(env.DB), cleanupPasskeys(env.DB).catch(() => {}), pruneLearned(env.DB).catch(() => {})]));
  },
};
