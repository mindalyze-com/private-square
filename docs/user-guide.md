# User guide

A room is a live conversation. Your browser uses the room secret to encrypt messages and files. You see messages and file offers from the moment you join.

Read the [disclaimer](../client/DISCLAIMER.md) before using the demo. Choose **Authorized use only** below the sign-in or room access form, or open **Room settings → Authorized use only**.

## Sign in to the site

Some sites ask for a **site key** before the room screen. Sites without a key skip this step.

On sites that use **room-only invites**, sign in with the site key to start a room and choose **Invite someone** inside it. Each link or QR code lets one guest sign in within 15 minutes. It leaves out the site key. Guests can use only that room and cannot invite others or reopen it after it closes. Sign out before using a guest pass for another room. The site-wide invites and reusable key links described below apply to sites with the default settings.

<img src="screenshots/evergreen/sign-in-form.webp" width="340" alt="The site sign-in form">

- Enter the site key and choose **Sign in**. The eye button in the field shows what you typed, and selecting it again hides it. The sign-in lasts for the browser session. Select **Keep me signed in on this device** to keep it after you close the browser.
- The site key is sent only over HTTPS, or to a site on your own computer. On another unprotected connection the page says so and sends nothing; open the site's HTTPS address instead.
- After ten wrong keys within a minute from one network address, the site refuses sign-ins from it for the rest of that minute and says so.
- For a site key, activity extends the sign-in by 12 hours, up to seven days from sign-in.
- To sign out, choose **Site access → Sign out**. Inside a room, the option is in **Room settings**. Signing out also takes every tab of that sign-in out of its rooms and ends their file offers, as **Leave room** does.
- After signing in with the key, choose **Site access → Invite to site** in the lobby or **Room settings → Invite to site** in a room. **Copy site invite link** creates a pass for one guest. They have 15 minutes to open it. Copy a new link for each guest. The site key stays private.
- A guest can start and join rooms for up to 12 hours. They still need each room’s secret. Guests cannot create site passes or request remote downloads.
- **Revoke my unused site passes** cancels all unused passes from this sign-in, including passes in room links and QR codes. Signing out has the same effect. Guests who already signed in keep their session. A site pass grants access to the site as a whole.

## Enter a room

The room screen has **Start a room** and **Join a room**. An invite opens Join. Leaving a room also returns to Join with its ID filled in. Open **Display name** on either form to change the name you will use in the room. Leave it blank for a guest name. **Connection options** shows the selected mode. Open it to change how this browser [connects](#connection).

On a site without a key, choose **Invite to site** in the lobby to copy or share its address. On very narrow screens, **Site access** and **Invite to site** appear as **Site** and **Invite**.

<img src="screenshots/evergreen/start-form.webp" width="380" alt="The room screen with Start a room selected">

## Start a room and invite people

You can use the random room ID and seven-word secret or open **Choose a room name or secret** to change either. **7 words** generates a fresh secret with 77 random bits. **12 words** gives 132 bits. You can also type any nonempty text, even `secret1`. The eye button shows the secret. Choose **Done** when ready.

1. Choose **Start room**. If the secret rates **Weak** or **Fair**, or the app cannot rate it, a warning appears. We recommend a generated secret. Choose **Change secret** to edit it or **Create anyway** to keep it.
2. The room opens and shows **Invite someone** at once. Later, choose **Invite** in the header (the person with a plus sign on phones) or choose the person count and then **Invite someone**. The back arrow returns to **People**. **×** returns to chat.
3. **Link** opens with a [reusable room link](#reusable-room-links). If you signed in with the site key, **the link includes your site key and grants full site access**. Choose **Copy reusable link** or **Share** to send it privately. On an open site, choose **Copy room link**.
4. To keep the site key private, turn off **Reusable link** and choose **Copy room link**. The link then includes a single-use site pass. You can also choose **QR code** and **Show code** for a single-use pass. Use **Show larger** to enlarge the code. It hides after 60 seconds, when you leave the page or when you choose **Hide now**.
5. Make a fresh pass for each guest who needs one. Each pass allows one sign-in within 15 minutes. A guest who is already signed in leaves the pass unused.

Links and QR codes have separate settings. Both reset when you reopen **Invite someone**.

- If the recipient has their own site access, turn off **Reusable link** and **Site pass**. Only people signed in with the site key can issue passes.
- Turn off **Room secret** to send it separately. Use **Copy secret** or the eye button to read it over the phone. A device with only saved room access cannot share the secret. The secret still works after the pass expires or is revoked. If it leaks, move to a new room with a new secret.

<img src="screenshots/evergreen/invite-panel.webp" width="340" alt="The Invite someone panel with a room link">

By default you can have two rooms open that you started. Joining rooms that others opened does not count.

### Reusable room links

On an open site, including a demo without a site key, room links already work repeatedly. They contain just the room ID and the room secret by default.

On a protected site, **Reusable link** is on by default for people signed in with the site key. If the browser restored your sign-in from a cookie, enter the site key again. Leave **Room secret** on to include it.

**Anyone with this link gets the actual site key.** They can issue invites and use remote downloads if enabled. Share it only with people you trust with full site access. Signing out or revoking passes leaves this link valid. Changing the site key stops future sign-ins with the old key. It does not change the room secret.

Open the same link after closing the browser or restarting the server. Choose **Join room**. If the room has ended or expired, choose **Open it again** to start an empty conversation with the same ID and secret. This counts as a new room under the site's limits.

## Join a room

- **Open the invite link**, or **scan the QR code** with the phone's camera. If the invite holds the secret, one click on **Join room** joins. Otherwise type the secret you were sent.
- **Paste the invite link** on the room screen. It fills the room and the secret if the link holds one.
- **Scan QR** on the Join form uses this device's camera to read an invite code. It needs HTTPS and camera permission. Choose **Enter an invite link instead** to return to the room field.
- You can also select **Join a room**, type the room ID or name and secret, and choose **Join room**.

<img src="screenshots/evergreen/join-form.webp" width="380" alt="The room screen with Join a room selected">

**Use another room instead** clears an invite from the form. An invite link for another site is not used; the form names that site.

- If the room is open but the secret differs, the form says that the secret does not match. If you used a full invite, you can correct the secret without retyping the room ID.
- If no room with the ID is open, choose **Check the ID** to correct it. Choose **Open it again** to create the room with the same credentials. If a secret warning appears, choose **Cancel** or **Reopen anyway**. The conversation marks a reopen.
- The form points out an ID that cannot be a room ID before you enter.

Each browser tab gets its own guest name in a room. The tab keeps it when it reconnects or the page reloads, so others still see the same name; another tab or browser gets a different one.

You can enter a display name of up to 32 characters at site sign-in or before entering a room. In a room, choose the person count and then **Edit your name**. Change or clear the name and choose **Save name** to return to the list. Clearing the name restores your guest name. The short code beside a name distinguishes people with the same name. **Remember my name on this device** saves it for other rooms in this browser.

**Room settings → Notifications** offers separate choices for a sound and desktop notifications. A desktop notification names the room and says whether a message or file arrived. When you return to the tab or scroll down, **New messages** takes you to the latest message.

An empty room you start shows **Send an invite**. If you are alone in a conversation, select **×** beside “Nobody else is connected right now” to hide the hint until you leave the room.

## Use a hand-picked room name

On Start, open **Choose a room name or secret** and replace the random ID with a name such as `family`. A name has 1 to 16 letters, digits, `-` or `_`. Upper and lower case count as the same. The room link carries the name.

A name is easy to guess. Use a long secret. Choose **7 words** or **12 words** to generate one. If the name is taken, **Join it instead** switches to Join with the same inputs. Whoever starts a room under a name first holds the name until that room ends.

## Chat

Write a message of up to 64 KB of text, enough for a long log or document, and press Enter or **Send**. Near the limit, the size shows above the message field; a longer message cannot be sent until you shorten it. Pasted text that would make the message longer than 64 KB is attached as a text file instead, named **Pasted text** with the time, and shared like any other file. Pasted text keeps its spaces, tabs and line breaks. A long message shows its first five lines in the conversation; **Show more** opens all of it and **Show less** folds it again. Your own messages appear at once and look faded until the server has them. A message that could not be sent stays in the conversation, marked **Not sent**: **Retry** sends it again and **Discard** removes it. What you typed meanwhile stays in the message field.

<img src="screenshots/evergreen/phone-conversation.webp" width="220" alt="A conversation on a phone">

## Share and download files

Choose **+** next to the message field to pick one or more files of any kind. You can also paste a screenshot or copied files with Ctrl+V or Cmd+V, or drop files onto the conversation. Files first wait above the message field, with a thumbnail for images; **×** removes one. **Send** or Enter shares them in order and then sends what you typed. Up to 20 files wait at a time.

An interrupted attachment send stays in the conversation with its caption. **Retry** continues with the first unconfirmed part. **Discard** removes the remaining submission from your view. Your newer draft stays in the composer.

The people in the room when the relay accepts the file offer see the filename and can download it. The sender sees how many people the offer reached. Use **Share again** on a file to include people who joined later.

A confirmation means a recipient's browser verified the file and finished receiving it. Older clients may download without sending confirmation. Leave the tab open while it shows outstanding sends or downloads. Choose **Stop sharing** when you want to end the offer.

Images (PNG, JPEG, GIF, WebP, AVIF and BMP) show in the conversation. Your browser makes a small preview of at most 12 KiB and puts it, with the image's size, in the encrypted offer, so everyone sees the picture at once, also after you leave. Select a picture to open it full screen: images up to 8 MiB load the original through the normal encrypted transfer, with the checksum check, and **Save** keeps it without downloading again. Larger images show the preview; **Save** downloads the original as a file. An image the browser cannot read is shared as a plain file.

<img src="screenshots/evergreen/image-viewer.webp" width="480" alt="A pasted screenshot opened full screen">

Text files up to 4 MiB, such as `.txt`, `.log`, `.md`, `.csv`, `.json` or source code, have an **Open** button next to **Download**. It loads the file through the same encrypted transfer, with the checksum check, and shows the text full screen; **Save** then keeps it without downloading again. You can open your own shared text files, such as a long paste, without any transfer.

- **Sender and recipient must keep their tabs open until the download finishes.** The file travels from the sender's browser through the server to the recipient and is not stored on the way.
- The sender's browser computes the file's SHA-256 checksum during the transfer and sends it after the offer. The recipient's browser checks it before the download is kept, and waits for it at the end if needed. A file that fails the check is discarded.
- A transfer keeps going through short outages. A chunk that fails is fetched again with a growing, randomized pause while the other chunks keep flowing; a chunk that arrives damaged is fetched fresh. The progress shows **Reconnecting…** while the connection is down and **Waiting for the sender to reconnect…** while the sender is away. A download stops only when the sender no longer offers the file, after a chunk stayed damaged four times, or when you choose **Cancel download**.
- An offer ends when the sender chooses **Leave room**, five minutes after the sender's tab closed or lost its connection without coming back, or after six hours without a download.
- You can download one file at a time.
- An image or text file you opened stays in the page after its checksum matched. You can still save it with **Save** or **Download** after the sender left, as long as you stay in the room.

If the page reloads or the browser restarts during a large download that is written to private storage (see the table below), the file appears again after you rejoin the room, with **Resume download**. The download continues from the last saved part, and the whole-file checksum is still checked. If the sender changed the file meanwhile, the checksum fails and the download is discarded. A download saved through the save dialog of desktop Chrome or Edge, and a download up to 8 MiB, start again from the beginning after a reload.

If the sender's page reloads, its files appear in the conversation again after it rejoins:

- A file chosen through **+** or dropped, in a browser with file handles (desktop Chrome or Edge), shows **Continue sharing**. Choosing it asks the browser for permission to read the file again, and downloads that were waiting continue. **Stop sharing** ends the offer instead. A file that changed meanwhile is not offered again.
- If the browser cannot reopen the original file, choose **Choose the file again**. The page verifies the selected file against the original checksum before continuing the same offer. If the checksum is unavailable, the file differs, or the offer ended, send a new offer.

Files have no size limit unless the operator sets one. How a download is saved depends on its size and your browser:

| Download | What happens |
|---|---|
| Up to 8 MiB | Received in memory, then saved. |
| Larger, in desktop Chrome or Edge | A save dialog opens first, and the file is written straight to the place you pick. An existing file is replaced only after the checksum matches. |
| Larger, in other browsers | The browser needs origin-private file storage, Web Locks, and free disk space for a temporary copy and the saved download. |

Choose **Remove temporary copy** to free the space. The copy is also removed when you start another large download, leave the room, or after ten minutes. Copies left behind by a closed tab are cleaned up when you reopen the app.

## Download a file through the server

Remote downloads require HTTPS and a sign-in with the site key. The operator can disable them. The message field says **Message, or / for commands**. Type `/` and choose the suggested `/remote-fetch`, or press Tab or Enter to complete it. Paste the address after the command, then press Enter or **Send**.

<img src="screenshots/evergreen/remote-fetch-panel.webp" width="340" alt="The confirmation before a download through the server">

- Nothing is sent yet. A confirmation shows the website and the exact address the server will request, without the part after `#`. It says what the server and the website can see. **Cancel** or Escape returns to your draft.
- **Fetch file** starts the download. In desktop Chrome or Edge a save dialog opens first; canceling it starts nothing. Otherwise the file is saved as described in the table above. A file of unknown size is written to private storage.
- Only your tab sees the progress and the file. Other people in the room see nothing, and the command never appears in the conversation. Messages from others that contain the command are shown as text.
- Your browser checks every part and the file's SHA-256 checksum before keeping it. A damaged, incomplete or oversized download is discarded.
- **Cancel download**, leaving the room, signing out, reloading or closing the tab stops the download, also on the server.
- Only `https://` addresses on the public internet work, without a username or password in the address. Redirects are followed up to five times and checked the same way. The server limits the size, the duration and the number of downloads at once.

When remote downloads are unavailable, submitting the command shows an error.

## Room settings

Open **Room settings** in the header (the gear on phones) for room access, notifications, privacy and app info, or to choose **Leave room**. Under **Room access**, you can copy the room ID or the secret you entered or generated in this session. The eye button reveals the secret. Closing the section or panel hides it again.

<img src="screenshots/evergreen/details-panel.webp" width="320" alt="The Room settings panel">

## Remember a room on this device

Select **Remember this room on this device** before you start or join. Use this only in a trusted browser profile. Anyone with access to the site in that profile can see the room and enter without the secret.

Enter an optional **Saved room name**, such as “Weekend plans”. It appears above the room ID in **Saved rooms** in this browser profile only. Other participants and the server do not receive it. It leaves the room ID and invites unchanged.

To change a label, choose **Rename** beside the room and then **Save name**. Save an empty name to remove the label and keep room access.

1. Return to the same site in the same browser profile. Sign in if asked. Saving a room is separate from **Keep me signed in on this device**.
2. Under **Saved rooms**, choose **Join**. The most recently used room comes first. Older entries may show an ID instead of a name. You can also type the ID or name under **Join a room**.
3. If the room has ended, choose **Open it again** to start an empty conversation. This does not restore earlier messages or files.

If you opened an invite, choose **Use another room instead** to see your saved rooms. Guests with a room-only pass can only use the invited room and do not see the list.

Choose **Forget** in **Saved rooms** or **Forget saved room access** on the Join form or in **Room settings → Room access**. Check the room name or ID, then choose **Forget access** to remove the entry and its key from this browser. **Cancel** or Escape keeps access. You’ll need the secret to join again in any tab. People already in the room stay connected.

The browser keeps the room name or ID and an encrypted room key across restarts. Signing out leaves saved rooms in place. Clearing site data, private browsing or browser storage limits can remove them. Keep the original secret somewhere safe.

Access saved before triple encryption (16.12.2026) no longer works. The form then shows **Encryption has changed**. Enter the secret once and select **Remember this room on this device** to save access again.

A secret you enter or receive in an invite takes priority over saved access. Select **Remember this room on this device** again to replace the saved key. A browser with only the saved key cannot show or share the original secret.

## Connection

Each person chooses how their own browser reaches the server. People in the same room can use different modes. Choose the connection status in the header to see the active connection and change the mode. The browser remembers your choice.

- **Automatic** (the default) uses a WebSocket, which delivers messages, presence and file requests at once. If a WebSocket cannot connect within five seconds, or drops three times within a minute, it switches to **Raw HTTP** and tries a WebSocket again after 10, 20, 40 and then every 60 seconds.
- **WebSocket** always waits for a WebSocket and shows **Reconnecting** while it has none. After three failed attempts or drops within a minute, the app suggests **Use Automatic**. It only changes the mode if you click the button.
- **Raw HTTP** uses ordinary HTTPS requests, with long polling for new messages.
- **PNG images** wraps every request and response in a valid one-pixel PNG image. It is never chosen automatically.

File contents always travel in parallel HTTPS requests, also with a WebSocket, so downloads show their progress and messages are not held up behind large chunks. Changing between PNG and the other modes reconnects to the room as the same guest. Messages and files are end-to-end encrypted in every mode. The details are in [Architecture](architecture.md#room-transports).

## If the connection drops

The conversation header shows **Connected**, **Reconnecting** or **Session ended**.

- When a disconnected tab returns to a room that is still open, it catches up on recent texts. After 90 seconds it rejoins automatically with the same guest name. Its file offers and running downloads continue.
- The relay keeps up to 128 events, 2 MiB and two minutes of activity per room. If texts have already expired, the conversation shows how many were missed before the first recovered text. File activity does not add to the count.
- In a room, **Reload app** asks for confirmation. Most browsers also ask when you reload or close the tab. Cancel to keep your conversation and draft. If you reload and rejoin, the conversation starts fresh.
- Closing the tab or leaving removes you from the room at once. **Leave room** also ends your file offers; a closed or reloaded tab's offers wait five minutes for it to return.
- The room ends when the last person leaves or when the server restarts. On an open site, tabs that were already in the room reopen it with the same ID and secret. On a protected site, a restart ends the sign-in. Sign in again, choose **Join room** with the previous credentials, then **Open it again** if the room is still closed.

## Themes

Use the palette button to pick Evergreen Light, Evergreen Dark, Neon Grid, Amber 84 or Case File. The button is on the sign-in page, the room access form and in every room. The browser remembers your choice on this device. [Theme screenshots](themes.md)

With the theme menu open, use the arrow keys to switch themes. Home and End select the first and last themes. Escape closes the menu.

The theme shown when you start a room becomes its default. People who join see it while in the room unless they have picked a theme of their own. Anyone can change their own theme with the palette button.

<img src="screenshots/evergreen/theme-menu.webp" width="280" alt="The theme menu">

## App version

**Room settings → App info** shows the maximum size per file, the active connection and the app version, commit and build time. Select the active connection to open its settings. The back arrow returns to **App info**. The build details also appear under the room and sign-in forms. Include them when you report a problem.

## Privacy in brief

Open **Privacy and encryption** on the start screen or in **Room settings**.

### 🔒 What the server cannot read

Room content has three layers of encryption:

1. Your browser encrypts **messages, display names, filenames and file contents** with XChaCha20-Poly1305, in a Rust module running in WebAssembly.
2. The browser's built-in Web Crypto then encrypts that result again with AES-256-GCM and a separate key.
3. HTTPS protects the connection to the server.

Both browser layers use keys made from the room secret. The recipient's browser checks and removes both. The server never receives the secret or the keys. **Even if a network proxy decrypts HTTPS for inspection, your messages and shared files stay encrypted.** This assumes the app reaches your browser unchanged.

On each visit, the browser tests encryption with a fixed test key and checks the app scripts against the build. A warning leaves the app usable. You can dismiss it with **×**. If you see one, avoid sharing sensitive information and try a trusted browser or network. A proxy that changes both the app and its checks can hide the change.

Use a generated secret. A weak secret can be guessed offline, and the second encryption layer does not change that. There is **no forward secrecy**. Someone who learns the secret later can decrypt previously recorded room ciphertext. People in the room can keep what they receive.

You trust the site to deliver the browser app unchanged. A modified app could read your secrets. Names and short codes do not prove anyone’s identity. Confirm who is present through a separate trusted channel before sharing sensitive information.

### 👁 What the server can see

The server sees **IP addresses, room and member IDs, the room's default theme, transfer times and sizes**. Guest names identify browser sessions. Logs may show IP addresses and when people visit or try to sign in. The server keeps no permanent chat history or shared files.

If you confirm a [remote download](#download-a-file-through-the-server), the server can read the URL, any tokens in it and the file during transfer. The website sees the server's IP address. The server uses a separate key to encrypt the file for your tab.

See [Encryption and keys](architecture.md#encryption-and-keys) for technical details.
