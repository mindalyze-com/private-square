#!/usr/bin/env bash
# Build the combined app image (Nginx, browser app, Rust relay) for Linux amd64 and arm64
# and push it to a registry. Uses the registry login that `docker login` already stored.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
repo=${PS_IMAGE_REPO:-docker.io/wauwau0977/private-square}
platforms=${PS_PLATFORMS:-linux/amd64,linux/arm64}
builder=${PS_BUILDER:-private-square-builder}

cd "$root"
if [[ -n "$(git status --porcelain)" && "${PS_ALLOW_DIRTY:-0}" != 1 ]]; then
  echo "The working tree has uncommitted changes. Commit them, or set PS_ALLOW_DIRTY=1." >&2
  exit 1
fi
revision=$(git rev-parse HEAD)
source "$root/scripts/build-info.sh"
tag=${PS_IMAGE_TAG:-$(git rev-parse --short=12 HEAD)}
tags=(-t "$repo:$tag")
[[ "${PS_PUSH_LATEST:-1}" == 1 ]] && tags+=(-t "$repo:latest")

# A multi-platform push needs a BuildKit container builder; Docker's own builder cannot export one.
if ! docker buildx inspect "$builder" >/dev/null 2>&1; then
  docker buildx create --name "$builder" --driver docker-container >/dev/null
fi

docker buildx build --builder "$builder" \
  --platform "$platforms" \
  -f docker/Dockerfile --target app \
  --label "org.opencontainers.image.title=private-square" \
  --label "org.opencontainers.image.revision=$revision" \
  --label "org.opencontainers.image.created=$PS_BUILD_TIME" \
  "${build_info_args[@]}" \
  "${tags[@]}" --push .

docker buildx imagetools inspect "$repo:$tag"
printf 'Pushed %s:%s%s for %s\n' "$repo" "$tag" \
  "$([[ "${PS_PUSH_LATEST:-1}" == 1 ]] && echo " and :latest")" "$platforms"
