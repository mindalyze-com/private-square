# Release notes

Date: 16.12.2026

- [Reusable room links](user-guide.md#reusable-room-links) are the default. If you sign in with the site key, links include it and grant full site access. Turn off **Reusable link** for a single-use pass. Open sites share only room credentials.
- Triple encryption. Room messages and files now use XChaCha20-Poly1305 in Rust WebAssembly, then AES-256-GCM in Web Crypto, then HTTPS. See [Three layers of encryption](architecture.md#three-layers-of-encryption).
- Upgrade the client and relay together. The relay accepts only the new room protocol. Reload older tabs, enter the room secret again and save access again if needed.
- The app warns if its encryption self-test fails or a script differs from the build. The warning can be dismissed.
- Shared files are encrypted in a worker, so the page stays responsive while it sends.
- The relay closes a WebSocket that sends a payload with a command that takes none. Such payloads could fill the relay's memory.
- A file checksum that the relay refused once can be sent again later.

Date: 11.12.2026

- The room screen offers separate Start and Join actions. Opening a closed room again is explicit.
- Failed attachment sends keep their caption and can retry from the first unconfirmed part.
- File cards show the intended audience and reported confirmations. Share again can include newcomers.
- Display names, sound and desktop notifications are optional.
- The theme picker offers Evergreen Light, Evergreen Dark, Neon Grid, Amber 84 and Case File. Set `PS_DEFAULT_THEME` at build time to change the default. See [Themes](themes.md).
- Docker checks relay health. Shutdown wakes parked requests and gives active uploads time to finish.

Remote downloads default to on for signed-in visitors over HTTPS. Set `PS_REMOTE_FETCH=0` to disable them.
