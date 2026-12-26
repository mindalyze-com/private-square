#!/bin/sh
set -eu

services=$(mktemp -d /tmp/private-square-services.XXXXXX)
definitions=/etc/private-square/services
export PS_LOG_PIPE="$services/log.pipe"
mkfifo -m 0600 "$PS_LOG_PIPE"
mkdir "$services/.s6-svscan"
ln -s "$definitions/.s6-svscan/finish" "$services/.s6-svscan/finish"
for service in log relay nginx; do
    mkdir "$services/$service"
    ln -s "$definitions/$service/run" "$services/$service/run"
    ln -s "$definitions/.s6-svscan/service-finish" "$services/$service/finish"
done
s6-svscan "$services" &
scan=$!

stop() {
    trap '' TERM INT
    # Keep Nginx up until the relay has answered parked requests and drained uploads.
    s6-svc -d "$services/relay" || true
    s6-svwait -d -t 9000 "$services/relay" || true
    s6-svscanctl -t "$services" || true
    wait "$scan"
}
trap 'stop; exit $?' TERM INT
wait "$scan"
