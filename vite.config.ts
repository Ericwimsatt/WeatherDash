import { defineConfig, type Plugin } from "vite";
import { octane } from "@octanejs/vite-plugin";

const apiOrigin = "http://127.0.0.1:8788";

function localApi(mode: string): Plugin {
  return {
    name: "weatherdash-local-api",
    async configureServer(server) {
      const demo = mode === "weather-demo" ? (await import("./scripts/demo-map-weather.ts")).demoMapWeather() : null;
      server.middlewares.use((request, response, next) => {
        const url = new URL(request.url ?? "/", apiOrigin);
        if (!url.pathname.startsWith("/api/")) return next();

        if (request.method !== "GET" && request.method !== "HEAD") {
          const { host = "", origin } = request.headers;
          const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
          if (request.headers["sec-fetch-site"] === "cross-site" ||
              (origin && (!localHost || origin !== `http://${host}`))) {
            response.writeHead(403, { "Content-Type": "application/json" });
            return response.end(JSON.stringify({ error: "Cross-origin local API request" }));
          }
          // Wrangler checks the origin against its upstream listener after proxying.
          if (origin) request.headers.origin = apiOrigin;
        }

        if (demo && url.pathname === "/api/map-temperature") {
          void demo(request, response, url);
          return;
        }
        return next();
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [localApi(mode), octane()],
  build: {
    rolldownOptions: { input: { dashboard: "index.html", map: "map.html" } },
  },
  server: { proxy: { "/api": apiOrigin } },
}));
