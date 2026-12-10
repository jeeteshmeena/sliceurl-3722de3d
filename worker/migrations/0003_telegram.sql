-- Telegram bot: link a Telegram user to a SliceURL account, keep a small
-- conversation state, and one-time "Open dashboard" login links.

CREATE TABLE telegram_users (
  telegram_id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username TEXT,
  first_name TEXT,
  language TEXT,
  state TEXT,                                  -- JSON: what the bot is waiting for
  auto_account INTEGER NOT NULL DEFAULT 1,     -- 1 = account the bot created itself
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_telegram_users_user ON telegram_users(user_id);

CREATE TABLE login_links (
  token_hash TEXT PRIMARY KEY,                 -- sha256 of the one-time token
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_path TEXT NOT NULL DEFAULT '/dashboard',
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- links the bot / API list most often
CREATE INDEX IF NOT EXISTS idx_links_user_url ON links(user_id, original_url);
CREATE INDEX IF NOT EXISTS idx_slicebox_user ON slicebox_files(user_id, created_at DESC);
