#!/usr/bin/env node
// Pushes a private portfolio snapshot from the trading bot to Open Verse Ai (POST /v1/portfolio),
// so the extension agent's get_portfolio_status can answer "how much money did I make?".
// The Worker runs on Cloudflare and can't reach the Mac mini, so the bot pushes instead.
//
//   node scripts/push-portfolio.mjs snapshot.json        (or pipe the JSON on stdin)
//
// Env: OVA_API_KEY = the trading bot's API key (its hash must be in the PRIORITY_KEY_HASHES secret)
//      OVA_API_BASE = optional, defaults to the live Worker.
// The key is never printed. Snapshot fields (all optional except what you have):
// { as_of, mode: "paper", equity, cash, starting_equity, pnl_today, pnl_today_pct, realized_pnl,
//   unrealized_pnl, total_pnl, total_return_pct, est_daily_pnl,
//   positions: [{ symbol, side, bucket, qty, avg_price, price, market_value, unrealized_pnl, unrealized_pnl_pct }],
//   votes: [{ at, symbol, action, result, votes: [{ investor, vote, reason }] }],
//   experiment: { start_date, end_date, days_left } }
import { readFileSync } from 'node:fs';

const base = (process.env.OVA_API_BASE || 'https://open-verse-ai.boukeilehm.workers.dev').replace(/\/+$/, '');
const key = process.env.OVA_API_KEY;
if (!key) { console.error('Set OVA_API_KEY (the trading bot key).'); process.exit(2); }
const raw = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : readFileSync(0, 'utf8');
let snap;
try { snap = JSON.parse(raw); } catch { console.error('The snapshot is not valid JSON.'); process.exit(2); }
const r = await fetch(base + '/v1/portfolio', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(snap) });
const d = await r.json().catch(() => ({}));
if (!r.ok) { console.error(`Push failed (HTTP ${r.status}): ${(d.error && d.error.message) || 'no details'}`); process.exit(1); }
console.log(`Pushed snapshot ${d.id} (as of ${d.as_of}).`);
