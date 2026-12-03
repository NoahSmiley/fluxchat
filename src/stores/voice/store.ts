import { create } from "zustand";
import { toggleDeafen, toggleMute, setMuted } from "./controls.js";
import { initVoiceEvents } from "./events.js";
import { LOBBY_DEFAULT_VOLUME, rampLobbyMusic, stopLobbyMusic } from "./lobby.js";
import { setScreenShareQuality, toggleScreenShare } from "./screen-share.js";
import { activeSession, applyAudioSetting, chooseNoiseModel, joinVoiceChannel, leaveVoiceChannel } from "./session.js";
import { loadAudioSettings, saveAudioSettings } from "./settings.js";
import type { VoiceState } from "./types.js";

const LOBBY_VOLUME_KEY = "flux-lobby-music-volume";

function loadLobbyVolume(): number {
  const stored = parseFloat(localStorage.getItem(LOBBY_VOLUME_KEY) ?? "");
  return Number.isFinite(stored) ? stored : LOBBY_DEFAULT_VOLUME;
}

export const useVoiceStore = create<VoiceState>()((set, get, store) => ({
  room: null,
  screenRoom: null,
  connectedChannelId: null,
  localIdentity: null,
  connecting: false,
  connectionError: null,
  isMuted: false,
  isDeafened: false,
  audioSettings: loadAudioSettings(),
  participantVolumes: {},
  speakingUserIds: new Set<string>(),
  lastSpokeAt: 0,
  participants: [],
  channelParticipants: {},
  isScreenSharing: false,
  screenSharers: [],
  pinnedScreenShare: null,
  theatreMode: false,
  screenShareQuality: "1080p60",
  floatingCorner: "bottom-right",
  floatingDismissed: false,
  floatingSize: { width: 320, height: 180 },
  lobbyMusicPlaying: false,
  lobbyMusicVolume: loadLobbyVolume(),
  e2ee: null,
  e2eeNewKeys: [],
  e2eeUnreadable: new Set<string>(),

  joinVoiceChannel: (channelId) => joinVoiceChannel(store, channelId),
  leaveVoiceChannel: () => leaveVoiceChannel(store),
  toggleMute: () => toggleMute(store),
  toggleDeafen: () => toggleDeafen(store),
  setMuted: (muted, silent) => setMuted(store, muted, silent),

  setParticipantVolume: (participantId, volume) => {
    set((s) => ({ participantVolumes: { ...s.participantVolumes, [participantId]: volume } }));
    activeSession()?.setParticipantVolume(participantId, volume);
  },

  updateAudioSetting: (key, value) => {
    const audioSettings = { ...get().audioSettings, [key]: value };
    set({ audioSettings });
    saveAudioSettings(audioSettings);
    applyAudioSetting(store, key);
  },

  setNoiseModel: (model) => chooseNoiseModel(store, model),

  applyBitrate: (bitrate) => activeSession()?.setChannelBitrate(bitrate),

  toggleScreenShare: (displaySurface) => toggleScreenShare(store, displaySurface),
  setScreenShareQuality: (quality) => setScreenShareQuality(store, quality),
  pinScreenShare: (participantId) => set({ pinnedScreenShare: participantId }),
  unpinScreenShare: () => set({ pinnedScreenShare: null }),
  toggleTheatreMode: () => set((s) => ({ theatreMode: !s.theatreMode })),
  setFloatingCorner: (floatingCorner) => set({ floatingCorner }),
  dismissFloating: () => set({ floatingDismissed: true }),
  setFloatingSize: (floatingSize) => set({ floatingSize }),
  dismissE2EENewKeys: () => set({ e2eeNewKeys: [] }),

  setLobbyMusicVolume: (volume) => {
    localStorage.setItem(LOBBY_VOLUME_KEY, String(volume));
    set({ lobbyMusicVolume: volume });
    rampLobbyMusic(store);
  },
  stopLobbyMusicAction: () => stopLobbyMusic(store),
}));

initVoiceEvents(useVoiceStore);
