#!/usr/bin/env bash
# Measure message latency and file throughput between two Chrome processes through the
# Docker Compose deployment. Chrome emulates per-request delay and bandwidth caps first,
# then tc netem delays real packets leaving Nginx, which includes HTTP/2 flow control.
# PS_PERF_NETEM: space-separated real delays in ms (default "40 100"). Other PS_PERF_* settings
# are described in tests/perf.mjs. Results are appended to $BUILD_DIR/perf/results.jsonl.
set -euo pipefail
export PS_SITE_KEY
PS_SITE_KEY=$(openssl rand -base64 48 | LC_ALL=C tr -cd '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz')
root=$(cd "$(dirname "$0")/.." && pwd)
out=${BUILD_DIR:-"$root/build"}
mkdir -p "$out/perf"
out=$(cd "$out" && pwd)
run=$(mktemp -d "$out/perf-run.XXXXXX")
project="private-square-perf-$$"
netem_image="$project-netem"
compose=(docker compose -p "$project" -f "$root/docker/compose.yaml")
source "$root/scripts/build-info.sh"
unset PS_TLS_DIR
export PS_HTTP_PORT=0 PS_HTTPS_PORT=0 PS_LISTEN_IP=127.0.0.1 PS_TLS_NAME=localhost
export PS_PERF_OUT=${PS_PERF_OUT:-"$out/perf/results.jsonl"}
cleanup() {
  "${compose[@]}" down --rmi local >/dev/null 2>&1 || true
  if docker image inspect "$netem_image" >/dev/null 2>&1; then
    docker image rm "$netem_image" >/dev/null || true
  fi
  rm -rf "$run"
}
trap cleanup EXIT
mkdir -p "$run/tools"
cp "$root"/tests/{package.json,package-lock.json,perf.mjs,room-ui.mjs,site-access.mjs} "$run/tools/"
(cd "$run/tools" && npm ci --no-fund >/dev/null)
"${compose[@]}" up -d --build
export PS_TEST_URL="https://$("${compose[@]}" port app 8443)" PS_TEST_DIR="$run" TMPDIR="$run"
curl --fail --silent --insecure --retry 10 --retry-all-errors "$PS_TEST_URL/" >/dev/null
printf 'FROM alpine:3.22\nRUN apk add --no-cache iproute2-tc\n' | docker build -q -t "$netem_image" - >/dev/null
container=$("${compose[@]}" ps -q app)
netem() {
  docker run --rm --network "container:$container" --cap-add NET_ADMIN "$netem_image" sh -c "
    dev=\$(ip route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)
    tc qdisc del dev \$dev root 2>/dev/null || true
    if [ '$1' != 0 ]; then tc qdisc add dev \$dev root netem delay $1ms limit 1000000; fi"
}

PS_PERF_LABEL=${PS_PERF_LABEL:-chrome} node "$run/tools/perf.mjs"
for delay in ${PS_PERF_NETEM-40 100}; do
  netem "$delay"
  PS_PERF_LABEL="netem ${delay}ms" PS_PERF_CONDITIONS=0/0 node "$run/tools/perf.mjs"
done
netem 0
