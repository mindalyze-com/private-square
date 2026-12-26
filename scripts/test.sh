#!/usr/bin/env bash
# Relay unit tests in the Rust build container, client transport checks, then Playwright
# against the standalone relay container over direct HTTPS.
set -euo pipefail
export PS_SITE_KEY
# Characters that URLs, forms and shells treat specially, between random ones.
PS_SITE_KEY="$(openssl rand -hex 12) #+&%=?'\"\$ $(openssl rand -hex 12)"
root=$(cd "$(dirname "$0")/.." && pwd)
out=${BUILD_DIR:-"$root/build"}
source "$root/scripts/build-info.sh"
mkdir -p "$out"
out=$(cd "$out" && pwd)
run=$(mktemp -d "$out/test-run.XXXXXX")
image=${PS_IMAGE:-private-square:test-${run##*.}}
container=''
baseline=''
cleanup() {
  if [[ -n "$container" ]]; then
    docker logs "$container" >"$run/server.log" 2>&1 || true
    docker rm -f "$container" >/dev/null 2>&1 || true
  fi
  if [[ -n "$baseline" ]]; then docker rm -f "$baseline" >/dev/null 2>&1 || true; fi
  if [[ -z "${PS_IMAGE:-}" ]] && docker image inspect "$image" >/dev/null 2>&1; then
    docker image rm "$image" >/dev/null || true
  fi
  rm -rf "$run"
}
trap cleanup EXIT
docker build -f "$root/docker/Dockerfile" --target relay-check --output type=cacheonly --progress=plain "$root"
docker build -f "$root/docker/Dockerfile" --target client-check --output type=cacheonly --progress=plain "$root"
docker build "${build_info_args[@]}" -f "$root/docker/Dockerfile" --target standalone -t "$image" "$root"
mkdir -p "$out/test-tools"
cp "$root"/tests/{browser.mjs,self-check.mjs,attachments.mjs,room-ui.mjs,room-transport.mjs,resilience.mjs,delivery.mjs,save-picker.mjs,shared-connections.mjs,site-access.mjs,webp.mjs,gui.mjs,themes.mjs,named-rooms.mjs,saved-rooms.mjs,invite-links.mjs,remote-fetch.mjs,compatibility.mjs,shutdown.mjs,demo.mjs,package.json,package-lock.json} "$out/test-tools/"
(cd "$out/test-tools" && npm ci --no-fund)
node --test "$root/tests/room-transport-unit.mjs"

mkdir -p "$run/tls"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -keyout "$run/tls/privkey.pem" \
  -out "$run/tls/fullchain.pem" 2>/dev/null
# The relay runs as an unprivileged container user. This disposable key is deleted on exit.
chmod 644 "$run/tls/privkey.pem"
# A website for remote downloads, served by the test on this machine and trusted only by this
# relay through a disposable certificate authority.
mkdir -p "$run/fetch"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=remote-fetch-test-ca \
  -keyout "$run/fetch/ca-key.pem" -out "$run/tls/fetch-ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=host.docker.internal \
  -keyout "$run/fetch/key.pem" -out "$run/fetch/request.pem" 2>/dev/null
openssl x509 -req -in "$run/fetch/request.pem" -CA "$run/tls/fetch-ca.pem" -CAkey "$run/fetch/ca-key.pem" \
  -days 2 -out "$run/fetch/cert.pem" -extfile <(printf '%s\n' 'basicConstraints=CA:FALSE' \
  'subjectAltName=DNS:host.docker.internal' 'extendedKeyUsage=serverAuth') 2>/dev/null
rm "$run/fetch/ca-key.pem"
# The test website runs on private addresses that a real deployment refuses. Docker Desktop
# reaches the host at 0.250.250.254, Linux at the bridge gateway.
start_relay() {
  container=$(docker run -d --read-only --memory 384m -p 127.0.0.1::8787 -v "$run/tls:/tls:ro" \
    --add-host=host.docker.internal:host-gateway \
    -e PS_BIND=0.0.0.0 -e PS_TLS_CERT=/tls/fullchain.pem -e PS_TLS_KEY=/tls/privkey.pem -e PS_SITE_KEY \
    -e PS_REMOTE_FETCH_CA=/tls/fetch-ca.pem \
    -e PS_REMOTE_FETCH_ALLOW_NETWORKS='0.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 fc00::/7' "$@" "$image")
  for ((n=0; n<100; n++)); do
    if docker logs "$container" 2>&1 | grep 'listening on' >/dev/null; then break; fi
    [[ "$(docker inspect -f '{{.State.Running}}' "$container")" == true ]] || { docker logs "$container"; exit 1; }
    sleep .1
  done
  docker logs "$container" 2>&1 | grep 'listening on https://' >/dev/null || { docker logs "$container"; exit 1; }
  url="https://$(docker port "$container" 8787/tcp | head -n 1)"
}
start_relay -e PS_REMOTE_FETCH=0
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/self-check.mjs"
TMPDIR="$run" PS_TEST_URL="$url" PS_REMOTE_FETCH=0 node "$out/test-tools/browser.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/room-transport.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/save-picker.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/attachments.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/resilience.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/delivery.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/shared-connections.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/gui.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/themes.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/named-rooms.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/saved-rooms.mjs"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/invite-links.mjs"
if [[ -n "${PS_BASELINE_IMAGE:-}" ]]; then
  baseline=$(docker run -d --read-only --memory 384m -p 127.0.0.1::8787 -v "$run/tls:/tls:ro" \
    -e PS_BIND=0.0.0.0 -e PS_TLS_CERT=/tls/fullchain.pem -e PS_TLS_KEY=/tls/privkey.pem -e PS_SITE_KEY "$PS_BASELINE_IMAGE")
  docker cp "$baseline:/app/web" "$run/baseline-web"
  docker cp "$container:/app/web" "$run/current-web"
  old_url="https://$(docker port "$baseline" 8787/tcp | head -n 1)"
  TMPDIR="$run" PS_TEST_URL="$url" PS_BASELINE_URL="$old_url" PS_BASELINE_WEB="$run/baseline-web" \
    PS_CURRENT_WEB="$run/current-web" node "$out/test-tools/compatibility.mjs"
fi
TMPDIR="$run" PS_TEST_URL="$url" PS_RELAY_CONTAINER="$container" node "$out/test-tools/shutdown.mjs"
docker rm -f "$container" >/dev/null
container=''
if docker run --rm -e PS_SITE_KEY= -e PS_REMOTE_FETCH=1 "$image" >"$run/open-fetch.log" 2>&1; then
  echo 'An open site started with PS_REMOTE_FETCH=1.' >&2
  exit 1
fi
grep -F 'PS_REMOTE_FETCH=1 requires a site key' "$run/open-fetch.log"
start_relay
TMPDIR="$run" PS_TEST_URL="$url" PS_FETCH_TLS="$run/fetch" PS_FETCH_HOST=host.docker.internal \
  PS_TEST_CONTAINER="$container" node "$out/test-tools/remote-fetch.mjs"
docker rm -f "$container" >/dev/null
container=''
start_relay -e PS_ROOM_INVITES_ONLY=1
cp "$root/tests/room-invites.mjs" "$out/test-tools/"
TMPDIR="$run" PS_TEST_URL="$url" node "$out/test-tools/room-invites.mjs"
docker rm -f "$container" >/dev/null
container=''
start_relay -e PS_SITE_KEY= -e PS_DEMO_MODE=1 -e PS_ROOM_LIFETIME_MINUTES=1
TMPDIR="$run" NODE_EXTRA_CA_CERTS="$run/tls/fullchain.pem" PS_TEST_URL="$url" PS_TEST_SOURCE="$root" \
  node "$out/test-tools/demo.mjs"
