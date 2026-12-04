import { warmCalifornia, type TemperatureEnv } from "../server/map-temperature.ts";

export default {
  async scheduled(controller, env) {
    await warmCalifornia(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<TemperatureEnv>;
