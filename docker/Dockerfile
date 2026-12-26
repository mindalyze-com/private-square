# This browser module is identical for every relay architecture.
FROM --platform=$BUILDPLATFORM rust:1.100.1-alpine3.24 AS crypto-build
RUN rustup component add rustfmt clippy && rustup target add wasm32-unknown-unknown && apk add --no-cache build-base
WORKDIR /app
COPY crypto/ .
COPY scripts/relay-licenses.sh /usr/local/bin/crate-licenses
RUN --mount=type=cache,id=private-square-cargo-registry,target=/usr/local/cargo/registry \
    cargo fmt --check && cargo clippy --target wasm32-unknown-unknown --locked -- -D warnings && \
    cargo clippy --tests --locked -- -D warnings && cargo test --locked && \
    cargo build --release --target wasm32-unknown-unknown --locked && \
    crate-licenses /app/Cargo.toml /licenses --target wasm32-unknown-unknown && \
    mkdir /generated && wasm=target/wasm32-unknown-unknown/release/private_square_crypto.wasm && \
    printf "export const binary = '%s'\n" "$(base64 -w 0 "$wasm")" > /generated/room-crypto.ts

FROM scratch AS crypto-dist
COPY --from=crypto-build /generated/ /

FROM node:26.14.0-trixie-slim AS client-build
COPY client/ /source/
COPY --from=crypto-build /generated/ /source/generated/
COPY --from=crypto-build /licenses/ /licenses/crypto/
COPY scripts/client-licenses.sh /usr/local/bin/client-licenses
RUN --mount=type=tmpfs,target=/work \
    cp -a /source/. /work/ && cd /work && npm ci --cache /work/.npm --no-audit --no-fund && \
    npm run build && cp -a dist /web && client-licenses /work/node_modules /licenses

FROM client-build AS client-check
COPY tests/client-unit.mjs /checks/client-unit.mjs
RUN --mount=type=tmpfs,target=/work \
    mkdir /work/client /work/tests && cp -a /source/. /work/client/ && cp /checks/client-unit.mjs /work/tests/ && \
    cd /work/client && npm ci --cache /work/.npm --no-audit --no-fund && node --test /work/tests/client-unit.mjs

# Writes the browser build info into index.html and the relay build info into a separate file.
# New build metadata does not recompile the client or relay. Browsers never cache
# index.html, and the hashed assets are unchanged. The build scripts pass PS_COMMIT and
# PS_BUILD_TIME; without them the commit is left out and the time is now. Nginx and the relay
# send the .gz copies of HTML, JavaScript and CSS to browsers that accept gzip.
FROM client-build AS client-web
ARG PS_COMMIT=""
ARG PS_BUILD_TIME=""
# The theme for people who have not picked one: an ID from client/src/themes/registry.ts.
ARG PS_DEFAULT_THEME=""
RUN set -eu; \
    version=$(node -p "require('/source/package.json').version"); \
    built=${PS_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}; \
    echo "$version" | grep -Eqx '[0-9A-Za-z.+-]+' || { echo "Bad version: $version" >&2; exit 1; }; \
    echo "$built" | grep -Eqx '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z' || \
      { echo "PS_BUILD_TIME must look like 2026-12-09T07:30:00Z, not: $built" >&2; exit 1; }; \
    [ -z "$PS_DEFAULT_THEME" ] || { echo "$PS_DEFAULT_THEME" | grep -Eqx '[a-z0-9-]+' && \
      grep -q "id: '$PS_DEFAULT_THEME'" /source/src/themes/registry.ts; } || \
      { echo "PS_DEFAULT_THEME must be a theme ID from client/src/themes/registry.ts, not: $PS_DEFAULT_THEME" >&2; exit 1; }; \
    [ -z "$PS_COMMIT" ] || echo "$PS_COMMIT" | grep -Eqx '[0-9a-f]{7,40}(-dirty)?' || \
      { echo "PS_COMMIT must be a commit hash, optionally ending in -dirty, not: $PS_COMMIT" >&2; exit 1; }; \
    printf '%s\n' "$PS_COMMIT" "$built" >/private-square-build-info; \
    sed -i -e "s|<meta name=\"ps-version\" content=\"[^\"]*\"|<meta name=\"ps-version\" content=\"$version\"|" \
      -e "s|<meta name=\"ps-commit\" content=\"[^\"]*\"|<meta name=\"ps-commit\" content=\"$PS_COMMIT\"|" \
      -e "s|<meta name=\"ps-built\" content=\"[^\"]*\"|<meta name=\"ps-built\" content=\"$built\"|" \
      -e "s|<meta name=\"ps-default-theme\" content=\"[^\"]*\"|<meta name=\"ps-default-theme\" content=\"$PS_DEFAULT_THEME\"|" /web/index.html; \
    grep -q "<meta name=\"ps-built\" content=\"$built\"" /web/index.html || \
      { echo "index.html has no ps-built meta tag to fill in" >&2; exit 1; }; \
    find /web -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' \) -exec gzip -9 -k -n {} +

# Cache crates and compiled dependencies between relay builds.
FROM rust:1.100.1-alpine3.24 AS relay-build
RUN apk add --no-cache build-base
ENV CARGO_TARGET_DIR=/cache/target
WORKDIR /source
COPY server/ /source/
COPY scripts/relay-licenses.sh /usr/local/bin/relay-licenses
RUN --mount=type=cache,id=private-square-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=private-square-cargo-target-musl,target=/cache/target \
    cargo build --release --locked && cp /cache/target/release/private-square /relay && \
    relay-licenses /source/Cargo.toml /licenses

# Run the relay's Rust tests: docker build --target relay-check .
FROM relay-build AS relay-check
RUN rustup component add rustfmt clippy
RUN --mount=type=cache,id=private-square-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=private-square-cargo-target-musl,target=/cache/target \
    cargo fmt --check && cargo clippy --all-targets --release --locked -- -D warnings && cargo test --release --locked

FROM alpine:3.24 AS relay
COPY --from=relay-build /relay /app/private-square
COPY --from=relay-build /licenses /usr/share/licenses/private-square-relay
USER 10001:10001
ENTRYPOINT ["/app/private-square"]

# The relay serving the built client itself, for direct HTTPS without Nginx.
FROM relay AS standalone
COPY --from=client-web /web /app/web
COPY --from=client-web /private-square-build-info /app/private-square-build-info
COPY --from=client-build /licenses /usr/share/licenses/private-square
ENV PS_WEB_DIR=/app/web
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s \
    CMD scheme=http; [ -z "$PS_TLS_CERT" ] || scheme=https; \
        wget --no-check-certificate -q -O /dev/null "$scheme://127.0.0.1:${PS_PORT:-8787}/api/health"

# Linux build output: docker build --target dist --output type=local,dest=build/dist .
FROM scratch AS dist
COPY --from=relay-build /relay /private-square
COPY --from=relay-build /licenses /licenses/relay
COPY --from=client-web /web /web
COPY --from=client-web /private-square-build-info /private-square-build-info
COPY --from=client-build /licenses /licenses/client

FROM nginx:1.31.10-alpine-slim AS app
RUN apk add --no-cache openssl s6 && mkdir -m 0700 /var/log/private-square
COPY docker/nginx.conf /etc/nginx/private-square.conf
COPY --chmod=755 docker/start-nginx.sh /usr/local/bin/start-nginx
COPY --chmod=755 docker/start-private-square.sh /usr/local/bin/start-private-square
COPY --chmod=755 docker/services/ /etc/private-square/services/
COPY --from=relay-build /relay /app/private-square
COPY --from=relay-build /licenses /usr/share/licenses/private-square-relay
COPY --from=client-web /web /srv/web
COPY --from=client-web /private-square-build-info /app/private-square-build-info
COPY --from=client-build /licenses /usr/share/licenses/private-square
VOLUME /var/log/private-square
EXPOSE 80 8443
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s \
    CMD wget -q -O /dev/null http://127.0.0.1/api/health
ENTRYPOINT ["/usr/local/bin/start-private-square"]
CMD []
