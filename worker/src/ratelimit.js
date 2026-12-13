// Fixed-window counters stored in D1. One atomic UPSERT per check.
import { HttpError } from './http.js';

export function intVar(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export async function hit(db, bucket, ttlSeconds, amount = 1) {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const row = await db
    .prepare(
      'INSERT INTO counters (bucket, count, expires_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(bucket) DO UPDATE SET count = count + excluded.count RETURNING count'
    )
    .bind(bucket, amount, expires)
    .first();
  return row.count;
}

// Rolls back a hit that was rejected, so counters reflect accepted calls only.
export async function undo(db, bucket, amount = 1) {
  await db.prepare('UPDATE counters SET count = MAX(0, count - ?) WHERE bucket = ?').bind(amount, bucket).run();
}

// Priority keys (owner keys, plus keys whose SHA-256 hash is listed in the PRIORITY_KEY_HASHES
// secret, e.g. the trading bot) draw general (AI) answers from their own pool, so free public
// keys can't use up the allowance they depend on.
export function isPriority(row, env) {
  if (!row) return false;
  if (row.scope === 'owner') return true;
  const list = String(env.PRIORITY_KEY_HASHES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return Boolean(row.key_hash) && list.includes(String(row.key_hash).toLowerCase());
}

function generalLimits(row, env) {
  return isPriority(row, env)
    ? { pool: 'prio', perKey: intVar(env.GENERAL_PRIORITY_PER_DAY, 400), global: intVar(env.GENERAL_PRIORITY_GLOBAL_PER_DAY, 2000) }
    : { pool: 'all', perKey: intVar(env.GENERAL_PER_DAY, 20), global: intVar(env.GENERAL_GLOBAL_PER_DAY, 300) };
}

// "plus" runs three models and a combine step, so it costs several general answers.
export function generalCost(model, env) {
  return model === 'plus' ? intVar(env.GENERAL_PLUS_COST, 4) : 1;
}

export async function peek(db, bucket) {
  const row = await db.prepare('SELECT count FROM counters WHERE bucket = ?').bind(bucket).first();
  return row ? row.count : 0;
}

export function windows(now = new Date()) {
  const minute = Math.floor(now.getTime() / 60000);
  const day = now.toISOString().slice(0, 10);
  const secsToNextMinute = 60 - now.getUTCSeconds();
  const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  const secsToNextDay = Math.ceil((nextDay - now.getTime()) / 1000);
  return { minute, day, secsToNextMinute, secsToNextDay };
}

// Enforces per-minute rate then per-day quota for one API key hash.
// Increment-then-check keeps it atomic; rejected calls are rolled back.
export async function enforceAsk(db, keyHash, env) {
  const perMin = intVar(env.RATE_PER_MINUTE, 20);
  const perDay = intVar(env.QUOTA_PER_DAY, 500);
  const w = windows();

  const mBucket = `ask:m:${keyHash}:${w.minute}`;
  const dBucket = `ask:d:${keyHash}:${w.day}`;
  const m = await hit(db, mBucket, 120);
  if (m > perMin) {
    await undo(db, mBucket);
    throw new HttpError(429, 'rate_limited', `Limit is ${perMin} requests per minute.`, {
      'Retry-After': String(w.secsToNextMinute),
      'X-RateLimit-Limit': String(perMin),
      'X-RateLimit-Remaining': '0',
    });
  }
  const d = await hit(db, dBucket, 2 * 86400);
  if (d > perDay) {
    await undo(db, dBucket);
    await undo(db, mBucket);
    throw new HttpError(429, 'quota_exceeded', `Daily quota of ${perDay} requests used. Resets at 00:00 UTC.`, {
      'Retry-After': String(w.secsToNextDay),
      'X-RateLimit-Limit': String(perDay),
      'X-RateLimit-Remaining': '0',
    });
  }
  return { 'X-RateLimit-Limit': String(perMin), 'X-RateLimit-Remaining': String(Math.max(0, perMin - m)) };
}

export async function usage(db, row, env) {
  const keyHash = row.key_hash;
  const gl = generalLimits(row, env);
  const w = windows();
  const perMin = intVar(env.RATE_PER_MINUTE, 20);
  const perDay = intVar(env.QUOTA_PER_DAY, 500);
  // Clamp only guards the brief overshoot of concurrent requests before rollback.
  return {
    minute: { used: Math.min(perMin, await peek(db, `ask:m:${keyHash}:${w.minute}`)), limit: perMin },
    day: { used: Math.min(perDay, await peek(db, `ask:d:${keyHash}:${w.day}`)), limit: perDay },
    general_day: {
      used: Math.min(gl.perKey, await peek(db, `gen:d:${keyHash}:${w.day}`)),
      limit: gl.perKey,
    },
  };
}

export async function cleanup(db) {
  await db.prepare('DELETE FROM counters WHERE expires_at < ?').bind(Math.floor(Date.now() / 1000)).run();
}

// General (LLM) answers cost Workers AI usage, so they get their own daily caps:
// per key, and per pool across keys (public keys are free to mint; priority keys have
// their own pool). Never throws; the ask still succeeds.
export async function reserveGeneral(db, row, env, cost = 1) {
  const { pool, perKey, global } = generalLimits(row, env);
  const w = windows();
  const kBucket = `gen:d:${row.key_hash}:${w.day}`;
  const gBucket = `gen:${pool}:${w.day}`;
  const used = await hit(db, kBucket, 2 * 86400, cost);
  if (used > perKey) {
    await undo(db, kBucket, cost);
    return { ok: false, reason: 'general_quota_exceeded' };
  }
  if ((await hit(db, gBucket, 2 * 86400, cost)) > global) {
    await undo(db, gBucket, cost);
    await undo(db, kBucket, cost);
    return { ok: false, reason: 'service_general_quota_exceeded' };
  }
  return { ok: true, used, limit: perKey }; // this key's AI answers today, for the extension's usage line
}

// "about 4 hours" / "about 2 h 15 min" / "about 20 minutes" until 00:00 UTC, when the daily AI
// allowances (Workers AI and our per-key counts) reset.
export function untilReset(now = new Date()) {
  const next = new Date(now); next.setUTCHours(24, 0, 0, 0);
  const mins = Math.max(1, Math.ceil((next - now) / 60000));
  const h = Math.floor(mins / 60), m = mins % 60;
  const text = h === 0 ? `about ${m} minute${m === 1 ? '' : 's'}` : m < 5 ? `about ${h} hour${h === 1 ? '' : 's'}` : `about ${h} h ${m} min`;
  return { at: next.toISOString(), text };
}
export const dailyLimitMessage = (now = new Date()) =>
  `Today's free AI allowance is used up. It resets in ${untilReset(now).text} (00:00 UTC).`;
