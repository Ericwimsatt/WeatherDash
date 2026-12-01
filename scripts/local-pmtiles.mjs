import { open } from "node:fs/promises";
import { PMTiles } from "pmtiles";

export async function openLocalPMTiles(path) {
  const file = await open(path, "r");
  const archive = new PMTiles({
    getKey: () => path,
    async getBytes(offset, length) {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      return { data: bytesRead === length ? buffer.buffer : buffer.slice(0, bytesRead).buffer };
    },
  });
  return { archive, close: () => file.close() };
}
