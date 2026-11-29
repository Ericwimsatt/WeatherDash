import { WEATHER_REGIONS, weatherRegion } from "../../src/config.ts";
import { validDate } from "../../shared/time.ts";
import { weatherCoverage } from "../../shared/current-weather.ts";
import { boundedJson, sameOrigin, weatherJson as json } from "../../shared/request-json.ts";
import { currentGrid, weatherGridSchema, type WeatherGrid } from "../../shared/weather-grid.ts";

export const onRequestGet: PagesFunction<CloudflareEnv> = async ({ request, env }) => {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  const params = new URL(request.url).searchParams;
  const region = weatherRegion(params.get("region"));
  const version = region && WEATHER_REGIONS[region].grid?.version;
  const date = params.get("date");
  if (!version || !date || !validDate(date)) return json({ error: "Unknown weather grid or date" }, 400);
  const now = Date.now();
  const { today, to } = weatherCoverage(now);
  if (date < today || date > to) return json({ grid: null });
  try {
    const payload = await env.DB.prepare(
      "SELECT payload FROM weather_grid WHERE region=? AND grid_version=? AND date_pst=?",
    ).bind(region, version, date).first<string>("payload");
    return json({ grid: payload ? currentGrid(JSON.parse(payload) as WeatherGrid, now) : null });
  } catch (error) {
    console.error("Weather grid read failed", error);
    return json({ error: "Weather grid unavailable" }, 503);
  }
};

export const onRequestPost: PagesFunction<CloudflareEnv> = async ({ request, env }) => {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  if (!sameOrigin(request)) return json({ error: "Cross-origin writes are not allowed" }, 403);
  const region = weatherRegion(new URL(request.url).searchParams.get("region"));
  const version = region && WEATHER_REGIONS[region].grid?.version;
  if (!version) return json({ error: "Unknown weather grid" }, 400);
  const token = request.headers.get("X-Weather-Refresh");
  if (!token) return json({ error: "Weather refresh claim required" }, 409);
  const body = await boundedJson(request, 64 * 1024);
  if (body instanceof Response) return body;
  const parsed = weatherGridSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Invalid weather grid" }, 400);
  const now = Date.now();
  const { today, to } = weatherCoverage(now);
  const grid = currentGrid(parsed.data, now);
  if (grid.date < today || grid.date > to || !Object.keys(grid.frames).length)
    return json({ error: "Grid outside forecast coverage" }, 400);
  try {
    const result = await env.DB.prepare(
      `INSERT INTO weather_grid(region,grid_version,date_pst,refresh_started_at,payload)
       SELECT ?,?,?,attempted_at,? FROM weather_refresh
       WHERE region=? AND token=? AND completed_at IS NULL AND expires_at>?
       ON CONFLICT(region,grid_version,date_pst) DO UPDATE SET
       refresh_started_at=excluded.refresh_started_at,payload=excluded.payload
       WHERE excluded.refresh_started_at > weather_grid.refresh_started_at`,
    ).bind(region, version, grid.date, JSON.stringify(grid), region, token, now).run();
    if (!result.meta.changes) return json({ error: "Weather refresh claim already used or expired" }, 409);
    return json({ saved: true });
  } catch (error) {
    console.error("Weather grid write failed", error);
    return json({ error: "Weather grid could not be saved" }, 503);
  }
};
