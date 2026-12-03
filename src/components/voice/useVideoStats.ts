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
}

/** A received track's WebRTC stats (livekit-client's RemoteTrack). */
interface StatsSource {
  getRTCStatsReport?: () => Promise<RTCStatsReport | undefined>;
}

const POLL_MS = 1000;

interface InboundVideo {
  codec?: string;
  receiveMs?: number;
}

/** The codec and receive delay of the video in a WebRTC stats report. */
function inboundVideo(report: RTCStatsReport): InboundVideo {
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
    out = {
      codec: codec ? codecName(codec) : mime?.replace(/^video\//i, ""),
      receiveMs: jitterMs !== null && decodeMs !== null ? Math.round(jitterMs + decodeMs) : undefined,
    };
  });
  return out;
}

/**
 * The resolution and frame rate a <video> is actually showing, measured once a second, and
 * for a received stream the codec and what the receive side adds (from `source`'s stats).
 */
export function useVideoStats(videoRef: RefObject<HTMLVideoElement | null>, enabled = true, source: StatsSource | null = null): VideoStats | null {
  const [stats, setStats] = useState<VideoStats | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!enabled || !video) return;
    let lastFrames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    let lastAt = performance.now();
    let inbound: InboundVideo = {};
    let cancelled = false;
    const timer = setInterval(() => {
      const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      const now = performance.now();
      const fps = Math.max(0, Math.round(((frames - lastFrames) * 1000) / (now - lastAt)));
      lastFrames = frames;
      lastAt = now;
      const next = video.videoWidth > 0 ? { width: video.videoWidth, height: video.videoHeight, fps, ...inbound } : null;
      setStats((prev) =>
        prev && next && prev.width === next.width && prev.height === next.height && prev.fps === next.fps
          && prev.codec === next.codec && prev.receiveMs === next.receiveMs ? prev : next,
      );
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
