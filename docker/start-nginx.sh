#!/bin/sh
set -eu
umask 077

export TZ=UTC0
export PS_CERT_DIR=/tls
if [ "${PS_TLS_CUSTOM:-}" != 1 ] && [ ! -f /tls/fullchain.pem ] && [ ! -f /tls/privkey.pem ]; then
    export PS_CERT_DIR=/tmp/private-square-tls
    mkdir -p "$PS_CERT_DIR"
    name=${PS_TLS_NAME:-localhost}
    case "$name" in
        *[!a-zA-Z0-9.-]*|.*|-*|*..*) echo 'PS_TLS_NAME must be a DNS hostname.' >&2; exit 1 ;;
    esac
    names=DNS:localhost,IP:127.0.0.1,IP:::1
    if [ "$name" != localhost ]; then names="$names,DNS:$name"; fi
    case "${PS_TLS_IP:-}" in
        ''|127.0.0.1|0.0.0.0|::|::1) ;;
        *[!0-9a-fA-F:.]*) echo 'PS_TLS_IP must be an IP address.' >&2; exit 1 ;;
        *) names="$names,IP:$PS_TLS_IP" ;;
    esac
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 30 \
        -subj "/CN=$name" -addext "subjectAltName=$names" -addext 'extendedKeyUsage=serverAuth' \
        -keyout "$PS_CERT_DIR/privkey.pem" -out "$PS_CERT_DIR/fullchain.pem"
fi
if [ ! -s "$PS_CERT_DIR/fullchain.pem" ] || [ ! -s "$PS_CERT_DIR/privkey.pem" ]; then
    echo 'Provide both fullchain.pem and privkey.pem in PS_TLS_DIR.' >&2
    exit 1
fi

export PS_LOG_LEVEL=${PS_LOG_LEVEL:-info}
case "$PS_LOG_LEVEL" in
    off|error|warn|info|debug|trace) ;;
    *) echo 'Invalid PS_LOG_LEVEL. Use off, error, warn, info, debug, or trace.' >&2; exit 1 ;;
esac

case "${PS_LOG_CLIENT_IPS:-1}" in
    0) PS_NGINX_ACCESS_LOG=off ;;
    1) PS_NGINX_ACCESS_LOG='/dev/stdout private_square if=$ps_log_request' ;;
    *) echo 'PS_LOG_CLIENT_IPS must be 0 or 1.' >&2; exit 1 ;;
esac

PS_NGINX_TRUSTED_PROXIES=''
PS_NGINX_TRUSTED_SCHEMES=''
set -f
for proxy in ${PS_TRUSTED_PROXIES:-}; do
    case "$proxy" in
        *[!0-9a-fA-F:./]*) echo 'PS_TRUSTED_PROXIES must contain IP addresses or CIDR ranges.' >&2; exit 1 ;;
        *.*|*:*) ;;
        *) echo 'PS_TRUSTED_PROXIES must contain IP addresses or CIDR ranges.' >&2; exit 1 ;;
    esac
    PS_NGINX_TRUSTED_PROXIES=$(printf '%s\n    set_real_ip_from %s;' "$PS_NGINX_TRUSTED_PROXIES" "$proxy")
    PS_NGINX_TRUSTED_SCHEMES=$(printf '%s\n        %s 1;' "$PS_NGINX_TRUSTED_SCHEMES" "$proxy")
done
PS_NGINX_ROBOTS=''
if [ -n "${PS_SITE_KEY:-}" ]; then PS_NGINX_ROBOTS=noindex; fi
export PS_NGINX_ACCESS_LOG PS_NGINX_TRUSTED_PROXIES PS_NGINX_TRUSTED_SCHEMES PS_NGINX_ROBOTS
envsubst '${PS_CERT_DIR} ${PS_NGINX_ACCESS_LOG} ${PS_NGINX_TRUSTED_PROXIES} ${PS_NGINX_TRUSTED_SCHEMES} ${PS_NGINX_ROBOTS} ${PS_LOG_LEVEL}' \
    </etc/nginx/private-square.conf >/tmp/private-square.conf
exec "$@"
