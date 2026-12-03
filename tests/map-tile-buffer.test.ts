import assert from "node:assert/strict";
import { test } from "node:test";
import type { Map as MapLibreMap } from "maplibre-gl";
import { FetchSource, PMTiles, Protocol, type RangeResponse } from "pmtiles";
import { createTileReadGate, showMapTerrain, extentContains, extentInWorld, extentIntersects, mapTileRequests, mapViewport } from "../src/data/map-tile-buffer.ts";

test("the map buffer extends by one viewport on every side and handles wrapped regions", () => {
  const view = {
    getCanvas: () => ({ clientWidth: 390, clientHeight: 540 }),
    unproject: ([x, y]: number[]) => ({ lng: 230 + x / 1000, lat: 38 - y / 1000 }),
  } as unknown as MapLibreMap;
  const visible = mapViewport(view);
  const buffered = mapViewport(view, 1);
  assert.deepEqual(buffered, { west: 229.61, north: 38.54, east: 230.78, south: 36.92 });
  const region = extentInWorld([-130.5, 37.2, -129.7, 38.4], 230);
  assert.ok(extentIntersects(region, buffered));
  assert.ok(!extentContains(region, visible));
  assert.ok(extentIntersects(buffered, { west: 230.7, south: 37, east: 230.8, north: 37.4 }));
  assert.ok(!extentIntersects(buffered, { west: 230.8, south: 37, east: 230.9, north: 37.4 }));
});

test("concurrent range reads share a fetch and the cached bytes survive caller cancellation", async () => {
  let reads = 0;
  let resolveRange!: (result: RangeResponse) => void;
  class ControlledSource extends FetchSource {
    override getBytes(): Promise<RangeResponse> {
      reads++;
      return new Promise(resolve => { resolveRange = resolve; });
    }
  }

  const url = "https://example.test/map.pmtiles";
  const requests = mapTileRequests({ Protocol, PMTiles, FetchSource: ControlledSource }, [url]);
  try {
    const source = requests.protocol.get(url)!.source;
    const speculative = new AbortController();
    const abortRead = assert.rejects(source.getBytes(16, 3, speculative.signal, "v1"), { name: "AbortError" });
    const visible = source.getBytes(16, 3, undefined, "v1");
    speculative.abort();
    assert.equal(reads, 1);
    resolveRange({ data: Uint8Array.from([2, 3, 5]).buffer, etag: "v1" });
    await abortRead;
    new Uint8Array((await visible).data).fill(0);
    assert.deepEqual(new Uint8Array((await source.getBytes(16, 3, undefined, "v1")).data), Uint8Array.from([2, 3, 5]));
    assert.equal(reads, 1);
  } finally {
    requests.close();
  }
});


test("terrain uses the visible geographic area and excludes statewide views", () => {
  assert.ok(showMapTerrain({ west: -121, east: -119, south: 38, north: 40 }, 9));
  assert.ok(!showMapTerrain({ west: -124.5, east: -114, south: 32.5, north: 42 }, 7.5));
});

test("terrain waits for the settled view on cache misses and serves cached bytes during movement", async () => {
  let reads = 0;
  class CountingSource extends FetchSource {
    override async getBytes() {
      return { data: Uint8Array.from([++reads]).buffer };
    }
  }
  const url = "https://example.test/terrain.pmtiles";
  const gate = createTileReadGate();
  const requests = mapTileRequests({ Protocol, PMTiles, FetchSource: CountingSource }, [url], new Map([[url, gate]]));
  try {
    const source = requests.protocol.get(url)!.source;
    const obsolete = new AbortController();
    const cancelled = assert.rejects(source.getBytes(0, 1, obsolete.signal), { name: "AbortError" });
    const current = source.getBytes(1, 1);
    obsolete.abort();
    await cancelled;
    assert.equal(reads, 0);
    gate.resume();
    await current;
    gate.pause();
    assert.deepEqual(new Uint8Array((await source.getBytes(1, 1)).data), Uint8Array.of(1));
    assert.equal(reads, 1);
  } finally {
    requests.close();
  }
});
