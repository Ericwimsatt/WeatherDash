"""Generate the shaded, banded USGS 3DEP map layers for Tahoe and San Diego."""
import io
import os
from pathlib import Path
from subprocess import run

import numpy as np
from PIL import Image

USGS = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"
# Relief covers the default map frames with room to pan.
REGIONS = {
    "tahoe": (-120.42, 38.75, -119.75, 39.36),
    "san-diego": (-117.55, 32.58, -116.89, 33.19),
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
    ], check=True, capture_output=True).stdout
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
    temporary = output / f"{region}-relief.part.webp"
    Image.fromarray(pixels).save(temporary, lossless=True)
    temporary.replace(output / f"{region}-relief.webp")


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[1])
    target = Path(os.environ.get("MAP_DATA_DIR", "map-data"))
    target.mkdir(parents=True, exist_ok=True)
    for region_id, region_bounds in REGIONS.items():
        if not (target / f"{region_id}-relief.webp").exists():
            draw_relief(region_id, region_bounds, target)
