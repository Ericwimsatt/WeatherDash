import { SF_MAP_BOUNDS } from "../config.ts";

import { GRID_COLUMNS as COLS, GRID_ROWS as ROWS, type WeatherGrid } from "../../shared/weather-grid.ts";
import { shiftDate } from "../../shared/time.ts";
import { getJson, type Fetcher } from "./providers.ts";
export type { WeatherGrid } from "../../shared/weather-grid.ts";

type GridBounds = { north: number; south: number; east: number; west: number };

function samplePoints(bounds: GridBounds) {
  return Array.from({ length: COLS * ROWS }, (_, index) => {
    const x = index % COLS, y = Math.floor(index / COLS);
    return {
      lat: bounds.north + (bounds.south - bounds.north) * y / (ROWS - 1),
      lon: bounds.west + (bounds.east - bounds.west) * x / (COLS - 1),
    };
  });
}

export const gridPoints = samplePoints(SF_MAP_BOUNDS);

export async function fetchForecastGrids(
  bounds: GridBounds, from: string, to: string, fetcher: Fetcher,
): Promise<WeatherGrid[]> {
  const points = samplePoints(bounds);
  const endDate = shiftDate(to, 1);
  const params = new URLSearchParams({
    latitude: points.map(p => p.lat.toFixed(5)).join(","),
    longitude: points.map(p => p.lon.toFixed(5)).join(","),
    hourly: "cloud_cover,rain,showers",
    precipitation_unit: "inch",
    timezone: "Etc/GMT+8",
    cell_selection: "nearest",
    start_hour: `${from}T00:00`,
    end_hour: `${endDate}T00:00`,
  });
  const data = await getJson(`https://api.open-meteo.com/v1/forecast?${params}`, undefined, fetcher);
  const rows = data as Array<{ hourly?: {
    time?: string[]; cloud_cover?: number[]; rain?: number[]; showers?: number[];
  } }>;
  if (!Array.isArray(rows) || rows.length !== points.length || rows.some(row => !row.hourly?.time?.length))
    throw new Error("Incomplete cloud and rain forecast");
  const indices = rows.map((row) => new Map(row.hourly!.time!.map((stamp, index) => [stamp, index])));
  const grids: WeatherGrid[] = [];
  for (let date = from; date <= to; date = shiftDate(date, 1)) {
    const frames: WeatherGrid["frames"] = {};
    for (let hour = 0; hour < 24; hour++) {
      const stamp = `${date}T${String(hour).padStart(2, "0")}:00`;
      const next = hour === 23 ? `${shiftDate(date, 1)}T00:00` : `${date}T${String(hour + 1).padStart(2, "0")}:00`;
      const cloud: number[] = [], rain: number[] = [];
      for (const [rowIndex, row] of rows.entries()) {
        const i = indices[rowIndex].get(stamp);
        const j = indices[rowIndex].get(next);
        const c = i === undefined ? undefined : row.hourly!.cloud_cover?.[i];
        const r = j === undefined ? undefined : row.hourly!.rain?.[j];
        const s = j === undefined ? undefined : row.hourly!.showers?.[j];
        if (typeof c === "number" && Number.isFinite(c) &&
            typeof r === "number" && Number.isFinite(r) &&
            typeof s === "number" && Number.isFinite(s)) {
          cloud.push(c);
          rain.push(r + s);
        }
      }
      if (cloud.length === points.length) frames[String(hour)] = { cloud, rain };
    }
    if (Object.keys(frames).length) grids.push({ date, frames });
  }
  if (!grids.length) throw new Error("Incomplete cloud and rain forecast");
  return grids;
}

export function gridValue(values: number[], x: number, y: number) {
  const gx = Math.max(0, Math.min(COLS - 1, x * (COLS - 1)));
  const gy = Math.max(0, Math.min(ROWS - 1, y * (ROWS - 1)));
  const left = Math.floor(gx), top = Math.floor(gy);
  const right = Math.min(COLS - 1, left + 1), bottom = Math.min(ROWS - 1, top + 1);
  const fx = gx - left, fy = gy - top;
  const upper = values[top * COLS + left] * (1 - fx) + values[top * COLS + right] * fx;
  const lower = values[bottom * COLS + left] * (1 - fx) + values[bottom * COLS + right] * fx;
  return upper * (1 - fy) + lower * fy;
}
