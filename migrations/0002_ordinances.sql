CREATE TABLE IF NOT EXISTS ordinances (
  id TEXT PRIMARY KEY,
  agency_id TEXT NOT NULL,
  agency_name TEXT NOT NULL,
  title TEXT NOT NULL,
  ordinance_kind TEXT NOT NULL,
  promulgation_date TEXT NOT NULL,
  revision_type TEXT NOT NULL,
  mst_id TEXT NOT NULL,
  law_go_kr_url TEXT NOT NULL,
  elis_url TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ordinances_agency_date
  ON ordinances (agency_id, promulgation_date DESC);

CREATE INDEX IF NOT EXISTS idx_ordinances_kind_date
  ON ordinances (ordinance_kind, promulgation_date DESC);
