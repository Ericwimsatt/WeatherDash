import { CALIFORNIA_TEMPERATURE_BOUNDS, MAP_WEATHER_VERSION, TEMPERATURE_FORECAST_DAYS, WARM_TEMPERATURE_ZOOM, temperatureTiles,
  tileKey, type TemperaturePack, type TemperaturePoint, type TemperatureTile } from "../shared/map-temperature.ts";
import { DAY, HOUR } from "../shared/time.ts";
import { temperatureAnchors } from "./temperature-land.ts";

type Anchor = ReturnType<typeof temperatureAnchors>[number];
type ProviderForecast = {
  elevation: number | null;
  utc_offset_seconds: number;
  hourly?: { time: number[]; temperature_2m: (number | null)[] } &
    Partial<Record<"uv_index" | "wind_speed_10m" | "rain" | "showers" | "cloud_cover" | "precipitation", (number | null)[]>>;
  daily?: { time: number[]; temperature_2m_max: (number | null)[]; temperature_2m_min: (number | null)[] };
};
type RefreshGroup = "viewport" | "california";
type Budget = { scope: string; period: number; limit: number };
type RefreshResult = { packs: TemperaturePack[]; retryAt: number };

// R2 can be attached to Pages and the warming Worker. D1 serves local previews and small installs.
export type TemperatureEnv = Pick<CloudflareEnv, "DB"> & { MAP_TEMPERATURE_CACHE?: R2Bucket };
const CLAIM_TIME = 2 * 60_000;
const FAILURE_DELAY = 10 * 60_000;
const MAX_PACK_AGE = 8 * DAY;
const archiveKey = (tile: string) => `map-temperature/v1/${tile}.json`;
const claimKey = (tile: string) => `${MAP_WEATHER_VERSION}/${tile}`;
const periodStart = (now: number, duration: number) => Math.floor(now / duration) * duration;
const CA_TILES = temperatureTiles(CALIFORNIA_TEMPERATURE_BOUNDS, WARM_TEMPERATURE_ZOOM);
const CA_KEYS = new Set(CA_TILES.map(tileKey));

export async function readTemperaturePack(env: TemperatureEnv, tile: string, now = Date.now()) {
  if (env.MAP_TEMPERATURE_CACHE) {
    const object = await env.MAP_TEMPERATURE_CACHE.get(archiveKey(tile));
    if (object) {
      if (object.uploaded.getTime() < now - MAX_PACK_AGE) return null;
      return object.json<TemperaturePack>();
    }
    return null;
  }
  const payload = await env.DB.prepare(
    "SELECT payload FROM map_temperature_pack WHERE tile=? AND saved_at>?",
  ).bind(tile, now - MAX_PACK_AGE).first<string>("payload");
  return payload == null ? null : JSON.parse(payload) as TemperaturePack;
}

async function saveTemperaturePack(env: TemperatureEnv, pack: TemperaturePack) {
  const payload = JSON.stringify(pack);
  if (env.MAP_TEMPERATURE_CACHE) {
    await env.MAP_TEMPERATURE_CACHE.put(archiveKey(pack.tile), payload, {
      httpMetadata: { contentType: "application/json" },
    });
  } else {
    await env.DB.prepare(`INSERT INTO map_temperature_pack (tile,saved_at,payload) VALUES (?,?,?)
      ON CONFLICT(tile) DO UPDATE SET saved_at=excluded.saved_at,payload=excluded.payload
      WHERE map_temperature_pack.saved_at < excluded.saved_at`).bind(pack.tile, pack.observedAt, payload).run();
  }
}

function budgets(group: RefreshGroup, client: string, now: number): Budget[] {
  const day = periodStart(now, DAY);
  const result = [
    { scope: group, period: day, limit: group === "california" ? 600 : 1_500 },
    { scope: "provider-minute", period: periodStart(now, 60_000), limit: 96 },
  ];
  if (group === "viewport") {
    result.push({ scope: `visitor:${client}`, period: periodStart(now, HOUR), limit: 128 });
  }
  return result;
}

async function reserve(db: D1Database, tile: string, token: string, units: number, now: number, limits: Budget[]) {
  const allowance = limits.map(() => `COALESCE((SELECT units FROM map_temperature_budget
    WHERE scope=? AND period=?),0) + ? <= ?`).join(" AND ");
  const claim = db.prepare(`INSERT INTO map_temperature_claim(tile,token,retry_at)
    SELECT ?,?,? WHERE COALESCE((SELECT retry_at FROM map_temperature_backoff WHERE id=1),0)<=?
      AND ${allowance}
    ON CONFLICT(tile) DO UPDATE SET token=excluded.token,retry_at=excluded.retry_at
    WHERE map_temperature_claim.retry_at <= ?`)
    .bind(claimKey(tile), token, now + CLAIM_TIME, now,
      ...limits.flatMap(({ scope, period, limit }) => [scope, period, units, limit]), now);
  const counters = limits.map(({ scope, period }) => db.prepare(`
    INSERT INTO map_temperature_budget(scope,period,units)
    SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM map_temperature_claim WHERE tile=? AND token=?)
    ON CONFLICT(scope,period) DO UPDATE SET units=units+excluded.units
  `).bind(scope, period, units, claimKey(tile), token));
  const [result] = await db.batch([claim, ...counters]);
  return result.meta.changes === 1;
}

async function finish(db: D1Database, tile: string, token: string, retryAt: number) {
  await db.prepare("UPDATE map_temperature_claim SET retry_at=? WHERE tile=? AND token=?")
    .bind(retryAt, claimKey(tile), token).run();
}

function retryTime(header: string | null, now: number) {
  if (!header) return now + HOUR;
  const value = Number(header);
  const time = Number.isFinite(value) ? now + value * 1_000 : Date.parse(header);
  return Number.isFinite(time) && time > now ? Math.min(now + DAY, time) : now + HOUR;
}

class ProviderThrottle extends Error {
  readonly retryAt: number;

  constructor(retryAt: number) {
    super("Open-Meteo rate limit");
    this.retryAt = retryAt;
  }
}

function temperature(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value >= -160 && value <= 160
    ? Math.round(value * 10) / 10 : null;
}

function forecastPoint(anchor: Anchor, forecast: ProviderForecast | undefined): TemperaturePoint | undefined {
  const hourly = forecast?.hourly;
  const daily = forecast?.daily;
  const offset = forecast?.utc_offset_seconds;
  if (!hourly || !daily || typeof offset !== "number" || !Number.isFinite(offset) ||
      !Array.isArray(hourly.time) || !Array.isArray(hourly.temperature_2m) ||
      !Array.isArray(daily.time) || !Array.isArray(daily.temperature_2m_max) ||
      !Array.isArray(daily.temperature_2m_min) || !Number.isFinite(hourly.time[0]) ||
      hourly.time.length !== hourly.temperature_2m.length ||
      hourly.time.some((time, i) => time !== hourly.time[0] + i * 3_600)) return;
  const hours = hourly.temperature_2m.slice(0, (TEMPERATURE_FORECAST_DAYS + 2) * 24).map(temperature);
  if (!hours.some(value => value != null) ||
      ![hourly.uv_index, hourly.wind_speed_10m, hourly.rain, hourly.showers,
        hourly.cloud_cover, hourly.precipitation].every(Array.isArray)) return;
  const series = (values: (number | null)[] | undefined, max: number) => hours.map((_, index) => {
    const value = values?.[index];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
  });
  const weather = {
    uv: series(hourly.uv_index, 30),
    wind: series(hourly.wind_speed_10m, 300),
    rain: series(hourly.rain, 100).map((rain, i) => {
      const showers = hourly.showers?.[i];
      return rain == null || typeof showers !== "number" || !Number.isFinite(showers) || showers < 0
        ? null : Math.round((rain + showers) * 1000) / 1000;
    }),
    cloud: series(hourly.cloud_cover, 100),
    precipitation: series(hourly.precipitation, 100),
  };
  const values = (series: (number | null)[], start: number, end: number) =>
    series.slice(start, end).filter(value => value !== null);
  const days: TemperaturePoint["days"] = {};
  for (const [index, time] of daily.time.slice(0, TEMPERATURE_FORECAST_DAYS + 1).entries()) {
    if (!Number.isFinite(time)) continue;
    const date = new Date((time + offset) * 1_000).toISOString().slice(0, 10);
    const summary: TemperaturePoint["days"][string] = {
      high: temperature(daily.temperature_2m_max[index]), low: temperature(daily.temperature_2m_min[index]),
    };
    const first = (time - hourly.time[0]) / 3_600;
    if (Number.isInteger(first) && first >= 0 && first < hours.length) {
      const uv = values(weather.uv, first, first + 24);
      const wind = values(weather.wind, first, first + 24);
      const rain = values(weather.rain, first + 1, first + 25);
      summary.uv = uv.length ? Math.max(...uv) : null;
      summary.wind = wind.length ? Math.max(...wind) : null;
      summary.rain = rain.length === 24 ? rain.reduce((sum, value) => sum + value, 0) : null;
    }
    days[date] = summary;
  }
  return {
    ...anchor,
    elevation: typeof forecast.elevation === "number" && Number.isFinite(forecast.elevation)
      ? forecast.elevation : null,
    firstHour: hourly.time[0] * 1_000,
    hourly: hours,
    weather,
    days,
  };
}

async function fetchTemperatures(anchors: Anchor[], fetcher: typeof fetch, now: number) {
  if (!anchors.length) return [];
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: anchors.map(point => point.lat).join(","),
    longitude: anchors.map(point => point.lon).join(","),
    hourly: "temperature_2m,uv_index,wind_speed_10m,rain,showers,cloud_cover,precipitation",
    wind_speed_unit: "mph",
    precipitation_unit: "inch",
    daily: "temperature_2m_max,temperature_2m_min",
    temperature_unit: "fahrenheit",
    // The extra day supplies the final hourly interval for daily rainfall totals.
    forecast_days: String(TEMPERATURE_FORECAST_DAYS + 1),
    past_days: "1",
    cell_selection: "land",
    timeformat: "unixtime",
    timezone: "auto",
  }).toString();
  const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 429) throw new ProviderThrottle(retryTime(response.headers.get("Retry-After"), now));
  if (!response.ok) throw new Error(`Temperature provider returned ${response.status}`);
  const body = await response.json() as ProviderForecast | ProviderForecast[];
  const forecasts = Array.isArray(body) ? body : [body];
  if (forecasts.length !== anchors.length) throw new Error("Unexpected temperature forecast count");
  return anchors.map((point, index) => forecastPoint(point, forecasts[index]));
}

export async function refreshTemperatureTiles(
  env: TemperatureEnv,
  tiles: TemperatureTile[],
  { group, client = "", now = Date.now(), fetcher = fetch }: {
    group: RefreshGroup; client?: string; now?: number; fetcher?: typeof fetch;
  },
): Promise<RefreshResult> {
  const limits = budgets(group, client, now);
  const claims: { key: string; token: string; anchors: Anchor[] }[] = [];
  const packs: TemperaturePack[] = [];
  const backoff = await env.DB.prepare("SELECT retry_at FROM map_temperature_backoff WHERE id=1").first<number>("retry_at");
  if (backoff && backoff > now) return { packs, retryAt: backoff };
  try {
    for (const tile of tiles) {
      const key = tileKey(tile);
      const anchors = temperatureAnchors(tile);
      if (!anchors.length) continue;
      const token = crypto.randomUUID();
      if (await reserve(env.DB, key, token, anchors.length, now, limits)) claims.push({ key, token, anchors });
    }
    const forecasts = await fetchTemperatures(claims.flatMap(claim => claim.anchors), fetcher, now);
    let offset = 0;
    for (const { key, token, anchors } of claims) {
      const end = offset + anchors.length;
      const points = forecasts.slice(offset, end).filter(point => point !== undefined);
      offset = end;
      const partial = points.length !== anchors.length;
      // Preserve existing coverage if a provider response loses one of its points.
      if (!points.length || (partial && await readTemperaturePack(env, key, now))) {
        await finish(env.DB, key, token, now + FAILURE_DELAY);
        continue;
      }
      const refreshAfter = now + (partial ? FAILURE_DELAY : (CA_KEYS.has(key) ? 6 : 2) * HOUR);
      const pack = { tile: key, weatherVersion: MAP_WEATHER_VERSION, observedAt: now, refreshAfter, points };
      await saveTemperaturePack(env, pack);
      packs.push(pack);
      await finish(env.DB, key, token, refreshAfter);
    }
    return { packs, retryAt: now + (claims.length ? FAILURE_DELAY : CLAIM_TIME) };
  } catch (error) {
    const retryAt = error instanceof ProviderThrottle ? error.retryAt : now + FAILURE_DELAY;
    if (error instanceof ProviderThrottle) {
      await env.DB.prepare(`INSERT INTO map_temperature_backoff(id,retry_at) VALUES(1,?)
        ON CONFLICT(id) DO UPDATE SET retry_at=MAX(map_temperature_backoff.retry_at,excluded.retry_at)`).bind(retryAt).run();
    } else {
      console.error("Map temperature refresh failed", error);
    }
    // Successful packs retain their freshness even if another tile failed to save.
    const saved = new Set(packs.map(pack => pack.tile));
    await Promise.all(claims.filter(claim => !saved.has(claim.key))
      .map(({ key, token }) => finish(env.DB, key, token, retryAt)));
    return { packs, retryAt };
  }
}

export async function warmCalifornia(env: TemperatureEnv, now = Date.now(), fetcher = fetch) {
  for (let i = 0; i < CA_TILES.length; i += 4) {
    await refreshTemperatureTiles(env, CA_TILES.slice(i, i + 4), { group: "california", now, fetcher });
  }
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM map_temperature_pack WHERE tile IN
      (SELECT tile FROM map_temperature_pack WHERE saved_at<? LIMIT 300)`).bind(now - MAX_PACK_AGE),
    env.DB.prepare(`DELETE FROM map_temperature_claim WHERE tile IN
      (SELECT tile FROM map_temperature_claim WHERE retry_at<? LIMIT 300)`).bind(now - MAX_PACK_AGE),
    env.DB.prepare(`DELETE FROM map_temperature_budget WHERE (scope,period) IN
      (SELECT scope,period FROM map_temperature_budget WHERE period<? LIMIT 300)`).bind(now - 2 * DAY),
  ]);
}
