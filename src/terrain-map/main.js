import { Map, Marker, NavigationControl, addProtocol, setWorkerCount, setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import * as pmtiles from "pmtiles";
import { basemapStyle, mapArchiveUrl, mapRegions } from "./basemap.ts";
import { mapTileRequests } from "./tile-requests.ts";
import { gridLayer } from "./grid-layer.js";
import "./preview.css";
import { mountMapWeather } from "./weather.tsx";

const origin = window.location.origin;
const compressedArchive = mapArchiveUrl(origin, "grid");
const requests = mapTileRequests(pmtiles, [
  mapArchiveUrl(origin, "world"), mapArchiveUrl(origin, "lean"), compressedArchive,
]);
addProtocol("pmtiles", requests.protocol.tile);
setWorkerUrl(workerUrl);
setWorkerCount(2);

const regions = {
  diablo: [-121.913, 37.878],
  desolation: [-120.17, 38.94],
  "el-cajon": [-116.815, 32.911],
};
const region = document.getElementById("region");
const status = document.getElementById("map-status");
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
  attributionControl: false,
  hash: "map",
});
map.touchZoomRotate.disableRotation();
map.addControl(new NavigationControl({ showCompass: false }), "top-right");

const compressed = gridLayer(requests.protocol.get(compressedArchive), text => {
  status.textContent = text;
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

map.on("webglcontextrestored", () => {
  if (!ready) return;
  if (map.getLayer(compressed.id)) map.removeLayer(compressed.id);
  map.addLayer(compressed, "california-parks");
});
map.once("remove", () => requests.close());
map.on("error", event => {
  console.error(event.error);
  if (!ready) status.textContent = "The map could not load. Try reloading the preview.";
});
map.once("load", () => {
  map.addLayer(compressed, "california-parks");
  ready = true;
  mountMapWeather(map, Marker);
});
