import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { openLocalPMTiles } from "./local-pmtiles.mjs";
import recipe from "../src/data/sf-terrain.json" with { type: "json" };

const [archivePath] = process.argv.slice(2);
const [width, height] = recipe.grid;
const { archive, close } = await openLocalPMTiles(archivePath);

// Read the same land-use data the basemap draws, at the city detail zoom.
const zoom = 12;
const tilesAcross = 2 ** zoom;
const [west, south, east, north] = recipe.bounds;
const tileX = longitude => (longitude + 180) / 360 * tilesAcross;
const tileY = latitude => (1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * tilesAcross;
const left = tileX(west);
const top = tileY(north);
const scaleX = width / (tileX(east) - left);
const scaleY = height / (tileY(south) - top);

try {
  const rings = [];
  for (let y = Math.floor(top); y <= Math.floor(tileY(south)); y++) {
    for (let x = Math.floor(left); x <= Math.floor(tileX(east)); x++) {
      const tile = await archive.getZxy(zoom, x, y);
      if (!tile) continue;
      const landUse = new VectorTile(new PbfReader(tile.data)).layers.landuse;
      for (let i = 0; i < (landUse?.length ?? 0); i++) {
        const feature = landUse.feature(i);
        if (feature.type !== 3 || !recipe.parkKinds.includes(feature.properties.kind)) continue;
        // The MVT coordinates are already projected, including interior rings.
        rings.push(feature.loadGeometry().map(ring => ring.map(point => [
          (x + point.x / feature.extent - left) * scaleX - 0.5,
          (y + point.y / feature.extent - top) * scaleY - 0.5,
        ])));
      }
    }
  }
  process.stdout.write(JSON.stringify(rings));
} finally {
  await close();
}
