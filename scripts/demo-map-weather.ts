import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CALIFORNIA_TEMPERATURE_BOUNDS, MAP_WEATHER_VERSION, MAX_TEMPERATURE_REFRESH_TILES, TEMPERATURE_FORECAST_DAYS,
  WARM_TEMPERATURE_ZOOM, parseTemperatureTile, temperatureTiles, tileKey, type TemperaturePack, type TemperatureTile,
} from "../shared/map-temperature.ts";
import { DAY, HOUR } from "../shared/time.ts";
import { temperatureAnchors } from "../server/temperature-land.ts";

const california = new Set(temperatureTiles(CALIFORNIA_TEMPERATURE_BOUNDS, WARM_TEMPERATURE_ZOOM).map(tileKey));
const round = (value: number, places = 1) => Number(value.toFixed(places));

function demoPack(tile: TemperatureTile, now: number): TemperaturePack {
  const start = Math.floor(now / DAY) * DAY - DAY;
  const points = temperatureAnchors(tile).map(anchor => {
    const { lat, lon, coastal } = anchor;
    const hills = Math.max(0, Math.sin(lon * 17 + lat * 13) * Math.cos(lat * 7));
    const elevation = round(70 + hills * (coastal ? 180 : 2050), 0);
    const warmth = 87 - .8 * Math.abs(lat) - elevation / 150 + 4 * Math.sin(lon * 23 + lat * 19);
    const hours = Array.from({ length: 24 * (TEMPERATURE_FORECAST_DAYS + 2) }, (_, i) => {
      const solarHour = i + lon / 15;
      const wave = Math.cos((solarHour - 15) * Math.PI / 12);
      const weather = .5 + .5 * Math.sin(lon * 2.6 + lat * 2 + i / 16);
      const cloud = round(15 + 83 * weather);
      return {
        temp: round(warmth + (coastal ? 5 : 12) * wave + 3 * Math.sin(i / 22)),
        uv: round(Math.max(0, 8 * Math.cos((solarHour - 13) * Math.PI / 12) * (1 - .7 * weather))),
        wind: round(6 + 18 * weather * (.65 + hills)),
        cloud,
        rain: round(Math.max(0, (weather - .70) * .54), 3),
      };
    });
    const days: TemperaturePack["points"][number]["days"] = {};
    for (let day = 0; day <= TEMPERATURE_FORECAST_DAYS; day++) {
      const values = hours.slice(day * 24, (day + 1) * 24);
      days[new Date(start + day * DAY).toISOString().slice(0, 10)] = {
        high: Math.max(...values.map(value => value.temp)),
        low: Math.min(...values.map(value => value.temp)),
        uv: Math.max(...values.map(value => value.uv)),
        wind: Math.max(...values.map(value => value.wind)),
        rain: round(values.reduce((acc, value) => acc + value.rain, 0), 3),
      };
    }
    return {
      ...anchor, elevation, firstHour: start, days, hourly: hours.map(value => value.temp),
      weather: {
        uv: hours.map(value => value.uv), wind: hours.map(value => value.wind),
        rain: hours.map(value => value.rain), cloud: hours.map(value => value.cloud),
        precipitation: hours.map(value => value.rain),
      },
    };
  });
  return { tile: tileKey(tile), weatherVersion: MAP_WEATHER_VERSION, observedAt: now, refreshAfter: now + HOUR, points };
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

async function readTileKeys(request: IncomingMessage) {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
    if (body.length > 512) return;
  }
  const keys: unknown = JSON.parse(body);
  if (!Array.isArray(keys) || !keys.length || keys.length > MAX_TEMPERATURE_REFRESH_TILES ||
      keys.some(key => typeof key !== "string")) return;
  const tiles = [...new Set<string>(keys)].map(parseTemperatureTile);
  if (tiles.some(tile => !tile)) return;
  return tiles.filter(tile => tile !== undefined);
}

export function demoMapWeather() {
  const cache = new Map<string, TemperaturePack>();
  const save = (tile: TemperatureTile, now: number) => {
    const pack = demoPack(tile, now);
    cache.delete(pack.tile);
    cache.set(pack.tile, pack);
    if (cache.size > 128) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    return pack;
  };

  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const now = Date.now();
    if (request.method === "GET") {
      const key = url.searchParams.get("tile") ?? "";
      const tile = parseTemperatureTile(key);
      if (!tile) return json(response, 400, { error: "Invalid temperature tile" });
      const cached = cache.get(key);
      if (cached) return json(response, 200, cached);
      if (california.has(key)) return json(response, 200, save(tile, now));
      if (!temperatureAnchors(tile).length) return json(response, 200, save(tile, now));
      return json(response, 200, null);
    }

    if (request.method !== "POST") return json(response, 405, { error: "Method not allowed" });
    try {
      const tiles = await readTileKeys(request);
      if (!tiles) return json(response, 400, { error: "Invalid temperature tiles" });
      const packs = tiles.map(tile => save(tile, now));
      return json(response, 200, { packs, retryAt: now + HOUR });
    } catch {
      return json(response, 400, { error: "Invalid temperature tiles" });
    }
  };
}
