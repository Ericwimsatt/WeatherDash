import type { FilterSpecification, LayerSpecification, SourceSpecification, StyleSpecification } from "maplibre-gl";

export const mapRegions = [
  { id: "san-francisco", name: "San Francisco", bounds: [-122.544, 37.696, -122.346, 37.833], detail: [-123.08, 36.96, -121.66, 38.32] },
  { id: "tahoe", name: "Lake Tahoe", bounds: [-120.29, 38.82, -119.86, 39.28], detail: [-120.52, 38.58, -119.67, 39.50] },
  { id: "san-diego", name: "San Diego", bounds: [-117.37, 32.65, -117.08, 33.09], detail: [-117.77, 32.48, -116.70, 33.38] },
] satisfies { id: string; name: string; bounds: [number, number, number, number]; detail: [number, number, number, number] }[];

export function mapRegion(search: string) {
  const id = new URLSearchParams(search).get("region");
  return mapRegions.find(region => region.id === id) ?? mapRegions[0];
}

const water = "#dceff5";
const polygonOnly: FilterSpecification = ["==", ["geometry-type"], "Polygon"];
const land = "#f0ede1";
const reliefBounds = {
  tahoe: [-120.42, 38.75, -119.75, 39.36],
  "san-diego": [-117.55, 32.58, -116.89, 33.19],
};

const attribution = '<a href="https://protomaps.com">Protomaps</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

export function basemapStyle(origin: string): StyleSpecification {
  const root = new URL(import.meta.env.VITE_MAP_DATA_URL || "/map-data/", origin);
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  const archive = (id: string) => `pmtiles://${new URL(`${id}.pmtiles`, root)}`;
  const sources: Record<string, SourceSpecification> = {
    world: { type: "vector", url: archive("world"), attribution },
  };
  const layers: LayerSpecification[] = [
    { id: "sea", type: "background", paint: { "background-color": water } },
    { id: "world-land", type: "fill", source: "world", "source-layer": "earth", paint: { "fill-color": land } },
    { id: "world-water", type: "fill", source: "world", "source-layer": "water", filter: polygonOnly, paint: { "fill-color": water } },
  ];

  for (const { id, detail } of mapRegions) {
    sources[id] = { type: "vector", url: archive(id), bounds: detail, attribution };
    layers.push({ id: `${id}-land`, type: "fill", source: id, "source-layer": "earth", paint: { "fill-color": land } });
    if (id !== "san-francisco") {
      const relief = `${id}-relief`;
      const [west, south, east, north] = reliefBounds[id as keyof typeof reliefBounds];
      sources[relief] = {
        type: "image", url: new URL(`${relief}.webp`, root).href,
        coordinates: [[west, north], [east, north], [east, south], [west, south]],
      };
      layers.push({
        id: relief, type: "raster", source: relief, minzoom: 7,
        paint: { "raster-fade-duration": 0, "raster-opacity": ["interpolate", ["linear"], ["zoom"], 7, 0, 9, 1] },
      });
    }
    layers.push(
      { id: `${id}-parks`, type: "fill", source: id, "source-layer": "landuse",
        filter: ["in", ["get", "kind"], ["literal", ["park", "national_park", "nature_reserve", "protected_area", "wood", "forest", "recreation_ground"]]],
        paint: { "fill-color": "#cdd9ba", "fill-opacity": .56 } },
      { id: `${id}-water`, type: "fill", source: id, "source-layer": "water", filter: polygonOnly, paint: { "fill-color": water } },
      { id: `${id}-river`, type: "line", source: id, "source-layer": "water",
        filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": "#a8ccd7", "line-width": 1 } },
      { id: `${id}-beach`, type: "fill", source: id, "source-layer": "landuse",
        filter: ["==", ["get", "kind"], "beach"], paint: { "fill-color": "#e5cd9e" } },
      { id: `${id}-local-road`, type: "line", source: id, "source-layer": "roads", minzoom: 11,
        filter: ["==", ["get", "kind"], "minor_road"],
        paint: { "line-color": "#fffaf0", "line-width": ["interpolate", ["linear"], ["zoom"], 11, .45, 15, 1.6] } },
      { id: `${id}-main-road`, type: "line", source: id, "source-layer": "roads",
        filter: ["in", ["get", "kind"], ["literal", ["highway", "major_road", "medium_road"]]],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#c3af8d", "line-width": ["interpolate", ["linear"], ["zoom"], 7, .3, 12, 1.15, 15, 2.4] } },
    );
  }

  for (const id of ["world", ...mapRegions.map(region => region.id)]) {
    const overview = id === "world";
    layers.push({
      id: `${id}-places`, type: "symbol", source: id, "source-layer": "places",
      ...(overview ? { maxzoom: 7 } : { minzoom: 7 }),
      filter: ["in", ["get", "kind_detail"], ["literal", overview
        ? ["country", "state", "city"] : ["city", "town", "village", "neighbourhood"]]],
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
