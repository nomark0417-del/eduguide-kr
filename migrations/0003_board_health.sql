CREATE TABLE IF NOT EXISTS board_health (
  board_url TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL,
  board_name TEXT NOT NULL,
  last_checked_at TEXT,
  last_ok_at TEXT,
  last_item_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  consecutive_zero_items INTEGER NOT NULL DEFAULT 0,
  last_top_post_url TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_health_agency_checked
  ON board_health (agency_id, last_checked_at ASC);

