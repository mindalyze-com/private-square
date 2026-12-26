# Architecture

private-square has three parts: a browser app that does all encryption, an Nginx front end, and a Rust relay that passes ciphertext between the people in a room.

```mermaid
flowchart LR
  subgraph PA["Browser of participant A"]
    direction TB
    UA["Vue app"] --- CA["WebAssembly, Web Crypto and workers<br>keys, encryption, hashing"]
  end
  subgraph PB["Browser of participant B"]
    direction TB
    UB["Vue app"] --- CB["WebAssembly, Web Crypto and workers<br>keys, encryption, hashing"]
  end
  subgraph H["Docker container"]
    direction TB
    N["Nginx<br>TLS, browser app, /api proxy"] <-->|"HTTP, loopback port 8787"| R["Rust relay<br>site access, rooms in memory"]
  end
  W["Website<br>remote downloads only"]
  PA <-->|"ciphertext over HTTP or HTTPS<br>Raw, PNG or WebSocket"| H
  PB <-->|"ciphertext over HTTP or HTTPS<br>Raw, PNG or WebSocket"| H
  H -->|"HTTPS GET"| W
```

Four rules shape the design:

1. **Browsers encrypt room content.** The relay handles connection and routing metadata. A confirmed [remote download](#remote-downloads) also gives it the URL and file while the download runs.
2. **Rooms live in memory.** The relay keeps no persistent chat history or shared file. A file stays in the sender's browser, and the relay passes on chunks as recipients ask for them.
3. **Plain HTTPS requests.** Browsers use Fetch with a WebSocket or long polling.
4. **Everything is bounded.** Event buffers, chunk memory, connections and counts have limits. See [Capacity and memory](operations.md#capacity-and-memory).

## Code map

| Where | What |
|---|---|
| `client/src/SiteGate.vue` | Site sign-in and invite links. Loads the room app. |
| `client/src/invite.ts`, `InviteLink.vue` | Single-use and reusable room links, site passes and QR codes. |
| `client/src/QrCode.vue`, `QrScanner.vue` | Draws a QR code (uqr) and reads one with the camera (BarcodeDetector, or jsQR loaded when needed). |
| `client/src/secret-words.ts` | Seven- and twelve-word room secrets. |
| `client/src/App.vue` and components | Room screen and conversation. |
| `client/src/room.ts` | One room session: join, connection modes, WebSocket or poll loop, reconnect, sending. |
| `client/src/outbox.ts` | Room send queue and attachment bundle progress. |
| `client/src/transport.ts`, `png.ts`, `socket.ts` | Raw, PNG and WebSocket encoding. |
| `client/src/files.ts`, `*.worker.ts` | File offers, chunk supply, downloads, retries. Workers derive keys, hash, encrypt, decrypt and write. |
| `client/src/remote-fetch.ts`, `RemoteFetchSheet.vue` | The `/remote-fetch` command, its confirmation, and reading and verifying the records. |
| `client/src/peer.ts`, `resume.ts` | The tab's identity, and unfinished transfers kept for a reload. |
| `client/src/connections.ts` | Web Locks that share a browser's six HTTP/1.1 connections between its room tabs. |
| `client/src/remembered-rooms.ts`, `secret-strength.ts` | Saved room keys in IndexedDB, and custom secret checks. |
| `client/src/BuildInfo.vue` | The version, commit and build time that the Docker build writes into `index.html`. |
| `crypto/src/lib.rs`, `client/src/room-wasm.ts` | RustCrypto compiled to WebAssembly and the browser interface to it. |
| `client/src/crypto.ts`, `encryption.ts` | Room keys, the two browser encryption layers and the fixed test vector. |
| `client/src/self-check.ts`, `CheckWarning.vue` | Tests encryption, checks scripts and shows warnings. |
| `server/src/server.rs`, `http.rs` | Settings, listener, optional direct HTTPS, routing, security headers. |
| `server/src/site.rs` | Site key, single-use passes and sign-ins. |
| `server/src/wire/` | Turns Raw, PNG and WebSocket requests into the same room commands and encodes each reply in the request's format. |
| `server/src/relay.rs` | The room core: members, event buffers, long polls, chunk exchange, limits. It knows nothing about HTTP. |
| `server/src/fetch.rs` | Remote downloads: destination checks, the outgoing HTTPS request, sealed records, limits. |
| `docker/` | Images, Compose file, Nginx configuration. |

All browser code, fonts and cryptography libraries come from the site itself. In the relay, each room has its own lock, and an index maps room IDs and session tokens to rooms. The cost of a request therefore does not grow with the number of rooms.

How the main browser modules depend on each other:

```mermaid
flowchart TB
  G["SiteGate.vue<br>site sign-in, invite links"] --> APP["App.vue and components<br>room screen, conversation"]
  APP --> RM["room.ts<br>join, live delivery, reconnect"]
  RM --> FL["files.ts<br>offers, chunks, downloads"]
  RM --> RF["remote-fetch.ts<br>remote downloads"]
  RM --> CR["crypto.ts<br>keys, message envelopes"]
  CR --> EC["encryption.ts<br>two encryption layers"]
  EC --> WC["room-wasm.ts<br>RustCrypto in WebAssembly"]
  RM --> TR["transport.ts, png.ts, socket.ts<br>Raw, PNG, WebSocket"]
  FL --> TR
  RF --> TR
  FL --> WK["Workers<br>derive, hash, decrypt, write"]
  CR --> WK
  TR -->|"/api"| API["Nginx and relay"]
```

How a request moves through the relay:

```mermaid
flowchart TB
  IN["Request from Nginx"] --> H["http.rs<br>routing, security headers"]
  H --> S["site.rs<br>site key, sign-ins"]
  H --> W["wire/<br>Raw, PNG and WebSocket to room commands"]
  W --> RL["relay.rs<br>rooms, events, long polls, chunks, limits"]
  W --> F["fetch.rs<br>remote downloads"]
  S --> RL
  F -->|"HTTPS GET"| WEB["Website"]
```

## Site key length

**Design decision.** The operator chooses the length of `PS_SITE_KEY`. The relay enforces no minimum length or strength score. This keeps upgrades compatible with existing site keys. Any valid nonempty key requires sign-in. Only an empty or unset key opens the site.

The [site key format](operations.md#site-access) limits input to 1024 printable ASCII characters with spaces only inside the key. Room secrets protect encrypted content and have [separate rules](#encryption-and-keys).

## Joining a room

1. The browser derives the room keys from the secret and the room ID. See [Encryption and keys](#encryption-and-keys).
2. Start sends `create`. Join sends `join`, which returns 404 for a closed room, 410 for a recent lifetime expiry and 403 for an incorrect secret. **Open it again** sends `create` with the previous credentials. It tries `join` once if another tab took the ID. A reconnecting tab uses `open` to return or recreate an untimed room. For timed rooms, both `join` and the legacy `open` route only admit people to a live room.
3. The browser sends the selected transport, proof and a room-specific credential for the tab. The relay derives the participant ID from this credential and a random room salt. A new membership of the same tab replaces the previous membership. The admission reply includes the session token, participant ID and negotiated limits.

When a request creates a room, the relay keeps the optional `X-Room-Theme` ID in memory for that room and returns it as `theme` on admission. This gives links, QR codes and manual joins the same default. A browser uses it only when it has no personal theme choice.

Room admission requires `X-Room-Protocol: 2`. The relay returns HTTP 426 for older or missing versions. The client also checks the reply before sending room data. There is no fallback to single-layer encryption. `X-Room-Capabilities` declares support for file audiences, receipts and profiles. The reply confirms the features, the 64 KiB text limit and the retry window. The relay skips unsupported events while advancing the client's cursor. Version-aware pages check the served build on reconnect and while visible.

Site sessions and room admissions include the effective [room policy](operations.md#demo-preset-and-room-policy). For timed rooms, admission also includes the remaining lifetime. For rooms with a message cap, admission and event batches include the number of messages still available.

An open site limits room creation by client address. The bundled Nginx supplies that address to the relay.

## Room invite defaults

Room links are reusable by default. Both links and QR codes include the room ID and the room secret when available. Only someone signed in with the site key can share it or issue a pass. Open sites and guest sessions omit both site credentials. A browser with only remembered room access cannot share the secret. Reopening the panel restores the defaults.

**Reusable link** includes the actual site key in `#room=…&site-key=…&secret=…`. The browser removes the fragment and uses the normal `/api/access/password` sign-in if needed. A link with both credentials uses only the pass. The app ignores a site key without a room. The room secret stays in the browser.

Turning off **Reusable link** switches to a single-use pass. QR codes start with this option. Both use `#room=…&invite=…&secret=…`. The browser sends only the pass to `/api/access/redeem` when a sign-in is needed.

A key-authenticated session can request a 256-bit random pass at `/api/access/pass` and revoke its outstanding passes at `/api/access/revoke`. The relay keeps each pass hash, issuer and expiry in memory for at most 15 minutes. It checks the issuer, consumes the pass and creates the guest session under one lock. Guest sessions expire after 12 hours and cannot issue passes or use remote fetch.

The page keeps the site key used for sign-in in memory until sign-out, session reset or reload. A page that restored a cookie asks for the key again. It checks the entry at `/api/access/check-key` under the same failed sign-in limits. This route requires a site key session and returns no key or new session. Reusable links need no server records and survive relay restarts.

## Live delivery

A participant with a WebSocket receives every change as a pushed batch, and sends its commands on the same connection. Otherwise it keeps one long poll open. It names the last event seen and waits up to 20 seconds. The relay answers at once when something changes. A new poll from the same participant wakes its parked one.

- **Fallback.** In Automatic mode a WebSocket that does not open within five seconds, or drops three times within a minute, is replaced by long polling. The browser tries the WebSocket again after 10, 20, 40 and then every 60 seconds. After repeated poll failures the browser switches to one-second polling and returns to long polling after three successful short polls.
- **Event buffer.** A room keeps at most 128 events, 2 MiB, and two minutes of events. A poll or WebSocket batch carries up to 24 events and 256 KiB, and always at least one event. A participant who falls further behind is told about the gap.
- **Sessions.** A disconnected tab has 90 seconds to resume its session. After expiry it can rejoin a surviving room and replay buffered text. The relay signs the original join position for that tab with an in-memory room key. The tab holds this ticket and its last delivery position in memory. File events still follow the membership and audience rules. Requests that fail with an ended session wait for the rejoin and are sent again. Closing or leaving a tab asks for immediate removal.
- **Missed texts.** The relay counts each accepted text once. With the `text-replay` capability, admission and delivery replies include the cumulative count at their cursor. The tab subtracts the texts in a replay batch and the count it had already processed to find how many expired. This measures missed deliveries, including a sender's own text if its echo expired before the tab received it. Recreating the room starts a new count and invalidates its tickets.
- **Lifetime.** A room is removed when its last member leaves or expires, or when it reaches its deadline. A relay restart ends all rooms. Tabs can reopen untimed rooms when they reconnect.

## File transfer

The relay never holds a whole file. Recipients ask for chunks, and the relay asks the sender for exactly those chunks.

```mermaid
sequenceDiagram
  participant S as Sender
  participant R as Relay
  participant D as Recipient
  S->>R: offer (encrypted name, size, image preview)
  R-->>D: offer, in poll
  D->>R: request chunk n
  R-->>S: demand for chunk n, in poll
  S->>R: chunk n (encrypted)
  R-->>D: chunk n
  S->>R: checksum (encrypted SHA-256)
  R-->>D: checksum, in poll
  Note over D: decrypt, hash, compare, save
  D-->>R: sealed confirmation
  R-->>S: confirmation
```

- **Offer.** Belongs to the sender's tab and reaches the room members present at acceptance. **Share again** adds current members to that list. Each action has an operation ID. Retries return the original result and publish no new offer. The relay charges the cumulative audience and retained operations to the event budget. An offer ends with Stop sharing, Leave room, five minutes without the sender, or six hours without a chunk request.
- **Bundle.** The room outbox submits files in order, then the caption. It keeps stable IDs and retries the first unconfirmed part for up to one minute. The relay keeps versioned message acknowledgements longer than this window, even if the original event leaves the delivery buffer.
- **Receipt.** A capable recipient reports a transfer's start and result in sealed events. The relay routes them to the offer owner. The sender counts confirmations from the known audience and keeps disconnected members in the total.
- **Profile.** Chosen names are sealed for their member ID and stored on the membership. Changed rosters carry them for capable readers.
- **Sender.** Reads the file on demand in 1 MiB chunks. It uploads requested chunks in order, six at a time, and reads and encrypts the next few ahead. A worker reads and encrypts the chunks, so the page stays responsive. The worker ends with the tab's last offer.
- **Recipient.** Keeps a window of chunk requests open. The window starts at four and grows while chunks arrive within about a second, up to the relay's limit (16 by default). It shrinks when the relay or the sender pushes back. A worker decrypts, hashes and writes the chunks in order.
- **Sender in the same browser over HTTP/1.1.** A chunk request waits at the relay until the sender uploads the chunk, and over HTTP/1.1 it holds one of the six connections that a browser opens to a site for all its tabs. When the sender is another tab of the same browser, its poll and uploads need those connections too. Each room tab therefore holds a Web Lock named after its member ID, and a recipient that finds its sender's lock held, on a page loaded over HTTP/1.1, keeps at most two chunk requests open, shared by all tabs of the browser through two more locks. The long polls that room tabs park at the relay hold connections the same way, so over HTTP/1.1 at most two tabs of a browser park one at a time, through two further locks; the other tabs ask without waiting, about once a second, or every 150 ms while a file moves. HTTP/2 and HTTP/3 carry all requests on one connection, so there every tab parks its poll and keeps the full window.
- **Sharing.** Recipients that ask for the same chunk share one upload. The relay keeps a delivered chunk for 15 seconds for recipients close behind.
- **Recovery.** Each chunk request is idempotent and retried on its own after network errors, timeouts, 408, 429 and 5xx, with exponential backoff and full jitter capped at 10 seconds, at least as long as Retry-After (sent with 429 and 503). While the sender's tab has no membership the relay answers 503 and the recipient keeps waiting; it gives up only when the relay answers 404 because the offer ended. A chunk that fails decryption or has the wrong length is fetched with `chunks/{n}/fresh`, which makes the sender upload it again, up to four times. Uploads retry the same way for two minutes; the relay asks again if one never arrives.
- **Resume after reload.** Downloads into origin-private storage record progress in IndexedDB. Restoring a download or share requires the same tab, a matching keyed BLAKE2b value derived with the label `local-transfers`, and the same member ID. The browser discards older records without that binding. It checks the live offer and size before displaying local metadata. It hashes retained chunks again on resume. A returning sender can grant access to a retained file handle or select the original file again. It compares the entire file with the original checksum before serving data under the old offer.
- **Checksum.** The sender hashes the file while the transfer already runs and sends the SHA-256 after the offer. The recipient waits for it at the end if needed and keeps the download only if it matches.

How the recipient's browser saves the data is described in the [user guide](user-guide.md#share-and-download-files).

## Remote downloads

`/remote-fetch <https-url>` has the relay download a file for one tab. It is on by default for sites with a site key, and operators can disable it with `PS_REMOTE_FETCH=0`. A member signed in with the site key on HTTPS confirms the address before the relay starts.

```mermaid
sequenceDiagram
  participant B as Requesting tab
  participant R as Relay
  participant W as Website
  B->>R: PUT remote-fetch/{id}: transfer key and URL
  R->>W: GET (checked address, no cookies)
  W-->>R: headers
  R-->>B: suggested name and size
  W-->>R: body, streamed
  B->>R: GET remote-fetch/{id}/records/{n}
  R-->>B: record n, sealed with the transfer key
  B->>R: GET the last index
  R-->>B: end record: size, count, SHA-256
  Note over B: decrypt, hash, compare, save
  B->>R: DELETE remote-fetch/{id}
```

- **Commands.** Three room commands, in every transport: `PUT remote-fetch/{id}` starts with the body `base64(key) LF url`, `GET remote-fetch/{id}/records/{n}` reads, and `DELETE remote-fetch/{id}` cancels or confirms that the file was kept. The key and the address travel in the encrypted or TLS-protected body, never in a path. Records use HTTP requests even beside a WebSocket, like file chunks. None of these creates a room event, so other members see nothing.
- **Transfer.** The browser chooses a random 16-byte ID and a fresh 256-bit AES key for each attempt, independent of the room keys. The relay binds the transfer to the membership that started it: another member, even with the ID, gets 404. A repeated start with the same body from the same membership joins the running transfer, so a double submit makes one request to the website; a different one with that ID gets 409.
- **Records.** Each record carries up to 1 MiB of the file in the chunk format: a type byte, a 12-byte random nonce and AES-256-GCM ciphertext. Data records authenticate their index like file chunks. The end record has its own type and authenticates `private-square remote-fetch end` with its index; it holds the byte count, the record count and the SHA-256 of the file. A slow website gets a partial record after a second, so progress shows early. A read waits up to 20 seconds for its record; when the website sent nothing in that time the relay answers 204 without a record, and the browser asks again. A failure of the download, such as a website that stopped sending or the maximum duration, is a final answer that also ends the transfer on the relay, and the browser does not ask again. Records are read in order. The relay keeps two ahead and the last one sent, so a repeated read returns the same ciphertext and never asks the website again.
- **Verification.** The receive worker decrypts, hashes and writes the records as for a file. The browser keeps the file only after the end record matches the count, the size and its own SHA-256. A closed connection, a missing end record or a reordered record fails the download.
- **Ending.** The relay closes the website connection at the end of the body and drops the transfer when the browser confirms, cancels, stops reading for 60 seconds, leaves the room or signs out, when the download fails, and after the operator's maximum duration. Once the browser has every record verified and starts to keep the file, canceling is no longer offered, so a file is never both kept and reported as canceled.
- **What the server sees.** The address, including any token in it, the website's answers and the file contents, while the download runs. It does not log them. The website sees the server's IP. See [Remote downloads](operations.md#remote-downloads) for the destination checks and limits.

## Room transports

Each membership has its own transport, chosen by the participant's connection mode. The relay bridges participants of all transports in one room. All transports use the same 1 MiB chunks. Site access and admission use ordinary HTTPS requests.

**Raw** uses the room API directly.

**WebSocket** belongs to a Raw membership: `GET /api/rooms/{id}/socket`. Every frame is binary: a 4-byte big-endian header length, an ASCII header of newline-separated fields, and a payload. The browser starts with `hello` (token, cursor, presence, work); the relay pushes `batch` frames with the JSON of a long poll, at least every 20 seconds; commands are `call` frames (request ID, method, endpoint, control fields, encrypted body) answered by `reply` frames (request ID, status, Retry-After). A failure of the connection closes it with code 4000 plus the HTTP status, such as 4410. File chunks still use parallel HTTPS requests: they stream with progress, and a 1 MiB frame would delay the pushed batches behind it. The relay limits open WebSockets separately from connections, so they never block HTTP requests.

**PNG** sends every room command to `/api/room.png`: reads as GET, writes as POST.

- A small encrypted request header carries the operation, identifiers and control fields.
- Every write body and every response is a valid one-pixel PNG with an encrypted private chunk. The browser reads the encrypted chunk directly from the response bytes.
- On admission the browser and the relay exchange ephemeral P-256 public keys. HKDF-SHA-256 derives an AES-GCM key for this membership.
- The relay opens these transport records to route them. Messages and file contents keep their separate end-to-end encryption.
- The HTTPS endpoint sees admission details, the session handle, HTTP methods and status, timing and sizes.
- An inspecting proxy can recognize the custom header and the PNG chunk. Browsers need the original image bytes, because image optimization can remove private chunks.

## Encryption and keys

### Three layers of encryption

Every message, file offer, display name, receipt, checksum and file chunk passes through three layers. The browser adds the first two, so the relay only ever sees their ciphertext.

```mermaid
flowchart LR
  P["Plaintext<br>message, name or chunk"] --> L1["Layer 1<br>XChaCha20-Poly1305<br>Rust in WebAssembly"]
  L1 --> L2["Layer 2<br>AES-256-GCM<br>Web Crypto"]
  L2 --> L3["Layer 3<br>HTTPS"]
  L3 --> R["Relay<br>sees layer 2 ciphertext"]
```

| Layer | Cipher | Runs in | Key | Removed by |
|---|---|---|---|---|
| 1 | XChaCha20-Poly1305, fresh 24-byte nonce | [Rust module](../crypto/src/lib.rs) in WebAssembly | Inner key for the event or file | The recipient's browser |
| 2 | AES-256-GCM, fresh 12-byte IV | The browser's Web Crypto | Outer key for the event or file | The recipient's browser |
| 3 | TLS | Browser and Nginx, or your reverse proxy | Per connection | The TLS endpoint |

The two browser layers use different ciphers, different implementations and separate keys derived from the room secret. Reading room content needs both keys, or a flaw in both layers. Each layer has its own authentication tag, and both must verify. Web Crypto never receives the room root or an inner key.

Only these two layers are end to end. Both keys come from the same room secret, so the second layer does not make a weak secret stronger: whoever has the secret has both keys.

HTTPS protects the connection, not the room content. A proxy that ends TLS sees only layer 2 ciphertext. Browsers allow Web Crypto only on HTTPS or `localhost`, so the app needs HTTPS for every other address. The [PNG connection mode](#room-transports) adds its own transport encryption inside HTTPS.

### Room secret strength

**Design decision.** The person starting the room chooses the secret. Any text that remains nonempty after trimming is allowed, including `secret1`. Generated words are optional. A hand-picked room name gets an inline warning because others may guess it.

The browser rates secrets shorter than 16 NFC code points as Weak. For longer custom secrets it loads zxcvbn with its common-password, English and German dictionaries. A Weak or Fair rating, or an unavailable rating, prompts for confirmation before the browser requests creation or an explicit reopen. Confirmation applies only to that attempt. Joining an existing room and using saved access skip the prompt. The relay never receives the secret or its rating.

### Keys, messages and files

```mermaid
flowchart LR
  S["Room secret"] --> A["Argon2id<br>salt: room ID"]
  A --> K["Keyed BLAKE2b in WebAssembly"]
  K --> P["Admission proof for the relay"]
  K --> I["Inner key for each event or file"]
  K --> O["Outer key for each event or file"]
  I --> X["XChaCha20-Poly1305 in WebAssembly"]
  X -->|Inner ciphertext| G["AES-256-GCM in Web Crypto"]
  O --> G
```

- **Secret.** The browser trims surrounding whitespace and normalizes the secret to Unicode NFC.
- **Derivation.** The worker prefixes the normalized secret with `private-square/v2/room-secret\n` and runs Argon2id with the 16 bytes of the room ID as salt, 64 MiB of memory, three iterations and four lanes. The version prefix separates the 32-byte root from the previous protocol. The same room ID and secret give each participant the same root.
- **Keys.** The [Rust module](../crypto/src/lib.rs) uses the root as the key for BLAKE2b with a 32-byte output. Each input starts with `private-square/v2/<relay room ID>/`. Distinct labels separate the admission proof (`join`), local transfer records (`local-transfers`), and the `inner/` and `outer/` keys. Event labels end in `event/<sender>/<event ID>/<kind>`. File labels end in `file/<sender>/<file ID>`. The outer key is a separate derived value. Neither the root nor the inner key is passed to Web Crypto. The relay receives the Base58 admission proof.
- **Room access.** The form loads the derivation worker when it opens and starts deriving about a quarter second after the room ID and secret stop changing, so a join usually waits only for the relay. A changed ID or secret cancels the running derivation.
- **Encryption.** For every event and chunk, WebAssembly encrypts the plaintext with XChaCha20-Poly1305 and a fresh 24-byte nonce. Web Crypto receives the outer key and the inner envelope (nonce, ciphertext and 16-byte tag). AES-256-GCM uses a fresh 12-byte IV and adds a 16-byte tag. Each envelope costs 68 bytes. Both tags must verify before the app uses the plaintext.
- **Messages and offers.** A file offer carries the filename and size, and for an image its type, dimensions and a WebP or JPEG preview of at most 12 KiB, which keeps the offer within the 32 KiB offer limit. The browser allows up to 64 KiB of UTF-8 message text. The relay's default encrypted envelope limit is 132 KiB, or 10 KiB in demo mode. The browser checks the effective limit with the JSON and encryption overhead included. Receivers check file details and show the file as a plain file if they do not fit. The decrypted original is shown from a `blob:` URL, which the Content-Security-Policy allows for images only. The whole-file SHA-256 follows as a separate encrypted event whose key is bound to the sender, the file ID and the event kind.
- **Chunks.** Both layers authenticate the chunk index as four big-endian bytes. The receiver retries a damaged chunk and discards the download if authentication keeps failing or the file checksum differs.
- **Identifiers.** Room IDs have 128 random bits. The browser picks seven words by default (77 bits) or twelve on request (132 bits), independently and uniformly from the BIP39 English list of 2048 words. The participant ID and its short guest name are derived from the tab's credential for the room and a random salt of the room, so they stay the same across reconnects and differ between rooms.
- **Hand-picked names.** A room ID can also be a name of 1 to 16 letters, digits, `-` or `_`. The browser trims it, normalizes it to NFC and lowercases it. The first 16 bytes of `SHA-256("private-square/v1/room-name\n" + name)` then take the place of the random bytes: as salt, and in Base58 as the room ID the relay sees. The relay never sees the name and treats the room like any other. Anything that decodes to 16 bytes in Base58 counts as a normal room ID. Such a room is protected by its secret alone: anyone can guess the name, learn whether the room is open and try secrets, and two groups that pick the same name and secret share one room. Someone who starts a room under the name first, with another secret, holds the name until that room ends. The form warns about this.
- **Remembered rooms.** IndexedDB holds an encrypted root and a non-exportable HMAC-SHA-256 device key. Web Crypto signs `private-square/v2/saved/<relay room ID>` to derive a wrapping key. WebAssembly uses that key with XChaCha20-Poly1305 to seal or open the root. The lobby opens a saved root only on submission without a supplied secret. Earlier HKDF keys cannot produce v2 roots.
- **Saved rooms list.** The browser stores the normalized room name, optional private label and last use time alongside the encrypted root. This metadata is readable in the browser profile. The label appears only in the list. Renaming leaves the ID, keys and last use time unchanged. The list uses the relay ID for unnamed and older v2 entries. It skips earlier HKDF keys. Listing rooms makes no relay requests and opens no roots. A successful join with a saved key updates the existing record. Saving access requests persistent storage when supported. The browser can decline.
- **Trust limits.** The shared room key provides no forward secrecy or proof of individual identity. A later disclosure permits decryption of recorded room ciphertext. The page handles plaintext and key material. WebAssembly does not isolate secrets from the rest of the page.
- **What the relay can still do.** It cannot read or forge room content. It delivers the events, so it can withhold, delay or reorder them, and it assigns the member IDs. An envelope carries no counter or time. A tab ignores an event it already shows, among its last 500, but not an older one or one from before a reload. The relay also holds the admission proof and can test guessed secrets against it without asking anyone; Argon2id makes each guess slow.

### What crosses the browser API boundary

The same room ID, secret and labels produce the same keys on each device. The client generates fresh nonces for each encryption, so identical messages have different ciphertext. A retry can send the same sealed bytes again. Each layer has its own 16-byte authentication tag.

```text
inner = nonce[24] || XChaCha20-Poly1305(inner key, nonce, plaintext, position)
wire  = IV[12]    || AES-256-GCM(outer key, IV, inner, position)
```

Here `position` is empty for an event. For a chunk it is the four-byte index. Decryption reverses the steps. The receiver checks the outer tag before passing the inner envelope to Wasm. It releases plaintext only after the inner tag verifies. A failed check never selects an older cipher.

The [Wasm interface](../client/src/room-wasm.ts) owns one module instance per page or worker. Each operation copies a key and at most 1 MiB of input into a fixed workspace. The call runs synchronously and clears the used bytes after copying out the result, including on failure. The client clears its root on leaving. Other copies may remain in browser memory. See [how the module is built and tested](development.md#browser-cryptography).

The second browser layer also protects against a flaw in one cipher or its implementation, and against an observer of Web Crypto’s room encryption calls. It does not protect against a modified page, compromised browser, or an observer that reads the random values used to generate room secrets. A script with access to IndexedDB and the device key can open saved access.

PNG adds a separate transport envelope between the browser and the relay. A [remote download](#remote-downloads) uses its own one-time transfer key shared with the server. Neither changes the room encryption format.

What this protects and what it does not is listed under [Privacy in brief](user-guide.md#privacy-in-brief). In addition, participants who use PNG trust the public keys delivered by the HTTPS origin.

### Browser self-checks

On page load the client runs the room key expansion and text encryption code with a public test key and fixed nonces. It compares the admission proof and complete two-layer envelope with known values, decrypts the message and checks that each layer rejects a damaged tag. This skips Argon2id and uses no room data.

Vite puts SHA-256 hashes of the final JavaScript files in `index.html`. The production client checks the entry script, looks for extra scripts and watches for modules and workers to load. It reads each file once for the check, preferring the browser cache. It hashes the decompressed bytes, including whitespace. A cache miss can cause a second download that differs from the code that ran.

Both checks only warn. The client sends no results to the relay. The page, hashes and checks come from the same site, so anyone who can replace them together can suppress a warning.

## Deployment

The standard container runs Nginx and the relay together. Nginx serves HTTP on port 80 and HTTPS on port 8443 inside the container. The relay listens only on the container's loopback interface. Nginx can accept forwarded client addresses from explicitly trusted proxies.

Settings, certificates and memory sizing are in [Installation and operation](operations.md).
