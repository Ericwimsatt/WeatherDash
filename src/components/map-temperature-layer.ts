import type { Map as MapLibreMap, Marker } from "maplibre-gl";
import { temperatureReading, type TemperaturePack, type TemperaturePoint, type TemperatureSelection } from "../../shared/map-temperature.ts";

type Label = {
  point: TemperaturePoint;
  zoom: number;
  x: number;
  y: number;
  lon: number;
  reading: NonNullable<ReturnType<typeof temperatureReading>>;
};

function weatherZone(point: TemperaturePoint) {
  if (point.elevation != null && point.elevation >= 900) return "mountain";
  if (point.elevation != null && point.elevation >= 250) return "upland";
  if (point.coastal) return (point.elevation ?? 0) >= 100 ? "coastal-hill" : "coast";
  return "lowland";
}

function secondary(reading: Label["reading"]) {
  return {
    uv: reading.uv != null && reading.uv >= .4 ? `UV${reading.uv.toFixed(1)}` : "",
    rain: reading.rain != null && reading.rain > .05 ? `${reading.rain.toFixed(2)}″` : "",
    wind: reading.wind != null && reading.wind > 15 ? `${Math.round(reading.wind)} mph` : "",
  };
}

const hasNeighborhood = (point: TemperaturePoint) => point.id.startsWith("sf:");

export function selectTemperatureLabels(labels: Label[], previous: Set<string>, width: number, height: number) {
  const maxLabels = Math.min(34, Math.max(8, Math.floor(width * height / 11_000)));
  const fits = ({ x, y }: Label, inset: number) => x >= inset && x <= width - inset && y >= inset && y <= height - inset
    && !(x > width - 58 && y < 103) && !(x > width - 186 && y > height - 24);
  const apart = (a: Label, b: Label) => {
    const wide = ((a.reading.uv ?? 0) >= .4 && (a.reading.rain ?? 0) > .05) ||
      ((b.reading.uv ?? 0) >= .4 && (b.reading.rain ?? 0) > .05);
    const tall = (a.reading.wind ?? 0) > 15 || (b.reading.wind ?? 0) > 15;
    return Math.abs(a.x - b.x) >= (wide ? 66 : 49) || Math.abs(a.y - b.y) >= (tall ? 43 : 32);
  };
  const levels = [...new Set(labels.map(label => label.zoom))].sort((a, b) => b - a);
  const result: Label[] = [];
  const zones = new Set<string>();
  for (const zoom of levels) {
    const candidates = labels.filter(label => label.zoom === zoom);
    for (const label of candidates) {
      if (result.length >= maxLabels) return result;
      if (!previous.has(label.point.id) || !fits(label, 15) || !result.every(other => apart(label, other))) continue;
      result.push(label);
      zones.add(weatherZone(label.point));
    }
    const available = candidates.filter(label => !result.includes(label) && fits(label, 23));
    while (result.length < maxLabels && available.length) {
      let bestIndex = -1;
      let bestScore = -Infinity;
      for (const [index, label] of available.entries()) {
        if (!result.every(other => apart(label, other))) continue;
        const spacing = result.length
          ? Math.min(...result.map(other => Math.hypot(label.x - other.x, label.y - other.y)))
          : -Math.hypot(label.x - width / 2, label.y - height / 2);
        const score = spacing + (zones.has(weatherZone(label.point)) ? 0 : 90);
        if (score <= bestScore) continue;
        bestIndex = index;
        bestScore = score;
      }
      if (bestIndex < 0) break;
      const [label] = available.splice(bestIndex, 1);
      result.push(label);
      zones.add(weatherZone(label.point));
    }
  }
  return result;
}

function readingElement() {
  const root = document.createElement("span");
  root.className = "map-page__temperature";
  root.setAttribute("role", "img");
  const temperatures = document.createElement("span");
  temperatures.className = "map-page__temperatures";
  const high = temperatures.appendChild(document.createElement("b"));
  const low = temperatures.appendChild(document.createElement("em"));
  const metrics = document.createElement("span");
  metrics.className = "map-page__secondary";
  const uv = metrics.appendChild(document.createElement("span"));
  const rain = metrics.appendChild(document.createElement("span"));
  rain.className = "map-page__rain";
  const wind = document.createElement("span");
  wind.className = "map-page__wind";
  root.appendChild(temperatures);
  root.appendChild(metrics);
  root.appendChild(wind);
  return { root, high, low, uv, rain, wind };
}

export function mapTemperatureLayer(map: MapLibreMap, MarkerType: typeof Marker) {
  const markers = new Map<string, { marker: Marker; elements: ReturnType<typeof readingElement> }>();

  function show(packs: TemperaturePack[], selection: TemperatureSelection) {
    const center = map.getCenter().lng;
    const zoom = map.getZoom();
    const { clientWidth, clientHeight } = map.getCanvas();
    const labels = packs.flatMap(({ tile, points }) => points.flatMap(point => {
      const reading = temperatureReading(point, selection);
      if (reading?.high == null && reading?.low == null) return [];
      const lon = point.lon + 360 * Math.round((center - point.lon) / 360);
      const { x, y } = map.project([lon, point.lat]);
      return [{ point, zoom: zoom >= 9.5 && hasNeighborhood(point) ? 99 : Number(tile.split("/")[0]), x, y, lon, reading }];
    }));
    const selected = selectTemperatureLabels(labels, new Set(markers.keys()), clientWidth, clientHeight);
    const ids = new Set(selected.map(label => label.point.id));
    for (const [id, { marker }] of markers) {
      if (ids.has(id)) continue;
      marker.remove();
      markers.delete(id);
    }
    for (const { point, lon, reading } of selected) {
      let entry = markers.get(point.id);
      if (!entry) {
        const elements = readingElement();
        elements.root.dataset.weatherPoint = point.id;
        const marker = new MarkerType({ element: elements.root }).setLngLat([lon, point.lat]).addTo(map);
        entry = { marker, elements };
        markers.set(point.id, entry);
      }
      const high = reading.high == null ? null : Math.round(reading.high);
      const low = reading.low == null ? null : Math.round(reading.low);
      const { elements } = entry;
      elements.high.textContent = high == null ? "—" : `${high}°`;
      elements.low.textContent = low == null ? "—" : `${low}°`;
      elements.low.hidden = !("date" in selection);
      const details = secondary(reading);
      elements.uv.textContent = details.uv;
      elements.rain.textContent = details.rain;
      elements.wind.textContent = details.wind;
      const temperature = "date" in selection
        ? `High ${high ?? "unavailable"}, low ${low ?? "unavailable"} degrees Fahrenheit`
        : `${high} degrees Fahrenheit`;
      const description = [point.name, temperature, details.uv,
        details.rain ? `Rain ${reading.rain!.toFixed(2)} inches` : "",
        details.wind ? `Wind ${details.wind}` : ""].filter(Boolean).join(", ");
      elements.root.setAttribute("aria-label", description);
    }
    return selected.length;
  }

  return { show, clear: () => {
    for (const { marker } of markers.values()) marker.remove();
    markers.clear();
  } };
}
