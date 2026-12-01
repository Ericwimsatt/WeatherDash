"""Build San Francisco elevation polygons from local parks and USGS heights."""
import argparse
import io
import json
import math
from pathlib import Path
from subprocess import check_output

import numpy as np
from contourpy import contour_generator
from PIL import Image
from shapely import GeometryCollection, Polygon, box, make_valid, set_precision, transform, union_all
from shapely.geometry.polygon import orient

ROOT = Path(__file__).resolve().parents[1]
RECIPE = json.loads((ROOT / "src/data/sf-terrain.json").read_text())
USGS = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"


def mercator(longitude, latitude):
    radius = 6378137
    return radius * math.radians(longitude), radius * math.asinh(math.tan(math.radians(latitude)))


def read_grid(cached):
    width, height = RECIPE["grid"]
    if cached is None:
        bbox = ",".join(map(str, RECIPE["bounds"]))
        data = check_output([
            "curl", "--fail", "--silent", "--show-error", "--retry", "2", "--max-time", "30",
            "--get", USGS, "--data-urlencode", f"bbox={bbox}", "--data",
            f"bboxSR=4326&imageSR=3857&size={width},{height}&format=tiff"
            "&pixelType=F32&adjustAspectRatio=false&f=image",
        ])
        with Image.open(io.BytesIO(data)) as image:
            if image.size != (width, height):
                raise ValueError(f"Unexpected elevation grid size: {image.size}")
            return np.array(image, dtype=np.float32)

    # An offline run can crop a larger, north-up EPSG:3857 export.
    with Image.open(cached) as image:
        scale = image.tag_v2.get(33550)
        tie = image.tag_v2.get(33922)
        keys = image.tag_v2.get(34735, ())
        projection = (3072, 0, 1, 3857)
        if not scale or not tie or not any(keys[i:i + 4] == projection for i in range(4, len(keys), 4)):
            raise ValueError("Cached elevation must be a north-up EPSG:3857 GeoTIFF")
        west, south, east, north = RECIPE["bounds"]
        left, top = mercator(west, north)
        right, bottom = mercator(east, south)
        crop = (tie[0] + (left - tie[3]) / scale[0], tie[1] + (tie[4] - top) / scale[1],
                tie[0] + (right - tie[3]) / scale[0], tie[1] + (tie[4] - bottom) / scale[1])
        return np.array(image.resize((width, height), Image.Resampling.BILINEAR, box=crop), dtype=np.float32)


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


def park_geometry(archive):
    features = json.loads(check_output(["node", ROOT / "scripts/sf-terrain-parks.mjs", archive]))
    shapes = []
    for rings in features:
        exterior, holes = [], []
        for ring in rings:
            area = sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:]))
            # MVT orders each clockwise exterior before its counterclockwise holes.
            if area > 0:
                if exterior:
                    shapes.extend(polygons(make_valid(Polygon(exterior, holes))))
                exterior, holes = ring, []
            elif area < 0 and exterior:
                holes.append(ring)
        if exterior:
            shapes.extend(polygons(make_valid(Polygon(exterior, holes))))
    parks = union_all(shapes).simplify(0.17)
    return union_all([part for part in polygons(parks) if part.area >= 0.12])


def contour_areas(generator, lower):
    paths, offsets = generator.filled(lower, np.inf)
    areas = []
    for path, indices in zip(paths, offsets):
        exterior, *holes = [path[a:b] for a, b in zip(indices, indices[1:])]
        shape = Polygon(exterior, holes)
        if shape.area >= 0.35:
            areas.extend(polygons(make_valid(shape).simplify(0.21)))
    return union_all(areas)


def build(archive, cached, output):
    values = read_grid(cached)
    valid = np.isfinite(values) & (values > -100)
    values = smooth(np.where(valid, np.maximum(values, 0), 0))
    coverage = smooth(valid.astype(np.float32))
    elevation = np.divide(values, coverage, out=np.zeros_like(values), where=coverage > 0)
    grid = contour_generator(z=np.ma.masked_where(coverage <= 0.5, elevation), fill_type="OuterOffset")
    width, height = RECIPE["grid"]
    footprint = box(0, 0, width - 1, height - 1)
    levels = [footprint]
    for threshold in RECIPE["thresholds"]:
        # Independently simplified contours still need to nest cleanly.
        levels.append(contour_areas(grid, threshold).intersection(levels[-1]))
    parks = park_geometry(archive)
    west, south, east, north = RECIPE["bounds"]
    top = math.asinh(math.tan(math.radians(north)))
    bottom = math.asinh(math.tan(math.radians(south)))

    def to_lonlat(points):
        x, y = points.T
        longitude = west + (x + 0.5) / width * (east - west)
        latitude = np.degrees(np.arctan(np.sinh(top + (y + 0.5) / height * (bottom - top))))
        return np.column_stack((longitude, latitude))

    def coordinates(ring):
        return [[round(x, 5), round(y, 5)] for x, y in ring.coords]

    features = []
    for tier, (area, higher) in enumerate(zip(levels, [*levels[1:], GeometryCollection()])):
        band = area.difference(higher)
        for in_park, part in enumerate((band, band.intersection(parks))):
            rings = []
            visible = union_all([shape for shape in polygons(part) if shape.area > 0.025])
            # Round on a topology-preserving grid before writing compact JSON coordinates.
            rounded = set_precision(transform(visible, to_lonlat), 0.00001)
            for polygon in polygons(rounded):
                polygon = orient(polygon)
                rings.append([coordinates(polygon.exterior), *[coordinates(hole) for hole in polygon.interiors]])
            if rings:
                features.append({"type": "Feature", "properties": {"tier": tier, "park": in_park},
                                 "geometry": {"type": "MultiPolygon", "coordinates": rings}})
    output.write_text(json.dumps({"type": "FeatureCollection", "features": features}, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--parks", type=Path, default=ROOT / "map-data/san-francisco.pmtiles")
    parser.add_argument("--elevation", type=Path, help="Use a cached EPSG:3857 GeoTIFF covering the prototype bounds")
    parser.add_argument("--output", type=Path, default=ROOT / "src/assets/maps/sf-terrain.geojson")
    args = parser.parse_args()
    build(args.parks, args.elevation, args.output)
