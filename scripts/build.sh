#!/usr/bin/env bash
# Build the client and the relay inside Docker build containers. The host needs only Docker.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${BUILD_DIR:-"$root/build"}
image=${PS_IMAGE:-private-square:local}
source "$root/scripts/build-info.sh"
mkdir -p "$out"
out=$(cd "$out" && pwd)
docker build "${build_info_args[@]}" -f "$root/docker/Dockerfile" --target app -t "$image" "$root"
# Export the Linux relay binary, the built client and license notices for other deployments.
rm -rf "$out/dist"
docker build "${build_info_args[@]}" -f "$root/docker/Dockerfile" --target dist --output "type=local,dest=$out/dist" "$root"
printf 'Built image %s and %s/dist/private-square for Linux %s from commit %s at %s\n' \
  "$image" "$out" "$(docker image inspect --format '{{.Architecture}}' "$image")" \
  "${PS_COMMIT:-unknown}" "$PS_BUILD_TIME"
