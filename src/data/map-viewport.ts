import type { Map as MapLibreMap } from "maplibre-gl";

export type MapExtent = { west: number; south: number; east: number; north: number };

export function mapViewport(view: MapLibreMap): MapExtent {
  const { clientWidth: width, clientHeight: height } = view.getCanvas();
  const topLeft = view.unproject([0, 0]);
  const bottomRight = view.unproject([width, height]);
  return { west: topLeft.lng, north: topLeft.lat, east: bottomRight.lng, south: bottomRight.lat };
}

export function extentInWorld([west, south, east, north]: readonly number[], longitude: number): MapExtent {
  const offset = 360 * Math.round((longitude - (west + east) / 2) / 360);
  return { west: west + offset, south, east: east + offset, north };
}

export function extentIntersects(a: MapExtent, b: MapExtent) {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}
