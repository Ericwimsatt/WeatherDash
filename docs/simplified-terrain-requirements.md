# Simplified terrain for the scrollable WeatherDash map

Show terrain like a simplified topographic map, with a few broad elevation
tiers in warm brown tones. Where a tier crosses into a park, use the
corresponding darker green within the park boundary. At the default zoom,
the bands should show how land rises from lowlands to major ridges and where
valleys open up. Keep the bands readable beneath roads, labels, and future
weather overlays.

## Scope

Start with San Francisco, the full Lake Tahoe basin and its surrounding
mountains, and San Diego. Give all three the same terrain treatment. Use the
world vector elevation bands outside those areas and at
world zooms. Keep the regional bounds and the existing park, water, road,
bridge, and label layers.

## Continuous panning in the full product

Keep a continuous overview basemap and broad terrain under the regional
detail. Treat region buttons as camera shortcuts. Panning into another
region should bring in its detail automatically. When detailed coverage
is unavailable or still loading, the overview should continue across the
viewport.

Generate neighboring regions on the same tile grid, with a buffer around
each build area so edge shapes use the same surrounding terrain. Use
consistent band thresholds and palettes wherever neighboring regions meet.
Transition the outer coverage edge into the overview while keeping the
individual contour borders crisp. Compare the result at the same zoom on
both sides of a boundary while panning slowly and during a fast swipe.
Load detail for the visible area and keep any lookahead small enough to
meet the client request and transfer budgets.

## Requirements

1. **Choose the source by the rendered result.** Any provider or input
   format is acceptable if it has enough coverage and detail to produce
   the desired bands. Existing USGS 3DEP GeoTIFFs, other elevation grids,
   contour data, and precomputed elevation polygons are all options.
   Record the chosen sources, processing steps, and any required attribution.
2. **Simplify the band shapes.** Smooth the elevation surface or simplify
   the band geometry as appropriate to the source. Preserve large ridges,
   valleys, and lowlands. Remove small isolated patches and jagged edges
   that clutter the map at its default zoom.
3. **Use brown land bands and green park bands.** Start with four or five tiers,
   including the lowest land tier, and tune the thresholds to the landforms
   in each region. On ordinary land, use solid fills that progress from a
   light tan base to deeper browns. Give parks a pale green base. Where an
   elevation band overlaps a park, fill the intersection with the green
   shade for that tier, with subtle changes in green so the park reads as a
   continuous area. Keep the same band shapes and thresholds on both sides
   of the park boundary. Use consistent palettes across the three regions.
4. **Preserve alignment and coverage.** Align the bands and water mask to
   the basemap. Handle missing data separately from valid low elevations.
   Check the transition to the worldwide relief at the regional coverage
   edge. Keep the same simplified band geometry and crisp boundaries when
   zooming in.
5. **Save the shapes that the map draws.** Treat any elevation grid as a
   temporary build input. Keep the finished, georeferenced band polygons,
   the tier thresholds, and the source and build metadata. Publish only
   the display geometry to the serving bucket and browser.

## Drawing from saved shapes

1. Store each elevation area as a polygon or multipolygon, with a tier ID
   and its boundary coordinates. In GeoJSON, the longitude and latitude
   of each vertex locate the shape. Include interior rings where the fill
   has holes.
2. Store the elevation thresholds once per region. A polygon can carry
   `tier: 2`, for example, and refer to the San Francisco range from 120 m
   up to 180 m. Use the tier to select the fill color.
3. Precompute the portions of each band that overlap parks and tag them
   with `park: 1`. Draw these above the ordinary land fills with the park
   palette. Keep the water layer above both fills.
4. Keep the versioned polygon asset for exact redraws. Record the source
   version or retrieval date, request bounds and resolution, and build
   parameters so the shapes can be regenerated when needed. Inputs that
   already contain suitable contour polygons can skip the elevation
   grid entirely.

## Acceptance checks

- Capture the current map and the candidate at the same camera for all
  three regions, at their default views and one closer zoom. Review both
  terrain-only and composed views. Compare the SF candidate with the
  historical references below.
- San Francisco's central hills, Tahoe's basin and surrounding ridges, and
  San Diego's inland hills remain recognizable. At the default view, the
  map shows a small number of clearly distinct solid-color tiers. Where a
  band crosses a park boundary, check that its edge lines up on both sides
  and that the darker green is confined to the overlap. Check that weather
  overlays leave the bands readable and that roads and labels stay legible.
  Check bays, lakes, coastlines, and regional edges for visible seams or
  terrain fills over water.
- Record the band thresholds, palette, display asset dimensions where
  applicable, combined transfer size, and screenshot settings. The current
  three regional WebP files total **828,218 bytes**.
  Aim for a smaller total while preserving recognizable landforms.
- Profile whole-map memory on a target phone at the default view and after
  zooming and switching regions. Keep browser memory tuning as a separate
  release requirement from the terrain prototype. Record renderer and GPU
  memory separately from terrain transfer bytes and decoded image size.

## San Francisco prototype

The prototype covers the city and nearby shoreline. World elevation bands
are visible beyond the prototype footprint. MapLibre draws simplified
terrain polygons so their edges stay crisp when zooming in. The five tiers
use breaks at 60, 120, 180, and 240 meters, the selected revision 3 browns,
and a lower-contrast green palette. Park intersections come from zoom 12 of
the regional PMTiles archive. Regional terrain sources load when their
bounds enter the viewport and are removed when they leave.

With local map assets prepared and NumPy, Pillow, ContourPy, and Shapely 2
installed, run this from the project root to regenerate the GeoJSON. The
script requests a 200 × 225 USGS 3DEP grid and reads it into memory. The
normal build writes only the finished GeoJSON. An offline run can pass
`--elevation PATH` with an EPSG:3857 GeoTIFF covering the prototype bounds.
The bundled polygons use the cached 800 × 900 USGS Bay Area export cropped
and resampled to the smaller grid.

```sh
python3 scripts/prepare-sf-terrain.py
```

In the initial San Francisco view, Chrome requested one GeoJSON file of
**140,169 bytes** uncompressed, or **31,345 bytes** when gzipped offline.
The earlier raster prototype requested one 19,948-byte WebP. The original
map requested 828,218 bytes across three regional terrain images.

A local Chrome run with SwiftShader measured 445 MiB of renderer RSS
and 331 MiB of GPU-process RSS at the default desktop view with the
polygons. At a 390 × 844 viewport, it measured 447 MiB of renderer RSS on
the first San Francisco view and 486 MiB after switching through Tahoe and
San Diego and returning. These are sample process readings under software
rendering. Use a physical phone to validate the release memory target.

## Client request budget

Treat map data bytes and the number of requests needed for the first usable
view as separate release metrics. Defer other regions' archive headers and
tiles until their coverage enters view. Compare direct tile loading with
one compressed, versioned payload per region for the initial view. The
payload can carry elevation bands, land, water, parks, selected roads, and
labels. Fetch additional tiles on interaction and keep forecast refreshes
independent of the static map.

The following local production-build baseline uses cold Chrome contexts.
It counts map data requests through network idle, including archive
headers, terrain, and map glyphs. App code and CSS are excluded.

| Viewport | Initial SF requests | Initial response bytes | Additional requests after one zoom in |
| --- | ---: | ---: | ---: |
| 1320 × 900 | 26 | 1,294,236 | 24 |
| 390 × 844 | 21 | 1,347,668 | 6 |

Repeat the capture on a production preview with a fresh browser context.
Use the Network panel to record the number of requests, response bytes,
and time to the first usable map for the initial view, one zoom in, and a
region switch. Record PMTiles range reads and cache status separately from
the number of archive files. Run a warm reload as a separate measurement.

## Tile-detail verification

Compared the current world zoom 6 and regional zoom 13 archives with two
temporary extracts. All variants used the same production app build. The
desktop and phone-width Chrome runs used matched cameras in San Francisco,
Lake Tahoe, and San Diego at their default views and zoom 14. They also
checked a pan across the eastern Bay Area coverage edge and the world view
at zooms 5 and 6. All archives passed `pmtiles verify`, and the browser
reported no tile errors. Storage figures describe the serving assets for
one published version.

| World / regional tile cap | Storage | Initial SF desktop | Initial SF phone-width |
| --- | ---: | ---: | ---: |
| 6 / 13 (current) | 92.9 MB | 1,294,236 bytes, 26 requests | 1,290,732 bytes, 20 requests |
| 5 / 12 | 35.8 MB | 1,441,788 bytes, 26 requests | 1,389,100 bytes, 20 requests |
| 6 / 12 | 65.9 MB | 1,294,236 bytes, 26 requests | 1,290,732 bytes, 20 requests |

The world zoom 5 cap caused more bytes to be transferred because higher
views reused larger parent tiles. It also dropped small water bodies from
the overview. The regional-only cap preserved the default views and the
crisp SF elevation bands. At zoom 14 it simplified parts of the Tahoe
shoreline and dropped some small waterways. It increased transfer for
the tested deep zooms by about 5–9%. Request counts stayed the same. The
local software-rendered memory samples showed no consistent reduction.

Keep the current caps while testing feature pruning and duplicate reads.
Revisit the regional-only cap against the client transfer budget and use a
physical phone for the release memory comparison.

### Zoom 10 camera test

Kept the world archive at zoom 6, capped the regional archives at zoom 10,
and tested the same production build in a temporary preview with the camera
limited to zoom 10. The regional archives passed `pmtiles verify`. The
serving assets totaled **51.1 MB**, down from 92.9 MB. The initial desktop
SF view widened to show more of the Bay Area. It transferred **1,493,180
bytes in 25 requests**, up from 1,294,236 bytes in 26 requests. At phone
width, it transferred **1,116,228 bytes in 17 requests**, down from
1,290,732 bytes in 20 requests. Local renderer memory at first load was
similar, and a physical phone has yet to be measured.

A fixed zoom of 10 clipped part of Tahoe at phone width and disabled the
world overview. A maximum of 10 kept Tahoe's automatic fit and allowed
zooming out. Either option would require making the SF bridge illustration
visible earlier. Its opacity is zero at zoom 10 in the current style.
Retain the current camera limits while reducing tile content and requests.

### Lean San Francisco prototype

The lean archive preserves the original coverage and zooms 7 through 13.
It retains land and water geometry, park and beach polygons, selected roads,
and place labels. The build strips unrelated layers and attributes. An
offline comparison verified the retained geometry across all 1,806 tiles.
The archive shrank from **28.3 MB to 7.1 MB**. One complete serving set
would shrink from **92.9 MB to 71.7 MB** without changing the zoom controls.

Regional tile sources activate within one extra viewport on each side and
are released beyond that buffer. The world vector source covers gaps. SF
also warms nearby vector tiles after the visible map settles, up to three
reads in parallel. Visible and background reads share a 1 MiB compressed
range cache. Tahoe and San Diego use the same source activation rule with
their existing archives and foreground tile loading.

| SF data in local Chrome | Desktop | Phone-width |
| --- | ---: | ---: |
| Before, through first map idle | 1,294,236 bytes, 26 requests | 1,290,732 bytes, 20 requests |
| Lean, through first map idle | 270,895 bytes, 11 requests | 371,511 bytes, 9 requests |
| Lean, including the warmed startup buffer | 629,763 bytes, 37 requests | 492,162 bytes, 17 requests |

After warming, pans of 90% of a viewport in all four directions required
zero new range reads before the map settled in both viewport sizes.
The desktop total includes more background requests than before. In the
matched pan, zoom, and region-switch sequence, renderer RSS on returning to
SF went from 665 to 540 MiB on desktop and 581 to 513 MiB at phone width.
These are samples from software-rendered Chrome. A physical-phone memory
check is still needed before release.

### World elevation bands

The world layer uses NOAA ETOPO 2022 ice-surface elevations
sampled every 12 arcminutes. It uses the SF land palette with broad world
thresholds at 250, 750, 1,500, and 2,500 m. The basemap supplies the lowest
land color and the water mask. The world archive covers zooms 0 through 5
and the existing regional layers draw above it at closer zooms.

The selected vector archive is 400,106 bytes. The prior shaded-relief
archive was 918,672 bytes, and the flat-color raster trial was 463,975
bytes. At the world camera (zoom 1.7), local Chrome read 33,752 bytes in 5
requests for the vector terrain on both viewport sizes. The raster trial
transferred 46,816 bytes in 27 requests on desktop and 28,324 bytes in 10
requests at phone width. These figures count only the world terrain layer.
The vector edges remained crisp when zoomed in outside regional coverage.

`npm run maps:prepare` generates the world bands when the archive is
missing. The generator uses NumPy, SciPy, ContourPy, Shapely 2, and
`mapbox-vector-tile`. It downloads a temporary NOAA subset by default and
also accepts a cached subset via `--elevation PATH`.

```sh
python3 scripts/prepare-world-bands.py
```

Open `/?view=world` to start at the world camera. Smoothing the boundary
between world bands and full regional detail is tracked in `user_todo.md`.

## Find the pre-scrollable San Francisco visuals

The **selected San Francisco map (revision 3)** is the terrain reference.
It shows the brown bands around Twin Peaks and the corresponding green
bands within park boundaries. The homepage screenshot shows the treatment
with forecast readings and a temperature color overlay.

Run these commands from a WeatherDash checkout with commit `a21c745`
available:

```sh
terrain_ref_dir="$(mktemp -d)"
git show a21c745:docs/sf-map-exploration/review-v3/main-map.png > "$terrain_ref_dir/selected-sf-map.png"
git show a21c745:docs/sf-map-exploration/site-map-desktop.png > "$terrain_ref_dir/homepage-desktop.png"
open "$terrain_ref_dir"
```

On platforms without `open`, use the file browser to open the directory
printed by `printf '%s\n' "$terrain_ref_dir"`.

To run the last pre-scrollable `liveDev` version, use a separate worktree
at `a725d07`, the parent of the first scrollable map commit `7e438f3`:

```sh
legacy_map_dir="$(mktemp -d)/weatherdash-pre-scroll"
git worktree add --detach "$legacy_map_dir" a725d07
cd "$legacy_map_dir"
npm ci
npm run dev -- --port 4489 --strictPort
```

Open [the historical homepage](http://127.0.0.1:4489/). Its terrain comes
from [the original SF SVG](../src/assets/maps/san-francisco.svg), which
is also present in the current checkout.

## Current implementation pointers

- [Terrain generation](../scripts/prepare-map-relief.py) contains the
  USGS GeoTIFF export, height bands, hill shading, and WebP export.
- [Basemap styling](../src/data/basemap.ts) places the rasters on the map
  and controls the blend between world and regional relief.
- [Map asset preparation](../scripts/prepare-basemaps.sh) is the entry
  point for regenerating the map assets.
