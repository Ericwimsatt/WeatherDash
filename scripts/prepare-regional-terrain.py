"""Build continuous California elevation polygons from local parks and USGS heights."""
import argparse
import gzip
import io
import json
import math
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from subprocess import CalledProcessError, check_output, run
from tempfile import TemporaryDirectory

import numpy as np
from contourpy import contour_generator
from PIL import Image, ImageDraw
from shapely import MultiPolygon, Polygon, box

ROOT = Path(__file__).resolve().parents[1]
TERRAIN = json.loads((ROOT / "src/data/regional-terrain.json").read_text())
USGS = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"


def mercator(longitude, latitude):
    radius = 6378137
    return radius * math.radians(longitude), radius * math.asinh(math.tan(math.radians(latitude)))


def valid_elevation(values):
    return np.isfinite(values) & (values > -100) & (values < 9000)


def download_grid(recipe):
    width, height = recipe["grid"]
    west, south, east, north = recipe["bounds"]
    left, bottom = mercator(west, south)
    right, top = mercator(east, north)
    x_edges = np.linspace(0, width, math.ceil(width / 850) + 1, dtype=int)
    y_edges = np.linspace(0, height, math.ceil(height / 850) + 1, dtype=int)
    result = np.empty((height, width), dtype=np.float32)

    def download(bounds):
        x0, y0, x1, y1 = bounds
        projected = (left + (right - left) * x0 / width, top - (top - bottom) * y1 / height,
                     left + (right - left) * x1 / width, top - (top - bottom) * y0 / height)
        # This corner of the survey is entirely offshore.
        ocean_east, ocean_north = mercator(-122.1, 34.7)
        if projected[2] <= ocean_east and projected[3] <= ocean_north:
            result[y0:y1, x0:x1] = np.nan
            return
        bbox = ",".join(map(str, projected))
        size = (int(x1 - x0), int(y1 - y0))
        try:
            data = check_output([
                "curl", "--fail", "--silent", "--show-error", "--retry", "2", "--retry-all-errors",
                "--max-time", "50", "--get", USGS, "--data-urlencode", f"bbox={bbox}", "--data",
                f"bboxSR=3857&imageSR=3857&size={size[0]},{size[1]}&format=tiff"
                "&pixelType=F32&adjustAspectRatio=false&f=image",
            ])
            with Image.open(io.BytesIO(data)) as image:
                if image.size != size:
                    raise ValueError(f"Unexpected elevation grid size: {image.size}")
                result[y0:y1, x0:x1] = np.asarray(image, dtype=np.float32)
        except (CalledProcessError, OSError):
            if min(size) < 500:
                raise
            mx, my = (x0 + x1) // 2, (y0 + y1) // 2
            for child in [(x0, y0, mx, my), (mx, y0, x1, my),
                          (x0, my, mx, y1), (mx, my, x1, y1)]:
                download(child)

    chunks = [(x0, y0, x1, y1) for y0, y1 in zip(y_edges, y_edges[1:])
              for x0, x1 in zip(x_edges, x_edges[1:])]
    with ThreadPoolExecutor(max_workers=4) as workers:
        list(workers.map(download, chunks))
    return result


def read_grid(recipe, cached):
    width, height = recipe["grid"]
    if cached is None:
        return download_grid(recipe)

    # An offline run can crop a larger, north-up EPSG:3857 export.
    with Image.open(cached) as image:
        scale = image.tag_v2.get(33550)
        tie = image.tag_v2.get(33922)
        keys = image.tag_v2.get(34735, ())
        projection = (3072, 0, 1, 3857)
        if not scale or not tie or not any(keys[i:i + 4] == projection for i in range(4, len(keys), 4)):
            raise ValueError("Cached elevation must be a north-up EPSG:3857 GeoTIFF")
        west, south, east, north = recipe["bounds"]
        left, top = mercator(west, north)
        right, bottom = mercator(east, south)
        crop = (tie[0] + (left - tie[3]) / scale[0], tie[1] + (tie[4] - top) / scale[1],
                tie[0] + (right - tie[3]) / scale[0], tie[1] + (tie[4] - bottom) / scale[1])
        x0, y0, x1, y1 = crop
        # A GeoTIFF exported at the exact requested bounds can differ by rounding.
        tolerance = 0.001
        if min(x0, y0) < -tolerance or x1 > image.width + tolerance or y1 > image.height + tolerance:
            raise ValueError("Cached elevation does not cover the recipe bounds")
        crop = (max(0, x0), max(0, y0), min(image.width, x1), min(image.height, y1))
        values = np.array(image, dtype=np.float32)
        valid = valid_elevation(values)

        def resize(grid):
            return np.asarray(Image.fromarray(grid).resize((width, height), Image.Resampling.BILINEAR, box=crop))

        weights = resize(valid.astype(np.float32))
        return np.divide(resize(np.where(valid, values, 0)), weights,
                         out=np.full((height, width), np.nan, dtype=np.float32), where=weights > 0.5)


def smooth(values):
    weights = np.array([1, 4, 6, 4, 1], dtype=np.float32) / 16
    for axis in (0, 1):
        padding = [(0, 0), (0, 0)]
        padding[axis] = (2, 2)
        padded = np.pad(values, padding, mode="edge")
        values = sum(weight * np.take(padded, np.arange(values.shape[axis]) + i, axis=axis)
                     for i, weight in enumerate(weights))
    return values


def polygons(geometry):
    if isinstance(geometry, Polygon):
        if not geometry.is_empty:
            yield geometry
    else:
        for part in getattr(geometry, "geoms", ()):
            yield from polygons(part)


def park_mask(archive, width, height):
    # Rasterize tile-buffered park polygons once at twice the terrain grid
    # resolution. Combining masks avoids dissolving millions of overlapping
    # park-tile vertices into one statewide polygon.
    features = json.loads(check_output(["node", ROOT / "scripts/regional-terrain-parks.mjs", archive]))
    scale = 2
    mask = Image.new("1", (width * scale, height * scale))
    for rings in features:
        points = [[(round((x + .5) * scale - .5), round((y + .5) * scale - .5)) for x, y in ring] for ring in rings]
        left = min(x for ring in points for x, _ in ring)
        top = min(y for ring in points for _, y in ring)
        right = max(x for ring in points for x, _ in ring)
        bottom = max(y for ring in points for _, y in ring)
        feature = Image.new("1", (right - left + 1, bottom - top + 1))
        draw = ImageDraw.Draw(feature)
        for ring, original in zip(points, rings):
            area = sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(original, original[1:]))
            if area:
                draw.polygon([(x - left, y - top) for x, y in ring], fill=int(area > 0))
        # A hole in one park must leave another overlapping park untouched.
        mask.paste(1, (left, top, right + 1, bottom + 1), feature)

    return np.asarray(mask)


def local_relief(elevation):
    # Estimate the low ground within roughly a 30 km neighborhood on a
    # coarse grid. Interpolation keeps the reference continuous across tiles.
    stride = 8
    radius = 4
    height, width = elevation.shape
    coarse_size = (math.ceil(width / stride), math.ceil(height / stride))
    coarse = np.asarray(Image.fromarray(elevation).resize(coarse_size, Image.Resampling.BOX))
    context = np.pad(coarse, radius, mode="edge")
    neighborhoods = np.lib.stride_tricks.sliding_window_view(context, (2 * radius + 1,) * 2)
    baseline = np.quantile(neighborhoods, .20, axis=(-2, -1)).astype(np.float32)
    ground = np.asarray(Image.fromarray(baseline).resize((width, height), Image.Resampling.BILINEAR))
    return elevation - np.maximum(0, ground - 30)


def tile_grid(data, valid, columns, rows, extent, minimum):
    # Take the same survey samples on both sides of a tile edge. The extra
    # samples place any inferred contour boundary outside the tile buffer.
    west, north, east, south = extent
    x0 = max(0, columns.searchsorted(west) - 2)
    x1 = min(len(columns), columns.searchsorted(east) + 2)
    y0 = max(0, rows.searchsorted(north) - 2)
    y1 = min(len(rows), rows.searchsorted(south) + 2)
    if x1 - x0 < 2 or y1 - y0 < 2:
        return None
    heights = data[y0:y1, x0:x1]
    present = valid[y0:y1, x0:x1]
    if not np.any(present & (heights >= minimum)):
        return None
    return contour_generator(x=columns[x0:x1], y=rows[y0:y1],
                             z=np.ma.masked_where(~present, heights), fill_type="OuterOffset")


def tile_contours(generator, thresholds, clip, min_area, park):
    if generator is None:
        return
    for tier, (lower, upper) in enumerate(zip(thresholds, [*thresholds[1:], np.inf]), 1):
        paths, offsets = generator.filled(lower, upper)
        parts = []
        for path, indices in zip(paths, offsets):
            exterior, *holes = [path[a:b] for a, b in zip(indices, indices[1:])]
            shape = Polygon(exterior, holes)
            if shape.area < min_area:
                continue
            if not shape.is_valid:
                shape = shape.buffer(0)
            if not clip.covers(shape):
                shape = shape.intersection(clip)
            parts.extend(polygons(shape))
        if parts:
            yield {"geometry": MultiPolygon(parts), "properties": {"tier": tier, "park": park}}


def build(recipe, archive, cached, output):
    values = read_grid(recipe, cached)
    valid = valid_elevation(values)
    height_sum = smooth(np.where(valid, np.maximum(values, 0), 0))
    coverage = smooth(valid.astype(np.float32))
    elevation = np.divide(height_sum, coverage, out=np.zeros_like(height_sum), where=coverage > 0)
    relief = local_relief(elevation)
    width, height = recipe["grid"]
    print("Reading the statewide park mask", flush=True)
    parks = park_mask(archive, width, height)
    # Trace the same thresholds on the finer grid inside parks.
    fine_size = (2 * width, 2 * height)
    fine_relief = np.asarray(Image.fromarray(relief).resize(fine_size, Image.Resampling.BILINEAR))
    fine_valid = np.asarray(Image.fromarray(coverage > .5).resize(fine_size, Image.Resampling.NEAREST))

    write_archive(recipe, [(relief, coverage > .5), (fine_relief, parks & fine_valid)], output)


def write_archive(recipe, fields, output):
    import mapbox_vector_tile

    west, south, east, north = recipe["bounds"]
    left, right = (west + 180) / 360, (east + 180) / 360
    tile_y = lambda latitude: (1 - math.asinh(math.tan(math.radians(latitude))) / math.pi) / 2
    top, bottom = tile_y(north), tile_y(south)
    grids = []
    for data, valid in fields:
        height, width = data.shape
        columns = left + (np.arange(width) + .5) * (right - left) / width
        rows = top + (np.arange(height) + .5) * (bottom - top) / height
        grids.append((data, valid, columns, rows))

    thresholds = recipe["thresholds"]
    min_zoom, max_zoom = 7, recipe["maxZoom"]
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temporary:
        scratch = Path(temporary)
        database_path = scratch / "terrain.mbtiles"
        archive = scratch / "terrain.pmtiles"
        with sqlite3.connect(database_path) as database:
            database.executescript("""
                CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER,
                                    tile_data BLOB, PRIMARY KEY (zoom_level, tile_column, tile_row));
            """)
            database.executemany("INSERT INTO metadata VALUES (?, ?)", {
                "name": "California elevation bands", "format": "pbf",
                "bounds": ",".join(map(str, recipe["bounds"])),
                "minzoom": str(min_zoom), "maxzoom": str(max_zoom),
                "json": json.dumps({"vector_layers": [{"id": "elevation", "minzoom": min_zoom,
                    "maxzoom": max_zoom, "fields": {"tier": "Number", "park": "Number"}}]}),
            }.items())
            for zoom in range(min_zoom, max_zoom + 1):
                print(f"Writing terrain tiles at zoom {zoom}", flush=True)
                size = 2 ** zoom
                # Anchor overview subsampling to the shared grid. It keeps
                # nearby tiles consistent while avoiding sub-pixel geometry.
                stride = 2 ** max(0, 10 - zoom)
                zoom_grids = [(data[::stride, ::stride], valid[::stride, ::stride],
                               columns[::stride], rows[::stride]) for data, valid, columns, rows in grids]
                pixel = 1 / (256 * size)
                for y in range(math.floor(top * size), math.ceil(bottom * size)):
                    for x in range(math.floor(left * size), math.ceil(right * size)):
                        west, north, east, south = x / size, y / size, (x + 1) / size, (y + 1) / size
                        extent = (west - pixel, north - pixel, east + pixel, south + pixel)
                        clip = box(*extent)
                        features = []
                        for park, grid in enumerate(zoom_grids):
                            local = tile_grid(*grid, extent, thresholds[0])
                            features.extend(tile_contours(local, thresholds, clip, pixel ** 2 / 4, park))
                        if features:
                            data = mapbox_vector_tile.encode({"name": "elevation", "features": features},
                                default_options={"quantize_bounds": (west, north, east, south), "y_coord_down": True})
                            database.execute("INSERT INTO tiles VALUES (?, ?, ?, ?)",
                                             (zoom, x, size - 1 - y, gzip.compress(data, mtime=0)))
                database.commit()
        cli = os.environ.get("PMTILES_BIN", "pmtiles")
        run([cli, "convert", str(database_path), str(archive)], check=True)
        run([cli, "verify", str(archive)], check=True)
        archive.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--parks", type=Path)
    parser.add_argument("--elevation", type=Path, help="Use a cached EPSG:3857 GeoTIFF covering the recipe bounds")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    default_dir = ROOT / "map-data"
    version = TERRAIN["archiveVersion"]
    output = args.output or default_dir / f"california-terrain-v{version}.pmtiles"
    build(TERRAIN, args.parks or default_dir / f"california-lean-v{version}.pmtiles", args.elevation, output)
