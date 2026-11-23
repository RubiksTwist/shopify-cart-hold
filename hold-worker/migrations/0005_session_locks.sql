-- One row per shopper session while a request is changing that session's shared
-- Draft Order. Shopify replaces a draft's lines on every update, so two requests
-- writing one draft at once can drop a held record. The lease frees a lock whose
-- request was cut off.
CREATE TABLE IF NOT EXISTS session_locks (
  session_hash TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
