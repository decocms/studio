#!/bin/sh
# Prints the studio-sandbox-base tag for this checkout: a hash over the path and
# contents of every file in this directory. Same files, same tag, on any
# machine — the release workflow publishes the base under it and builds
# image/Dockerfile FROM it, and image/build.sh uses it to find the base locally.
set -eu
cd "$(dirname "$0")"
if command -v sha256sum >/dev/null 2>&1; then
  sha() { sha256sum; }
else
  sha() { shasum -a 256; }
fi
find . -type f ! -name .DS_Store -print | LC_ALL=C sort | while IFS= read -r f; do
  printf '%s\n' "$f"
  sha < "$f"
done | sha | cut -c1-16
