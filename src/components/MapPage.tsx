import { useEffect, useRef, useState } from "octane";
import type { LayerSpecification, Map as MapLibreMap } from "maplibre-gl";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { SF_MAP_BOUNDS } from "../config.ts";
import { basemapStyle, leanBasemapRegion, mapArchiveUrl, mapRegion, mapRegions, regionalTerrain } from "../data/basemap.ts";
import { bufferVisibleTiles, extentContains, extentIntersects, extentInWorld, mapTileRequests, mapViewport } from "../data/map-tile-buffer.ts";
import sfBridges from "../assets/maps/sf-bridges.svg";
import "maplibre-gl/dist/maplibre-gl.css";
import "./map-page.css";

const { west, north, east, south } = SF_MAP_BOUNDS;
// The bridge illustration uses the top 260 rows of the original 875-row map.
const bridgeSouth = north - (north - south) * 260 / 875;
const bridgeCoordinates: [[number, number], [number, number], [number, number], [number, number]] =
  [[west, north], [east, north], [east, bridgeSouth], [west, bridgeSouth]];

export function MapPage({ search, onRegionChange }: {
  search: string;
  onRegionChange: (id: string) => void;
}) {
  const region = mapRegion(search);
  const selected = useRef(region);
  selected.current = region;
  const container = useRef<HTMLDivElement | null>(null);
  const map = useRef<MapLibreMap | null>(null);
  const [mapStatus, setMapStatus] = useState<"loading" | "ready" | "error">("loading");
  const [statusText, setStatusText] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [quality, setQuality] = useState<"overview" | "detail">("detail");

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let disposed = false;
    let illustration: HTMLImageElement | undefined;
    let closeRequests: (() => void) | undefined;
    const reportFailure = () => {
      setMapStatus("error");
      setStatusText("Map tiles couldn’t load.");
    };

    Promise.all([import("maplibre-gl"), import("pmtiles")]).then(([lib, pmtiles]) => {
      if (disposed) return;
      lib.setWorkerUrl(mapWorkerUrl);
      lib.setWorkerCount(2);
      const origin = window.location.origin;
      const atlas = basemapStyle(origin);
      const terrain = regionalTerrain(origin);
      const archiveUrls = ["world", "world-terrain", ...mapRegions.map(({ id }) => id)].map(id => mapArchiveUrl(origin, id));
      const requests = mapTileRequests(pmtiles, archiveUrls);
      const { protocol } = requests;
      closeRequests = () => { requests.close(); lib.removeProtocol("pmtiles"); };
      lib.addProtocol("pmtiles", protocol.tile);
      const showWorld = new URLSearchParams(search).get("view") === "world";
      const view = new lib.Map({
        container: element,
        style: {
          ...atlas,
          sources: { "world-terrain": atlas.sources["world-terrain"] },
          layers: atlas.layers.filter(layer => layer.type === "background" || layer.source === "world-terrain"),
        },
        ...(showWorld ? { center: [10, 18], zoom: 1.7 } : { bounds: selected.current.bounds }),
        fitBoundsOptions: { padding: 28 },
        minZoom: 1.5,
        maxZoom: 16,
        maxPitch: 0,
        dragRotate: false,
        pitchWithRotate: false,
        maxTileCacheSize: 32,
        attributionControl: { compact: true, customAttribution: "Terrain: USGS 3DEP" },
      });
      map.current = view;
      view.touchZoomRotate.disableRotation();
      view.addControl(new lib.NavigationControl({ showCompass: false }), "top-right");

      const tileBuffer = bufferVisibleTiles(view, mapArchiveUrl(origin, leanBasemapRegion), protocol);
      closeRequests = () => { tileBuffer.close(); requests.close(); lib.removeProtocol("pmtiles"); };
      const layers = [...atlas.layers];
      for (const { layer, before } of terrain) layers.splice(layers.findIndex(item => item.id === before), 0, layer);
      const orderedIds = layers.map(({ id }) => id);
      orderedIds.splice(orderedIds.indexOf("world-places"), 0, "sf-bridges");
      const sources = { ...atlas.sources, ...Object.fromEntries(terrain.map(({ source, layer }) => [layer.id, source])) };
      let styleReady = false;
      let activeSources = new Set(["world-terrain"]);
      let fallback = false;

      const addOrderedLayer = (layer: LayerSpecification) => {
        const index = orderedIds.indexOf(layer.id);
        view.addLayer(layer, orderedIds.slice(index + 1).find(id => view.getLayer(id)));
      };
      const syncSources = () => {
        if (!styleReady) return;
        const zoom = view.getZoom();
        const longitude = view.getCenter().lng;
        const visible = mapViewport(view);
        const buffered = mapViewport(view, 1);
        const desired = new Set(["world-terrain"]);
        let covered = false;
        if (zoom >= 7) {
          for (const { id, detail } of mapRegions) {
            const bounds = extentInWorld(detail, longitude);
            if (!extentIntersects(buffered, bounds)) continue;
            desired.add(id);
            const roads = `${id}-roads`;
            if (roads in sources) desired.add(roads);
            covered ||= extentContains(bounds, visible);
          }
          for (const { bounds, layer, minZoom } of terrain) {
            const extent = extentInWorld([bounds.west, bounds.south, bounds.east, bounds.north], longitude);
            if (zoom > minZoom && extentIntersects(buffered, extent)) desired.add(layer.id);
          }
        }
        if (!covered || fallback) desired.add("world");
        if (desired.size === activeSources.size && [...desired].every(id => activeSources.has(id))) return;
        for (const id of desired) if (!activeSources.has(id)) view.addSource(id, sources[id]);
        for (const layer of layers) {
          if (layer.type === "background") continue;
          if (desired.has(layer.source) && !view.getLayer(layer.id)) addOrderedLayer(layer);
          if (!desired.has(layer.source) && view.getLayer(layer.id)) view.removeLayer(layer.id);
        }
        for (const id of activeSources) if (!desired.has(id)) view.removeSource(id);
        activeSources = desired;
      };
      view.on("move", syncSources);
      view.on("moveend", syncSources);
      view.on("resize", syncSources);
      view.on("movestart", () => { fallback = false; tileBuffer.stop(); });
      view.on("error", event => {
        if ("sourceId" in event && typeof event.sourceId === "string") {
          if (mapRegions.some(({ id }) => id === event.sourceId) && !fallback) {
            fallback = true;
            syncSources();
          }
          setStatusText("Some map tiles couldn’t load.");
        } else if (!view.isStyleLoaded()) {
          reportFailure();
        }
      });
      view.on("idle", () => {
        setMapStatus("ready");
        const center = view.getCenter();
        setQuality(view.getZoom() >= 7 && mapRegions.some(({ detail: [west, south, east, north] }) =>
          center.lng >= west && center.lng <= east && center.lat >= south && center.lat <= north)
          ? "detail" : "overview");
        if (activeSources.has(leanBasemapRegion)) void tileBuffer.fill().catch(() => {
          // A failed speculative read can be retried normally if it enters the viewport.
        });
      });
      view.on("style.load", () => {
        styleReady = true;
        syncSources();
        illustration = new Image();
        illustration.onload = () => {
          if (disposed || !illustration) return;
          const canvas = document.createElement("canvas");
          canvas.width = illustration.naturalWidth;
          canvas.height = illustration.naturalHeight;
          const context = canvas.getContext("2d");
          if (!context) return;
          context.drawImage(illustration, 0, 0);
          illustration = undefined;
          view.addSource("sf-bridges", { type: "canvas", canvas, coordinates: bridgeCoordinates, animate: false });
          addOrderedLayer({
            id: "sf-bridges", type: "raster", source: "sf-bridges", minzoom: 10,
            paint: { "raster-fade-duration": 0, "raster-opacity": ["interpolate", ["linear"], ["zoom"], 10, 0, 11, 1] },
          });
        };
        illustration.src = sfBridges;
      });
    }).catch(() => { if (!disposed) reportFailure(); });

    return () => {
      disposed = true;
      map.current?.remove();
      closeRequests?.();
      map.current = null;
      if (illustration) illustration.onload = null;
    };
  }, [attempt]);

  useEffect(() => {
    setStatusText("");
    map.current?.fitBounds(region.bounds, { padding: 28, animate: false });
  }, [region]);

  return <section className="map-page" aria-labelledby="map-page-title">
    <div className="map-page__heading">
      <h2 id="map-page-title">{region.name}</h2>
      {mapStatus === "ready" && <span>{quality === "detail" ? "Regional detail" : "World overview"}</span>}
    </div>
    <div className="map-page__stage">
      <div className="map-page__canvas" ref={container} role="region" aria-label="Interactive map" />
      {mapStatus !== "ready" || statusText ? <div className="map-page__status" role="status">
        {statusText || "Loading map…"}
        {statusText && <button type="button" onClick={() => { setMapStatus("loading"); setStatusText(""); setAttempt(value => value + 1); }}>Retry</button>}
      </div> : null}
    </div>
    <nav className="map-page__regions" aria-label="Map regions">
      {mapRegions.map(item => <button type="button" key={item.id} aria-pressed={item.id === region.id}
        onClick={() => {
          if (item.id === region.id) map.current?.fitBounds(item.bounds, { padding: 28, animate: false });
          else onRegionChange(item.id);
        }}>{item.name}</button>)}
    </nav>
  </section>;
}
