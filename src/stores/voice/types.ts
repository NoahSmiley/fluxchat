import type { Room } from "livekit-client";
import type { StoreApi } from "zustand";
import type { VoiceParticipant } from "@/types/shared.js";

export interface AudioSettings {
  audioInputDeviceId: string;
  audioOutputDeviceId: string;
  dtx: boolean;
  /** Krisp noise filter; the browser's own suppression runs only while Krisp is off. */
  noiseSuppression: boolean;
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

export const DEFAULT_SETTINGS: AudioSettings = {
  audioInputDeviceId: "",
  audioOutputDeviceId: "",
  dtx: false,
  noiseSuppression: true,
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
  participantId: string;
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
  room: Room | null;
  /** Hybrid deployments carry screen share on a second, self-hosted LiveKit room. */
  screenRoom: Room | null;
  connectedChannelId: string | null;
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

  joinVoiceChannel: (channelId: string) => Promise<void>;
  leaveVoiceChannel: () => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  /** Push-to-talk / push-to-mute; `silent` skips the mute click. */
  setMuted: (muted: boolean, silent?: boolean) => void;
  setParticipantVolume: (participantId: string, volume: number) => void;
  updateAudioSetting: <K extends keyof AudioSettings>(key: K, value: AudioSettings[K]) => void;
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

  setLobbyMusicVolume: (volume: number) => void;
  stopLobbyMusicAction: () => void;
}

export type VoiceStore = StoreApi<VoiceState>;
