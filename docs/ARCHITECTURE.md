# Flux architecture

```
 Desktop app (Tauri webview) ─┐
   └ web client, React        │   REST  /api/*           ┌──────────────┐   SQLite (flux.db)
 Browser (development, e2e) ──┼─────────────────────────▶│ flux-server  │── uploads/ on disk
                              │   WebSocket /gateway     │ Axum, Tokio  │── Athion (SSO)
 iOS app (SwiftUI) ───────────┘                          └──────┬───────┘── Spotify API, yt-dlp
        │                                                       │ signs access tokens
        └──────── WebRTC: voice and screen share ───────▶ LiveKit SFU (self-hosted and/or Cloud)
```

One `flux-server` process serves one community. Clients use REST for request/response work (sign-in,
history, search, uploads, settings, LiveKit tokens) and a single WebSocket, the gateway, for everything
live. Media never passes through the Flux server: clients exchange it through LiveKit, and the server only
signs the tokens that admit them to a room.

## Server (`crates/server`)

- **Stack.** Axum 0.8 on Tokio, SQLx over a bundled SQLite build (bundled so FTS5 is always present).
  Shared state is one `AppState`: the connection pool, the config read from the environment at startup,
  the gateway, pending Spotify PKCE verifiers and a YouTube stream URL cache.
- **Storage.** A single SQLite file in WAL mode. `src/db/schema.sql` creates every table with
  `IF NOT EXISTS` on each start, and `src/db/mod.rs` follows with additive `ALTER TABLE` migrations.
  Uploaded files live on disk under `UPLOAD_DIR`, referenced from the `attachments` table.
- **Routes.** `src/routes/` holds one module per area (servers and channels, rooms, messages and search,
  DMs, users, keys, voice, files and link previews, Spotify, YouTube, soundboard, emoji, SSO). Every
  handler that needs a user takes the `AuthUser` extractor (`src/middleware/auth.rs`), which accepts the
  session token as `Authorization: Bearer`, or as the `better-auth.session_token` cookie (the name dates
  from the Better Auth days). CORS mirrors the request origin, with credentials.
- **Startup.** Rooms are deleted on boot, because their cleanup timers only live in memory, and the
  server logs whether `yt-dlp` is available.

## Authentication

Sign-in is single sign-on through Athion (`ATHION_URL`); Flux has no passwords.

1. The client calls `POST /api/auth/sso/initiate`. The server asks Athion for a one-time code and returns
   it with a login URL, which the client opens in the system browser.
2. The client polls `POST /api/auth/sso/poll` with the code every two seconds, for up to ten minutes. The
   server relays each poll to Athion. Once the user approves, it validates Athion's token against
   `/api/auth/ide/me`, then finds the user by email or creates one. The very first user also creates the
   community ("flux", with a `general` channel) and owns it; everyone after joins it as a member.
3. The server returns a Flux session token valid for 30 days. The client keeps it in `localStorage`
   (`flux-session-token`) and sends it as a bearer token on REST calls and as `?token=` when it opens
   the gateway.

Flux does not restrict who may join: anyone Athion lets through gets an account in the community.

`POST /api/auth/test-signup` creates a user and session without Athion. It only answers when
`BETTER_AUTH_SECRET` starts with `test-` or `e2e-`; the Playwright suite, local development and the
dev-only "Sign in locally" field on the login screen rely on it.

## Web client (`src/`)

- React 19 with one Zustand store per domain under `src/stores/` (auth, chat, dm, voice, spotify, crypto,
  notifications, keybinds, ui). REST helpers live in `src/lib/api/`, the gateway client in
  `src/lib/ws.ts` (reconnects with exponential backoff from 1 to 30 seconds and sends a heartbeat every
  30 seconds), and the Web Crypto code in `src/lib/crypto.ts`.
- `src/lib/serverUrl.ts` decides where the server is: `VITE_SERVER_URL` when it is set at build time
  (release builds get it from `.env.production`), otherwise the page's own origin, which the Vite dev
  server proxies to `localhost:3001`.
- The same bundle runs in the desktop webview and, for development and the e2e tests, in a browser.
  Desktop-only features check for `window.__TAURI_INTERNALS__` and fall back or switch off without it.
- Popout windows load the bundle with `?popout=<kind>` (`screenshare` from a stream tile; a `chat` view
  exists too) and stay in sync with the main window over a `BroadcastChannel` (`src/lib/broadcast.ts`).

## Desktop shell (`src-tauri/`)

Tauri 2 loads the Vite dev server in debug builds and the bundled `dist/` in release builds, in a
frameless window with the client's own title bar. The shell adds the shell (open URLs), updater,
process (relaunch) and notification plugins, plus these commands:

| Command | Purpose |
| --- | --- |
| `check_for_update`, `download_and_install_update` | Update against the endpoint the client passes, which is how the stable/beta toggle works; progress arrives as `update-progress` events |
| `open_popout_window` | Opens or focuses the `popout-<kind>` window |
| `get_system_idle_ms` | Time since the last input anywhere on the system (`GetLastInputInfo` on Windows, CoreGraphics on macOS); drives automatic idle status |
| `detect_activity` | Matches running processes against known games and Spotify; the client polls it every 15 seconds while in a voice room and publishes the result as the user's activity |
| `start_oauth_listener` | Receives the Spotify OAuth redirect on `127.0.0.1:29170` and forwards it to the server's callback |
| `start_global_key_listen`, `stop_global_key_listen` | Windows only: low-level keyboard/mouse hook for push-to-talk and push-to-mute while Flux is unfocused, reported as `global-key-down` / `global-key-up` |

`capabilities/default.json` grants the main and popout windows only what the client uses: window
controls, zoom, opening URLs, relaunching and notifications. The webview sends
`Cross-Origin-Opener-Policy: same-origin` but no COEP header, so pages are not cross-origin isolated and
`SharedArrayBuffer` is unavailable; COEP was dropped because it broke the Spotify Web Playback SDK. On
Windows the shell registers its AppUserModelID so toast notifications are attributed to Flux. On macOS,
`Info.plist` adds the microphone and camera usage strings and allows plain-HTTP loads, which release
builds need while the server URL is `http://`.

## Realtime gateway (`crates/server/src/ws`)

The gateway is one WebSocket per client at `/gateway`. Messages are JSON objects tagged by a snake_case
`type`; the client-side union is in `src/types/shared.ts`, the server side in `ws/events/`.

- **Client to server:** sending, editing and deleting channel messages, typing, reactions, channel
  subscriptions (`join_channel`/`leave_channel`), DMs, voice room join/leave, status and activity
  updates, room knocks, soundboard plays, Spotify playback control, group-key requests and shares, and
  `ping`.
- **Server to client:** the resulting messages, edits, deletions, reactions and typing; presence; room
  occupancy (`voice_state`) and room events (created, deleted, locked, knock, invite, forced move);
  member, profile, channel and server updates; Spotify queue and playback sync; soundboard plays; key
  exchange.
- **State.** `GatewayState` holds the connected clients, which channels each one subscribes to, who is
  in which voice room, and room cleanup timers. All of it is in memory and resets with the process.

Channel messages are written through the gateway: the server validates and stores them, then broadcasts
them to the channel's subscribers. Loading history, search and everything else go through REST.

## Messages, files and search

- **Text channels** are stored in plaintext. That is deliberate: it enables server-side full-text search
  with SQLite FTS5 (`messages_fts`), with filters for sender, channel, content type, mentions and dates.
  History pages are 50 messages, by cursor.
- **Attachments** are uploaded as multipart to `POST /api/upload`, written under `UPLOAD_DIR`, and served
  from `GET /api/files/{id}/{filename}`. Serving needs no session: the random attachment ID acts as the
  capability. Link previews are fetched by the server and cached in `link_previews`.
- **Direct messages** reach the server only as ciphertext (next section). DM search therefore runs on the
  client: it fetches the newest 500 messages of the conversation, decrypts them and filters locally.

## End-to-end encryption

All cryptography runs in the client through Web Crypto (`src/lib/crypto.ts`, `src/stores/crypto.ts`).

**Identity keys.** On first run each install generates an ECDH P-256 key pair and keeps it in
IndexedDB; the private key never leaves the device. The public key is uploaded as base64 JWK
(`PUT /api/users/me/public-key`). The server stores one public key per user, and the latest upload wins.

**Direct messages.** Both sides derive the same AES-256-GCM key: HKDF-SHA-256 over the ECDH shared
secret, with the DM channel ID as salt and `flux-dm` as info. Each message is encrypted with a random
12-byte IV, and `base64(iv || ciphertext || tag)` is sent and stored as `ciphertext`. The client always
sends `mls_epoch = 1`; the field is a leftover name, there is no MLS, and nothing reads it. The key
depends on both users' current key pairs, so a new install, cleared site data or a switch between the
browser and the desktop app makes the DM history unreadable for both participants.

**Group key for voice (not active).** The design gives each community an AES-256-GCM key, wrapped for
each member with ECDH and HKDF (`flux-server-key-wrap` / `flux-wrap`), stored through
`/api/servers/{id}/keys` and handed to members who ask over the gateway (`request_server_key`,
`share_server_key`). On joining a room the client passes the key to LiveKit's
`ExternalE2EEKeyProvider`. Two gaps keep this from taking effect today:

- No code path creates the key any more. It used to be generated when a user created a server, and
  server creation moved to the backend's first sign-in.
- Even with a key, the client never calls `room.setE2EEEnabled(true)`, and LiveKit publishes unencrypted
  tracks until that call.

Voice and screen share are therefore protected only by the DTLS-SRTP hop between each client and the SFU.

## Voice rooms and screen sharing

**Rooms.** The voice channels in the sidebar are rooms (`channels.is_room`), and any member can create
one. Its creator, or an owner or admin, can rename it and lock it; others then knock and wait for one
of them to accept. Any member can invite people into a room, and owners and admins can move members
between rooms. An empty room is deleted after `ROOM_CLEANUP_DELAY_SECS` (120 by default), and every
room is deleted when the server starts.

**Joining.** The client asks `POST /api/voice/token` for a LiveKit access token. The server checks
membership and signs a JWT for the LiveKit room named after the channel ID, with the user's ID as
identity. The client connects with `livekit-client` and announces the join on the gateway. The gateway's
occupancy list is what everyone's sidebar shows, and the join and leave events trigger the users'
intro and exit sounds. Deafen state travels as LiveKit participant metadata.

**Hybrid LiveKit.** When `LIVEKIT_CLOUD_*` is configured, voice runs on LiveKit Cloud. If the
self-hosted credentials are set as well, the token response carries a second token and URL, and the
client connects a second room on the self-hosted SFU that carries screen shares only.

**Media.** Voice is Opus at the channel's bitrate with RED, plus optional DTX. Screen share is H.264 up
to 6 Mbps at 60 fps, with VP8 as the backup codec.

**Audio processing.**

- Echo cancellation and auto gain come from the browser.
- Noise suppression is Krisp, through `@livekit/krisp-noise-filter`, attached when the microphone track
  is published. Krisp validates against LiveKit Cloud, so it only works when voice runs there. While it
  is on, the browser's own suppression is switched off, because stacking both dulls voices.
- Voice gating uses the Silero VAD model through `@ricky0123/vad-web` and the ONNX runtime's wasm, which
  `scripts/copy-vad-assets.js` copies into `public/` on install.
- Push-to-talk and push-to-mute work from the app window everywhere, and globally on Windows through
  the shell's input hook.

**Krisp patches.** `scripts/patch-krisp.js` runs on `npm install` and patches the SDK's ESM bundle in
three places. It removes the Safari version gate, which rejects WKWebView. It swaps `force-cache` for
`no-cache` on model downloads. And it starts the SharedArrayBuffer noise-suppression level at 100
instead of 0, an SDK bug that made Krisp report ACTIVE while passing audio through untouched. The last
patch only matters on cross-origin isolated pages, which Flux pages currently are not. The script says
whether each patch applied, was already applied or no longer matches the installed SDK. If Krisp seems
inactive, rerun `node scripts/patch-krisp.js`, then turn on debug logging
(`localStorage.setItem("flux-debug", "true")`) and look for `Krisp: ACTIVE` when joining a room.

## Listening sessions, soundboard and emoji

- **Spotify.** Linking an account uses PKCE. The client creates the verifier, and
  `POST /api/spotify/init-auth` keeps it under a state nonce. Spotify redirects to the server's callback,
  or in the desktop app to the loopback listener, which forwards there. The server exchanges the code,
  stores the tokens and refreshes them as needed. Each voice room can hold one listening session with
  a shared queue in SQLite. Playback control and position sync travel over the gateway, and every
  listener plays through their own Spotify Web Playback SDK (Spotify Premium).
- **YouTube.** Search and stream resolution use `yt-dlp` on the server. The server proxies the audio
  (stream URLs are cached for 30 minutes), so clients play it in a plain `<audio>` element, and YouTube
  tracks share the queue with Spotify tracks.
- **Soundboard.** Owners and admins upload short clips to the community. Playing one broadcasts it to
  the room, and members can favorite sounds.
- **Emoji.** Custom emoji are per community; both custom and standard emoji can be favorited.

## Deployment and releases

- **Server.** `Dockerfile` builds a slim image containing `flux-server` and `yt-dlp`, and
  `docker-compose.yml` runs it next to LiveKit with settings from `.env`. The README lists the ports and
  required variables.
- **Desktop app.** Pushing a `v*` tag runs `.github/workflows/release.yml`. It builds the Windows NSIS
  installer and the macOS DMG, signs the updater artifacts with the minisign key whose public half is in
  `tauri.conf.json`, and publishes a GitHub release with `latest.json`. Beta and RC tags become
  prereleases and refresh the rolling `latest-beta` release, which clients on the beta channel follow.
  Release builds bake in the server address from `.env.production`.
- **iOS.** `ios/FluxChat` is a separate SwiftUI app (XcodeGen project, LiveKit Swift SDK) that uses the
  same REST API and gateway.

## Security notes

- Release builds point at a plain `http://` server, so session tokens, channel messages and the gateway
  cross the network unencrypted. DM contents stay protected by their end-to-end encryption.
- Voice and screen share are not end-to-end encrypted (see above).
- Text channel messages are stored in plaintext on the server, by design.
- Account creation is open to anyone Athion authenticates.
- Attachment URLs grant access to whoever holds them.
