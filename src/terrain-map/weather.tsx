import { createRoot, useState } from "octane";
import type { Map as MapLibreMap, Marker } from "maplibre-gl";
import { TEMPERATURE_DWELL_MS, type TemperatureSelection } from "../../shared/map-temperature.ts";
import { MapTemperatureControls, temperatureDate } from "../components/MapTemperatureControls.tsx";
import { mapTemperatureLayer } from "../components/map-temperature-layer.ts";
import { mapWeatherField } from "../components/map-weather-field.ts";
import { mapTemperatureClient, temperatureRequestKeys } from "../data/map-temperature.ts";
import { mapViewport } from "../data/map-viewport.ts";
import "./weather.css";

function afterStop(signal: AbortSignal, delay: number, run: () => void) {
  if (signal.aborted) return;
  const cancel = () => window.clearTimeout(timer);
  const timer = window.setTimeout(() => {
    signal.removeEventListener("abort", cancel);
    run();
  }, delay);
  signal.addEventListener("abort", cancel, { once: true });
}

export function mountMapWeather(map: MapLibreMap, MarkerType: typeof Marker) {
  const toolbar = document.getElementById("weather-toolbar")!;
  const status = document.getElementById("weather-status")!;
  const temperatures = mapTemperatureClient();
  const markers = mapTemperatureLayer(map, MarkerType);
  const field = mapWeatherField(map, layer => {
    const firstPlace = map.getStyle().layers.find(layer => layer.type === "symbol");
    map.addLayer(layer, firstPlace?.id);
  });
  let selection: TemperatureSelection = { date: temperatureDate() };
  let settled: AbortController | undefined;
  let keys: string[] = [];
  let pending = false;
  let failed = false;

  function draw() {
    const packs = temperatures.packs(keys);
    const count = markers.show(packs, selection);
    field.show(packs, selection);
    const message = count ? ""
      : !keys.length ? "Zoom in for weather."
      : pending ? "Looking up saved weather…"
      : failed ? "Forecasts temporarily unavailable."
      : packs.some(pack => pack.points.length) ? "No forecasts for this time and view."
      : "No saved forecasts here yet.";
    if (status.textContent !== message) status.textContent = message;
  }

  const demo = import.meta.env.DEV && import.meta.env.MODE === "weather-demo";
  function Toolbar() {
    const [display, setDisplay] = useState(selection);
    return <div className="map-weather-toolbar">
      <MapTemperatureControls selection={display} onChange={next => {
        selection = next;
        setDisplay(next);
        if (!map.isMoving()) draw();
      }} />
      <div className="map-page__forecast-caption">
        <span>°F · {demo ? "Demo forecast" : <a href="https://open-meteo.com/">Open-Meteo</a>}</span>
        <div className="map-page__weather-key" aria-label="Forecast layers">
          <span><i className="map-page__cloud-key" aria-hidden="true" />Cloud cover</span>
          <span><i className="map-page__precip-key" aria-hidden="true" />Precipitation</span>
        </div>
      </div>
    </div>;
  }

  function stop() {
    if (map.isMoving()) return;
    settled?.abort();
    settled = new AbortController();
    const { signal } = settled;
    const visibleKeys = temperatureRequestKeys(mapViewport(map), map.getZoom());
    keys = visibleKeys;
    pending = visibleKeys.length > 0;
    failed = false;
    draw();
    if (!visibleKeys.length) return;

    const saved = Promise.allSettled(visibleKeys.map(key => temperatures.read(key, signal))).then(results => {
      if (signal.aborted) return;
      pending = false;
      failed = results.every(result => result.status === "rejected");
      draw();
    });
    async function refresh(refine: boolean) {
      if (signal.aborted) return;
      try {
        const { saved, pending: shared } = await temperatures.refresh(visibleKeys);
        if (signal.aborted) return;
        draw();
        if (shared.length) afterStop(signal, 16_000, () => {
          void Promise.allSettled(shared.map(key => temperatures.read(key, signal, true))).then(() => {
            if (!signal.aborted) draw();
          });
        });
        if (refine && saved) afterStop(signal, 1_000, () => void refresh(false));
      } catch {
        if (signal.aborted) return;
        failed = true;
        draw();
      }
    }
    afterStop(signal, TEMPERATURE_DWELL_MS, () => void saved.then(() => refresh(true)));
  }

  const root = createRoot(toolbar);
  root.render(Toolbar, {});
  const resize = new ResizeObserver(() => map.resize());
  resize.observe(map.getContainer());
  map.on("movestart", () => settled?.abort());
  map.on("moveend", stop);
  map.once("remove", () => {
    resize.disconnect();
    settled?.abort();
    markers.clear();
    root.unmount();
  });
  stop();
}
