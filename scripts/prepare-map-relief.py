"""Generate world shaded-relief tiles and higher-resolution USGS regional relief."""
import io
import os
import sqlite3
from pathlib import Path
from subprocess import PIPE, run
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import numpy as np
from PIL import Image

USGS = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"
NATURAL_EARTH = "https://naturalearth.s3.amazonaws.com/50m_raster/SR_50M.zip"
WORLD_MAX_ZOOM = 5
TILE_SIZE = 256
# Match the regional PMTiles extracts.
REGIONS = {
    "san-francisco": (-123.08, 36.96, -121.66, 38.32),
    "tahoe": (-120.52, 38.58, -119.67, 39.50),
    "san-diego": (-117.77, 32.48, -116.70, 33.38),
}
HEIGHTS = [0, 80, 200, 450, 800, 1200, 1600, 1950, 2250, 2550, 2900, 3300]
COLORS = [
    [243, 237, 221], [238, 228, 207], [232, 216, 192], [227, 207, 177],
    [222, 197, 163], [215, 187, 149], [210, 178, 142], [205, 169, 134],
    [196, 158, 122], [188, 149, 115], [182, 141, 109], [177, 134, 102],
]


def draw_relief(region, bounds, output):
    bbox = ",".join(map(str, bounds))
    raster = run([
        "curl", "--fail", "--silent", "--show-error", "--retry", "2",
        "--max-time", "30", "--get", USGS, "--data-urlencode", f"bbox={bbox}",
        "--data", "bboxSR=4326&imageSR=3857&size=800,900&format=tiff"
                  "&pixelType=F32&adjustAspectRatio=false&f=image",
    ], check=True, stdout=PIPE).stdout
    with Image.open(io.BytesIO(raster)) as image:
        elevation = np.array(image, dtype=np.float32)
    valid = np.isfinite(elevation) & (elevation > -100)
    elevation = np.where(valid, elevation, 0)
    bands = np.clip(np.searchsorted(HEIGHTS, elevation, side="right") - 1, 0, len(COLORS) - 1)
    colors = np.array(COLORS, dtype=np.float32)[bands]
    dy, dx = np.gradient(elevation)
    shade = np.clip((dx + dy) * 0.33, -23, 23)
    colors += shade[..., None]
    height, width = elevation.shape
    x, y = np.arange(width), np.arange(height)
    x_edge = np.minimum(x, width - 1 - x)
    y_edge = np.minimum(y, height - 1 - y)
    alpha = 220 * np.minimum(1.0, np.minimum(x_edge[None, :], y_edge[:, None]) / 42)
    pixels = np.dstack((np.clip(colors, 0, 255), alpha * valid)).astype(np.uint8)
    temporary = output / f"{region}-terrain.part.webp"
    Image.fromarray(pixels).save(temporary, lossless=True)
    temporary.replace(output / f"{region}-terrain.webp")


def populate_world_tiles(database, image):
    database.executescript("""
        CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE tiles (
            zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER,
            tile_data BLOB,
            PRIMARY KEY (zoom_level, tile_column, tile_row)
        );
    """)
    database.executemany("INSERT INTO metadata VALUES (?, ?)", {
        "name": "Natural Earth shaded relief",
        "format": "webp",
        "minzoom": "0",
        "maxzoom": str(WORLD_MAX_ZOOM),
        "bounds": "-180,-85.05112878,180,85.05112878",
    }.items())

    base_color = np.array([240, 237, 225], dtype=np.float32)
    shade_strength = np.array([0.48, 0.56, 0.66], dtype=np.float32)
    for zoom in range(WORLD_MAX_ZOOM + 1):
        across = 2**zoom
        side = across * TILE_SIZE
        # Natural Earth is equirectangular. Convert the tile rows to latitude
        # and resample those rows before writing the Web Mercator pyramid.
        latitude = np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * (np.arange(side) + .5) / side))))
        source = np.asarray(image.resize((side, side // 2), Image.Resampling.BILINEAR))
        positions = ((90 - latitude) / 180 * source.shape[0] - .5).clip(0, source.shape[0] - 1)
        lower = positions.astype(int)
        upper = np.minimum(lower + 1, source.shape[0] - 1)
        mix = (positions - lower).astype(np.float32)
        for y in range(across):
            rows = slice(y * TILE_SIZE, (y + 1) * TILE_SIZE)
            for x in range(across):
                columns = slice(x * TILE_SIZE, (x + 1) * TILE_SIZE)
                top, bottom = source[lower[rows], columns], source[upper[rows], columns]
                gray = top + (bottom.astype(np.float32) - top) * mix[rows, None]
                colors = base_color + (gray[..., None] - 240) * shade_strength
                tile = Image.fromarray(np.clip(colors, 0, 255).astype(np.uint8))
                encoded = io.BytesIO()
                tile.save(encoded, format="WEBP", quality=76)
                database.execute("INSERT INTO tiles VALUES (?, ?, ?, ?)",
                                 (zoom, x, across - 1 - y, encoded.getvalue()))


def build_world_relief(output):
    destination = output / "world-terrain.pmtiles"
    if destination.is_file():
        return
    with TemporaryDirectory(dir=output) as temp:
        scratch = Path(temp)
        download = scratch / "SR_50M.zip"
        run(["curl", "--fail", "--silent", "--show-error", "--location", "--retry", "2",
             "--max-time", "90", NATURAL_EARTH, "--output", str(download)], check=True)
        tiles = scratch / "world-terrain.mbtiles"
        with ZipFile(download) as archive:
            with Image.open(io.BytesIO(archive.read("SR_50M.tif"))) as image:
                with sqlite3.connect(tiles) as database:
                    populate_world_tiles(database, image)
        temporary = scratch / destination.name
        run([os.environ.get("PMTILES_BIN", "pmtiles"), "convert", str(tiles), str(temporary)], check=True)
        temporary.replace(destination)


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[1])
    target = Path(os.environ.get("MAP_DATA_DIR", "map-data"))
    target.mkdir(parents=True, exist_ok=True)
    build_world_relief(target)
    for region_id, region_bounds in REGIONS.items():
        if region_id == "san-francisco":
            continue  # The San Francisco map uses the bundled vector terrain.
        if not (target / f"{region_id}-terrain.webp").exists():
            draw_relief(region_id, region_bounds, target)
