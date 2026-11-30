import { useEffect, useRef, useState } from "octane";
import type { Map as MapLibreMap } from "maplibre-gl";
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { SF_MAP_BOUNDS } from "../config.ts";
import { basemapStyle, mapRegion, mapRegions } from "../data/basemap.ts";
import sfArtwork from "../assets/maps/san-francisco.svg?raw";
import "maplibre-gl/dist/maplibre-gl.css";
import "./map-page.css";

const { west, north, east, south } = SF_MAP_BOUNDS;
const artworkCoordinates: [[number, number], [number, number], [number, number], [number, number]] = [[west, north], [east, north], [east, south], [west, south]];

function loadIllustration() {
  const svg = new DOMParser().parseFromString(sfArtwork, "image/svg+xml");
  const root = svg.documentElement;
  root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  root.setAttribute("width", "1000");
  root.setAttribute("height", "875");
  root.querySelector(":scope > rect")?.remove();
  root.querySelector(".regional-map__field")?.remove();
  const paint = svg.createElementNS("http://www.w3.org/2000/svg", "style");
  paint.textContent = `
    .road-lines { fill:none;stroke:#fffaf0;stroke-width:3;stroke-linejoin:round;opacity:.9 }
    .road-lines .highway { stroke:#efe2c7;stroke-width:5 }
    .bridge-road { stroke:#f5ead4;stroke-width:8 }
    .bridge-deck { stroke:#94836b;stroke-width:2 }
    .bridge-structure { fill:none;stroke:#9c4a35;stroke-width:2.5 }
    .bay-bridge .bridge-structure { stroke:#637c7d }
  `;
  root.appendChild(paint);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`;
}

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
    const reportFailure = () => {
      setMapStatus("error");
      setStatusText("Map tiles couldn’t load.");
    };

    Promise.all([import("maplibre-gl"), import("pmtiles")]).then(([lib, { Protocol }]) => {
      if (disposed) return;
      lib.setWorkerUrl(mapWorkerUrl);
      lib.setWorkerCount(2);
      const protocol = new Protocol();
      lib.addProtocol("pmtiles", protocol.tile);
      const view = new lib.Map({
        container: element,
        style: basemapStyle(window.location.origin),
        bounds: selected.current.bounds,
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

      view.on("error", event => {
        if ("sourceId" in event && typeof event.sourceId === "string") {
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
      });
      view.on("style.load", () => {
        illustration = new Image();
        illustration.onload = () => {
          if (disposed) return;
          const canvas = document.createElement("canvas");
          canvas.width = 1000;
          canvas.height = 875;
          const context = canvas.getContext("2d");
          if (!context || !illustration) return;
          context.drawImage(illustration, 0, 0);
          // Blend the original city crop into the basemap at its southern edge.
          context.globalCompositeOperation = "destination-in";
          const edge = context.createLinearGradient(0, 828, 0, canvas.height);
          edge.addColorStop(0, "#fff");
          edge.addColorStop(1, "#fff0");
          context.fillStyle = edge;
          context.fillRect(0, 0, canvas.width, canvas.height);
          illustration = undefined;
          view.addSource("sf-illustration", { type: "canvas", canvas, coordinates: artworkCoordinates, animate: false });
          view.addLayer({
            id: "sf-illustration", type: "raster", source: "sf-illustration", minzoom: 10,
            paint: { "raster-fade-duration": 0, "raster-opacity": ["interpolate", ["linear"], ["zoom"], 10, 0, 11, 1] },
          }, "world-places");
        };
        illustration.src = loadIllustration();
      });
    }).catch(() => { if (!disposed) reportFailure(); });

    return () => {
      disposed = true;
      map.current?.remove();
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
