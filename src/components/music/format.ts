import type { AudioQuality } from "@/types/shared.js";
import type { PlaybackStatus } from "@/stores/music/index.js";

export function formatTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** A library cover at about `width` CSS pixels (the server keeps 96, 320 and 640). */
export function artAt(art: string | undefined, width: number): string | undefined {
  if (!art || !art.includes("/api/music/art/")) return art;
  return `${art}?w=${Math.ceil(width * window.devicePixelRatio)}`;
}

/** "FLAC · 24-bit · 96 kHz", "MP3 · 320 kbps": what the original file is. */
export function fileQuality(quality: AudioQuality | undefined): string | null {
  if (!quality?.codec) return null;
  const codec = quality.codec.toUpperCase();
  if (quality.lossless) {
    const parts = [codec];
    if (quality.bitDepth) parts.push(`${quality.bitDepth}-bit`);
    if (quality.sampleRate) parts.push(`${(quality.sampleRate / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })} kHz`);
    return parts.join(" · ");
  }
  return quality.bitrate ? `${codec} · ${Math.round(quality.bitrate / 1000)} kbps` : codec;
}

/** What plays, quietly: "Lossless", "Opus 256", or a lossy original's "MP3 320". */
export function streamLabel(playback: PlaybackStatus): string | null {
  if (!playback.codec) return null;
  if (playback.lossless) return "Lossless";
  const kbps = playback.bitrate ? ` ${Math.round(playback.bitrate / 1000)}` : "";
  return playback.codec === "opus" ? `Opus${kbps}` : `${playback.codec.toUpperCase()}${kbps}`;
}

/** Why a listener who chose lossless hears Opus, in a few words. */
export function opusReason(playback: PlaybackStatus): string | null {
  switch (playback.reason) {
    case "budget":
      return "upload full";
    case "share":
      return "screen share on";
    case "connection":
      return "your connection";
    default:
      return null;
  }
}
