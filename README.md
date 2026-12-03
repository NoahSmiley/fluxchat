# Flux

Flux is a self-hosted, Discord-style chat app for a small group: text channels with search, end-to-end
encrypted direct messages, drop-in voice rooms with screen sharing (LiveKit), shared Spotify and YouTube
listening sessions, a soundboard, and custom emoji. People use it through a desktop app for Windows and
macOS (Tauri around a React client) that talks to one Rust server. A native iOS client lives in `ios/`.

How the pieces fit together, the encryption design and the deployment model are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Open work is in [todo.md](todo.md).

## Repository layout

| Path | What it is |
| --- | --- |
| `crates/server` | `flux-server`: Axum REST API, WebSocket gateway, SQLite storage, LiveKit token signing |
| `crates/shared` | Limits and validation helpers used by the server |
| `crates/flux-audio` | The desktop app's voice processing: echo cancellation, noise models, gain control |
| `crates/flux-voice` | The desktop app's native voice client: devices, mixing, the LiveKit transport |
| `src/` | Web client: React 19, TypeScript, Zustand, Vite |
| `src-tauri/` | Desktop shell: Tauri 2 config plus the native commands the client calls |
| `ios/FluxChat` | Native SwiftUI client (XcodeGen project) |
| `e2e/` | Playwright end-to-end tests |
| `scripts/` | Dev launcher and the `npm install` hooks |
| `livekit-server/livekit.yaml` | LiveKit config used by the launcher and `docker-compose.yml` |

## Running locally

You need Rust (stable), Node.js 20 or newer, a LiveKit server binary (`brew install livekit` on macOS, or
a [release build](https://github.com/livekit/livekit/releases) dropped into `livekit-server/`), and for
the desktop app the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.
`yt-dlp` on `PATH` is optional and enables YouTube in listening sessions.

```sh
cp .env.example .env     # the defaults work for local development
npm install              # also copies the VAD assets into public/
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

`npm run dev` serves the client to a normal browser at http://127.0.0.1:1420 instead; Vite proxies
`/api` and `/gateway` to the server. The desktop-only pieces are then missing: the native voice engine
(the browser uses its own audio processing instead), global push-to-talk (Windows), game and music
activity detection, system-wide idle detection (the browser only sees input to the page), popout
windows, and auto-update.

The desktop app's default noise model, DPDFNet-2, needs its weights file (10.5 MB, Apache-2.0). The
first build of `src-tauri` fetches it into `src-tauri/resources/models` (pinned revision, SHA-256
checked) unless `FLUX_AUDIO_MODELS_DIR` already holds `dpdfnet/dpdfnet2_48khz_hr.onnx`; it is bundled
with the app from there. Without network access, run `crates/flux-audio/scripts/fetch-dpdfnet.sh
src-tauri/resources/models` once beforehand.

### Signing in

The sign-in button starts the Athion SSO flow (`ATHION_URL`, https://www.athion.me by default): the
browser opens Athion, and the app finishes signing in once you approve there. The first account to sign
in becomes the owner of the community; everyone after joins it.

Without access to Athion, give `BETTER_AUTH_SECRET` a value starting with `test-` (or `e2e-`) and restart
the server. Development builds (`npm run tauri dev`, `npm run dev`) then show a "Sign in locally" field on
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
npm run test:e2e            # Playwright; starts its own server on :3002 with a throwaway database
cargo test -p flux-server   # server integration tests
cargo test -p flux-tauri    # desktop shell unit tests
cargo test -p flux-voice    # native voice client (playout, concealment, stretching, limiter, settings)
cargo test --release -p flux-audio   # voice processing; release, the models must run in real time
```

The native voice path also has an end-to-end check that needs a LiveKit server (any port; keep it off
the dev stack's):

```sh
FLUX_AUDIO_MODELS_DIR=<dir with dpdfnet/> cargo run --release -p flux-voice --example voice_e2e -- \
  --url ws://127.0.0.1:7890 --clips <wav dir> --dnsmos <dnsmos onnx dir> [--gating] [--scenario 48k-jitter]
```

On a new machine or OS, `cargo run -p flux-voice --example device_check` runs the mic test on the real
devices at zero volume for 20 s and prints what the device and worker threads did (late renders,
concealment, engine time, overflows).

## Releasing the desktop app

1. Bump `version` in both `package.json` and `src-tauri/tauri.conf.json`.
2. Commit, then push a tag: `vX.Y.Z` for a stable release, `vX.Y.Z-beta.N` (or `-rc.N`) for a beta.
3. `.github/workflows/release.yml` builds the Windows NSIS installer and the macOS DMG, signs the updater
   artifacts with the `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` repository
   secrets, and publishes a GitHub release with `latest.json`. Beta tags publish a prerelease and replace
   the rolling `latest-beta` release.

Installed apps check `releases/latest/download/latest.json` on launch, or the `latest-beta` copy when
the beta channel is on in Settings, and verify downloads against the public key in `tauri.conf.json`.
Release builds take the server address and the Spotify client ID from `.env.production`. macOS builds
are not code-signed or notarized.

Icons are generated from `src-tauri/icons/flux-icon.svg` with `npx tauri icon src-tauri/icons/flux-icon.svg`.

## Deploying the server

`docker-compose.yml` runs the server image (built from `Dockerfile`) next to a LiveKit container. It reads
`.env` from the repository root and refuses to start without `BETTER_AUTH_SECRET`, `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET` and `LIVEKIT_URL`. For a real deployment:

- choose a new LiveKit key pair (the development pair is public in this repository);
- set `LIVEKIT_URL` to the address clients use to reach LiveKit, for example `ws://192.168.0.93:7880`;
- keep `test` and `e2e` out of `BETTER_AUTH_SECRET`.

```sh
docker compose up -d --build
```

Open TCP 3001 (API and gateway), TCP 7880 (LiveKit signalling), TCP 7881 and UDP 50000-50060 (media).
The database and uploads live in the `flux-data` and `flux-uploads` volumes. The database runs in WAL
mode, so back it up with `sqlite3 flux.db ".backup flux-backup.db"` rather than copying the file while
the server is up.
