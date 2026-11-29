import { z } from "zod";
import {
  ALL_LOCATIONS,
  coordKey,
  regionForLocation,
  stationFor,
  tideStation,
} from "../../src/config.ts";
import {
  tables,
  sourceSchema,
  rowSchemas,
  emptyBundle,
  keyFor,
  mergeBundles,
  type Source,
  type Row,
  type Bundle,
  type Table,
} from "../../shared/model.ts";
import { boundedJson, sameOrigin, weatherJson as json } from "../../shared/request-json.ts";
import { currentWeather, weatherCoverage, weatherInRange, WEATHER_READ_DAYS } from "../../shared/current-weather.ts";
import {
  pstDate,
  pstHour,
  validDate,
  midnight,
  shiftDate,
  DAY,
} from "../../shared/time.ts";
type Env = Partial<CloudflareEnv>;
const coordinateSchema = z.object({
  latitude_e6: z.number().int(),
  longitude_e6: z.number().int(),
}).strict();
const envelopeSchema = z.object({
  location: coordinateSchema,
  sources: z.array(sourceSchema).max(16),
  hourly_weather: z.array(rowSchemas.hourly_weather).max(550),
  hourly_tides: z.array(rowSchemas.hourly_tides).max(550),
  daily_water_temperature: z.array(rowSchemas.daily_water_temperature).max(48),
  daily_sun_times: z.array(rowSchemas.daily_sun_times).max(24),
}).strict();
const known = (lat: number, lon: number) =>
  ALL_LOCATIONS.find((l) => coordKey(l) === `${lat},${lon}`);
function validGridSource(
  source: Source,
  product: "forecast" | "marine",
  location: NonNullable<ReturnType<typeof known>>,
) {
  const parts = source.id.split(":");
  if (
    parts.length !== 4 ||
    parts[0] !== "om" ||
    parts[1] !== product ||
    source.model !== "best_match"
  )
    return false;
  const latitude = Number(parts[2]),
    longitude = Number(parts[3]);
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    source.source_latitude_e6 === Math.round(latitude * 1e6) &&
    source.source_longitude_e6 === Math.round(longitude * 1e6) &&
    Math.abs(latitude - location.lat) < 2 &&
    Math.abs(longitude - location.lon) < 2
  );
}
function eligible(
  source: Source,
  row: Row,
  table: Table,
  location: NonNullable<ReturnType<typeof known>>,
) {
  const kind = "data_kind" in row ? row.data_kind : null;
  if (table === "hourly_weather") {
    if (source.provider === "nws")
      return (
        source.dataset === "station_observations" &&
        source.station_id === stationFor(location) &&
        source.id === `nws:${source.station_id}` &&
        kind === "observation"
      );
    return (
      source.provider === "open_meteo" &&
      source.dataset === "forecast" &&
      validGridSource(source, "forecast", location) &&
      kind === "forecast"
    );
  }
  if (table === "daily_sun_times")
    return (
      source.provider === "open_meteo" &&
      source.dataset === "forecast" &&
      validGridSource(source, "forecast", location)
    );
  if (table === "hourly_tides")
    return (
      source.provider === "noaa" &&
      source.station_id === tideStation(location) &&
      source.id ===
        `noaa:${source.station_id}:${kind === "forecast" ? "predictions" : "water_level"}` &&
      source.dataset === (kind === "forecast" ? "predictions" : "water_level")
    );
  if (source.provider === "open_meteo_marine")
    return (
      source.dataset === "marine" &&
      validGridSource(source, "marine", location) &&
      kind === "forecast"
    );
  return (
    source.provider === "noaa" &&
    source.station_id === tideStation(location) &&
    source.dataset === "water_temperature" &&
    source.id === `noaa:${source.station_id}:water_temperature` &&
    kind === "observation"
  );
}
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  const url = new URL(request.url);
  const lat = Number(url.searchParams.get("lat_e6")),
    lon = Number(url.searchParams.get("lon_e6"));
  const from = url.searchParams.get("from") || "",
    to = url.searchParams.get("to") || "";
  if (
    !url.searchParams.has("lat_e6") ||
    !url.searchParams.has("lon_e6") ||
    !known(lat, lon) ||
    !validDate(from) ||
    !validDate(to) ||
    from > to ||
    Date.parse(midnight(to)) - Date.parse(midnight(from)) > (WEATHER_READ_DAYS - 1) * DAY
  )
    return json(
      { error: `Invalid location or date range (maximum ${WEATHER_READ_DAYS} days)` },
      400,
    );
  try {
    return json(weatherInRange(await readWeather(env.DB, lat, lon, from, to), from, to, Date.now()));
  } catch (error) {
    console.error("Weather DB read failed", error);
    return json({ error: "Weather database temporarily unavailable" }, 503);
  }
};

async function readWeather(db: D1Database, lat: number, lon: number, from: string, to: string) {
  const snapshotQuery = db.prepare(
    "SELECT payload FROM weather_current WHERE latitude_e6=? AND longitude_e6=?",
  ).bind(lat, lon);
  const result = emptyBundle();
  const end = shiftDate(to, 1);
  const queries = tables.map((table) => {
    const hourly = table.startsWith("hourly");
    const time = hourly ? "hour_pst" : "date_pst";
    return db.prepare(
      `SELECT * FROM ${table} WHERE latitude_e6=? AND longitude_e6=? AND ${time}>=? AND ${time}<?`,
    ).bind(lat, lon, hourly ? midnight(from) : from, hourly ? midnight(end) : end);
  });
  const [snapshots, ...responses] = await db.batch<Row | { payload: string }>([snapshotQuery, ...queries]);
  responses.forEach((r, i) => {
    (result[tables[i]] as Row[]) = r.results.map((raw) => {
      const { updated_at_pst, ...row } = raw as Row & { updated_at_pst: string };
      return row;
    });
  });
  const ids = [
    ...new Set(tables.flatMap((t) => result[t].map((r) => r.source_id))),
  ];
  if (ids.length)
    result.sources = (
      await db.prepare(
        `SELECT * FROM data_sources WHERE id IN (${ids.map(() => "?").join(",")})`,
      )
        .bind(...ids)
        .all<Source>()
    ).results;
  const stored = snapshots.results[0];
  if (!stored || !("payload" in stored)) return result;
  const snapshot = JSON.parse(stored.payload) as Bundle;
  for (const table of tables) {
    const savedByKey = new Map(snapshot[table].map(row => [keyFor(table, row), row.source_retrieved_at_pst]));
    (result[table] as Row[]) = result[table].filter(row =>
      row.source_retrieved_at_pst >= (savedByKey.get(keyFor(table, row)) ?? ""),
    );
  }
  return mergeBundles(snapshot, result);
}
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  if (!sameOrigin(request)) return json({ error: "Cross-origin writes are not allowed" }, 403);
  const token = request.headers.get("X-Weather-Refresh");
  if (!token) return json({ error: "Weather refresh claim required" }, 409);
  const body = await boundedJson(request, 384 * 1024);
  if (body instanceof Response) return body;
  const parsed = envelopeSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Invalid weather data" }, 400);
  const { location: coordinates, ...fresh } = parsed.data;
  const location = known(
    coordinates.latitude_e6,
    coordinates.longitude_e6,
  );
  if (!location) return json({ error: "Unknown location" }, 400);
  const sourceMap = new Map(fresh.sources.map((s) => [s.id, s]));
  if (sourceMap.size !== fresh.sources.length)
    return json({ error: "Duplicate source IDs" }, 400);
  const usedSources = new Set(tables.flatMap((table) => fresh[table].map((row) => row.source_id)));
  if (fresh.sources.some((source) => !usedSources.has(source.id)))
    return json({ error: "Unused source records are not accepted" }, 400);
  const now = Date.now();
  const coverage = weatherCoverage(now);
  for (const table of tables) for (const row of fresh[table]) {
    const source = sourceMap.get(row.source_id);
    const date = "hour_pst" in row ? row.hour_pst.slice(0, 10) : row.date_pst;
    if (
      row.latitude_e6 !== coordinates.latitude_e6 ||
      row.longitude_e6 !== coordinates.longitude_e6 ||
      !source ||
      !eligible(source, row, table, location) ||
      date < coverage.from || date > coverage.to ||
      Date.parse(row.source_retrieved_at_pst) > now + 5 * 60_000 ||
      ("source_issued_at_pst" in row &&
        row.source_issued_at_pst &&
        Date.parse(row.source_issued_at_pst) > now + 5 * 60_000)
    )
      return json({ error: "Unsupported source, location, or time" }, 400);
    if (
      "data_kind" in row &&
      row.data_kind === "observation" &&
      (("hour_pst" in row && Date.parse(row.hour_pst) > now) ||
        ("date_pst" in row && row.date_pst > pstDate(now)) ||
        ("observed_at_pst" in row &&
          row.observed_at_pst &&
          Date.parse(row.observed_at_pst) > now) ||
        ("rainfall_end_pst" in row &&
          row.rainfall_end_pst &&
          Date.parse(row.rainfall_end_pst) > now))
    )
      return json({ error: "Observations cannot be in the future" }, 400);
    if (
      table === "hourly_weather" &&
      "rainfall_in" in row &&
      row.rainfall_in != null &&
      row.rainfall_start_pst &&
      pstHour(row.rainfall_start_pst) !== (row as { hour_pst: string }).hour_pst
    )
      return json(
        { error: "Rain interval does not match its hourly bucket" },
        400,
      );
  }
  const { latitude_e6: lat, longitude_e6: lon } = coordinates;
  const region = regionForLocation(location);
  try {
    const active = await env.DB.prepare(
      `SELECT 1 AS active FROM weather_refresh
       WHERE region=? AND token=? AND completed_at IS NULL AND expires_at>?`,
    ).bind(region, token, now).first<number>("active");
    if (active === null) return json({ error: "Weather refresh claim expired" }, 409);
    const saved = await readWeather(env.DB, lat, lon, coverage.from, coverage.to);
    const payload = JSON.stringify(currentWeather(saved, fresh, now, coverage));
    const result = await env.DB.prepare(
      `INSERT INTO weather_current(latitude_e6,longitude_e6,refresh_started_at,payload)
       SELECT ?,?,attempted_at,? FROM weather_refresh
       WHERE region=? AND token=? AND completed_at IS NULL AND expires_at>?
       ON CONFLICT(latitude_e6,longitude_e6) DO UPDATE SET
       refresh_started_at=excluded.refresh_started_at,payload=excluded.payload
       WHERE excluded.refresh_started_at > weather_current.refresh_started_at`,
    ).bind(lat, lon, payload, region, token, Date.now()).run();
    if (!result.meta.changes) return json({ error: "Weather refresh claim already used or expired" }, 409);
    return json({ saved: true });
  } catch (error) {
    console.error("Weather DB write failed", error);
    return json({ error: "Weather data could not be saved" }, 503);
  }
};
