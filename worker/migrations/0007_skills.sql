-- Saved skills (owner only): named instructions the owner turns on for a question.
-- Shared by the chat page and the Chrome extension (GET / POST /v1/skills).
CREATE TABLE IF NOT EXISTS skills (
  id           TEXT    PRIMARY KEY,
  name         TEXT    NOT NULL,
  instructions TEXT    NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  position     INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT    NOT NULL
);
