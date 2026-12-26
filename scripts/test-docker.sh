#!/usr/bin/env bash
set -euo pipefail
export PS_SITE_KEY
# Characters that URLs, forms and shells treat specially, between random ones.
PS_SITE_KEY="$(openssl rand -hex 12) #+&%=?'\"\$ $(openssl rand -hex 12)"
root=$(cd "$(dirname "$0")/.." && pwd)
out=${BUILD_DIR:-"$root/build"}
mkdir -p "$out"
out=$(cd "$out" && pwd)
run=$(mktemp -d "$out/compose-test.XXXXXX")
project="private-square-check-$$"
compose=(docker compose -p "$project" -f "$root/docker/compose.yaml")
source "$root/scripts/build-info.sh"
unset PS_TLS_DIR PS_TRUSTED_PROXIES PS_LOG_CLIENT_IPS PS_LOG_LEVEL PS_REMOTE_FETCH RUST_LOG
export PS_HTTP_PORT=0 PS_HTTPS_PORT=0 PS_LISTEN_IP=127.0.0.1 PS_TLS_NAME=localhost
export PS_LOG_DIR="$run/logs"
mkdir -p "$run/tools" "$run/tmp" "$run/tls" "$PS_LOG_DIR"
mkdir -m 700 "$PS_LOG_DIR/archive"
cleanup() {
  "${compose[@]}" down --rmi local >/dev/null
  rm -rf "$run"
}
trap cleanup EXIT

wait_for_site() {
  local url=$1 status attempt
  shift
  for ((attempt=0; attempt<20; attempt++)); do
    status=$(curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "$@" "$url/api/access/session") || true
    [[ "$status" == 401 ]] && return
    sleep .25
  done
  "${compose[@]}" logs app >&2
  return 1
}

read_log() {
  "${compose[@]}" exec -T app cat /var/log/private-square/private-square.log
}

wait_for_log() {
  local pattern=$1 lines attempt
  for ((attempt=0; attempt<20; attempt++)); do
    lines=$(read_log) || true
    if grep -Eq "$pattern" <<<"$lines"; then return; fi
    sleep .25
  done
  read_log >&2
  return 1
}

cp "$root"/tests/{package.json,package-lock.json,browser.mjs,room-ui.mjs,room-transport.mjs,site-access.mjs,webp.mjs,large-transfer.mjs,open-site.mjs,shared-connections.mjs,shutdown.mjs} "$run/tools/"
(cd "$run/tools" && npm ci --no-fund)
"${compose[@]}" up -d --build
http_url="http://$("${compose[@]}" port app 80)"
export PS_TEST_URL="https://$("${compose[@]}" port app 8443)"
wait_for_site "$http_url"
curl --fail --silent --show-error "$http_url/?private-query" \
  -H 'X-Forwarded-For: 192.0.2.1' -H 'X-Real-IP: 192.0.2.2' | grep -F '<title>Private Square | Encrypted chat and file sharing</title>'
[[ $(curl --silent --show-error -o /dev/null -w '%{http_code}' \
  -H 'X-Private-Square: 1' -H 'User-Agent: private-agent' \
  --data 'private-body' "$http_url/api/access/password?private-query") == 401 ]]
wait_for_log 'nginx: .*event=sign_in .*status=401$'
wait_for_log 'INFO .*private_square::server: private-square listening'
logged=$(read_log)
awk '
  /=== Private Square v[0-9]+\.[0-9]+\.[0-9]+[^ ]* starting ===$/ && NR >= 3 && prev == "" && prev2 == "" { found = 1 }
  { prev2 = prev; prev = $0 }
  END { exit !found }
' <<<"$logged"
grep -Fq "Build details${PS_COMMIT:+ commit=\"$PS_COMMIT\"} built_at=\"$PS_BUILD_TIME\"" <<<"$logged"
if grep -Ev '^$|^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z ( (INFO|WARN)|DEBUG|ERROR|TRACE) ' <<<"$logged"; then
  echo 'The log contains a line with a mismatched timestamp or level.' >&2
  exit 1
fi
if grep -Eq 'client=192\.0\.2\.[12] |private-query|private-agent|private-body' <<<"$logged"; then
  echo 'The log contains a forged address or private request data.' >&2
  exit 1
fi
[[ $(grep -c ' INFO nginx: ' <<<"$logged") -eq 2 ]]
if grep -q ' DEBUG nginx: ' <<<"$logged"; then
  echo 'Debug requests were logged at the default level.' >&2
  exit 1
fi
grep -Eq 'INFO nginx: client=[0-9a-fA-F:.]+ event=page_visit .*status=200$' <<<"$logged"
"${compose[@]}" exec -T app cat /tmp/private-square-tls/fullchain.pem >"$run/generated.pem"
wait_for_site "$PS_TEST_URL" --cacert "$run/generated.pem"

export PS_TLS_DIR="$run/tls"
export PS_TRUSTED_PROXIES=127.0.0.1
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -keyout "$PS_TLS_DIR/privkey.pem" -out "$PS_TLS_DIR/fullchain.pem"
"${compose[@]}" up -d app
export PS_TEST_URL="https://$("${compose[@]}" port app 8443)"
export TMPDIR="$run/tmp" PS_TEST_DIR="$run"
export PS_RELAY_CONTAINER
PS_RELAY_CONTAINER=$("${compose[@]}" ps -q app)
wait_for_site "$PS_TEST_URL" --cacert "$PS_TLS_DIR/fullchain.pem"
wait_for_log 'nginx: .*event=sign_in .*status=401$'
"${compose[@]}" exec -T app wget -q -O /dev/null --header 'X-Forwarded-For: 192.0.2.3, 127.0.0.1' \
  http://127.0.0.1/
wait_for_log 'client=192\.0\.2\.3 event=page_visit .*status=200$'
node "$run/tools/browser.mjs"
node "$run/tools/room-transport.mjs"
# Through nginx over HTTPS (HTTP/1.1 and HTTP/2), then over plain HTTP, which is HTTP/1.1 only.
node "$run/tools/shared-connections.mjs"
PS_TEST_URL="http://$("${compose[@]}" port app 80)" node "$run/tools/shared-connections.mjs"
export PS_TEST_RAW_TIMING="$run/raw-transfer-ms"
node "$run/tools/large-transfer.mjs" raw
PS_RESTART_TEST=1 node "$run/tools/large-transfer.mjs" png
# The restart can assign a new host port.
PS_TEST_URL="https://$("${compose[@]}" port app 8443)"
# Optional: a file over 4 GiB. It needs about five times its size in free disk space.
if [[ "${PS_TEST_HUGE:-}" == 1 ]]; then
  PS_TEST_RAW_TIMING='' PS_TEST_SIZE=$((9 * 2 ** 29 + 17)) node "$run/tools/large-transfer.mjs" raw
fi
node "$run/tools/shutdown.mjs"

# Exercise open mode and check that an unset Compose variable resolves to the same setting.
PS_SITE_KEY='' PS_LOG_LEVEL=debug "${compose[@]}" up -d --force-recreate app
export PS_TEST_URL="https://$("${compose[@]}" port app 8443)"
node "$run/tools/open-site.mjs"
wait_for_log 'WARN .*Network relay is running with open site access'
wait_for_log 'DEBUG nginx: .*event=request .*area=site_access'
wait_for_log 'DEBUG .*private_square::http: Relay response'
env -u PS_SITE_KEY docker compose -p "$project" -f "$root/docker/compose.yaml" config --format json |
  node -e "let data='';process.stdin.on('data',v=>data+=v);process.stdin.on('end',()=>{if(JSON.parse(data).services.app.environment.PS_SITE_KEY!=='')process.exit(1)})"
