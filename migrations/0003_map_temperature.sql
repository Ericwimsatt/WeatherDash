CREATE TABLE map_temperature_pack (
  tile TEXT PRIMARY KEY,
  saved_at INTEGER NOT NULL,
  payload TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX map_temperature_pack_age ON map_temperature_pack(saved_at);

CREATE TABLE map_temperature_claim (
  tile TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  retry_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX map_temperature_claim_age ON map_temperature_claim(retry_at);

CREATE TABLE map_temperature_budget (
  scope TEXT NOT NULL,
  period INTEGER NOT NULL,
  units INTEGER NOT NULL,
  PRIMARY KEY (scope, period)
) WITHOUT ROWID;

CREATE INDEX map_temperature_budget_age ON map_temperature_budget(period);

CREATE TABLE map_temperature_backoff (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  retry_at INTEGER NOT NULL
);
