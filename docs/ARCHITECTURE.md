# Flux architecture

```
 Desktop app ─────────────────┐   REST  /api/*           ┌──────────────┐   SQLite (flux.db)
   ├ webview: web client      │                          │ flux-server  │── uploads/ on disk
   └ native voice engine      └─────────────────────────▶│ Axum, Tokio  │
        │                         WebSocket /gateway     └──────┬───────┘── Jellyfin, yt-dlp
        │                                                       │ signs access tokens
        └──────── WebRTC: voice and screen share ───────▶ LiveKit SFU (self-hosted)
```

One `flux-server` process serves one community. Clients use REST for request/response work (sign-in,
history, search, uploads, settings, LiveKit tokens) and a single WebSocket, the gateway, for everything
live. Call media never passes through the Flux server: clients exchange it through LiveKit, and the
server only signs the tokens that admit them to a room. A room's music does: the server streams it to
each listener ("Room music", below).

## Server (`crates/server`)

- **Stack.** Axum 0.8 on Tokio, SQLx over a bundled SQLite build (bundled so FTS5 is always present).
  Shared state is one `AppState`: the connection pool, the config read from the environment at startup,
  the gateway, the GIF provider, and the room music (`src/music/`: queues and timelines, the
  library index, the YouTube cache, stream signing and the upload budget).
- **Storage.** A single SQLite file in WAL mode. `src/db/schema.sql` creates every table and index with
  `IF NOT EXISTS` on each start, and `src/db/mod.rs` follows with the changes made since (`ALTER TABLE`,
  new indexes, dropped tables), each safe to repeat, then with one-time repairs of existing data, which
  `PRAGMA user_version` counts so each runs once. Messages are indexed by channel, by sender and by
  time, so history pages and server search start at their cursor or at the newest match however long the
  history, and by FTS5 for text (`messages_fts`, which no foreign key reaches: deleting a message or a
  channel removes its rows there by hand). Uploaded files live on disk under `UPLOAD_DIR`, referenced from
  the `attachments` table.
- **Routes.** `src/routes/` holds one module per area (servers and channels, rooms, messages and search,
  threads, DMs, users, DM keys, voice, files and link previews, room music, soundboard, emoji,
  stickers, SSO, the audit log). Every handler that needs a user takes the `AuthUser` extractor
  (`src/middleware/auth.rs`), which accepts the session token as `Authorization: Bearer`, or as the
  `better-auth.session_token` cookie (the name dates from the Better Auth days). CORS mirrors the
  request origin, with credentials (`src/cors.rs`). The session's header makes every request of the
  desktop app one a webview asks about first (a preflight) for each address it hasn't asked about
  lately; answers let it keep the permission two hours (WebView2's most; WebKit keeps ten minutes),
  so reading a channel again or acking it again asks nothing first. JSON answers go out
  brotli-compressed to clients that ask for it, as the desktop webviews do over TLS
  (`src/routes/mod.rs`).
- **Startup.** Rooms are deleted on boot, because their cleanup timers only live in memory, open
  polls get their end timers again ("Polls", below), the cleanup sweep for threads starts, audit log
  entries older than 90 days are swept (and every six hours after), the room music left in permanent
  voice channels is read back, the library's index is read, and the server logs whether `yt-dlp` is
  available.

## Authentication

Accounts are Flux's own, in its database: no other service signs anyone in, there is no email, and
the server never gets a password. An account has a username (no two alike however their letters are
cased), and is made only with an invite.

**Codes** (`src/account_codes.rs`). Twelve digits, good once, for seven days, kept only as a hash
keyed with a secret of the database's own (`server_secrets`), so the digits show once, when made:
- **An invite** makes an account in the community as a member. Admins make them (Settings, Members,
  Create invite: `POST /api/servers/{serverId}/codes {note?}`), 50 unused at most.
- **A password code** lets someone who forgot their password choose a new one
  (`POST /api/servers/{serverId}/members/{userId}/password-code`), by removal's rules: the owner
  makes one for anyone else, admins for members. Making another ends the last. Whoever holds it can
  sign in as that member, so it is in the audit log; it opens none of their earlier DMs
  (docs/E2EE.md, "A password changed or reset").
- **The server's own.** While nobody has a password, each start logs a code: on an empty database it
  makes the owner's account and the community ("flux", with a `general` channel); on one from before
  it chooses the owner's password. An owner who forgets theirs gets one on the server itself:
  `flux-server password-code <username>`, which works beside the running server.

`GET /api/servers/{serverId}/codes` lists them for admins (without digits; used and expired ones for a
week), `DELETE .../codes/{codeId}` cancels an unused one, though an admin can't cancel a password code
only the owner could have made. A code works only while whoever made it still may make it: demoted or
removed, their open codes stop. A password code also stops once its member changes their password.

On the sign-in page, "I have a code" takes the digits; the twelfth looks the code up
(`POST /api/auth/code/check {code}`: `{kind: "invite"}`, or `{kind: "reset", username}`), which uses
nothing up. Then the person chooses a username and password (`POST /api/auth/code/join {code,
username, salt, kdf, authKey}`) or just the password (`POST /api/auth/code/reset {code, salt, kdf,
authKey}`), and is signed in as `login` does below. Refusals carry a `reason`: 404 `invalid`, 410
`used` or `expired`, 409 `username_taken` (the code still works), 429 `busy`. An address (IPv6: its
/64) may try 10 a minute and 40 an hour, and after 10,000 wrong codes in an hour from everywhere none is
taken until some are an hour old, which bounds guessing.

**Sessions.** Signing in returns a token valid for 30 days. The client keeps it in `localStorage`
(`flux-session-token`) and sends it as a bearer token on REST calls and as `?token=` when it opens
the gateway. A session in use slides: a request or gateway sign-in with less than 29 days left
extends it to 30 days from then (`auth::authenticate`, so at most one write a day per session).
One unused for 30 days ends, and stays refused.

`POST /api/auth/test-signup` creates a user and session with no password. It only answers when
`BETTER_AUTH_SECRET` starts with `test-` or `e2e-`; local development and the dev-only "Sign in
locally" field on the login screen rely on it.

**The password** (`src/accounts.rs`, `src/routes/auth/password.rs`). The app derives everything from
it on the computer (Argon2id with the account's salt and cost, then HKDF): the `authKey`, which the
server checks, and the key that opens the account's DM vault, which the server keeps and can't open
(docs/E2EE.md). The server keeps the salt, the cost, the vault and the SHA-256 of the authKey (table
`credentials`): enough, since the authKey is 32 bytes out of Argon2id, so each guess at a password
from a stolen database costs an Argon2id run. A login is the username or `user.email`, trimmed and
lowercased; that is an address of the server's own making (`<id>@flux.invalid`), which no mail
reaches and no screen shows: it is what an app signed in to an account derives with, so a changed
username changes nothing. Refusals carry a `reason` the app acts on (`invalid`, `busy`, `epoch`,
`exists`, `changed`, `password_changed`).

- `POST /api/auth/password/prelogin {login}`: the salt and cost, for any login (one nobody has gets a
  salt made from it with a server secret), so it says nothing of who has an account. 20 a minute per
  address.
- `POST /api/auth/password/login {login, authKey}`: `{user, token, vault}`. 10 tries per address in
  15 minutes. 10 wrong ones on one login hold off only the addresses that gave them, never another,
  so wrong guesses can't keep the right password out.
- `POST /api/auth/password/confirm {authKey, binding?}` (signed in, as are the rest): the vault, and
  with `binding` (the key change about to be made) a grant for it, below. A session may give 20 wrong
  passwords in 15 minutes.
- `POST /api/auth/password/vault {authKey, dmVault, epoch}` keeps the account's first vault;
  `POST /api/auth/password/vault-replace {authKey, dmVault, current}` replaces it for a key change (a
  compare and swap on `current`; 409 `changed`); `POST /api/auth/password/change {oldAuthKey, salt,
  kdf, authKey}` changes the password and signs out every other session of the user.
- `GET /api/auth/password/vault-status`: `{epoch, vault}` for the session's own account; 30 a minute
  per session. The app asks on every start, reconnect and every ten minutes.

Limits per address count a client by the address its proxy names in `X-Forwarded-For` when the proxy
is on this machine or named in `TRUSTED_PROXIES`; another host that reaches the server directly is a
client like any other. `TRUSTED_PROXIES` is the proxy's address as the server sees it; in Docker with
a published port that is the proxy's own (Docker keeps the source), and the server logs the first
request with `X-Forwarded-For` and that address.

**The vault epoch** (`user.vault_epoch`) counts the times a new password dropped the vault. A
password changed ends every other session of the account, one reset with a code all of them, their
connections closed (docs/E2EE.md, "A password changed or reset").

Changing an account's DM key (setting up, starting over, removing a computer, rotating) needs a
grant from a fresh confirmation with the password: the app names the change (the action, the
computer it removes, the new key's id), and once the authKey is this account's the server gives a
grant for that one change by that session, within five minutes. Every check of the password from a
signed-in session (confirm, vault, change) is counted per computer (a session that said which
computer it is, sealed in the backup or not yet: 6 a minute each), per session that never said (6)
and for all of those together (6), with a ceiling of 30 a minute per user that a computer's first 2
a minute never wait on: no stolen session holds off the confirmation that removes it, nor setting up
or starting over. Starting over also signs out every other session of the user; removing a computer
signs out that computer's. The client sends the grant in the `x-flux-reauth` header, which CORS
allows. `POST /api/auth/test-reauth` gives one without the password on test deployments, as
test-signup does.

## Web client (`src/`)

- React 19 with one Zustand store per domain under `src/stores/` (auth, chat, dm, voice, music, crypto,
  notifications, keybinds, ui). REST helpers live in `src/lib/api/`, the gateway client in
  `src/lib/ws.ts` (reconnects with exponential backoff from 1 to 30 seconds and sends a heartbeat every
  30 seconds), and the DM keys and their Web Crypto code in `src/lib/dm-keys/` and `src/lib/crypto.ts`.
- `src/lib/serverUrl.ts` decides where the server is: `VITE_SERVER_URL` when it is set at build time
  (release builds get it from `.env.production`); otherwise, in the dev build, REST goes to the page's
  own origin, which the Vite dev server proxies to `localhost:3001`, and the gateway connects to the
  backend directly.
- The bundle runs only in the desktop app's webviews, which have the Tauri bridge.
- The message lists (channels and DMs) mount only the rows within a few screens of the view
  (`src/components/chat/useMessageWindow.ts`). Every message is rendered once when it arrives and
  measured; spacers stand in for the rows out of view at those heights, so the list lays out exactly
  as it would with every row mounted, and the page holds about the same number of elements however
  far back the reader has scrolled. Search results, at most 50, are all mounted. In a channel, a
  message arriving costs the same however much history is loaded: the list's rows, which rows
  need measuring and the summed heights are built on from the last ones when the list only grew at
  its end (`buildListItems` in `messageGroups.ts`, `lookAt` and `sumSlots` in
  `messageWindow.ts`), and nothing else walks the history per render. (The DM view's own list,
  `DMChatView.tsx`, still maps its history per render.) Each message's rendering is remembered per
  message object and per render context by value, so a list mounted again or a DM switched back
  to renders nothing anew.
- Message text is stored and sent as typed. `src/lib/markdown.ts` parses Discord's formatting (bold,
  italics, underline, strikethrough, spoilers, headings, lists, quotes, code, masked links) in linear
  time, and gives the plain text that notifications, reply quotes and previews show (`plainTextOf`:
  no marks, each spoiler as "Spoiler"). `src/components/chat/renderMessage.ts` draws it as HTML,
  everything escaped, once per message, for channels, DMs and search results alike.
- Masked links (`[text](https://...)`) carry no `target`, so the shell's own link handler, which
  opens `target="_blank"` http links from a click on the page, leaves them alone. One capturing guard
  for the window, `MessageGuard` (`src/components/chat/formatting/`, mounted in MainLayout), takes
  every click, Enter, middle click and drag on one before anything else hears it: the webview never
  follows it, and the "Open link" dialog shows the whole address before `openExternal` opens it.
  The same guard reveals spoilers; what was revealed is kept per message for the session
  (`formatting/spoilers.ts`), so rows the list mounts again keep it.
- Popout windows load the bundle with `?popout=<kind>` (`screenshare`, from a stream tile) and stay in
  sync with the main window over Tauri events and a `BroadcastChannel` (`src/lib/broadcast.ts`).
- Unread badges follow the server's read state (`src/stores/chat/readState.ts`). On each connect the
  sidebar's channels take theirs from `GET /api/me/read-states`, filtered by this computer's mutes as
  live messages are (a muted channel shows no dot; its mentions count unless mentions are muted too);
  the open channel is left out. Reading the open channel acks its newest message about a second later,
  only while the window has focus and only when that moves the read point; Mark as read acks each
  channel's newest message too. A `read_state` from another device clears a channel's badges when it
  covers everything seen there, and otherwise asks for the counts again. Live messages count as before.
  The DM list shows no unread, so DMs' read states go unused here.
- Notification settings are kept on the server as well (`src/stores/notificationSync.ts`, started with
  the gateway after sign-in). On each connect the server's copy replaces this computer's; a change is
  saved a moment after it is made (once for a run of changes); a save on another device arrives as
  `notification_settings` and is taken at once. The store's own persisted copy stays, for when the
  server can't be reached. The first time, a server that has none takes this computer's settings, if
  it has any of its own; a server from before keeps nothing, and the settings stay this computer's.

## Desktop shell (`src-tauri/`)

Tauri 2 loads the Vite dev server in debug builds and the bundled `dist/` in release builds, in a
frameless window with the client's own title bar. The shell adds the shell (open URLs), updater
and notification plugins, plus these commands:

| Command | Purpose |
| --- | --- |
| `update_status`, `update_check_now`, `update_restart`, `update_set_channel` | Updates ("Updates", below): where they stand (also sent as `update-status` events), a check now, "Restart to update" (refused during a call), and the stable or beta channel, kept for the next launch |
| `open_popout_window` | Opens or focuses the `popout-<kind>` window |
| `get_system_idle_ms` | Time since the last input anywhere on the system (`GetLastInputInfo` on Windows, CoreGraphics on macOS); drives automatic idle status |
| `detect_activity` | Matches running processes against known games and Spotify; the client polls it every 15 seconds while in a voice room and publishes the result as the user's activity |
| `device_name` | The computer's network name, for the account's list of computers (`docs/E2EE.md`, "Computers") |
| `start_global_key_listen`, `stop_global_key_listen`, `global_key_status` | Every keybind while Flux is unfocused (push to talk, push to mute, toggle mute, toggle deafen, watched as one set of `bindings`): a low-level keyboard/mouse hook on Windows, a listen-only Quartz event tap on macOS (it is handed a copy of each event and can't swallow or hold one up). A hold's press moves the key's own layer of the voice engine's gate directly (never the mute); every report goes over the channel the main window's page hands the command (`onKey`, `src-tauri/src/hold_channel.rs`), never as an app event: any page or frame allowed to emit events could fake one. The page only shows a hold's reports (the engine has them already) and runs a toggle's, once a press, unless the window has the focus and toggles itself. On Windows the hook callback only records a match and hands it to a worker thread (Windows silently removes a low-level hook whose callback runs past `LowLevelHooksTimeout`), keys are matched by scan code, the position `KeyboardEvent.code` names (`src-tauri/src/scan_codes.rs`), not by the layout's virtual key, and the worker reads the key's state every 10 ms while it watches one, so a press or release the hook missed still counts and a hook that keeps missing presses is installed again. On macOS a hold the tap may not have seen end is checked against the hardware four times a second while it lasts, when another app comes to the front, after waking and when the tap comes back, and let go when the Mac sleeps or the session is switched away from. `global_key_status` is what the hook heard since it started, for Settings, "Copy diagnostics" |
| `global_key_access`, `open_global_key_settings` | macOS only: whether Flux may hear keys while another app is in front (Input Monitoring, or Accessibility, which covers it), asking the person only when push-to-talk is turned on (macOS shows its alert once ever); and System Settings at Privacy & Security, Input Monitoring. Without it the tap isn't made, the window's own key events serve, and Settings says so (Voice & Audio, Keybinds) |
| `voice_*` | The native voice engine (next section): `voice_join`, `voice_leave`, `voice_set_muted`, `voice_set_hold` (the bound hold key, as the app window saw it), `voice_set_deafened`, `voice_set_participant_volume`, `voice_set_bitrate`, `voice_set_e2ee_key`, `voice_set_send_key_index`, `voice_configure` (devices, noise suppression, echo cancellation, gain control, gating, volumes, the input mode), `voice_devices`, `voice_mic_test`; everything it reports arrives as `voice-event` events. `voice_join` connects only to the app's own LiveKit: a `ws:`/`wss:` server the window's `connect-src` names (the server's name over `wss:` in release builds, the local LiveKit in development) |
| `stream_*` | The native stream (`docs/STREAMING.md`): `stream_caps`, `stream_list_targets`, `stream_thumbnails` (at most 1920 pixels square), `stream_open_permission_settings`, `stream_start` (to the app's own LiveKit only, as `voice_join`), `stream_stop`, `stream_set_key`, `stream_set_send_key_index`, `stream_set_codec`, `stream_set_upload_cap` |

The webview sends `Cross-Origin-Opener-Policy: same-origin` but no COEP header, so pages are not
cross-origin isolated and `SharedArrayBuffer` is unavailable; the chat's embedded players (YouTube,
Vimeo, SoundCloud) don't opt in to COEP. On Windows the shell registers its AppUserModelID so
toast notifications are attributed to Flux. On macOS, `Info.plist` adds the microphone and camera
usage strings and allows plain-HTTP loads, which release builds need while the server URL is
`http://`. Release builds have no web inspector; a build made to diagnose a problem gets it back with
the `devtools` feature (`npm run tauri build -- --features devtools`), and debug builds always have
it.

### Updates

Flux updates itself the way Discord does (`src-tauri/src/updater/`). The main window is
`create: false` in `tauri.conf.json`: the shell makes it, hidden, once it knows how the launch goes.

- **At launch** a small window of Flux's own, the splash (`splash.html`, `src/splash/`, 300 x 340,
  transparent: its page draws a rounded card with its shadow, which on macOS takes
  `app.macOSPrivateApi` and Tauri's `macos-private-api` feature, and on Windows WebView2's
  transparent background), says "Checking for updates…" while the shell asks the channel's `latest.json`, for at most 3
  seconds. Up to date, offline or slow, the main window shows as soon as its page has loaded and the
  splash closes. An update found is downloaded with its progress on the splash ("Updating Flux…
  42%"), installed, and Flux starts again on it, with nobody clicking anything. A download, signature
  or install that fails is logged, Flux opens as it is, and the next launch tries again. A download
  still going after two minutes, or with no bytes for 20 seconds, opens Flux and finishes in the
  background. The splash has no IPC: no capability names its window, and the shell hands it each step
  through the function its page defines.
- **While Flux runs** it checks every hour (two minutes after a launch that couldn't check, or at once
  from Settings, Updates, or when the channel changes), downloads what it finds and keeps it in the
  app's local data (`updates/`). Nothing installs while Flux runs: the update goes in at the next
  launch with no download, or when the titlebar's "Restart to update" is picked, which shows only
  outside a call and which the shell refuses during one.
- **Checks.** Only a newer version installs. Every package's minisign signature is checked against the
  key in `tauri.conf.json` (key id 642DD0E4D5917DC4) by the plugin as it downloads, and a kept one
  again before it installs. The stable channel is the endpoint in `tauri.conf.json`; the beta
  channel is the rolling `latest-beta` release's `latest.json`.
- **One installer at a time.** Every open Flux holds a lock in `updates/` shared, and a launch holds it
  alone while it checks, downloads and installs. A launch that finds it held alone quits (the other
  one opens Flux); one that finds it shared opens beside the open Flux without checking, since
  installing would close it. On Windows the installer runs after Flux has quit, so an install leaves
  a mark (`updates/installing.json`): for a minute another launch quits, and a launch after that on
  the old version says the update didn't finish and opens it.
- **Windows** installs in the updater's passive mode (`plugins.updater.windows.installMode`): the
  installer shows only its own "Updating Flux" page (docs/DESIGN.md, "Installers"), with no buttons,
  closes itself and opens Flux. Installs are per user (`installMode: currentUser`, the template's
  `RequestExecutionLevel user`), so neither passive nor quiet asks for an administrator; passive is
  chosen so the seconds between the splash closing and Flux opening show what is happening, and an
  installer error can be seen. **macOS** replaces the app from the `.app.tar.gz` and starts it again.
- **Debug builds** open at once and check only when asked, and never install (on macOS the plugin
  would replace the build's folder); `FLUX_LAUNCH_UPDATE=1` runs one as a release build does.
  `FLUX_SPLASH_PREVIEW=<folder>` shows the splash alone going through its steps and, on macOS, saves
  each as a PNG of the page as WebKit draws it; `FLUX_WINDOWS_AT=x,y` puts the windows there, takes no
  focus and shows no Dock icon, and with a preview folder the splash is clear and lets clicks through,
  so nothing appears to anyone at the Mac (`src-tauri/src/updater/preview.rs`). Release builds read
  neither.
- Apps up to 0.8.3 have the old way: a banner offering the update ("Flux 0.8.x is available"), and a
  restart. The release that ships this is the last one offered that way.

### Commands and permissions

Every command needs a permission: `build.rs` gives each one in `src-tauri/src/commands.rs` its own
(`allow-<command>`), so a command no capability grants can't be run from any window or frame. Two
capabilities grant them, each permission by name (never a plugin's whole default set):

- `capabilities/main.json`: the main window's own pages (`local`: no remote page gets anything) get
  every command, and the plugin calls the client makes: events (listen, unlisten, emit), its window
  controls (dragging, minimize, maximize, full screen, close, and titling the pop-out), zoom, the
  inspector's shortcut in builds that have one, opening URLs in the system browser, and
  notifications.
- `capabilities/popout.json`: pop-outs (`popout-*`, the screen share viewer) get the events they trade
  with the main window, and closing, titling and filling their own window. No command.

A frame of another site in the main window (a YouTube, Vimeo, SoundCloud or Spotify player) is remote
to Tauri, so it gets nothing, though on Windows WebView2 runs Tauri's bridge in every frame. Tauri
counts every scheme an app registers as local, though (Flux registers none), so each command also
checks the caller's origin
(`src-tauri/src/ipc_origin.rs`) and runs only for `tauri://localhost` (`http://tauri.localhost` on
Windows) or, in development builds, the dev server. `src-tauri/src/acl_tests.rs` keeps the list, the
handler, the capabilities and the client's calls in step, and asks through Tauri's IPC (its mock
runtime, with these capabilities) that pop-outs and players' frames are refused.

### Content Security Policy

`app.security.csp` in `tauri.conf.json`, which Tauri sends with the bundled pages:

| Directive | Allows | For |
| --- | --- | --- |
| `default-src` | `'self'` | Anything not named below. |
| `script-src` | `'self' 'wasm-unsafe-eval'` | The app's own modules; compiling the call encryption's WebAssembly (`crates/flux-e2ee`). No `eval`, no inline or remote script. |
| `style-src` | `'self' 'unsafe-inline'` | The stylesheets, and React's `style` attributes. The built pages have no `<style>` element, so Tauri adds no nonce that would void `'unsafe-inline'`. |
| `img-src` | `'self' data: blob:`, the server, `i.ytimg.com` | The emoji images and the picker's sprite sheets, which ship with the app (`public/emoji`, `public/emoji-sprites`); attachments, avatars, custom emoji, embed media and the library's covers (all through the server); YouTube thumbnails; upload previews. |
| `media-src` | `'self' blob:`, the server | Video and GIF attachments and embeds, sounds, room music. |
| `font-src` | `'self' data:` | The bundled fonts. |
| `connect-src` | `'self' ipc: http://ipc.localhost`, the server and the other voice servers over https and wss | The API, the gateway and LiveKit (`/rtc`, on the server's name and on each of `src/lib/voiceHosts.ts`), Tauri's IPC (`ipc:` on macOS and Linux, `http://ipc.localhost` on Windows). |
| `worker-src` | `'self' blob:` | LiveKit's frame encryption worker. |
| `frame-src` | the players' hosts | The chat's YouTube (`www.youtube-nocookie.com`, `www.youtube.com`), Vimeo, Spotify and SoundCloud players (the hosts `embeds/layout.ts` allows). |
| `object-src`, `base-uri`, `form-action` | `'none'`, `'self'`, `'none'` | Nothing else. |

`devCsp` is the same for development with the local servers instead: the dev server
(`ws://localhost:1420` for its reloads), the API and gateway on 3001, LiveKit on 7880, and
`'unsafe-inline'` scripts for the React refresh preamble. With `devUrl` Tauri doesn't serve the pages,
so the Vite dev server sends it (`vite.config.ts`), its ports following `VITE_PORT` and the API's.
`src/lib/__tests__/csp.test.ts` keeps both in step with the hosts the code loads from.

## Native voice engine (`crates/flux-voice`, `crates/flux-audio`)

The desktop app splits voice the way Discord does: the UI stays in the webview, voice runs in a native
engine in the Tauri process, and the webview never captures, publishes or plays voice. The engine is
`crates/flux-voice` (device audio, mixing, the LiveKit transport) on top of `crates/flux-audio` (the
capture chain). Everything runs locally; nothing but the LiveKit server is contacted at runtime.

```
mic ─► device callback ─► ring ─► capture thread: resample to 48 kHz ─► flux-audio
       (80 Hz high-pass + AEC3, AGC2, noise model, limiter, Silero VAD on the result)
       ─► gate with 80 ms pre-roll ─► NativeAudioSource (libwebrtc's own AEC/NS/AGC off)
       ─► Opus (DTX while the gate is closed) ─► SFU

SFU ─► libwebrtc (NetEq, Opus) ─► NativeAudioStream per remote track ─► ring per source
    ─► playout thread: concealment and time-stretch per source, per-user gain, mix,
       master volume / deafen, limiter
       ├─► flux-audio render sink: the echo reference, exactly what is played
       └─► resample 48 kHz to the device rate, with clock drift correction
           ─► device ring ─► device callback (copies) ─► speakers
```

- **Threads.** The OS audio threads run the device callbacks, which only copy samples through lock-free
  rings and wake a worker: no locks, no allocation, no processing. Two workers run at real-time
  priority (the Mach time-constraint policy on macOS, MMCSS "Pro Audio" on Windows): the capture
  thread runs the flux-audio engine and hands each 10 ms frame straight
  to the LiveKit source (no queue: the microphone's clock paces the stream), and the playout thread
  mixes. A device thread owns the cpal streams (10 ms buffers where the device allows): it switches
  devices mid-call, falls back to the system default when a chosen device disappears (and back when it
  returns), follows the default device when none is chosen, and keeps AEC3's delay hint at the measured
  latencies. A small Tokio runtime runs LiveKit (signalling, room events, one task per remote track)
  and a 20 Hz ticker for speaking indicators and stats, which sleeps while neither a call nor the mic
  test runs, so the idle app is not woken.
- **Playout.** The playout thread renders just in time: it wakes a couple of milliseconds before each
  output callback is due (the lead, raised automatically if a callback ever finds nothing rendered, up
  to 30 ms of read-ahead) and renders what that callback takes plus 1 ms. Remote audio arrives in 10 ms
  blocks on libwebrtc's playout clock: the SDK's synthetic audio device pulls every NetEq on a 10 ms
  timer of its own, with no way to drive that pull from the output device, so the clocks differ and the
  resampler to the device rate runs a critically damped PI loop on the source buffers (at most 0.3 %,
  inaudible). Each source's target fill follows the jitter its audio shows: nearly the deepest dip of
  the last few seconds plus 3 ms, at least 10 ms, lifted at once by a shortfall's depth (a lift that
  halves every second). A source that runs dry is concealed (its last pitch period repeated, then
  faded) and crossfaded back when audio returns, never cut to silence; one that holds too much has
  time removed by WSOLA splices in pauses or on whole pitch periods, one that runs low gets a period
  repeated. The output limiter works like AGC2's (a sub-block envelope, the gain interpolated per
  sample, never stepping) and leaves audio under its ceiling untouched. The mic test's loopback is
  mixed in but kept out of the echo reference, or the canceller would remove the user's own voice.
- **Voice gating.** Silero VAD v5 (MIT, embedded) judges the fully processed signal, so noise the model
  removed cannot open the gate and AEC3's leftovers rarely do. The gate holds 250 ms after speech;
  while it is closed the source gets digital silence and the microphone is published with Opus DTX,
  which stops the packets (one every 400 ms) without the track looking muted. The last 80 ms of audio
  wait in a pre-roll buffer and go out first when the gate opens, so the first syllable is not cut by
  the detector's own delay; receivers absorb the 80 ms by skipping comfort noise.
- **Noise suppression.** DPDFNet-2 is the one noise model, and settings turn it on (the default) or
  off. On the full capture chain it scores DNSMOS OVRL 2.63 on the DNS5 headset set and keeps speech
  intact under keyboard noise (typing 2.17, the raw microphone's 1.80). It costs about 1.35 ms per
  10 ms frame on an M4 Pro and 1.15 ms on a Ryzen 9 9950X3D (one thread, the capture thread) and
  adds 50 ms of delay. As tract builds it, it cost 2.45 and 2.85 ms. Its intra-frame GRUs (a
  bidirectional 64-unit GRU across the bands of every frame, 352 steps per frame) run natively
  (`ns/gru.rs`) rather than as tract Scans, whose per-step machinery was nearly half the model's
  time, and its 71 broadcasting element-wise ops (layer norms, ReLUs) as plain loops
  (`ns/broadcast.rs`) rather than ndarray's per-element iteration, a third of what was left on
  x86-64. Both compute what tract does in the same order, and each node is swapped only after both
  gave the same bits on the computer it runs on, so the output is bit-identical:
  `crates/flux-audio/scripts/ns-check.sh` compares every output sample, of the model and of the whole
  capture chain, over the 38 DNS5 headset clips, digital silence, a full-scale clipped tone and a
  microphone's noise floor (on another computer over SSH too). On macOS tract runs its NEON matrix
  kernels rather than Apple AMX (`third_party/tract-linalg`): for these small, one-frame-at-a-time
  matrices AMX was a third slower, with identical output. Its weights (Apache-2.0, 10.5 MB) ship as a
  bundled resource; `src-tauri/build.rs` puts them in `src-tauri/resources/models` at build time
  (copied from `$FLUX_AUDIO_MODELS_DIR` or downloaded once from a pinned revision and checked by
  SHA-256). Nothing stands in for it. When it cannot load (its file is missing or damaged), calls
  and the mic test go on without noise suppression for the rest of the session: the first time a
  call or the mic test runs that way a notice says so, once a run, and Settings, Voice says why
  under the switch; turning it off and on again tries again. Nothing else turns it off: however
  slowly it runs, only the user's own switch does. DPDFNet-2 runs while muted and deafened too,
  about nine tenths of a call's CPU; pausing it then is still open. Turning it on or off crossfades
  without clicks. Settings once
  also offered DeepFilterNet3, RNNoise and WebRTC's statistical suppressor; a saved choice of any of
  them means noise suppression on, and Off picked by hand stays off.
- **Starts and switches.** A neural model that has not heard the stream yet starts too quiet: until
  its recurrent state and running feature normalization have settled it takes some speech for noise.
  On the DNS5 headset clips a new DPDFNet-2 is 14 to 26 dB under its steady speech level in the first
  300 ms (60 dB on some clips until 500 ms). At the start of a call or
  the mic test the model is heard from its first frame all the same: noise is removed from the start,
  and the first words can come through quieter. An RNNoise stand-in heard until the model had settled
  kept the first words at their level but let more noise through (between words about -60 dBFS
  against DPDFNet-2's -90, median); it was taken out, full noise removal from the first frame coming
  first. Starting a model from a saved or kept state, or from a normalization estimated on the first
  frames, was measured and rejected: none became bit-identical (still up to -70 dBFS apart after a
  minute), and a state from another recording left some clips 60 to 90 dB too quiet for seconds.
  Turning noise suppression on during a call keeps the sound as it was until DPDFNet-2 has settled
  (2 s; `ns/switcher.rs`), then crossfades; having run on every frame since, it sounds from then on
  exactly as if it had been on all along. Turning it off crossfades after 200 ms.
- **The model is built at launch and stays loaded.** The web client sends its saved settings as it
  starts; from then on, while noise suppression is on, the voice client keeps DPDFNet-2 built
  (`voice_configure` calls `prepare_noise_model`). It builds it on a thread of its own, off the UI
  and audio threads (about 0.5 s of one core), and turning noise suppression on before a call
  builds it the same way. Nothing is built before the webview has loaded, by when the
  window is already up, so the app opens as fast as before. After a call or the mic test the engine
  hands its model back, reset to its built state; either way the model stays loaded (15 MB), and a
  call or mic test starts with it instead of building
  one. So every join skips the build, the first one included: with DPDFNet-2 about 210 ms instead of
  560 (simulated devices, local LiveKit), the time a join takes with no noise model at all. A join
  that comes while the build is still running waits for the rest of it rather than building a
  second copy. Turning noise suppression off or leaving the app frees it.
- **The web client's side.** In the desktop app the voice store gets tokens from the server, hands the
  voice-room token to `voice_join`, and joins only the screen room itself, at the same time: the
  call is on once the engine's join returns, and screen shares show once the screen room is in.
  Participants, speaking indicators and disconnects come from the engine's `voice-event` stream;
  mute, deafen, volumes, bitrate and audio settings go to it as commands.
- **One AudioContext in the webview** (`src/lib/audioContext.ts`), made once the app is idle after
  starting (a context costs Chromium's main thread about 100 ms to make): interface sounds and
  chimes, the lobby music, the sound previews in settings and screen share audio all play through
  it. The screen room gets it as `webAudioMix`, so livekit-client makes no context of its own and
  plays each screen share audio track through it, by way of a gain of the webview's that carries
  that person's volume times the call's level. Room music, soundboard clips and intro and exit
  sounds play their elements through it too (`src/lib/elementGain.ts`: fetched with CORS, which the
  server allows the app's origins, so Web Audio may hear them), each through a gain of its own that
  can go above 1. Whatever plays holds the context; with nothing held it is suspended, and its
  audio thread sleeps.
- **The call's level** (`src/stores/voice/output-level.ts`). Voice & Audio's output Volume (0 to
  200%) is the master over everything the call plays, 0 while deafened by yourself or a moderator:
  the engine's voices (it takes the volume and the deafen itself, ramped across each block), the
  room's music (times the music volume, times its volume matching gain), soundboard clips and
  intro and exit sounds (times their own volumes, the ones playing included), screen share audio
  and the waiting-room loop. Every change glides there on the audio thread (a 25 ms time constant),
  so a slider, a deafen or a new value never clicks. Flux's own interface tones (chimes, ticks) keep
  their fixed quiet levels.
- **Sound on the chosen device** (`src/lib/audioOutput.ts`, `src/stores/voice/output.ts`). The
  engine plays voice on the output device chosen in settings; it plays nothing else (screen share
  audio is the webview's, on both platforms). Everything the webview plays follows the same device:
  the AudioContext above (stream audio, room music, the soundboard, intro and exit sounds,
  interface sounds and chimes, lobby music, previews) through `AudioContext.setSinkId`, and media
  elements (media in the chat, and the context's elements wherever there is no Web Audio) through
  `HTMLMediaElement.setSinkId` as they play. The device is the chosen
  one while the engine lists it, the system default otherwise (the engine's own fallback), found
  among the webview's outputs by its name; it follows a new choice, the engine's device changes and
  the webview's `devicechange` at once. WebView2 lists output devices with their names only to a
  page holding the microphone permission, so on Windows the shell grants it to the app's own
  origins as a stored state (`src-tauri/src/output_devices.rs`; no capture starts, and other sites'
  frames get nothing). The macOS webview (WebKit) has no `setSinkId` on an AudioContext and lists no
  output devices to a page that hasn't captured: there the webview's sound stays on the system
  default. Players framed from other sites (YouTube, SoundCloud) stay on the default everywhere.
- **Verification.** `cargo test -p flux-audio` and `-p flux-voice` cover the capture chain and the
  playout. The end-to-end harnesses the measurements here came from (two native clients through a
  LiveKit server with simulated real-time devices, a Chromium receiver, the mic test on the real
  devices) were removed once the work was done; `git log --grep 'native measurement examples'`
  finds them.

## Realtime gateway (`crates/server/src/ws`)

The gateway is one WebSocket per client at `/gateway`. Messages are JSON objects tagged by a snake_case
`type`; the client-side union is in `src/types/shared.ts`, the server side in `ws/events/`.

- **Client to server:** sending, editing and deleting channel messages (a poll is sent as a message),
  typing, reactions, channel subscriptions (`join_channel`/`leave_channel`), read points (`ack`), DMs,
  voice room join/leave, status and activity updates, room knocks, soundboard plays, the calls' MLS
  messages (`e2ee_*`, see `docs/E2EE.md`), pinning
  (`pin_message`/`unpin_message`), forwarding (`forward_message`), poll votes and ending a poll
  (`poll_vote`, `poll_end`), and `ping`.
- **Server to client:** the resulting messages, edits, deletions, reactions and typing; the user's own
  read points (`read_state`) and notification settings saved on another device
  (`notification_settings`); presence; room
  occupancy (`voice_state`) and room events (created, deleted, locked, knock, invite, forced move);
  member, profile, channel and server updates; threads started, changed and deleted (`thread_*`, see
  "Threads"); sticker set changes (`stickers_changed`); each voice room's music (`music_state`, to the
  people in it); soundboard plays; the calls' MLS messages, relayed in order; DM key changes
  (`dm_key_changed`, `dm_key_backup_changed`, `dm_key_share`); pins (`message_pin`); polls' voter
  counts and results (`poll_update`, `poll_results`, to whom in "Polls").
- **Refusals** come back as an `error` event with a plain sentence and nothing else. The client logs
  them, except after a request the user should hear the answer to (pinning, forwarding): the next
  error within five seconds shows as a notice over the messages (`src/stores/chat/notice.ts`).
- **State.** `GatewayState` holds the connected clients, which channels each one subscribes to, who is
  in which voice room, and room cleanup timers. All of it is in memory and resets with the process.
- **Keepalive.** The server sends every connection a WebSocket ping every 30 seconds and closes one it
  has heard nothing from (no frame of any kind, a pong included) for 75 seconds, as a disconnect: a
  phone that slept or changed networks without closing would otherwise look connected, and keep its
  own notifications from being sent. A connection that falls 8 MB behind on its events is closed too
  (`ws/gateway/outbox.rs`).

Channel messages are written through the gateway: the server validates and stores them, then broadcasts
them to the channel's subscribers. A client without a socket (the iPhone's reply from a notification)
sends with `POST /api/channels/{id}/messages` instead, which answers 201 with the message as history
gives it and broadcasts it the same way (`src/sending.rs`). Loading history, search and everything else
go through REST.

A send may carry a `nonce` (1 to 64 of `[A-Za-z0-9_-]`; anything else is ignored), which makes it safe
to repeat. Its `message` event carries the nonce to every subscriber. For two minutes the server
remembers which message each user's nonce stored: the same nonce again, over the gateway or REST,
stores nothing and answers with that message, its `message` event to the sending connection only (or
200 over REST). A refused send answers `error {message, nonce}` to the sender. Two sends of one nonce
at once store one message; the second waits for the first and gets it back.

## Messages, files and search

- **Text channels** are stored in plaintext. That is deliberate: it enables server-side full-text search
  with SQLite FTS5 (`messages_fts`), with filters for sender, channel, content type, mentions and dates
  (`src/routes/messages/search.rs`). Words match what messages say; the index also holds each message's
  id, which deleting a message finds its row by, and search never matches those. A search for words
  alone looks first at the newest 400 index rows that match: those hold the newest 50 results whenever
  at least 50 of them are of messages never edited (an edit indexes its message anew), and otherwise
  every match is read. A mentions filter is narrowed by the index to the messages with the name's words,
  then `@name` is matched in their text. History pages are 50 messages, by cursor. A client catching up after a gap asks for what came
  after a time instead (`?after=<createdAt>`): up to 100 newer messages, oldest first, in the same
  page shape (polls as the reader may see them, the threads messages started), `cursor` then being
  the newest one's `createdAt` for the next `after` (`after` goes alone: with `cursor` or `back_to`
  it is a 400). `GET /api/messages/{id}` gives one message as history does, with its reactions, its
  channel's name and its sender, to members of its channel only (404 to anyone else).
- **Jumping to a message** (from a pin or a search result) is `jumpToMessage` in the chat store
  (`src/stores/chat/jump.ts`): it opens the channel, loads the history back to the message, and the
  list brings it into view and flashes it. The history comes in one request,
  `GET /api/channels/{channelId}/messages?cursor=<oldest held>&back_to=<the message's createdAt>`:
  every message between the two and 25 before the target, at most 1000 (the newest of them, so the
  answer always joins on; a message further back takes another request). The list stays one
  unbroken run down to the newest message. A message no longer there ends the jump with a notice.
- **Pins.** The owner and admins pin up to 50 messages per channel; everyone in the channel sees
  them. A pin is two columns on the message, `pinned_at` and `pinned_by`, so history pages and search
  results carry it. `pin_message` and `unpin_message` go over the gateway (role and membership
  checked there, in one statement against the limit); the channel's subscribers get `message_pin`
  (`pinnedAt` and `pinnedBy`, both null on unpin). `GET /api/channels/{channelId}/pins` lists a
  channel's pins with their attachments, the latest pin first, members only, from a partial index
  (`idx_messages_pinned`). A deleted message leaves the list with its row. DMs have no pins yet.
- **Forwarding.** Anyone who can read a channel message forwards it into a text channel of the same
  server, that channel too (`forward_message`, both channels checked on the server). As in Discord,
  the forward is a new message by the forwarder: its `forward` column holds a snapshot of the
  original (id, channel, author, text, time, edit time, files and embeds; a forward of a forward
  keeps the first original's), and its `content` the same text with every mention defused (a word
  joiner after the `@`, as reply quotes have), so search finds it, older apps show it, and nobody
  is pinged again. Apps show the snapshot. Its files are its own: new attachment rows whose files are
  hard links to the original's under `UPLOAD_DIR` (copies where the file system can't link), so it
  keeps them when the original is deleted. It goes to the destination's subscribers as an ordinary
  `message` event, and can't be edited. Direct messages forward too (`docs/E2EE.md`, "Forwarding"): into
  a DM, the forwarder's app seals the forward like any DM, as text in a form any app reads, which this
  app shows as the frame (files stay behind); out of a DM into a channel, after a confirmation, with the
  snapshot the forwarder's app gives, which the server stores as told (`told`: it checks only that the
  message is in one of the forwarder's DMs) and apps show as the forwarder's word.
- **Attachments** are uploaded as multipart to `POST /api/upload`, written under `UPLOAD_DIR`, and served
  from `GET /api/files/{id}/{filename}`. Serving needs no session: the random attachment ID acts as the
  capability. Photos come at the size they are shown: with `?w=` (device pixels) a JPEG, PNG, WebP or
  BMP is served as a copy at the next of the media proxy's widths, made by the proxy's scaler
  (`embeds::resize`: JPEG at quality 80, PNG for transparency and flat graphics, never larger than
  the file, animated images whole) on its first request and kept under `UPLOAD_DIR/scaled`. The
  client lists those copies in `srcset`, with the photo's drawn width in `sizes`, so the browser
  loads the one its screen needs; `src` stays the file itself, which the image viewer, Open
  original, Open image and Save image take (`MessageAttachments.tsx`). A photo attached to the
  next message shows the same way in its 36 px chip (`MessageInput.tsx`).
- **Avatars and profile headers** come as data URLs in `PATCH /api/users/me` and are kept as files
  (`crates/server/src/profile_images.rs`): PNG, JPEG, GIF or WebP by their bytes, once per content,
  named by SHA-256 under `UPLOAD_DIR/profile-images`, served from `GET /api/profile-images/{name}`
  without a session and cached for good. The user's `image` and `banner_css` hold the path; every
  answer and gateway event gives it as an absolute URL on `PUBLIC_URL` (desktop 0.6.0 puts `image`
  straight into `<img src>`). The server moves the data URLs an older database holds into files at
  startup.
- **The lobby music** (the loop the desktop app plays to someone alone in a room) is the server's,
  not the app's: `GET /api/lobby-music.mp3`, without a session, cached for good
  (`crates/server/assets/lobby-music.mp3`, built into the binary). The app fetches it the first
  time it plays and keeps it in Cache Storage. A new recording gets a new address.
- **Link embeds** (`crates/server/src/embeds/`) are fetched by the server, from public addresses only, and cached in
  `link_previews`, for channel messages; a DM's links never reach the server (docs/E2EE.md, "Links and search").
  The server picks the links by `embeds::urls` (a masked link's address counts, `[text](<url>)`
  doesn't) and knows nothing of formatting, so the client shows only the embeds of links it draws
  outside a spoiler, before and after the server's embeds arrive (`visibleEmbeds`). Their images go through the server's media proxy, `GET /api/embed-media/{id}?w=`:
  each is fetched once and kept under `UPLOAD_DIR/embed-media`, and served at the width it is shown,
  which the client asks for in device pixels (rounded up to 64, 160, 320, 480, 640, 840, 1280, 1920 or
  2560; 840 without `w`). Each width is made on first request and kept beside the original: scaled
  down, never up, turned upright by its EXIF orientation, and re-encoded as JPEG, or as PNG when it
  has transparency or few colours. An image no wider than asked for never gets lossier (a PNG may
  only be recompressed). Animated images, formats the server can't decode, images over 50
  megapixels and anything re-encoding wouldn't make smaller are served as fetched. Files nobody has
  rewritten in 30 days are deleted and fetched again when asked for. Videos stream through, and so
  do GIFs' media, which are never kept (GIFs, below). A GIF provider's links are read through its
  API, and its site is never fetched as a page.
- **Direct messages** reach the server only as ciphertext (next section). DM search therefore runs on the
  client: it fetches the newest 500 messages of the conversation, without the search words, decrypts them
  and filters locally.
- **Read state** (`src/read_states.rs`) is kept by the server, so reading on one device clears unread on
  the others and a phone's badge can be counted. Each person has a read point per text channel and DM
  (`read_states`): a message and its time. The gateway's `ack {channelId, messageId}`, or `POST
  /api/channels/{id}/ack {messageId}` for a client without a socket, moves it to that message, never
  back, and `read_state {channelId, lastReadAt, lastReadMessageId}` then goes to every connection of
  theirs. A person's baseline (`read_baselines`) is set the first time their read state is asked for or
  written; a channel without a read point reads as read up to it, so nothing old turned unread when
  this began, and a channel made later counts from its first message. `GET /api/me/read-states` lists
  every text channel and DM they can read with `unread` (a message from someone else after the read
  point) and `mentions`: in a text channel, how many of those mention them by the desktop's rule
  (`src/lib/mention.ts`: `@name`, `@everyone` or `@here`, any case, not glued to a word), counted over
  at most the newest 500; in a DM, every message of the other person's after it, since a DM can't be
  read for mentions.
- **Notification settings** (`src/notification_settings.rs`) are kept on the server too, one document
  per person: the desktop's notification store as it persists (`src/stores/notifications.ts`), with
  the default level, each channel's and category's level (`all`, `only_mentions`, `none`, and
  `default` for a channel), mutes (Unix ms until, or -1 for good) and mention mutes. `GET
  /api/me/notification-settings` gives `{settings, stored}`, the defaults with `stored: false` for
  someone who never saved. `PUT` takes the whole document, refuses unknown values, ids over 64
  characters, maps over 500 entries and mutes that are neither a time nor -1 (400), and sends
  `notification_settings {settings}` to the person's connections on their other sessions (their other
  devices). The phone's pushes follow it.

## Push notifications (`crates/server/src/push/`)

The iPhone app is told of messages while it is away through Apple's push service (APNs).

- **Devices.** The app registers its device token with `PUT /api/push/devices/{token} {environment}`
  (64 to 200 hex digits; `sandbox` or `production`, the APNs environment it was built for), and
  `DELETE` removes one of the caller's. A device belongs to the session that registered it
  (`push_devices`, deleted with its session), so signing out stops that phone's notifications, as does
  its session ending: ended sessions are deleted every six hours, and a device on one gets nothing
  meanwhile. A token seen before under another session moves to the new one.
- **Who.** Someone is away when no gateway connection of theirs is open, or when their stored status is
  idle (the desktop sets it after ten minutes without input), so a desktop left open doesn't hold the
  phone's notifications back; never on Do Not Disturb. For a channel message, each member but the
  sender who has a device, is away and whose notification settings call for it: the channel's level
  (its own, else its category's, else the default, as the desktop resolves it) is `all`, or
  `only_mentions` and the message mentions them by the read state's rule; never while the channel or
  its category is muted, and a mention doesn't count where mentions are muted. A thread's message
  follows its channel's settings, and reaches those who follow the thread or are mentioned in it. For
  a DM, the other person, when away.
- **What.** Ids only, never a message's text: `{"aps": {"alert": {"body": "New message"}, "sound":
  "default", "mutable-content": 1, "thread-id": <channel or DM id>, "category": "message" | "dm",
  "badge": <the badge>}, "flux": {"kind": "message" | "dm", "channelId", "messageId"}}`. The app's
  notification extension fetches the message (`GET /api/messages/{id}`) and, for a DM, decrypts it
  on the phone; the alert's own words show only if it can't. The category gives the notification
  its actions either way.
- **The badge** (`read_states::badge`) counts as the desktop's badges do: mentions in every text channel
  and thread except where mentions are muted (a thread follows its channel's and that channel's
  category's), and every unread DM message. Each device keeps the badge it was last given
  (`push_devices.badge`). When a read point moves, on any device, each of the person's phones last
  given another count is sent `{"aps": {"badge", "content-available": 1}, "flux": {"kind": "read",
  "channelId", "lastReadAt"}}`: no alert, so nothing shows, and the app wakes to take back the
  notifications the read covers. Saving notification settings sends `{"aps": {"badge"}, "flux":
  {"kind": "badge"}}` the same way, since mention mutes change the count. `GET /api/me/badge` answers
  `{badge}`; the phone asks as it leaves the screen and sets its badge to it, and the server takes
  that session's phones to show it.
- **How.** HTTP/2 to `api.push.apple.com` or `api.sandbox.push.apple.com` by the device's environment,
  `POST /3/device/{token}` with `apns-push-type: alert`, `apns-priority: 10` and `apns-topic` (the
  app's bundle id), authorised by a provider token: an ES256 JWT (`kid`, `iss` the team, `iat`) signed
  with the .p8 key, used for 50 minutes. Apple answering 410, or 400 `BadDeviceToken` or
  `DeviceTokenNotForTopic`, deletes the device; other failures are logged and dropped, with no retries.
- **Settings.** `APNS_KEY_PATH`, `APNS_KEY_ID` and `APNS_TEAM_ID` turn it on, `APNS_TOPIC` names the app
  (`me.athion.flux` by default), and `APNS_ORIGIN` replaces Apple's hosts for tests (which run a stand-in
  that speaks HTTP/2 without TLS, `tests/common/apns.rs`). Without the key settings push is off, and the
  server says so once at startup.

## Polls

A poll is a channel message (`crates/server/src/polls.rs`, the gateway side in
`ws/handler/polls.rs`). DMs have none: the server can't read a DM, so it couldn't count one.

- **Data.** The message's `content` is the question, so search, notifications and older apps read
  it. `polls` holds the poll by its message (`message_id`, deleted with it): the question again,
  the answers as a JSON array, `multi`, `ends_at`, and `ended_at` once it has closed. `poll_votes`
  has a row per answer a voter chose (`message_id`, `user_id`, the answer's index, `created_at`),
  one row for single choice.
- **Posting.** `send_message` carries an optional `poll` (`question`, `answers`, `multi`,
  `durationHours`). The server checks it as the Create poll dialog does: a question of up to 300
  characters; 2 to 10 answers, trimmed, each 1 to 55 characters, none given twice (any case); a
  duration of 1, 4, 8, 24 (the default), 72 or 168 hours; no files. The message, its search entry
  and its poll are stored in one transaction and go out as the usual `message` event, the poll in
  it with no results. Its links aren't unfurled, and its text can't be edited (it is the
  question). Test deployments (as test-signup) also take `durationSeconds`, so tests can see a poll
  end.
- **Voting.** Anyone who can read the channel votes, with `poll_vote` (`messageId`, `answers` as
  indexes; a new vote replaces the earlier one, none takes it back), until the poll ends: the check
  that it is open and the write are one transaction, so no vote lands after the end, and a poll
  whose time is up counts as ended before its timer has recorded it.
- **Who sees what.** Each answer's count and who chose it go only to people who have voted, and
  to everyone once the poll has ended; how many have voted goes to everyone. The server keeps to
  this everywhere it hands out a poll:
  - History pages and search attach each message's poll as its reader may see it (`question`,
    `answers`, `multi`, `endsAt`, `ended`, `voterCount`, and `results` per answer, `count` and
    `voterIds`, only for a voter or at the end), all of a page's polls from one query
    (`polls::attach`). `GET /api/messages/{id}/poll` answers the same. A list that doesn't attach
    polls shows a poll as its question, never its results.
  - After a vote the voters' connections get `poll_results` (each answer's votes and the voter
    count), only voters still in the server; then everyone subscribed to the channel gets
    `poll_update` (`voterCount` alone). Someone who took their vote back gets `poll_update` with
    `voted: false` on all their connections, which takes the results off their screens.
  - At the end, early or on time, everyone subscribed gets `poll_results` with `ended: true`.
- **Ending.** The author, or an admin, ends a poll early with `poll_end`. Each open poll has a
  timer of its own that ends it at `ends_at` (a task asleep until then, not a polling loop); the
  timers live in memory, so the server sets them again at startup, and one whose time passed while
  it was down ends at once. The apps close a poll at its end themselves too, and ask
  `GET /api/messages/{id}/poll` if the results haven't come over the gateway.

## Threads

A thread is a conversation started from a text channel's message (`crates/server/src/threads.rs`,
routes in `src/routes/threads.rs`). Channels only: DMs are end-to-end encrypted and have none.

- **Model.** A thread is a channel of its own, as in Discord: a `channels` row of type `thread` whose
  `parent_id` is its text channel, so everything messages do (history pages, sending, editing,
  deleting, reactions, attachments, typing, search and the full-text index, the gateway's channel
  subscriptions and membership checks) works in it unchanged. The `threads` table adds what it
  started from (`starter_message_id`, unique: one thread per message, cleared when that message is
  deleted), who started it, when, its `message_count`, `last_message_at` and `archived_at`;
  `thread_members` says who follows it: whoever started it or posted in it, and whoever chose to,
  until it is archived.
  Deleting the parent channel deletes its threads with their messages and their rows in the search
  index (`db::delete_channel` follows `parent_id` down).
- **Routes.** `POST /api/channels/{channelId}/threads` (`messageId`, `name`) starts one: any member,
  from a message in a text channel (not a thread's, and never a DM's), with a name of up to 100
  characters, the start of the message by default (past a reply's quote). `GET
  /api/servers/{serverId}/threads` lists the active ones with the caller's `following`, or, with
  `archived=true`, a page of 25 archived ones (`cursor` for the next), either only one channel's
  with `channel_id`, and only those whose names hold `q` (SQLite's `LIKE`: ASCII letters in any
  case, `%` and `_` as typed). `GET /api/threads/{threadId}` gives one with its starter message, `PATCH` renames
  it (its creator or an admin) and `DELETE` deletes it (admins); `PUT` and `DELETE
  /api/threads/{threadId}/follow` follow and unfollow. `GET /api/servers/{serverId}/channels` never
  lists threads (older apps would show them as channels), and the channel routes don't edit, delete
  or reorder them.
- **Who wrote last.** A thread carries `recentSenderIds`: the last three people who wrote in it,
  each once by their latest message, the newest first, read from its messages
  (`idx_messages_channel_time`) wherever a thread is read, so a message or a deletion changes them
  in the same `thread_update` as the count.
- **History pages** attach each starter message's thread (`thread`: its id, name, count, last
  message time, archived, who wrote last and the rest), read per page in one query, as reactions
  are.
- **Gateway.** `thread_created`, `thread_update` (the whole thread: name, count, last message time,
  who wrote last, starter, archived) and `thread_deleted` go to the server's members. A message in a thread updates
  the thread's count and last message time in the same write as the message, and the sender follows
  it; the `thread_update` for that goes to the parent channel's subscribers, who show it under the
  starter message, before the message goes out. Deleting a message counts it out the same way. A new
  thread, and one a message brings back from the archive, gets the parent channel's subscribers as
  its own at once, so they hear its messages before their own `join_channel` arrives.
- **Cleaning up.** So the lists never pile up, and without deleting anything anyone wrote, each
  server cleans up its old threads unless its admins turn it off (`servers.thread_cleanup`, on by
  default; `PATCH /api/servers/{serverId}` with `threadCleanup`, admins only, recorded in the audit
  log as a `server_update` and announced in `server_updated`). A sweep (`threads::clean_up`, run by
  `threads::spawn_archiver`) archives a thread after a while without a message, by how alive it
  was: two messages or fewer, a day; twenty or more, a week; the rest, three days. Archiving ends
  following it for everyone (its `thread_members` go), so old threads leave no unread marks;
  posting in an archived thread reopens it, and the one who posts follows it again. A thread with
  no messages is deleted a day after its last (or its start), only if it still holds none at that
  moment; the message it started from stays and loses its line. The members hear a `thread_update`
  or a `thread_deleted`. The sweep looks every quarter of the base time, at most every ten
  minutes. The base time (three days) is `THREAD_ARCHIVE_AFTER_SECS` (259200), which tests and
  test stacks shorten; the day and the week are a third of it and seven thirds of it. With the
  setting off nothing is archived or deleted on its own.
- **The app.** `src/stores/chat/threads.ts` keeps the open server's threads, the ones the user
  follows, and the side panel's own messages, reactions, paging and uploads, apart from the
  channel's. `events.ts` hands it a thread's messages; edits, embeds, deletions and reactions reach
  the panel through the same handlers as the channel's list. The panel is the same `MessageList` and
  `MessageInput`, given the thread's conversation in place of the channel's, so its rows, grouping,
  replies, reactions, editing and composer are the channel's own. The app subscribes to the active
  threads as to text channels: when a server opens, on reconnect, and when one is started or reopened.
- **Unread and notifications.** A thread's marks live with the channels' (`unreadChannels` and
  `mentionCounts`, by thread id), never on its channel. A message marks a thread unread only if you
  follow it, unless its channel or category is muted; a mention of you counts in any thread unless
  mentions are muted there. Desktop notifications follow the same lines (any message in a thread you
  follow, a mention in another), silenced by the channel's or category's mute, the channel set to
  nothing, and do not disturb. Opening a thread marks it read.

## Moderation

"Admins" are a server's owner and its admins (`membership::is_admin`).

- **Messages.** Authors delete their own messages, and admins delete anyone's in their server's
  channels (`delete_message` in `ws/handler/chat.rs`); the deletion reaches the channel like any
  other. Only the author edits a message.
- **Removing members.** `DELETE /api/servers/{serverId}/members/{userId}`: the owner removes anyone
  but themselves, admins remove members (not other admins or the owner). A removal and a leave
  (`DELETE .../members/me`) end the same way (`depart` in `routes/servers/members.rs`): the
  membership goes, the person is taken out of any of the server's rooms as if they had left it, and
  their connections' subscriptions to its channels are dropped. A subscription is checked when it
  is made and once more right after, so one made during a removal can't outlast it. Then everyone,
  their own connections included, gets `member_left`; their app drops the server, hangs up its call
  and opens their direct messages. Sign-in never adds an existing account to a server, so
  someone who left or was removed comes back only with a new invite, as a new account.
- **Nicknames.** `PUT /api/servers/{serverId}/members/{userId}/nickname` with `{"nickname": ...}`,
  as Discord's: what the server calls someone instead of their username, kept on the membership
  (`memberships.nickname`, so it goes when they leave). Everyone sets their own; admins set or
  clear other people's with removal's rules (admins members', only the owner an admin's, nobody the
  owner's). It is trimmed, 1 to 32 characters (counted as characters), with no control characters
  or direction overrides and something that draws; empty or `null` clears it. The answer is the
  nickname as kept. Members come with theirs (`nickname`, left out when there is none), and a
  change reaches everyone as `member_nickname_updated` (`nickname` null once cleared). The desktop
  app shows it wherever the server shows the person (messages, the rail, rooms, calls, mentions,
  typing, threads, room music) and the username where Discord does: the profile card and the
  mention suggestions; direct messages and the account keep the username. Messages still mention
  `@username`, so mentions reach the person whatever they are called.
- **The audit log** (`crate::audit`, table `audit_log`) records what admins do: role changes,
  nicknames set on someone else (`member_nickname`, from and to), removals, moving someone into
  another room; creating, editing (name, bitrate, lock) and deleting
  channels and categories, and reordering them (one entry per reorder); deleting someone else's
  message, pinning and unpinning messages, and ending someone else's poll early (`poll_end`), each
  by the message's author and channel or thread, never its text (a poll's question is its text);
  custom emoji added and deleted; stickers added, renamed and deleted; soundboard sounds added,
  edited and deleted; renaming the server and turning its thread cleanup on or off. Each entry holds who acted, the action, the target's
  kind, id and name at the time (so it still reads after a rename or a deletion) and details as
  JSON (old and new values, a deleted category's channels, a thread's channel). A route calls
  `audit::record` once its change has succeeded; recording never fails the action, it only logs.
  What anyone may do, or what happens on its own, isn't recorded: a room's runner opening,
  renaming, locking or closing it, empty rooms cleaned up, threads started, renamed by whoever
  started them, or archived or deleted by the cleanup, a poll's author ending it. An admin changing or deleting a
  room someone else runs is, and an admin renaming or deleting a thread someone else started: a
  thread is a channel, so those are `channel_update` and `channel_delete` with the target kind
  `thread`.
- **Reading it.** `GET /api/servers/{serverId}/audit-log`, for admins (403 for anyone else): newest
  first, 50 at a time, `cursor` the last entry's id; `action` takes one action or several
  (comma-separated) and `actor` a user id. Each entry comes with the actor's name and avatar
  (absolute, like every profile image), and the page with everyone who appears in the log (for the
  who filter) and `retentionDays`. Times are UTC with microseconds, all one width, so text order is
  time order; entries made in the same instant are ordered by id. Indexes on (server, time),
  (server, actor, time) and (server, action, time) keep each filter on an index from the cursor down.
- **Retention.** Entries are kept for 90 days. One statement deletes older ones, reading the
  (server, time) index from each server's oldest entry, at startup and every six hours.

## End-to-end encryption

All cryptography runs in the clients. DMs use Web Crypto (`src/lib/dm-keys/`, `src/lib/crypto.ts`,
`src/stores/crypto.ts`); calls use MLS (`crates/flux-e2ee`, `src/lib/e2ee/`). The design of both, with
every format, is in `docs/E2EE.md`.

**DM keys.** Each account has one ECDH P-256 DM key, held by every computer it uses, in a key ring that
also keeps every earlier key (IndexedDB `flux-dm-keys`, a record per user id). The server keeps the
public keys each user has had (`dm_public_keys`, 256 at most) and each account's ring, sealed with a
random backup key that the account's vault key seals (opened with the password; the server keeps
it sealed, `docs/E2EE.md`, "The password"), and each computer's device key too
(`dm_key_backups`, versioned, written only over the version its writer read, the newest eight kept).
Every version is signed by the computer that wrote it, and a computer takes a new backup key only from
a version signed by one of the account's computers it trusts. Its own device keys can't be exported
from the webview. A new computer joins by signing in with the password, which is all it takes; the
app sends only a key derived from it (Argon2id, then HKDF), never the password. Removing a computer,
confirmed with the password, gives the account a new key and backup key, and signs that computer's
sessions out (a session is one computer). Settings holds the computers, Start over and Change
password.

**Direct messages.** Both sides derive the same AES-256-GCM key: HKDF-SHA-256 over the ECDH shared
secret of one key of each, with the DM channel ID as salt and `flux-dm` as info. Each message is
encrypted with a random 12-byte IV, and `base64(iv || ciphertext || tag)` is sent and stored as
`ciphertext`. The client always sends `mls_epoch = 1`, a leftover name; nothing is shown as text
without encryption. Reading tries every key that might open a message: each of this account's keys
with each key seen for the other person, plus conversation keys they re-shared after starting over; a
message only a key never seen for them opens isn't shown. When a set-up contact's key changes, the
conversation says so, sends them nothing until the new key is accepted, and offers a 30-digit safety
code to compare (Verify shows it at any time). Servers and apps from before 0.7 keep working beside
these (`docs/E2EE.md`, "Moving from 0.6").

**Calls.** Voice and screen share are end-to-end encrypted with an MLS group per call
(`crates/flux-e2ee`, built to WASM for the webview) and LiveKit frame encryption with a key per sender,
rotated whenever someone joins or leaves. The server only orders and relays the group's messages
(`crates/server/src/e2ee.rs`); it never holds a key. The protocol, the call code and what people see
are in `docs/E2EE.md`. A voice join without `e2ee: 1` is refused, so a client that can't encrypt
can't join a call.

## Voice rooms and screen sharing

**Rooms.** The voice channels in the sidebar are rooms (`channels.is_room`), and any member can create
one. Its creator, or an owner or admin, can rename it and lock it; others then knock and wait for one
of them to accept. Any member can invite people into a room, and owners and admins can move members
between rooms. An empty room is deleted after `ROOM_CLEANUP_DELAY_SECS` (120 by default), and every
room is deleted when the server starts.

**Joining.** The client asks `POST /api/voice/token` for LiveKit access tokens. The server checks
membership and signs two JWTs for the self-hosted LiveKit server, both with the user's ID as identity:
one for the voice room (named after the channel ID, microphone only) and one for the screen room
(`<channel>:screen`, screen share and its audio). The desktop app's native engine joins the voice room
and its webview the screen room, so all screen shares live there. Pop-out viewer tokens only reach the
screen room. Tokens last ten minutes: they are for connecting, so a client asks for fresh ones for
every connection it makes itself, and LiveKit refreshes a connected participant's token during the
call, which its SDKs reconnect with. Someone who leaves a call (or is moved, removed, or has the
channel deleted) is taken out of its LiveKit rooms through LiveKit's RoomService, and the server sweeps
the rooms every 30 seconds for anyone else not in the call (`crates/server/src/voice_access.rs`;
`docs/E2EE.md`, "Who is heard").
The client then announces the join on the gateway. The gateway's occupancy list is what everyone's
sidebar shows, and the join and leave events trigger the users' intro and exit sounds. Deafen state
travels as LiveKit participant metadata in the voice room.

A gateway connection that drops while in a room (rather than leaving, being moved, or its room being
deleted) keeps its seat for 15 seconds, with no change anyone sees, so a phone switching networks
doesn't leave and rejoin. The same person joining that room again from a new connection within them
takes the seat back in its place in line, unannounced; with `resume: true` on the join it keeps the
call's encryption leaf too, so nothing re-keys. With no rejoin, they leave as they did at once before.
A connection whose session was signed out leaves at once. `docs/E2EE.md` ("How a change happens") has
the rules.

**Several servers.** A community can be run by several Flux servers, in different homes, each this same
program and able to do every job (`crates/server/src/peers.rs`). One is main: it signs people in and
holds the chat, the rooms, the permissions and every queue. `PEERS` lists the others, `MAIN_SERVER`
names the main one; the same on all of them, and changed by hand. Two servers that both think they are
main would each take messages the other never sees, so nobody but the people who run them sets it.

- *A server that isn't main* refuses everything a client asks (421, `reason: "not-main"`, with main's
  address), except the music's audio and covers and uploads, which clients come for with an address main
  gave them. It makes no accounts, runs no timers of the community's and removes nobody from calls: it
  can't know who is in one.
- *Between servers* every request (`POST /api/peer/...`) carries the key the two share, over https (or
  on one machine). Main asks for music, the others ask main for its data.

**The live copy.** Every server that isn't main keeps main's whole database and all its uploads, a
fraction of a second behind (`crates/server/src/live_copy/`), so that it can be made main when that one
is gone. It starts on its own once `PEERS` and `MAIN_SERVER` are set.

- *The database.* On main, triggers on every table note which row changed (`copy_log`: the table and
  the primary key, nothing of the content). A copy asks for the changes since the note it has
  (`copy_position`), main holds the request up to ten seconds until there are some, and answers with
  those rows as they are now, all read in one transaction. The copy writes them in one transaction,
  foreign keys off: what main's cascades removed is noted row by row. The search index is made anew from
  the messages. `music_loudness` stays each server's own.
- *A full copy* is taken by a new server, and by one whose place in the log is gone: after 200,000 notes
  (`KEPT`), after main ran without `PEERS`, after a backup was put back on main (each note carries a
  random mark, so this shows), and when a table is added. It gathers beside the old copy and takes its
  place at the end. What was there is first saved as `<database>.before-copy-<time>`; nothing deletes
  those files.
- *A main with no accounts is not copied* over a copy that has some: a main that lost its disk would
  otherwise empty its only copy.
- *Uploads* are fetched one at a time, newest first, at `COPY_FILES_KBPS`, and go on where they stopped.
  An attachment is checked by its length, a profile image by its SHA-256. Main's caches (embed images,
  scaled photos, music) are not copied, as they can be made again.
- *Who sends uploads.* Main, unless admins choose another (Server settings, Overview;
  `servers.file_server`). Then `GET /api/files/...` on main answers 302 to that server for each file it
  said it holds, while it is there. When it goes away main notices within 15 seconds and sends them
  itself; a redirect is kept for a minute at most, so a picture may fail to load that long. Requests
  from scripts (with an `Origin`) are always answered by main.
- *Files the main one lacks* and a copy holds are sent from there, whoever was chosen, and fetched back
  (`fetch_back`): a server made main in a hurry may not have had all of them yet.
- *Both must run the same version.* Their tables, unique indexes and data repairs are compared at each
  request, and a copy that differs stops until it is updated, then goes on. Tables and columns only an
  old database has are left out. Admins see how each copy stands in Server settings, Overview.
- *What this trusts.* The other server holds everything main does, live sign-ins included, and so does
  whoever has the key. DMs stay sealed, as on main.
- *Making a copy main* is done by hand for now. Stop main (or be sure it is off and stays off), set
  `MAIN_SERVER` to the new one on both, start the new one, then the old one, which becomes its copy.
  What the old one took in and never passed on is only in its `before-copy` file. Two servers that both
  run as main go separate ways, and nothing puts them together again. The apps still have one address
  built in, so they find the new main only once that name points at it.
- *Tested* by `crates/server/tests/live_copy_test.rs`, and with two real server processes, one killed
  and the other taking over, by `scripts/live-copy-test/run.mjs`.

**Voice servers.** Calls can run on more than one LiveKit, in different homes perhaps, each with its
own key pair and upload (`crates/server/src/voice_servers.rs`). The first is the one beside the server
(`LIVEKIT_*`), the others are listed in `VOICE_SERVERS`; with only the first, none of this does
anything. Owners and admins choose one for a room (its right-click menu; `channels.voice_server`) and
a default for the community (Server settings, Overview; `servers.voice_server`); whoever runs a room
can't. Nobody else sees a difference: `POST /api/voice/token` answers with the address and a token
signed with that server's key.

- *One call, one server.* Everyone in a call must be on the same LiveKit, so a call is placed when its
  first person asks for a token and stays there until it is empty (`channels.voice_on` keeps where,
  across a restart). A new default is for calls that start after it. A new choice for a room moves the
  call in it: the gateway sends everyone `voice_server_changed`, and the app connects again with a new
  token, keeping its mute and deafen, unannounced (`followVoiceServer`,
  `src/stores/voice/session.ts`). It is a second or two of silence, and a stream ends. The call's
  encryption group starts afresh.
- *One that is down* is passed over: before placing a call the server asks the chosen LiveKit's API
  (two seconds at most, an answer kept ten), then the others in their order. It moves no call that is
  going on: when a voice server dies, those in the call are disconnected and join again elsewhere.
- *Which ones an app reaches.* The desktop app connects only to addresses it was built with (its
  Content Security Policy), and names them in the token request (`voiceHosts`,
  `src/lib/voiceHosts.ts`); an app that names none reaches the first only. A call such an app starts
  goes where it can reach; one already elsewhere refuses it with "Update Flux to join". So a new voice
  server needs an app release that names it before anyone chooses it.
- *Who may be in.* Each LiveKit is swept by itself, and being in a call counts only on the server the
  call is on, so after a move whoever stayed behind is removed within a minute.
- *What the other server holds.* Only LiveKit and its key pair: no accounts, messages or files. Calls
  are end-to-end encrypted, so it relays what it can't hear. It does see the addresses of the people
  who connect. Whoever has its key pair can let anyone into its LiveKit rooms, where they are neither
  heard nor shown, not being in the call's encryption group.
- *Tested* with two real LiveKits on one computer: `scripts/voice-move-test/run.mjs` moves a call
  between them, and takes one down.

**Media.** Voice is mono Opus in VoIP mode at the channel's bitrate, with DTX when voice gating is on
or the user asks for it, and in-band FEC, which libwebrtc turns on once the SFU reports loss, plus
NACK retransmission. There is no RED: the LiveKit Rust SDK orders codecs only for video, so the desktop
app's microphone cannot send it, and the server does not list `audio/red` (with it listed, a client
that asks for RED but sends Opus is forwarded to browsers as RED, which they decode to silence). The desktop
app keeps separate publisher and subscriber connections: LiveKit's single-connection mode writes
`stereo=1` into the microphone's Opus line, which can switch its encoder to stereo music mode. Screen
share is H.264 up to 6 Mbps at 60 fps, with VP8 as the backup codec.

**Audio processing.**

- The native engine above (AEC3, the noise model, AGC2, a limiter, and Silero VAD with a pre-roll
  gate for voice gating), with libwebrtc's processing switched off so nothing runs twice.
- AGC2 runs in front of the noise model, as Discord's chain has it (AGC2, then Krisp), so it hears
  the room's noise, which caps how far it raises a voice. Behind the model it heard none and raised
  every voice to its target: a mic 20 dB above its room noise came out 4 dB louder than in Discord,
  one 10 dB above it 14 dB louder (`crates/flux-audio/src/engine.rs`).
- What is sent is decided in one place, the engine's microphone gate
  (`crates/flux-voice/src/client.rs`, `MicGate`): sent = not muted, not deafened, not muted or
  deafened by a moderator, push to mute not held and, under push to talk, the key held. Each is a
  layer of its own, so none undoes another: unmuting never opens push to talk, letting go of push
  to mute never unmutes. The capture sends silence and the LiveKit track is muted whenever the gate
  is closed. The push-to-talk key is held by the shell's global hook and by the app window's own key
  events each on their own (it counts as held while either holds it), so a hook that never hears
  the key leaves it working while Flux is in front, the composer included, where it doesn't type.
  Push to talk has its own switch (Settings, Voice & Audio, or the mic button's right-click menu)
  and takes effect once a key is bound; turning it off keeps the key.
- All four keybinds work from the app window everywhere, and globally through the shell's input
  hook (Windows) or event tap (macOS, with Input Monitoring), which watches them as one set
  (`src-tauri/src/global_bindings.rs`). A hold moves the gate in the shell; a toggle's press is
  reported once (repeats and chatter dropped) and the page runs the same toggle as the mute and
  deafen buttons. While Flux has the focus the window's own key events toggle, so a text field
  still types the key, and the hook's report of the same press is no second toggle.
- What you see of your own mute is what the others see: the engine mutes the LiveKit track
  whenever the gate is closed, so your face, room row, voice panel and mic button follow the gate
  (`transmitting`, `src/stores/voice/self-mute.ts`), push to mute held and push to talk waiting
  included, while your mute setting (`isMuted`) only changes by the button or the toggle key.
- Push-to-talk sounds (`crates/flux-voice/src/cue.rs`): a soft rising tick when a hold key opens
  the gate in a call (push to talk pressed, push to mute let go), a falling one when it closes it.
  The engine plays them in its own mix, on the press, on the voice output device, and in the echo
  canceller's reference with the far end, so on speakers they are cancelled out of the microphone
  as it opens. Each can be switched off (Settings, Voice & Audio, "Push to talk sounds").

## Room music, soundboard, emoji and stickers

- **Room music** (`crates/server/src/music/`, `src/stores/music/`). Every voice room plays the
  owner's library first and YouTube for the rest: Opus 256 kbps to everyone, CD-quality FLAC to
  whoever chooses lossless while the upload allows it. Anyone in the room searches, queues, plays,
  pauses, seeks, skips and removes; there are no votes. Music is only for the people in the room:
  every route checks that the caller is one of its voice participants.
  - *The library.* The server reads Jellyfin (`JELLYFIN_URL`) as a user of its own (`JELLYFIN_TOKEN`:
    not an administrator, its access the Music library) and keeps an index of every track and album
    in memory, with Jellyfin's normalization gains, read again every 10 minutes, four pages of 1,000
    at a time (19 s for 14,250 tracks). It is also kept in `UPLOAD_DIR/music-cache/library.json`,
    so after a restart search answers at once from the last read while the next one runs. Before
    any index exists, search answers that the library is loading; once a read has failed with none
    to fall back on, that it isn't answering (tried again every 30 s), and clients ask again by
    themselves. Search runs on the index (every word must start a word of the title, an artist or
    the album), and so does matching: a YouTube video of a song the library has (the same title
    once edition and upload noise is stripped, an artist in common, lengths within 3 s) is
    answered by the library's track instead, unless its link was pasted.
  - *YouTube.* `yt-dlp` searches, and fetches each video's audio once into
    `UPLOAD_DIR/music-cache/youtube` (2 GB at most, files unplayed for 7 days deleted), trying the
    visionos client first (the default clients make a download wait out an ad); listeners stream that
    copy. The next two YouTube entries are fetched ahead. The server updates `yt-dlp` daily.
  - *Whose library.* With several Flux servers, admins choose for each room whose music it is (its
    right-click menu, "Music from"; `channels.music_server`), and a default for the community (Server
    settings, Overview; `servers.music_server`): that server's library, its YouTube fetches, its
    ffmpeg and its upload (`crates/server/src/music/remote.rs`). Main keeps the queue and the timeline
    either way. It passes on each search and each new track (`/api/peer/music/...`), and every
    second tells the other server what is on in its rooms and who is there (`sync`; four times a
    second while a track isn't ready, and at once when a room changes), hearing back whether each
    track is ready, at what gain it plays, and whether a listener found the library down. Listeners
    stream from the other server directly, by a URL it signs, checked against what main last told it:
    only to the people in the room, only what is up. An entry says which server it plays from
    (`server`), so a new choice is for new tracks and the queue plays on as it is. When a music server
    is away, searches and additions say so, and after 20 seconds out of main's reach a room playing
    from it pauses with a notice; nothing switches by itself. The lossless budget, and the screen
    share that suspends it, are those of the server that plays.
  - *The timeline.* The server owns each room's queue and timeline (`music_rooms`, one row per channel,
    going with it): the server time at which the current track's position 0 plays, or the position
    while paused. A library track starts once its Opus copy is made and it is measured (volume
    matching, below), YouTube's once it is fetched and measured; new
    tracks start a second ahead, so every listener buffers and starts together, and a track that ends
    hands over to the next at that instant. The current track carries who started it (`startedBy`:
    played it now, added it to a quiet room, or skipped to it; absent when it came up in turn) and its
    last pause or resume (`toggled`, with `by` absent when the server paused it), beside each entry's
    `addedBy`; a state an older server stored reads as having neither. Changes go to the room as
    `music_state`, and the state goes with every voice join. An empty room pauses; a playing room nobody rejoins within 30
    s of a restart pauses too. A YouTube video that can't be fetched is skipped with a notice; a library
    the server can't stream pauses the room with one.
  - *Listening.* Each client measures its clock against the server's (`GET /api/music/clock`, the
    sample with the shortest round trip, every minute) and plays the current track in an `<audio>`
    element, comparing it with the timeline five times a second: off by more than 300 ms it seeks, past
    20 ms it plays up to 3% faster or slower until within 8 ms, and a rate change that hasn't closed a
    third of the gap in four seconds becomes a seek. After each start or seek the element settles for
    0.8 s (longer while a seek is still finding its place), and its readings then teach the player how
    late this computer starts and seeks. A player that pays for a rate change (WebKit stalls about
    200 ms each time it leaves rate 1) corrects by seeking only: at once when far off, past 60 ms no
    more than every 3 s; the computer remembers that. The next track waits preloaded, and starts on its
    own at the instant the last one ends.
  - *Streams.* Each stream URL is signed for one listener (`/api/music/stream/<token>`, HMAC on a key
    from `BETTER_AUTH_SECRET`, six hours) and works only while its track is the room's current or next
    one, for someone still in the room: the next one's first 15 seconds at once, a request past them
    waiting until it is current. Bytes go out paced in 16 KB pieces: three seconds of audio at once
    (256 KB at least, which lets a browser seeking in an Ogg file bisect it fast), then 1.25 times the
    audio's rate. A stream that errors, or stands still for five seconds with nothing coming (ten at
    most), is asked for again and plays on from the room's place.
  - *Copies.* The server makes what it streams of a library track with ffmpeg (`FFMPEG`), from the
    original fetched from Jellyfin, and keeps it in `UPLOAD_DIR/music-cache/copies` (4 GB at most,
    unplayed for 7 days deleted): Opus at 256 kbps (stereo, 48 kHz, full band, no processing) for
    every track that plays, the next two made ahead; and for lossless listeners FLAC in an MP4 whose
    index comes first, so a seek is one request: a CD-quality original's frames as they are, or
    hi-res, multichannel, ALAC or WAV brought down to 16 bits at 44.1 kHz (that family) or 48,
    stereo, resampled with soxr where ffmpeg has it and dithered (high-passed triangular). A lossy
    original (MP3, AAC) goes out as it is; a copy that can't be made falls back to the original
    through Jellyfin.
  - *Quality.* Each listener chooses lossless or not (the player's switch, Settings, Voice & Audio).
    Lossless is granted while the room's lossless listeners fit the upload budget, counted at the
    rate streams are sent (`MUSIC_UPLOAD_KBPS`, 10,000 by default: eight listeners of a 1 Mbps file),
    and while no screen share is live: the server asks LiveKit (`ListRooms`) every 5 s while music
    plays whether a screen room has someone publishing, and tells the rooms when that changes. A
    lossless listener past the budget, during a share, or whose connection can't keep up gets Opus,
    and the player says why. Can't keep up: over ten to twenty seconds of play, the element stood
    still more than 15% of the time while its data kept coming (a seek finding its place isn't
    counted; standing still with nothing coming is the server or the connection gone, which no
    lower quality mends). A player that can't play Ogg Opus (WebKit before Safari 18.4) gets
    lossless. YouTube is whatever YouTube gives.
  - *Volume matching* (`crates/server/src/music/loudness.rs`). The server measures every track once
    with ffmpeg's EBU R128 meter, its true-peak meter on (`ebur128=peak=true`): a library track from
    its original as Jellyfin sends it, alongside its Opus copy; a YouTube video from the file it
    fetched. The integrated loudness and true peak are kept in `music_loudness` for good, and a track
    waits for its measurement (about a second) so it plays at one level from its first moment.
    Entries go out with the gain that brings them to -14 LUFS (Spotify's level; beside a track of its
    album, the album's, Jellyfin's album loudness brought there): a quiet track turned up only while
    its true peak stays under -1 dBTP, and by 12 dB at most; a loud one turned down further only
    where its peak would still be over full scale, so nothing clips. A track that couldn't be measured
    keeps Jellyfin's figure moved to -14, turned down only. The room says so (`peakSafeGains`); an
    older server's gains (to -18 LUFS, no peak known) are only ever used to turn a track down. Each
    listener applies the same gain as one multiplier in Web Audio, on top of the call's level and the
    music volume, unless they turned volume matching off (Settings, Voice & Audio, Room music): the
    stream itself is untouched, so a lossless one is still the file's own samples, only scaled, and the
    player's readout says so. A gain that comes after a track is loaded (it was measured meanwhile)
    reaches it as the server sends the room's state again. Until 2026-12-12 the server measured
    YouTube with `framelog=quiet`, which ffmpeg 5.1 (the Docker image's) refuses: the meter failed,
    its summary of nothing read 0 LUFS, and every YouTube track played 18 dB down. Music plays
    through the webview, so the native voice engine's echo canceller doesn't hear it, and deafening
    silences it.
  - *Missing songs.* An admin can ask for a YouTube track's album (`ATHION_BOOKS_URL`): MusicBrainz
    names the album, and athion-books files it as `mb:<release-group>` under the Jellyfin user Flux uses,
    pending the owner's approval in Volumes.
- **Soundboard.** Owners and admins upload short clips to the community. Playing one broadcasts it to
  the room, and members can favorite sounds.
- **Emoji.** Custom emoji are per community; both custom and standard emoji can be favorited.
- **Stickers** (`src/routes/stickers.rs`). Each server has one set (`stickers`: the name, the upload,
  the type and pixel size read from it, who uploaded it, in upload order), which its owner and admins
  upload, rename and delete (`/api/servers/{id}/stickers`) and every member reads and sends. An upload
  becomes a sticker only if its bytes are a PNG (APNG too), GIF or WebP, at most 512 KB and 1024
  pixels on a side, whatever its name or declared type, and it is served as what it is from then on.
  Names are 1 to 30 letters, numbers, spaces, - and _, unique in the server whatever their case. A
  sticker is sent as a message whose text, after a reply quote if any, is exactly `<sticker:ID>`:
  text is all a DM carries, so channels and DMs share one form, and anything around the token makes
  it ordinary text. The gateway refuses a channel message (or an edit) that is another server's
  sticker. Every change sends `stickers_changed` to the server's members, whose apps load the set
  again, so open pickers and messages follow at once. A DM never asks the server for one sticker's
  image (docs/E2EE.md, "Links and search").

## GIFs (`crates/server/src/gifs`)

The picker's GIFs come through the server, which holds the provider's key: KLIPY (`GIF_PROVIDER=klipy`
with `GIF_API_KEY`), or a fake provider for tests and development (`GIF_PROVIDER=fake`: a fixed
catalog over eight loops built into the server, no network). Without a provider, or KLIPY without a
key, GIFs are off: `GET /api/gifs` says so (and to admins, that a key is missing), and the other
routes answer 404.

- **The provider** (`gifs::Provider`, an enum over `Klipy` and `Fake`): trending and search, a page at
  a time in the provider's order; look-up by id (KLIPY's slug); the share trigger; a GIF's share
  link (`https://klipy.com/gifs/{slug}`) and the id in one.
- **Routes** (signed-in members): `GET /api/gifs` (on, the provider's name, where its share links
  start), `GET /api/gifs/trending?page=`, `GET /api/gifs/search?q=&page=` (trimmed, at most 100
  characters), `GET` and `POST /api/me/gif-favorites` and `DELETE /api/me/gif-favorites/{id}`
  (`gif_favorites` keeps the provider's id only, at most 100 a person, looked up again to show
  them), and `POST /api/gifs/share` (`id`, `q`).
- **KLIPY** (`gifs/klipy.rs`, its native API v1): `gifs/trending`, `gifs/search`,
  `gifs/items?slugs=` and `POST gifs/share/{slug}`, with the content filter (`GIF_CONTENT_FILTER`,
  `low` by default: G to PG-13), the locale when set (`GIF_LOCALE`) and a `customer_id`: HMAC-SHA-256
  of the user's id with the server's secret, never the id. The key is in every call's path, so no
  log line or error carries an address. Answers aren't cached. Results keep KLIPY's order; what Flux
  can't show is left out (an ad, which the key's settings keep off, or a GIF without media on KLIPY's
  hosts).
- **The media path.** A GIF reaches the app only as Flux media ids: its picker animation (KLIPY's
  small WebP) and its message's video (the medium MP4), registered in `embed_media` (kind `stream`)
  from the provider's answer without being fetched. `/api/embed-media/{id}` fetches one for the
  request from the address exactly as given (public addresses only, every redirect kept on KLIPY's
  media hosts, `static`, `static1` and `static2.klipy.com` over https), passes ranges along, refuses
  anything that says or turns out to be over 15 MB, and keeps no copy (`Cache-Control: private`: only
  the viewer's own cache may).
- **Not an open proxy.** The app sends a search text, a page or an id (letters, digits, - and _),
  never an address. Only media registered from a provider's answer are served, and only from its
  media hosts. Each person's look-ups (search, trending, favorites, share) count against 30 a
  minute, and identical ones under way share one call.
- **Sending.** A GIF is sent as its share link. In a channel the app first calls the share route:
  the server tells the provider and caches the GIF's embed (a `gifv`: its MP4, looping and muted,
  the provider named) under the link in `link_previews`, so the message's embed follows at once.
  Unfurling a share link looks the GIF up through the provider. A DM never calls the share route,
  nor asks about the link until its reader chooses Show (docs/E2EE.md, "Links and search").

## iPhone app (`ios/`)

SwiftUI for iOS 18 and later, generated with XcodeGen from `ios/project.yml` (bundle `me.athion.flux`,
its notification extension `me.athion.flux.notifications`, team 8656625Z2P). It has sign-in with
the username and password (codes are the desktop app's), the channel list with unread and mention counts, history and live messages, formatting, sending,
uploads, link embeds, replies, editing and deleting, reactions, @ and :emoji: suggestions, search,
typing, presence, status, notification settings, stickers, forwarded messages, polls, push
notifications with the app badge, calls (joining a room, talking and listening, watching
streams, the room's music and its soundboard, end-to-end encrypted as on the desktop), and
direct messages and notes to yourself, end-to-end encrypted as on the desktop.

- **FluxKit** (`ios/FluxKit`) is a Swift package whose tests run on the Mac with `swift test`.
  `FluxProtocol` holds the server's JSON (models, gateway events both ways, REST) and the gateway
  connection. `FluxChat` holds the chat state: channels, members, and each opened channel's history and
  reactions. It merges REST pages and gateway events by message id, as the desktop's store does. The
  decoding tests read fixtures recorded from a real server (`ios/scripts/record-fixtures.mjs`). With
  `FLUX_TEST_SERVER` set, live tests run two people through a development server.
- **The contract.** `Fixtures/contract` holds one example of every gateway event and REST answer the
  app reads, and the push payload, written by the server's own test
  (`crates/server/tests/contract_fixtures_test.rs`) from a server driven as the apps drive it, with
  ids, tokens and times replaced by fixed ones. With `UPDATE_FIXTURES=1` it writes them; otherwise
  it fails when the server sends anything else, so a change of shape on the server can't reach the
  phone unnoticed.
- **Sign-in** is the desktop's: the username and password (`SignInView`,
  `AuthModel.signInWithPassword`): prelogin, Argon2id on the phone, `/api/auth/password/login` with
  the authKey only, and the same keys handed to the DM keys, which finish with them without asking
  again (as the desktop's `takeSignInKeys`, in memory for five minutes, taken once). Using a code
  (making an account, choosing a new password) is the desktop app's: the phone doesn't take them.
  - The token is kept in the Keychain with the server it is for, on this device only, readable after
    the first unlock, in a group the notification extension shares (`ios/Shared`).
  - Debug builds also offer Sign in locally.
- **Gateway.** One `URLSessionWebSocketTask`, with the token in `Authorization`.
  - Keepalive: the server answers WebSocket pings but never the app-level `ping`. So a WebSocket ping
    goes out every 20 seconds and must be answered within 10.
  - Reconnecting: with backoff from 0.5 to 30 seconds, and at once when the network changes or the app
    returns to the screen. The socket is closed cleanly when the app leaves the screen.
  - On every connect the app joins every text channel, as the desktop does, and the open channel
    catches up from its newest message (`?after=`, a page at a time).
  - Every send carries a nonce, so a repeat after a reconnect isn't stored twice. Events the app
    doesn't know (threads, the audit log) decode as `.other` and are ignored, and a part of a message
    in a shape it can't read (a forward, a poll) is dropped without losing the message.
- **Read state** is the server's (`GET /api/me/read-states`, the `read_state` event and the `ack` the app
  sends), so reading on the phone clears the desktop and the other way round. Notification settings
  are the desktop's document, kept on the server (`/api/me/notification-settings`): what each channel
  notifies about, and what is muted.
- **Message text.** `Markdown` in FluxChat is a port of `src/lib/markdown.ts`, function for function and
  by UTF-16 offset as JavaScript counts. It is held to cases written by the desktop's own parser:
  `ios/scripts/markdown-cases.mjs` bundles it with esbuild, runs it over the desktop's formatting tests'
  inputs and a corpus, and writes `Fixtures/markdown-cases.json`. When the desktop's rules change, run
  the script and `swift test` names what moved. `Content` ports `renderMessageContent` (links,
  mentions, custom emoji inside the formatting) and the rule that a link a spoiler hides gets no embed;
  `Replies` and `Mentions` port the reply quotes and `mention.ts`.
- **Files.** Picked photos, camera shots, videos and files upload at once (`POST /api/upload`, streamed
  from disk) and Send names them. `UploadPrep` makes them readable everywhere: HEIC as JPEG, video as
  H.264, and no location in either; its tests check both on real files. In messages they are laid
  out as the desktop lays them out, and open full screen, in the system player or in Quick Look.
- **Link embeds** follow the desktop's `layout.ts`: images through the server's media proxy at the
  width shown, cards, GIFs muted on a loop, and YouTube, Vimeo, Spotify and SoundCloud players framed
  from the server's origin as the desktop frames them. Links from before embeds are asked for one by
  one (`/api/link-preview`).
- **Calls** (`ios/Flux/Call`, `FluxCall` in FluxKit). Join (Home's live rooms, a room's sheet, the
  people) goes through `Navigator.joining` to `CallController.join`, the one way into a call; a
  locked room the person may not enter is knocked on instead, and they join when let in.
  - The join is the desktop's: `POST /api/voice/token`, then the voice room, the screen room beside
    it (`ScreenRoom`, for watching; the phone never shares its screen), then the gateway's join
    with `e2ee: 1` and the call's MLS member.
    The member is `crates/flux-e2ee` itself, built for the phone (`ios/scripts/build-e2ee.sh`, an
    XCFramework that isn't committed) behind `crates/flux-e2ee-ffi`'s C interface, and `CallE2EE`
    is `src/lib/e2ee/call.ts` ported rule for rule. docs/E2EE.md has the frame keys.
  - LiveKit's Swift SDK 2.20.1, vendored with Flux's patches to its frame encryption
    (`third_party/client-sdk-swift/README.md`): plain Opus, never RED, at the channel's bitrate held
    to 96 kbps, DTX on, a peer connection each way, no auto-subscribe. The microphone reaches the
    encoder, and a remote microphone the speaker, only as docs/E2EE.md ("Frame keys") says.
  - Mute, deafen (silences everyone, holds the microphone back and says so in the participant's
    metadata, as the desktop does) and leave, and a moderator's mute and deafen from the gateway's
    occupants. An admin's move joins the room moved to.
  - Audio: `.playAndRecord` in `.voiceChat` mode (Apple's echo cancellation and noise suppression),
    out of the speaker unless headphones are in; `.ambient` again between calls. The background
    audio mode keeps a call going on a locked phone, and in a call the gateway stays open in the
    background (closed when the call ends there). After an interruption (a phone call) the session
    and LiveKit's engine start again. Without the microphone permission a call is listen-only.
  - After a gateway reconnect the join is said again and the encryption starts over as a
    newcomer, as the desktop does (`resume` is not used). Within the 15 seconds a dropped seat is
    held, that takes the seat over, so the server never counts the phone as gone (no removal from
    LiveKit, no sweep). Each join asks for a fresh voice token (they last 10 minutes); a LiveKit
    disconnect, the server's removal included, ends the call.
  - `CallBar` hangs above the tab bar and under a conversation's header: the room, the time, the
    faces (the one talking ringed green, mute and deafen marked), Mute, Deafen and Leave, and a line
    for what needs saying (a moderator's mute, listen-only, someone who can't be heard, a device
    key not seen before for someone). The room's name opens the desktop's call security panel
    (`CallDetails`): the call code, who can hear the call with their device fingerprints, and a
    warning when someone holds the call's keys without being shown in it. Under the faces, the
    room's line (`Screens/Room/RoomStrip.swift`): a stream someone shares, with Watch; the room's
    track (the desktop's music strip); and Streams, Music and Sounds, which open the room's sheet at
    the desktop's call tab of that name (`RoomPanel`). A room's sheet shows the streams and track of
    the room the phone is in.
  - **Streams** (`Call/ScreenRoom.swift`, `Screens/Room/StreamViewer.swift`). The phone is in the
    call's screen room (`<channel>:screen`) as `<userId>`, publishes nothing, and tells the room
    what it decodes (`flux.decode`: H.264 only, until the native cryptor's HEVC path is checked
    against the desktop's streams) and whose stream it watches (`flux.watching`). Its screen keys
    are each member's `screen` key under `<userId>` and `<userId>-stream`, kept as the voice room's
    keys are. A stream is listed only once it has shown itself: a group member's new screen share is
    subscribed to, stopped, until a frame of it decrypts with the call's keys (10 s at most), and let
    go again unless it is the one watched. Past that the phone subscribes only to the stream it
    shows (the desktop's webview takes every stream, for its thumbnails), but the streamer still
    counts the phone as a copy in its upload share, as it counts every member of the screen room.
    A watched stream's picture is drawn into its own `AVSampleBufferDisplayLayer` and its sound
    turned up only by `PlaybackPolicy` (docs/E2EE.md, "Frame keys"). The viewer is full screen: as
    wide as the phone in portrait, edge to edge turned (the only screen that turns; `OrientationLock`),
    pinch and drag to zoom, picture in picture (the same layer, which floats on when the app
    leaves the screen), the stream's volume, and the desktop's figures (size, frame rate and codec,
    and on a tap how the stream arrives). It plays the desktop's cues as streams start and end and
    as the phone opens and closes one.
  - **Room music** (`Call/RoomMusicController.swift`, `Call/RoomPlayer.swift`,
    `Screens/Room/MusicTab.swift`). The desktop's music store and player: `music_state` and each
    change's answer (the newer by `serverTime` wins), one search over the library and YouTube, play,
    pause, skip, seek, add and remove for anyone in the room, and an admin's album request. The
    clock is measured as `clock.ts` does, and the player follows the room's timeline with
    `sync.ts`'s rules on an AVPlayer, pitch kept while its rate is nudged. It starts tracks on the
    host clock (`setRate(_:time:atHostTime:)`) at the instant the room does, so it is in step within
    a millisecond or two rather than learning a start's lead; the next track is loaded 15 s before
    this one ends (the server holds a preload's requests past its first seconds, and AVFoundation
    reads an Ogg file's end) and starts at its end. It asks for Opus where AVFoundation opens Ogg
    (iOS 26) and is given the lossless feed otherwise; Lossless, the volume (the square of the
    slider) and the track's gain are the desktop's. A YouTube track the server has as Opus in WebM
    can't be opened by AVFoundation: the phone says so and stays silent for it.
  - **Soundboard** (`Call/SoundboardController.swift`, `Screens/Room/SoundsTab.swift`). The
    community's sounds grouped as the desktop groups them; a tap sends `play_sound`, a long press
    previews or makes a favorite, and `soundboard_play` is heard at the sound's volume times this
    listener's, unless deafened. Adding and editing sounds stay on the desktop.
- **Direct messages** (`ios/Flux/Screens/DMs`, `FluxDM` in FluxKit), end-to-end encrypted as on
  the desktop (docs/E2EE.md, "Direct messages", which says where the phone differs).
  - `FluxDM` is `src/lib/dm-keys`, `src/lib/crypto.ts`, `src/stores/crypto.ts` and
    `src/stores/password.ts` ported rule for rule onto CryptoKit: the account (`DMKeyAccount`, an
    actor, the desktop's method names and order of steps), the ring and its backup, the versions'
    signatures, the vault, the people's keys, safety codes and re-shares. JSON that is signed is
    written as `JSON.stringify` writes it (`JSText`), and strings compare as JavaScript compares
    them. Argon2id is the reference C (`CArgon2`, P-H-C/phc-winner-argon2 20190702, checked by
    `ios/scripts/vendor-argon2.sh`).
  - Signed in with the password, the phone unlocks with the same keys as it signs in. Otherwise
    it starts locked: the Messages list and a conversation ask for the password, which unlocks the phone as a new computer of the account (the vault, then the newest
    version V opens). The password is never kept or sent: the keys from it live for one flow.
  - The keys are the desktop's record (`LocalAccount`), kept in the Keychain on this device only,
    readable after the first unlock, in an access group of the app's own (`me.athion.flux.keys`,
    `ios/Shared/DMKeychain.swift`) with the vault epoch and the Argon2 cost pins (by account id and
    by login, only ever raised). The notification extension gets a copy for reading in the shared
    group (`LocalAccount.forReading`: no device or signing key, backup key or seals), and the
    selftest checks it is entitled to nothing more. Signing out wipes them; a session the server
    ended (the password changed elsewhere, the phone removed) keeps them, as the desktop does, so
    the phone can move them to the new password. The first launch of an install clears what an
    earlier one left in the Keychain (`InstallCheck`).
  - The Messages list (`MessagesScreen`) has notes to yourself first, then each conversation by
    its newest message, decrypted here, with its time and unread count (the server's read state).
    New message picks someone from the community. It reads nothing of the shell's but the
    navigator's path: pushed over Home by default (`Navigator.Route.messages`, its own back), in a
    sheet (`presentation: .sheet`, its own close) or a tab's root (`.root`); a conversation from
    it pushes onto Home's stack, the sheet closing first. A person's Message opens the conversation with them, as the desktop's
    card does.
  - A conversation is the chat screen's parts (the message list and its rows, the composer) over
    `DMStore`, which hands them messages as decrypted here. As on the desktop: replies and copying,
    search on the phone over the newest 500, stickers (the whole set asked for first); no
    reactions, edits, deletes, pins or files, and no link previews or embeds. Around the composer,
    the desktop's gate: unlocking, a contact's key change (Accept new key, Compare codes), the
    backup's alerts, computers that joined; Verify in the header shows the safety code.
- **Opening offline.** Going to the background saves the community, its channels, members, emoji,
  read state and each open channel's newest 50 messages to the caches folder; the next launch shows
  them at once and the server's answers replace them. The file is the account's own and is deleted
  on sign-out.
- **The contract.** The server records what it sends (`Fixtures/contract/`, written by its
  `contract_fixtures_test`), and `ContractTests` reads every file as the phone reads it, so a change
  the phone can't read fails in `swift test`.
- **The message list** is a collection view drawn upside down, with rows in SwiftUI
  (`UIHostingConfiguration`). It opens at the newest message, and older pages load above it without
  moving what is on screen.
- **Design.**
  - The tokens are `ios/Flux/Design/Theme.swift`.
  - Inter's variable font is used with its weight and optical size set as the browser sets them.
  - Lucide icons are drawn at stroke 1.75 (`ios/scripts/icons.mjs`).
  - The app icon is the desktop's mark (`ios/scripts/app-icon.swift`).
- **Push notifications** (the server's side is "Push notifications", above).
  - Registering: after the first sign-in the system asks once whether Flux may notify. A phone that
    may registers its APNs token for the session (`PUT /api/push/devices/{token}`, at every sign-in
    and return to the screen, since the token can change), with the environment it was built for:
    sandbox when its provisioning profile says development (and in the simulator), production for
    TestFlight and the App Store, whose builds carry no profile. One that may not is taken off the
    server; signing out takes it off, clears the badge and removes Flux's notifications.
  - The extension (`ios/FluxNotifications`) fills in each push, which carries ids only: it reads the
    session from the Keychain group both share and fetches the message (`GET /api/messages/{id}`). It
    shows it as a communication notification: the sender's picture (or their initials, drawn as the
    app's avatar draws them, in Inter from the app's bundle), their name, and under it the channel's
    ("general", or "Mentioned you – general" when it mentions this person), then the text as the
    desktop's notifications put it (`NotificationText` in FluxChat: marks gone, spoilers named, a
    reply's quote left out, "Poll: ...", "Sticker", "Sent a photo"). A channel is donated as a group
    whose picture is the sender's, since a group's notification shows the group's picture. If the
    message can't be had in time it says where, from the channel names the app keeps in the App Group
    (`SharedDirectory`): "New message in general".
  - DMs: the extension finds the conversation and the sealed message and opens it on the phone
    with the copy of the DM keys the app keeps for it in the shared Keychain (`KeychainDMKeys`:
    FluxDM's account, read only, by the rules the app reads with). What no key there opens, or what
    shows in place of its text (a copy, one sealed after its key was replaced), says who wrote and
    "New direct message"; a message the account sent itself isn't told as the other person's at all.
    The system is told who and where, never the text (`Fill.intent`), and signing out deletes what
    was donated. Pictures come only from the Flux server's profile images, capped and decoded small
    (`Avatars`).
    A DM's notification offers only Mark as read: a DM goes over the gateway, which an app woken
    for a notification's action doesn't open. A tap opens the conversation.
  - On a notification: a tap opens its channel; Reply sends over REST (`POST
    /api/channels/{id}/messages` with a nonce) and reads the channel up to it; Mark as read acks the
    message. Both work with the app started only for them, from the Keychain's session. On screen, a
    push for the open channel shows nothing; others show as banners.
  - The badge is the server's count (`read_states::badge`): pushes carry it, the app sets it from
    `GET /api/me/badge` as it leaves the screen, and a read on any device sends the new one. Reading a
    channel, here or elsewhere, takes its notifications back from the lock screen and Notification
    Center (the read push wakes the app to do it); the extension notes each message's time for that.
  - Signing: `Flux.entitlements` holds push, Communication Notifications, the App Group
    `group.me.athion.flux` and the Keychain group; the extension's holds the App Group and the
    Keychain group. Until those identifiers are registered, a build for a phone is signed with the
    team's wildcard profile with `FLUX_ENTITLEMENTS=-wildcard` (the `-wildcard.entitlements` files:
    the Keychain group only), which gets no pushes. Simulators take the full set.
- **Checking it.** `ios/scripts/selftest.sh` regenerates the project, makes a simulator and starts a
  private server and a fake Apple push service on 127.0.0.1:5250 and 5252
  (`ios/scripts/devstack.sh`). The server pushes to the fake service as to Apple (HTTP/2, provider
  tokens signed with a key made for the run, checked as Apple checks them; a token starting `dead`
  is answered 410), which records each push and hands it to the simulator with `simctl push`. It then
  runs FluxKit's tests, the extension's tests inside the app (`FluxNotificationsTests`) and the app's
  end-to-end UI tests, and prints `failures=0`. A simulator never runs a notification extension for
  `simctl push` (it adds the push to the notification center itself), nor wakes an app for a
  `content-available` push (it asks for a background fetch), so those two are run by hand in
  `FluxNotificationsTests`: the extension against the dev server, and the app's handling of a read
  push. Everything else of a push (delivery, the badge, taps, Reply) runs through the simulator.
  Last, `ios/scripts/voicetest.sh` runs a call: the app in the simulator, through a private LiveKit
  and flux-server (ports 5270, 5272, 5273, 7895), with the desktop's side in headless Chrome (the
  desktop's own `CallE2EE` and `FluxKeyProvider` over the WASM core, with the LiveKit JS client;
  `ios/scripts/voice-interop`). Each side sends a tone and measures what it decodes from whom; the
  phone's tone goes in where a microphone does, from the call's start, and the phone counts, all
  session, every 100 ms block of each tone at its speaker (the mix after each track's volume), in
  each track it decoded, and at its encoder while the microphone's gate was shut. The phone and
  the desktop must hear each other through every change of keys, people in the LiveKit room
  without the call's keys must hear nothing, and nothing but the group's decrypted audio may ever
  reach the phone's speaker. The harness plays a malicious server: through LiveKit it pushes the
  phone a microphone marked unencrypted and a stream from a publisher it hides, has a member's
  track go on marked encrypted with cleartext frames (bare, with LiveKit's magic bytes, with its
  server-injected-frame trailer, as its own Opus silence frame with that trailer), and forges a member's frames under a key a departed member kept;
  the phone reaches flux-server only through a server that lies on command (`liar.mjs`: it drops
  the gateway, withholds `e2ee_execute` while churning the phone's epochs, hides a listener from
  the occupant lists, and hands out a token under someone else's identity). A second phase runs a
  server whose tokens last 20 s and whose sweep runs every 3 s (`FLUX_TEST_VOICE_*`, honoured only
  by a test deployment): the call outlives its token and a full reconnect, and the sweep leaves
  the phone alone. Mute, Deafen, Leave and rejoining are tapped on the call bar. In the test the
  app's call has no audio device at all (LiveKit's manual rendering, `-FluxCallProbe`), so it
  opens no microphone and plays nothing; Chrome runs with `--mute-audio`.
  Then `ios/scripts/roomtest.sh` runs a call's streams, music and sounds the same way (ports 5280
  to 5283 and 7905, with a Jellyfin and yt-dlp of its harness's own, `ios/scripts/room-interop`):
  dana shares her screen as the desktop's native stream does and the phone decodes her picture
  (the colour of each quarter of a test pattern) and her stream's tone, through a change of keys;
  a member keyed wrong, a member in clear, someone outside the call and two identities a server
  could inject are never listed, drawn or heard, even when the harness forces the phone onto all of
  them; the phone's player follows the room's timeline and its tap hears each track's tone; its
  controls round-trip through the server, dana's changes reach it; and the soundboard plays both
  ways. The music and sounds play at volume 0 under `-FluxSilent`, and the music's tap silences
  what it reads.
  Then `ios/scripts/dmtest.sh` runs direct messages: the app in the simulator, through a private
  flux-server (port 5390), with desktop computers in Node beside it (the
  desktop's own `src/stores/crypto.ts`, `src/stores/auth.ts` and `src/lib/dm-keys` on
  fake-indexeddb, one process per computer; `ios/scripts/dm-interop`), which the UI tests drive
  through the harness's control API on 5392. `dmtest.sh check` runs two desktop computers alone.
  The iPhone's port of the DM formats is held to `ios/scripts/dm-vectors.mjs`, which writes what
  the desktop's code makes (FluxKit's `Fixtures/dm/vectors.json`) and checks what the Swift side
  makes with it.
  Tests make no sound: the simulator's keyboard clicks and lock sound are off, the app runs with
  `-FluxSilent` (videos muted, web players unable to start), and the fake push service leaves out
  every push's sound. Debug builds talk to 127.0.0.1:5250 (`-FluxServerURL` points them elsewhere);
  release builds talk to flux.athion.me. `ios/scripts/install.sh` puts a release build on a phone
  over the network with devicectl.

## Deployment and releases

- **Server.** `Dockerfile` builds a slim image containing `flux-server`, `yt-dlp` and Deno (the
  JavaScript runtime yt-dlp needs for YouTube), and
  `docker-compose.yml` runs it next to LiveKit with settings from `.env`. The image's dependency layer
  stays cached until a manifest changes; both containers keep at most five 10 MB log files and have
  health checks. The README lists the ports and required variables.
- **TURN.** LiveKit runs without TURN: media needs UDP 50000-50060 or TCP 7881 to reach it. If phones
  on networks that block both can't join calls, enable LiveKit's built-in TURN over TLS (`turn:` in
  `livekit-server/livekit.yaml`: `enabled: true`, a `domain` with a certificate, `tls_port: 5349` or
  443 behind Caddy's TLS passthrough) and open that port; clients then fall back to it on their own.
- **iPhone app (TestFlight).** `ios/scripts/testflight.sh --check` builds an unsigned Release archive
  and checks what an upload needs (the extension embedded with the app's version, flux.athion.me, the
  icon, launch screen, background mode, intents, usage strings, both privacy manifests, no debug-only
  code). `testflight.sh --registered` archives, exports with `app-store-connect` to a file
  (`ios/scripts/ExportOptions.plist`, signed by Xcode's account) and uploads with `xcrun altool` and
  the App Store Connect API key QH65JF3WYG, as Volumes does. TestFlight build N is version 0.1.0 (N):
  each upload needs a higher `CURRENT_PROJECT_VERSION` (or `--build N`). Before the first upload
  Apple needs, besides the record and testers: `me.athion.flux` registered with Push Notifications,
  App Groups (`group.me.athion.flux`) and Communication Notifications, `me.athion.flux.notifications`
  with App Groups, and the APNs key on the server (`APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`).
  Export compliance (`ITSAppUsesNonExemptEncryption`) is the owner's answer and is unset: build 1
  uses only Apple's HTTPS, which is exempt (`false`); from build 2 calls use MLS and WebRTC's own
  encryption, standard algorithms outside Apple's, so the answer changes then. The App Privacy answers
  follow the app's privacy manifest: user id, email address, photos or videos and other user content,
  linked to the account, for app functionality only, no tracking.
- **Desktop app.** Pushing a `v*` tag runs `.github/workflows/release.yml`. It builds the Windows NSIS
  installer and the macOS DMG, signs the updater artifacts with the minisign key whose public half is in
  `tauri.conf.json`, and publishes a GitHub release with `latest.json`. Beta and RC tags become
  prereleases and refresh the rolling `latest-beta` release, which clients on the beta channel follow.
  Release builds bake in the server address from `.env.production`. Every push to `next` runs
  `.github/workflows/build.yml`, which builds both installers the same way but unsigned and keeps them
  on the run for two weeks, to try on real machines before tagging.
- **The installers' look** (docs/DESIGN.md, "Installers"). The DMG's window is `bundle.macOS.dmg` in
  `tauri.conf.json` with its background in `src-tauri/dmg/background.tiff`. Tauri lays that window out
  with Finder and skips the step whenever `CI` is set, so both workflows set
  `TAURI_BUNDLER_DMG_IGNORE_CI=true`. The Windows installer is built from `src-tauri/windows/installer.nsi`
  (`bundle.windows.nsis.template`): Tauri's own template from the pinned CLI with only its page layer
  changed, each change marked "Flux:", and the pages in `src-tauri/windows/flux-ui.nsh` (the installer
  hooks file), drawing `src-tauri/windows/art/*.bmp` (the mark and each page's headline at 100, 125,
  150 and 200%) and Inter from `src-tauri/windows/fonts`. A new `@tauri-apps/cli` brings a new
  template: merge it into ours and move the version pin at its top (`src/lib/__tests__/installers.test.ts`
  fails until then). The art is drawn in `scripts/installer-art/draw.mjs`;
  `node scripts/installer-art/build.mjs` (macOS) rasterizes it into those files and refuses a mark whose
  tail doesn't end on the progress bar's pixels, and `scripts/installer-art/fonts.py` makes the static
  Inter. On every push to `next` the Build workflow also runs the new Windows installer on its runner
  and photographs each window (`scripts/installer-art/windows-shots.ps1`, kept as the run's
  `flux-installer-windows-shots` artifact); that step never fails the build.

## Security notes

- Release builds reach the server over TLS (`https://flux.athion.me`, gateway on `wss://`), and LiveKit
  signalling goes over `wss://` on the same name: Caddy on the homelab terminates TLS and proxies `/rtc`
  to LiveKit and everything else to flux-server. Call media is encrypted end to end on top of DTLS-SRTP.
  The plain `:3001` and `:7880` ports stay open only for clients older than 0.6.
- Voice and screen share are end-to-end encrypted (see above and `docs/E2EE.md`). Who is in a call,
  and when, is not.
- Direct messages are end-to-end encrypted, without forward secrecy: whoever gets a DM private key, or
  the account's password together with the server's data, reads what that key opened. Who writes to whom, and
  when, is not hidden. A stolen session token alone can't change a set-up account's DM key, hand its
  computers a backup key, put a key in its history or add a computer (`docs/E2EE.md`, "What it
  protects").
- The webviews run under a Content Security Policy ("Content Security Policy", above): no inline or
  remote script, and nothing reached outside the server and the listed hosts.
  Message bodies render as HTML, so a script that got past it could still use the DM keys while it
  runs: the device keys can't be exported, but the ring and the backup key can be read.
- Text channel messages are stored in plaintext on the server, by design.
- Whoever holds an invite's or a password code's digits can use it: they are as private as wherever an
  admin sent them, for the week they work.
- Attachment URLs grant access to whoever holds them.
