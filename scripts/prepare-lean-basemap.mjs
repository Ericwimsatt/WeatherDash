import { execFileSync } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { PbfReader, PbfWriter } from "pbf";
import content from "../src/data/basemap-content.json" with { type: "json" };
import terrain from "../src/data/regional-terrain.json" with { type: "json" };
import { openLocalPMTiles } from "./local-pmtiles.mjs";

const [input, output] = process.argv.slice(2);
if (!input || !output || input === output) {
  throw new Error("Usage: node scripts/prepare-lean-basemap.mjs INPUT.pmtiles OUTPUT.pmtiles");
}

const landuse = new Set([...terrain.parkKinds, "beach"]);
const placeKinds = new Set(content.regionalPlaces);
const roadKinds = new Set(content.roads);
const layers = {
  earth: { keys: [], keep: (type) => type === 3 },
  water: { keys: [], keep: (type) => type === 2 || type === 3 },
  landuse: { keys: ["kind"], keep: (type, tags) => type === 3 && landuse.has(tags.kind) },
  roads: {
    keys: ["kind_detail", "min_zoom", "network"],
    keep: (type, tags) => type === 2 && roadKinds.has(tags.kind_detail)
      && (tags.min_zoom ?? content.roadMinZoomLimit) <= content.roadMinZoomLimit,
  },
  places: {
    keys: ["kind_detail", "name", "name:en", "min_zoom"],
    keep: (type, tags) => type === 1 && placeKinds.has(tags.kind_detail) && !!(tags["name:en"] ?? tags.name),
  },
};

function readValue(bytes) {
  const value = new PbfReader(bytes);
  switch (value.nextField()) {
    case 1: return value.readString();
    case 2: return value.readFloat();
    case 3: return value.readDouble();
    case 4: return value.readVarint64();
    case 5: return value.readVarint();
    case 6: return value.readSVarint();
    case 7: return value.readBoolean();
  }
}

function readLayer(tag, layer, reader) {
  if (tag === 1) layer.name = reader.readString();
  if (tag === 2) layer.features.push(reader.readBytes());
  if (tag === 3) layer.keys.push(reader.readString());
  if (tag === 4) layer.values.push(reader.readBytes());
  if (tag === 5) layer.extent = reader.readVarint();
  if (tag === 15) layer.version = reader.readVarint();
}

function readFeature(tag, feature, reader) {
  if (tag === 2) feature.tags = reader.readBytes();
  if (tag === 3) feature.type = reader.readVarint();
  if (tag === 4) feature.geometry = reader.readBytes();
}

function encodeLayer(writer, layer, rules) {
  const keys = [];
  const values = new Map();
  writer.writeStringField(1, layer.name);
  writer.writeVarintField(5, layer.extent);
  writer.writeVarintField(15, layer.version);
  let count = 0;
  for (const bytes of layer.features) {
    const feature = new PbfReader(bytes).readFields(readFeature, { type: 0 });
    const properties = Object.create(null);
    const selected = [];
    if (rules.keys.length && feature.tags) {
      const tags = new PbfReader(feature.tags);
      while (tags.pos < tags.length) {
        const key = layer.keys[tags.readVarint()];
        const value = tags.readVarint();
        if (!rules.keys.includes(key)) continue;
        properties[key] = readValue(layer.values[value]);
        selected.push([key, value]);
      }
    }
    if (!feature.geometry || !rules.keep(feature.type, properties)) continue;
    const tagIndexes = [];
    for (const [key, value] of selected) {
      if (!keys.includes(key)) keys.push(key);
      if (!values.has(value)) values.set(value, values.size);
      tagIndexes.push(keys.indexOf(key), values.get(value));
    }
    // Preserve the source geometry commands and rewrite only the feature's tag indexes.
    const encoded = new PbfWriter();
    encoded.writePackedVarint(2, tagIndexes);
    encoded.writeVarintField(3, feature.type);
    encoded.writeBytesField(4, feature.geometry);
    writer.writeBytesField(2, encoded.finish());
    count++;
  }
  for (const key of keys) writer.writeStringField(3, key);
  for (const index of values.keys()) writer.writeBytesField(4, layer.values[index]);
  return count > 0;
}

function slimTile(buffer) {
  const writer = new PbfWriter();
  new PbfReader(buffer).readFields((tag, output, reader) => {
    if (tag !== 3) return;
    const layer = reader.readMessage(readLayer, { features: [], keys: [], values: [], extent: 4096, version: 1 });
    const rules = Object.hasOwn(layers, layer.name) && layers[layer.name];
    if (!rules) return;
    const encoded = new PbfWriter();
    if (encodeLayer(encoded, layer, rules)) output.writeBytesField(3, encoded.finish());
  }, writer);
  return writer.finish();
}

function tileRange(header, zoom) {
  const size = 2 ** zoom;
  const x = longitude => Math.max(0, Math.min(size - 1, Math.floor((longitude + 180) / 360 * size)));
  const y = latitude => Math.max(0, Math.min(size - 1,
    Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * size)));
  return { minX: x(header.minLon), maxX: x(header.maxLon), minY: y(header.maxLat), maxY: y(header.minLat), size };
}

const scratch = await mkdtemp(join(dirname(output), ".lean-basemap-"));
try {
  const { archive, close } = await openLocalPMTiles(input);
  const databasePath = join(scratch, "tiles.mbtiles");
  const db = new DatabaseSync(databasePath);
  try {
    const header = await archive.getHeader();
    const sourceMetadata = await archive.getMetadata();
    db.exec(`
      CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB,
                          PRIMARY KEY (zoom_level, tile_column, tile_row));
      BEGIN;
    `);
    const meta = db.prepare("INSERT INTO metadata VALUES (?, ?)");
    const vectorLayers = sourceMetadata.vector_layers.filter(({ id }) => Object.hasOwn(layers, id))
      .map(layer => ({ ...layer, fields: Object.fromEntries(layers[layer.id].keys.map(key => [key, layer.fields[key]])) }));
    for (const [name, value] of Object.entries({
      name: "WeatherDash regional basemap", format: "pbf", type: "baselayer",
      bounds: [header.minLon, header.minLat, header.maxLon, header.maxLat].join(","),
      center: [header.centerLon, header.centerLat, header.centerZoom].join(","),
      minzoom: String(header.minZoom), maxzoom: String(header.maxZoom),
      attribution: sourceMetadata.attribution ?? "",
      json: JSON.stringify({ vector_layers: vectorLayers }),
    })) meta.run(name, value);
    const insert = db.prepare("INSERT INTO tiles VALUES (?, ?, ?, ?)");
    for (let zoom = header.minZoom; zoom <= header.maxZoom; zoom++) {
      const { minX, maxX, minY, maxY, size } = tileRange(header, zoom);
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const tile = await archive.getZxy(zoom, x, y);
          if (!tile) continue;
          // Keep even empty tiles so the output has the same coverage as the source.
          insert.run(zoom, x, size - 1 - y, gzipSync(slimTile(tile.data)));
        }
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
    await close();
  }
  const temporary = join(scratch, "basemap.pmtiles");
  const pmtiles = process.env.PMTILES_BIN || "pmtiles";
  execFileSync(pmtiles, ["convert", databasePath, temporary], { stdio: "inherit" });
  execFileSync(pmtiles, ["verify", temporary], { stdio: "inherit" });
  await rename(temporary, output);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
