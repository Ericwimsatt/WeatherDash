import type { Map as MapLibreMap } from "maplibre-gl";
import { CALIFORNIA_BOUNDS, TERRAIN_MAX_ZOOM, terrainPaint } from "./basemap.ts";

type TerrainLayer = { id: string; zoom: number };

// Keep the previous vector tile level visible until the entire replacement
// level is ready. The two sources share the same archive and range cache.
export function mapTerrainDisplay(view: MapLibreMap, url: string) {
  let active: TerrainLayer | undefined;
  let pending: TerrainLayer | undefined;

  function remove(layer?: TerrainLayer) {
    if (!layer) return;
    view.removeLayer(layer.id);
    view.removeSource(layer.id);
  }

  function cancel() {
    remove(pending);
    pending = undefined;
  }

  function hide() {
    cancel();
    remove(active);
    active = undefined;
  }

  function show() {
    const zoom = Math.min(Math.floor(view.getZoom()), TERRAIN_MAX_ZOOM);
    if (active?.zoom === zoom || pending?.zoom === zoom) return;
    cancel();
    const layer = { id: active?.id === "california-terrain" ? "california-terrain-next" : "california-terrain", zoom };
    view.addSource(layer.id, {
      type: "vector",
      tiles: [`pmtiles://${url}/{z}/{x}/{y}`],
      bounds: CALIFORNIA_BOUNDS,
      minzoom: 7,
      maxzoom: zoom,
    });
    view.addLayer({
      id: layer.id,
      type: "fill",
      source: layer.id,
      "source-layer": "elevation",
      minzoom: 7,
      layout: { "fill-sort-key": ["get", "park"] },
      paint: { ...terrainPaint, ...(active ? { "fill-opacity": 0 } : {}) },
    }, "california-water");
    if (active) pending = layer;
    else active = layer;
  }

  function commit() {
    if (!pending || view.isMoving() || !view.isSourceLoaded(pending.id)) return;
    view.setPaintProperty(pending.id, "fill-opacity", terrainPaint?.["fill-opacity"]);
    remove(active);
    active = pending;
    pending = undefined;
  }

  return {
    show, hide, cancel, commit,
    get visible() { return !!active; },
    handleError(sourceId: string) {
      if (sourceId === pending?.id) {
        cancel();
        return true;
      }
      return sourceId === "california-terrain" || sourceId === "california-terrain-next";
    },
  };
}
