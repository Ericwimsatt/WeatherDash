import { coordKey, WEATHER_REGIONS, type Location, type WeatherRegion } from "../config.ts";
import { currentWeather } from "../../shared/current-weather.ts";
import { emptyBundle, mergeBundles, type Bundle } from "../../shared/model.ts";
import { currentGrid, type WeatherGrid } from "../../shared/weather-grid.ts";
import { fetchForecastGrids } from "./forecast-grid.ts";
import {
  fetchForecast, fetchMarine, fetchNoaa, fetchObservations, getJson, ProviderHttpError, type Fetcher,
} from "./providers.ts";

type Claim = { refresh: true; token: string; openMeteo: boolean; today: string; from: string; to: string };
type RefreshResult = { reread: boolean; failedSources: string[]; writeFailed: boolean };
const refreshUrl = (region: WeatherRegion) => `/api/weather-refresh?region=${region}`;
const operations = new WeakMap<Fetcher, Map<WeatherRegion, Promise<RefreshResult>>>();

export function refreshWeather(region: WeatherRegion, fetcher: Fetcher = fetch): Promise<RefreshResult> {
  let regional = operations.get(fetcher);
  if (!regional) {
    regional = new Map();
    operations.set(fetcher, regional);
  }
  const active = regional.get(region);
  if (active) return active;
  const operation = runRefresh(region, fetcher).finally(() => regional.delete(region));
  regional.set(region, operation);
  return operation;
}

async function runRefresh(region: WeatherRegion, fetcher: Fetcher): Promise<RefreshResult> {
  const result = { reread: false, failedSources: [] as string[], writeFailed: false };
  const response = await fetcher(refreshUrl(region), {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error("Weather refresh check unavailable");
  const claim = await response.json() as Claim | { refresh: false; refreshing?: boolean };
  if (!claim.refresh) {
    if (!claim.refreshing) return result;
    // A different tab or visitor won the claim. Wait briefly for their D1 writes.
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const status = await getJson(refreshUrl(region), undefined, fetcher);
      if (!status.refreshing) break;
    }
    return { ...result, reread: true };
  }

  const { today, from, to, token, openMeteo } = claim;
  const config = WEATHER_REGIONS[region];
  const forecastRange = { from: today, to };
  const observationRange = { from, to: today };
  const headers = { "Content-Type": "application/json", "X-Weather-Refresh": token };
  let retryAt = 0;
  function recordFailure(label: string, error: unknown) {
    if (!result.failedSources.includes(label)) result.failedSources.push(label);
    if ((label.startsWith("Open-Meteo") || label === "Marine forecast") &&
        error instanceof ProviderHttpError && error.retryAt) {
      retryAt = Math.max(retryAt, error.retryAt);
    }
  }
  const report = async (label: string, provider: Promise<Bundle>): Promise<Bundle> => {
    try {
      return await provider;
    } catch (error) {
      recordFailure(label, error);
      return emptyBundle();
    }
  };
  const upload = async (url: string, value: unknown, extraHeaders?: Record<string, string>) => {
    const stored = await fetcher(url, {
      method: "POST", headers: { ...headers, ...extraHeaders }, body: JSON.stringify(value), signal: AbortSignal.timeout(30_000),
    });
    if (!stored.ok) throw new Error("Weather could not be saved");
  };
  const water = [...new Map(config.waterLocations.map((location) => [coordKey(location), location])).values()];
  const waterIndices = new Map(water.map((location, i) => [coordKey(location), i]));
  const marine = openMeteo && water.length ? fetchMarine(water, forecastRange, fetcher) : Promise.resolve([]);

  async function refreshLocation(location: Location) {
    const tasks = [report("NWS observations", fetchObservations(location, observationRange, undefined, fetcher))];
    if (openMeteo) tasks.push(report("Open-Meteo forecast", fetchForecast(location, forecastRange, undefined, fetcher)));
    const i = waterIndices.get(coordKey(location));
    if (i !== undefined && openMeteo) tasks.push(report("Marine forecast", marine.then((bundles) => bundles[i])));
    if (i !== undefined) tasks.push(
      report("NOAA tide predictions", fetchNoaa(location, forecastRange, "predictions", undefined, fetcher)),
      report("NOAA measured tides", fetchNoaa(location, observationRange, "water_level", undefined, fetcher)),
      report("NOAA water temperature", fetchNoaa(location, observationRange, "water_temperature", undefined, fetcher)),
    );
    const fresh = currentWeather(emptyBundle(), (await Promise.all(tasks)).reduce(mergeBundles), Date.now());
    await upload("/api/weather", {
      ...fresh,
      location: {
        latitude_e6: Math.round(location.lat * 1e6),
        longitude_e6: Math.round(location.lon * 1e6),
      },
    });
  }

  async function refreshGrid(bounds: NonNullable<typeof config.grid>["bounds"]) {
    let grids: WeatherGrid[];
    try {
      grids = await fetchForecastGrids(bounds, today, to, fetcher);
    } catch (error) {
      recordFailure("Open-Meteo cloud and rain grid", error);
      return;
    }
    const url = `/api/weather-grid?region=${region}`;
    const attempts = await Promise.allSettled(grids.map(async (grid) => {
      const current = currentGrid(grid, Date.now());
      if (Object.keys(current.frames).length) await upload(url, current);
    }));
    if (attempts.some((attempt) => attempt.status === "rejected")) result.writeFailed = true;
  }

  try {
    const writes = await Promise.allSettled([
      ...config.locations.map(refreshLocation),
      ...(openMeteo && config.grid ? [refreshGrid(config.grid.bounds)] : []),
    ]);
    result.writeFailed ||= writes.some((write) => write.status === "rejected");
  } finally {
    try {
      await upload(refreshUrl(region), {}, retryAt ? { "X-Open-Meteo-Retry-At": String(retryAt) } : undefined);
    } catch {
      result.writeFailed = true;
    }
  }
  return { ...result, reread: true };
}
