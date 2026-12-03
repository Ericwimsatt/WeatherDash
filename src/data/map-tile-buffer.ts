import type { Map as MapLibreMap } from "maplibre-gl";
import type { FetchSource, PMTiles, Protocol, RangeResponse } from "pmtiles";

export type MapExtent = { west: number; south: number; east: number; north: number };

export function mapViewport(view: MapLibreMap, buffer = 0): MapExtent {
  const { clientWidth: width, clientHeight: height } = view.getCanvas();
  const topLeft = view.unproject([-width * buffer, -height * buffer]);
  const bottomRight = view.unproject([width * (1 + buffer), height * (1 + buffer)]);
  return { west: topLeft.lng, north: topLeft.lat, east: bottomRight.lng, south: bottomRight.lat };
}

export function extentInWorld([west, south, east, north]: readonly number[], longitude: number): MapExtent {
  const offset = 360 * Math.round((longitude - (west + east) / 2) / 360);
  return { west: west + offset, south, east: east + offset, north };
}

export function extentIntersects(a: MapExtent, b: MapExtent) {
  return a.west < b.east && a.east > b.west && a.south < b.north && a.north > b.south;
}

export function extentContains(outer: MapExtent, inner: MapExtent) {
  return outer.west <= inner.west && outer.east >= inner.east
    && outer.south <= inner.south && outer.north >= inner.north;
}

// Upper bound for terrain display, measured over the visible geographic extent.
const HALF_CALIFORNIA_KM2 = 163_694.74 * 2.589988 / 2;
export function showMapTerrain(extent: MapExtent, zoom: number) {
  const radians = Math.PI / 180;
  const latitude = (degrees: number) => Math.sin(Math.max(-90, Math.min(90, degrees)) * radians);
  const area = 6371.0088 ** 2 * Math.min(360, extent.east - extent.west) * radians
    * (latitude(extent.north) - latitude(extent.south));
  return zoom > 7 && area > 0 && area <= HALF_CALIFORNIA_KM2;
}

export function createTileReadGate() {
  let open = false;
  const waiting = new Set<() => void>();
  return {
    pause() { open = false; },
    resume() {
      open = true;
      for (const ready of waiting) ready();
    },
    wait(signal: AbortSignal) {
      if (open) return;
      return new Promise<void>((resolve, reject) => {
        const ready = () => {
          waiting.delete(ready);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          waiting.delete(ready);
          reject(signal.reason);
        };
        waiting.add(ready);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    },
  };
}

// Keep compressed ranges, and share concurrent reads between MapLibre and the pan buffer.
export function mapTileRequests(
  pmtiles: { Protocol: typeof Protocol; PMTiles: typeof PMTiles; FetchSource: typeof FetchSource },
  archiveUrls: string[],
  deferred = new Map<string, ReturnType<typeof createTileReadGate>>(),
) {
  const protocol = new pmtiles.Protocol();
  const cache = new Map<string, RangeResponse>();
  const inflight = new Map<string, Promise<RangeResponse>>();
  const lifetime = new AbortController();
  const maxBytes = 1024 * 1024;
  let cacheBytes = 0;
  for (const url of archiveUrls) {
    const remote = new pmtiles.FetchSource(url);
    const source = {
      getKey: () => url,
      async getBytes(offset: number, length: number, signal?: AbortSignal, etag?: string): Promise<RangeResponse> {
        signal?.throwIfAborted();
        const key = `${url}|${offset}|${length}`;
        const hit = cache.get(key);
        if (hit && (!etag || hit.etag === etag)) {
          cache.delete(key);
          cache.set(key, hit);
          return { ...hit, data: hit.data.slice(0) };
        }
        const gate = deferred.get(url);
        const permission = gate?.wait(signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal);
        if (permission) {
          await permission;
          return this.getBytes(offset, length, signal, etag);
        }
        const pendingKey = `${key}|${etag ?? ""}`;
        let pending = inflight.get(pendingKey);
        if (!pending) {
          pending = remote.getBytes(offset, length, lifetime.signal, etag).then(response => {
            if (response.data.byteLength <= maxBytes && !lifetime.signal.aborted) {
              cacheBytes -= cache.get(key)?.data.byteLength ?? 0;
              cache.delete(key);
              cache.set(key, response);
              cacheBytes += response.data.byteLength;
              for (const [first, value] of cache) {
                if (cacheBytes <= maxBytes) break;
                cache.delete(first);
                cacheBytes -= value.data.byteLength;
              }
            }
            return response;
          }).finally(() => inflight.delete(pendingKey));
          inflight.set(pendingKey, pending);
        }
        const response = await pending;
        signal?.throwIfAborted();
        return { ...response, data: response.data.slice(0) };
      },
    };
    protocol.add(new pmtiles.PMTiles(source));
  }
  return { protocol, close: () => { lifetime.abort(); cache.clear(); } };
}

export function bufferVisibleTiles(view: MapLibreMap, archiveUrl: string, protocol: Protocol, margin = 1) {
  const archive = protocol.get(archiveUrl);
  let previous = "";
  let controller: AbortController | undefined;
  let closed = false;

  function stop() {
    controller?.abort();
    controller = undefined;
    previous = "";
  }

  async function fill() {
    if (closed || !archive || view.getZoom() < 7 || view.isMoving() || document.visibilityState === "hidden") return;
    const header = await archive.getHeader();
    if (closed || view.isMoving()) return;
    const zoom = Math.min(Math.floor(view.getZoom()), header.maxZoom);
    if (zoom < header.minZoom) return;
    const size = 2 ** zoom;
    const center = view.getCenter();
    const buffered = mapViewport(view, margin);
    const bounds = extentInWorld([header.minLon, header.minLat, header.maxLon, header.maxLat], center.lng);
    if (!extentIntersects(buffered, bounds)) return;
    const wrap = bounds.west - header.minLon;
    const tileX = (longitude: number) => Math.floor((longitude - wrap + 180) / 360 * size);
    const tileY = (latitude: number) => Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * size);
    const west = Math.max(0, tileX(Math.max(buffered.west, bounds.west)));
    const east = Math.min(size - 1, tileX(Math.min(buffered.east, bounds.east)));
    const north = Math.max(0, tileY(Math.min(buffered.north, bounds.north)));
    const south = Math.min(size - 1, tileY(Math.max(buffered.south, bounds.south)));
    const visible = new Set(view.coveringTiles({ tileSize: 512, maxzoom: header.maxZoom })
      .map(({ canonical }) => `${canonical.x}/${canonical.y}`));
    const selection = `${zoom}:${west}/${east}/${north}/${south}:${[...visible].sort().join(",")}`;
    if (selection === previous) return;
    controller?.abort();
    const { signal } = controller = new AbortController();
    previous = selection;
    const candidates: { x: number; y: number; distance: number }[] = [];
    const cx = tileX(center.lng);
    const cy = tileY(center.lat);
    for (let y = north; y <= south; y++) {
      for (let x = west; x <= east; x++) {
        if (!visible.has(`${x}/${y}`)) candidates.push({ x, y, distance: (x - cx) ** 2 + (y - cy) ** 2 });
      }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    let next = 0;
    const warm = async () => {
      while (!signal.aborted && !view.isMoving() && next < candidates.length) {
        const { x, y } = candidates[next++];
        await archive.getZxy(zoom, x, y, signal);
      }
    };
    await Promise.all([warm(), warm(), warm()]);
  }

  return { fill, stop, close: () => { closed = true; stop(); } };
}
