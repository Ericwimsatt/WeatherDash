import type { ExpressionSpecification, FillLayerSpecification, FilterSpecification, LayerSpecification, SourceSpecification, StyleSpecification } from "maplibre-gl";
import content from "./basemap-content.json";
import terrain from "./regional-terrain.json";

type Bounds = [number, number, number, number];
export const CALIFORNIA_BOUNDS = terrain.bounds as Bounds;
export const TERRAIN_MAX_ZOOM = terrain.maxZoom;
export const mapRegions = [
  { id: "san-francisco", name: "San Francisco", bounds: [-122.544, 37.696, -122.346, 37.833] },
  { id: "tahoe", name: "Lake Tahoe", bounds: [-120.29, 38.82, -119.86, 39.28] },
  { id: "san-diego", name: "San Diego", bounds: [-117.37, 32.65, -117.08, 33.09] },
] satisfies { id: string; name: string; bounds: Bounds }[];

const water = "#dceff5";
const polygonOnly: FilterSpecification = ["==", ["geometry-type"], "Polygon"];
const land = "#f0ede1";
const majorRoads: ExpressionSpecification = ["all",
  ["in", ["get", "kind_detail"], ["literal", content.roads]],
  ["<=", ["coalesce", ["get", "min_zoom"], content.roadMinZoomLimit], content.roadMinZoomLimit],
];
const interstate: ExpressionSpecification = ["==", ["get", "network"], "US:I"];
const lineJoins = { "line-cap": "round", "line-join": "round" } as const;

const attribution = '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

const previewTileRoot = "https://pub-9318404ca15547258665e9814502812e.r2.dev/v1/";
const archiveNames = {
  world: "world.pmtiles",
  lean: `california-lean-v${terrain.archiveVersion}.pmtiles`,
  terrain: `california-terrain-v${terrain.archiveVersion}.pmtiles`,
  grid: "california-relief-grid-49.pmtiles",
};

export function mapArchiveUrl(origin: string, kind: keyof typeof archiveNames) {
  const root = new URL(import.meta.env.VITE_MAP_DATA_URL ||
    (import.meta.env.DEV ? "/map-data/" : previewTileRoot), origin);
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  return new URL(archiveNames[kind], root).href;
}

export const terrainPaint: FillLayerSpecification["paint"] = {
  "fill-color": ["to-color", ["match", ["get", "park"], 1,
    ["at", ["get", "tier"], ["literal", terrain.park]],
    ["at", ["get", "tier"], ["literal", terrain.land]]]],
  "fill-opacity": ["interpolate", ["linear"], ["zoom"], 7, 0, 9, 1],
  "fill-opacity-transition": { duration: 0, delay: 0 },
};

export function basemapStyle(origin: string): StyleSpecification {
  const archive = (kind: "world" | "lean") => `pmtiles://${mapArchiveUrl(origin, kind)}`;
  const sources: Record<string, SourceSpecification> = {
    world: { type: "vector", url: archive("world"), attribution },
    california: { type: "vector", url: archive("lean"), bounds: CALIFORNIA_BOUNDS, attribution },
  };
  const layers: LayerSpecification[] = [
    { id: "sea", type: "background", paint: { "background-color": water } },
    { id: "world-land", type: "fill", source: "world", "source-layer": "earth", paint: { "fill-color": land } },
    { id: "california-land", type: "fill", source: "california", "source-layer": "earth", paint: { "fill-color": land } },
    { id: "world-water", type: "fill", source: "world", "source-layer": "water", filter: polygonOnly, paint: { "fill-color": water } },
    { id: "california-parks", type: "fill", source: "california", "source-layer": "landuse",
      filter: ["in", ["get", "kind"], ["literal", terrain.parkKinds]],
      paint: { "fill-color": "#cdd9ba", "fill-opacity": .56 } },
    { id: "california-water", type: "fill", source: "california", "source-layer": "water",
      filter: polygonOnly, paint: { "fill-color": water } },
    { id: "california-river", type: "line", source: "california", "source-layer": "water",
      filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#a8ccd7", "line-width": 1 } },
    { id: "california-beach", type: "fill", source: "california", "source-layer": "landuse",
      filter: ["==", ["get", "kind"], "beach"], paint: { "fill-color": "#f2df9b" } },
    { id: "california-main-road", type: "line", source: "california", "source-layer": "roads",
      filter: ["all", majorRoads, ["!", interstate]],
      layout: lineJoins,
      paint: {
        "line-color": "#d5c9af",
        "line-width": ["interpolate", ["linear"], ["zoom"], 7, .35, 11, 1.1],
        "line-opacity": .7,
      } },
    { id: "california-interstate", type: "line", source: "california", "source-layer": "roads",
      filter: ["all", majorRoads, interstate],
      layout: lineJoins,
      paint: {
        "line-color": "#fffdf6",
        "line-width": ["interpolate", ["linear"], ["zoom"], 7, 1.05, 11, 3.5],
      } },
  ];

  for (const id of ["world", "california"]) {
    const overview = id === "world";
    layers.push({
      id: `${id}-places`, type: "symbol", source: id, "source-layer": "places",
      ...(overview ? { maxzoom: 7 } : { minzoom: 7 }),
      filter: ["in", ["get", "kind_detail"], ["literal", overview
        ? ["country", "state", "city"] : content.regionalPlaces]],
      layout: {
        "text-field": ["coalesce", ["get", "name:en"], ["get", "name"]],
        "text-font": ["Noto Sans Regular"],
        "text-size": ["match", ["get", "kind_detail"], "city", 15, "town", 13, 11],
        "text-padding": 5,
        "symbol-sort-key": ["coalesce", ["get", "min_zoom"], 20],
      },
      paint: { "text-color": "#42382c", "text-halo-color": "#fff9ed", "text-halo-width": 1.25 },
    });
  }
  return {
    version: 8,
    glyphs: "https://protomaps.github.io/basemaps-assets/fonts/{fontstack}/{range}.pbf",
    sources,
    layers,
  };
}
