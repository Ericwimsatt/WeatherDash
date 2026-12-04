import { HOUR } from "./time.ts";

const TILE_LEVELS = [4, 6, 8, 10, 12];
const MAX_VIEW_TILES = 12;
export const CALIFORNIA_TEMPERATURE_BOUNDS = { west: -124.6, south: 32.4, east: -114, north: 42.1 };
export const WARM_TEMPERATURE_ZOOM = 6;
export const MAP_WEATHER_VERSION = 2;
export const SF_NEIGHBORHOOD_BOUNDS = { west: -122.515, south: 37.709, east: -122.378, north: 37.815 };
export const SF_NEIGHBORHOOD_ZOOM = 10;

export function inSanFrancisco(lon: number, lat: number) {
  const { west, south, east, north } = SF_NEIGHBORHOOD_BOUNDS;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}
export const MAX_TEMPERATURE_REFRESH_TILES = 4;
export const TEMPERATURE_DWELL_MS = 10_000;
export const TEMPERATURE_FORECAST_DAYS = 11;

type Bounds = { west: number; south: number; east: number; north: number };
export type TemperatureTile = { z: number; x: number; y: number };
type Values = (number | null)[];
export type PointWeather = { uv?: number | null; wind?: number | null; rain?: number | null };
type DayWeather = PointWeather & { high: number | null; low: number | null };

export type TemperaturePoint = {
  id: string;
  lat: number;
  lon: number;
  name?: string;
  coastal: boolean;
  elevation: number | null;
  firstHour: number;
  hourly: Values;
  weather?: { uv: Values; wind: Values; rain: Values; cloud: Values; precipitation: Values };
  days: Record<string, DayWeather>;
};
export type TemperaturePack = {
  tile: string;
  weatherVersion?: number;
  observedAt: number;
  refreshAfter: number;
  points: TemperaturePoint[];
};
export type TemperatureSelection = { date: string } | { hour: number };

export function tileKey({ z, x, y }: TemperatureTile) {
  return `${z}/${x}/${y}`;
}

export function parseTemperatureTile(key: string): TemperatureTile | undefined {
  if (!/^\d{1,2}\/\d{1,4}\/\d{1,4}$/.test(key)) return;
  const [z, x, y] = key.split("/").map(Number);
  if (!TILE_LEVELS.includes(z) || x >= 2 ** z || y >= 2 ** z) return;
  if (tileKey({ z, x, y }) === key) return { z, x, y };
}

function tileX(longitude: number, size: number) {
  return (longitude + 180) / 360 * size;
}

function tileY(latitude: number, size: number) {
  const radians = Math.max(-85.05112878, Math.min(85.05112878, latitude)) * Math.PI / 180;
  const row = (1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * size;
  return Math.floor(Math.max(0, Math.min(size - 1, row)));
}

export function tileCoordinate({ z, x, y }: TemperatureTile, offsetX: number, offsetY: number) {
  const size = 2 ** z;
  return {
    lon: (x + offsetX) / size * 360 - 180,
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + offsetY) / size))) * 180 / Math.PI,
  };
}

export function temperatureTiles(bounds: Bounds, z: number, limit = MAX_VIEW_TILES) {
  const size = 2 ** z;
  const left = Math.floor(tileX(bounds.west, size));
  const right = Math.min(left + size - 1, Math.ceil(tileX(bounds.east, size)) - 1);
  const top = tileY(bounds.north, size);
  const bottom = tileY(bounds.south, size);
  const centerX = tileX((bounds.west + bounds.east) / 2, size);
  const centerY = tileY((bounds.north + bounds.south) / 2, size) + .5;
  // Very wide views can span a world copy. Callers fall back to a coarser level.
  if ((right - left + 1) * (bottom - top + 1) > limit) return [];
  const tiles: { tile: TemperatureTile; distance: number }[] = [];
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      tiles.push({
        tile: { z, x: (x % size + size) % size, y },
        distance: (x + .5 - centerX) ** 2 + (y + .5 - centerY) ** 2,
      });
    }
  }
  return tiles.sort((a, b) => a.distance - b.distance).map(({ tile }) => tile);
}

export function viewportTemperatureTiles(bounds: Bounds, zoom: number) {
  for (const z of [...TILE_LEVELS].reverse()) {
    if (z > zoom + 1) continue;
    const tiles = temperatureTiles(bounds, z);
    if (tiles.length) return tiles;
  }
  return [];
}

export function hourlyWeatherValue(values: Values | undefined, index: number) {
  if (!values || index < 0 || index >= values.length) return null;
  const previous = values[Math.floor(index)];
  const next = values[Math.ceil(index)];
  const fraction = index % 1;
  if (fraction === 0) return previous;
  return previous == null || next == null ? null : previous + (next - previous) * fraction;
}

export function weatherFieldAt(point: TemperaturePoint, hour: number) {
  const index = (hour - point.firstHour) / HOUR;
  return {
    cloud: hourlyWeatherValue(point.weather?.cloud, index),
    precipitation: point.weather?.precipitation[Math.floor(index + 1)] ?? null,
  };
}

export function temperatureReading(point: TemperaturePoint, selection: TemperatureSelection) {
  if ("date" in selection) return point.days[selection.date];
  const index = (selection.hour - point.firstHour) / HOUR;
  if (index < 0 || index >= point.hourly.length || point.hourly[Math.floor(index)] == null) return;
  const reading: DayWeather = { high: hourlyWeatherValue(point.hourly, index), low: null };
  if (point.weather) {
    reading.uv = hourlyWeatherValue(point.weather.uv, index);
    reading.wind = hourlyWeatherValue(point.weather.wind, index);
    reading.rain = point.weather.rain[Math.floor(index + 1)] ?? null;
  }
  return reading;
}
