import { useEffect, useState, type RefObject } from "react";
import { codecName, codecOfMime } from "@/stores/voice/codec-choice.js";
import { noteStreamSample } from "@/stores/voice/stream-diagnostics.js";
import type { StreamTarget } from "@/stores/voice/stream-report.js";

/**
 * What a watched stream really is here, measured once a second (docs/STREAMING.md, "Readouts").
 * Nothing in it is a setting: the size is the one decoded, the frame rates are counted.
 */
export interface VideoStats {
  /** The size decoded (the stream's current layer and size, whatever was chosen). */
  width: number;
  height: number;
  /** Frames shown over the last second: new pictures the video element put on screen. */
  fps: number;
  /** Frames decoded over the last second (each may or may not have been shown). */
  decodedFps?: number;
  /** What arrived over the last second, kbps. */
  kbps?: number;
  /** The codec received ("HEVC"), when the track reports it. */
  codec?: string;
  /** What the receive side adds before a frame shows: jitter buffer plus decode, in ms. */
  receiveMs?: number;
  /** How unevenly packets arrive (RTP interarrival jitter), in ms. */
  jitterMs?: number;
  /** Share of the stream's packets lost over the last second, 0..100. */
  lostPercent?: number;
  /** Frames the receiver dropped before decoding (too late or broken), since we started watching. */
  framesDropped?: number;
  /** Frames decoded but never shown (two in one display refresh), since we started watching. */
  framesSkipped?: number;
  /** Times the picture stood still noticeably long, and for how long in all, in seconds. */
  freezes?: number;
  freezeSeconds?: number;
}

/** A received track's WebRTC stats (livekit-client's RemoteTrack). */
interface StatsSource {
  getRTCStatsReport?: () => Promise<RTCStatsReport | undefined>;
}

const POLL_MS = 1000;

/** The inbound video's figures in a stats report; the counters run from the start of the track. */
export interface InboundVideo {
  codec?: string;
  receiveMs?: number;
  jitterMs?: number;
  framesDecoded?: number;
  bytesReceived?: number;
  packetsLost?: number;
  packetsReceived?: number;
  framesDropped?: number;
  freezes?: number;
  freezeSeconds?: number;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The codec, receive delay and delivery of the video in a WebRTC stats report. */
export function inboundVideo(report: RTCStatsReport): InboundVideo {
  const codecs = new Map<string, string>();
  report.forEach((s: { type: string; id: string; mimeType?: string }) => {
    if (s.type === "codec" && s.mimeType) codecs.set(s.id, s.mimeType);
  });
  let out: InboundVideo = {};
  report.forEach((s: Record<string, unknown>) => {
    if (s.type !== "inbound-rtp" || s.kind !== "video") return;
    const mime = typeof s.codecId === "string" ? codecs.get(s.codecId) : undefined;
    const codec = codecOfMime(mime);
    const emitted = Number(s.jitterBufferEmittedCount ?? 0);
    const decoded = Number(s.framesDecoded ?? 0);
    const jitterMs = emitted > 0 ? (Number(s.jitterBufferDelay ?? 0) / emitted) * 1000 : null;
    const decodeMs = decoded > 0 ? (Number(s.totalDecodeTime ?? 0) / decoded) * 1000 : null;
    const jitter = num(s.jitter);
    out = {
      codec: codec ? codecName(codec) : mime?.replace(/^video\//i, ""),
      receiveMs: jitterMs !== null && decodeMs !== null ? Math.round(jitterMs + decodeMs) : undefined,
      jitterMs: jitter !== undefined ? Math.round(jitter * 1000) : undefined,
      framesDecoded: num(s.framesDecoded),
      bytesReceived: num(s.bytesReceived),
      packetsLost: num(s.packetsLost),
      packetsReceived: num(s.packetsReceived),
      framesDropped: num(s.framesDropped),
      freezes: num(s.freezeCount),
      freezeSeconds: num(s.totalFreezesDuration),
    };
  });
  return out;
}

/** The per-second figures between two reports `seconds` apart (none on the first). */
export function inboundRates(now: InboundVideo, before: InboundVideo | null, seconds: number): Pick<VideoStats, "decodedFps" | "kbps" | "lostPercent"> {
  if (!before || seconds <= 0) return {};
  const delta = (k: keyof InboundVideo) => {
    const a = before[k], b = now[k];
    return typeof a === "number" && typeof b === "number" ? Math.max(0, b - a) : undefined;
  };
  const decoded = delta("framesDecoded");
  const bytes = delta("bytesReceived");
  const lost = delta("packetsLost");
  const received = delta("packetsReceived");
  return {
    decodedFps: decoded !== undefined ? Math.round(decoded / seconds) : undefined,
    kbps: bytes !== undefined ? Math.round((bytes * 8) / 1000 / seconds) : undefined,
    lostPercent: lost !== undefined && received !== undefined && lost + received > 0 ? (lost / (lost + received)) * 100 : undefined,
  };
}

function sameStats(a: VideoStats | null, b: VideoStats | null): boolean {
  if (!a || !b) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof VideoStats)[]);
  return [...keys].every((k) => a[k] === b[k]);
}

type FrameCallbackVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * Counts the frames `video` puts on screen: one per new picture shown (requestVideoFrameCallback),
 * or, where that is missing, the playback quality's frames less those dropped.
 */
function shownFrames(video: FrameCallbackVideo): { read: () => number; stop: () => void } {
  if (typeof video.requestVideoFrameCallback === "function") {
    let count = 0;
    let handle = 0;
    let stopped = false;
    const onFrame = () => {
      if (stopped) return;
      count++;
      handle = video.requestVideoFrameCallback!(onFrame);
    };
    handle = video.requestVideoFrameCallback(onFrame);
    return {
      read: () => count,
      stop: () => {
        stopped = true;
        video.cancelVideoFrameCallback?.(handle);
      },
    };
  }
  const quality = () => video.getVideoPlaybackQuality?.();
  return {
    read: () => {
      const q = quality();
      return q ? q.totalVideoFrames - q.droppedVideoFrames : 0;
    },
    stop: () => {},
  };
}

/**
 * What a <video> is actually showing, measured once a second: the size decoded, the frames shown
 * and decoded, and for a received stream the codec, what arrives and how (from `source`'s stats).
 */
export function useVideoStats(videoRef: RefObject<HTMLVideoElement | null>, enabled = true, source: StatsSource | null = null): VideoStats | null {
  const [stats, setStats] = useState<VideoStats | null>(null);

  useEffect(() => {
    const video = videoRef.current as FrameCallbackVideo | null;
    if (!enabled || !video) return;
    const shown = shownFrames(video);
    let lastShown = shown.read();
    const skippedAtStart = video.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0;
    let lastAt = performance.now();
    let inbound: InboundVideo = {};
    let previous: { at: number; inbound: InboundVideo } | null = null;
    let rates: ReturnType<typeof inboundRates> = {};
    let cancelled = false;
    const timer = setInterval(() => {
      const frames = shown.read();
      const now = performance.now();
      const fps = Math.max(0, Math.round(((frames - lastShown) * 1000) / (now - lastAt)));
      lastShown = frames;
      lastAt = now;
      const playback = video.getVideoPlaybackQuality?.();
      const framesSkipped = playback ? Math.max(0, playback.droppedVideoFrames - skippedAtStart) : undefined;
      const { codec, receiveMs, jitterMs, framesDropped, freezes, freezeSeconds } = inbound;
      const next: VideoStats | null = video.videoWidth > 0
        ? {
          width: video.videoWidth, height: video.videoHeight, fps, codec, receiveMs, jitterMs, framesDropped, freezes,
          freezeSeconds, ...rates, framesSkipped,
        }
        : null;
      setStats((prev) => (sameStats(prev, next) ? prev : next));
      if (next && source) noteStreamSample("watching", watchingSample(next));
      source?.getRTCStatsReport?.()
        .then((report) => {
          if (cancelled || !report) return;
          inbound = inboundVideo(report);
          const at = performance.now();
          rates = inboundRates(inbound, previous?.inbound ?? null, previous ? (at - previous.at) / 1000 : 0);
          previous = { at, inbound };
        })
        .catch(() => {});
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
      shown.stop();
    };
  }, [videoRef, enabled, source]);

  return stats;
}

/** One second of a watched stream, for "Copy diagnostics". */
function watchingSample(s: VideoStats): Record<string, number | string> {
  return {
    shownFps: s.fps, decodedFps: s.decodedFps ?? -1, size: `${s.width}x${s.height}`, kbps: s.kbps ?? -1,
    lossPercent: s.lostPercent ?? -1, framesDropped: s.framesDropped ?? -1, framesSkipped: s.framesSkipped ?? -1,
    freezes: s.freezes ?? -1, receiveMs: s.receiveMs ?? -1, codec: s.codec ?? "",
  };
}

/** "14.2 Mbps", "850 kbps". */
function formatKbps(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`;
}

/**
 * "1920×1080 · 57 fps, target 60 · H.264 · 11.8 Mbps": what is shown, measured; the streamer's
 * target only beside it, and only where it differs.
 */
export function formatVideoStats(stats: VideoStats, target?: StreamTarget | null): string {
  const fps = target && Math.abs(target.fps - stats.fps) >= 2 ? `${stats.fps} fps, target ${target.fps}` : `${stats.fps} fps`;
  return [
    `${stats.width}×${stats.height}`,
    fps,
    stats.codec,
    stats.kbps !== undefined ? formatKbps(stats.kbps) : undefined,
  ].filter(Boolean).join(" · ");
}

/**
 * Everything measured about the stream as it arrives, a line each, for the readout's tooltip:
 * what to read when a stream stutters or looks soft. Undefined with nothing measured yet.
 */
export function videoStatsDetail(stats: VideoStats, target?: StreamTarget | null): string | undefined {
  const lines: string[] = [];
  if (stats.decodedFps !== undefined || target) {
    lines.push([
      `${stats.fps} frames shown a second`,
      stats.decodedFps !== undefined ? `${stats.decodedFps} decoded` : null,
      target ? `the stream's target ${target.fps}` : null,
    ].filter(Boolean).join(", "));
  }
  if (target && (target.width !== stats.width || target.height !== stats.height)) {
    lines.push(`${stats.width}×${stats.height} received of ${target.width}×${target.height}`);
  }
  if (stats.receiveMs !== undefined) lines.push(`${stats.receiveMs} ms in the jitter buffer and decoder`);
  if (stats.jitterMs !== undefined || stats.lostPercent !== undefined) {
    lines.push([
      stats.jitterMs !== undefined ? `Network jitter ${stats.jitterMs} ms` : null,
      stats.lostPercent !== undefined ? `${stats.lostPercent.toFixed(stats.lostPercent < 1 ? 2 : 1)}% of packets lost` : null,
    ].filter(Boolean).join(", "));
  }
  if (stats.framesDropped !== undefined || stats.framesSkipped !== undefined) {
    lines.push([
      stats.framesDropped !== undefined ? `${stats.framesDropped} frames dropped` : null,
      stats.framesSkipped !== undefined ? `${stats.framesSkipped} not shown` : null,
    ].filter(Boolean).join(", "));
  }
  if (stats.freezes !== undefined) {
    lines.push(stats.freezes === 0
      ? "No freezes"
      : `${stats.freezes} ${stats.freezes === 1 ? "freeze" : "freezes"}, ${(stats.freezeSeconds ?? 0).toFixed(1)} s in all`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}
