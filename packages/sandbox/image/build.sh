#!/usr/bin/env bash
# Builds the sandbox image (image/Dockerfile) locally. Extra arguments go to
# `docker build`, e.g.:
#
#   packages/sandbox/image/build.sh -t studio-sandbox-go:local
#
# The image is FROM studio-sandbox-base:<tag>, <tag> being ../image-base/tag.sh.
# Uses that base when it is already local or published; otherwise (the base
# inputs changed in this checkout, or the registry is unreachable) builds it
# here first, which takes as long as the full image used to.
#
# Run `bun run --cwd=packages/sandbox build` first: the image copies dist/.
set -euo pipefail

IMAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX_DIR="$(dirname "${IMAGE_DIR}")"

BASE_IMAGE="${BASE_IMAGE:-ghcr.io/decocms/studio/studio-sandbox-base}"
BASE_TAG="$("${SANDBOX_DIR}/image-base/tag.sh")"
BASE_REF="${BASE_IMAGE}:${BASE_TAG}"

if docker image inspect "${BASE_REF}" >/dev/null 2>&1; then
  echo "==> base ${BASE_REF} (local)"
elif docker pull "${BASE_REF}" >/dev/null 2>&1; then
  echo "==> base ${BASE_REF} (pulled)"
else
  echo "==> base ${BASE_REF} not published, building it"
  docker build -t "${BASE_REF}" "${SANDBOX_DIR}/image-base"
fi

docker build \
  --build-arg BASE_IMAGE="${BASE_IMAGE}" \
  --build-arg BASE_TAG="${BASE_TAG}" \
  -f "${IMAGE_DIR}/Dockerfile" \
  "$@" \
  "${SANDBOX_DIR}"
