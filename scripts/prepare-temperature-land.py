#!/usr/bin/env python3
"""Rasterize Natural Earth 1:10m land polygons into compact land intervals."""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def mask(land, lakes, west, south, east, north, resolution):
    width = (east - west) * resolution
    height = (north - south) * resolution
    image = Image.new("1", (width, height))
    draw = ImageDraw.Draw(image)
    for features, surface in ((land, True), (lakes, False)):
        for feature in features:
            geometry = feature["geometry"]
            polygons = geometry["coordinates"]
            if geometry["type"] == "Polygon":
                polygons = [polygons]
            for polygon in polygons:
                outer = polygon[0]
                if (max(p[0] for p in outer) < west or min(p[0] for p in outer) > east
                        or max(p[1] for p in outer) < south or min(p[1] for p in outer) > north):
                    continue
                for index, ring in enumerate(polygon):
                    # Pixel (x, y) represents the center of its geographic cell.
                    draw.polygon([((x - west) * resolution - .5, (y - south) * resolution - .5)
                                  for x, y in ring], fill=surface if index == 0 else not surface)
    return {
        "west": west, "south": south, "east": east, "north": north, "resolution": resolution,
        "rows": [np.flatnonzero(np.diff(row, prepend=False, append=False)).tolist()
                 for row in np.asarray(image, dtype=bool)],
    }


with open(sys.argv[1]) as source:
    land = json.load(source)["features"]
with open(sys.argv[2]) as source:
    lakes = json.load(source)["features"]
destination = Path(sys.argv[3])
temporary = destination.with_suffix(".tmp")
with temporary.open("w") as output:
    json.dump({
        "global": mask(land, lakes, -180, -86, 180, 86, 32),
        "california": mask(land, lakes, -125, 31, -113, 43, 256),
    }, output, separators=(",", ":"))
    output.write("\n")
temporary.replace(destination)
