import { useEffect, useState, type RefObject } from "react";
import { codecName, codecOfMime } from "@/stores/voice/codec-choice.js";

export interface VideoStats {
  width: number;
  height: number;
  /** Frames shown over the last second. */
  fps: number;
  /** The codec received ("HEVC"), when the track reports it. */
  codec?: string;
  /** What the receive side adds before a frame shows: jitter buffer plus decode, in ms. */
  receiveMs?: number;
  /** How unevenly packets arrive (RTP interarrival jitter), in ms. */
  jitterMs?: number;
  /** Share of the stream's packets lost on the way, 0..100, since we started watching. */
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

type InboundVideo = Omit<VideoStats, "width" | "height" | "fps" | "framesSkipped">;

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
    const received = num(s.packetsReceived);
    const lost = num(s.packetsLost);
    const jitter = num(s.jitter);
    out = {
      codec: codec ? codecName(codec) : mime?.replace(/^video\//i, ""),
      receiveMs: jitterMs !== null && decodeMs !== null ? Math.round(jitterMs + decodeMs) : undefined,
      jitterMs: jitter !== undefined ? Math.round(jitter * 1000) : undefined,
      lostPercent: received !== undefined && lost !== undefined && received + lost > 0
        ? (Math.max(0, lost) / (received + Math.max(0, lost))) * 100
        : undefined,
      framesDropped: num(s.framesDropped),
      freezes: num(s.freezeCount),
      freezeSeconds: num(s.totalFreezesDuration),
    };
  });
  return out;
}

function sameStats(a: VideoStats | null, b: VideoStats | null): boolean {
  if (!a || !b) return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof VideoStats)[]);
  return [...keys].every((k) => a[k] === b[k]);
}

/**
 * The resolution and frame rate a <video> is actually showing, measured once a second, and
 * for a received stream the codec, what the receive side adds and how the stream arrives (from
 * `source`'s stats).
 */
export function useVideoStats(videoRef: RefObject<HTMLVideoElement | null>, enabled = true, source: StatsSource | null = null): VideoStats | null {
  const [stats, setStats] = useState<VideoStats | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!enabled || !video) return;
    const quality = () => video.getVideoPlaybackQuality?.();
    let lastFrames = quality()?.totalVideoFrames ?? 0;
    const skippedAtStart = quality()?.droppedVideoFrames ?? 0;
    let lastAt = performance.now();
    let inbound: InboundVideo = {};
    let cancelled = false;
    const timer = setInterval(() => {
      const playback = quality();
      const frames = playback?.totalVideoFrames ?? 0;
      const now = performance.now();
      const fps = Math.max(0, Math.round(((frames - lastFrames) * 1000) / (now - lastAt)));
      lastFrames = frames;
      lastAt = now;
      const framesSkipped = playback ? Math.max(0, playback.droppedVideoFrames - skippedAtStart) : undefined;
      const next = video.videoWidth > 0
        ? { width: video.videoWidth, height: video.videoHeight, fps, ...inbound, framesSkipped }
        : null;
      setStats((prev) => (sameStats(prev, next) ? prev : next));
      source?.getRTCStatsReport?.()
        .then((report) => {
          if (!cancelled && report) inbound = inboundVideo(report);
        })
        .catch(() => {});
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [videoRef, enabled, source]);

  return stats;
}

/** "1920×1080 · 60 fps · HEVC" */
export function formatVideoStats(stats: VideoStats): string {
  return [`${stats.width}×${stats.height}`, `${stats.fps} fps`, stats.codec].filter(Boolean).join(" · ");
}

/**
 * How the stream arrives, one line each, for the stats' tooltip: what to read when a stream
 * stutters (late or lost packets, frames dropped or skipped, freezes). Undefined with nothing
 * measured yet.
 */
export function videoStatsDetail(stats: VideoStats): string | undefined {
  const lines: string[] = [];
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
