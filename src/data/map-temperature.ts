import { MAP_WEATHER_VERSION, MAX_TEMPERATURE_REFRESH_TILES, SF_NEIGHBORHOOD_BOUNDS,
  SF_NEIGHBORHOOD_ZOOM, WARM_TEMPERATURE_ZOOM, temperatureTiles, tileKey,
  viewportTemperatureTiles, type TemperaturePack } from "../../shared/map-temperature.ts";
import { extentInWorld, extentIntersects, type MapExtent } from "./map-viewport.ts";

type CacheEntry = { pack: TemperaturePack | null; readAfter: number };
type RefreshResponse = { packs: TemperaturePack[]; retryAt: number };

const READ_TTL = 2 * 60_000;
const MISS_TTL = 30_000;
const MAX_CACHED_TILES = 128;
const READ_PATH = "/api/map-temperature";

export function mapTemperatureClient() {
  const cache = new Map<string, CacheEntry>();
  const refreshAfter = new Map<string, number>();

  function store(key: string, pack: TemperaturePack | null) {
    const current = cache.get(key)?.pack;
    if (current && (!pack || pack.observedAt < current.observedAt)) return;
    cache.delete(key);
    cache.set(key, { pack, readAfter: Date.now() + (pack ? READ_TTL : MISS_TTL) });
    while (cache.size > MAX_CACHED_TILES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
      refreshAfter.delete(oldest);
    }
  }

  async function read(key: string, signal: AbortSignal, fresh = false) {
    const entry = cache.get(key);
    if (!fresh && entry && entry.readAfter > Date.now()) return;
    const query = new URLSearchParams({ tile: key });
    const result = await fetch(`${READ_PATH}?${query}`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(7_000)]),
      cache: fresh ? "reload" : "default",
    });
    if (!result.ok) throw new Error("Saved temperatures are unavailable");
    store(key, await result.json() as TemperaturePack | null);
  }

  async function refresh(keys: string[]) {
    const now = Date.now();
    for (const [key, retryAt] of refreshAfter) if (retryAt <= now) refreshAfter.delete(key);
    const due = keys.filter(key => {
      const pack = cache.get(key)?.pack;
      return (refreshAfter.get(key) ?? 0) <= now &&
        (pack?.weatherVersion !== MAP_WEATHER_VERSION || pack.refreshAfter <= now);
    }).slice(0, MAX_TEMPERATURE_REFRESH_TILES);
    if (!due.length) return { saved: 0, pending: [] };
    for (const key of due) refreshAfter.set(key, now + MISS_TTL);
    const response = await fetch(READ_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(due),
      // A refresh that won a shared claim finishes even if the viewport moves.
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok) throw new Error("Temperature refresh is unavailable");
    const result = await response.json() as RefreshResponse;
    for (const key of due) refreshAfter.set(key, result.retryAt);
    for (const pack of result.packs) store(pack.tile, pack);
    const saved = new Set(result.packs.map(pack => pack.tile));
    return { saved: saved.size, pending: due.filter(key => !saved.has(key)) };
  }

  return {
    read,
    refresh,
    packs: (keys: string[]) => keys.flatMap(key => {
      const pack = cache.get(key)?.pack;
      return pack ? [pack] : [];
    }),
  };
}

export function temperatureRequestKeys(visible: MapExtent, zoom: number) {
  const detail = viewportTemperatureTiles(visible, zoom);
  if (!detail.length) return [];
  const parentZoom = detail[0].z - 2;
  const levels = new Set<number>([WARM_TEMPERATURE_ZOOM]);
  if (parentZoom > WARM_TEMPERATURE_ZOOM) levels.add(parentZoom);
  const coarse = [...levels].flatMap(z => temperatureTiles(visible, z, 4));
  const sf = SF_NEIGHBORHOOD_BOUNDS;
  const sfBounds = extentInWorld([sf.west, sf.south, sf.east, sf.north], (visible.west + visible.east) / 2);
  const city = zoom >= 9.5 && extentIntersects(sfBounds, visible)
    ? temperatureTiles(sfBounds, SF_NEIGHBORHOOD_ZOOM)
    : [];
  return [...new Set([...city, ...detail, ...coarse].map(tileKey))];
}
