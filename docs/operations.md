# Installation and operation

Private Square runs as one container from `docker/compose.yaml`. Nginx serves the browser app over HTTP and HTTPS and forwards API requests to the Rust relay on the container's loopback interface. The combined container has a 512 MiB memory limit by default.

The relay keeps active rooms, sign-ins and bounded ciphertext buffers in memory only. **Restarting or recreating it ends all rooms and site sign-ins.**

See [Docker configuration](config.md) for all settings, defaults and examples for both Compose files.

## Install

You need Docker with Compose. Run from the repository root:

```sh
docker compose -f docker/compose.yaml up -d --build
```

Open `https://127.0.0.1:8443`. Use the same settings when stopping the container.

```sh
docker compose -f docker/compose.yaml down
```

When upgrading the old two-container Compose deployment, add `--remove-orphans` to the `up` command so Compose removes the old `nginx` and `relay` containers and releases their ports.

## Run on a NAS

`docker/compose.nas.yaml` runs the published image `wauwau0977/private-square` from Docker Hub, built for Linux amd64 and arm64. It builds nothing and needs no checkout of the repository, so it suits a NAS or any other server with Docker Compose.

1. Create an empty folder on the NAS and copy `docker/compose.nas.yaml` into it as `compose.yaml`.
2. Next to it, create a `.env` file with your settings. For example:

   ```sh
   PS_LISTEN_IP=192.168.1.20
   PS_SITE_KEY='replace with a long random key'
   ```

3. Start it from that folder:

   ```sh
   docker compose up -d
   ```

On a NAS with a Compose user interface, such as a project in Synology Container Manager, QNAP Container Station or Portainer, paste the file as the project's Compose file and enter the same settings as environment variables.

All [deployment settings](#deployment-settings) apply, with these differences:

| Setting | Default | Meaning |
|---|---|---|
| `PS_LISTEN_IP` | `0.0.0.0` | Host address of the HTTPS port. The default publishes it on all addresses. Set it to the NAS's LAN address to publish it there only and add that address to the generated test certificate. |
| `PS_HTTP_LISTEN_IP` | `127.0.0.1` | Host address of the plain HTTP port. The default serves a reverse proxy on the NAS itself. Set it to the address your proxy connects to if the proxy runs elsewhere. |
| `PS_TLS_DIR` | none | Absolute directory with `fullchain.pem` and `privkey.pem`. The file mounts no certificate folder by default, so the container generates a test certificate. To use your own certificate, set `PS_TLS_DIR` and uncomment the `/tls` mount. |
| `PS_IMAGE_TAG` | `latest` | Image tag. Set it to a commit tag from Docker Hub to pin a version. |

The generated test certificate changes at every start and browsers do not trust it, so devices must import it again after each restart before they can use encrypted rooms. For regular use, use your own certificate through `PS_TLS_DIR`, or put the NAS's reverse proxy in front with its certificate, as described in [Behind a reverse proxy](#behind-a-reverse-proxy).

The file sets `pull_policy: always`, so every `docker compose up -d` checks Docker Hub and pulls the newest image for `PS_IMAGE_TAG`. To upgrade, run it again from the same folder:

```sh
docker compose up -d
```

When the image changed, Compose recreates the container, which ends all rooms and site sign-ins. When it did not change, the running container stays as it is. Docker restarting the container by itself, for example after the NAS reboots, does not pull. If Docker Hub cannot be reached, `docker compose up` stops with an error and the running container stays as it is.

## Deployment settings

Set these in the shell or in `docker/.env`, which Git ignores.

| Setting | Default | Meaning |
|---|---|---|
| `PS_LISTEN_IP` | `127.0.0.1` | Host address the HTTPS port is published on. To serve other devices, set it to the host's LAN address and open the corresponding HTTPS address on the device. |
| `PS_HTTPS_PORT` | `8443` | HTTPS port. |
| `PS_HTTP_LISTEN_IP` | `127.0.0.1` | Host address the plain HTTP port is published on. The default serves a reverse proxy on the same host and local use. Set it to the address your proxy connects to if the proxy runs elsewhere, and keep that address away from browsers: what they send over it, the site key included, is not encrypted. |
| `PS_HTTP_PORT` | `8080` | Plain HTTP port for a reverse proxy or local use. Browsers outside localhost need HTTPS for encrypted rooms and for signing in. |
| `PS_TLS_NAME` | `localhost` | DNS hostname to add to the generated test certificate. |
| `PS_TLS_DIR` | none | Absolute directory with your own `fullchain.pem` and `privkey.pem`. |
| `PS_SITE_KEY` | empty | Shared key that visitors need to enter the site. Empty opens the site to everyone who can reach it. |
| `PS_TRUSTED_PROXIES` | empty | Space-separated IP addresses or CIDR ranges of proxies allowed to supply `X-Forwarded-For`. |
| `PS_LOG_CLIENT_IPS` | `1` | Set to `0` to turn off all Nginx access log entries. |
| `PS_LOG_LEVEL` | `info` | Minimum level to write. Use `off`, `error`, `warn`, `info`, `debug`, or `trace`. |
| `RUST_LOG` | empty | Override the relay log level globally or by Rust module. |
| `PS_LOG_DIR` | `./logs` | Host log directory, relative to the Compose file. You can also set an absolute path. |
| `PS_MEMORY_LIMIT` | `512m` | Memory limit for Nginx and the relay together. |

## Behind a reverse proxy

Point your proxy to the HTTP port. It is published on loopback, for a proxy on the same host; for a proxy on another host, set `PS_HTTP_LISTEN_IP` to the address that proxy connects to. Keep that port reachable only from the proxy or a private network behind your firewall. Users reach the proxy over HTTPS. Enable WebSocket upgrades on the proxy for `/api/rooms/{id}/socket`, with a read timeout above 25 seconds. Without them, browsers in Automatic mode use long polling, and the WebSocket mode does not connect.

Set `PS_TRUSTED_PROXIES` to the proxy addresses as seen by the container. For example, use `PS_TRUSTED_PROXIES="192.0.2.10 2001:db8::10"` for one IPv4 and one IPv6 address. Configure the proxy to append the actual connection address to `X-Forwarded-For` or replace the header with that address. For an Nginx proxy, use `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. If your outer proxy terminates TLS, have it overwrite `X-Forwarded-Proto` with the browser-facing scheme so remote downloads can verify HTTPS.

For direct connections, the app uses the connection address seen by Nginx and ignores client-supplied forwarding headers. For a trusted proxy chain, it uses the rightmost untrusted address in `X-Forwarded-For`. The relay uses the same address for per-address limits. If your proxy sends only the standard `Forwarded` header, configure it to also send `X-Forwarded-For` using the client address it verified.

For search and link previews, pass the public hostname and port in the `Host` header and set `X-Forwarded-Proto` as above. Private Square uses that address for the canonical home URL and preview image. The page and preview image are available before site sign-in. Chat apps need to reach both URLs over HTTPS to show the preview. Sites with a site key send `X-Robots-Tag: noindex` on the home page.

## Logs

The Compose setup writes HTTP entries and relay messages to `private-square.log` in `docker/logs` or in `logs` next to the NAS Compose file. Keep this directory private. The mount keeps logs across container replacements. Install the updated Compose file to get the host log mount and default settings.

Nginx and relay entries use UTC timestamps with three millisecond digits.

At `info`, the log records page visits, sign-in attempts, rate limits (`429`), server errors (`5xx`), and a startup banner with the server version and available build details. At `debug` or `trace`, Nginx records every HTTP request, including polls, assets, and file chunks. HTTP entries include the timestamp, client IP, event, method, and status. They omit URLs, room IDs, headers, and request bodies.

`PS_LOG_CLIENT_IPS=0` suppresses all Nginx access log entries, including visits, sign-ins, rate limits, server errors and debug request entries. Relay logs and Nginx error logs continue at their configured levels. Existing log files stay in the mounted directory.

For example, set `RUST_LOG=private_square::http=debug` to see relay request timings while keeping Nginx at its current log level. Comma-separated directives can target several modules. The standalone relay uses the same level settings and writes to standard output.

The log rotates daily or near 10 MiB. On rotation, archived files that are at least seven days old are compressed with gzip. By default the `archive` directory keeps up to 30 archives totaling up to 100 MiB. Archive names stay the same after compression. Read a compressed archive with `gzip -dc < archive-file`. The relay checks room, participant, socket and buffer counts once a minute. It logs a usage line at `info` only when a count changes.

For time-based retention in the combined image, set `PS_LOG_ARCHIVE_DAYS=365`. At each rotation the s6-log processor moves previous rotations into `archive/history/`. It verifies each new gzip file before removing the original. The 365 days start at compression. The processor uses the modification time of each `.gz` file and deletes expired archives on the next rotation. Monitor free disk space because the default count and size limits do not apply to this history. Unsetting the option leaves existing history in place and stops managing it.

To follow the current log from the repository root:

```sh
docker compose -f docker/compose.yaml exec app tail -F /var/log/private-square/private-square.log
```

## Certificates

Without `PS_TLS_DIR`, Nginx generates a self-signed test certificate at every start. It is valid for 30 days and covers `localhost`, the loopback addresses, `PS_LISTEN_IP` and `PS_TLS_NAME`.

The browser must trust the certificate to use encrypted rooms. Export the test certificate to import it on a device:

```sh
docker compose -f docker/compose.yaml cp app:/tmp/private-square-tls/fullchain.pem /path/to/test-certificate.pem
```

For regular use, or for a certificate that survives restarts, set `PS_TLS_DIR` to an absolute directory that contains `fullchain.pem` and `privkey.pem`. Nginx accepts TLS 1.2 and 1.3.

## Health and shutdown

Docker checks `GET /api/health` through Nginx in the combined image and directly in the standalone image. The route works before site sign-in. On shutdown, the relay stops accepting connections, answers parked polls with 503 and `Retry-After`, closes room WebSockets and gives active requests up to eight seconds to finish. Compose allows 12 seconds for the combined container to stop.

## Site access

`PS_SITE_KEY` controls entry to the whole site.

- **Empty or unset:** visitors go straight to the room screen. The relay logs a warning at startup.
- **Set:** visitors sign in with the key or a single-use site pass. The relay checks the sign-in on every room request, including file chunks.

Set `PS_ROOM_INVITES_ONLY=1` with a site key to limit guests to a single live room. Only key holders can start rooms. They can create a single-use pass from a room they have joined. The app offers no site-wide pass or reusable key link in this mode. Guests can reconnect and share files if enabled. They cannot start or reopen rooms, issue passes, join another room or start remote downloads. Closing the room invalidates access even if somebody later opens another room with the same name and secret. To enter a different room as a guest, sign out before opening its new invite. Anyone who knows the site key has full rights.

[Reusable room links](user-guide.md#reusable-room-links) are the default. When someone signs in with the site key, these links include the key and grant full site access. Older room links with `site-key` also work if the key still matches. Change `PS_SITE_KEY` to stop future sign-ins with all copies of the old key. Revoking passes has no effect on reusable links. A shared room secret remains usable independently. Start a new room with a fresh secret if it was exposed.

A site key has [no minimum length](architecture.md#site-key-length). Use up to 1024 printable ASCII characters. Spaces are allowed only inside the key. Short keys are easier to guess. To generate a long random key, run

```sh
openssl rand -base64 48
```

In `docker/.env`, or in the `.env` file next to the NAS Compose file, put the key in single quotes, such as `PS_SITE_KEY='my key #1 costs $5'`. Without them, Compose reads `$` as the start of a variable and ` #` as the start of a comment, and the relay gets a different key. A key that contains a single quote cannot be written this way, so leave `'` out of it. In a shell, use the same single quotes with `export`. In a NAS user interface that takes environment variables one by one, enter the key without quotes.

Keep the key out of version control. After changing it, recreate the container:

```sh
docker compose -f docker/compose.yaml up -d --force-recreate app
```

A sign-in is an HttpOnly cookie. A cookie that the visitor chose to keep is renewed when six hours or less remain. Signing out revokes the sign-in and, on the relay, ends the room memberships and file offers that were made with it.

The relay keeps at most 16,384 sign-ins at once. `PS_MAX_SIGN_INS` changes this; see [Capacity and memory](#capacity-and-memory). All tabs of one browser share one sign-in. A sign-in counts until it is signed out, or until 12 hours pass without activity. When all are in use, a new sign-in gets HTTP 503 and the page says to try again later.

The browser app sends the site key only from a secure context, that is over HTTPS or to `localhost` and the loopback addresses. On a plain HTTP address of the network it shows a message instead and sends nothing. The cookie is `Secure` with the `__Host-` prefix, so a browser would not keep a sign-in made there either.

Failed sign-ins are limited: ten within a minute from one client address (one /64 network for IPv6), and 300 within a minute for the whole site. Until the minute is over, further attempts get HTTP 429 with `Retry-After`, and the relay does not check their key. Correct keys from other addresses are not affected by one address's limit. While the site-wide limit is reached, nobody can sign in with the key, so enough addresses that keep failing can block new key sign-ins. Existing sign-ins and site passes keep working. The relay tells clients apart by the address its proxy supplies, as for [room creation](#behind-a-reverse-proxy): behind a proxy that is not in `PS_TRUSTED_PROXIES`, all visitors share that proxy's address and its limit of ten. The limits slow down guessing; a long random key is what makes guessing hopeless. Only visitors signed in with the key can issue [site passes](user-guide.md#sign-in-to-the-site).

A pass allows one guest sign-in within 15 minutes. The relay allows 32 unused passes per issuing session and 4096 in total. Revocation or sign-out cancels unused passes from that session. Restarting the relay clears all passes and sign-ins. Guest sessions last up to 12 hours. With the default site-wide passes, guests can start and join rooms subject to the usual room limits. Guests cannot issue passes or start remote downloads.

## Relay settings

The relay reads its settings from environment variables. An invalid value stops it at startup and names the setting.

Both Compose files read room and file limits from `.env`. For [extra relay settings](config.md#extra-relay-settings), add the variable to the `app` service's `environment` in your deployment copy or an override file.

```yaml
services:
  app:
    environment:
      PS_MAX_ROOM_FILES: "10"
```

| Setting | Default | Meaning |
|---|---|---|
| `PS_BIND` | `127.0.0.1` | Address to listen on. The combined image fixes this to loopback. |
| `PS_PORT` | `8787` | Port to listen on. The combined image fixes this to the internal port `8787`. |
| `PS_SITE_KEY` | empty | See [Site access](#site-access). |
| `PS_INTERNAL_HTTP` | unset | `1` allows plain HTTP on a network address and tells the relay to use `X-Real-IP` from its proxy. The combined image enables this on loopback. |
| `PS_TLS_CERT`, `PS_TLS_KEY` | unset | PEM certificate chain and PEM private key for direct HTTPS. Set both. Direct HTTPS offers HTTP/2 and HTTP/1.1. |
| `PS_WEB_DIR` | unset | Directory with the built browser app, for a relay that serves the app itself. The relay refuses to start when `index.html` or an asset that it names under `assets/` cannot be read. Browsers that accept gzip get compressed JavaScript and CSS when a `.gz` copy exists. The relay fills in the link preview URLs in `index.html` for each request. Browsers keep the files under `assets/`, whose names carry a content hash, for a year; `index.html` and the API are never cached, so a new version shows on the next visit. |

The earlier `PS_KEYSTORE` and `PS_KEYSTORE_PASSWORD` settings are no longer supported. The relay refuses to start while `PS_KEYSTORE` is set.

### Demo preset and room policy

Set `PS_DEMO_MODE=1` to use the demo defaults below. Each explicit setting overrides the corresponding default. Empty values use the default. Both Compose files pass these settings through from `.env`. For example, this `.env` enables the demo and allows four people per room:

```dotenv
PS_DEMO_MODE=1
PS_MAX_ROOM_MEMBERS=4
```

| Setting | Normal default | Demo default | Meaning |
|---|---:|---:|---|
| `PS_MAX_ROOM_MEMBERS` | 1024 | 3 | People in one room. A tab can replace its existing membership in a full room. |
| `PS_ROOM_LIFETIME_MINUTES` | unlimited | 15 | Minutes from creation. Reconnecting to a timed room keeps its original deadline. |
| `PS_MAX_ROOM_MESSAGES` | unlimited | 30 | Accepted chat messages over the life of a room. |
| `PS_MAX_MESSAGE_BYTES` | 135168 (132 KiB) | 10240 (10 KiB) | Encrypted bytes per message, including JSON and the 68 bytes of the two browser encryption layers. The largest setting is 1048576 bytes. The browser also limits text to 64 KiB. |
| `PS_MAX_CREATED_ROOMS` | 2 | 5 | Active rooms one creator may have started. |
| `PS_MAX_CREATED_ROOMS_PER_HOUR` | unlimited | 5 | Successful room starts by one creator in a rolling hour. |
| `PS_MAX_ROOMS` | 10000 | 20 | Active rooms across the site. |
| `PS_FILE_SHARING` | 1 | 0 | Use `1` to allow room attachments and `0` to disable them. `PS_MAX_FILE_SIZE` applies when enabled. |
| `PS_REMOTE_FETCH` | On with a site key over HTTPS | 0 | See [Remote downloads](#remote-downloads). |

Set lifetime, message count or hourly creation to `unlimited` to remove that limit. Use positive whole numbers for other limits. The relay can track up to 65,536 creations per hour across the site when the hourly limit is enabled.

On an open site, the relay counts room starts by client IP. On a site with a key, it counts them by site sign-in. Joining or reconnecting to a live room uses no creation quota. Closing a room frees its active slot, and its creation counts until it is an hour old.

The browser shows the effective policy, keeps the conversation visible when the room uses its message allowance, and offers to start a new room when a timed room ends.

### Capacity and memory

All capacity settings are optional positive whole numbers.

| Setting | Default | Meaning |
|---|---|---|
| `PS_MAX_PARTICIPANTS` | 100000 | Participants across all rooms |
| `PS_MAX_ROOM_FILES` | 1024 | Live file offers in one room |
| `PS_MAX_FILE_SIZE` | 2 PiB protocol ceiling | Largest file in bytes, up to 2 PiB. The browser shows the limit in **Room settings → App info** and checks it before offering a file. |
| `PS_CHUNK_WINDOW` | 16 | Chunk requests one participant may keep open |
| `PS_CHUNK_MEMORY_MIB` | 160 | Chunk data held for delivery, at least 5. One room may use half. |
| `PS_EVENT_MEMORY_MIB` | 64 | Buffered messages, offers and checksums across all rooms |
| `PS_MAX_CONNECTIONS` | 4096 | Open TCP connections, room WebSockets included |
| `PS_MAX_SIGN_INS` | 16384 | Site sign-ins kept at once. Each browser that is signed in uses one. No effect on an open site. |
| `PS_MAX_SOCKETS` | 3072 | Connections that may be room WebSockets. The rest stay free for HTTP requests such as file chunks. A browser in Automatic mode that finds no free WebSocket uses long polling. |

The memory budgets bound what these participants can buffer:

- A sender's upload reserves chunk memory before its body is read. When the budget is in use, the upload gets HTTP 429 and retries. Recipients that wait for a chunk hold no chunk memory.
- A full event budget drops the oldest buffered events first, and recipients see a gap. The budget also covers each file's audience, at 160 bytes per tab, plus retained Share again results, profiles and versioned message acknowledgements. Offers shared during the same roster can share a list.

Relay memory is a few MiB at rest, plus the two budgets, plus roughly 400 bytes per site sign-in, plus about 37 KiB for each connection with a waiting poll or an open room WebSocket, kernel buffers included. This was measured on the Alpine-based image with 1,000 participants: 2.6 MiB before their polls and 38.9 MiB with all of them waiting, and 2.9 MiB before and 39.1 MiB with 1,000 open WebSockets. Each online participant holds one waiting long poll or one WebSocket, and through Nginx each of them uses one relay connection. The sign-in figure is an estimate from the relay's data structures, not a measurement: 16,384 sign-ins take about 6 MiB.

With the defaults, the relay budget is about 380 MiB: 160 MiB of chunks, 64 MiB of events and 4,096 connections at 37 KiB. The 512 MiB container limit also covers Nginx, which runs two workers with 24,576 connections each, enough for 16,384 online participants with transfers running. Every online participant uses about two of them, one from the browser and one to the relay, and each file transfer request holds another relay connection. Nginx reserves about 15 MiB for these connections at startup. The Compose files raise the container's open-file limit to 65,536 for them.

The limits scale together. To serve more participants online at the same time:

1. Raise `PS_MAX_CONNECTIONS` to the number of online participants plus room for file transfers, for example a quarter more. Raise `PS_MAX_SOCKETS` to the number of participants that may use a WebSocket, below `PS_MAX_CONNECTIONS`.
2. Raise `PS_MAX_PARTICIPANTS` and, for large rooms, `PS_MAX_ROOM_MEMBERS` if they are below that number.
3. Add 37 KiB per additional connection to `PS_MEMORY_LIMIT`. For example, 16,384 online participants with 20,480 connections need about 740 MiB for connections, about 970 MiB for the relay with the default budgets, and roughly 1.25 GiB for the container.
4. Above 16,384 online participants, also raise `worker_connections` and `worker_rlimit_nofile` in `docker/nginx.conf` and the `nofile` limit in the Compose file.
5. On a site with a key, raise `PS_MAX_SIGN_INS` above the number of browsers signed in at the same time. A sign-in lasts until sign-out or 12 idle hours, so count browsers that visited in the last half day, not only those online now. See [Site access](#site-access).

The chunk budget does not grow with the number of participants. A larger one lets more transfers run at full speed at the same time.

### Remote downloads

`/remote-fetch` lets a signed-in visitor confirm a server-side HTTPS download for their tab. The relay can read the URL and file while it runs. Remote downloads are available over HTTPS. See the [user guide](user-guide.md#download-a-file-through-the-server).

| Setting | Default | Meaning |
|---|---|---|
| `PS_REMOTE_FETCH` | Unset | Unset or empty enables remote downloads on sites with a site key outside demo mode. `0` disables them. Explicit `1` requires `PS_SITE_KEY` at startup. |
| `PS_REMOTE_FETCH_MAX_SIZE` | 4294967296 (4 GiB) | Largest download in bytes. The relay counts the bytes as they arrive, whatever the website declares. |
| `PS_REMOTE_FETCH_TRANSFERS` | 8 | Remote downloads running at once on the server |
| `PS_REMOTE_FETCH_PER_USER` | 2 | Remote downloads running at once for one site sign-in |
| `PS_REMOTE_FETCH_MINUTES` | 60 | Longest duration of one download |
| `PS_REMOTE_FETCH_ALLOW_NETWORKS` | empty | IP addresses or CIDR ranges, separated by spaces or commas, that may be fetched although they are not public, such as an intranet server. |
| `PS_REMOTE_FETCH_CA` | unset | PEM file with extra certificate authorities to trust, in addition to the built-in public ones. |

The Compose files pass all of these through except `PS_REMOTE_FETCH_CA`, which needs a file mounted into the container.

- **Who may use it.** Visitors must sign in with the site key, join a room and use HTTPS. If a proxy terminates HTTPS and connects to Nginx over HTTP, set `PS_TRUSTED_PROXIES` and have the proxy overwrite `X-Forwarded-Proto` with the original scheme. See [Behind a reverse proxy](#behind-a-reverse-proxy).
- **Where it connects.** Only `https://` addresses. The relay resolves the name and refuses it if any address is loopback, private, link-local, shared, multicast, documentation or otherwise reserved, unless it is in `PS_REMOTE_FETCH_ALLOW_NETWORKS`. It then connects to the checked address and verifies the certificate for the name. Up to five redirects are followed, each checked the same way.
- **What the website sees.** The server's IP and a GET request with only `Host`, `User-Agent: private-square`, `Accept` and `Accept-Encoding`. No cookies, credentials, referrer or forwarding headers are sent.
- **Limits.** Connecting may take 10 seconds and the response headers 30 seconds. A website that sends nothing for 30 seconds, or a tab that reads nothing for 60 seconds, ends the download. Leaving the room or signing out ends it within a few seconds.
- **Memory.** Each running download holds at most about 4 MiB: two records read ahead, the last record kept for a repeated read, and the record being filled. The defaults add at most about 32 MiB to the relay.
- **Logs.** Addresses, keys and file contents are never logged or put into error messages.

## Run the relay without Nginx

The `standalone` target is available for testing direct HTTPS. Run both commands from the repository root.

```sh
docker build -f docker/Dockerfile --target standalone -t private-square:standalone .
docker run -d -p 8787:8787 -v /path/to/tls:/tls:ro \
  -e PS_BIND=0.0.0.0 -e PS_TLS_CERT=/tls/fullchain.pem -e PS_TLS_KEY=/tls/privkey.pem \
  -e PS_SITE_KEY private-square:standalone
```

The relay runs as user 10001 in the container and must be able to read both files. Inside a container the relay must listen on all interfaces, so it needs either the TLS files or `PS_INTERNAL_HTTP=1`.

### Behind your own proxy

Run the relay with `PS_INTERNAL_HTTP=1` and keep it reachable only from the proxy. The proxy must overwrite `X-Real-IP` with the client address and `X-Private-Square-HTTPS` with `1` for HTTPS or `0` for HTTP.

Follow [the Nginx configuration](../docker/nginx.conf). Disable buffering for `/api/`, allow request bodies just over 1 MiB, set a response timeout above 25 seconds and enable WebSocket upgrades for `/api/rooms/{id}/socket`.
