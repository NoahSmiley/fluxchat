import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import type { SpotifyPlayer, SpotifyPlayerEvent, SpotifyStore } from "./types.js";

const SDK_SCRIPT_ID = "spotify-sdk-script";
const RECONNECT_DELAY_MS = 1000;
const DEVICE_POLLS = 10;
const DEVICE_POLL_MS = 500;
const PLAY_ATTEMPTS = 4;
/** A paused state this close to the end means the track finished. */
const END_OF_TRACK_MS = 1000;

const PLAYER_EVENTS: SpotifyPlayerEvent[] = [
  "ready", "not_ready", "player_state_changed",
  "initialization_error", "authentication_error", "account_error", "playback_error",
];

function persist(player: SpotifyPlayer | null, deviceId: string | null) {
  window.__fluxSpotifyPlayer = player;
  window.__fluxSpotifyDeviceId = deviceId;
}

/** Loads the Web Playback SDK once and connects a player as soon as it is ready. */
export function initializeSDK(store: SpotifyStore) {
  const { player, deviceId } = store.getState();
  if (player && deviceId) return;
  if (window.Spotify) {
    connectPlayer(store);
    return;
  }
  window.onSpotifyWebPlaybackSDKReady = () => connectPlayer(store);
  if (document.getElementById(SDK_SCRIPT_ID)) return;
  const script = document.createElement("script");
  script.id = SDK_SCRIPT_ID;
  script.src = "https://sdk.scdn.co/spotify-player.js";
  script.async = true;
  script.crossOrigin = "anonymous"; // required under COEP credentialless
  script.onerror = (e) => dbg("spotify", "SDK script failed to load", e);
  document.body.appendChild(script);
}

export function connectPlayer(store: SpotifyStore) {
  if (!window.Spotify || store.getState().player) return;

  const persisted = window.__fluxSpotifyPlayer;
  const persistedDeviceId = window.__fluxSpotifyDeviceId;
  if (persisted && persistedDeviceId) {
    bindPlayer(persisted, store);
    store.setState({ player: persisted, deviceId: persistedDeviceId });
    return;
  }
  // A player that never became ready is not worth keeping.
  persisted?.disconnect();
  persist(null, null);

  let player: SpotifyPlayer;
  try {
    player = new window.Spotify.Player({
      name: "Flux",
      getOAuthToken: (callback) => {
        api.getSpotifyToken()
          .then(({ accessToken }) => callback(accessToken))
          .catch((e) => dbg("spotify", "Fetching a Spotify token failed", e));
      },
      volume: store.getState().volume,
    });
  } catch (e) {
    dbg("spotify", "Creating the Spotify player failed", e);
    return;
  }
  bindPlayer(player, store);
  player.connect()
    .then((connected) => { if (!connected) dbg("spotify", "Player did not connect: check Premium and the token"); })
    .catch((e) => dbg("spotify", "Player connect failed", e));
  store.setState({ player });
  persist(player, null);
}

/** (Re)binds the player's events to this store; a player kept across HMR still has the old ones. */
function bindPlayer(player: SpotifyPlayer, store: SpotifyStore) {
  for (const event of PLAYER_EVENTS) player.removeListener(event);

  player.addListener("ready", ({ device_id }) => {
    store.setState({ deviceId: device_id });
    persist(player, device_id);
  });
  player.addListener("not_ready", () => {
    store.setState({ deviceId: null });
    persist(player, null);
    setTimeout(() => player.connect(), RECONNECT_DELAY_MS);
  });
  player.addListener("player_state_changed", (state) => {
    store.setState({ playerState: state });
    if (!state) return;
    store.getState().updateActivity();
    if (state.paused && state.duration > 0 && state.position >= state.duration - END_OF_TRACK_MS) {
      store.getState().skip();
    }
  });
  for (const event of ["initialization_error", "authentication_error", "account_error", "playback_error"] as const) {
    player.addListener(event, ({ message }) => dbg("spotify", event, message));
  }
}

export function disconnectPlayer(store: SpotifyStore) {
  const { player } = store.getState();
  if (!player) return;
  player.disconnect();
  store.setState({ player: null, deviceId: null, playerState: null });
  persist(null, null);
}

export async function ensureDeviceId(store: SpotifyStore): Promise<string | null> {
  const { deviceId, player } = store.getState();
  if (deviceId || !player) return deviceId;
  player.connect();
  for (let i = 0; i < DEVICE_POLLS; i++) {
    await new Promise((r) => setTimeout(r, DEVICE_POLL_MS));
    const current = store.getState().deviceId;
    if (current) return current;
  }
  dbg("spotify", "No Spotify device after reconnecting the player");
  return null;
}

/** Starts `uris` on our SDK device, retrying while Spotify has not registered the device yet. */
export async function playOnDevice(deviceId: string, uris: string[], positionMs?: number): Promise<boolean> {
  const body = JSON.stringify({ uris, ...(positionMs !== undefined && positionMs > 0 ? { position_ms: Math.round(positionMs) } : {}) });
  for (let attempt = 1; attempt <= PLAY_ATTEMPTS; attempt++) {
    try {
      const { accessToken } = await api.getSpotifyToken();
      const res = await fetch(`https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body,
      });
      if (res.ok) return true;
      if (res.status !== 404 || attempt === PLAY_ATTEMPTS) {
        dbg("spotify", `play failed with ${res.status}`, await res.text().catch(() => ""));
        return false;
      }
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    } catch (e) {
      dbg("spotify", "play request failed", e);
      return false;
    }
  }
  return false;
}
