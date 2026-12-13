import type { Room } from "livekit-client";
import type { StoreApi } from "zustand";
import type { VoiceParticipant } from "@/types/shared.js";
import type { E2EEStatus } from "@/lib/e2ee/call.js";
import type { StreamVolume } from "./settings.js";
import type { HolderFlag } from "@/lib/e2ee/hidden-holders.js";
import type { NewDeviceKey } from "@/lib/e2ee/known-keys.js";

export interface AudioSettings {
  /** The native engine's device id; "" is the default. */
  audioInputDeviceId: string;
  audioOutputDeviceId: string;
  dtx: boolean;
  /** The desktop app's noise suppression (DPDFNet-2). */
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  voiceGating: boolean;
  /** Voice gating threshold, 0 (most sensitive) to 1. */
  sensitivity: number;
  /** Linear gain, 0–2. */
  micVolume: number;
  /** Linear gain, 0–2. */
  speakerVolume: number;
  /**
   * Push to talk: the microphone is sent only while the push-to-talk key is held. Takes effect once
   * a key is bound; turning it off keeps the key for next time.
   */
  pushToTalk: boolean;
  /**
   * The push-to-talk sounds, played by the engine in calls: "on" as a hold key opens the
   * microphone (push to talk pressed, push to mute let go), "off" as one closes it.
   */
  pushToTalkOnSound: boolean;
  pushToTalkOffSound: boolean;
}

/** The engine's input mode: push to talk once it's on and a key is bound, voice activity otherwise. */
export type InputMode = "voiceActivity" | "pushToTalk";

/** A key held to talk, or to keep quiet (push to mute). */
export type HoldKey = "talk" | "mute";

export const DEFAULT_SETTINGS: AudioSettings = {
  audioInputDeviceId: "",
  audioOutputDeviceId: "",
  dtx: false,
  noiseSuppression: true,
  echoCancellation: true,
  autoGainControl: true,
  voiceGating: false,
  sensitivity: 0.5,
  micVolume: 1.0,
  speakerVolume: 0.5,
  pushToTalk: false,
  pushToTalkOnSound: true,
  pushToTalkOffSound: true,
};

export interface VoiceUser {
  userId: string;
  username: string;
  isMuted: boolean;
  isDeafened: boolean;
  /** The mute or deafen is a moderator's, not their own. */
  moderated?: boolean;
}

export interface ScreenShareInfo {
  /** The member sharing (their user id): pins, tiles, names and avatars key on it. */
  participantId: string;
  /**
   * Who publishes the stream in the screen room: `<userId>-stream` (the desktop app's native
   * stream), or the member themselves. The video is looked up by this.
   */
  identity: string;
  username: string;
  /** What they share, in a word or two ("Zed", "Built-in Display"), when their app says (`flux.sharing`). */
  sharing?: string;
}

export type FloatingCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface VoiceState {
  /** The screen room: screen share video and its audio (null only with an older server). */
  screenRoom: Room | null;
  connectedChannelId: string | null;
  /** Our identity in the call while connected. */
  localIdentity: string | null;
  connecting: boolean;
  connectionError: string | null;

  /**
   * The user's own mute (the mute button, the toggle-mute key): a setting kept until changed. What
   * shows of the mute everywhere is `selfMuted` (self-mute.ts), of which this is one reason.
   */
  isMuted: boolean;
  isDeafened: boolean;
  /**
   * The microphone is being sent right now, as the engine says: unmuted, undeafened, not held back
   * by the server, push to mute not held and, under push to talk, the key held. Speaking
   * indicators, the mic button and your mute mark follow it, never `isMuted` alone.
   */
  transmitting: boolean;
  /**
   * Who holds each hold key down now, as reported: bit 1 this window's own key events, bit 2 the
   * global hook (the shell's reports), each a layer of the engine's gate as it counts them. Only
   * shown (the mic button tells push to mute held from push to talk waiting); the engine moves
   * the gate itself.
   */
  heldKeys: Record<HoldKey, number>;
  /** A moderator muted or deafened us in this server (enforced by the server, shown here). */
  serverMuted: boolean;
  serverDeafened: boolean;
  audioSettings: AudioSettings;
  participantVolumes: Record<string, number>;
  /** Each streamer's stream audio, by user id: its own level and mute, apart from their voice. */
  streamVolumes: Record<string, StreamVolume>;
  speakingUserIds: Set<string>;
  /** Last time the local user started speaking (idle detection). */
  lastSpokeAt: number;

  participants: VoiceUser[];
  /** Gateway-announced occupants of every voice channel, for the sidebar. */
  channelParticipants: Record<string, VoiceParticipant[]>;

  isScreenSharing: boolean;
  /** The live streams of the call, announced: nothing of them is received until one is watched. */
  screenSharers: ScreenShareInfo[];
  /**
   * The stream the user chose to watch (its sharer's member id), or null. Watching starts only with
   * Watch and ends only with Stop watching, closing the floating player or the pop-out with its
   * close button, watching another stream, leaving the call or the stream ending (docs/DESIGN.md,
   * "Watching"). Only the watched stream's video and audio are received (subscriptions.ts).
   */
  watchedScreenShare: string | null;
  /** The watched stream shows in its own window (the pop-out), not in this one. */
  streamPoppedOut: boolean;
  /** Who watches each live stream: its sharer's member id to the members watching it, us included. */
  streamViewers: Record<string, string[]>;
  /** When each live stream started while we were in the call (ms), by its sharer: the stream toasts. */
  streamStarts: Record<string, number>;
  /** The watched stream fills the call view (from the Streams tab). */
  theatreMode: boolean;
  floatingCorner: FloatingCorner;
  floatingSize: { width: number; height: number };

  lobbyMusicPlaying: boolean;
  lobbyMusicVolume: number;

  /** The call's end-to-end encryption (docs/E2EE.md); null when not in a call. */
  e2ee: E2EEStatus | null;
  /** People in the call whose device key this client hasn't seen for them before. */
  e2eeNewKeys: NewDeviceKey[];
  /** Key holders the call doesn't show, or that are in it twice: latched until acknowledged (lib/e2ee/hidden-holders.ts). */
  e2eeFlags: HolderFlag[];
  /** Participants (LiveKit identities) whose frames this client can't decrypt right now. */
  e2eeUnreadable: Set<string>;

  joinVoiceChannel: (channelId: string) => Promise<void>;
  leaveVoiceChannel: () => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  /**
   * The bound push-to-talk or push-to-mute key went down or up in the app window. Only that key's
   * own layer of the engine's gate moves; it never touches the mute.
   */
  holdKey: (key: HoldKey, down: boolean) => void;
  /**
   * The global hook reports a hold key down or up (the shell has moved the engine's gate itself):
   * only `heldKeys` follows.
   */
  globalHold: (key: HoldKey, down: boolean) => void;
  /** Turns push to talk on or off, in a call or not; on with no key bound starts recording one. */
  setPushToTalk: (on: boolean) => void;
  setParticipantVolume: (participantId: string, volume: number) => void;
  /** A streamer's stream volume (0..2) and mute, kept per streamer across launches. */
  setStreamVolume: (userId: string, volume: number) => void;
  setStreamMuted: (userId: string, muted: boolean) => void;
  updateAudioSetting: <K extends keyof AudioSettings>(key: K, value: AudioSettings[K]) => void;
  /** Applies a new channel bitrate to the live connection. */
  applyBitrate: (bitrate: number) => void;

  /** Opens the Go Live picker, or stops our stream. */
  toggleScreenShare: () => Promise<void>;
  /** Watches `participantId`'s stream (ending any other); the call view's Watch is `watchStream`. */
  watchScreenShare: (participantId: string) => void;
  stopWatchingScreenShare: () => void;
  setStreamPoppedOut: (poppedOut: boolean) => void;
  toggleTheatreMode: () => void;
  setFloatingCorner: (corner: FloatingCorner) => void;
  setFloatingSize: (size: { width: number; height: number }) => void;

  /** Clears the new-key notices once they have been seen. */
  dismissE2EENewKeys: () => void;
  /** The hidden-holder warning was seen: clears the flags of holders no longer hidden. */
  acknowledgeE2EEFlags: () => void;

  setLobbyMusicVolume: (volume: number) => void;
  stopLobbyMusicAction: () => void;
}

export type VoiceStore = StoreApi<VoiceState>;
