import type { Room } from "livekit-client";
import type { StoreApi } from "zustand";
import type { VoiceParticipant } from "@/types/shared.js";
import type { E2EEStatus } from "@/lib/e2ee/call.js";
import type { NewDeviceKey } from "@/lib/e2ee/known-keys.js";

export interface AudioSettings {
  /** In the desktop app a native device id, in a browser a media device id; "" is the default. */
  audioInputDeviceId: string;
  audioOutputDeviceId: string;
  dtx: boolean;
  /** The browser's own noise suppression (web client only). */
  noiseSuppression: boolean;
  /** The desktop app's noise model (see `voice_models`); DPDFNet-2 unless the user picked one. */
  noiseModel: string;
  /** The user picked `noiseModel`; otherwise it is the default and may fall back on slow machines. */
  noiseModelManual: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  voiceGating: boolean;
  /** Voice gating threshold, 0 (most sensitive) to 1. */
  sensitivity: number;
  adaptiveBitrate: boolean;
  /** Linear gain, 0–2. */
  micVolume: number;
  /** Linear gain, 0–2. */
  speakerVolume: number;
}

export const DEFAULT_NOISE_MODEL = "dpdfnet2";

export const DEFAULT_SETTINGS: AudioSettings = {
  audioInputDeviceId: "",
  audioOutputDeviceId: "",
  dtx: false,
  noiseSuppression: true,
  noiseModel: DEFAULT_NOISE_MODEL,
  noiseModelManual: false,
  echoCancellation: true,
  autoGainControl: true,
  voiceGating: true,
  sensitivity: 0.5,
  adaptiveBitrate: true,
  micVolume: 1.0,
  speakerVolume: 1.0,
};

export interface VoiceUser {
  userId: string;
  username: string;
  isMuted: boolean;
  isDeafened: boolean;
}

export interface ScreenShareInfo {
  /** The member sharing (their user id): pins, tiles, names and avatars key on it. */
  participantId: string;
  /**
   * Who publishes the stream in the screen room: the member themselves (a browser share) or
   * `<userId>-stream` (the desktop app's native stream). The video is looked up by this.
   */
  identity: string;
  username: string;
}

export type ScreenShareQuality = "1080p144" | "1080p60" | "1080p30" | "720p60" | "720p30" | "480p30" | "Lossless";

export interface ScreenSharePreset {
  width: number;
  height: number;
  frameRate: number;
  maxBitrate: number;
  degradationPreference: RTCDegradationPreference;
  contentHint: "detail" | "motion" | "text";
}

// Every preset publishes H.264 with a single layer (L1T1): browsers handle H.264 temporal layers poorly.
export const SCREEN_SHARE_PRESETS: Record<ScreenShareQuality, ScreenSharePreset> = {
  "1080p144": { width: 1920, height: 1080, frameRate: 144, maxBitrate: 12_000_000, degradationPreference: "balanced", contentHint: "motion" },
  "1080p60":  { width: 1920, height: 1080, frameRate: 60,  maxBitrate: 6_000_000,  degradationPreference: "balanced", contentHint: "motion" },
  "1080p30":  { width: 1920, height: 1080, frameRate: 30,  maxBitrate: 4_000_000,  degradationPreference: "balanced", contentHint: "detail" },
  "720p60":   { width: 1280, height: 720,  frameRate: 60,  maxBitrate: 4_000_000,  degradationPreference: "balanced", contentHint: "motion" },
  "720p30":   { width: 1280, height: 720,  frameRate: 30,  maxBitrate: 2_500_000,  degradationPreference: "balanced", contentHint: "detail" },
  "480p30":   { width: 854,  height: 480,  frameRate: 30,  maxBitrate: 1_500_000,  degradationPreference: "balanced", contentHint: "detail" },
  "Lossless": { width: 1920, height: 1080, frameRate: 240, maxBitrate: 20_000_000, degradationPreference: "maintain-resolution", contentHint: "detail" },
};

export type FloatingCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface VoiceState {
  /** The voice room, in a browser. In the desktop app voice runs natively and this stays null. */
  room: Room | null;
  /** The screen room: screen share video and its audio (null only with an older server). */
  screenRoom: Room | null;
  connectedChannelId: string | null;
  /** Our identity in the voice room while connected. */
  localIdentity: string | null;
  connecting: boolean;
  connectionError: string | null;

  isMuted: boolean;
  isDeafened: boolean;
  audioSettings: AudioSettings;
  participantVolumes: Record<string, number>;
  speakingUserIds: Set<string>;
  /** Last time the local user started speaking (idle detection). */
  lastSpokeAt: number;

  participants: VoiceUser[];
  /** Gateway-announced occupants of every voice channel, for the sidebar. */
  channelParticipants: Record<string, VoiceParticipant[]>;

  isScreenSharing: boolean;
  screenSharers: ScreenShareInfo[];
  pinnedScreenShare: string | null;
  theatreMode: boolean;
  screenShareQuality: ScreenShareQuality;
  floatingCorner: FloatingCorner;
  /** The user closed the picture-in-picture stream. */
  floatingDismissed: boolean;
  floatingSize: { width: number; height: number };

  lobbyMusicPlaying: boolean;
  lobbyMusicVolume: number;

  /** The call's end-to-end encryption (docs/E2EE.md); null when not in a call. */
  e2ee: E2EEStatus | null;
  /** People in the call whose device key this client hasn't seen for them before. */
  e2eeNewKeys: NewDeviceKey[];
  /** Participants (LiveKit identities) whose frames this client can't decrypt right now. */
  e2eeUnreadable: Set<string>;

  joinVoiceChannel: (channelId: string) => Promise<void>;
  leaveVoiceChannel: () => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  /** Push-to-talk / push-to-mute; `silent` skips the mute click. */
  setMuted: (muted: boolean, silent?: boolean) => void;
  setParticipantVolume: (participantId: string, volume: number) => void;
  updateAudioSetting: <K extends keyof AudioSettings>(key: K, value: AudioSettings[K]) => void;
  /** Picks the desktop app's noise model (a manual choice, never replaced automatically). */
  setNoiseModel: (model: string) => void;
  /** Applies a new channel bitrate (the adaptive bitrate ceiling) to the live connection. */
  applyBitrate: (bitrate: number) => void;

  toggleScreenShare: (displaySurface?: "monitor" | "window") => Promise<void>;
  pinScreenShare: (participantId: string) => void;
  unpinScreenShare: () => void;
  toggleTheatreMode: () => void;
  setScreenShareQuality: (quality: ScreenShareQuality) => void;
  setFloatingCorner: (corner: FloatingCorner) => void;
  dismissFloating: () => void;
  setFloatingSize: (size: { width: number; height: number }) => void;

  /** Clears the new-key notices once they have been seen. */
  dismissE2EENewKeys: () => void;

  setLobbyMusicVolume: (volume: number) => void;
  stopLobbyMusicAction: () => void;
}

export type VoiceStore = StoreApi<VoiceState>;
