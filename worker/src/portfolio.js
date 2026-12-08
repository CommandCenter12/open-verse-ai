// Private portfolio snapshots from the trading bot.
// The Worker runs on Cloudflare and can't reach the Mac mini, so the bot PUSHES a snapshot after
// each scan (POST /v1/portfolio, owner key or a priority key such as the trading bot's). Only an
// owner key can read it back (GET /v1/portfolio and the extension agent's get_portfolio_status).
// Nothing here is ever public: it is not in status.json, the site or the knowledge index.
import { HttpError } from './http.js';

export const PORTFOLIO_BODY_BYTES = 64 * 1024;
const KEEP_SNAPSHOTS = 500;
const STALE_HOURS = 30;
const MAX_POSITIONS = 100, MAX_VOTES = 30, MAX_VOTERS = 5;

const bad = (msg) => new HttpError(400, 'invalid_snapshot', msg);
const num = (v, name, { required = false } = {}) => {
  if (v === undefined || v === null) { if (required) throw bad(`"${name}" is required.`); return null; }
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw bad(`"${name}" must be a number.`);
  return Math.round(n * 10000) / 10000;
};
const str = (v, max = 80) => (v === undefined || v === null ? null : String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) || null);
const date = (v, name) => {
  if (v === undefined || v === null) return null;
  const t = Date.parse(String(v));
  if (!Number.isFinite(t)) throw bad(`"${name}" must be a date.`);
  return new Date(t).toISOString();
};
const day = (v, name) => { const d = date(v, name); return d && d.slice(0, 10); };

// Keeps only the known fields, with the right types and sizes.
export function validateSnapshot(body) {
  if (!body || typeof body !== 'object') throw bad('Send a JSON object.');
  const asOf = date(body.as_of, 'as_of') || new Date().toISOString();
  if (Date.parse(asOf) > Date.now() + 10 * 60 * 1000) throw bad('"as_of" is in the future.');
  const positions = body.positions === undefined ? [] : body.positions;
  if (!Array.isArray(positions)) throw bad('"positions" must be a list.');
  if (positions.length > MAX_POSITIONS) throw bad(`At most ${MAX_POSITIONS} positions.`);
  const votes = body.votes === undefined ? [] : body.votes;
  if (!Array.isArray(votes)) throw bad('"votes" must be a list.');
  const exp = body.experiment && typeof body.experiment === 'object' ? body.experiment : {};
  return {
    as_of: asOf,
    mode: str(body.mode, 20) || 'paper',
    currency: str(body.currency, 5) || 'USD',
    equity: num(body.equity, 'equity'),
    cash: num(body.cash, 'cash'),
    starting_equity: num(body.starting_equity, 'starting_equity'),
    pnl_today: num(body.pnl_today, 'pnl_today'),
    pnl_today_pct: num(body.pnl_today_pct, 'pnl_today_pct'),
    realized_pnl: num(body.realized_pnl, 'realized_pnl'),
    unrealized_pnl: num(body.unrealized_pnl, 'unrealized_pnl'),
    total_pnl: num(body.total_pnl, 'total_pnl'),
    total_return_pct: num(body.total_return_pct, 'total_return_pct'),
    est_daily_pnl: num(body.est_daily_pnl, 'est_daily_pnl'),
    positions: positions.map((p, i) => {
      if (!p || typeof p !== 'object') throw bad(`positions[${i}] must be an object.`);
      const symbol = str(p.symbol, 15);
      if (!symbol) throw bad(`positions[${i}].symbol is required.`);
      return {
        symbol, side: str(p.side, 10), bucket: str(p.bucket, 40),
        qty: num(p.qty, `positions[${i}].qty`), avg_price: num(p.avg_price, `positions[${i}].avg_price`),
        price: num(p.price, `positions[${i}].price`), market_value: num(p.market_value, `positions[${i}].market_value`),
        unrealized_pnl: num(p.unrealized_pnl, `positions[${i}].unrealized_pnl`), unrealized_pnl_pct: num(p.unrealized_pnl_pct, `positions[${i}].unrealized_pnl_pct`),
      };
    }),
    votes: votes.slice(-MAX_VOTES).map((v, i) => {
      if (!v || typeof v !== 'object') throw bad(`votes[${i}] must be an object.`);
      const voters = Array.isArray(v.votes) ? v.votes.slice(0, MAX_VOTERS) : [];
      return {
        at: date(v.at, `votes[${i}].at`), symbol: str(v.symbol, 15), action: str(v.action, 20), result: str(v.result, 20),
        votes: voters.map((x) => ({ investor: str(x && x.investor, 40), vote: str(x && x.vote, 20), reason: str(x && x.reason, 240) })),
      };
    }),
    experiment: {
      start_date: day(exp.start_date, 'experiment.start_date'),
      end_date: day(exp.end_date, 'experiment.end_date'),
      days_left: num(exp.days_left, 'experiment.days_left'),
    },
  };
}

export async function saveSnapshot(db, snap) {
  const row = await db.prepare('INSERT INTO portfolio_snapshots (data, as_of, created_at) VALUES (?, ?, ?) RETURNING id')
    .bind(JSON.stringify(snap), snap.as_of, new Date().toISOString()).first();
  await db.prepare('DELETE FROM portfolio_snapshots WHERE id NOT IN (SELECT id FROM portfolio_snapshots ORDER BY id DESC LIMIT ?)').bind(KEEP_SNAPSHOTS).run();
  return row.id;
}

// The newest snapshot, with its age, days left worked out from end_date when the bot didn't send it,
// and the change since the first snapshot of today (UTC) when the bot didn't send pnl_today.
export async function latestPortfolio(db, now = new Date()) {
  const row = await db.prepare('SELECT data, created_at FROM portfolio_snapshots ORDER BY id DESC LIMIT 1').first();
  if (!row) {
    return {
      error: 'no_snapshot_yet',
      message: "There is no portfolio data yet: the trading bot hasn't sent a snapshot to Open Verse Ai. Once the bot's push step is installed on the Mac mini (it sends one after each scan), P&L, positions, votes and days left will show here.",
    };
  }
  const s = JSON.parse(row.data);
  const ageH = (now - Date.parse(s.as_of)) / 3600000;
  const out = { ...s, source: 'Trading bot snapshot', received_at: row.created_at, age_minutes: Math.max(0, Math.round(ageH * 60)) };
  if (ageH > STALE_HOURS) out.stale = `This snapshot is ${Math.round(ageH)} hours old; the bot may not be running.`;
  if (out.experiment && out.experiment.days_left === null && out.experiment.end_date) {
    out.experiment.days_left = Math.max(0, Math.ceil((Date.parse(out.experiment.end_date + 'T23:59:59Z') - now) / 86400000));
  }
  if (out.pnl_today === null && s.equity !== null) {
    const first = await db.prepare('SELECT data FROM portfolio_snapshots WHERE as_of >= ? ORDER BY id ASC LIMIT 1').bind(s.as_of.slice(0, 10)).first();
    const open = first && JSON.parse(first.data);
    if (open && open.equity !== null && open.as_of !== s.as_of) {
      out.pnl_today = Math.round((s.equity - open.equity) * 100) / 100;
      if (open.equity) out.pnl_today_pct = Math.round(((s.equity - open.equity) / open.equity) * 10000) / 100;
      out.pnl_today_note = 'Worked out from the first snapshot today (UTC).';
    }
  }
  return out;
}
