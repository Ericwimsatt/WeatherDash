import masks from "../data/temperature-land.json" with { type: "json" };
import sfLocations from "../src/assets/maps/sf-locations.ts";
import { SF_NEIGHBORHOOD_ZOOM, inSanFrancisco, temperatureTiles, tileCoordinate, tileKey, type TemperatureTile } from "../shared/map-temperature.ts";

type Anchor = Pick<import("../shared/map-temperature.ts").TemperaturePoint, "id" | "lat" | "lon" | "coastal" | "name">;
const GRID = 4;
const MASK_OFFSETS = [.5, .25, .75, .05, .95];
const SF_NEIGHBORHOODS = new Set([
  "presidio", "outerRichmond", "marina", "marketStreet", "outerSunset",
  "noeValley", "westPortal", "excelsior", "bayview",
]);
const neighborhoods = sfLocations.filter(point => SF_NEIGHBORHOODS.has(point.id))
  .map(point => ({
    point: { ...point, id: `sf:${point.id}`, coastal: point.lon < -122.46 || point.lat > 37.79 },
    tile: tileKey(temperatureTiles({
      west: point.lon, east: point.lon + .000001, south: point.lat, north: point.lat + .000001,
    }, SF_NEIGHBORHOOD_ZOOM)[0]),
  }));

function isLand(lat: number, lon: number) {
  const region = masks.california;
  const mask = lon >= region.west && lon < region.east && lat >= region.south && lat < region.north
    ? region : masks.global;
  const x = Math.floor((lon - mask.west) * mask.resolution);
  const row = mask.rows[Math.floor((lat - mask.south) * mask.resolution)];
  if (!row) return false;
  let low = 0, high = row.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (row[middle] <= x) low = middle + 1;
    else high = middle;
  }
  return low % 2 !== 0;
}

function anchor(tile: TemperatureTile, column: number, row: number): Anchor | undefined {
  for (const dy of MASK_OFFSETS) {
    for (const dx of MASK_OFFSETS) {
      const { lat, lon } = tileCoordinate(tile, (column + dx) / GRID, (row + dy) / GRID);
      if (!isLand(lat, lon)) continue;
      const latitudeStep = 9 / 111;
      const longitudeStep = latitudeStep / Math.cos(lat * Math.PI / 180);
      const coastal = !isLand(lat + latitudeStep, lon) || !isLand(lat - latitudeStep, lon) ||
        !isLand(lat, (lon + longitudeStep + 540) % 360 - 180) ||
        !isLand(lat, (lon - longitudeStep + 540) % 360 - 180);
      return {
        id: `${tileKey(tile)}:${column},${row}`,
        lat: Number(lat.toFixed(5)),
        lon: Number(lon.toFixed(5)),
        coastal,
      };
    }
  }
}

export function temperatureAnchors(tile: TemperatureTile) {
  const points = [];
  for (let row = 0; row < GRID; row++) {
    for (let column = 0; column < GRID; column++) {
      const point = anchor(tile, column, row);
      if (point) points.push(point);
    }
  }
  if (tile.z !== SF_NEIGHBORHOOD_ZOOM) return points;
  const sf = neighborhoods.filter(entry => entry.tile === tileKey(tile)).map(entry => entry.point);
  if (!sf.length) return points;
  return [...sf, ...points.filter(point => !inSanFrancisco(point.lon, point.lat))].slice(0, GRID ** 2);
}
