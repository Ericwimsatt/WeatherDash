import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequestGet, onRequestPost } from "../functions/api/weather.ts";
import { onRequestPost as claimRefresh, onRequestGet as refreshStatus } from "../functions/api/weather-refresh.ts";
import { onRequestGet as readGrid, onRequestPost as writeGrid } from "../functions/api/weather-grid.ts";
import { GRID_POINTS } from "../shared/weather-grid.ts";
import { HOUR, pst, pstDate, pstHour, shiftDate } from "../shared/time.ts";
// Exercise the actual handler and prepared SQL against SQLite, not a canned DB response.
function setup() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys=ON");
  sqlite.exec(
    readFileSync(
      new URL("../migrations/0001_weather.sql", import.meta.url),
      "utf8",
    ),
  );
  sqlite.exec(readFileSync(new URL("../migrations/0002_weather_refresh.sql", import.meta.url), "utf8"));
  function prepare(sql: string) {
    let values: any[] = [];
    const statement: any = {
      bind(...v: any[]) {
        values = v;
        return statement;
      },
      all: async () => execute(),
      first: async (column?: string) => {
        const row = sqlite.prepare(sql).get(...values);
        return (column && row ? row[column] : row) ?? null;
      },
      run: async () => execute(),
    };
    function execute() {
      const s = sqlite.prepare(sql);
      if (/^\s*SELECT/i.test(sql))
        return {
          results: s.all(...values),
          meta: { changes: 0 },
          success: true,
        };
      const result = s.run(...values);
      return {
        results: [],
        meta: { changes: Number(result.changes) },
        success: true,
      };
    }
    statement.execute = execute;
    return statement;
  }
  const db: any = {
    prepare,
    batch: async (statements: any[]) => {
      sqlite.exec("BEGIN");
      try {
        const result = statements.map((s) => s.execute());
        sqlite.exec("COMMIT");
        return result;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return { sqlite, env: { DB: db } };
}
const base = () => ({
  location: { latitude_e6: 37781100, longitude_e6: -122463500 },
  hourly_tides: [],
  daily_water_temperature: [],
  daily_sun_times: [],
  sources: [
    {
      id: "nws:KSFO",
      provider: "nws",
      dataset: "station_observations",
      station_id: "KSFO",
    },
  ],
  hourly_weather: [
    {
      latitude_e6: 37781100,
      longitude_e6: -122463500,
      hour_pst: pstHour(Date.now() - HOUR),
      data_kind: "observation",
      source_id: "nws:KSFO",
      temperature_f: 58,
      source_retrieved_at_pst: pst(),
    },
  ],
});
const baseUrl = "https://weatherdash.pages.dev";

function claim(env: any, region = "bay-area", token?: string, retryAt?: number) {
  return claimRefresh({
    env,
    request: new Request(`${baseUrl}/api/weather-refresh?region=${region}`, {
      method: "POST",
      headers: token ? {
        "X-Weather-Refresh": token,
        ...(retryAt ? { "X-Open-Meteo-Retry-At": String(retryAt) } : {}),
      } : {},
    }),
  } as any);
}

async function tokenFor(env: any) {
  const response = await claim(env);
  assert.equal(response.status, 200);
  const { token } = await response.json() as { token: string };
  assert.ok(token);
  return token;
}

async function post(env: any, body: any, headers: Record<string, string> = {}) {
  return onRequestPost({
    env,
    request: new Request("https://weatherdash.pages.dev/api/weather", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  } as any);
}
test("snapshots and legacy weather coexist without overwriting production rows", async () => {
  const { sqlite, env } = setup();
  const token = await tokenFor(env);
  const headers = { "X-Weather-Refresh": token };
  const input = base();
  const observation = input.hourly_weather[0];
  sqlite.exec(`
    INSERT INTO locations VALUES(37781100,-122463500,'Inner Richmond','San Francisco');
    INSERT INTO data_sources(id,provider,dataset) VALUES('om:forecast:37.78:-122.46','open_meteo','forecast');
    INSERT INTO data_sources(id,provider,dataset,station_id) VALUES('nws:KSFO','nws','station_observations','KSFO');
  `);
  const insertLegacy = sqlite.prepare(`
    INSERT INTO hourly_weather(latitude_e6,longitude_e6,hour_pst,data_kind,source_id,
      temperature_f,source_retrieved_at_pst,updated_at_pst) VALUES(?,?,?,?,?,?,?,?)
  `);
  insertLegacy.run(37781100, -122463500, observation.hour_pst, "forecast", "om:forecast:37.78:-122.46", 60, pst(), pst());
  insertLegacy.run(37781100, -122463500, observation.hour_pst, "observation", "nws:KSFO", 55, pst(Date.now() - HOUR), pst());
  const response = await post(env, input, headers);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await post(env, input, headers)).status, 409);
  const read = () => onRequestGet({
    env,
    request: new Request(
      `${baseUrl}/api/weather?lat_e6=37781100&lon_e6=-122463500&from=${observation.hour_pst.slice(0,10)}&to=${pstDate()}`,
    ),
  } as any);
  const saved = await read();
  assert.equal(saved.status, 200);
  const body: any = await saved.json();
  assert.equal(body.hourly_weather.length, 1);
  assert.equal(body.hourly_weather[0].temperature_f, 58);
  assert.equal(body.hourly_weather[0].data_kind, "observation");
  assert.equal(body.sources[0].id, "nws:KSFO");
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM hourly_weather").get()?.count, 2);
  assert.equal(sqlite.prepare("SELECT temperature_f FROM hourly_weather WHERE source_id='nws:KSFO'").get()?.temperature_f, 55);

  sqlite.prepare("UPDATE hourly_weather SET temperature_f=61, source_retrieved_at_pst=? WHERE source_id='nws:KSFO'")
    .run(pst(Date.now() + HOUR));
  const updated: any = await (await read()).json();
  assert.equal(updated.hourly_weather[0].temperature_f, 61);
  sqlite.close();
});

test("concurrent claims have one winner per region and completion does not reset the cooldown", async () => {
  const { sqlite, env } = setup();
  const responses = await Promise.all([claim(env), claim(env), claim(env, "san-diego")]);
  const states = await Promise.all(responses.map((response) => response.json())) as any[];
  assert.equal(states.filter((state) => state.refresh).length, 2);
  const active = states.find((state) => state.refresh);
  assert.ok(states.some((state) => !state.refresh && state.refreshing));
  assert.equal((await claim(env, "bay-area", active.token, Date.now() + 2 * HOUR)).status, 200);
  const status = await refreshStatus({
    env, request: new Request(`${baseUrl}/api/weather-refresh?region=bay-area`),
  } as any);
  assert.deepEqual(await status.json(), { refreshing: false });
  assert.deepEqual(await (await claim(env)).json(), { refresh: false, refreshing: false });
  sqlite.prepare("UPDATE weather_refresh SET attempted_at=? WHERE region='bay-area'").run(Date.now() - HOUR);
  const next = await (await claim(env)).json() as any;
  assert.equal(next.refresh, true);
  assert.equal(next.openMeteo, false);
  assert.notEqual(next.token, active.token);
  assert.equal((await post(env, base(), { "X-Weather-Refresh": active.token })).status, 409);
  sqlite.prepare("UPDATE weather_refresh SET expires_at=? WHERE region='bay-area'").run(Date.now() - 1);
  assert.equal((await post(env, base(), { "X-Weather-Refresh": next.token })).status, 409);
  assert.equal((await (await claim(env)).json() as any).refresh, false);
  sqlite.close();
});

test("grid uploads require a region claim and serve the latest version only", async () => {
  const { sqlite, env } = setup();
  sqlite.prepare(`
    INSERT INTO weather_grid(region,grid_version,date_pst,refresh_started_at,payload)
    VALUES ('bay-area',1,?,0,'{}')
  `).run(shiftDate(pstDate(), -1));
  const token = await tokenFor(env);
  const date = shiftDate(pstDate(), 1);
  const url = `${baseUrl}/api/weather-grid?region=bay-area&date=${date}`;
  const grid = { date, frames: { 0: { cloud: Array(GRID_POINTS).fill(40), rain: Array(GRID_POINTS).fill(0) } } };
  const put = (value: unknown, claimToken: string) => writeGrid({
    env,
    request: new Request(url, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Weather-Refresh": claimToken },
      body: JSON.stringify(value),
    }),
  } as any);
  assert.equal((await put(grid, "wrong")).status, 409);
  assert.equal((await put({ ...grid, frames: { 0: { cloud: [0], rain: [0] } } }, token)).status, 400);
  assert.equal((await put(grid, token)).status, 200);
  const read = await readGrid({ env, request: new Request(url) } as any);
  assert.deepEqual(await read.json(), { grid });
  assert.deepEqual(
    { ...sqlite.prepare("SELECT count(*) AS count, provider, data_kind FROM weather_grid").get() },
    { count: 1, provider: "open_meteo", data_kind: "forecast" },
  );
  sqlite.close();
});

test("API rejects cross-origin writes, invented stations, unknown coordinates and invalid fields", async () => {
  const { sqlite, env } = setup();
  const headers = { "X-Weather-Refresh": await tokenFor(env) };
  assert.equal((await post(env, base(), { ...headers, Origin: "https://other.example" })).status, 403);
  assert.equal((await post(env, base())).status, 409);
  const station = base();
  station.sources[0].station_id = "FAKE";
  assert.equal((await post(env, station, headers)).status, 400);
  const location = base();
  location.location.latitude_e6 = 0;
  assert.equal((await post(env, location, headers)).status, 400);
  const extra = base();
  (extra.hourly_weather[0] as any).arbitrary_sql = "DROP TABLE locations";
  assert.equal((await post(env, extra, headers)).status, 400);
  assert.equal(sqlite.prepare("SELECT count(*) as n FROM weather_current").get()!.n, 0);
  sqlite.close();
});

test("API exposes a missing binding as recoverable 503 and rejects oversized bodies", async () => {
  assert.equal((await post({}, base())).status, 503);
  const { sqlite, env } = setup();
  const response = await onRequestPost({
    env,
    request: new Request(`${baseUrl}/api/weather`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Weather-Refresh": await tokenFor(env) },
      body: " ".repeat(384 * 1024 + 1),
    }),
  } as any);
  assert.equal(response.status, 413);
  sqlite.close();
});
