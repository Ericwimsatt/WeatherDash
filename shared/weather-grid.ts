import { z } from "zod";
import { dateSchema } from "./model.ts";
import { forecastHourHasElapsed } from "./current-weather.ts";

export const GRID_COLUMNS = 7;
export const GRID_ROWS = 7;
export const GRID_POINTS = GRID_COLUMNS * GRID_ROWS;

export const weatherGridSchema = z.object({
  date: dateSchema,
  frames: z.record(
    z.string().regex(/^(?:[0-9]|1[0-9]|2[0-3])$/),
    z.object({
      cloud: z.array(z.number().min(0).max(100)).length(GRID_POINTS),
      rain: z.array(z.number().min(0).max(100)).length(GRID_POINTS),
    }).strict(),
  ),
}).strict();

export type WeatherGrid = z.infer<typeof weatherGridSchema>;

export function currentGrid(grid: WeatherGrid, now: number): WeatherGrid {
  return {
    date: grid.date,
    frames: Object.fromEntries(Object.entries(grid.frames).filter(
      ([hour]) => !forecastHourHasElapsed(grid.date, hour, now),
    )),
  };
}
