"""Generate the USGS relief images for Tahoe and San Diego."""
import io
import os
from pathlib import Path
from subprocess import PIPE, run

import numpy as np
from PIL import Image

USGS = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"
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


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[1])
    target = Path(os.environ.get("MAP_DATA_DIR", "map-data"))
    target.mkdir(parents=True, exist_ok=True)
    for region_id, region_bounds in REGIONS.items():
        if region_id == "san-francisco":
            continue  # The San Francisco map uses the bundled vector terrain.
        if not (target / f"{region_id}-terrain.webp").exists():
            draw_relief(region_id, region_bounds, target)
