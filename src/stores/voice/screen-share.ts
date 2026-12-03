import { Track, type LocalTrackPublication, type Room, type TrackPublishDefaults } from "livekit-client";
import { dbg } from "@/lib/debug.js";
import { isNativeVoice } from "./native.js";
import { useGoLiveStore } from "./native-stream.js";
import { SCREEN_SHARE_PRESETS, type ScreenSharePreset, type ScreenShareQuality, type VoiceStore } from "./types.js";

/** Publish defaults for screen share, shared by the voice room and the hybrid screen room. */
export const SCREEN_SHARE_PUBLISH_DEFAULTS = {
  videoCodec: "h264",
  screenShareEncoding: { maxBitrate: 6_000_000, maxFramerate: 60, priority: "high" },
  screenShareSimulcastLayers: [],
  scalabilityMode: "L1T1",
  degradationPreference: "balanced",
  backupCodec: { codec: "vp8" },
} satisfies TrackPublishDefaults;

function screenSharePublication(room: Room): LocalTrackPublication | undefined {
  return room.localParticipant.getTrackPublication(Track.Source.ScreenShare);
}

function applyCaptureConstraints(track: MediaStreamTrack, preset: ScreenSharePreset) {
  if (track.readyState !== "live") return;
  track.contentHint = preset.contentHint;
  track.applyConstraints({
    width: { ideal: preset.width },
    height: { ideal: preset.height },
    frameRate: { ideal: preset.frameRate },
  }).catch((e) => dbg("voice", "Screen share constraints rejected", e));
}

/**
 * Starts or stops sharing. In the desktop app that is the native stream: starting opens the Go
 * Live picker. In a browser `isScreenSharing` follows the room's local publish events.
 */
export async function toggleScreenShare(store: VoiceStore, displaySurface?: "monitor" | "window") {
  if (isNativeVoice()) {
    if (!store.getState().connectedChannelId) return;
    const goLive = useGoLiveStore.getState();
    if (store.getState().isScreenSharing || goLive.live || goLive.starting) await goLive.stop();
    else goLive.openPicker();
    return;
  }
  const { room, screenRoom, isScreenSharing, screenShareQuality } = store.getState();
  const target = screenRoom ?? room;
  if (!target) return;
  try {
    if (isScreenSharing) {
      await target.localParticipant.setScreenShareEnabled(false);
      return;
    }
    const preset = SCREEN_SHARE_PRESETS[screenShareQuality];
    await target.localParticipant.setScreenShareEnabled(
      true,
      {
        audio: true,
        contentHint: preset.contentHint,
        resolution: { width: 3840, height: 2160, frameRate: preset.frameRate },
        preferCurrentTab: false,
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        systemAudio: "include",
        ...(displaySurface && { displaySurface }),
      },
      {
        ...SCREEN_SHARE_PUBLISH_DEFAULTS,
        screenShareEncoding: { maxBitrate: preset.maxBitrate, maxFramerate: preset.frameRate, priority: "high" },
        degradationPreference: preset.degradationPreference,
      },
    );
    const track = screenSharePublication(target)?.track?.mediaStreamTrack;
    if (track) applyCaptureConstraints(track, preset);
  } catch (err) {
    // Includes the user dismissing the browser's share picker.
    dbg("voice", "toggleScreenShare failed", err);
  }
}

/** Retunes a live share to `quality` without republishing. */
export function setScreenShareQuality(store: VoiceStore, quality: ScreenShareQuality) {
  store.setState({ screenShareQuality: quality });
  const { room, screenRoom, isScreenSharing } = store.getState();
  const target = screenRoom ?? room;
  const track = target && isScreenSharing ? screenSharePublication(target)?.track : undefined;
  if (!track) return;

  const preset = SCREEN_SHARE_PRESETS[quality];
  const sender = track.sender;
  if (sender) {
    const params = sender.getParameters();
    if (params.encodings?.length) {
      params.encodings[0].maxBitrate = preset.maxBitrate;
      params.encodings[0].maxFramerate = preset.frameRate;
      sender.setParameters(params).catch((e) => dbg("voice", "Screen share encoding update failed", e));
    }
  }
  applyCaptureConstraints(track.mediaStreamTrack, preset);
}
