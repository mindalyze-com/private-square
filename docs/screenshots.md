# Screenshots

These screenshots show the app in Evergreen Light, the default theme. Ana and Ben use laptops. Carla joins from her phone. They share messages, a dashboard screenshot, a log file, a PDF, a title slide and a large ZIP file. Each name has a short code so you can tell people with the same name apart.

The same screens in the other themes are on the [Themes](themes.md) page.

## Enter a room

A site with a site key asks for it first. Then **Start room** makes a room ID and a seven-word secret. **Join a room** accepts an invite or room credentials.

![Site access](screenshots/evergreen/sign-in.webp)

![Start a room](screenshots/evergreen/room-access.webp)

![Join a room](screenshots/evergreen/room-join.webp)

The palette button picks a theme. See [Themes](themes.md).

![Theme menu](screenshots/evergreen/theme-chooser.webp)

**Invite** opens with a [reusable link](user-guide.md#reusable-room-links). It includes the room ID, the room secret when available and the actual site key if you signed in with it. Turn off **Reusable link** for a single-use pass. Open sites need only the room ID and secret.

![Invite panel](screenshots/evergreen/invite.webp)

## A conversation

Ana’s messages appear on the right. She pasted a dashboard screenshot and shared a log file. She also downloaded Ben’s PDF. **SHA-256 verified** means the checksum matched. Carla sent a title slide from her phone.

![A conversation with a pasted screenshot, a log file, a PDF and a title slide](screenshots/evergreen/conversation.webp)

## Images and text files

Selecting an image opens it full screen. The original travels through the same encrypted file transfer and is checked before it shows.

![A pasted screenshot opened full screen](screenshots/evergreen/image-viewer.webp)

Text files, such as logs, open in the page with **Open**.

![A log file opened as text](screenshots/evergreen/text-viewer.webp)

## On a phone

Carla's view on a phone, and a 48 MiB download in progress. The progress shows the time left and the speed.

![The conversation on a phone](screenshots/evergreen/phone-conversation.webp)

![A download in progress on a phone](screenshots/evergreen/phone-download.webp)

## Room settings

**Room settings** groups room access, notifications, privacy and app info. Choose **Authorized use only** to read the [disclaimer](../client/DISCLAIMER.md). The person count and connection status in the header open their own panels.

<img src="screenshots/evergreen/room-details.webp" width="560" alt="Room settings beside the conversation">

Open **Privacy and encryption** here or on the start screen to see [what stays private](user-guide.md#privacy-in-brief).

<img src="screenshots/evergreen/privacy-panel.webp" width="340" alt="What the server cannot read and what it can see">

## Download through the server

`/remote-fetch` asks the server to download a file from a website. A confirmation shows the exact address first and explains what the server and the website can see.

![The remote fetch confirmation](screenshots/evergreen/remote-fetch.webp)

## Take the screenshots again

```sh
./scripts/screenshots.sh
```

The script builds the standalone image, starts it with a site key and a temporary certificate, and runs `tests/screenshots.mjs` with Playwright and Chrome. It reads the themes from the app's theme menu and plays the demo conversation once in each. It writes WebP files to `docs/screenshots/<theme-id>/`, and the phones of all themes side by side to `docs/screenshots/themes.webp`.

- `PS_THEMES=amber-84,case-file` takes only these themes.
- `PS_SHOTS` writes to another absolute path.

Each theme folder also has panel images for this page and the [user guide](user-guide.md). These include `sign-in-form`, `start-form`, `join-form`, `theme-menu`, `invite-panel`, `details-panel`, `privacy-panel` and `remote-fetch-panel`. The script needs the same tools as the [browser tests](development.md#requirements).
