import { codecName } from "@/stores/voice/codec-choice.js";
import type { NativeEncryptionState, NativeStreamState, NativeStreamStats } from "@/stores/voice/native.js";
import type { Received } from "@/stores/voice/stream-report.js";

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

/** The frames our stream sends a second: what WebRTC sent, or before its first count, what came out of the encoder. */
function sentFps(stats: NativeStreamStats): number {
  return Math.round(stats.sentFps > 0 ? stats.sentFps : stats.encodedFps);
}

/** "57 fps, target 60", or "60 fps" when the measurement is the target. */
function fpsAgainst(measured: number, target: number): string {
  return target > 0 && Math.abs(measured - target) >= 2 ? `${measured} fps, target ${target}` : `${measured} fps`;
}

/**
 * "2560×1440 · 60 fps · HEVC · 14.2 Mbps": what our stream sends, measured (the size encoded now,
 * frames and bits sent over the last second), with the preset's frame rate only beside a frame
 * rate that misses it. Null before the first second of stats.
 */
export function nativeStreamSummary(stats: NativeStreamStats | null, codec: string | null): string | null {
  if (!stats || stats.width === 0) return null;
  return [
    `${stats.width}×${stats.height}`,
    fpsAgainst(sentFps(stats), stats.targetFps),
    codecName(codec ?? stats.codec),
    formatRate(stats.sentKbps > 0 ? stats.sentKbps : stats.bitrateKbps),
  ].join(" · ");
}

export interface StatRow {
  label: string;
  value: string;
}

const ms = (v: number) => `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;

/** Why the stream is under its preset, as people read it. */
const HELD_BY: Record<string, string> = {
  bandwidth: "Your connection to the server",
  upload: "The server's upload, shared by its viewers",
  encoder: "The encoder, too slow for a bigger size",
  drops: "The encoder, dropping frames at this bitrate",
  noEncoder: "The encoder, which can't open a bigger size",
};

/**
 * Everything the engine measures about our stream, one row per stage (captured, encoded, sent),
 * each measured over the last second with the preset's target beside it, what holds it under the
 * preset, the lower layer for slow connections, and what each viewer says they get.
 */
export function nativeStreamDetails(
  stats: NativeStreamStats,
  encoder: string | null,
  viewers: { name: string; received: Received }[] = [],
): StatRow[] {
  const lost = stats.droppedQueue + stats.droppedEncoder + stats.droppedSend + stats.droppedWebrtc;
  const target = stats.targetFps;
  const rows: StatRow[] = [
    { label: "Captured", value: `${stats.captureWidth}×${stats.captureHeight}, ${fpsAgainst(Math.round(stats.captureFps), target)}` },
    {
      label: "Encoded",
      value: `${stats.width}×${stats.height}, ${fpsAgainst(Math.round(stats.encodedFps), stats.fps)}, ${ms(stats.encodeMs)} a frame (${ms(stats.encodeMaxMs)} worst)`,
    },
    {
      label: "Sent",
      value: `${fpsAgainst(sentFps(stats), target)}, ${formatRate(stats.sentKbps > 0 ? stats.sentKbps : stats.bitrateKbps)} (${formatRate(stats.targetKbps)} allowed)`,
    },
    { label: "Codec", value: [codecName(stats.codec), encoder].filter(Boolean).join(", ") },
    { label: "Network", value: `${ms(stats.rttMs)} round trip, ${(stats.fractionLost * 100).toFixed(1)}% lost, ${ms(stats.packetSendDelayMs)} in the send queue` },
    {
      label: "Frames lost",
      value: lost === 0
        ? "None"
        : `${lost}: ${stats.droppedQueue} capture, ${stats.droppedEncoder} encoder, ${stats.droppedSend + stats.droppedWebrtc} sending`,
    },
    { label: "Mode", value: stats.mode === "detail" ? "Detail" : "Motion" },
  ];
  const held = HELD_BY[stats.heldBy];
  if (held) rows.push({ label: "Held back by", value: held });
  else if (stats.qualityLimitation && stats.qualityLimitation !== "none") {
    rows.push({ label: "Held back by", value: stats.qualityLimitation === "bandwidth" ? "Bandwidth" : stats.qualityLimitation === "cpu" ? "Encoder" : stats.qualityLimitation });
  }
  if (stats.lowWidth > 0) {
    rows.push({
      label: "Low layer",
      value: `${stats.lowWidth}×${stats.lowHeight}, ${Math.round(stats.lowFps)} fps, ${formatRate(stats.lowKbps)}, for slow connections`,
    });
  }
  for (const { name, received } of viewers) {
    rows.push({
      label: name,
      value: `${received.width}×${received.height}, ${fpsAgainst(Math.round(received.fps), target)}${received.lossPercent >= 0.1 ? `, ${received.lossPercent.toFixed(1)}% lost` : ""}${received.freezes > 0 ? `, ${received.freezes} ${received.freezes === 1 ? "freeze" : "freezes"}` : ""}`,
    });
  }
  return rows;
}
