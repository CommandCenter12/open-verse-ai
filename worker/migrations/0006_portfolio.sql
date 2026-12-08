-- Private portfolio snapshots pushed by the trading bot (POST /v1/portfolio).
-- Read only with an owner key (GET /v1/portfolio, and the extension's get_portfolio_status tool).
CREATE TABLE IF NOT EXISTS portfolio_snapshots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  data       TEXT    NOT NULL,   -- validated JSON snapshot (see src/portfolio.js)
  as_of      TEXT    NOT NULL,   -- when the bot took it
  created_at TEXT    NOT NULL    -- when the Worker received it
);
CREATE INDEX IF NOT EXISTS portfolio_snapshots_id ON portfolio_snapshots(id);
