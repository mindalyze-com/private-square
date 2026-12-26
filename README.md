# private-square

<p align="center">
  <a href="https://private-square.diamondtrash.com/"><img src="docs/live-demo.svg" width="380" alt="Try the live demo on Diamondtrash"></a><br>
  <strong>For testing only</strong> · Text chat · No file sharing<br>
  Each room is limited to <strong>3 people</strong>, <strong>30 messages</strong> and <strong>15 minutes</strong>.
</p>

private-square is an end-to-end encrypted chat room for messages and files. You run it on your own server. People join in a browser with a room ID and a shared secret. Nobody needs an account or an app.

> **For authorized security operations only.** This technical demo may allow encrypted content to pass through corporate proxies without inspection. Read the [disclaimer](client/DISCLAIMER.md) before deploying or using it.

![A conversation on a laptop and a phone, with a pasted screenshot, a log file and a title slide](docs/screenshots/evergreen/overview.webp)

## Privacy and encryption

### 🔒 What the server cannot read

Room content has **three layers of encryption**. Your browser encrypts **messages, display names, filenames and file contents** twice before sending them, with two different ciphers and separate keys made from the room secret. HTTPS then protects the connection. Only the recipient's browser can undo the two browser layers. The server never receives the secret or the keys.

**Even if a network proxy decrypts HTTPS for inspection, your messages and shared files stay encrypted.** You trust the site to deliver the app unchanged.

There is no forward secrecy. A leaked room secret can unlock recorded traffic. Display names do not prove identity. Confirm who is present before sharing sensitive material.

**Room links are reusable by default.** If you sign in with the site key, the link includes it and gives the recipient full site access. Turn off [Reusable link](docs/user-guide.md#reusable-room-links) to send a single-use guest pass. Site operators can set [`PS_ROOM_INVITES_ONLY=1`](docs/operations.md#site-access) to limit guests to one room and keep the site key out of invites.

### 👁 What the server can see

The server sees **IP addresses, room and member IDs, the room's default theme, transfer times and sizes**. Logs may record IP addresses, visits and sign-in attempts. The server keeps no permanent chat history or shared files.

If you confirm a [remote download](docs/user-guide.md#download-a-file-through-the-server), the server fetches a file from a website. It can read the URL, any tokens in it and the file during transfer. [More about privacy](docs/user-guide.md#privacy-in-brief).

## How it works

- **Triple encryption.** In every connection mode, browsers encrypt with [XChaCha20-Poly1305 and then AES-256-GCM](docs/architecture.md#three-layers-of-encryption), using keys from Argon2id. HTTPS is the third layer.
- **Rooms live in memory.** A room ends when the last person leaves. You see messages from the moment you join.
- **Files of any size.** A file goes from the sender's browser through the server to the recipient, without being stored on the way. The recipient's browser checks its SHA-256 checksum. Large downloads can resume after a reload.
- **Fast.** In local tests, a 1 GiB file reached two people in about 11 seconds, and messages arrived in about 40 ms. See [Performance](tests/verification.md#performance).
- **File sharing.** Paste a screenshot, drop files, or pick them with **+**. Images show in the conversation, and text files such as logs open in the page.
- **Connection options.** It uses a WebSocket and falls back to HTTPS requests. You can also choose PNG images for room traffic.
- **Remote downloads.** These are on by default for signed-in visitors over HTTPS. Operators can disable them with `PS_REMOTE_FETCH=0`.
- **Small to run.** One Docker container with Nginx and a Rust relay. It runs on a NAS. An optional site key decides who may use the site.

## Example security exercises

- Show which parts of a test conversation the server can see.
- Share sample logs and screenshots during an incident response drill.
- Check how an approved test network handles encrypted file transfers using dummy data.

## Screenshots

| Conversation | Room access | Image viewer | Phone |
|:---:|:---:|:---:|:---:|
| [<img src="docs/screenshots/evergreen/conversation.webp" height="140" alt="Conversation with a dashboard screenshot, a log file, a PDF and a title slide">](docs/screenshots.md#a-conversation) | [<img src="docs/screenshots/evergreen/room-access.webp" height="140" alt="Room access form">](docs/screenshots.md#enter-a-room) | [<img src="docs/screenshots/evergreen/image-viewer.webp" height="140" alt="A pasted screenshot opened full screen">](docs/screenshots.md#images-and-text-files) | [<img src="docs/screenshots/evergreen/phone-download.webp" height="140" alt="A download on a phone">](docs/screenshots.md#on-a-phone) |

More in the [screenshot gallery](docs/screenshots.md).

## Fancy a different look?

Evergreen Light is the default. Pick Evergreen Dark or another theme with the palette button. Your choice stays on this device.

![The same conversation on a phone in Evergreen Light, Evergreen Dark, Neon Grid, Amber 84 and Case File](docs/screenshots/themes.webp)

| Evergreen Dark | Neon Grid | Amber 84 | Case File |
|:---:|:---:|:---:|:---:|
| [<img src="docs/screenshots/evergreen-dark/window.webp" height="150" alt="The conversation in Evergreen Dark">](docs/themes.md#evergreen-dark) | [<img src="docs/screenshots/neon-grid/window.webp" height="150" alt="The conversation in Neon Grid">](docs/themes.md#neon-grid) | [<img src="docs/screenshots/amber-84/window.webp" height="150" alt="The conversation in Amber 84">](docs/themes.md#amber-84) | [<img src="docs/screenshots/case-file/window.webp" height="150" alt="The conversation in Case File">](docs/themes.md#case-file) |

Every screen in every theme is on the [Themes](docs/themes.md) page.

## Quick start

Use Docker Compose from the repository root to build and run Nginx, the browser app, and the Rust relay in one container.

```sh
docker compose -f docker/compose.yaml up -d --build
```

Open `https://127.0.0.1:8443`, choose **Start room**, and invite someone. To enter an existing room, open its invite or choose **Join a room**. The site uses a self-signed test certificate until you [supply your own](docs/operations.md#certificates). Port `8080` serves the same app over HTTP for local use or [behind your own TLS proxy](docs/operations.md#behind-a-reverse-proxy).

To stop it:

```sh
docker compose -f docker/compose.yaml down
```

To run the published image from Docker Hub without building, see [Run on a NAS](docs/operations.md#run-on-a-nas). Check [Docker configuration](docs/config.md) for ports, site access, limits and defaults.

## Documentation

| Page | What it covers |
|---|---|
| [User guide](docs/user-guide.md) | Signing in, rooms, invites, chat, files, limits and privacy |
| [Release notes](docs/release-notes.md) | Changes and upgrade settings |
| [Themes](docs/themes.md) | The four looks in pictures, and the site default |
| [Screenshots](docs/screenshots.md) | The app on a desktop and a phone, and how to take the screenshots again |
| [Docker configuration](docs/config.md) | Each setting, its default, accepted values and where to set it |
| [Installation and operation](docs/operations.md) | Docker Compose, ports, certificates, site key, relay settings, capacity and memory |
| [Architecture](docs/architecture.md) | Components, protocol, live delivery, file transfer, encryption and trust |
| [Development and tests](docs/development.md) | Repository layout, build, test suites, screenshots, how themes work, benchmark |
| [Verification results](tests/verification.md) | Recorded test runs with timings and memory use |
