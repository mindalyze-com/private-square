#!/bin/sh
# Run inside a disposable combined image with a fresh tmpfs at /var/log/private-square.
set -eu
cd /var/log/private-square
test ! -e archive || { echo 'Use an empty test volume.' >&2; exit 1; }
export PS_LOG_PIPE=/tmp/log.pipe
mkfifo "$PS_LOG_PIPE"
log=/etc/private-square/services/log
export PS_LOG_ARCHIVE_DAYS=365
mkdir -p archive/history
cd archive
now=$(date +%s)
stamp() { touch -d "@$((now-$1*60))" "$2"; }
# 36 closed logs at 4 MiB each. Sparse files take almost no RAM.
for i in $(seq 1 36); do
    file=$(printf '@40000000000000%010x.s' "$i")
    truncate -s 4194304 "$file"
    stamp 200 "$file"
done
printf 'rotate-after7' > @old.s
stamp 10090 @old.s
printf 'not-yet' > @young.s
stamp 10070 @young.s
printf 'crash' > @old.u
stamp 10090 @old.u
printf 'existing' | gzip -c > @legacy.s
stamp 10090 @legacy.s
printf 'young archive' | gzip -c > history/@almost.s.gz
stamp 525590 history/@almost.s.gz
printf 'expired archive' | gzip -c > history/@expired.u.gz
stamp 525610 history/@expired.u.gz
printf 'not managed' > history/other-file
stamp 525610 history/other-file
"$log/run" &
logger=$!
exec 3>"$PS_LOG_PIPE"
printf 'log entry 1\n' >&3
for i in $(seq 1 50); do test ! -s current || break; sleep 0.1; done
test -s current
kill -ALRM "$logger"
for i in $(seq 1 50); do test -e history/@old.s.gz && test ! -e previous && break; sleep 0.1; done
printf 'log entry 2\n' >&3
exec 3>&-
wait "$logger"
test "$(cat current)" = 'log entry 2'
test "$(cat ../private-square.log)" = 'log entry 2'
test "$(find history -maxdepth 1 -name '@*.s' | wc -l)" -eq 37
test "$(find . -maxdepth 1 -name '@*.s' | wc -l)" -eq 1
test "$(find history -maxdepth 1 -name '@*.s' -size 4194304c | wc -l)" -eq 36
test "$(cat history/@young.s)" = 'not-yet'
test ! -e history/@old.s && test ! -e history/@old.u && test ! -e history/@legacy.s || exit 2
test "$(gzip -dc history/@old.s.gz)" = 'rotate-after7'
test "$(gzip -dc history/@old.u.gz)" = 'crash'
test "$(gzip -dc history/@legacy.s.gz)" = 'existing'
test "$(stat -c %Y history/@old.s.gz)" -ge "$now"
test -e history/@almost.s.gz
test ! -e history/@expired.u.gz
test -e history/other-file
echo 'PASS 144 MiB / 36 plain archives survive rotation, active log readable, legacy gzip preserved, 7-day compression and 365-day expiry verified.'
printf '\037\213bad-data' > @broken.s
stamp 10095 @broken.s
printf 'still live' | "$log/retain-archives" > /tmp/passthrough 2>/tmp/errors
test -s history/@broken.s
test ! -e history/@broken.s.gz
test ! -e history/.compress.tmp
grep -Fq 'Cannot archive' /tmp/errors
test "$(cat /tmp/passthrough)" = 'still live'
echo 'PASS on compression failure original retained and next log passed through.'
