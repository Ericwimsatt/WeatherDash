"""Generate the low-detail ETOPO 2022 vector elevation overlay."""

import argparse
import gzip
import json
import os
import sqlite3
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory

import numpy as np
from scipy.io import netcdf_file
from scipy.ndimage import gaussian_filter, map_coordinates

ROOT = Path(__file__).resolve().parents[1]
RECIPE = json.loads((ROOT / "src/data/world-bands.json").read_text())
ETOPO = ("https://oceanwatch.pifsc.noaa.gov/erddap/griddap/"
         "ETOPO_2022_v1_60s.nc?z[0:12:10799][0:12:21599]")
TILE_SIZE = 256


def load_grid(source):
    with netcdf_file(str(source), mmap=False) as grid:
        height = np.asarray(grid.variables["z"][:], dtype=np.float32)
        longitude = np.asarray(grid.variables["longitude"][:], dtype=np.float64)
        latitude = np.asarray(grid.variables["latitude"][:], dtype=np.float64)
    if height.shape != (len(latitude), len(longitude)) or not np.isfinite(height).all():
        raise ValueError("Expected a complete ETOPO latitude/longitude grid")
    if not np.isclose(np.diff(longitude).mean() * len(longitude), 360):
        raise ValueError("Expected global cyclic longitude coverage")
    # Work at overview scale. Wrap the smoothing kernel at the antimeridian.
    height = gaussian_filter(np.maximum(height, 0), 0.85, mode=("nearest", "wrap"))
    return np.pad(height, ((0, 0), (0, 1)), mode="wrap"), longitude, latitude


def samples(grid, x, y):
    height, longitude, latitude = grid
    longitudes = x * 360 - 180
    latitudes = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * y))))
    column = (longitudes - longitude[0]) % 360 / (longitude[1] - longitude[0])
    row = (latitudes - latitude[0]) / (latitude[1] - latitude[0])
    rows, columns = np.meshgrid(row, column, indexing="ij")
    return map_coordinates(height, (rows, columns), order=1, mode="nearest")


def polygons(shape):
    if shape.geom_type == "Polygon":
        if not shape.is_empty:
            yield shape
    elif hasattr(shape, "geoms"):
        for child in shape.geoms:
            yield from polygons(child)


def elevation_shapes(grid):
    from contourpy import contour_generator
    from shapely import Polygon, make_valid

    axis = np.linspace(0, 1, len(grid[1]) + 1)
    contours = contour_generator(x=axis, y=axis, z=samples(grid, axis, axis), fill_type="OuterOffset")
    levels = []
    for threshold in RECIPE["thresholds"]:
        points, offsets = contours.filled(threshold, np.inf)
        shapes = []
        for path, indices in zip(points, offsets):
            exterior, *holes = [path[a:b] for a, b in zip(indices, indices[1:])]
            shapes.extend(polygons(make_valid(Polygon(exterior, holes))))
        levels.append(shapes)
    return levels


def vector_tiles(levels, zoom):
    import mapbox_vector_tile
    from shapely import STRtree, box

    across = 2 ** zoom
    pixel = 1 / (across * TILE_SIZE)
    trees = []
    for shapes in levels:
        simplified = [shape.simplify(pixel * 0.6) for shape in shapes if shape.area >= pixel ** 2 * 2]
        trees.append(STRtree(simplified))
    for y in range(across):
        for x in range(across):
            bounds = (x / across, y / across, (x + 1) / across, (y + 1) / across)
            west, north, east, south = bounds
            clip = box(west - pixel, north - pixel, east + pixel, south + pixel)
            features = []
            for tier, tree in enumerate(trees, 1):
                for index in tree.query(clip, predicate="intersects"):
                    for shape in polygons(tree.geometries[index].intersection(clip, grid_size=pixel / 64)):
                        features.append({"geometry": shape, "properties": {"tier": tier}})
            if features:
                encoded = mapbox_vector_tile.encode({"name": "elevation", "features": features},
                                                    default_options={"quantize_bounds": bounds, "y_coord_down": True})
                yield x, y, gzip.compress(encoded, mtime=0)


def prepare(database_path, source):
    levels = elevation_shapes(load_grid(source))
    with sqlite3.connect(database_path) as database:
        database.executescript("""
            CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB,
                                PRIMARY KEY (zoom_level, tile_column, tile_row));
        """)
        metadata = {
            "name": "World elevation bands (NOAA ETOPO 2022)", "center": "0,0,2",
            "minzoom": "0", "maxzoom": str(RECIPE["maxZoom"]), "bounds": "-180,-85.05112878,180,85.05112878",
            "format": "pbf", "attribution": "NOAA NCEI ETOPO 2022",
            "json": json.dumps({"vector_layers": [
                {"id": "elevation", "fields": {"tier": "Number"}, "minzoom": 0, "maxzoom": RECIPE["maxZoom"]},
            ]}),
        }
        database.executemany("INSERT INTO metadata VALUES (?, ?)", metadata.items())
        for zoom in range(RECIPE["maxZoom"] + 1):
            tiles = vector_tiles(levels, zoom)
            database.executemany("INSERT INTO tiles VALUES (?, ?, ?, ?)",
                                 ((zoom, x, 2 ** zoom - 1 - y, data) for x, y, data in tiles))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--elevation", type=Path, help="Reuse a global ERDDAP NetCDF elevation subset")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "map-data")
    options = parser.parse_args()
    options.output_dir.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=options.output_dir) as temp:
        scratch = Path(temp)
        source = options.elevation or scratch / "elevation.nc"
        if options.elevation is None:
            run(["curl", "--fail", "--silent", "--show-error", "--location", "--globoff", "--retry", "2",
                 "--max-time", "90", ETOPO, "--output", str(source)], check=True)
        database = scratch / "world-bands.mbtiles"
        archive = scratch / "world-bands-vector-v1.pmtiles"
        prepare(database, source)
        pmtiles = os.environ.get("PMTILES_BIN", "pmtiles")
        run([pmtiles, "convert", str(database), str(archive)], check=True)
        run([pmtiles, "verify", str(archive)], check=True)
        archive.replace(options.output_dir / archive.name)
