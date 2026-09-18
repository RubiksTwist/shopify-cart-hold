CREATE TABLE IF NOT EXISTS holds (
  id TEXT PRIMARY KEY,
  shop_domain TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  draft_order_id TEXT,
  draft_order_name TEXT,
  invoice_url TEXT,
  session_hash TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('creating', 'active', 'release_requested', 'released', 'expired', 'completed', 'failed')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  released_at TEXT,
  completed_at TEXT,
  last_reconciled_at TEXT,
  last_error TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS one_live_hold_per_session
  ON holds(session_hash)
  WHERE status IN ('creating', 'active', 'release_requested');

CREATE INDEX IF NOT EXISTS active_holds_by_expiry
  ON holds(status, expires_at);

CREATE TABLE IF NOT EXISTS hold_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hold_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  details TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (hold_id) REFERENCES holds(id)
);

CREATE INDEX IF NOT EXISTS hold_events_by_hold
  ON hold_events(hold_id, created_at);
