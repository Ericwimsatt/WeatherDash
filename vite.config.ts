import { defineConfig } from "vite";
import { octane } from "@octanejs/vite-plugin";
export default defineConfig({
  plugins: [octane()],
  build: {
    rolldownOptions: { input: { dashboard: "index.html", map: "map.html" } },
  },
  server: { proxy: { "/api": "http://127.0.0.1:8788" } },
});
