#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
source_archive="${PROTOMAPS_ARCHIVE:-https://build.protomaps.com/20261130.pmtiles}"
extractor="${PMTILES_BIN:-pmtiles}"
output_dir="${MAP_DATA_DIR:-map-data}"
mkdir -p "$output_dir"

extract() {
  local name="$1"
  shift
  if [[ -s "$output_dir/$name.pmtiles" ]]; then
    return
  fi
  "$extractor" extract "$source_archive" "$output_dir/$name.part.pmtiles" "$@"
  mv "$output_dir/$name.part.pmtiles" "$output_dir/$name.pmtiles"
}

extract world --maxzoom=6
read -r bounds version <<< "$(node --input-type=module <<'JS'
import terrain from "./src/data/regional-terrain.json" with { type: "json" };
console.log(terrain.bounds.join(","), terrain.archiveVersion);
JS
)"
basemap="$output_dir/california-lean-v$version.pmtiles"
terrain="$output_dir/california-terrain-v$version.pmtiles"
if [[ ! -s "$basemap" ]]; then
  extract california --minzoom=7 --maxzoom=12 "--bbox=$bounds"
  node scripts/prepare-lean-basemap.mjs "$output_dir/california.pmtiles" "$basemap"
fi
if [[ ! -s "$terrain" ]]; then
  elevation_args=()
  if [[ -n "${MAP_ELEVATION_DIR:-}" && -f "$MAP_ELEVATION_DIR/california.tiff" ]]; then
    elevation_args=(--elevation "$MAP_ELEVATION_DIR/california.tiff")
  fi
  python3 scripts/prepare-regional-terrain.py --parks "$basemap" --output "$terrain" ${elevation_args[@]+"${elevation_args[@]}"}
fi
