import { gridValue } from "../data/forecast-grid.ts";

export const RAIN_TEXTURE_INK = "#195d72";
export const RAIN_TEXTURE_WIDTH = 640;
export const RAIN_TEXTURE_HEIGHT = 560;
export const RAIN_STEPS = [
  { name: "Light", range: "0.005 to under 0.10", start: .005 },
  { name: "Moderate", range: "0.10 to under 0.25", start: .10 },
  { name: "Heavy", range: "0.25 or more", start: .25 },
] as const;

export function rainStepIndex(rate: number) {
  if (rate >= RAIN_STEPS[2].start) return 2;
  if (rate >= RAIN_STEPS[1].start) return 1;
  if (rate >= RAIN_STEPS[0].start) return 0;
  return -1;
}

const circle = (r: number) => `M${-r},0a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`;
type Mark = { x: number; y: number; step: number; shape: string };
type Texture = { size: number; stroke: number; jitter: number; marks: Mark[] };

const placeMarks = (positions: readonly (readonly [number, number])[], shape: string, starts: number[]) =>
  positions.map(([x, y], index) => ({ x, y, step: starts[index], shape }));

export const textures = {
  dots: { size: 13, stroke: 0, jitter: 0, marks: placeMarks(
    [[4, 4], [9, 8], [12, 3], [5, 11], [8, 1], [1, 8]],
    circle(1.2), [0, 1, 1, 2, 2, 2],
  ) },
  stipple: { size: 16, stroke: 0, jitter: 3, marks: placeMarks(
    [[4, 4], [11, 5], [6, 11], [12, 13], [1, 9], [8, 1], [15, 9], [4, 15]],
    circle(1.25), [0, 1, 1, 2, 2, 2, 2, 2],
  ) },
  dashes: { size: 18, stroke: 1.6, jitter: 1.5, marks: placeMarks(
    [[5, 6], [13, 5], [10, 13], [3, 14], [16, 12]],
    "M-1.5,2.5L1.5,-2.5", [0, 1, 1, 2, 2],
  ) },
  rings: { size: 19, stroke: 1.45, jitter: 2, marks: [
    { x: 6, y: 6, step: 0, shape: circle(2.15) },
    { x: 14, y: 13, step: 1, shape: circle(2.5) },
    { x: 6, y: 15, step: 2, shape: circle(2.5) },
    { x: 14, y: 4, step: 2, shape: circle(2.15) },
  ] },
} satisfies Record<string, Texture>;

type TextureStyle = keyof typeof textures;

const jitter = (column: number, row: number, seed: number) => {
  const value = Math.sin(column * 127.1 + row * 311.7 + seed) * 43758.5453;
  return (value - Math.floor(value)) * 2 - 1;
};

export function textureSwatch(style: TextureStyle, step: number) {
  const { size, stroke, marks } = textures[style];
  const paint = stroke ? `fill="none" stroke="${RAIN_TEXTURE_INK}" stroke-width="${stroke}" stroke-linecap="round"` : `fill="${RAIN_TEXTURE_INK}"`;
  const paths = marks.filter(mark => mark.step <= step).map(({ x, y, shape }) =>
    `<path d="${shape}" transform="translate(${x} ${y})"/>`).join("");
  return `<svg class="texture-swatch" viewBox="0 0 ${size} ${size}" ${paint} aria-hidden="true">${paths}</svg>`;
}

export function drawRainTexture(ctx: CanvasRenderingContext2D, style: TextureStyle, rates: number[]) {
  const { size, stroke, jitter: spread, marks } = textures[style];
  const { width, height } = ctx.canvas;
  const paths = marks.map(mark => ({ ...mark, path: new Path2D(mark.shape) }));
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = RAIN_TEXTURE_INK;
  ctx.lineWidth = stroke || 1;
  ctx.lineCap = "round";
  for (let top = 0; top < height; top += size) for (let left = 0; left < width; left += size) {
    const offsetX = spread * jitter(left, top, 1);
    const offsetY = spread * jitter(left, top, 2);
    for (const mark of paths) {
      const x = left + mark.x + offsetX, y = top + mark.y + offsetY;
      if (rainStepIndex(gridValue(rates, x / width, y / height)) < mark.step) continue;
      ctx.setTransform(1, 0, 0, 1, x, y);
      if (stroke) ctx.stroke(mark.path);
      else ctx.fill(mark.path);
    }
  }
  ctx.restore();
}
