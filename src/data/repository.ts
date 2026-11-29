import { coordKey, regionForLocation, type Location } from "../config.ts";
import { emptyBundle, mergeBundles, type Bundle } from "../../shared/model.ts";
import { getJson, cleanBundle, type Fetcher, type Range } from "./providers.ts";
import { WEATHER_READ_DAYS } from "../../shared/current-weather.ts";
import { shiftDate } from "../../shared/time.ts";
import { refreshWeather } from "./weather-refresh.ts";

export type WeatherResult = {
  bundle: Bundle;
  pending: boolean;
  failedSources: string[];
  databaseAvailable: boolean;
  writeFailed: boolean;
};
export type LoadOptions = {
  signal?: AbortSignal;
  onData?: (data: WeatherResult) => void;
  fetcher?: Fetcher;
};
export function databaseUrl(location: Location, range: Range) {
  return `/api/weather?${new URLSearchParams({
    lat_e6: String(Math.round(location.lat * 1e6)),
    lon_e6: String(Math.round(location.lon * 1e6)),
    from: range.from,
    to: range.to,
  })}`;
}
export function locationQueryKey(location: Location, range: Range) {
  return ["location", coordKey(location), range.from, range.to];
}

export async function loadLocation(
  location: Location,
  range: Range,
  { signal, onData, fetcher = fetch }: LoadOptions = {},
): Promise<WeatherResult> {
  async function readWeather() {
    const reads: Promise<Bundle>[] = [];
    for (let from = range.from; from <= range.to; from = shiftDate(from, WEATHER_READ_DAYS)) {
      const last = shiftDate(from, WEATHER_READ_DAYS - 1);
      const to = last < range.to ? last : range.to;
      reads.push(getJson(databaseUrl(location, { from, to }), signal, fetcher).then(cleanBundle));
    }
    const settled = await Promise.allSettled(reads);
    signal?.throwIfAborted();
    const loaded = settled.flatMap((read) => read.status === "fulfilled" ? [read.value] : []);
    return { bundle: loaded.reduce(mergeBundles, emptyBundle()), databaseAvailable: loaded.length > 0 };
  }
  const saved = await readWeather();
  const status: WeatherResult = { ...saved, pending: false, failedSources: [], writeFailed: false };
  if (!saved.databaseAvailable) return status;
  onData?.({ ...status, pending: true });
  try {
    const refreshed = await refreshWeather(regionForLocation(location), fetcher);
    signal?.throwIfAborted();
    status.failedSources = refreshed.failedSources;
    status.writeFailed = refreshed.writeFailed;
    if (refreshed.reread) {
      const latest = await readWeather();
      if (latest.databaseAvailable) status.bundle = latest.bundle;
    }
  } catch {
    signal?.throwIfAborted();
    status.writeFailed = true;
  }
  return status;
}
