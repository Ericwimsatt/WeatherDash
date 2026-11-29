-- One rolling cooldown and one outstanding client claim per configured region.
CREATE TABLE weather_refresh (
  region TEXT PRIMARY KEY,
  attempted_at INTEGER NOT NULL,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  open_meteo_retry_at INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER
);

-- Replacing one location's current data costs one D1 row write.
CREATE TABLE weather_current (
  latitude_e6 INTEGER NOT NULL,
  longitude_e6 INTEGER NOT NULL,
  refresh_started_at INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  PRIMARY KEY(latitude_e6, longitude_e6)
);

CREATE TABLE weather_grid (
  region TEXT NOT NULL,
  grid_version INTEGER NOT NULL,
  date_pst TEXT NOT NULL,
  refresh_started_at INTEGER NOT NULL,
  provider TEXT NOT NULL DEFAULT 'open_meteo' CHECK(provider = 'open_meteo'),
  data_kind TEXT NOT NULL DEFAULT 'forecast' CHECK(data_kind = 'forecast'),
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  PRIMARY KEY(region, grid_version, date_pst)
);
