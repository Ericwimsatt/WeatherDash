import type { WeatherGrid } from "../../shared/weather-grid.ts";
import { currentGrid } from "../../shared/weather-grid.ts";
import { pstDate } from "../../shared/time.ts";
import { getJson } from "./providers.ts";
import { refreshWeather } from "./weather-refresh.ts";

export async function loadWeatherGrid(
  date: string,
  signal?: AbortSignal,
  onStored?: (grid: WeatherGrid) => void,
): Promise<WeatherGrid | null> {
  if (date < pstDate()) return null;
  const url = `/api/weather-grid?${new URLSearchParams({ region: "bay-area", date })}`;
  const saved = await getJson(url, signal) as { grid: WeatherGrid | null };
  const stored = saved.grid && currentGrid(saved.grid, Date.now());
  if (stored) onStored?.(stored);
  try {
    const refresh = await refreshWeather("bay-area");
    if (!refresh.reread) return stored;
    const latest = await getJson(url, signal) as { grid: WeatherGrid | null };
    return latest.grid ?? stored;
  } catch (error) {
    if (!stored) throw error;
    return stored;
  }
}
