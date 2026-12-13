import { dbg } from "@/lib/debug.js";
import { audioContext, holdAudio } from "@/lib/audioContext.js";
import { API_BASE } from "@/lib/serverUrl.js";
import { useMusicStore } from "@/stores/music/store.js";
import { callOutputLevel } from "./output-level.js";
import type { VoiceStore } from "./types.js";

export const LOBBY_DEFAULT_VOLUME = 0.15;

const WAIT_MS = 120_000;
const FADE_IN_S = 2;
const FADE_OUT_S = 1;
const RAMP_S = 0.1;

/**
 * The loop lives on the server (crates/server/src/routes/lobby.rs), not in the app: fetched the
 * first time it plays, and kept in Cache Storage from then on (the webview's own cache, should
 * Cache Storage be missing). A new recording gets a new address there.
 */
const LOBBY_MUSIC_URL = `${API_BASE}/lobby-music.mp3`;
const MEDIA_CACHE = "flux-media";

interface Player {
  audio: HTMLAudioElement;
  /** Through the app's one AudioContext, held while it plays. */
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
  release: () => void;
  /** The recording's object URL. */
  url: string;
}

let waitTimer: ReturnType<typeof setTimeout> | null = null;
let player: Player | null = null;
/** The recording being fetched for a start, until it plays or the start is called off. */
let starting: object | null = null;

/** The loop's own volume times the call's level (silent while deafened). */
const lobbyGain = (store: VoiceStore) => store.getState().lobbyMusicVolume * callOutputLevel(store.getState());

/** The recording: kept from before, or fetched now and kept. */
export async function lobbyMusic(): Promise<Blob> {
  const cache = typeof caches === "undefined" ? null : await caches.open(MEDIA_CACHE).catch(() => null);
  const kept = await cache?.match(LOBBY_MUSIC_URL).catch(() => undefined);
  if (kept) return kept.blob();
  const res = await fetch(LOBBY_MUSIC_URL);
  if (!res.ok) throw new Error(`The lobby music didn't load (${res.status})`);
  await cache?.put(LOBBY_MUSIC_URL, res.clone()).catch(() => {});
  return res.blob();
}

/**
 * The waiting-room loop: starts after two minutes alone in a voice channel, fades out as soon as
 * anyone else is there. Counts gateway-announced occupants too, since they may still be connecting.
 */
export function updateLobbyMusic(store: VoiceStore) {
  if (localStorage.getItem("flux-lobby-music-enabled") === "false") return;
  const { connectedChannelId, channelParticipants, participants } = store.getState();
  if (!connectedChannelId) return;
  const announced = channelParticipants[connectedChannelId]?.length ?? 0;
  const alone = participants.length <= 1 && announced <= 1;
  if (!alone) {
    clearWait();
    if (player) fadeOut(store);
  } else if (!waitTimer && !player && !starting) {
    waitTimer = setTimeout(() => {
      waitTimer = null;
      start(store);
    }, WAIT_MS);
  }
}

export function stopLobbyMusic(store: VoiceStore) {
  clearWait();
  if (player) release(player);
  player = null;
  store.setState({ lobbyMusicPlaying: false });
}

/** Follows changes to the lobby volume or the call's level (the speaker volume, a deafen). */
export function rampLobbyMusic(store: VoiceStore) {
  if (!player) return;
  const { gain, ctx } = player;
  gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(lobbyGain(store), ctx.currentTime + RAMP_S);
}

function start(store: VoiceStore) {
  // The room's own music is playing: no waiting-room loop over it.
  if (useMusicStore.getState().room?.current?.startedAt != null) return;
  const token = {};
  starting = token;
  lobbyMusic().then((recording) => {
    // Called off meanwhile: someone came, or the call ended.
    if (starting !== token) return;
    starting = null;
    play(store, recording);
  }).catch((e) => {
    if (starting === token) starting = null;
    dbg("voice", "Lobby music failed to load", e);
  });
}

function play(store: VoiceStore, recording: Blob) {
  const ctx = audioContext();
  if (!ctx) return;
  const url = URL.createObjectURL(recording);
  const audio = new Audio(url);
  audio.loop = true;
  const release = holdAudio();
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(lobbyGain(store), ctx.currentTime + FADE_IN_S);
  const source = ctx.createMediaElementSource(audio);
  source.connect(gain).connect(ctx.destination);
  const started: Player = { audio, ctx, source, gain, release, url };
  player = started;
  store.setState({ lobbyMusicPlaying: true });
  audio.play().catch((e) => {
    dbg("voice", "Lobby music failed to play", e);
    if (player === started) stopLobbyMusic(store);
  });
}

function fadeOut(store: VoiceStore) {
  const fading = player!;
  player = null;
  const { gain, ctx } = fading;
  gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(0, ctx.currentTime + FADE_OUT_S);
  setTimeout(() => release(fading), FADE_OUT_S * 1000);
  store.setState({ lobbyMusicPlaying: false });
}

function release(player: Player) {
  const { audio, source, gain, url } = player;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  source.disconnect();
  gain.disconnect();
  URL.revokeObjectURL(url);
  player.release();
}

function clearWait() {
  if (waitTimer) clearTimeout(waitTimer);
  waitTimer = null;
  starting = null;
}
