#!/usr/bin/env bash
# PRI-1755 (OSS A4): builds the .oxt twice, asserts the two are byte-identical, writes release-manifest.json.
#   release_build.sh <outDir> <tag> <commit>
# Shared by the public release workflow and the monorepo CI dry-run so CI runs exactly what a release runs.
# The second build runs from a copy at a different path, so a path-dependent build fails the comparison.
set -euo pipefail
out="$1"; tag="$2"; commit="$3"
ext="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$out"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT

rm -rf "$ext/dist"
python3 "$ext/scripts/build.py" >/dev/null
first="$(ls "$ext"/dist/*.oxt)"
name="$(basename "$first")"
cp "$first" "$work/build1.oxt"
rm -rf "$ext/dist"

cp -R "$ext" "$work/second"
rm -rf "$work/second/dist"
python3 "$work/second/scripts/build.py" >/dev/null
cp "$work/second/dist/$name" "$work/build2.oxt"

if ! cmp -s "$work/build1.oxt" "$work/build2.oxt"; then
  echo "reproducible build FAILED: two builds of $name differ" >&2
  shasum -a 256 "$work/build1.oxt" "$work/build2.oxt" >&2
  exit 1
fi
cp "$work/build1.oxt" "$out/$name"
python3 "$ext/scripts/release_manifest.py" --oxt "$out/$name" --tag "$tag" --commit "$commit" --out "$out/release-manifest.json"
echo "double build identical: $name"
