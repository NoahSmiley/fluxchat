import { useEffect, useState, type RefObject } from "react";

export interface VideoStats {
  width: number;
  height: number;
  /** Frames shown over the last second. */
  fps: number;
}

const POLL_MS = 1000;

/** The resolution and frame rate a <video> is actually showing, measured once a second. */
export function useVideoStats(videoRef: RefObject<HTMLVideoElement | null>, enabled = true): VideoStats | null {
  const [stats, setStats] = useState<VideoStats | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!enabled || !video) return;
    let lastFrames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    let lastAt = performance.now();
    const timer = setInterval(() => {
      const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
      const now = performance.now();
      const fps = Math.max(0, Math.round(((frames - lastFrames) * 1000) / (now - lastAt)));
      lastFrames = frames;
      lastAt = now;
      const next = video.videoWidth > 0 ? { width: video.videoWidth, height: video.videoHeight, fps } : null;
      setStats((prev) =>
        prev && next && prev.width === next.width && prev.height === next.height && prev.fps === next.fps ? prev : next,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [videoRef, enabled]);

  return stats;
}

/** "1920×1080 · 60 fps" */
export function formatVideoStats(stats: VideoStats): string {
  return `${stats.width}×${stats.height} · ${stats.fps} fps`;
}
