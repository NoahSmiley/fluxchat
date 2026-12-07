// The Spotify Web Playback SDK, run for the Flux window that embeds this page. The shell serves the
// page on an origin of its own (src-tauri/src/spotify.rs: flux-spotify://localhost, on Windows
// http://flux-spotify.localhost) under a policy that allows the SDK's script and its player frame
// and no connections, so the SDK's code can't open the window's storage (the DM keys among it) or
// its cookies, and can't reach Tauri's IPC. The window and this page talk over postMessage, in the
// commands and events below and nothing else; src/stores/spotify/frame.ts is the window's side, and
// docs/ARCHITECTURE.md ("The Spotify SDK's frame") the design.
//
// Commands from the window, the only messages this page takes:
//   connect {id, volume}   create the SDK's player (at that volume) the first time, then connect it
//   disconnect, pause, resume, seek {positionMs}, volume {volume}
//   token {id, token}      the Spotify access token a token-request asked for
// Events to the window:
//   sdk {loaded}           whether the SDK's script loaded
//   token-request {id}     the SDK wants an access token
//   connected {id, connected}, ready {deviceId}, not-ready {deviceId}
//   state {state}          the playback state, cut to the fields the window uses
//   error {kind, message}  one of the SDK's four error events
//
// Plain JavaScript, not built: the shell embeds this file as it is (no ?. or ?? for older WebKit).

export const SDK_URL = "https://sdk.scdn.co/spotify-player.js";

const ERRORS = ["initialization_error", "authentication_error", "account_error", "playback_error"];
/** A Spotify access token is a few hundred characters. */
const MAX_TOKEN_LENGTH = 4096;
const MAX_TEXT_LENGTH = 500;
const MAX_ITEMS = 16;

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value) => Number.isSafeInteger(value) && value >= 0;
const isMs = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
// NaN fails both comparisons.
const isVolume = (value) => typeof value === "number" && value >= 0 && value <= 1;
const text = (value) => (typeof value === "string" ? value.slice(0, MAX_TEXT_LENGTH) : "");
const ms = (value) => (isMs(value) ? value : 0);
const items = (value) => (Array.isArray(value) ? value.slice(0, MAX_ITEMS).filter(isRecord) : []);

/** The command in a message from the window, or null for anything else. */
export function readCommand(data) {
  if (!isRecord(data)) return null;
  switch (data.type) {
    case "connect":
      return isId(data.id) && isVolume(data.volume) ? { type: "connect", id: data.id, volume: data.volume } : null;
    case "disconnect":
    case "pause":
    case "resume":
      return { type: data.type };
    case "seek":
      return isMs(data.positionMs) ? { type: "seek", positionMs: Math.round(data.positionMs) } : null;
    case "volume":
      return isVolume(data.volume) ? { type: "volume", volume: data.volume } : null;
    case "token":
      return isId(data.id) && typeof data.token === "string" && data.token.length > 0 && data.token.length <= MAX_TOKEN_LENGTH
        ? { type: "token", id: data.id, token: data.token }
        : null;
    default:
      return null;
  }
}

/** The SDK's playback state, cut to what the window uses (SpotifyPlayerState in its types.ts). */
export function stateForWindow(state) {
  if (!isRecord(state)) return null;
  const trackWindow = isRecord(state.track_window) ? state.track_window : {};
  const track = isRecord(trackWindow.current_track) ? trackWindow.current_track : null;
  const album = track && isRecord(track.album) ? track.album : {};
  return {
    paused: state.paused === true,
    position: ms(state.position),
    duration: ms(state.duration),
    track_window: {
      current_track: track && {
        uri: text(track.uri),
        name: text(track.name),
        artists: items(track.artists).map((artist) => ({ name: text(artist.name) })),
        album: { name: text(album.name), images: items(album.images).map((image) => ({ url: text(image.url) })) },
        duration_ms: ms(track.duration_ms),
      },
    },
  };
}

/** Loads the SDK into `win`, a frame, and runs it for the window that embeds it. */
export function start(win) {
  const parent = win.parent;
  // Whoever embeds this page is its window. Nothing sent to it is secret, and the window checks
  // where each message comes from.
  const send = (event) => parent.postMessage(event, "*");
  const tokenRequests = new Map();
  let nextTokenRequest = 0;
  let player = null;

  function createPlayer(volume) {
    const created = new win.Spotify.Player({
      name: "Flux",
      volume,
      getOAuthToken: (callback) => {
        const id = nextTokenRequest++;
        tokenRequests.set(id, callback);
        send({ type: "token-request", id });
      },
    });
    created.addListener("ready", (data) => send({ type: "ready", deviceId: text(data && data.device_id) }));
    created.addListener("not_ready", (data) => send({ type: "not-ready", deviceId: text(data && data.device_id) }));
    created.addListener("player_state_changed", (state) => send({ type: "state", state: stateForWindow(state) }));
    for (const kind of ERRORS) {
      created.addListener(kind, (data) => send({ type: "error", kind, message: text(data && data.message) }));
    }
    return created;
  }

  function run(command) {
    if (command.type === "token") {
      const callback = tokenRequests.get(command.id);
      tokenRequests.delete(command.id);
      if (callback) callback(command.token);
    } else if (command.type === "connect") {
      if (!win.Spotify) return;
      if (!player) player = createPlayer(command.volume);
      const connected = (value) => send({ type: "connected", id: command.id, connected: value === true });
      player.connect().then(connected, () => connected(false));
    } else if (player) {
      if (command.type === "disconnect") player.disconnect();
      else if (command.type === "pause") player.pause();
      else if (command.type === "resume") player.resume();
      else if (command.type === "seek") player.seek(command.positionMs);
      else if (command.type === "volume") player.setVolume(command.volume);
    }
  }

  win.addEventListener("message", (event) => {
    // The SDK's own player frame talks to this page too; only the window gives commands.
    if (event.source !== parent) return;
    const command = readCommand(event.data);
    if (command) run(command);
  });

  win.onSpotifyWebPlaybackSDKReady = () => send({ type: "sdk", loaded: true });
  const script = win.document.createElement("script");
  script.src = SDK_URL;
  script.onerror = () => send({ type: "sdk", loaded: false });
  win.document.head.append(script);
}

if (typeof window !== "undefined" && window.parent !== window) start(window);
