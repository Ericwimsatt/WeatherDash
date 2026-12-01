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
extract san-francisco --minzoom=7 --maxzoom=13 --bbox=-123.08,36.96,-121.66,38.32
extract tahoe --minzoom=7 --maxzoom=13 --bbox=-120.52,38.58,-119.67,39.50
extract san-diego --minzoom=7 --maxzoom=13 --bbox=-117.77,32.48,-116.70,33.38

if [[ ! -s "$output_dir/san-francisco-lean-v1.pmtiles" ]]; then
  node scripts/prepare-lean-basemap.mjs "$output_dir/san-francisco.pmtiles" "$output_dir/san-francisco-lean-v1.pmtiles"
fi

if [[ ! -s "$output_dir/world-bands-vector-v1.pmtiles" ]]; then
  python3 scripts/prepare-world-bands.py --output-dir "$output_dir"
fi

python3 scripts/prepare-map-relief.py
