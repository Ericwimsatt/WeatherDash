import { Map, Marker, NavigationControl, ScaleControl, addProtocol, setWorkerCount, setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import * as pmtiles from "pmtiles";
import {
  basemapStyle, CALIFORNIA_BOUNDS, mapArchiveUrl, mapRegions, terrainPaint, TERRAIN_MAX_ZOOM,
} from "./basemap.ts";
import { mapTileRequests } from "./tile-requests.ts";
import { gridLayer } from "./grid-layer.js";
import "./preview.css";
import { mountMapWeather } from "./weather.tsx";

const origin = window.location.origin;
const terrainArchive = mapArchiveUrl(origin, "terrain");
const compressedArchive = mapArchiveUrl(origin, "grid");
const requests = mapTileRequests(pmtiles, [
  mapArchiveUrl(origin, "world"), mapArchiveUrl(origin, "lean"), terrainArchive, compressedArchive,
]);
addProtocol("pmtiles", requests.protocol.tile);
setWorkerUrl(workerUrl);
setWorkerCount(2);

const regions = {
  diablo: [-121.913, 37.878],
  desolation: [-120.17, 38.94],
  "el-cajon": [-116.815, 32.911],
};
const mode = document.getElementById("terrain-mode");
const region = document.getElementById("region");
const camera = document.getElementById("camera");
const status = document.getElementById("map-status");
let currentMode = new URL(window.location.href).searchParams.get("terrain") === "current" ? "current" : "grid";
mode.querySelector(`input[value="${currentMode}"]`).checked = true;
let ready = false;

const map = new Map({
  container: "map",
  style: basemapStyle(origin),
  center: regions.diablo,
  zoom: 11.15,
  minZoom: 1.5,
  maxZoom: 16,
  maxPitch: 0,
  dragRotate: false,
  pitchWithRotate: false,
  maxTileCacheSize: 32,
  attributionControl: { compact: true, customAttribution: "Terrain: USGS 3DEP" },
  hash: "map",
});
map.touchZoomRotate.disableRotation();
map.addControl(new NavigationControl({ showCompass: false }), "top-right");
map.addControl(new ScaleControl({ unit: "imperial" }), "bottom-left");

const compressed = gridLayer(requests.protocol.get(compressedArchive), text => {
  status.textContent = text;
});

function updateCamera() {
  const { lat, lng } = map.getCenter();
  camera.textContent = `z${map.getZoom().toFixed(2)} · ${lat.toFixed(3)}°, ${lng.toFixed(3)}°`;
}

function showTerrain() {
  if (!ready) return;
  const useGrid = currentMode === "grid";
  compressed.setEnabled(useGrid);
  if (!useGrid) status.textContent = "";
  map.setLayoutProperty("current-relief", "visibility", useGrid ? "none" : "visible");
}

mode.addEventListener("change", event => {
  currentMode = event.target.value;
  const url = new URL(window.location.href);
  url.searchParams.set("terrain", currentMode);
  history.replaceState(history.state, "", url);
  showTerrain();
});

region.addEventListener("change", () => {
  const center = regions[region.value];
  if (center) {
    map.jumpTo({ center, zoom: 11.15 });
    return;
  }
  const preset = mapRegions.find(item => item.id === region.value);
  if (preset) map.fitBounds(preset.bounds, { padding: 24, duration: 0 });
});

map.on("move", updateCamera);
map.on("webglcontextrestored", () => {
  if (!ready) return;
  if (map.getLayer(compressed.id)) map.removeLayer(compressed.id);
  map.addLayer(compressed, "california-parks");
  showTerrain();
});
map.once("remove", () => requests.close());
map.on("error", event => {
  console.error(event.error);
  if (!ready) status.textContent = "The map could not load. Try reloading the preview.";
});
map.once("load", () => {
  map.addSource("current-relief", {
    type: "vector",
    tiles: [`pmtiles://${terrainArchive}/{z}/{x}/{y}`],
    bounds: CALIFORNIA_BOUNDS,
    minzoom: 7,
    maxzoom: TERRAIN_MAX_ZOOM,
  });
  map.addLayer(compressed, "california-parks");
  map.addLayer({
    id: "current-relief",
    type: "fill",
    source: "current-relief",
    "source-layer": "elevation",
    minzoom: 7,
    layout: { "fill-sort-key": ["get", "park"] },
    paint: terrainPaint,
  }, "california-water");
  ready = true;
  mountMapWeather(map, Marker);
  showTerrain();
  updateCamera();
});
updateCamera();
