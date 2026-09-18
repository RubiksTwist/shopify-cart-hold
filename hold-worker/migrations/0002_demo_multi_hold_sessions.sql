-- The interactive demo can reserve more than one seeded product in one browser.
DROP INDEX IF EXISTS one_live_hold_per_session;

CREATE UNIQUE INDEX IF NOT EXISTS one_live_hold_per_variant_session
  ON holds(session_hash, variant_id)
  WHERE status IN ('creating', 'active', 'release_requested');
