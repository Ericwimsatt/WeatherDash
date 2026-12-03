# WeatherDash

A client-rendered Octane weather dashboard on Cloudflare Pages, with TanStack
Query and a D1/SQLite database. Static assets are delivered by Pages;
only `/api/*` invokes Functions. The original Sunline dashboard styling remains.

## Run locally

Requires Node 22.22.2 or later (Node 24+ recommended for the native TypeScript
and SQLite tests).

```sh
npm ci
npm run db:migrate
npm run preview
```

Open http://localhost:8788. Preview uses **local D1**, independently of the remote
database. For UI development with hot reload, keep Pages preview running and run
`npm run dev` in a second terminal; Vite proxies `/api` to port 8788.

```sh
npm test
npm run typecheck
npm run build
npm run functions:build
```

## Map homepage

The homepage is a pannable MapLibre basemap. The three buttons frame San
Francisco, Lake Tahoe, and San Diego. The world overview uses OpenStreetMap
features from Protomaps through zoom 6. A single California-wide basemap
archive goes through zoom 12 and a separate continuous terrain archive
goes through zoom 10 and reuses those contours at higher zooms. Both extend past the state boundary. San Francisco
also shows the original Golden Gate and Bay Bridge illustrations.
Existing forecast detail URLs keep using the D1-backed weather pipeline.

For local development, install the [PMTiles CLI](https://docs.protomaps.com/pmtiles/cli)
and Python with NumPy, Pillow, ContourPy, Shapely 2, and
`mapbox-vector-tile`, then run `npm run maps:prepare` before `npm run dev`.
The preparation command generates California-wide basemap and terrain
PMTiles archives. Keep the original GeoTIFFs as build inputs. The
browser downloads only the vector tiles it needs.
For an offline terrain build, `MAP_ELEVATION_DIR` can point to cached
EPSG:3857 elevation exports named `california.tiff` and covering the recipe
bounds. The contour settings are in `src/data/regional-terrain.json`.
Generated files live in `map-data/` and are served by Vite in development.
The Protomaps build date is pinned in `scripts/prepare-basemaps.sh`.
`PMTILES_BIN` and `PROTOMAPS_ARCHIVE` can override the local extractor and
source archive.

For Pages, publish `world.pmtiles`, `california-lean-v4.pmtiles`, and
`california-terrain-v4.pmtiles` to an R2 custom domain. Set
`VITE_MAP_DATA_URL` to the URL of that archive directory before building.
Allow the Pages origin to issue range GETs and expose `ETag` and
`Content-Range` in the bucket's CORS settings. The PMTiles files stay
outside the Pages build. [Protomaps hosting setup](https://docs.protomaps.com/pmtiles/cloud-storage)

The browser keeps drawing the basemap during movement. After movement
stops, it uses cached elevation and delays additional terrain range reads
by 200 ms. The last loaded terrain level stays visible while MapLibre
loads a replacement for the whole viewport. Visible tiles load first,
then the browser warms half a
viewport beyond each edge. Terrain is hidden for visible map areas larger
than half of California's total area, about 212,000 km². Weather prefetch
uses the existing location cache and a separate ten-second dwell, and only
runs when a supported forecast point is in view.

Terrain and basemap requests go to R2. Weather requests use the existing
Pages Functions and D1 weather pipeline.
Cloudflare account-wide usage is separate from these asset measurements.
See the [terrain plan](docs/simplified-terrain-requirements.md#lean-san-francisco-prototype)
for the lean map and scrolling-buffer measurements.

The original three-region smoke test measured 8.0–9.5 MiB of JavaScript
heap and 367–414 MiB of Chrome renderer RSS. The revised test included a
deep zoom in San Diego before returning to SF. It measured 8.3–11.4 MiB of
heap after garbage collection and 384–474 MiB of renderer RSS. Both used
desktop Chrome at 1320 × 900 with software WebGL. The revised desktop and
mobile run requested 11.1 MB in 222 PMTiles byte ranges and made zero
weather requests. These readings describe a local browser session.

When forecasts return to the homepage, read the shared D1 cache first.
A stale or missing snapshot becomes eligible for one shared refresh
after the map has stayed on a supported area for 10 seconds.

## Data flow

The dashboard reads weather and map data from D1 first. A browser then asks
`POST /api/weather-refresh?region=…` whether it should refresh. D1 grants one
eight-minute upload claim per region, at most once every 60 minutes measured
from the attempt. The cooldown still applies if the tab closes or a provider
fails. Other browsers continue to read D1 and can briefly wait for an active
refresh to finish.

The winning browser calls the providers and uploads the results with its claim.
The API checks the region, coordinates, provider, station, row shape, and date
range before merging each upload into D1. A failed feed leaves its existing
valid coverage available. If a browser can read an Open-Meteo `Retry-After`
header on a rate-limited response, D1 pauses Open-Meteo for that region until
the requested time, up to 24 hours. NWS and NOAA can refresh during that pause.

- **Point forecasts and sun times:** Open-Meteo, with the region's coordinates
  batched together.
- **Cloud and rain:** Open-Meteo's 7×7 San Francisco grid, batched across the
  forecast horizon.
- **Recorded weather:** NWS station observations from the mappings in
  `src/config.ts`. These are nearby station measurements. Exact hourly rain
  intervals are retained for runoff calculations.
- **Tides:** NOAA future predictions and measured levels at exact hour
  boundaries, in feet relative to MLLW.
- **Water temperature:** NOAA daily means, with sample count and partial-day
  status, plus Open-Meteo marine forecasts for swim locations.

Completed hours show observations where available. Missing observations appear
as gaps. Elapsed cloud and rain grid frames and elapsed modeled UV do not
become historical observations. The timeline has three visible history days.
D1 retains up to seven preceding days of data to support the four-day runoff
calculation for the earliest visible date. All current regions use fixed
**PST (UTC−08:00, no daylight saving)**, including NOAA's local standard time.

## Database

`migrations/0002_weather_refresh.sql` adds three tables:

- `weather_refresh` holds the cooldown, current claim, and Open-Meteo backoff
  for each configured region.
- `weather_current` holds one current snapshot per coordinate. Refreshes
  replace forecasts for the same hour or day, remove elapsed forecasts, and
  preserve recent observations with their original source and data kind.
  Snapshots use JSON so updating many hours takes one row write per location.
- `weather_grid` holds one JSON forecast per region, grid version and day.
  Each frame has one cloud array and one rain array in grid-point order.

Weather reads combine snapshots with usable rows from the legacy tables.
When both contain the same record, the most recently retrieved version wins.
The `liveDev` preview writes snapshots, grids, and refresh claims to the new
tables. The production site can continue reading and writing the legacy tables.
Reads also enforce the rolling coverage so elapsed forecasts stay hidden if no
browser has refreshed recently. Client uploads remain client-reported data.
The claim limits which client can upload for a region, and validation checks
the shape and source identifiers.

`WEATHER_REGIONS` in `src/config.ts` defines the Bay Area and San Diego refresh
coverage. Additional regions need a stable ID, point and swim locations,
station mappings, and an optional grid. Regions outside Pacific standard time
also need time-zone handling for NOAA.

## Cloudflare

The remote `weatherdash` database is configured in `wrangler.toml`. Its initial
migration has been applied. No other database is used or modified. Local
migration state and data are in ignored `.wrangler/`.

```sh
npx wrangler login
npm run db:migrate:remote
npm run deploy
```

Deploy builds `dist/` and uploads Pages Functions with the `DB` binding. This
repository implementation does not itself imply the live Pages site has been
deployed. Pages' built-in SPA fallback handles region deep links; `_routes.json`
keeps static traffic out of Functions. No weather-provider API key is needed.

Regenerate binding types after changing Wrangler configuration:

```sh
npm run cf:types
```

Check provider usage terms before
changing the app's use or scale; Open-Meteo's public free API is for
noncommercial use.
