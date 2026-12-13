import { create } from "zustand";
import { globalHold, holdKey, setPushToTalk, toggleDeafen, toggleMute, toggleScreenShare } from "./controls.js";
import { initVoiceEvents } from "./events.js";
import { LOBBY_DEFAULT_VOLUME, rampLobbyMusic, stopLobbyMusic } from "./lobby.js";
import { activeSession, applyAudioSetting, applyBitrate, joinVoiceChannel, leaveVoiceChannel } from "./session.js";
import {
  loadAudioSettings, loadParticipantVolumes, loadStreamVolumes, saveAudioSettings, saveParticipantVolumes, saveStreamVolumes,
  STREAM_VOLUME_DEFAULT, streamLevel, type StreamVolume,
} from "./settings.js";
import type { VoiceState } from "./types.js";

const LOBBY_VOLUME_KEY = "flux-lobby-music-volume";

function loadLobbyVolume(): number {
  const stored = parseFloat(localStorage.getItem(LOBBY_VOLUME_KEY) ?? "");
  return Number.isFinite(stored) ? stored : LOBBY_DEFAULT_VOLUME;
}

/** A streamer's stream volume changed: kept, and applied where their stream's audio plays. */
function changeStreamVolume(userId: string, change: Partial<StreamVolume>) {
  const { streamVolumes } = useVoiceStore.getState();
  const next = { ...STREAM_VOLUME_DEFAULT, ...streamVolumes[userId], ...change };
  const all = { ...streamVolumes, [userId]: next };
  useVoiceStore.setState({ streamVolumes: all });
  saveStreamVolumes(all);
  activeSession()?.setStreamVolume(userId, streamLevel(next));
}

export const useVoiceStore = create<VoiceState>()((set, get, store) => ({
  screenRoom: null,
  connectedChannelId: null,
  localIdentity: null,
  connecting: false,
  connectionError: null,
  isMuted: false,
  isDeafened: false,
  transmitting: false,
  heldKeys: { talk: 0, mute: 0 },
  serverMuted: false,
  serverDeafened: false,
  audioSettings: loadAudioSettings(),
  participantVolumes: loadParticipantVolumes(),
  streamVolumes: loadStreamVolumes(),
  speakingUserIds: new Set<string>(),
  lastSpokeAt: 0,
  participants: [],
  channelParticipants: {},
  isScreenSharing: false,
  screenSharers: [],
  watchedScreenShare: null,
  streamPoppedOut: false,
  streamViewers: {},
  streamStarts: {},
  theatreMode: false,
  floatingCorner: "bottom-right",
  floatingSize: { width: 320, height: 180 },
  lobbyMusicPlaying: false,
  lobbyMusicVolume: loadLobbyVolume(),
  e2ee: null,
  e2eeNewKeys: [],
  e2eeFlags: [],
  e2eeUnreadable: new Set<string>(),

  joinVoiceChannel: (channelId) => joinVoiceChannel(store, channelId),
  leaveVoiceChannel: () => leaveVoiceChannel(store),
  toggleMute: () => toggleMute(store),
  toggleDeafen: () => toggleDeafen(store),
  holdKey: (key, down) => holdKey(store, key, down),
  globalHold: (key, down) => globalHold(store, key, down),
  setPushToTalk: (on) => setPushToTalk(store, on),

  setParticipantVolume: (participantId, volume) => {
    const participantVolumes = { ...get().participantVolumes, [participantId]: volume };
    set({ participantVolumes });
    saveParticipantVolumes(participantVolumes);
    activeSession()?.setParticipantVolume(participantId, volume);
  },

  setStreamVolume: (userId, volume) => changeStreamVolume(userId, { volume: Math.min(Math.max(volume, 0), 2) }),
  setStreamMuted: (userId, muted) => changeStreamVolume(userId, { muted }),

  updateAudioSetting: (key, value) => {
    const audioSettings = { ...get().audioSettings, [key]: value };
    set({ audioSettings });
    saveAudioSettings(audioSettings);
    applyAudioSetting(store, key);
  },

  applyBitrate,

  toggleScreenShare: () => toggleScreenShare(store),
  watchScreenShare: (participantId) => {
    if (!get().screenSharers.some((s) => s.participantId === participantId)) return;
    set({ watchedScreenShare: participantId });
  },
  stopWatchingScreenShare: () => set({ watchedScreenShare: null, streamPoppedOut: false, theatreMode: false }),
  setStreamPoppedOut: (streamPoppedOut) => set((s) => (s.watchedScreenShare ? { streamPoppedOut, theatreMode: false } : {})),
  toggleTheatreMode: () => set((s) => ({ theatreMode: !!s.watchedScreenShare && !s.streamPoppedOut && !s.theatreMode })),
  setFloatingCorner: (floatingCorner) => set({ floatingCorner }),
  setFloatingSize: (floatingSize) => set({ floatingSize }),
  dismissE2EENewKeys: () => set({ e2eeNewKeys: [] }),
  acknowledgeE2EEFlags: () => activeSession()?.encryption?.acknowledgeFlags(),

  setLobbyMusicVolume: (volume) => {
    localStorage.setItem(LOBBY_VOLUME_KEY, String(volume));
    set({ lobbyMusicVolume: volume });
    rampLobbyMusic(store);
  },
  stopLobbyMusicAction: () => stopLobbyMusic(store),
}));

initVoiceEvents(useVoiceStore);
