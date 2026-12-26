#!/usr/bin/env bash
# Builds the standalone image, starts it with a site key, and takes the screenshots in
# docs/screenshots with tests/screenshots.mjs: WebP files, one folder per theme.
# PS_SHOTS: other output directory. PS_THEMES: comma-separated theme IDs (default: all).
# PS_IMAGE: tag to keep the built image.
set -euo pipefail
export PS_SITE_KEY=demo-site-key-for-screenshots
root=$(cd "$(dirname "$0")/.." && pwd)
out=${BUILD_DIR:-"$root/build"}
shots=${PS_SHOTS:-"$root/docs/screenshots"}
source "$root/scripts/build-info.sh"
# Keep local commit IDs out of the documentation.
PS_COMMIT=
mkdir -p "$out/screenshot-tools"
out=$(cd "$out" && pwd)
run=$(mktemp -d "$out/screenshot-run.XXXXXX")
image=${PS_IMAGE:-private-square:screenshots-${run##*.}}
container=''
cleanup() {
  [[ -z "$container" ]] || docker rm -f "$container" >/dev/null 2>&1 || true
  if [[ -z "${PS_IMAGE:-}" ]] && docker image inspect "$image" >/dev/null 2>&1; then
    docker image rm "$image" >/dev/null || true
  fi
  rm -rf "$run"
}
trap cleanup EXIT
docker build "${build_info_args[@]}" -f "$root/docker/Dockerfile" --target standalone -t "$image" "$root"
cp "$root"/tests/{screenshots.mjs,room-ui.mjs,site-access.mjs,webp.mjs,package.json,package-lock.json} "$out/screenshot-tools/"
(cd "$out/screenshot-tools" && npm ci --no-fund)

mkdir -p "$run/tls"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -keyout "$run/tls/privkey.pem" \
  -out "$run/tls/fullchain.pem" 2>/dev/null
chmod 644 "$run/tls/privkey.pem"
container=$(docker run -d --read-only --memory 384m -p 127.0.0.1::8787 -v "$run/tls:/tls:ro" \
  -e PS_BIND=0.0.0.0 -e PS_TLS_CERT=/tls/fullchain.pem -e PS_TLS_KEY=/tls/privkey.pem -e PS_SITE_KEY "$image")
for ((n=0; n<100; n++)); do
  if docker logs "$container" 2>&1 | grep -q 'listening on'; then break; fi
  [[ "$(docker inspect -f '{{.State.Running}}' "$container")" == true ]] || { docker logs "$container"; exit 1; }
  sleep .1
done
url="https://$(docker port "$container" 8787/tcp | head -n 1)"
PS_TEST_URL="$url" PS_SHOTS="$shots" node "$out/screenshot-tools/screenshots.mjs"
