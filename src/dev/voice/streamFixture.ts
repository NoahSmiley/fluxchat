import { useGoLiveStore } from "@/stores/voice/native-stream.js";
import { DEFAULT_CHOICE, resolveChoice } from "@/stores/voice/go-live.js";
import type { NativeStreamCaps, NativeStreamStats, NativeStreamTarget } from "@/stores/voice/native.js";

/**
 * The native stream on fixture data (dev only): what the Go Live picker lists, pictures of it,
 * the encoders, and a stream that is live. Nothing here reaches the engine; the store's actions
 * are local stand-ins.
 */

export const TARGETS: NativeStreamTarget[] = [
  { id: "display:1", kind: "display", name: "Built-in Display", appName: null, width: 3456, height: 2234, refreshHz: 120 },
  { id: "display:2", kind: "display", name: "Display 1", appName: null, width: 2560, height: 1440, refreshHz: 60 },
  { id: "window:11", kind: "window", name: "session.rs — fluxchat", appName: "Zed", width: 2880, height: 1800, refreshHz: 120 },
  { id: "window:12", kind: "window", name: "Pull request 412 · stream picker", appName: "Safari", width: 2560, height: 1600, refreshHz: 120 },
  { id: "window:13", kind: "window", name: "cargo run --example stream_e2e", appName: "Terminal", width: 1640, height: 1040, refreshHz: 120 },
  { id: "window:14", kind: "window", name: "Raid night, week 6", appName: "Notes", width: 1200, height: 1500, refreshHz: 120 },
  { id: "window:15", kind: "window", name: "Hollow Peaks", appName: "Hollow Peaks", width: 2560, height: 1440, refreshHz: 120 },
  { id: "app:301", kind: "application", name: "Zed", appName: null, width: 3456, height: 2234, refreshHz: 120 },
  { id: "app:302", kind: "application", name: "Safari", appName: null, width: 3456, height: 2234, refreshHz: 120 },
  { id: "app:303", kind: "application", name: "Terminal", appName: null, width: 3456, height: 2234, refreshHz: 120 },
];

/** An M4 Pro's encoders, as `stream_caps` measures them. */
export const CAPS: NativeStreamCaps[] = [
  { codec: "hevc", maxWidth: 4096, maxHeight: 2304, maxFps: 236, name: "Apple HEVC (HW)" },
  { codec: "h264", maxWidth: 4096, maxHeight: 2304, maxFps: 214, name: "Apple H.264 (HW)" },
];

// ── Pictures: flat drawings of each kind of window, no network ──

type Painter = (ctx: CanvasRenderingContext2D, w: number, h: number) => void;

const editor: Painter = (ctx, w, h) => {
  ctx.fillStyle = "#1b1d22";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#24272e";
  ctx.fillRect(0, 0, w * 0.17, h);
  ctx.fillRect(0, 0, w, h * 0.05);
  const palette = ["#c678dd", "#61afef", "#98c379", "#e5c07b", "#abb2bf", "#56b6c2"];
  for (let line = 0; line < 34; line++) {
    let x = w * 0.2 + ((line * 37) % 4) * w * 0.018;
    const y = h * 0.08 + line * h * 0.026;
    for (let word = 0; word < 1 + ((line * 7) % 5); word++) {
      const len = w * (0.03 + ((line * 31 + word * 17) % 90) / 1000);
      ctx.fillStyle = palette[(line + word) % palette.length];
      ctx.fillRect(x, y, len, h * 0.011);
      x += len + w * 0.009;
    }
  }
  ctx.fillStyle = "#2c3038";
  for (let i = 0; i < 16; i++) ctx.fillRect(w * 0.015, h * 0.08 + i * h * 0.03, w * (0.07 + ((i * 53) % 60) / 1000), h * 0.011);
};

const browser: Painter = (ctx, w, h) => {
  ctx.fillStyle = "#f4f5f7";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#e3e5e9";
  ctx.fillRect(0, 0, w, h * 0.07);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(w * 0.25, h * 0.018, w * 0.5, h * 0.035);
  ctx.fillStyle = "#24292f";
  ctx.fillRect(w * 0.08, h * 0.13, w * 0.42, h * 0.03);
  ctx.fillStyle = "#57606a";
  for (let i = 0; i < 12; i++) ctx.fillRect(w * 0.08, h * (0.2 + i * 0.045), w * (0.5 + ((i * 41) % 30) / 100), h * 0.012);
  ctx.fillStyle = "#2da44e";
  ctx.fillRect(w * 0.08, h * 0.78, w * 0.12, h * 0.045);
  ctx.fillStyle = "#d0d7de";
  ctx.fillRect(w * 0.7, h * 0.13, w * 0.22, h * 0.5);
};

const terminal: Painter = (ctx, w, h) => {
  ctx.fillStyle = "#0c0d0f";
  ctx.fillRect(0, 0, w, h);
  const colors = ["#9fd6d0", "#d8dee9", "#a3be8c", "#d8dee9", "#ebcb8b"];
  for (let i = 0; i < 26; i++) {
    ctx.fillStyle = colors[i % colors.length];
    ctx.fillRect(w * 0.03, h * (0.05 + i * 0.034), w * (0.2 + ((i * 67) % 55) / 100), h * 0.014);
  }
};

const notes: Painter = (ctx, w, h) => {
  ctx.fillStyle = "#fbf8ef";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#2b2a27";
  ctx.fillRect(w * 0.1, h * 0.08, w * 0.55, h * 0.03);
  ctx.fillStyle = "#6d6a63";
  for (let i = 0; i < 20; i++) ctx.fillRect(w * 0.1, h * (0.16 + i * 0.035), w * (0.4 + ((i * 29) % 40) / 100), h * 0.01);
};

const game: Painter = (ctx, w, h) => {
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, "#3b4a5a");
  sky.addColorStop(0.6, "#c9a36a");
  sky.addColorStop(1, "#2a2219");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#1c1712";
  ctx.beginPath();
  ctx.moveTo(0, h * 0.75);
  for (let x = 0; x <= w; x += w / 12) ctx.lineTo(x, h * (0.62 + 0.1 * Math.sin(x / w * 9)));
  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  ctx.fill();
  ctx.fillStyle = "#e9e2cf";
  ctx.fillRect(w * 0.04, h * 0.9, w * 0.2, h * 0.012);
};

const desktop: Painter = (ctx, w, h) => {
  ctx.fillStyle = "#2f3440";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#1e2128";
  ctx.fillRect(0, 0, w, h * 0.03);
  ctx.save();
  ctx.translate(w * 0.06, h * 0.08);
  editor(ctx, w * 0.6, h * 0.62);
  ctx.restore();
  ctx.save();
  ctx.translate(w * 0.5, h * 0.36);
  browser(ctx, w * 0.44, h * 0.5);
  ctx.restore();
  ctx.fillStyle = "#1e2128";
  ctx.fillRect(w * 0.3, h * 0.94, w * 0.4, h * 0.045);
};

const PAINTERS: Record<string, Painter> = {
  "display:1": desktop,
  "display:2": game,
  "window:11": editor,
  "window:12": browser,
  "window:13": terminal,
  "window:14": notes,
  "window:15": game,
  "app:301": editor,
  "app:302": browser,
  "app:303": terminal,
};

function picture(target: NativeStreamTarget, max: number): string {
  const s = Math.min(max / target.width, max / target.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(target.width * s);
  canvas.height = Math.round(target.height * s);
  const ctx = canvas.getContext("2d")!;
  (PAINTERS[target.id] ?? desktop)(ctx, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.8);
}

/** The live stream's numbers: 1440p60 HEVC from a MacBook display, a second in. */
export const LIVE_STATS: NativeStreamStats = {
  state: "live", codec: "hevc", negotiatedCodec: "video/H265", mode: "motion",
  captureWidth: 3456, captureHeight: 2234, width: 2228, height: 1440, fps: 60,
  captureFps: 58.6, repeatFps: 1.4, encodedFps: 60, encodeMs: 3.1, encodeMaxMs: 5.4,
  bitrateKbps: 17_840, targetKbps: 20_000, firstTargetKbps: 20_000, presetKbps: 20_000, encoderKbps: 20_000,
  framesCaptured: 5_412, framesRepeated: 96, framesEncoded: 5_508, framesSent: 5_508,
  droppedQueue: 0, droppedEncoder: 0, droppedSend: 0, droppedWebrtc: 0, skippedRate: 0, skippedInsecure: 12,
  keyframes: 3, keyframeRequests: 2, resolutionChanges: 0, encoderErrors: 0, audioFramesSent: 4_610,
  rtpFramesEncoded: 5_508, rtpFramesSent: 5_508, rtpKeyFrames: 3, packetsSent: 61_220, retransmittedPackets: 4,
  nackCount: 2, pliCount: 1, firCount: 0, packetSendDelayMs: 1.2, rttMs: 3.4, fractionLost: 0,
  availableOutgoingKbps: 41_200, qualityLimitation: "none",
};

export type StreamScene = "picker" | "permission" | "live" | "fallback" | "ended" | null;

/** Puts the Go Live store into a scene, with local stand-ins for every engine call. */
export function applyStreamScene(scene: StreamScene) {
  const thumbnails = Object.fromEntries(TARGETS.map((t) => [t.id, picture(t, 480)]));
  const choice = resolveChoice({ ...DEFAULT_CHOICE, targetId: "display:1", resolution: "1440p", fps: 60 }, TARGETS, CAPS);
  const live = scene === "live" || scene === "fallback";
  useGoLiveStore.setState({
    pickerOpen: scene === "picker" || scene === "permission",
    choice,
    targets: scene === "permission" ? [] : TARGETS,
    permissionDenied: scene === "permission",
    thumbnails: scene === "permission" ? {} : thumbnails,
    caps: CAPS,
    live: live ? { target: TARGETS[0], choice, info: { identity: "noah-stream", codec: "hevc", width: 2228, height: 1440, fps: 60, bitrateKbps: 20_000, audio: true } } : null,
    engineState: live ? "live" : null,
    encryption: live ? "ok" : null,
    stats: live ? LIVE_STATS : null,
    codec: live ? (scene === "fallback" ? "h264" : "hevc") : null,
    notice: scene === "fallback"
      ? { tone: "info", text: "Streaming in H.264 (HEVC was not available)" }
      : scene === "ended"
        ? { tone: "error", text: "Your stream stopped: the window you shared was closed." }
        : null,
    openPicker: () => useGoLiveStore.setState({ pickerOpen: true }),
    refreshTargets: async () => {},
    refreshThumbnails: async () => {},
    goLive: async () => useGoLiveStore.setState({ starting: true }),
    stop: async () => useGoLiveStore.setState({ live: null }),
    openPermissionSettings: () => {},
    preview: async (targetId) => thumbnails[targetId] ? picture(TARGETS.find((t) => t.id === targetId)!, 1280) : null,
  });
}
