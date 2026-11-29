import { FORECAST_DAYS, HISTORY_DAYS } from "../src/data/forecast-timeline.ts";
import { emptyBundle, mergeBundles, tables, type Bundle, type Row } from "./model.ts";
import { HOUR, midnight, pstDate, shiftDate } from "./time.ts";

export const WEATHER_READ_DAYS = HISTORY_DAYS + 4 + FORECAST_DAYS + 1;

export function weatherCoverage(now: number) {
  const today = pstDate(now);
  return { today, from: shiftDate(today, -HISTORY_DAYS - 4), to: shiftDate(today, FORECAST_DAYS) };
}

export function currentWeather(
  saved: Bundle,
  fresh: Bundle,
  now: number,
  range = weatherCoverage(now),
): Bundle {
  const result = mergeBundles(saved, fresh);
  const sources = new Set<string>();
  const today = pstDate(now);
  for (const table of tables) {
    const latest = new Map<string, Row>();
    for (const row of result[table]) {
      const day = "hour_pst" in row ? row.hour_pst.slice(0, 10) : row.date_pst;
      if (day < range.from || day > range.to) continue;
      const unfinishedHour = "hour_pst" in row && Date.parse(row.hour_pst) + HOUR > now;
      if ("data_kind" in row) {
        if (row.data_kind === "reanalysis") continue;
        if (row.data_kind === "forecast" && ("hour_pst" in row
          ? !unfinishedHour
          : day < today)) continue;
      }
      const slot = "hour_pst" in row
        ? unfinishedHour ? `${row.hour_pst}|${row.data_kind}` : row.hour_pst
        : row.date_pst;
      const previous = latest.get(slot);
      const observed = "data_kind" in row && row.data_kind === "observation";
      const previousObserved = previous && "data_kind" in previous && previous.data_kind === "observation";
      if (!previous || (observed !== previousObserved
        ? observed
        : row.source_retrieved_at_pst >= previous.source_retrieved_at_pst)) {
        latest.set(slot, row);
      }
    }
    (result[table] as Row[]) = [...latest.values()];
    latest.forEach((row) => sources.add(row.source_id));
  }
  result.sources = result.sources.filter((source) => sources.has(source.id));
  return result;
}

export function weatherInRange(saved: Bundle, from: string, to: string, now: number) {
  const coverage = weatherCoverage(now);
  return currentWeather(saved, emptyBundle(), now, {
    today: coverage.today,
    from: from > coverage.from ? from : coverage.from,
    to: to < coverage.to ? to : coverage.to,
  });
}

export function forecastHourHasElapsed(date: string, hour: string, now: number) {
  return Date.parse(midnight(date)) + (Number(hour) + 1) * HOUR <= now;
}
