# Docker configuration

Use [compose.yaml](../docker/compose.yaml) to build from source or [compose.nas.yaml](../docker/compose.nas.yaml) to run the Docker Hub image. Both run the browser app, Nginx and the relay in one container.

**Check access first.** The site opens without a password by default. The NAS file publishes HTTPS on all IPv4 interfaces. Set `PS_SITE_KEY` before making the site available to others.

**Room links are reusable by default.** People signed in with the site key share it in these links. Use `PS_ROOM_INVITES_ONLY=1` to issue single-use room passes instead. Change the key if a link exposed it to someone who should no longer have site access. See [Site access](operations.md#site-access).

- [Site access and ports](#site-access-and-ports)
- [Certificates and proxies](#certificates-and-proxies)
- [Rooms, messages and files](#rooms-messages-and-files)
- [Remote downloads](#remote-downloads)
- [Logs and memory](#logs-and-memory)
- [Extra relay settings](#extra-relay-settings)
- [Running without Compose](#running-without-compose)
- [Building and publishing](#building-and-publishing)

## Apply settings

Put one setting per line in `.env` beside the Compose file. Keep this file private. A value exported in your shell takes precedence. Use single quotes around a site key containing spaces, `#` or `$`. See [Docker's guide to environment files](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/).

For example, to serve a small group on a LAN, use the host's own LAN address and a fresh key from `openssl rand -base64 48`. Replace both example values.

```dotenv
PS_LISTEN_IP=192.168.1.20
PS_SITE_KEY='replace with your generated key'
PS_MAX_ROOM_MEMBERS=6
PS_REMOTE_FETCH=0
PS_LOG_CLIENT_IPS=0
```

For a source build, run these commands from the repository root after creating `docker/.env`.

```sh
docker compose --env-file docker/.env -f docker/compose.yaml config --quiet
docker compose --env-file docker/.env -f docker/compose.yaml up -d --build
```

For a [NAS installation](operations.md#run-on-a-nas), copy the NAS file as `compose.yaml`. Run these commands in its directory.

```sh
docker compose config --quiet
docker compose up -d
```

[`config --quiet`](https://docs.docker.com/reference/cli/docker/compose/config/) checks the Compose file without printing the site key. The app checks its values at startup. Use `up` again after editing the file. **Recreating or restarting the container ends all rooms and sign-ins.**

## Site access and ports

These settings work in both Compose files unless marked otherwise. Host ports can change independently of the ports inside the container.

| Setting | Default | Effect |
|---|---|---|
| `PS_SITE_KEY` | Empty | Empty opens the site. A nonempty key requires sign-in. There is no minimum length. Use up to 1024 printable ASCII characters with spaces only inside the key. Each room has its own encryption secret. |
| `PS_ROOM_INVITES_ONLY` | `0` | `1` requires a site key. Only key holders can start rooms and invite guests. Each pass grants access to one live room. |
| `PS_LISTEN_IP` | Source `127.0.0.1`, NAS `0.0.0.0` | Host address for HTTPS. Loopback limits access to this machine. A specific LAN IP also goes on the generated test certificate. |
| `PS_HTTPS_PORT` | `8443` | Host port mapped to HTTPS port `8443`. Include the host port in the browser URL unless it is `443`. |
| `PS_HTTP_LISTEN_IP` | `127.0.0.1` | Host address for plain HTTP. Keep it on loopback for a local reverse proxy. If the proxy is elsewhere, restrict access to that proxy. |
| `PS_HTTP_PORT` | `8080` | Host port mapped to HTTP port `80`. Use HTTPS for browsers on the network. |
| `PS_IMAGE_TAG` | `latest` | NAS only. Selects the tag of `docker.io/wauwau0977/private-square`. Use a published commit tag to pin the version. Compose checks the registry on each `up`. |

## Certificates and proxies

| Setting | Default | Effect |
|---|---|---|
| `PS_TLS_NAME` | `localhost` | Extra DNS name for the generated certificate. Use a hostname without a scheme or port. It has no effect on a supplied certificate. |
| `PS_TLS_DIR` | Unset | Host directory containing `fullchain.pem` and `privkey.pem`. Use an absolute path. The source file mounts `./tls` by default. On NAS, also uncomment the `/tls:ro` mount. |
| `PS_TRUSTED_PROXIES` | Empty | Space-separated proxy IPs or CIDR ranges, for example `192.0.2.10 2001:db8::10`. Nginx trusts their forwarded client addresses and HTTPS status. This affects logs, per-address limits and remote downloads. |

With no certificate files and no explicit directory, Nginx generates a new self-signed certificate at startup. It lasts 30 days and covers localhost, both loopback addresses and any specific IP or name supplied above. Browsers must trust it. A missing file in a supplied pair stops startup. See [Certificates](operations.md#certificates).

If a proxy handles HTTPS and connects to Nginx over HTTP, list its address as seen by Nginx. Have it set `Host`, overwrite `X-Forwarded-Proto` with the original scheme and supply the verified client address in `X-Forwarded-For`. See [Behind a reverse proxy](operations.md#behind-a-reverse-proxy).

## Rooms, messages and files

`PS_DEMO_MODE` defaults to `0`. Set it to `1` for the demo defaults below. An explicit value overrides the preset. Empty values use the selected default. Use positive whole numbers for limits. Only the three rows that list `unlimited` accept that word. Zero is valid only for switches.

| Setting | Normal | Demo | Effect |
|---|---|---|---|
| `PS_MAX_ROOM_MEMBERS` | `1024` | `3` | Members per room. A returning tab can replace its own membership in a full room. |
| `PS_ROOM_LIFETIME_MINUTES` | `unlimited` | `15` | Minutes from room creation, up to `153722867280912`. Reconnecting keeps the original deadline. An empty room can end sooner. |
| `PS_MAX_ROOM_MESSAGES` | `unlimited` | `30` | Accepted chat messages over the room's lifetime, up to `9007199254740991`. After the last one, people can still read the conversation and share files if allowed. |
| `PS_MAX_MESSAGE_BYTES` | `135168` (132 KiB) | `10240` (10 KiB) | Encrypted bytes per message, including JSON and encryption overhead. Maximum `1048576`. The browser also limits text to 64 KiB of UTF-8. |
| `PS_MAX_CREATED_ROOMS` | `2` | `5` | Active rooms started by one creator. A room releases its slot when it ends. |
| `PS_MAX_CREATED_ROOMS_PER_HOUR` | `unlimited` | `5` | Successful starts per creator in a rolling hour, including rooms already closed. Maximum `65536`. With this limit enabled the site tracks up to 65,536 starts per hour in total. |
| `PS_MAX_ROOMS` | `10000` | `20` | Active rooms across the whole site. People can still join an existing room when this limit is reached. |
| `PS_FILE_SHARING` | `1` | `0` | `1` allows room attachments. `0` turns them off. Remote downloads have their own switch. |
| `PS_MAX_FILE_SIZE` | Unset | Unset | Maximum bytes per shared file. For example, `1073741824` allows 1 GiB. The protocol caps files at 2 PiB even when this is empty or higher. |
| `PS_REMOTE_FETCH` | On with a site key | `0` | Controls downloads from websites. See [Remote downloads](#remote-downloads). |

A creator is one site sign-in, or one client IP on an open site. Joining or reconnecting to a live room uses no creation quota. To keep the demo limits but remove the deadline, set `PS_DEMO_MODE=1` and `PS_ROOM_LIFETIME_MINUTES=unlimited`.

## Remote downloads

The `/remote-fetch` command requires a signed-in room member using HTTPS. The server can read the URL, any tokens in it and the file during a confirmed download. These limits apply separately from room file sharing.

| Setting | Default | Effect |
|---|---|---|
| `PS_REMOTE_FETCH` | Empty | Enabled with a site key outside demo mode. `0` disables it. `1` also enables it in demo mode and fails startup without a site key. |
| `PS_REMOTE_FETCH_MAX_SIZE` | `4294967296` (4 GiB) | Maximum bytes per download. The relay counts incoming bytes even when the website gives no size. |
| `PS_REMOTE_FETCH_TRANSFERS` | `8` | Downloads running at once across the site. Allow about 4 MiB of memory per active download. |
| `PS_REMOTE_FETCH_PER_USER` | `2` | Downloads running at once per site sign-in, shared across tabs. The site limit also applies. |
| `PS_REMOTE_FETCH_MINUTES` | `60` | Maximum total minutes per transfer, including the time your browser takes to receive the file. |
| `PS_REMOTE_FETCH_ALLOW_NETWORKS` | Empty | Extra IPs or CIDR ranges separated by spaces or commas. Public addresses remain allowed. Each exception lets signed-in visitors request files from those addresses through your server. |

Only HTTPS destinations are allowed. The relay checks all resolved addresses and repeats the checks on redirects. Adding a network does not disable certificate checks. For a private certificate authority, see `PS_REMOTE_FETCH_CA` below.

## Logs and memory

| Setting | Default | Effect |
|---|---|---|
| `PS_LOG_DIR` | `./logs` | Host directory relative to the Compose file, or an absolute path. Mounted at `/var/log/private-square`. Keep it private. Logs survive container replacement. |
| `PS_LOG_ARCHIVE_DAYS` | Empty | Keep completed gzip archives for this many days after compression. Accepts 1 to 99999. This replaces the default count and size limits for the history directory. |
| `PS_LOG_CLIENT_IPS` | `1` | `0` turns off all Nginx access entries, including visits, sign-ins and HTTP errors. Existing files, relay logs and Nginx error logs are unaffected. |
| `PS_LOG_LEVEL` | `info` | Relay and Nginx access log threshold. Use `off`, `error`, `warn`, `info`, `debug` or `trace`. At `info`, access entries cover visits, sign-ins, rate limits and server errors. At `debug` or `trace`, they cover every request. |
| `RUST_LOG` | Empty | Override relay logging with a level or comma-separated module settings such as `private_square::http=debug`. Other modules use `PS_LOG_LEVEL` unless a global level is supplied. |
| `PS_MEMORY_LIMIT` | `512m` | Docker memory limit for the entire container. Use a Docker size such as `768m` or `1g`. Allow space for Nginx, connections, memory buffers and remote downloads. |

The active file is `private-square.log`. Rotation runs daily or near 10 MiB. By default the archive holds up to 30 files and 100 MiB. See [Logs](operations.md#logs) and [Capacity and memory](operations.md#capacity-and-memory).

## Extra relay settings

Both Compose files omit these variables from the service environment. To pass one to the relay, add it under `services.app.environment` in a deployment copy or an [override file](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/). A line in `.env` alone has no effect here.

| Setting | Default | Effect |
|---|---|---|
| `PS_MAX_PARTICIPANTS` | `100000` | Total room memberships across the site. Connections and memory can limit simultaneous use sooner. |
| `PS_MAX_SIGN_INS` | `16384` | Active site sign-ins. At capacity, new sign-ins get HTTP 503. Has no effect on an open site. |
| `PS_MAX_ROOM_FILES` | `1024` | Active file offers per room across all senders. |
| `PS_CHUNK_WINDOW` | `16` | Outstanding file chunk requests per recipient. A chunk carries up to 1 MiB of file data. |
| `PS_CHUNK_MEMORY_MIB` | `160` | MiB for file chunks across the site. Minimum `5`. A room may use up to half. Uploads retry when the budget is full. |
| `PS_EVENT_MEMORY_MIB` | `64` | MiB for buffered messages, file offers, recipient lists and related events. Older events can expire when space runs out. |
| `PS_MAX_CONNECTIONS` | `4096` | Open TCP connections to the relay, including WebSockets. Allow extra connections for joins and file transfers. |
| `PS_MAX_SOCKETS` | `3072` | Connections that may be room WebSockets. Keep this below the connection limit to leave room for HTTP. Automatic mode can fall back to polling. |
| `PS_REMOTE_FETCH_CA` | Unset | Path inside the container to a readable PEM file of extra trusted certificate authorities for remote downloads. Mount it read-only. The built-in public roots remain trusted. |

For example, save this as `docker/limits.yaml` to set a limit of ten live file offers per room.

```yaml
services:
  app:
    environment:
      PS_MAX_ROOM_FILES: "10"
```

Include the override every time you apply the settings. Add `--env-file docker/.env` if you use the source example above.

```sh
docker compose -f docker/compose.yaml -f docker/limits.yaml up -d
```

## Running without Compose

With [the combined image](../docker/Dockerfile), use [`docker run -e`](https://docs.docker.com/reference/cli/docker/container/run/) for app settings such as `PS_SITE_KEY`. Compose normally supplies the following Docker options for you.

| Docker option | Compose default | Effect |
|---|---|---|
| `-p` | Host ports `8443` and `8080` | Publish HTTPS and HTTP. Include the host address, for example `-p 127.0.0.1:8443:8443`. See [Site access and ports](#site-access-and-ports). |
| `-v` | Log directory and optional certificate directory | Mount a writable host directory at `/var/log/private-square`. Mount your own certificate directory at `/tls` read-only. |
| `--read-only`, `--tmpfs` | Read-only root, memory-backed `/tmp` | The startup scripts and Nginx need writable temporary space. Use both options together. |
| `--memory` | `512m` | Sets the same container limit as `PS_MEMORY_LIMIT` in Compose. |
| `--ulimit` | `nofile=65536:65536` | Soft and hard limits on open files. Each network connection uses a file descriptor. |
| `--restart` | `unless-stopped` | Restart after a failure or host reboot unless an operator stopped the container. |
| `--stop-timeout` | `12` seconds | Allows the relay to close connections and finish active requests before Docker forces the container to stop. |
| `--log-driver`, `--log-opt` | `local`, `max-size=10m`, `max-file=3` | Limit Docker's own logs. The mounted app log rotates separately. |

Both images check `/api/health` every 15 seconds with a 3-second timeout and a 5-second startup period. The combined image checks through Nginx on port `80`. The standalone image uses the relay port.

| Combined image setting | Default | Effect |
|---|---|---|
| `PS_TLS_CUSTOM` | Empty | Compose sets `1` when `PS_TLS_DIR` is nonempty. With `docker run`, set `1` and mount the certificate folder at `/tls:ro` to require your own pair. |
| `PS_TLS_IP` | Empty | Extra IP for the test certificate. Compose derives it from `PS_LISTEN_IP`. Wildcard and loopback addresses add no extra entry. |

Startup scripts set `PS_CERT_DIR`, `PS_LOG_PIPE`, `PS_NGINX_ACCESS_LOG`, `PS_NGINX_ROBOTS`, `PS_NGINX_TRUSTED_PROXIES` and `PS_NGINX_TRUSTED_SCHEMES` internally. Leave them out of your configuration.

The [standalone target](operations.md#run-the-relay-without-nginx) serves the app without Nginx. Only this target lets you set the listener and web directory below. The combined image fixes the relay to `127.0.0.1:8787` with internal HTTP enabled and clears the three file settings.

| Standalone setting | Default | Effect |
|---|---|---|
| `PS_BIND` | `127.0.0.1` | Relay listen address. Use `0.0.0.0` inside a container to reach the relay through a published IPv4 port. A network bind needs TLS or explicit internal HTTP. |
| `PS_PORT` | `8787` | Relay listen port. Match the container side of the published port to this value. |
| `PS_INTERNAL_HTTP` | Unset | `1` permits plain HTTP behind a trusted proxy. Restrict access to the proxy. Have it overwrite `X-Real-IP` with the client address and `X-Private-Square-HTTPS` with `1` for HTTPS and `0` for HTTP. |
| `PS_TLS_CERT` | Unset | Container path to the PEM certificate chain for direct HTTPS. Supply both TLS files or leave both unset. |
| `PS_TLS_KEY` | Unset | Container path to the matching PEM private key. Both files must be readable by user 10001. |
| `PS_WEB_DIR` | `/app/web` | Directory of built browser files in the standalone image. The relay validates the index and referenced assets at startup. The bare relay binary defaults to API only. |

Remove legacy `PS_KEYSTORE` and `PS_KEYSTORE_PASSWORD`. The relay rejects `PS_KEYSTORE` even when empty.

## Building and publishing

The source Compose file passes these three Docker build arguments. Rebuild to change them. They cannot change a prebuilt NAS image.

| Argument | Default | Effect |
|---|---|---|
| `PS_DEFAULT_THEME` | `evergreen` | Initial theme for new visitors. Other IDs are `evergreen-dark`, `neon-grid`, `amber-84` and `case-file`. A saved choice takes precedence. See [Themes](themes.md). |
| `PS_COMMIT` | Empty | Commit shown in the app. Accepts 7–40 lowercase hexadecimal characters with an optional `-dirty` suffix. Project scripts supply the current short hash. |
| `PS_BUILD_TIME` | Build time in UTC | Build time displayed in the app. Scripts supply it automatically. An override must use the UTC format produced by `date -u +%Y-%m-%dT%H:%M:%SZ`. |

Set the following in the shell for the [build and publish scripts](development.md#publish-the-image).

| Script setting | Default | Effect |
|---|---|---|
| `BUILD_DIR` | `build/` | Host directory for exported builds and temporary test files. |
| `PS_IMAGE` | `private-square:local` | Local tag used by `build.sh`. Test and screenshot scripts normally use temporary tags. Setting this keeps their image. |
| `PS_IMAGE_REPO` | `docker.io/wauwau0977/private-square` | Registry and repository for `push-image.sh`. |
| `PS_IMAGE_TAG` | 12-character commit hash | Tag to publish. The NAS file uses this same variable to select an image to pull. |
| `PS_PUSH_LATEST` | `1` | Publish `latest` alongside the chosen tag. Use `0` to publish the chosen tag alone. |
| `PS_PLATFORMS` | `linux/amd64,linux/arm64` | Comma-separated Buildx targets. |
| `PS_BUILDER` | `private-square-builder` | Buildx builder to use or create. |
| `PS_ALLOW_DIRTY` | Unset | By default publishing requires a clean checkout. `1` allows a build with uncommitted changes. |

See [Script settings](development.md#script-settings) for browser tests, screenshots and benchmarks.
