-- Retain reservation history for analysis without deleting lifecycle records.
-- `archived_at` means a terminal hold is no longer operational, not that its
-- data has been removed. Shopify references and event history stay available.
ALTER TABLE holds ADD COLUMN archived_at TEXT;

-- Keeps the recurring archival query focused on terminal rows not yet marked.
CREATE INDEX IF NOT EXISTS unarchived_terminal_holds_by_status
  ON holds(status, archived_at, released_at, completed_at, created_at)
  WHERE archived_at IS NULL;
