import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCATIONS, SF_MAP_BOUNDS, WEATHER_REGIONS } from "../src/config.ts";
import { emptyBundle } from "../shared/model.ts";
import { weatherCoverage } from "../shared/current-weather.ts";
import { pst, pstDate, shiftDate } from "../shared/time.ts";
import { loadLocation, type WeatherResult } from "../src/data/repository.ts";

const range = () => weatherCoverage(Date.now());
const tomorrow = () => shiftDate(pstDate(), 1);
const location = LOCATIONS.find((entry) => entry.id === "encinitas")!;
const pointResponse = () => ({
  latitude: location.lat,
  longitude: location.lon,
  hourly_units: {
    temperature_2m: "°F", rain: "inch", showers: "inch", wind_speed_10m: "mp/h",
  },
  hourly: {
    time: [`${tomorrow()}T08:00`],
    temperature_2m: [65], uv_index: [2], rain: [0], showers: [0],
    wind_speed_10m: [2], wind_direction_10m: [90],
  },
  daily: {
    time: [pstDate()],
    sunrise: [`${pstDate()}T06:50`],
    sunset: [`${pstDate()}T16:57`],
  },
});
const saved = () => ({
  ...emptyBundle(),
  hourly_weather: [{
    latitude_e6: Math.round(location.lat * 1e6),
    longitude_e6: Math.round(location.lon * 1e6),
    hour_pst: `${tomorrow()}T08:00:00-08:00`,
    data_kind: "forecast",
    source_id: "saved",
    source_retrieved_at_pst: pst(),
    temperature_f: 20,
  }],
});

test("a DB response on cooldown serves the saved data without calling providers", async () => {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith("/api/weather?")) return Response.json(saved());
    if (url === "/api/weather-refresh?region=san-diego") return Response.json({ refresh: false });
    throw new Error("unexpected request");
  };
  const result = await loadLocation(location, range(), { fetcher });
  assert.equal(result.bundle.hourly_weather[0].temperature_f, 20);
  assert.deepEqual(requests.map((url) => url.split("?")[0]), ["/api/weather", "/api/weather-refresh"]);
});

test("a region claim shares provider work across location queries and rereads saved results", async () => {
  let claims = 0;
  let pointRequests = 0;
  let noaaRequests = 0;
  let marineRequests = 0;
  let completion = false;
  const uploads: any[] = [];
  const progress: WeatherResult[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("/api/weather?"))
      return Response.json(uploads.find((upload) => upload.location.latitude_e6 === Math.round(location.lat * 1e6)) ?? saved());
    if (url.startsWith("/api/weather-refresh?")) {
      if (new Headers(init?.headers).has("X-Weather-Refresh")) {
        assert(Number(new Headers(init?.headers).get("X-Open-Meteo-Retry-At")) > Date.now() + 7_000_000);
        completion = true;
        return Response.json({ refresh: false });
      }
      claims++;
      return Response.json({ refresh: true, token: "test-claim", openMeteo: true, ...range() });
    }
    if (url === "/api/weather") {
      assert.equal(new Headers(init?.headers).get("X-Weather-Refresh"), "test-claim");
      uploads.push(JSON.parse(String(init?.body)));
      return Response.json({ saved: true });
    }
    if (url.startsWith("https://api.open-meteo.com/")) {
      pointRequests++;
      assert.equal(new URL(url).searchParams.get("latitude")?.split(",").length, 2);
      return Response.json([pointResponse(), pointResponse()]);
    }
    if (url.startsWith("https://api.weather.gov/")) return Response.json({ features: [] });
    if (url.startsWith("https://marine-api.open-meteo.com/")) {
      marineRequests++;
      return new Response(null, { status: 429, headers: { "Retry-After": "7200" } });
    }
    if (url.startsWith("https://api.tidesandcurrents.noaa.gov/")) {
      noaaRequests++;
      const body = url.includes("product=predictions") ? { predictions: [] } : { data: [] };
      return Response.json(body);
    }
    throw new Error(`unexpected request ${url}`);
  };
  const [result] = await Promise.all([
    loadLocation(location, range(), { fetcher, onData: (value) => progress.push(value) }),
    loadLocation(WEATHER_REGIONS["san-diego"].waterLocations[0], range(), { fetcher }),
  ]);
  assert.equal(progress[0].bundle.hourly_weather[0].temperature_f, 20);
  assert.equal(result.bundle.hourly_weather[0].temperature_f, 65);
  assert.deepEqual(result.failedSources, ["Marine forecast"]);
  assert.equal(result.writeFailed, false);
  assert.equal(claims, 1);
  assert.equal(pointRequests, 1);
  assert.equal(noaaRequests, 3);
  assert.equal(marineRequests, 1);
  assert.equal(uploads.length, 2);
  assert.equal(completion, true);
});

test("an unavailable D1 read cannot trigger provider traffic", async () => {
  const fetcher: typeof fetch = async (input) => {
    assert.match(String(input), /^\/api\/weather\?/);
    return new Response(null, { status: 503 });
  };
  const result = await loadLocation(location, range(), { fetcher });
  assert.equal(result.databaseAvailable, false);
  assert.deepEqual(result.bundle, emptyBundle());
});

test("the grid uses one upstream request for multiple days and aligns midnight rain", async () => {
  const { fetchForecastGrids, gridPoints } = await import("../src/data/forecast-grid.ts");
  const { HOUR, midnight } = await import("../shared/time.ts");
  const from = pstDate();
  const to = shiftDate(from, 1);
  const start = Date.parse(midnight(from));
  const stamps = Array.from({ length: 49 }, (_, index) => pst(start + index * HOUR).slice(0, 16));
  let requests = 0;
  const fetcher: typeof fetch = async (input) => {
    requests++;
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("start_hour"), stamps[0]);
    assert.equal(url.searchParams.get("end_hour"), stamps[48]);
    const value = {
      hourly: {
        time: stamps,
        cloud_cover: Array(49).fill(50),
        rain: Array.from({ length: 49 }, (_, i) => i / 100),
        showers: Array(49).fill(0),
      },
    };
    return Response.json(Array(gridPoints.length).fill(value));
  };
  const [first, last] = await fetchForecastGrids(SF_MAP_BOUNDS, from, to, fetcher);
  assert.equal(requests, 1);
  assert.equal(first.frames["23"].rain[0], .24);
  assert.equal(last.frames["23"].rain[0], .48);
});
