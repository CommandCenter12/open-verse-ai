import { evaluate } from './math.js';
// Live-data tools for general answers: current weather (Open-Meteo, no key),
// stock quotes (Yahoo Finance chart endpoint, unofficial, no key) and web search
// (Tavily or Brave Search when their key is set as a secret, otherwise Wikipedia, no key).
// The model only chooses a tool and its arguments; the Worker fetches the data
// and the model words the answer from that data, citing the source.

const FETCH_TIMEOUT_MS = 8000;
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; OpenVerseAi/1.0)' };

// Questions that need live data skip the docs (which would otherwise answer
// "what's NVDA's price" with the P/E ratio section).
const WEATHER_RE = /\b(weather|forecast|temperature|rain(ing|y)?|snow(ing|y)?|sunny|umbrella|humid(ity)?|windy|degrees outside|hot outside|cold outside)\b/i;
const MARKET_RE = new RegExp(
  [
    '\\b(stock|stocks|share price|shares|ticker|quote|market cap)\\b',
    '\\bprice of\\b',
    '\\btrading at\\b',
    '\\bhow (much|far) (is|did|has|are)?\\s*\\S*\\s*(up|down)\\b',
    '\\bhow much (up|down)\\b',
    '\\b(up|down) (today|this week|this month|this year)\\b',
    "\\bhow('?s| is| are) \\S+( \\S+)? (doing|trading)\\b",
    '\\$[A-Za-z]{1,5}\\b',
  ].join('|'),
  'i'
);

// Questions about news, recent events or things that change get a web search. Kept narrow on purpose:
// "current" (electric current), "released" (energy released), "score" (z-score) and "today"/"tonight"
// (personal plans: "what should I review tonight?") are left out. The extension's Web button forces a search.
const WEB_RE = /\b(search (the )?(web|internet|online)|look (it |this |that )?up( online)?|google (it|this|that)|latest|news|headlines?|recent(ly)?|currently|nowadays|who (won|is winning)|release date|election|20[2-3]\d)\b/i;

// Questions involving numbers get the exact calculator tool.
const NUMERIC_RE = /\d|\b(calculate|compute|solve|how (much|many|long|far|fast)|percent(age)?|average|mean|median|sum|total|equation|interest|payment|area|volume|perimeter|speed|velocity|acceleration|force|torque|momentum|energy|power|voltage|current|resistance|convert|ratio|probability|derivative|integral)\b/i;
export function numericIntent(question) {
  return NUMERIC_RE.test(question);
}

export const CALC_TOOL = {
  name: 'calculate',
  description: 'Evaluate a math expression EXACTLY. Use it for every computation instead of mental arithmetic. ' +
    'Supports + - * / ^ (power), parentheses, scientific notation (6.02e23), sqrt, cbrt, abs, exp, ln, log (base 10) or log(x, base), ' +
    'sin/cos/tan (radians; use rad(deg) to convert), asin, acos, atan, round(x, digits), floor, ceil, min, max, pi, e. ' +
    'Write percentages as decimals (8.25% → 0.0825). % means remainder.',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string', description: 'e.g. 18500*(0.069/12)/(1-(1+0.069/12)^-60)' } },
    required: ['expression'],
  },
};

export function liveIntent(question) {
  if (WEATHER_RE.test(question)) return 'weather';
  if (MARKET_RE.test(question)) return 'market';
  // The trading bot's VERDICT prompts never trigger a web search (keeps its answers as they were).
  if (WEB_RE.test(question) && !/\bVERDICT\b/.test(question)) return 'web';
  return null;
}

export const TOOL_DEFS = [
  {
    name: 'get_weather',
    description: 'Current weather and a 3-day forecast. Use for any question about weather, temperature, rain or wind.',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string', description: 'City name, e.g. "Berlin" or "Austin, Texas". Leave empty for the user\'s current location.' },
      },
      required: [],
    },
  },
  {
    name: 'get_stock_quote',
    description: 'Latest price and change for a stock, ETF or index. Use for questions about a company\'s share price or how much it is up or down.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol such as NVDA, AAPL, SPY, ^GSPC. Correct misspellings of company names to the right ticker.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'web_search',
    description: 'Search the live web. Use for news, recent events, sports results, new products, people in the news, or anything that may have changed since your training. Not for weather or stock prices (use those tools).',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'A short search query, e.g. "who won the 2026 World Cup final".' } },
      required: ['query'],
    },
  },
];

// ---------- web search ----------
const stripTags = (t) => String(t || '').replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
async function fetchJson(url, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`${new URL(url).hostname} returned HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}
export function webProvider(env = {}) {
  return env.TAVILY_API_KEY ? 'tavily' : env.BRAVE_API_KEY ? 'brave' : 'wikipedia';
}
export async function webSearch(query, env = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!q) throw new Error('empty search query');
  const provider = webProvider(env);
  let source, results;
  if (provider === 'tavily') {
    const d = await fetchJson('https://api.tavily.com/search', {
      method: 'POST', headers: { Authorization: `Bearer ${env.TAVILY_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, max_results: 5, search_depth: 'basic', topic: 'general' }),
    });
    source = 'Tavily web search';
    results = (d.results || []).map((r) => ({ title: r.title, url: r.url, snippet: r.content, ...(r.published_date ? { published: r.published_date } : {}) }));
  } else if (provider === 'brave') {
    const d = await fetchJson(`https://api.search.brave.com/res/v1/web/search?count=5&q=${encodeURIComponent(q)}`, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': env.BRAVE_API_KEY },
    });
    source = 'Brave Search';
    results = ((d.web && d.web.results) || []).map((r) => ({ title: r.title, url: r.url, snippet: r.description, ...(r.age ? { published: r.age } : {}) }));
  } else {
    // No search key set: Wikipedia only (good for people, places and topics, not breaking news).
    const d = await fetchJson(`https://en.wikipedia.org/w/rest.php/v1/search/page?limit=4&q=${encodeURIComponent(q)}`);
    source = 'Wikipedia';
    results = (d.pages || []).map((p) => ({ title: p.title, url: `https://en.wikipedia.org/wiki/${encodeURIComponent(p.key)}`, snippet: [p.description, stripTags(p.excerpt)].filter(Boolean).join(': ') }));
  }
  results = results
    .filter((r) => r && typeof r.url === 'string' && /^https:\/\//.test(r.url))
    .slice(0, 5)
    .map((r) => ({ ...r, title: stripTags(r.title).slice(0, 200), snippet: stripTags(r.snippet).slice(0, 600) }));
  if (!results.length) return { error: `no web results for "${q}"`, source, query: q };
  return { source, source_url: results[0].url, query: q, as_of: new Date().toISOString(), results };
}

async function getJson(url, cacheTtl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: UA, signal: ctrl.signal, cf: { cacheTtl, cacheEverything: true } });
    if (!res.ok) throw new Error(`${new URL(url).hostname} returned HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const WMO = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'heavy freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'heavy freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers',
  82: 'violent showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'severe thunderstorm with hail',
};

// `where` = optional { latitude, longitude, city, country } from request.cf (caller's approximate location).
export async function getWeather(location, where = null) {
  let place;
  const name = String(location || '').trim();
  if (name) {
    const g = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name.split(',')[0])}&count=5&language=en`, 86400);
    const hits = g.results || [];
    const hint = name.split(',').slice(1).join(' ').trim().toLowerCase();
    const hit = (hint && hits.find((h) => [h.admin1, h.country, h.country_code].some((x) => x && x.toLowerCase().includes(hint)))) || hits[0];
    if (!hit) return { error: `No place called "${name}" was found.` };
    place = { name: [hit.name, hit.admin1, hit.country].filter(Boolean).join(', '), latitude: hit.latitude, longitude: hit.longitude };
  } else if (where && where.latitude && where.longitude) {
    place = { name: [where.city, where.country].filter(Boolean).join(', ') || 'your area', latitude: where.latitude, longitude: where.longitude, approximate: true };
  } else {
    return { error: 'No location given and the user\'s location is unknown. Ask which city.' };
  }
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3';
  const w = await getJson(url, 600);
  const c = w.current || {};
  const d = w.daily || {};
  return {
    source: 'Open-Meteo',
    source_url: `https://open-meteo.com/en/docs#latitude=${place.latitude}&longitude=${place.longitude}`,
    place: place.name,
    location_is_approximate: Boolean(place.approximate),
    local_time: c.time,
    current: {
      condition: WMO[c.weather_code] || `code ${c.weather_code}`,
      temperature_c: c.temperature_2m,
      feels_like_c: c.apparent_temperature,
      humidity_pct: c.relative_humidity_2m,
      precipitation_mm: c.precipitation,
      wind_kmh: c.wind_speed_10m,
    },
    forecast: (d.time || []).map((day, i) => ({
      date: day,
      condition: WMO[d.weather_code[i]] || `code ${d.weather_code[i]}`,
      high_c: d.temperature_2m_max[i],
      low_c: d.temperature_2m_min[i],
      rain_chance_pct: d.precipitation_probability_max[i],
    })),
  };
}

async function resolveSymbol(input) {
  const raw = String(input || '').trim().replace(/^\$/, '');
  if (!raw) return null;
  if (/^[\^A-Za-z][A-Za-z0-9.=^-]{0,9}$/.test(raw) && raw === raw.toUpperCase()) return raw;
  const s = await getJson(`https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(raw)}&quotesCount=5&newsCount=0`, 86400);
  const q = (s.quotes || []).find((x) => ['EQUITY', 'ETF', 'INDEX', 'MUTUALFUND', 'CRYPTOCURRENCY'].includes(x.quoteType));
  return q ? q.symbol : raw.toUpperCase();
}

export async function getStockQuote(symbolOrName) {
  const symbol = await resolveSymbol(symbolOrName);
  if (!symbol) return { error: 'No stock symbol given.' };
  let chart;
  try {
    chart = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`, 60);
  } catch (err) {
    return { error: `Could not fetch a quote for ${symbol}: ${err.message}` };
  }
  const r = chart && chart.chart && chart.chart.result && chart.chart.result[0];
  if (!r || !r.meta || r.meta.regularMarketPrice == null) return { error: `No quote found for "${symbol}".` };
  const m = r.meta;
  const closes = ((r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || []).filter((x) => x != null);
  const price = m.regularMarketPrice;
  const pct = typeof m.regularMarketChangePercent === 'number'
    ? m.regularMarketChangePercent
    : closes.length >= 2 ? ((price - closes[closes.length - 2]) / closes[closes.length - 2]) * 100 : null;
  const prevClose = pct != null ? price / (1 + pct / 100) : null;
  const round = (x, n = 2) => (x == null ? null : Math.round(x * 10 ** n) / 10 ** n);
  const weekStart = closes.length ? closes[0] : null;
  return {
    source: 'Yahoo Finance (unofficial, may be delayed)',
    source_url: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`,
    symbol: m.symbol || symbol,
    name: m.longName || m.shortName || symbol,
    currency: m.currency,
    exchange: m.fullExchangeName || m.exchangeName,
    price: round(price),
    change: prevClose != null ? round(price - prevClose) : null,
    change_pct: round(pct),
    previous_close: round(prevClose),
    five_day_change_pct: weekStart ? round(((price - weekStart) / weekStart) * 100) : null,
    day_high: round(m.regularMarketDayHigh),
    day_low: round(m.regularMarketDayLow),
    fifty_two_week_high: round(m.fiftyTwoWeekHigh),
    fifty_two_week_low: round(m.fiftyTwoWeekLow),
    as_of: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null,
    market_state: m.marketState || null,
  };
}

// Normalises Workers AI tool calls ({name, arguments} with object or JSON-string args).
const ASK_TOOLS = ['get_weather', 'get_stock_quote', 'web_search', 'calculate'];
export function parseToolCalls(out, allowed = ASK_TOOLS) {
  const calls = (out && (out.tool_calls || out.result?.tool_calls || out.choices?.[0]?.message?.tool_calls || out.result?.choices?.[0]?.message?.tool_calls)) || [];
  return calls
    .map((c) => {
      const fn = c.function || c;
      let args = fn.arguments ?? {};
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
      return { name: fn.name, args: args || {} };
    })
    .filter((c) => allowed.includes(c.name))
    .slice(0, 6);
}

// Some models (Llama 4 Scout above all) sometimes write their tool calls as plain text instead of
// returning structured tool_calls, e.g.
//   [read_current_tab, edit_doc(request="Write about why dogs are the best")]
//   <|python_start|>edit_page(request="…")<|python_end|>
//   {"name": "web_search", "parameters": {"query": "…"}}
//   <function=web_search>{"query": "…"}</function>
// textToolCalls() turns such a reply into real calls. It only fires when the WHOLE reply is tool
// syntax (after trimming fences and python tags), so ordinary answers that mention a function or
// use brackets are left alone. Returns null when the text isn't a tool call.
const IDENT = /[A-Za-z_][A-Za-z0-9_]*/y;
function pyCallList(src, { start = 0, partial = false } = {}) {
  let i = start;
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const value = () => {
    ws();
    const c = src[i];
    if (c === '"' || c === "'") {
      const triple = src.startsWith(c.repeat(3), i);
      const q = triple ? c.repeat(3) : c;
      i += q.length;
      let out = '';
      while (i < src.length && !src.startsWith(q, i)) {
        if (src[i] === '\\' && i + 1 < src.length) {
          const n = src[i + 1];
          out += n === 'n' ? '\n' : n === 't' ? '\t' : n;
          i += 2;
        } else out += src[i++];
      }
      if (i >= src.length) throw new Error('unterminated string');
      i += q.length;
      return out;
    }
    if (c === '{' || c === '[') {
      // JSON-ish object/array literal: find its end by bracket depth, outside strings.
      const start = i; let depth = 0; let str = null;
      for (; i < src.length; i++) {
        const ch = src[i];
        if (str) { if (ch === '\\') i++; else if (ch === str) str = null; continue; }
        if (ch === '"' || ch === "'") str = ch;
        else if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') { depth--; if (!depth) { i++; break; } }
      }
      const raw = src.slice(start, i);
      try { return JSON.parse(raw); } catch { return JSON.parse(raw.replace(/'/g, '"').replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null')); }
    }
    const m = /-?\d+(?:\.\d+)?|true|false|True|False|None|null/y; m.lastIndex = i;
    const r = m.exec(src);
    if (!r) throw new Error('bad value');
    i = m.lastIndex;
    const t = r[0];
    return t === 'true' || t === 'True' ? true : t === 'false' || t === 'False' ? false : t === 'None' || t === 'null' ? null : Number(t);
  };
  const calls = [];
  ws();
  const bracketed = src[i] === '[';
  if (bracketed) i++;
  for (;;) {
    ws();
    IDENT.lastIndex = i;
    const id = IDENT.exec(src);
    if (!id) throw new Error('expected a tool name');
    i = IDENT.lastIndex;
    const args = {};
    ws();
    if (src[i] === '(') {
      i++; ws();
      let positional = 0;
      while (src[i] !== ')') {
        IDENT.lastIndex = i;
        const k = IDENT.exec(src);
        let key;
        if (k && /^\s*[=:]/.test(src.slice(IDENT.lastIndex, IDENT.lastIndex + 3))) {
          key = k[0]; i = IDENT.lastIndex; ws(); i++; // skip = or :
        } else key = `_${positional++}`;
        args[key] = value();
        ws();
        if (src[i] === ',') { i++; ws(); continue; }
        if (src[i] !== ')') throw new Error('expected )');
      }
      i++;
    }
    calls.push({ name: id[0], args });
    ws();
    if (src[i] === ',' || src[i] === ';') {
      i++; ws();
      if (src[i] === ']' || i >= src.length) break; // trailing comma: [a(x=1),]
      continue;
    }
    break;
  }
  ws();
  if (bracketed) { if (src[i] !== ']') throw new Error('expected ]'); i++; ws(); }
  if (partial) return { calls, end: i };
  if (i !== src.length) throw new Error('trailing text');
  return calls;
}
// Tool calls with prose around them: "First, I'll search for the Doc: [search_docs(query="…"),]".
// Looser than a whole-reply call, so every name must be a tool actually offered, and the call must
// be a bracketed list, a python-tag block, or name(…) with parentheses.
function proseCalls(t, allowed) {
  const names = allowed.map((n) => n.replace(/[^A-Za-z0-9_]/g, '')).filter(Boolean);
  if (!names.length) return null;
  const re = new RegExp(`\\[\\s*(?:${names.join('|')})\\s*(?:\\(|,|\\])|\\b(?:${names.join('|')})\\s*\\(`, 'g');
  for (const m of t.matchAll(re)) {
    try {
      const { calls } = pyCallList(t, { start: m.index, partial: true });
      if (calls.length && calls.every((c) => allowed.includes(c.name) || (c.name === 'edit_doc' && allowed.includes('edit_page')))) return calls;
    } catch { /* not a call here; keep looking */ }
  }
  return null;
}
function jsonCalls(src) {
  let v;
  try { v = JSON.parse(src); } catch { return null; }
  const list = Array.isArray(v) ? v : [v];
  if (!list.length || !list.every((c) => c && typeof c === 'object' && typeof (c.name || c.function?.name) === 'string')) return null;
  return list.map((c) => {
    const fn = c.function && typeof c.function === 'object' ? c.function : c;
    let args = fn.parameters ?? fn.arguments ?? fn.args ?? {};
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
    return { name: fn.name, args: args && typeof args === 'object' ? args : {} };
  });
}
export function textToolCalls(text, allowed) {
  let t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!t || t.length > 20000) return null;
  t = t.replace(/^```[a-z]*\s*\n?([\s\S]*?)\n?```$/i, '$1').trim();
  t = t.replace(/<\|python_start\|>|<\|python_end\|>|<\|eom\|>|<\|eot_id\|>|<\|eot\|>|<\|python_tag\|>/g, '').trim();
  t = t.replace(/^<tool_call>\s*([\s\S]*?)\s*<\/tool_call>$/i, '$1').trim();
  let calls = null;
  const fnTags = [...t.matchAll(/<function=([A-Za-z_][\w]*)>\s*([\s\S]*?)\s*<\/function>/g)];
  if (fnTags.length && !t.replace(/<function=[A-Za-z_][\w]*>[\s\S]*?<\/function>/g, '').trim()) {
    calls = fnTags.map((m) => { let a = {}; try { a = JSON.parse(m[2] || '{}'); } catch { /* bad args */ } return { name: m[1], args: a && typeof a === 'object' ? a : {} }; });
  } else if (t[0] === '{' || (t[0] === '[' && /^\[\s*\{/.test(t))) {
    calls = jsonCalls(t);
  } else if (/^\[?\s*[A-Za-z_]\w*\s*(?:\(|,|\]|$)/.test(t)) {
    try { calls = pyCallList(t); } catch { calls = null; }
    // A bare word like "Hello" or "[Yes]" is an answer, not a call: every name must be a known tool.
    if (calls && !calls.every((c) => KNOWN_TOOL_NAME.test(c.name))) calls = null;
  }
  if (!calls || !calls.length) calls = proseCalls(t, allowed);
  if (!calls || !calls.length) return null;
  const fixed = calls.map((c) => normalizeCall(c, allowed)).filter(Boolean);
  // It was clearly tool syntax: return [] (not null) if none were usable, so it isn't shown as an answer.
  return fixed.filter((c) => allowed.includes(c.name)).slice(0, 6);
}
// Tool names look like snake_case identifiers; plain words ("Yes", "Done") are not calls.
const KNOWN_TOOL_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
// Repair the common slips: positional args, and edit_doc called with a free-text "request"
// (the edit_page signature) instead of mode + text.
const FIRST_ARG = { web_search: 'query', get_weather: 'location', get_stock_quote: 'symbol', calculate: 'expression', edit_page: 'request', search_docs: 'query', read_doc: 'doc_id', save_memory: 'text' };
export function normalizeCall(c, allowed) {
  const args = { ...c.args };
  if ('_0' in args) {
    if (FIRST_ARG[c.name] && !(FIRST_ARG[c.name] in args)) args[FIRST_ARG[c.name]] = args._0;
    for (const k of Object.keys(args)) if (/^_\d+$/.test(k)) delete args[k];
  }
  if (c.name === 'edit_doc' && !args.text && (args.request || args.instruction) && allowed.includes('edit_page')) {
    return { name: 'edit_page', args: { request: String(args.request || args.instruction) } };
  }
  if (c.name === 'edit_doc' && args.text && !args.mode) args.mode = args.find ? 'replace_text' : 'append'; // no mode: add it at the end
  if (c.name === 'edit_page' && !args.request && (args.instruction || args.text)) {
    return { name: 'edit_page', args: { request: String(args.instruction || args.text) } };
  }
  return { name: c.name, args };
}

export async function runTool(call, where, env = {}) {
  try {
    if (call.name === 'web_search') return await webSearch(call.args.query ?? call.args.q, env);
    if (call.name === 'get_weather') return await getWeather(call.args.location, where);
    if (call.name === 'get_stock_quote') return await getStockQuote(call.args.symbol || call.args.ticker || call.args.company);
    if (call.name === 'calculate') return evaluate(call.args.expression ?? call.args.expr ?? '');
  } catch (err) {
    return { error: `${call.name} failed: ${err.message}` };
  }
  return { error: `unknown tool ${call.name}` };
}
