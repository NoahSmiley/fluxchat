# Flux

Flux is a self-hosted, Discord-style chat app for a small group: text channels with search, end-to-end
encrypted direct messages, drop-in voice rooms with screen sharing (LiveKit), music for each room from
the owner's library (Jellyfin, lossless for whoever chooses it) and YouTube, a soundboard, and custom
emoji. People use it through a desktop app for Windows and macOS (Tauri around a React client) that
talks to one Rust server.

How the pieces fit together, the encryption design and the deployment model are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Open work is in [todo.md](todo.md).

## Repository layout

| Path | What it is |
| --- | --- |
| `crates/server` | `flux-server`: Axum REST API, WebSocket gateway, SQLite storage, LiveKit token signing |
| `crates/flux-audio` | The desktop app's voice processing: echo cancellation, noise suppression, gain control |
| `crates/flux-voice` | The desktop app's native voice client: devices, mixing, the LiveKit transport |
| `crates/flux-stream` | Go Live: native screen capture and hardware video encoding on macOS and Windows |
| `crates/flux-e2ee` | Call encryption: the MLS group every call member shares |
| `crates/flux-e2ee-ffi` | The same call encryption behind a C interface, for the iPhone app |
| `src/` | Web client: React 19, TypeScript, Zustand, Vite |
| `src-tauri/` | Desktop shell: Tauri 2 config plus the native commands the client calls |
| `scripts/` | Dev launcher, and the build of the call encryption's WebAssembly |
| `livekit-server/livekit.yaml` | LiveKit config used by the launcher and `docker-compose.yml` |

## Running locally

You need Rust (stable), Node.js 20 or newer, a LiveKit server binary (`brew install livekit` on macOS, or
a [release build](https://github.com/livekit/livekit/releases) dropped into `livekit-server/`), and for
the desktop app the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.
`yt-dlp` on `PATH` (with Deno, which it needs for YouTube) is optional and enables YouTube in room
music; `JELLYFIN_URL` and `JELLYFIN_TOKEN` (`.env.example`) add the library, and `ffmpeg` on `PATH`
makes the Opus and CD-quality copies its tracks stream as.

```sh
cp .env.example .env     # the defaults work for local development
npm install
```

Then start the three processes, each in its own terminal:

```sh
livekit-server --config livekit-server/livekit.yaml   # SFU on :7880
cargo run -p flux-server                              # API and gateway on :3001; creates flux.db and uploads/
npm run tauri dev                                     # desktop app, served by Vite on :1420
```

(With the binary in `livekit-server/`, run `livekit-server/livekit-server --config livekit-server/livekit.yaml`.)
Or run `node scripts/launcher.mjs`, which starts all three and shows their logs, with start, stop and
restart buttons, at http://localhost:9000.

The desktop app's noise suppression model, DPDFNet-2, needs its weights file (10.5 MB, Apache-2.0). The
first build of `src-tauri` fetches it into `src-tauri/resources/models` (pinned revision, SHA-256
checked) unless `FLUX_AUDIO_MODELS_DIR` already holds `dpdfnet/dpdfnet2_48khz_hr.onnx`; it is bundled
with the app from there. Without network access, run `crates/flux-audio/scripts/fetch-dpdfnet.sh
src-tauri/resources/models` once beforehand.

### Signing in

The app signs in with a username and password, kept by the server itself (docs/ARCHITECTURE.md,
"Authentication"). A new server logs a 12-digit code when it starts: on the sign-in page choose "I have
a code", enter it, and pick a username and password. That account owns the community, and its owner
and admins invite everyone else from the server's settings, Members.

To skip accounts while developing, give `BETTER_AUTH_SECRET` a value starting with `test-` (or `e2e-`) and
restart the server. Development builds (`npm run tauri dev`, `npm run dev`) then show a "Sign in locally" field on
the login screen. Or create a session directly:

```sh
curl -s localhost:3001/api/auth/test-signup -H 'content-type: application/json' \
  -d '{"email": "dev@example.com", "username": "dev"}'
```

Paste the returned token into the app's devtools console with
`localStorage.setItem("flux-session-token", "<token>")` and reload. Never deploy with such a secret.

## Tests

```sh
npm test                    # Vitest unit tests for the client
cargo test -p flux-server   # server integration tests
cargo test -p flux-tauri    # desktop shell unit tests
cargo test -p flux-voice    # native voice client (playout, concealment, stretching, limiter, settings)
cargo test -p flux-audio    # voice processing (models, switching, latency, echo cancellation)
cargo test -p flux-e2ee -p flux-e2ee-ffi   # call encryption, and its C interface for the iPhone
node scripts/e2ee-viewer-test/run.mjs   # the screen share viewer against unencrypted and spoofed streams
cargo test -p flux-voice -- --ignored   # native calls in real rooms: who is heard, old keys, identities, injected frames
```

The last two need `livekit-server` on `PATH` and Chrome, which they run headless with its sound
muted; the native ones need `node` too (docs/E2EE.md, "Screen share in the webview", "No frame
skips decryption").

The iPhone app's checks are `ios/scripts/selftest.sh` (docs/ARCHITECTURE.md, "iPhone app"), the last
of them a call between the app and the desktop's call encryption (`ios/scripts/voicetest.sh`) and
direct messages between the app and the desktop's DM code (`ios/scripts/dmtest.sh`).

The native voice and stream paths were measured end to end with harnesses (a LiveKit server, simulated
devices, Chromium receivers) that were removed once the work was done;
`git log --grep 'native measurement examples'` finds them.

## Releasing the desktop app

1. Bump `version` in both `package.json` and `src-tauri/tauri.conf.json`.
2. Commit, then push a tag: `vX.Y.Z` for a stable release, `vX.Y.Z-beta.N` (or `-rc.N`) for a beta.
3. `.github/workflows/release.yml` builds the Windows NSIS installer and the macOS DMG, signs the updater
   artifacts with the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` repository
   secrets, and publishes a GitHub release with `latest.json`. Beta tags publish a prerelease and replace
   the rolling `latest-beta` release.

Installed apps check `releases/latest/download/latest.json` on launch, or the `latest-beta` copy when
the beta channel is on in Settings, and verify downloads against the public key in `tauri.conf.json`.
From the release after 0.8.3 they update themselves: an update found at launch installs behind a
splash and Flux opens on it, and one found while Flux runs waits for the next launch or "Restart to
update" (docs/ARCHITECTURE.md, "Updates"). Apps up to 0.8.3 offer that release through their old
banner, once.
Release builds take the server address from `.env.production`. macOS builds are not code-signed or
notarized.

Icons are generated from `src-tauri/icons/flux-icon.svg` with `npx tauri icon src-tauri/icons/flux-icon.svg`.

The installers' look (the DMG's window and background, the Windows installer's pages) is in
`src-tauri/dmg` and `src-tauri/windows`, drawn by `scripts/installer-art`; docs/ARCHITECTURE.md, "The
installers' look", says how it is built and kept in step with the Tauri CLI. Each push to `next` builds
both installers, unsigned, as artifacts of the Build workflow's run.

## Deploying the server

`docker-compose.yml` runs the server image (built from `Dockerfile`) next to a LiveKit container. It reads
`.env` from the repository root and refuses to start without `BETTER_AUTH_SECRET`, `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET` and `LIVEKIT_URL`. For a real deployment:

- choose a new LiveKit key pair (the development pair is public in this repository);
- set `LIVEKIT_URL` to the address clients use to reach LiveKit, for example `ws://192.168.0.93:7880`;
- to let calls run on other machines too, list their LiveKits in `VOICE_SERVERS` (`.env.example`;
  `docs/ARCHITECTURE.md`, "Voice servers"); to let a second Flux server in another home share the work,
  list it in `PEERS` (`docs/ARCHITECTURE.md`, "Several servers");
- read the owner's code from the log of the first start (`docker compose logs server`), and make the
  owner's account with it. If the owner forgets their password, `docker compose exec server ./flux-server
  password-code <username>` prints a code to choose a new one; admins make them for members in the app;
- behind a proxy on another host (Caddy), set `TRUSTED_PROXIES` to the address the server sees it
  connect from (Docker with a published port keeps the proxy's own address; the server logs the first
  request with `X-Forwarded-For` and its peer, to check): without it every client behind the proxy
  shares one budget of 10 sign-ins in 15 minutes, which anyone can use up. For flux.athion.me it is
  `192.168.0.43` (Caddy on CT 109);
- for room music from the library, set `JELLYFIN_URL` (as the server reaches Jellyfin) and
  `JELLYFIN_TOKEN`, the access token of a Jellyfin user made for Flux: not an administrator, with the
  Music library only (`.env.example` says how to get one), and optionally `ATHION_BOOKS_URL`, where
  admins' requests for missing albums go, and `MUSIC_UPLOAD_KBPS`, what lossless listeners may use
  of the home upload (10,000 by default);
- keep `test` and `e2e` out of `BETTER_AUTH_SECRET`;
- optionally, for the iPhone app's notifications, set `APNS_KEY_PATH` (the .p8 key from Apple
  Developer, mounted into the container), `APNS_KEY_ID` and `APNS_TEAM_ID`; `APNS_TOPIC` is the app's
  bundle id, `me.athion.flux` by default. Without them push is off and the server says so at startup.

```sh
docker compose up -d --build
```

Open TCP 3001 (API and gateway), TCP 7880 (LiveKit signalling), TCP 7881 and UDP 50000-50060 (media).
The database and uploads live in the `flux-data` and `flux-uploads` volumes. The database runs in WAL
mode, so back it up with `sqlite3 flux.db ".backup flux-backup.db"` rather than copying the file while
the server is up.

### GIFs

The picker's GIFs come from [KLIPY](https://klipy.com) through the server, which holds the key: the
app never sees it. They are off until the server has both of these (members then see no GIF button;
admins see one whose tab says a key is needed):

- `GIF_PROVIDER=klipy`
- `GIF_API_KEY`: the app key from KLIPY's partner panel.

Optional: `GIF_CONTENT_FILTER` (`off`, `low`, `medium` or `high`; `low`, G to PG-13, by default) and
`GIF_LOCALE` (the two-letter country results are tuned for). `GIF_PROVIDER=fake` serves a built-in set
of test GIFs, with no key and no network, for development. KLIPY's terms ask for its written approval
before a server calls its API and streams its media, as Flux does: have it before setting the key
(todo.md).
