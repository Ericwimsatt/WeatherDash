import assert from "node:assert/strict";
import { test } from "node:test";
import { SF_NEIGHBORHOOD_BOUNDS, temperatureTiles, tileKey, temperatureReading, type TemperaturePoint } from "../shared/map-temperature.ts";
import { temperatureAnchors } from "../server/temperature-land.ts";
import { selectTemperatureLabels } from "../src/components/map-temperature-layer.ts";
import { temperatureRequestKeys } from "../src/data/map-temperature.ts";
import { HOUR } from "../shared/time.ts";

const bay = { west: -122.51, south: 37.72, east: -122.37, north: 37.80 };
const nepal = { west: 85.2, south: 27.66, east: 85.42, north: 27.84 };
const ocean = { west: -155, south: 1, east: -154.9, north: 1.1 };

test("automatic land sampling is stable in California and works outside the US", () => {
  for (const bounds of [bay, nepal]) {
    const tiles = temperatureTiles(bounds, 12);
    assert.ok(tiles.length);
    const samples = tiles.flatMap(temperatureAnchors);
    assert.ok(samples.some(({ lat, lon }) => lat >= bounds.south && lat <= bounds.north &&
      lon >= bounds.west && lon <= bounds.east));
    assert.deepEqual(samples, tiles.flatMap(temperatureAnchors));
  }
  assert.ok(temperatureTiles(bay, 12).flatMap(temperatureAnchors).some(point => point.coastal));
  assert.deepEqual(temperatureTiles(ocean, 12).flatMap(temperatureAnchors), []);
});

test("temperature requests are canonical on repeated world copies and sticky on small pans", () => {
  const keys = temperatureRequestKeys(bay, 11);
  assert.ok(keys.length);
  assert.deepEqual(temperatureRequestKeys({ ...bay, west: bay.west + 360, east: bay.east + 360 }, 11), keys);
  const shifted = temperatureRequestKeys({ ...bay, west: bay.west + .001, east: bay.east + .001 }, 11);
  assert.ok(keys.every(key => shifted.includes(key)));
  const crossing = temperatureTiles({ west: 179.9, south: -1, east: 180.1, north: 1 }, 6);
  assert.ok(crossing.some(tile => tile.x === 0) && crossing.some(tile => tile.x === 63));
  assert.equal(new Set(crossing.map(tileKey)).size, crossing.length);
});

function point(id: string, elevation: number, coastal = false): TemperaturePoint {
  return { id, lat: 0, lon: 0, elevation, coastal, firstHour: HOUR / 2,
    hourly: [54, 62, null], days: { "2026-12-03": { high: 64, low: 50 } } };
}

test("one UTC instant can be read from samples in fractional-offset time zones", () => {
  const sample = point("fractional", 100);
  assert.deepEqual(temperatureReading(sample, { hour: HOUR }), { high: 58, low: null });
  assert.equal(temperatureReading(sample, { hour: 2 * HOUR })?.high, null);
  assert.equal(temperatureReading(sample, { hour: 0 }), undefined);
});

test("labels retain a visible anchor through small pans and favor distinct weather zones", () => {
  const labels = [
    { point: point("coast", 30, true), x: 41, y: 200 },
    { point: point("other-coast", 50, true), x: 85, y: 200 },
    { point: point("mountain", 1500), x: 175, y: 200 },
    { point: point("valley", 90), x: 280, y: 200 },
  ].map(label => ({ ...label, zoom: 12, lon: 0, reading: { high: 64, low: 50 } }));
  const selected = selectTemperatureLabels(labels.map(label => ({ ...label, x: label.x - 12 })),
    new Set(["coast"]), 390, 400);
  assert.deepEqual(selected.map(label => label.point.id), ["coast", "valley", "mountain"]);
});


test("the SF neighborhood tier supplies nine named locations without exceeding a tile's sample budget", () => {
  const packs = temperatureTiles(SF_NEIGHBORHOOD_BOUNDS, 10).map(temperatureAnchors);
  assert.ok(packs.every(pack => pack.length <= 16));
  const neighborhoods = packs.flat().filter(point => point.id.startsWith("sf:"));
  assert.equal(neighborhoods.length, 9);
  assert.equal(new Set(neighborhoods.map(point => point.name)).size, 9);
});
