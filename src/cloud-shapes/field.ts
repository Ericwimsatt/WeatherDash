import { gridPoints, gridValue } from "../data/forecast-grid.ts";

export const WIDTH = 256;
export const HEIGHT = 224;

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (t: number, max = 1) => Math.max(0, Math.min(max, t));
const smooth = (a: number, b: number, value: number) => {
  const t = clamp((value - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function lattice(x: number, y: number) {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return n - Math.floor(n);
}

function noise(x: number, y: number, period: number) {
  const i = Math.floor(x), j = Math.floor(y);
  const u = smooth(0, 1, x - i), v = smooth(0, 1, y - j);
  const right = (i + 1) % period, bottom = (j + 1) % period;
  return mix(mix(lattice(i, j), lattice(right, j), u), mix(lattice(i, bottom), lattice(right, bottom), u), v) - .5;
}

export function sampleFront() {
  const west = gridPoints[0].lon, east = gridPoints.at(-1)!.lon;
  const north = gridPoints[0].lat, south = gridPoints.at(-1)!.lat;
  const mass = (x: number, y: number, cx: number, cy: number, rx: number, ry: number) =>
    Math.exp(-(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2));
  return Array.from({ length: 13 }, (_, hour) => gridPoints.map(({ lon, lat }) => {
    const x = (lon - west) / (east - west) - hour * .081;
    const y = (lat - north) / (south - north) - hour * .012;
    const front = mass(x, y, -.03, .24, .30, .21) + mass(x, y, -.23, .53, .28, .32);
    const broken = mass(x, y, -.50, .72, .19, .16) + .32 * mass(x, y, .38, .19, .15, .15);
    return 100 * clamp(.045 + .82 * front + .78 * broken);
  }));
}

function estimateShift(from: number[], to: number[]) {
  let best = { x: 0, y: 0 };
  let error = Infinity;
  // Compare the same interior points for every candidate; edges cannot bias the score.
  for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const x = dx / 28, y = dy / 28;
    let cost = (x * x + y * y) * 300_000;
    for (let row = 2; row <= 10; row++) for (let col = 2; col <= 10; col++) {
      const u = col / 12, v = row / 12;
      cost += (gridValue(from, u - x / 2, v - y / 2) - gridValue(to, u + x / 2, v + y / 2)) ** 2;
    }
    if (cost < error) {
      error = cost;
      best = { x, y };
    }
  }
  return best;
}

function raster(values: number[]) {
  return Float32Array.from({ length: WIDTH * HEIGHT }, (_, i) =>
    clamp(gridValue(values, i % WIDTH / (WIDTH - 1), Math.floor(i / WIDTH) / (HEIGHT - 1)) / 100));
}

function pixelAt(field: Float32Array, x: number, y: number) {
  x = clamp(x, WIDTH - 1);
  y = clamp(y, HEIGHT - 1);
  const left = Math.floor(x), top = Math.floor(y);
  const right = Math.min(left + 1, WIDTH - 1), bottom = Math.min(top + 1, HEIGHT - 1);
  return mix(
    mix(field[top * WIDTH + left], field[top * WIDTH + right], x - left),
    mix(field[bottom * WIDTH + left], field[bottom * WIDTH + right], x - left),
    y - top,
  );
}

export function cloudSequence(frames: number[][]) {
  const fields = frames.map(raster);
  const shifts = frames.slice(1).map((frame, i) => estimateShift(frames[i], frame));
  const offsets = [{ x: 0, y: 0 }];
  for (const [i, shift] of shifts.entries()) offsets.push({ x: offsets[i].x + shift.x, y: offsets[i].y + shift.y });
  const field = new Float32Array(WIDTH * HEIGHT);
  return (hour: number) => {
    const lower = Math.floor(hour), t = hour - lower;
    const from = fields[lower], to = fields[lower + 1], shift = shifts[lower];
    const offset = offsets[lower];
    if (!t || !to) return { field: from, ...offset };
    const dx = shift.x * (WIDTH - 1), dy = shift.y * (HEIGHT - 1);
    for (let i = 0; i < field.length; i++) {
      const x = i % WIDTH, y = Math.floor(i / WIDTH);
      field[i] = mix(pixelAt(from, x - dx * t, y - dy * t), pixelAt(to, x + dx * (1 - t), y + dy * (1 - t)), t);
    }
    return { field, x: offset.x + shift.x * t, y: offset.y + shift.y * t };
  };
}

const textureSize = 384;
const makeNoiseTexture = (scale: number) =>
  Float32Array.from({ length: textureSize ** 2 }, (_, i) => noise((i % textureSize) / scale, Math.floor(i / textureSize) / scale, textureSize / scale));
const wrapTexture = (n: number) => ((n % textureSize) + textureSize) % textureSize;
const textureAt = (layer: Float32Array, x: number, y: number) =>
  layer[wrapTexture(y) * textureSize + wrapTexture(x)];

function makePuffTexture() {
  const texture = new Float32Array(textureSize ** 2);
  const spacing = 24;
  for (let row = 0; row < textureSize / spacing; row++) for (let col = 0; col < textureSize / spacing; col++) {
    const cx = Math.round(spacing * (col + lattice(col, row)));
    const cy = Math.round(spacing * (row + lattice(row + 19, col)));
    const radius = 12 + 10 * lattice(col + 41, row);
    const reach = Math.ceil(radius);
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
      const distance = Math.hypot(dx, dy);
      if (distance >= radius) continue;
      const i = wrapTexture(cy + dy) * textureSize + wrapTexture(cx + dx);
      texture[i] = Math.max(texture[i], 1 - smooth(0, radius, distance));
    }
  }
  return texture;
}
const large = makeNoiseTexture(12);
let puffs: Float32Array | undefined;
let medium: Float32Array | undefined;
let fine: Float32Array | undefined;

export const cloudStyles = [
  { id: "puffs", name: "Cotton puffs", description: "Rounded white billows with soft, shaded edges." },
  { id: "contours", name: "Cloud contours", description: "Soft outlines and nested bands show the cloud bank’s shape." },
  { id: "ribbons", name: "Marine ribbons", description: "Long, translucent streaks give the front a wind-swept look." },
  { id: "satellite", name: "Satellite texture", description: "Fine cloud tops and blue-gray shadows give the layer depth." },
] as const;

export function drawClouds(ctx: CanvasRenderingContext2D, image: ImageData, frame: ReturnType<ReturnType<typeof cloudSequence>>, style: (typeof cloudStyles)[number]["id"]) {
  const { field } = frame;
  if (style === "puffs" || style === "contours") puffs ??= makePuffTexture();
  medium ??= makeNoiseTexture(6);
  if (style === "satellite") fine ??= makeNoiseTexture(3);
  const driftX = Math.round(frame.x * (WIDTH - 1)), driftY = Math.round(frame.y * (HEIGHT - 1));
  const { data } = image;
  for (let i = 0; i < field.length; i++) {
    const col = i % WIDTH, row = Math.floor(i / WIDTH);
    // A positive cover gate keeps decorative detail out of clear areas.
    const cover = field[i], gate = smooth(.015, .28, cover);
    const x = col - driftX + 100, y = row - driftY + 100;
    const broad = textureAt(large, x, y);
    let alpha: number, red: number, green: number, blue: number;
    switch (style) {
      case "puffs": {
        const billow = textureAt(puffs!, x, y);
        const detail = (billow - .42) * .25 + broad * .15 + textureAt(medium, x, y) * .07;
        const body = smooth(.18, .36, cover + detail);
        const light = smooth(.19, .69, cover + (billow - .42) * .17);
        const shadow = smooth(.15, .43, field[Math.max(0, row - 4) * WIDTH + Math.max(0, col - 3)] + detail);
        alpha = (.83 * body + .17 * shadow) * gate;
        red = mix(132, 255, light); green = mix(162, 255, light); blue = mix(188, 251, light);
        break;
      }
      case "contours": {
        const density = cover + broad * .11;
        const spread = Math.max(
          Math.abs(field[row * WIDTH + Math.max(0, col - 12)] - field[row * WIDTH + Math.min(WIDTH - 1, col + 12)]),
          Math.abs(field[Math.max(0, row - 12) * WIDTH + col] - field[Math.min(HEIGHT - 1, row + 12) * WIDTH + col]),
        );
        const uniform = 1 - smooth(.025, .14, spread);
        const billow = textureAt(puffs!, x, y);
        const detail = textureAt(medium, x, y);
        const mottling = (.42 + .58 * uniform) * (.64 * broad + .34 * (billow - .46) + .43 * detail);
        const rim = Math.max(1 - smooth(0, .026, Math.abs(density - .31)),
          1 - smooth(0, .022, Math.abs(density - .62)));
        const fill = .36 * smooth(.29, .33, density) + .13 * smooth(.60, .64, density) + .10 * smooth(.75, .79, density);
        const thinCloud = .09 * uniform * smooth(.25, .85, billow) * smooth(.08, .22, cover) * (1 - smooth(.23, .37, cover));
        alpha = (1.22 * (fill * (1 + .40 * mottling) + thinCloud) + .13 * rim) * gate;
        const light = clamp(.65 * smooth(.33, .89, density) + .16 * rim + .37 * mottling);
        red = mix(92, 226, light); green = mix(147, 235, light); blue = mix(174, 237, light);
        break;
      }
      case "ribbons": {
        const streak = textureAt(medium, Math.floor(x / 3), Math.floor(y * 1.45 + x * .29));
        const veil = cover + streak * .56 + broad * .17;
        alpha = .84 * smooth(.13, .79, veil) * gate;
        const light = smooth(.18, .79, veil);
        red = mix(110, 252, light); green = mix(157, 255, light); blue = mix(181, 255, light);
        break;
      }
      case "satellite": {
        const detail = broad * .28 + textureAt(medium, x, y) * .24 + textureAt(fine!, x, y) * .12;
        const density = cover + detail;
        const upwind = field[Math.max(0, row - 3) * WIDTH + Math.max(0, col - 4)];
        const relief = density + (cover - upwind) * 3 - (broad - textureAt(large, x - 3, y - 3)) * .5;
        const light = smooth(.29, .83, relief);
        alpha = .90 * smooth(.12, .69, density) * gate;
        red = mix(57, 249, light); green = mix(91, 248, light); blue = mix(121, 243, light);
      }
    }
    const p = i * 4;
    data[p] = red; data[p + 1] = green; data[p + 2] = blue; data[p + 3] = alpha * 255;
  }
  ctx.putImageData(image, 0, 0);
}
