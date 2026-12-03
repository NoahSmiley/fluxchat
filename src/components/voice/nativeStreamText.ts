import { codecName } from "@/stores/voice/codec-choice.js";
import type { NativeEncryptionState, NativeStreamState, NativeStreamStats } from "@/stores/voice/native.js";

/** "14.2 Mbps", "850 kbps". */
function formatRate(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`;
}

/** Where our own stream is, as people read it. */
export type StreamPhase = "starting" | "securing" | "live" | "reconnecting";

export const PHASE_LABEL: Record<StreamPhase, string> = {
  starting: "Starting",
  securing: "Securing",
  live: "Live",
  reconnecting: "Reconnecting",
};

export function streamPhase(engine: NativeStreamState | null, encryption: NativeEncryptionState | null): StreamPhase {
  if (engine === "reconnecting") return "reconnecting";
  // Nothing goes out until the call's key for the stream is in.
  if (encryption === "missingKey") return "securing";
  if (engine === "live") return "live";
  return "starting";
}

/** "2560×1440 · 60 fps · HEVC · 14.2 Mbps"; null before the first second of stats. */
export function nativeStreamSummary(stats: NativeStreamStats | null, codec: string | null): string | null {
  if (!stats || stats.width === 0) return null;
  return [
    `${stats.width}×${stats.height}`,
    `${Math.round(stats.encodedFps)} fps`,
    codecName(codec ?? stats.codec),
    formatRate(stats.bitrateKbps),
  ].join(" · ");
}

export interface StatRow {
  label: string;
  value: string;
}

const ms = (v: number) => `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;

/** Everything the engine measures about our stream, one row per stage. */
export function nativeStreamDetails(stats: NativeStreamStats, encoder: string | null): StatRow[] {
  const lost = stats.droppedQueue + stats.droppedEncoder + stats.droppedSend + stats.droppedWebrtc;
  const rows: StatRow[] = [
    {
      label: "Resolution",
      value: stats.captureWidth && (stats.captureWidth !== stats.width || stats.captureHeight !== stats.height)
        ? `${stats.width}×${stats.height} sent, ${stats.captureWidth}×${stats.captureHeight} captured`
        : `${stats.width}×${stats.height}`,
    },
    { label: "Frame rate", value: `${Math.round(stats.encodedFps)} sent of ${stats.fps}, ${Math.round(stats.captureFps)} new on screen` },
    { label: "Codec", value: [codecName(stats.codec), encoder].filter(Boolean).join(", ") },
    { label: "Bitrate", value: `${formatRate(stats.bitrateKbps)} of ${formatRate(stats.targetKbps)} the network allows` },
    { label: "Encoding", value: `${ms(stats.encodeMs)} a frame, ${ms(stats.encodeMaxMs)} at worst` },
    { label: "Network", value: `${ms(stats.rttMs)} round trip, ${(stats.fractionLost * 100).toFixed(1)}% lost, ${ms(stats.packetSendDelayMs)} in the pacer` },
    {
      label: "Frames lost",
      value: lost === 0
        ? "None"
        : `${lost}: ${stats.droppedQueue} capture, ${stats.droppedEncoder} encoder, ${stats.droppedSend + stats.droppedWebrtc} sending`,
    },
    { label: "Mode", value: stats.mode === "detail" ? "Detail" : "Motion" },
  ];
  if (stats.qualityLimitation && stats.qualityLimitation !== "none") {
    rows.push({ label: "Held back by", value: stats.qualityLimitation === "bandwidth" ? "Bandwidth" : stats.qualityLimitation === "cpu" ? "Encoder" : stats.qualityLimitation });
  }
  return rows;
}
