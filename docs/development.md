# Development and tests

## Repository layout

| Path | Contents |
|---|---|
| `client/` | Vue and TypeScript browser app. The build runs `vue-tsc` before Vite. |
| `crypto/` | Rust source and tests for the browser’s key expansion and inner encryption layer. |
| `server/` | Rust relay. `src/relay.rs` holds the room core, `src/wire/` the Raw and PNG transports, `tests/` the Rust tests. |
| `docker/` | Dockerfile with all build stages, Compose file, Nginx configuration. |
| `scripts/` | Build, publish, test, screenshot and benchmark scripts. |
| `tests/` | Playwright browser tests and the [verification results](../tests/verification.md). |
| `docs/` | These guides and the [screenshots](screenshots.md). |

How the parts work together is described in [Architecture](architecture.md).

## Requirements

- **Docker.** All compilation runs in Docker build stages, including the Rust toolchain. The host needs no Rust toolchain.
- **For browser tests and the benchmark:** Node 24 or later, npm, Bash, OpenSSL, and Google Chrome or another Chrome executable named in `CHROME_BIN`.

## Build

```sh
./scripts/build.sh
```

This builds the `private-square:local` image with Nginx, the browser app, and the Rust relay. It exports the Linux relay binary, the app files and the license notices to `build/dist`.

Bind local test servers to the host's LAN IP by default. Export `LAN_IP` and `PS_SITE_KEY` first.

```sh
docker run --rm --read-only --tmpfs /tmp -p "${LAN_IP:?}:8443:8443" \
  -e "PS_TLS_IP=$LAN_IP" -e PS_SITE_KEY private-square:local
```

Open `https://<LAN_IP>:8443`. See [Installation and operation](operations.md) for certificates and deployment settings.

### Browser cryptography

The `crypto-build` stage builds [our Rust module](../crypto/src/lib.rs) from source for the browser. It runs Rustfmt, Clippy and native unit tests, then compiles a release build with `cargo build --release --target wasm32-unknown-unknown --locked`. The host needs only Docker. The build uses the Rust toolchain pinned in the Dockerfile and the dependencies in [crypto/Cargo.lock](../crypto/Cargo.lock).

The module uses RustCrypto’s [BLAKE2b](https://docs.rs/blake2/0.10.6/blake2/) and [XChaCha20-Poly1305](https://docs.rs/chacha20poly1305/0.10.1/chacha20poly1305/). It imports no browser functions. [hash-wasm](https://github.com/Daninet/hash-wasm) still supplies Argon2id in the derivation worker and SHA-256 for file checksums. The relay builds separately.

Docker embeds the compiled module as Base64 in a generated TypeScript file. Vite includes it in the app and in the upload and download workers. Their production script hashes cover those bytes. The browser needs no separate Wasm request. Keep the source and lockfile in Git. Rebuild the generated file for local work outside Docker after changing the Rust code.

```sh
docker build -f docker/Dockerfile --target crypto-dist --output type=local,dest=client/generated .
```

The regular Docker build handles that step automatically. To check the module and client together, run

```sh
docker build -f docker/Dockerfile --target client-check --output type=cacheonly --progress=plain .
```

Three tests cover the [room protocol](architecture.md#encryption-and-keys) at different levels.

- [Rust tests](../crypto/src/tests.rs) compare key expansion with Python’s keyed BLAKE2b and the inner ciphertext with native libsodium. They exercise the buffer layout, input limits, empty and full chunks, and altered keys, nonces, positions, ciphertext and tags.
- [Client tests](../tests/client-unit.mjs) load the compiled Wasm. They check a complete two-layer message against fixed bytes, both authentication tags, fresh nonces, concurrent rooms, saved access and the data passed to Web Crypto.
- [Browser tests](../tests/self-check.mjs) check a fixed proof through the actual Argon2id worker. They also change a script and an encryption result to check that the warnings leave the page usable.

### Version and build time

The app shows its version, commit and build time below the room access and sign-in forms and in **Room settings → App info**. The version comes from `client/package.json`. The build, publish and test scripts pass the commit and the build time in UTC to Docker as `PS_COMMIT` and `PS_BUILD_TIME`, which `scripts/build-info.sh` sets unless they are already set. A commit ending in `-dirty` was built with uncommitted changes. A plain `docker compose up --build` shows no commit, and its build time is when the app files were last built. To show both with Compose, run this from the repository root first:

```sh
root=$PWD; source scripts/build-info.sh
```

The Docker build writes these values into `index.html` and saves the commit and build time in `private-square-build-info`. Keep this file beside the exported relay binary to include both fields in the startup banner.

## Publish the image

```sh
./scripts/push-image.sh
```

This builds the same app image for Linux amd64 and arm64 and pushes it to Docker Hub as `wauwau0977/private-square`, tagged with the commit's 12-character hash and `latest`. It uses the registry login that `docker login` stored and refuses to run with uncommitted changes. The first run creates a BuildKit container builder named `private-square-builder`; the amd64 Rust build runs under emulation on an Apple silicon Mac and takes longer.

## Tests

```sh
./scripts/test.sh                         # Unit tests, then Playwright against the standalone relay container
./scripts/test-docker.sh                  # Playwright and simultaneous 1 GiB downloads in each transport through Nginx
PS_TEST_HUGE=1 ./scripts/test-docker.sh   # Also two simultaneous 4.5 GiB downloads (about 25 GiB of scratch space)
```

**`scripts/test.sh`** runs Rust formatting, Clippy, relay tests, client lint, TypeScript, and the Node unit checks. It starts the standalone image with a temporary certificate and runs Playwright over direct HTTPS. Besides `tests/browser.mjs`, `tests/room-transport.mjs` and `tests/save-picker.mjs`, it runs:

- **`tests/self-check.mjs`** checks the production script hashes and simulates changed scripts, an extra script, missing hashes and a wrong encryption result. It checks that the warning leaves sign-in and chat usable.
- **`tests/saved-rooms.mjs`** restarts Chrome with the same temporary profile. It checks the saved list with and without persistent site sign-in, private labels, joining, reopening, older records and forgetting access across tabs.
- **`tests/resilience.mjs`**: one room with WebSocket, Raw HTTP and PNG participants; Automatic mode falling back to Raw HTTP when WebSockets are blocked and recovering; and downloads that survive a damaged chunk, a network outage, an expired session, a rejoining sender and reloads of the receiver and the sender.
- **`tests/delivery.mjs`**: messages and offers whose request is delayed, rejected or loses its answer. A message held while its room closed and opened again arrives readable; leaving a room ends a send that waited for a membership; an offer whose answer was lost stays downloadable and shows once; a chunk window of one is respected; file chunks are encrypted in a worker that ends with the last offer; a verified text file is saved after its sender left; leaving stops the checksum of a shared file; day-old share records are removed on load; signing out of the site takes the tab out of the room for the others at once; and the relay gets a different tab credential in every room.
- **`tests/shared-connections.mjs`**: file transfers between tabs that share a browser's connections to the site, in PNG, Raw HTTP, WebSocket and Automatic mode, over HTTP/1.1 and HTTP/2. Over HTTP/1.1 a browser opens at most six connections to a site for all its tabs, and chunk reads wait at the relay for the sender. It runs a sender and a recipient in one browser for every mode and protocol, a sender and two, three and four recipients downloading at once over HTTP/1.1, and a sender in another browser over HTTP/1.1. With four and five room tabs, parked polls would fill the browser's six connections, so these cases cover the limit of two parked polls per browser. Every download is compared byte for byte and must finish well within the relay's 25-second chunk wait. It also counts the chunk reads open at once: at most two while the sender shares the recipients' HTTP/1.1 connections, the full window otherwise. `scripts/test-docker.sh` runs it through nginx as well, over HTTPS and plain HTTP.
- **`tests/attachments.mjs`**: a pasted screenshot, dropped files and several picked files wait in the composer until sent. It checks that text pasted with a picture of itself stays text, a removed file is not shared, the image preview arrives in the offer within 12 KiB, the caption follows the image, the original opens at full size through the chunks with its checksum verified, and saving it needs no second download.
- **`tests/remote-fetch.mjs`**: `/remote-fetch` against an HTTPS website that the test serves on the host, which the relay reaches as `host.docker.internal` and trusts through a disposable certificate authority. It checks that nothing is requested before consent, that one confirmation makes one website request without cookies or credentials, that another member can neither see nor read the download, byte-exact files in each connection mode, damaged, reordered, truncated and oversized downloads, cleanup after cancel, leaving, signing out, a reload and a lost connection, blocked destinations and redirects, the save dialog, the confirmation on a phone, and that the relay log holds no fetched address.
- **`tests/invite-links.mjs`** checks the invite panel, single-use passes and reusable room links. It covers a restored sign-in, reopening an empty room from a fresh browser, pasting a link, rejecting another site and omitting the secret. It also checks revealing, enlarging, hiding and scanning a QR code with a fake camera.
- **`tests/gui.mjs`**: every screen on a phone and a tablet with touch and on a wide desktop. It fails on sideways scrolling and on controls smaller than 32 CSS pixels on touch screens, and drives sign-in, room creation, messages and a download by touch. Set `PS_THEME` to test a specific theme and `PS_GUI_SHOTS` to an absolute directory to save screenshots.
- **`tests/themes.mjs`**: theme selection by touch and keyboard, the invite QR code and **Show larger** button in desktop, narrow and short layouts, saved choices, form warnings, and fallback when styles fail to load. To check another engine, install Playwright's Firefox or WebKit and run the script with `PS_BROWSER=firefox` or `PS_BROWSER=webkit`.

**`scripts/test-docker.sh`** runs against the Compose deployment through Nginx and needs several GiB of scratch space. It checks:

- HTTP, HTTPS with generated and supplied certificates, and client IP handling with trusted and untrusted forwarding headers,
- default logging, request filtering, and log persistence across container replacement,
- chat, room access, transfers, interruptions and integrity failures,
- one file shared by four independent Chrome processes, with two recipients and one observer. The saved files are compared with an independent SHA-256, and container memory and restarts are checked.
- a relay restart, and a site without a key.

It also reports the PNG-to-Raw elapsed time ratio for the same workload, including file verification. On a performance test host, set `PS_TEST_MAX_PNG_RATIO=1.20` to fail the run if PNG takes more than 20% longer.

**`tests/room-transport.mjs`** runs in both scripts. It opens Raw HTTP, PNG and WebSocket rooms together, checks that WebSocket frames carry no plaintext, checks invite and manual joins, tests reconnects, validates PNG bodies with the browser's image decoder, and compares downloaded files byte for byte. In every mode it also sends a 60 KB log as a message and checks that it arrives whole and folds to five lines with **Show more**. In Raw HTTP it checks the 64 KB limit in the composer, that a longer paste is attached as a text file, and that text files open in the conversation.

**`tests/room-invites.mjs`** checks a site with `PS_ROOM_INVITES_ONLY=1`. It verifies single-use passes, revocation, room restrictions, chat and file transfer in independent browser contexts. The test submits valid credentials for another room and expects the relay to deny access.

**`tests/log-retention.sh`** checks the combined image with synthetic logs on an empty temporary volume. Run it with `docker run --rm -i --network none --read-only --tmpfs /tmp --tmpfs /var/log/private-square --entrypoint sh IMAGE < tests/log-retention.sh`. Replace `IMAGE` with the local tag.

**`tests/demo.mjs`** runs at the end of `scripts/test.sh` on an open demo relay with a one-minute room lifetime. It checks transport limits, desktop and phone admission, the final message, reconnect and expiry, reopening through the original link and joining while room creation is limited.

To run one part alone:

```sh
docker build -f docker/Dockerfile --target relay-check --output type=cacheonly --progress=plain .
node --test tests/room-transport-unit.mjs
```

## Screenshots

```sh
./scripts/screenshots.sh
```

This takes the screenshots in `docs/screenshots` with `tests/screenshots.mjs`: a demo room with three people, messages, files and a download. It plays the demo once in every theme and writes WebP files to one folder per theme. See [Screenshots](screenshots.md#take-the-screenshots-again).

Every screenshot is WebP, also the ones tests save for debugging. Save them with `saveScreenshot` from `tests/webp.mjs`.

## Themes

A theme changes only the look. The person's choice and the site default are described in [Themes](themes.md).

| File | Purpose |
|---|---|
| `client/src/tokens.css` | Evergreen Light's colours and fonts as CSS variables. |
| `client/src/style.css` | The layout. It uses only the variables, never colour values. |
| `client/src/themes/defaults.css` | Works out detail colours from a theme's main colours, so a theme sets only what it needs. |
| `client/src/themes/registry.ts` | The list of themes: ID, name, short description and swatch colours. |
| `client/src/themes/theme.ts` | Loads the saved theme before the app starts and saves a new choice. |
| `client/src/themes/<id>/` | One folder per theme, except Evergreen Light. `<id>.css` imports `theme.css` and any extra fonts. |
| `client/src/ThemePicker.vue` | The theme button and menu. |

The CSS cascade layers are `tokens, base, theme-defaults, theme`. Theme rules sit in the last layer, so they win over the layout without `!important`. A theme's CSS and fonts load only when someone picks it. The fonts are part of the app, because the site's content security policy allows fonts only from the site itself.

### Add a theme

1. Add an entry to `client/src/themes/registry.ts`. The first swatch colour is the page background, shown while the theme loads.
2. Create `client/src/themes/<id>/theme.css`. Everything goes inside one block:

   ```css
   @layer theme {
     :root[data-theme='<id>'] {
       --bg: #101010;
       --text: #f0f0f0;
       & .bubble { border-radius: 0; }
     }
   }
   ```

   `node --test tests/client-unit.mjs` fails if a rule sits outside this block, so themes cannot change each other.
3. Create `client/src/themes/<id>/<id>.css`. Import any extra fonts from `@fontsource`, then `./theme.css`. Use `?url` when importing this file in the registry.
4. Run `./scripts/screenshots.sh`. It finds the new theme in the app's theme menu and takes every screenshot in it. Look at each one, on a desktop and a phone.
5. Add a section for the theme to [Themes](themes.md).

Rules for every theme:

- Keep it calm. No moving effects, flicker, scanlines, boot text or made-up data.
- Do not hide controls or add words with CSS.
- Text reaches a contrast of 4.5:1 against its background.
- The QR code stays dark on light, and people's images are not tinted.
- Buttons stay at least 40 pixels tall on a phone.

## Benchmark

```sh
./scripts/perf.sh
```

The script starts the Compose deployment and measures, for the Raw HTTP, PNG and WebSocket connection modes, between two Chrome processes:

- the time until a message shows on the sender's and on the other participant's screen,
- the time from the click on Download until the first chunk has arrived, and until the progress bar moves,
- the transfer time and throughput of a 256 MiB file.

It first runs with Chrome's network emulation, which adds delay per request. Then `tc netem` delays Nginx's real traffic, which also exercises HTTP/2 flow control. Results are appended to `build/perf/results.jsonl`.

## Script settings

| Setting | Default | Meaning |
|---|---|---|
| `BUILD_DIR` | `build/` | Scratch directory for build output, test fixtures and browser profiles. |
| `PS_IMAGE` | `private-square:local` in `build.sh`, a temporary tag in `test.sh` and `screenshots.sh` | Tag for the built image. Set it to keep the test or screenshot image after the run. |
| `PS_COMMIT`, `PS_BUILD_TIME` | current commit, current UTC time | Commit and build time the app shows. See [Version and build time](#version-and-build-time). |
| `npm_config_cache` | npm's default | Set it to place host npm downloads in the scratch directory too. |
| `CHROME_BIN` | installed Google Chrome | Chrome executable for the browser tests. |
| `PS_SHOTS` | `docs/screenshots` | Output directory of `screenshots.sh`. Give an absolute path. |
| `PS_THEMES` | all themes | Comma-separated theme IDs `screenshots.sh` takes, such as `amber-84,case-file`. |
| `PS_TEST_HUGE` | unset | `1` adds the 4.5 GiB transfer to `test-docker.sh`. |
| `PS_TEST_MAX_PNG_RATIO` | unset | Highest accepted PNG-to-Raw time ratio in `test-docker.sh`. |
| `PS_BASELINE_IMAGE` | unset | Standalone image from before protocol negotiation, with its commit set in the web build. Checks that incompatible clients and relays request a reload. |
| `PS_PERF_SIZE` | `256` | Benchmark file size in MiB. |
| `PS_PERF_TRANSPORTS` | `raw,png,websocket` | Connection modes the benchmark measures. |
| `PS_PERF_CONDITIONS` | `0/0,40/0,100/0` | Chrome emulation as pairs of round-trip time in ms and bandwidth cap in Mbit/s. `0` means no cap. |
| `PS_PERF_NETEM` | `40 100` | Real delays in ms that `tc netem` applies one after another. |
| `PS_IMAGE_REPO` | `docker.io/wauwau0977/private-square` | Registry repository `push-image.sh` pushes to. |
| `PS_IMAGE_TAG` | commit hash | Tag `push-image.sh` gives the image besides `latest`. |
| `PS_PUSH_LATEST` | `1` | `0` skips the `latest` tag. |
| `PS_PLATFORMS` | `linux/amd64,linux/arm64` | Platforms `push-image.sh` builds. |
| `PS_BUILDER` | `private-square-builder` | Buildx builder `push-image.sh` uses or creates. |
| `PS_ALLOW_DIRTY` | unset | `1` lets `push-image.sh` run with uncommitted changes. |

For the optional mixed-version check, set `PS_BASELINE_REF` to a local revision from before protocol negotiation. The test reads the expected commit from that build.

```sh
baseline=$(git rev-parse --verify --short=12 "${PS_BASELINE_REF:?}^{commit}")
git archive "$baseline" | docker build -f docker/Dockerfile --target standalone --build-arg PS_COMMIT="$baseline" -t private-square:baseline -
PS_BASELINE_IMAGE=private-square:baseline ./scripts/test.sh
```
