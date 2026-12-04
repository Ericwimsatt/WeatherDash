import { MAP_WEATHER_VERSION, MAX_TEMPERATURE_REFRESH_TILES, parseTemperatureTile } from "../../shared/map-temperature.ts";
import { boundedJson, sameOrigin, weatherJson } from "../../shared/request-json.ts";
import { temperatureAnchors } from "../../server/temperature-land.ts";
import { readTemperaturePack, refreshTemperatureTiles, type TemperatureEnv } from "../../server/map-temperature.ts";

export const onRequestGet: PagesFunction<TemperatureEnv> = async context => {
  const { request, env } = context;
  const url = new URL(request.url);
  const key = url.searchParams.get("tile") ?? "";
  const tile = parseTemperatureTile(key);
  if (!tile) return weatherJson({ error: "Invalid temperature tile" }, 400);
  if (!env.DB) return weatherJson({ error: "Temperature storage is unavailable" }, 503);
  const cache = typeof caches === "undefined" ? undefined : (caches as CacheStorage & { default?: Cache }).default;
  const cacheUrl = new URL(url.pathname, url.origin);
  cacheUrl.searchParams.set("tile", key);
  const cacheKey = new Request(cacheUrl);
  try {
    const cached = await cache?.match(cacheKey).catch(() => undefined);
    if (cached) return cached;
    const pack = temperatureAnchors(tile).length
      ? await readTemperaturePack(env, key)
      : { tile: key, weatherVersion: MAP_WEATHER_VERSION, observedAt: 0, refreshAfter: Date.now() + 86_400_000, points: [] };
    const response = Response.json(pack, { headers: { "Cache-Control": `public, max-age=${pack ? 90 : 20}` } });
    if (cache) context.waitUntil(cache.put(cacheKey, response.clone()).catch(error => {
      console.warn("Temperature edge cache write failed", error);
    }));
    return response;
  } catch (error) {
    console.error("Map temperature read failed", error);
    return weatherJson({ error: "Temperature storage is unavailable" }, 503);
  }
};

export const onRequestPost: PagesFunction<TemperatureEnv> = async ({ request, env }) => {
  if (!sameOrigin(request)) return weatherJson({ error: "Cross-origin temperature refresh" }, 403);
  if (!env.DB) return weatherJson({ error: "Temperature storage is unavailable" }, 503);
  const body = await boundedJson(request, 512);
  if (body instanceof Response) return body;
  if (!Array.isArray(body) || !body.length || body.length > MAX_TEMPERATURE_REFRESH_TILES ||
      body.some(key => typeof key !== "string")) return weatherJson({ error: "Invalid temperature tiles" }, 400);
  const tiles = [...new Set<string>(body)].map(parseTemperatureTile);
  if (tiles.some(tile => !tile)) return weatherJson({ error: "Invalid temperature tiles" }, 400);
  try {
    const clientAddress = request.headers.get("CF-Connecting-IP") ?? "local";
    const day = Math.floor(Date.now() / 86_400_000);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${day}/${clientAddress}`));
    const client = Array.from(new Uint8Array(hash).slice(0, 12), byte => byte.toString(16).padStart(2, "0")).join("");
    const result = await refreshTemperatureTiles(env, tiles.filter(tile => tile !== undefined), { group: "viewport", client });
    return weatherJson(result);
  } catch (error) {
    console.error("Map temperature claim failed", error);
    return weatherJson({ error: "Temperature refresh is unavailable" }, 503);
  }
};
