import { dbg } from "@/lib/debug.js";
import { audioContext, holdAudio } from "@/lib/audioContext.js";
import { useMusicStore } from "@/stores/music/store.js";
import type { VoiceStore } from "./types.js";

export const LOBBY_DEFAULT_VOLUME = 0.15;

const WAIT_MS = 120_000;
const FADE_IN_S = 2;
const FADE_OUT_S = 1;
const RAMP_S = 0.1;

interface Player {
  audio: HTMLAudioElement;
  /** Through the app's one AudioContext, held while it plays. */
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
  release: () => void;
}

let waitTimer: ReturnType<typeof setTimeout> | null = null;
let player: Player | null = null;

const lobbyGain = (store: VoiceStore) => {
  const { lobbyMusicVolume, audioSettings } = store.getState();
  return lobbyMusicVolume * audioSettings.speakerVolume;
};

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
  } else if (!waitTimer && !player) {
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

/** Follows changes to the lobby volume or the speaker volume. */
export function rampLobbyMusic(store: VoiceStore) {
  if (!player) return;
  const { gain, ctx } = player;
  gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(lobbyGain(store), ctx.currentTime + RAMP_S);
}

function start(store: VoiceStore) {
  // The room's own music is playing: no waiting-room loop over it.
  if (useMusicStore.getState().room?.current?.startedAt != null) return;
  const ctx = audioContext();
  if (!ctx) return;
  const audio = new Audio("/lobby-music.mp3");
  audio.loop = true;
  const release = holdAudio();
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(lobbyGain(store), ctx.currentTime + FADE_IN_S);
  const source = ctx.createMediaElementSource(audio);
  source.connect(gain).connect(ctx.destination);
  const started: Player = { audio, ctx, source, gain, release };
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
  const { audio, source, gain } = player;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  source.disconnect();
  gain.disconnect();
  player.release();
}

function clearWait() {
  if (waitTimer) clearTimeout(waitTimer);
  waitTimer = null;
}
