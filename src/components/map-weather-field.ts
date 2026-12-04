import type { CanvasSource, LayerSpecification, Map as MapLibreMap } from "maplibre-gl";
import { weatherFieldAt, type TemperaturePack, type TemperatureSelection } from "../../shared/map-temperature.ts";
import { WIDTH, HEIGHT, cloudSequence, drawClouds } from "../cloud-shapes/field.ts";
import { gridValue } from "../data/forecast-grid.ts";
import { RAIN_TEXTURE_WIDTH, RAIN_TEXTURE_HEIGHT, drawRainTexture, rainStepIndex } from "./rain-texture.ts";
import { GRID_COLUMNS, GRID_ROWS } from "../../shared/weather-grid.ts";

export const WEATHER_FIELD_LAYER = "scrolling-weather-field";

type Sample = { x: number; y: number; radius: number; zoom: number; cloud: number | null; precipitation: number | null };

export function sampleWeatherField(samples: Sample[], x: number, y: number) {
  const nearby = samples.flatMap(sample => {
    const distance = Math.hypot(x - sample.x, y - sample.y) / sample.radius;
    return distance < 1 ? [{ sample, distance }] : [];
  });
  const detail = Math.max(0, ...nearby.filter(({ distance }) => distance < .7).map(({ sample }) => sample.zoom));
  let clouds = 0, rain = 0, cloudWeight = 0, rainWeight = 0, coverage = 0;
  for (const { sample, distance } of nearby) {
    const blend = sample.zoom < detail ? .12 : 1;
    const weight = blend * (1 - distance) ** 2 / (.06 + distance ** 2);
    if (sample.cloud != null) {
      clouds += sample.cloud * weight;
      cloudWeight += weight;
    }
    if (sample.precipitation != null) {
      rain += sample.precipitation * weight;
      rainWeight += weight;
    }
    if (sample.cloud != null || sample.precipitation != null) coverage = Math.max(coverage, 1 - distance);
  }
  return { cloud: cloudWeight ? clouds / cloudWeight : 0, rain: rainWeight ? rain / rainWeight : 0,
    coverage: Math.min(1, coverage * 3) };
}

function makeCanvas(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d")!;
}

function fieldHour(selection: TemperatureSelection) {
  if ("hour" in selection) return selection.hour;
  const today = new Date();
  const selected = new Date(`${selection.date}T12:00`);
  return selected.toDateString() === today.toDateString() ? today.getTime() : selected.getTime();
}

export function mapWeatherField(map: MapLibreMap, addLayer: (layer: LayerSpecification) => void) {
  const output = makeCanvas(RAIN_TEXTURE_WIDTH, RAIN_TEXTURE_HEIGHT);
  const clouds = makeCanvas(WIDTH, HEIGHT);
  const pixels = clouds.createImageData(WIDTH, HEIGHT);
  const rain = makeCanvas(RAIN_TEXTURE_WIDTH, RAIN_TEXTURE_HEIGHT);
  const mask = makeCanvas(GRID_COLUMNS, GRID_ROWS);
  const maskPixels = mask.createImageData(GRID_COLUMNS, GRID_ROWS);

  function clear() {
    if (map.getLayer(WEATHER_FIELD_LAYER)) map.removeLayer(WEATHER_FIELD_LAYER);
    if (map.getSource(WEATHER_FIELD_LAYER)) map.removeSource(WEATHER_FIELD_LAYER);
  }

  function show(packs: TemperaturePack[], selection: TemperatureSelection) {
    const hour = fieldHour(selection);
    const zoom = map.getZoom();
    const center = map.getCenter().lng;
    const { clientWidth: width, clientHeight: height } = map.getCanvas();
    const samples = packs.flatMap(({ tile, points }) => {
      const level = Number(tile.split("/")[0]);
      if (level + 4 < zoom) return [];
      const radius = 512 * 2 ** (zoom - level) * .48;
      return points.flatMap(point => {
        const fields = weatherFieldAt(point, hour);
        if (fields.cloud == null && fields.precipitation == null) return [];
        const lon = point.lon + 360 * Math.round((center - point.lon) / 360);
        const { x, y } = map.project([lon, point.lat]);
        return [{ ...fields, x, y, radius, zoom: level }];
      });
    });
    if (!samples.length || !width || !height) {
      clear();
      return false;
    }
    const grid = Array.from({ length: GRID_COLUMNS * GRID_ROWS }, (_, i) =>
      sampleWeatherField(samples, i % GRID_COLUMNS / (GRID_COLUMNS - 1) * width,
        Math.floor(i / GRID_COLUMNS) / (GRID_ROWS - 1) * height));
    if (!grid.some(point => point.coverage > 0)) {
      clear();
      return false;
    }
    output.clearRect(0, 0, output.canvas.width, output.canvas.height);

    const cover = grid.map(point => point.cloud);
    drawClouds(clouds, pixels, cloudSequence([cover])(0), "contours");
    output.globalAlpha = .5;
    output.drawImage(clouds.canvas, 0, 0, output.canvas.width, output.canvas.height);

    const rates = grid.map(point => point.rain);
    rain.clearRect(0, 0, rain.canvas.width, rain.canvas.height);
    if (rates.some(rate => rainStepIndex(rate) !== -1)) {
      if (zoom >= 8) {
        drawRainTexture(rain, "dashes", rates);
        output.globalAlpha = .4;
      } else {
        // At regional scale, continue to show forecast bands when individual dashes become noise.
        const scale = 8;
        for (let y = 0; y < rain.canvas.height; y += scale) for (let x = 0; x < rain.canvas.width; x += scale) {
          const rate = gridValue(rates, x / rain.canvas.width, y / rain.canvas.height);
          if (rainStepIndex(rate) < 0) continue;
          rain.fillStyle = `rgba(25, 93, 114, ${Math.min(.40, .04 + rate * .9)})`;
          rain.fillRect(x, y, scale, scale);
        }
        output.globalAlpha = 1;
      }
      output.drawImage(rain.canvas, 0, 0);
    }

    for (const [i, point] of grid.entries()) maskPixels.data[i * 4 + 3] = Math.round(point.coverage * 255);
    mask.putImageData(maskPixels, 0, 0);
    output.globalCompositeOperation = "destination-in";
    output.globalAlpha = 1;
    output.drawImage(mask.canvas, 0, 0, output.canvas.width, output.canvas.height);
    output.globalCompositeOperation = "source-over";

    const coordinates = [[0, 0], [width, 0], [width, height], [0, height]]
      .map(([x, y]) => map.unproject([x, y]).toArray()) as [[number, number], [number, number], [number, number], [number, number]];
    const source = map.getSource<CanvasSource>(WEATHER_FIELD_LAYER);
    if (source) {
      source.setCoordinates(coordinates);
      source.play();
      source.pause();
    } else {
      map.addSource(WEATHER_FIELD_LAYER, { type: "canvas", canvas: output.canvas, coordinates, animate: false });
      addLayer({ id: WEATHER_FIELD_LAYER, type: "raster", source: WEATHER_FIELD_LAYER, paint: {
        "raster-fade-duration": 0,
      } });
    }
    return true;
  }

  return { show, clear };
}
