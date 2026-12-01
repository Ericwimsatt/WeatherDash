import type { ExpressionSpecification, FillLayerSpecification, FilterSpecification, ImageSourceSpecification, LayerSpecification, RasterLayerSpecification, SourceSpecification, StyleSpecification } from "maplibre-gl";
import sfTerrain from "../assets/maps/sf-terrain.geojson?url";
import content from "./basemap-content.json";
import sfTerrainRecipe from "./sf-terrain.json";

export const mapRegions = [
  { id: "san-francisco", name: "San Francisco", bounds: [-122.544, 37.696, -122.346, 37.833], detail: [-123.08, 36.96, -121.66, 38.32] },
  { id: "tahoe", name: "Lake Tahoe", bounds: [-120.29, 38.82, -119.86, 39.28], detail: [-120.52, 38.58, -119.67, 39.50] },
  { id: "san-diego", name: "San Diego", bounds: [-117.37, 32.65, -117.08, 33.09], detail: [-117.77, 32.48, -116.70, 33.38] },
] satisfies { id: string; name: string; bounds: [number, number, number, number]; detail: [number, number, number, number] }[];
export const leanBasemapRegion = "san-francisco";

export function mapRegion(search: string) {
  const id = new URLSearchParams(search).get("region");
  return mapRegions.find(region => region.id === id) ?? mapRegions[0];
}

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

function mapDataRoot(origin: string) {
  const root = new URL(import.meta.env.VITE_MAP_DATA_URL || "/map-data/", origin);
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  return root;
}

export function mapArchiveUrl(origin: string, id: string) {
  const filename = id === leanBasemapRegion ? "san-francisco-lean-v1" : id;
  return new URL(`${filename}.pmtiles`, mapDataRoot(origin)).href;
}

export function regionalTerrain(origin: string) {
  const root = mapDataRoot(origin);
  return mapRegions.map(({ id, detail }) => {
    const terrainId = `${id}-terrain`;
    const minZoom = 7;
    const opacity: ExpressionSpecification = ["interpolate", ["linear"], ["zoom"], 7, 0, 9, 1];
    if (id === "san-francisco") {
      const [west, south, east, north] = sfTerrainRecipe.bounds;
      const source: SourceSpecification = { type: "geojson", data: sfTerrain, maxzoom: 14 };
      const layer: FillLayerSpecification = {
        id: terrainId, type: "fill", source: terrainId, minzoom: minZoom,
        layout: { "fill-sort-key": ["get", "park"] },
        paint: {
          "fill-color": ["to-color", ["match", ["get", "park"], 1,
            ["at", ["get", "tier"], ["literal", sfTerrainRecipe.park]],
            ["at", ["get", "tier"], ["literal", sfTerrainRecipe.land]]]],
          "fill-opacity": opacity,
        },
      };
      return { bounds: { west, south, east, north }, source, layer, before: `${id}-water`, minZoom };
    }
    const [west, south, east, north] = detail;
    const source: ImageSourceSpecification = {
      type: "image",
      url: new URL(`${terrainId}.webp`, root).href,
      coordinates: [[west, north], [east, north], [east, south], [west, south]],
    };
    const layer: RasterLayerSpecification = {
      id: terrainId, type: "raster", source: terrainId, minzoom: minZoom,
      paint: { "raster-fade-duration": 0, "raster-opacity": opacity },
    };
    return { bounds: { west, south, east, north }, source, layer, before: `${id}-parks`, minZoom };
  });
}

export function basemapStyle(origin: string): StyleSpecification {
  const archive = (id: string) => `pmtiles://${mapArchiveUrl(origin, id)}`;
  const sources: Record<string, SourceSpecification> = {
    world: { type: "vector", url: archive("world"), attribution },
    "world-terrain": {
      type: "raster", url: archive("world-terrain"), tileSize: 256,
      attribution: '<a href="https://www.naturalearthdata.com/downloads/50m-raster-data/50m-shaded-relief/">Natural Earth relief</a>',
    },
  };
  const layers: LayerSpecification[] = [
    { id: "sea", type: "background", paint: { "background-color": water } },
    { id: "world-land", type: "fill", source: "world", "source-layer": "earth", paint: { "fill-color": land } },
  ];
  for (const { id, detail } of mapRegions) {
    sources[id] = { type: "vector", url: archive(id), bounds: detail, attribution };
    if (id !== leanBasemapRegion) {
      sources[`${id}-roads`] = { type: "vector", url: archive(id), bounds: detail, maxzoom: 10 };
    }
    layers.push({ id: `${id}-land`, type: "fill", source: id, "source-layer": "earth", paint: { "fill-color": land } });
  }
  layers.push(
    { id: "world-terrain", type: "raster", source: "world-terrain",
      paint: { "raster-fade-duration": 0, "raster-opacity": .82 } },
    { id: "world-water", type: "fill", source: "world", "source-layer": "water", filter: polygonOnly, paint: { "fill-color": water } },
  );

  for (const { id } of mapRegions) {
    const roadSource = id === leanBasemapRegion ? id : `${id}-roads`;
    layers.push(
      { id: `${id}-parks`, type: "fill", source: id, "source-layer": "landuse",
        filter: ["in", ["get", "kind"], ["literal", sfTerrainRecipe.parkKinds]],
        paint: { "fill-color": "#cdd9ba", "fill-opacity": .56 } },
      { id: `${id}-water`, type: "fill", source: id, "source-layer": "water", filter: polygonOnly, paint: { "fill-color": water } },
      { id: `${id}-river`, type: "line", source: id, "source-layer": "water",
        filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#a8ccd7", "line-width": 1 } },
      { id: `${id}-beach`, type: "fill", source: id, "source-layer": "landuse",
        filter: ["==", ["get", "kind"], "beach"], paint: { "fill-color": "#e5cd9e" } },
      { id: `${id}-main-road`, type: "line", source: roadSource, "source-layer": "roads",
        filter: ["all", majorRoads, ["!", interstate]],
        layout: lineJoins,
        paint: {
          "line-color": "#c6b08a",
          "line-width": ["interpolate", ["linear"], ["zoom"], 7, .35, 11, 1.1],
          "line-opacity": .78,
        } },
      { id: `${id}-interstate-outline`, type: "line", source: roadSource, "source-layer": "roads",
        filter: ["all", majorRoads, interstate],
        layout: lineJoins,
        paint: {
          "line-color": "#b9a584",
          "line-width": ["interpolate", ["linear"], ["zoom"], 7, 1.8, 11, 4.9],
          "line-opacity": .85,
        } },
      { id: `${id}-interstate`, type: "line", source: roadSource, "source-layer": "roads",
        filter: ["all", majorRoads, interstate],
        layout: lineJoins,
        paint: {
          "line-color": "#fffdf6",
          "line-width": ["interpolate", ["linear"], ["zoom"], 7, 1.05, 11, 3.5],
        } },
    );
  }

  for (const id of ["world", ...mapRegions.map(region => region.id)]) {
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
