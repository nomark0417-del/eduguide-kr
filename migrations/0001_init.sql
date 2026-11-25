CREATE TABLE IF NOT EXISTS guidelines (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL,
  category TEXT NOT NULL,
  year INTEGER NOT NULL,
  status TEXT NOT NULL,
  sha256_short TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  doc_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guidelines_agency_cat_year
  ON guidelines (agency_id, category, year DESC);

CREATE INDEX IF NOT EXISTS idx_guidelines_status
  ON guidelines (status);

CREATE TABLE IF NOT EXISTS crawl_batches (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  summary_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS law_cache (
  cache_key TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
