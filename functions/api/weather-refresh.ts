import { WEATHER_REGIONS, weatherRegion } from "../../src/config.ts";
import { weatherCoverage } from "../../shared/current-weather.ts";
import { DAY, HOUR } from "../../shared/time.ts";

import { sameOrigin, weatherJson } from "../../shared/request-json.ts";

export const onRequestPost: PagesFunction<CloudflareEnv> = async ({ env, request }) => {
  if (!sameOrigin(request)) return weatherJson({ error: "Cross-origin refresh" }, 403);
  if (!env.DB) return weatherJson({ error: "Database is not configured" }, 503);
  const url = new URL(request.url);
  const region = weatherRegion(url.searchParams.get("region"));
  if (!region) return weatherJson({ error: "Unknown weather region" }, 400);
  const now = Date.now();
  const completion = request.headers.get("X-Weather-Refresh");
  try {
    if (completion) {
      const retryAt = Number(request.headers.get("X-Open-Meteo-Retry-At"));
      const retry = Number.isFinite(retryAt) ? Math.max(0, Math.min(now + DAY, Math.floor(retryAt))) : 0;
      const result = await env.DB.prepare(
        `UPDATE weather_refresh SET completed_at=?, open_meteo_retry_at=MAX(open_meteo_retry_at,?)
         WHERE region=? AND token=? AND completed_at IS NULL AND expires_at>?`,
      ).bind(now, retry, region, completion, now).run();
      if (!result.meta.changes) return weatherJson({ error: "Weather refresh claim expired" }, 409);
      return weatherJson({ refresh: false });
    }
    const token = crypto.randomUUID();
    const coverage = weatherCoverage(now);
    const statements = [env.DB.prepare(
      `INSERT INTO weather_refresh(region,attempted_at,token,expires_at)
       VALUES (?,?,?,?) ON CONFLICT(region) DO UPDATE SET
       attempted_at=excluded.attempted_at,token=excluded.token,
       expires_at=excluded.expires_at,completed_at=NULL
       WHERE weather_refresh.attempted_at <= ?`,
    ).bind(region, now, token, now + 8 * 60_000, now - HOUR)];
    const version = WEATHER_REGIONS[region].grid?.version;
    if (version) statements.push(env.DB.prepare(
      `DELETE FROM weather_grid WHERE region=? AND (date_pst<? OR grid_version<>?)
       AND EXISTS (SELECT 1 FROM weather_refresh WHERE region=? AND token=?)`,
    ).bind(region, coverage.today, version, region, token));
    const [result] = await env.DB.batch(statements);
    if (!result.meta.changes) {
      const active = await env.DB.prepare(
        "SELECT expires_at FROM weather_refresh WHERE region=? AND completed_at IS NULL AND expires_at>?",
      ).bind(region, now).first<number>("expires_at");
      return weatherJson({ refresh: false, refreshing: active !== null });
    }
    const retryAt = await env.DB.prepare(
      "SELECT open_meteo_retry_at FROM weather_refresh WHERE region=?",
    ).bind(region).first<number>("open_meteo_retry_at");
    return weatherJson({ refresh: true, token, openMeteo: (retryAt ?? 0) <= now, ...coverage });
  } catch (error) {
    console.error("Weather refresh claim failed", error);
    return weatherJson({ error: "Weather refresh temporarily unavailable" }, 503);
  }
};

export const onRequestGet: PagesFunction<CloudflareEnv> = async ({ request, env }) => {
  if (!env.DB) return weatherJson({ error: "Database is not configured" }, 503);
  const region = weatherRegion(new URL(request.url).searchParams.get("region"));
  if (!region) return weatherJson({ error: "Unknown weather region" }, 400);
  try {
    const status = await env.DB.prepare(
      "SELECT completed_at, expires_at FROM weather_refresh WHERE region=?",
    ).bind(region).first<{ completed_at: number | null; expires_at: number }>();
    return weatherJson({
      refreshing: !!status && status.completed_at === null && status.expires_at > Date.now(),
    });
  } catch (error) {
    console.error("Weather refresh status failed", error);
    return weatherJson({ error: "Weather refresh temporarily unavailable" }, 503);
  }
};
