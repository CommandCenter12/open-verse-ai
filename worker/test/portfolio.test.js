import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1 } from './helpers/d1.mjs';
import worker from '../src/index.js';
import { generateKey, sha256Hex } from '../src/keys.js';
import { validateSnapshot, latestPortfolio, saveSnapshot } from '../src/portfolio.js';

function setup(envExtra = {}) {
  const DB = d1();
  const env = { DB, IP_SALT: 't', REPO_URL: 'x', ALLOWED_ORIGINS: '', ...envExtra };
  const call = async (key, body, method = 'POST') => {
    const init = { method, headers: { Authorization: `Bearer ${key}` } };
    if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await worker.fetch(new Request('http://api.test/v1/portfolio', init), env, { waitUntil: () => {} });
    return { status: res.status, body: await res.json() };
  };
  return { DB, env, call };
}
async function key(DB, scope) {
  const k = generateKey();
  const hash = await sha256Hex(k);
  DB.raw.prepare('INSERT INTO api_keys (key_hash, prefix, created_at, scope) VALUES (?, ?, ?, ?)').run(hash, k.slice(0, 12), new Date().toISOString(), scope);
  return { k, hash };
}

test('snapshots keep only known, typed fields', () => {
  const s = validateSnapshot({ equity: '10500.5', pnl_today: -12.3, secret_note: 'x', positions: [{ symbol: 'NVDA', qty: 2, extra: 1 }],
    votes: [{ symbol: 'NVDA', action: 'buy', result: 'approved', votes: [{ investor: 'Value', vote: 'yes', reason: 'cheap' }] }],
    experiment: { end_date: '2027-01-31' } });
  assert.equal(s.equity, 10500.5);
  assert.equal(s.secret_note, undefined);
  assert.deepEqual(Object.keys(s.positions[0]).includes('extra'), false);
  assert.equal(s.experiment.end_date, '2027-01-31');
  assert.throws(() => validateSnapshot({ equity: 'lots' }), { code: 'invalid_snapshot' });
  assert.throws(() => validateSnapshot({ positions: [{ qty: 1 }] }), { code: 'invalid_snapshot' });
  assert.throws(() => validateSnapshot({ as_of: '2999-01-01' }), { code: 'invalid_snapshot' });
});

test('the bot (priority key) can push; only owner keys can read; public keys can do neither', async () => {
  const s0 = setup();
  const bot = await key(s0.DB, 'public');
  const pub = await key(s0.DB, 'public');
  const owner = await key(s0.DB, 'owner');
  s0.env.PRIORITY_KEY_HASHES = bot.hash;
  assert.equal((await s0.call(pub.k, { equity: 1 })).status, 403);
  assert.equal((await s0.call(bot.k, { equity: 10000, pnl_today: 25 })).status, 201);
  assert.equal((await s0.call(bot.k, undefined, 'GET')).status, 403);
  const r = await s0.call(owner.k, undefined, 'GET');
  assert.equal(r.status, 200);
  assert.equal(r.body.pnl_today, 25);
  assert.equal(r.body.source, 'Trading bot snapshot');
});

test('latest snapshot: days left from end_date, today\'s P&L from the first snapshot, stale flag', async () => {
  const DB = d1();
  const now = new Date('2026-12-07T20:00:00Z');
  const none = await latestPortfolio(DB, now);
  assert.equal(none.error, 'no_snapshot_yet');
  assert.match(none.message, /hasn't sent a snapshot/);
  await saveSnapshot(DB, validateSnapshot({ as_of: '2026-12-07T14:30:00Z', equity: 10000 }));
  await saveSnapshot(DB, validateSnapshot({ as_of: '2026-12-07T19:30:00Z', equity: 10150, experiment: { end_date: '2026-12-10' } }));
  const p = await latestPortfolio(DB, now);
  assert.equal(p.pnl_today, 150);
  assert.equal(p.pnl_today_pct, 1.5);
  assert.equal(p.experiment.days_left, 4);
  assert.equal(p.stale, undefined);
  const later = await latestPortfolio(DB, new Date('2026-12-09T20:00:00Z'));
  assert.match(later.stale, /hours old/);
});
