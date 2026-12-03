import { useEffect, useRef, useState } from "octane";
import { useQueryClient } from "@octanejs/tanstack-query";
import type { LayerSpecification, Map as MapLibreMap } from "maplibre-gl";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { LOCATIONS, SF_MAP_BOUNDS } from "../config.ts";
import { basemapStyle, CALIFORNIA_BOUNDS, mapArchiveUrl, mapRegion, mapRegions } from "../data/basemap.ts";
import { bufferVisibleTiles, createTileReadGate, extentContains, extentIntersects, extentInWorld, mapTileRequests, mapViewport, showMapTerrain, type MapExtent } from "../data/map-tile-buffer.ts";
import { mapTerrainDisplay } from "../data/map-terrain-display.ts";
import type { Range } from "../data/providers.ts";
import { loadLocation, locationQueryKey } from "../data/repository.ts";
import sfBridges from "../assets/maps/sf-bridges.svg";
import "maplibre-gl/dist/maplibre-gl.css";
import "./map-page.css";

const { west, north, east, south } = SF_MAP_BOUNDS;
// The bridge illustration uses the top 260 rows of the original 875-row map.
const bridgeSouth = north - (north - south) * 260 / 875;
const bridgeCoordinates: [[number, number], [number, number], [number, number], [number, number]] =
  [[west, north], [east, north], [east, bridgeSouth], [west, bridgeSouth]];

const TERRAIN_DELAY_MS = 200;
const WEATHER_DWELL_MS = 10_000;
const TERRAIN_MARGIN = 0.5;

type MapStop = { visible: MapExtent; signal: AbortSignal };

function afterStop(signal: AbortSignal, delay: number, run: () => void) {
  const cancel = () => window.clearTimeout(timer);
  const timer = window.setTimeout(() => {
    signal.removeEventListener("abort", cancel);
    run();
  }, delay);
  signal.addEventListener("abort", cancel, { once: true });
}

export function MapPage({ search, range, onRegionChange }: {
  search: string;
  range: Range;
  onRegionChange: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const weatherRange = useRef(range);
  weatherRange.current = range;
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
      const terrainUrl = mapArchiveUrl(origin, "terrain");
      const terrainGate = createTileReadGate();
      const requests = mapTileRequests(pmtiles, [mapArchiveUrl(origin, "world"), mapArchiveUrl(origin, "lean"), terrainUrl],
        new Map([[terrainUrl, terrainGate]]));
      const { protocol } = requests;
      closeRequests = () => { requests.close(); lib.removeProtocol("pmtiles"); };
      lib.addProtocol("pmtiles", protocol.tile);
      const showWorld = new URLSearchParams(search).get("view") === "world";
      const view = new lib.Map({
        container: element,
        style: {
          ...atlas,
          sources: {},
          layers: atlas.layers.filter(layer => layer.type === "background"),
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

      const terrain = mapTerrainDisplay(view, terrainUrl);
      const terrainBuffer = bufferVisibleTiles(view, terrainUrl, protocol, TERRAIN_MARGIN);
      const viewportEvents = new EventTarget();
      let settledView: AbortController | undefined;
      const stopSettledWork = () => {
        settledView?.abort();
        terrainGate.pause();
        terrainBuffer.stop();
      };
      closeRequests = () => {
        stopSettledWork();
        terrainBuffer.close();
        requests.close();
        lib.removeProtocol("pmtiles");
      };
      const { layers, sources } = atlas;
      const orderedIds = layers.map(({ id }) => id);
      orderedIds.splice(orderedIds.indexOf("world-places"), 0, "sf-bridges");
      let styleReady = false;
      let activeSources = new Set<string>();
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
        const bounds = extentInWorld(CALIFORNIA_BOUNDS, longitude);
        const detailed = zoom >= 7 && extentIntersects(mapViewport(view, 1), bounds);
        const desired = new Set<string>();
        if (detailed) desired.add("california");
        if (!detailed || !extentContains(bounds, visible) || fallback) desired.add("world");
        if (!showMapTerrain(visible, zoom) || !extentIntersects(mapViewport(view, TERRAIN_MARGIN), bounds)) {
          terrain.hide();
        }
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
      viewportEvents.addEventListener("stop", event => {
        const { visible, signal } = (event as CustomEvent<MapStop>).detail;
        syncSources();
        const bounds = extentInWorld(CALIFORNIA_BOUNDS, view.getCenter().lng);
        if (!showMapTerrain(visible, view.getZoom()) || !extentIntersects(mapViewport(view, TERRAIN_MARGIN), bounds)) return;
        terrain.show();
        afterStop(signal, TERRAIN_DELAY_MS, () => terrainGate.resume());
      });
      viewportEvents.addEventListener("stop", event => {
        const { visible, signal } = (event as CustomEvent<MapStop>).detail;
        if (view.getZoom() < 7) return;
        const center = view.getCenter();
        const wrap = (lon: number) => lon + 360 * Math.round((center.lng - lon) / 360);
        const distance = (lon: number, lat: number) => (wrap(lon) - center.lng) ** 2 + (lat - center.lat) ** 2;
        const location = LOCATIONS.filter(({ lat, lon }) => {
          const wrapped = wrap(lon);
          return wrapped >= visible.west && wrapped <= visible.east && lat >= visible.south && lat <= visible.north;
        }).sort((a, b) => distance(a.lon, a.lat) - distance(b.lon, b.lat))[0];
        if (!location) return;
        afterStop(signal, WEATHER_DWELL_MS, () => {
          const range = weatherRange.current;
          void queryClient.prefetchQuery({
            queryKey: locationQueryKey(location, range),
            queryFn: ({ signal: querySignal }) => loadLocation(location, range, { signal: AbortSignal.any([signal, querySignal]) }),
            staleTime: 5 * 60_000,
            retry: false,
          });
        });
      });
      const onStop = () => {
        if (!styleReady || view.isMoving()) return;
        stopSettledWork();
        settledView = new AbortController();
        viewportEvents.dispatchEvent(new CustomEvent<MapStop>("stop", {
          detail: { visible: mapViewport(view), signal: settledView.signal },
        }));
      };

      view.on("move", () => syncSources());
      view.on("moveend", onStop);
      view.on("resize", () => syncSources());
      view.on("movestart", () => {
        fallback = false;
        stopSettledWork();
        terrain.cancel();
      });
      view.on("error", event => {
        if ("sourceId" in event && typeof event.sourceId === "string") {
          if (terrain.handleError(event.sourceId)) return;
          if (event.sourceId === "california" && !fallback) {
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
        const bounds = extentInWorld(CALIFORNIA_BOUNDS, center.lng);
        setQuality(view.getZoom() >= 7 && center.lng >= bounds.west && center.lng <= bounds.east
          && center.lat >= bounds.south && center.lat <= bounds.north ? "detail" : "overview");
        terrain.commit();
        if (terrain.visible) void terrainBuffer.fill().catch(() => {
          // A failed lookahead can be retried when the tile becomes visible.
        });
      });
      view.on("style.load", () => {
        styleReady = true;
        onStop();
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
