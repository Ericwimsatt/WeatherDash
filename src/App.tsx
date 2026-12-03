import { colorToken, colorWithAlpha } from "./color-tokens.ts";
import { useEffect, useMemo, useState } from "octane";
import { MapPage } from "./components/MapPage.tsx";
import { Chart } from "./components/Chart.tsx";
import { DateRuler } from "./components/DateRuler.tsx";
import { timeMarkers, uvCrossingMarkers } from "./data/chart-axis.ts";
import {
  createForecastTimeline,
  FORECAST_DAYS,
  HISTORY_DAYS,
  type ForecastTimeline,
} from "./data/forecast-timeline.ts";
import { LOCATIONS, SWIM_SPOTS, INLAND, type Location } from "./config.ts";
import { useLocation } from "./data/hooks.ts";
import { emptyBundle, type Bundle } from "../shared/model.ts";
import { type Range } from "./data/providers.ts";
import { type WeatherResult } from "./data/repository.ts";
import {
  weatherDay,
  uvDay,
  sunForDay,
  waterForDay,
  tidesForDay,
  extrema,
  observedRain,
  runoffSummary,
  runoffTotals,
  RUNOFF_LIMITS,
  rainfallTotal,
  runoffExplanation,
  regionWeatherClass,
} from "./data/selectors.ts";
import {
  pstDate,
  midnight,
  shiftDate,
  displayTime,
  displayHour,
  HOUR,
  pst,
} from "../shared/time.ts";
const number = (v: number | null | undefined, digits = 0) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";
function Skeleton({ wide = false }: { wide?: boolean }) {
  return (
    <span
      className={`skeleton${wide ? " skeleton-wide" : ""}`}
      aria-label="Loading"
    />
  );
}
function Value({ value, pending }: { value: string; pending: boolean }) {
  return value === "—" && pending ? <Skeleton /> : <>{value}</>;
}
function Status({
  result,
  pending,
}: {
  result?: WeatherResult;
  pending: boolean;
}) {
  if (pending) return null;
  const hasData =
    result &&
    [
      result.bundle.hourly_weather,
      result.bundle.hourly_tides,
      result.bundle.daily_sun_times,
      result.bundle.daily_water_temperature,
    ].some((rows) => rows.length);
  if (!hasData)
    return (
      <p className="error" role="status">
        Weather unavailable.
      </p>
    );
  return result.writeFailed ? (
    <p className="error" role="status">
      Changes not saved.
    </p>
  ) : null;
}
const line = (
  label: string,
  data: (number | null | undefined)[],
  color: string,
  extra = {},
) => ({
  label,
  data: data.map((v) => v ?? null),
  borderColor: color,
  backgroundColor: color + "22",
  fill: true,
  pointRadius: 1.5,
  tension: 0.25,
  spanGaps: false,
  ...extra,
});
type ForecastProps = {
  location: Location;
  today: string;
  range: Range;
  timeline: ForecastTimeline;
  daily: boolean;
};

const forecastDates = (today: string) =>
  Array.from({ length: HISTORY_DAYS + FORECAST_DAYS + 1 }, (_, index) => shiftDate(today, index - HISTORY_DAYS));

function useSummaryDate(today: string, timeline: ForecastTimeline) {
  const [day, setDay] = useState(() => timeline.settledDay);
  useEffect(() => timeline.subscribeSummary(setDay), [timeline]);
  return shiftDate(today, day);
}

const sunTime = (time: string | null | undefined) => time ? displayTime(time).slice(0, -1) : "—";

function hourlySamples<T extends { hour: string }>(days: T[][]) {
  return days.flatMap((rows, index) => {
    const day = index - HISTORY_DAYS;
    return rows.map((row, index) => ({
      ...row,
      x: day + (index + .5) / rows.length,
      label: displayHour(row.hour),
    }));
  });
}

function Daylight({ location, today, range, timeline, daily }: ForecastProps) {
  const query = useLocation(location, range);
  const bundle = query.data?.bundle;
  const pending = query.isFetching;
  const date = useSummaryDate(today, timeline);
  const selectedSun = bundle && sunForDay(bundle, date);
  const sunMarkers = useMemo(() => timeMarkers(bundle, today), [bundle, today]);
  const days = useMemo(() => {
    const data = bundle ?? emptyBundle();
    const now = Date.now();
    return forecastDates(today).map((day) => {
      const temperatures = new Map(weatherDay(data, day, now).map((row) => [row.hour, row.temperature_f]));
      const uv = uvDay(data, day).map((row) => ({
        ...row,
        temperature: temperatures.get(row.hour),
        rain: rainfallTotal(data, row.hour, pst(Date.parse(row.hour) + HOUR), now).total,
      }));
      return { uv };
    });
  }, [bundle, today]);
  const uvHours = useMemo(() => daily
    ? days.map((day, index) => {
      const rows = day.uv;
      const maxBy = (key: "uv_index" | "temperature") => rows.reduce<number | null>((max, row) => row[key] == null ? max : Math.max(max ?? -Infinity, row[key]!), null);
      return { x: index - HISTORY_DAYS + .5, label: shiftDate(today, index - HISTORY_DAYS), uv_index: maxBy("uv_index"), temperature: maxBy("temperature"), rain: rows.reduce((sum, row) => sum + (row.rain ?? 0), 0) };
    })
    : hourlySamples(days.map((day) => day.uv)), [days, daily, today]);
  const daylightMarkers = useMemo(() => daily
    ? sunMarkers
    : [...sunMarkers, ...uvCrossingMarkers(uvHours, today)].sort((a, b) => a.x - b.x), [daily, sunMarkers, uvHours, today]);
  const uvSeries = useMemo(() => [
    line(
      "UV index",
      uvHours.map((r) => r.uv_index),
      colorToken("chart-warm"),
      { yAxisID: "y" },
    ),
    line(
      "Temperature (°F)",
      uvHours.map((r) => r.temperature),
      colorToken("chart-temperature"),
      {
        yAxisID: "temperature",
        borderDash: [5, 3],
        fill: false,
      },
    ),
    line(
      "Rain (in)",
      uvHours.map((row) => row.rain),
      colorToken("ocean"),
      {
        type: "bar" as const,
        yAxisID: "rainfall",
        order: 1,
        barThickness: "flex",
        categoryPercentage: .6,
        backgroundColor: colorWithAlpha("ocean", .42),
      },
    ),
  ], [uvHours]);
  const uvThresholds = useMemo(() => [{ value: 2, label: "UV 2", color: colorToken("warning") }], []);
  const hasRain = uvHours.some((row) => (row.rain ?? 0) > 0);
  const hasRainToday = uvHours.some((row) => ("hour" in row ? row.hour.startsWith(today) : row.x >= 0 && row.x < 1) && (row.rain ?? 0) > 0);
  const hasWeather = uvHours.some((row) => row.uv_index != null || row.temperature != null);
  return (
    <section className="card" id="irCard" aria-label="Daylight">
      <Status result={query.data} pending={pending} />
      <div className="daylight-chart">
        {hasWeather || hasRain ? (
          <Chart
            title={daily ? "Daily UV, Temperature, and Precipitation" : "UV Index, Temperature, and Precipitation"}
            label={`${daily ? "Daily maximum" : "Hourly"} UV index and temperature, and ${daily ? "daily total" : "hourly"} rainfall`}
            description={`Sunrise ${sunTime(selectedSun?.sunrise_pst)}, sunset ${sunTime(selectedSun?.sunset_pst)}`}
            markers={daylightMarkers}
            samples={uvHours}
            today={today}
            timeline={timeline}
            datasets={uvSeries}
            minimum={0}
            maximum={10}
            temperatureAxis
            thresholds={uvThresholds}
          />
        ) : (
          <div className="chart-placeholder">
            {pending ? <Skeleton wide /> : <p>UV unavailable.</p>}
          </div>
        )}
        {hasRainToday && (
          <a
            className="rain-radar"
            href={`https://www.windy.com/-Weather-radar-radar?radar,${location.lat},${location.lon},9`}
            target="_blank"
            rel="noreferrer"
          >
            Doppler
          </a>
        )}
      </div>
    </section>
  );
}
function Swim({ location, inland, today, range, timeline, showFixedRuler, daily }: ForecastProps & { inland: Location; showFixedRuler: boolean }) {
  const query = useLocation(location, range),
    inlandQuery = useLocation(inland, range);
  const bundle = query.data?.bundle;
  const inlandBundle = inlandQuery.data?.bundle;
  const markers = useMemo(() => timeMarkers(bundle, today, true).filter((marker) => marker.kind === "high" || marker.kind === "low"), [bundle, today]);
  const pending = query.isFetching;
  const swimHours = useMemo(() => {
    const data = bundle ?? emptyBundle();
    const now = Date.now();
    return hourlySamples(forecastDates(today).map((day) => {
      const heights = new Map(tidesForDay(data, day, now).map((row) => [row.hour_pst, row.height_ft]));
      return weatherDay(data, day, now).map(({ hour, wind_speed_mph, wind_direction_deg }) => ({
        hour,
        height: heights.get(hour),
        windSpeed: wind_speed_mph,
        windDirection: wind_direction_deg,
      }));
    }));
  }, [bundle, today]);
  const swimSamples = useMemo(() => daily ? forecastDates(today).map((day, index) => {
    const rows = swimHours.filter((row) => row.hour.startsWith(day));
    const heights = rows.map((row) => row.height).filter((v): v is number => v != null);
    const winds = rows.map((row) => row.windSpeed).filter((v): v is number => v != null);
    return { x: index - HISTORY_DAYS + .5, label: day, height: heights.length ? Math.max(...heights) : null, windSpeed: winds.length ? winds.reduce((a, b) => a + b, 0) / winds.length : null };
  }) : swimHours, [daily, swimHours, today]);
  const runoffData = useMemo(() => {
    const local = bundle ?? emptyBundle(), upstream = inlandBundle ?? emptyBundle();
    const dates = [...forecastDates(today), shiftDate(today, FORECAST_DAYS + 1)];
    const now = Date.now();
    const rain = (data: Bundle) => dates.map((day) =>
      rainfallTotal(data, midnight(day), midnight(shiftDate(day, 1)), now),
    );
    return {
      runoff: runoffSummary(local, upstream, today),
      warningDetails: runoffExplanation(local, upstream, today),
      samples: dates.map((_, index) => ({ x: index - HISTORY_DAYS + .5, label: "" })),
      localRain: rain(local),
      inlandRain: rain(upstream),
      localTotals: runoffTotals(local, dates, 3, now),
      inlandTotals: runoffTotals(upstream, dates, 4, now),
    };
  }, [bundle, inlandBundle, today]);
  const { runoff, warningDetails, samples, localRain, inlandRain, localTotals, inlandTotals } = runoffData;
  const runoffSeries = useMemo(() => [
    line(
      "Local",
      localRain.map((r) => r.total),
      colorToken("ocean"),
      { type: "bar" as const, barThickness: 24, backgroundColor: colorToken("ocean") },
    ),
    line(
      "Inland",
      inlandRain.map((r) => r.total),
      colorToken("chart-warm"),
      { type: "bar" as const, barThickness: 24, backgroundColor: colorToken("chart-warm"), order: 1 },
    ),
    line(
      "Local 3 day total",
      localTotals.map((r) => r.total),
      colorToken("ocean"),
      { type: "line" as const, atDayStart: true, order: 2, backgroundColor: colorWithAlpha("ocean", .2) },
    ),
    line(
      "Inland 4 day total",
      inlandTotals.map((r) => r.total),
      colorToken("chart-warm"),
      { type: "line" as const, atDayStart: true, order: 2, backgroundColor: colorWithAlpha("chart-warm", .2) },
    ),
  ], [localRain, inlandRain, localTotals, inlandTotals]);
  const swimSeries = useMemo(() => [
    line(
      "Tide height (ft)",
      swimSamples.map((row) => row.height),
      colorToken("ocean"),
      { yAxisID: "y", fill: "start" as const, backgroundColor: colorWithAlpha("ocean", .10) },
    ),
    line(
      "Wind (mph)",
      swimSamples.map((row) => row.windSpeed),
      colorToken("chart-today"),
      {
        type: "bar" as const,
        yAxisID: "wind",
        order: 1,
        barThickness: "flex",
        categoryPercentage: .6,
        backgroundColor: colorWithAlpha("chart-today", .32),
      },
    ),
  ], [swimSamples]);
  const runoffThresholds = useMemo(() => [
    {
      value: RUNOFF_LIMITS.local,
      label: `Local limit · ${RUNOFF_LIMITS.local}″`,
      color: colorToken("ocean"),
    },
    {
      value: RUNOFF_LIMITS.inland,
      color: colorToken("chart-warm"),
    },
  ], []);
  const hasRunoff = [localRain, inlandRain, localTotals, inlandTotals].some(
    (series) => series.some((day) => (day.total ?? 0) > 0),
  );
  return (
    <section className="card" id="bbCard" aria-label={location.name}>
      {runoff.warning && (
        <p
          className="runoff-warn"
          title="Swimming may be unsafe after more than 0.25 inches of local rain in the last 2 days or over 1 inch of inland rain in the last 4 days, because runoff can carry fertilizer and contribute to possible algae blooms."
          tabIndex={0}
        >
          {`Runoff warning: ${warningDetails}`}
        </p>
      )}
      {hasRunoff && (
        <div className="runoff-section">
          <Chart
            title={`${location.name} Runoff Forecast`}
            summary={`Local last 2 days: ${number(runoff.local.total, 2)} in · Inland last 4 days: ${number(runoff.inland.total, 2)} in`}
            label="Local and inland rain, rolling totals and runoff thresholds"
            tooltipUnit="in"
            daily
            visibleScale
            samples={samples}
            today={today}
            timeline={timeline}
            datasets={runoffSeries}
            type="bar"
            minimum={0}
            height={240}
            thresholds={runoffThresholds}
          />
        </div>
      )}
      <Status result={query.data} pending={pending} />
      <div className="swim-chart">
        {swimSamples.some((row) => row.height != null || row.windSpeed != null) ? (
          <Chart
            title={`${location.name} Tides and Wind`}
            label={`${daily ? "Daily maximum tide height" : "Hourly tide height"} and ${daily ? "average daily" : "hourly"} wind speed`}
            description={daily ? "Daily maximum tide height and average wind speed." : "Tide height in feet relative to MLLW. Wind speed in miles per hour. High and low tide times are estimated from hourly readings."}
            markers={daily ? [] : markers}
            samples={swimSamples}
            today={today}
            timeline={timeline}
            datasets={swimSeries}
          />
        ) : (
          <div className="chart-placeholder">
            <h3>{location.name} Tides and Wind</h3>
            {pending ? <Skeleton wide /> : "Tide and wind data unavailable."}
          </div>
        )}
      </div>
      <WaterTemperature bundle={bundle} today={today} timeline={timeline} pending={pending} />
      {showFixedRuler && <DateRuler today={today} timeline={timeline} fixed />}
    </section>
  );
}

function WaterTemperature({ bundle, today, timeline, pending }: {
  bundle?: Bundle;
  today: string;
  timeline: ForecastTimeline;
  pending: boolean;
}) {
  const date = useSummaryDate(today, timeline);
  const water = bundle && waterForDay(bundle, date);
  return (
    <div className="water-temp">
      Water temp:{" "}
      <strong>
        <Value
          value={water ? `${number(water.mean_temperature_f, 1)}°F` : "—"}
          pending={pending}
        />
      </strong>
    </div>
  );
}

function Region({
  location,
  date,
  range,
  onNavigate,
}: {
  location: Location;
  date: string;
  range: Range;
  onNavigate: (id: string) => void;
}) {
  const q = useLocation(location, range),
    bundle = q.data?.bundle || emptyBundle(),
    hours = weatherDay(bundle, date),
    temp = extrema(hours.map((r) => r.temperature_f));
  const codes = hours
      .map((r) => r.weather_code)
      .filter((v): v is number => v != null),
    code = codes.length ? Math.max(...codes) : null;
  const rain = hours.map((r) => r.rainfall_in);
  const recorded =
    date <= pstDate()
      ? observedRain(bundle, midnight(date), midnight(shiftDate(date, 1)))
      : null;
  const amount = recorded
    ? recorded.total
    : rain.some((v) => v != null)
      ? rain.reduce<number>((a, v) => a + (v ?? 0), 0)
      : null;
  const partial = recorded ? !recorded.complete : rain.some((v) => v == null);
  return (
    <a
      className={`region-item ${regionWeatherClass(code, amount)}`}
      href={`/${location.id}`}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
          return;
        e.preventDefault();
        onNavigate(location.id);
      }}
    >
      <span className="name">{location.short || location.name}</span>
      <span className="temps">
        {temp ? (
          `${number(temp.max)}°/${number(temp.min)}°`
        ) : q.isFetching ? (
          <Skeleton />
        ) : (
          "—"
        )}
      </span>
      <span className="precip" title={partial ? "Partial total" : undefined}>
        {amount != null ? `${partial ? "≥" : ""}${number(amount, 2)}″` : "—"}
      </span>
    </a>
  );
}
function ForecastModeButton({ daily, onToggle }: { daily: boolean; onToggle: () => void }) {
  return <button className="forecast-mode-toggle" type="button" onClick={onToggle} aria-label={`Switch to ${daily ? "hourly" : "daily"} forecast`}>{daily ? "hourly" : "daily"}</button>;
}

function ForecastHeading({ location, today, timeline, daily, onToggle }: {
  location: Location;
  today: string;
  timeline: ForecastTimeline;
  daily: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="region-heading">
      <h2>{location.name}</h2>
      <DateRuler today={today} timeline={timeline} />
      <ForecastModeButton daily={daily} onToggle={onToggle} />
    </div>
  );
}

function RegionalTemperatures({ today, range, timeline, onNavigate }: {
  today: string;
  range: Range;
  timeline: ForecastTimeline;
  onNavigate: (id: string) => void;
}) {
  const date = useSummaryDate(today, timeline);
  const groups = [...new Set(LOCATIONS.map((location) => location.group))];
  return (
    <section className="card full" id="regCard" aria-labelledby="regions-heading">
      <h2 id="regions-heading">Regional Temps</h2>
      <div id="regionContainer">
        {groups.map((group) => (
          <div className="region-group" key={group}>
            <h3 className="group-title">{group}</h3>
            <div className="region-row">
              {LOCATIONS.filter((location) => location.group === group).map((location) => (
                <Region key={location.id} location={location} date={date} range={range} onNavigate={onNavigate} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function App() {
  const [today, setToday] = useState(pstDate());
  const [timeline] = useState(createForecastTimeline);
  const [daily, setDaily] = useState(false);
  const [regionId, setRegionId] = useState(window.location.pathname.slice(1));
  const [mapSearch, setMapSearch] = useState(window.location.search);
  const region = LOCATIONS.find((l) => l.id === regionId) || LOCATIONS[0],
    spot = SWIM_SPOTS[region.id],
    inland = region.id === "encinitas" ? region : INLAND;
  // Inland runoff needs four days of measurements before the earliest visible date.
  const range = useMemo(() => ({
    from: shiftDate(today, -HISTORY_DAYS - 4),
    to: shiftDate(today, FORECAST_DAYS),
  }), [today]);
  useEffect(() => {
    const timer = setInterval(() => setToday(pstDate()), 60000);
    const pop = () => {
      setRegionId(window.location.pathname.slice(1));
      setMapSearch(window.location.search);
    };
    window.addEventListener("popstate", pop);
    return () => {
      clearInterval(timer);
      window.removeEventListener("popstate", pop);
    };
  }, []);
  useEffect(() => {
    document.title = regionId ? `${region.name} — WeatherDash` : "WeatherDash";
  }, [regionId]);
  useEffect(() => {
    if (!regionId) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      const dx = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
      if (!dx || (!event.shiftKey && Math.abs(dx) < Math.abs(event.deltaY))) return;
      event.preventDefault();
      const chart = document.querySelector<HTMLElement>(".forecast-chart canvas");
      const width = Math.max(1, (chart?.clientWidth ?? window.innerWidth));
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? width : 1;
      timeline.moveTo(timeline.position + dx * unit * timeline.span / width);
    };
    window.addEventListener("wheel", wheel, { passive: false });
    return () => window.removeEventListener("wheel", wheel);
  }, [regionId, timeline]);
  function navigate(id: string) {
    history.pushState(null, "", `/${id}`);
    setRegionId(id);
    setMapSearch("");
    window.scrollTo({
      top: 0,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  }
  return (
    <>
      <header>
        <h1>
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              navigate("");
            }}
          >
            EricWeather
          </a>
        </h1>
        {regionId && (
          <div className="header-actions">
            {regionId && (
              <a
                className="back-btn"
                href="/"
                onClick={(e) => {
                  e.preventDefault();
                  navigate("");
                }}
              >
                All regions
              </a>
            )}
          </div>
        )}
      </header>
      <main id="main">
        {regionId ? <>
          <span className="visually-hidden" id="forecast-instructions">
            Use the left and right arrow keys when a chart is focused to change dates.
          </span>
          <ForecastHeading location={region} today={today} timeline={timeline} daily={daily} onToggle={() => setDaily((value) => !value)} />
          <div className="card-grid">
            <Daylight location={region} today={today} range={range} timeline={timeline} daily={daily} />
            <Swim location={spot} inland={inland} today={today} range={range} timeline={timeline} daily={daily} showFixedRuler />
            <RegionalTemperatures today={today} range={range} timeline={timeline} onNavigate={navigate} />
          </div>
        </> : <MapPage search={mapSearch} range={range} onRegionChange={(id) => {
          const search = `?region=${id}`;
          history.pushState(null, "", `/${search}`);
          setMapSearch(search);
        }} />}
      </main>
    </>
  );
}
