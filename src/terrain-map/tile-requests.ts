import type { FetchSource, PMTiles, Protocol, RangeResponse } from "pmtiles";

// Bound the compressed range cache and coalesce duplicate reads.
export function mapTileRequests(
  pmtiles: { Protocol: typeof Protocol; PMTiles: typeof PMTiles; FetchSource: typeof FetchSource },
  archiveUrls: string[],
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
