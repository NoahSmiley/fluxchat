import type { AudioQuality, MusicBy, MusicCurrent } from "@/types/shared.js";
import type { PlaybackStatus } from "@/stores/music/index.js";

/**
 * Who is behind the track playing: who queued it ("added by maya", or "played by maya" when the one
 * who added it also started it), then who started it if someone else did (a skip). Pauses and
 * resumes aren't credited; the player's own state shows them. `me` reads as "you". Compact keeps
 * the first and the last, for the call's strip.
 */
export function musicCredits(current: MusicCurrent, me?: string | null, compact = false): string[] {
  const { entry, startedBy } = current;
  const name = (who: MusicBy) => (who.userId === me ? "you" : who.username);
  const adder = { userId: entry.addedBy, username: entry.addedByName };
  const parts = startedBy?.userId === entry.addedBy
    ? [`played by ${name(adder)}`]
    : [`added by ${name(adder)}`, ...(startedBy ? [`started by ${name(startedBy)}`] : [])];
  return compact && parts.length > 2 ? [parts[0], parts[parts.length - 1]] : parts;
}

/** "Added by maya · started by tim": parts as one line. */
export function sentence(parts: string[]): string {
  const line = parts.join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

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

/**
 * What volume matching does to the track playing, for the readout's title: one gain as it plays,
 * so a lossless stream is still the file's own audio, only louder or quieter. Null while it is off
 * or the track has no gain.
 */
export function matchingNote(playback: PlaybackStatus): string | null {
  const db = playback.matchDb;
  if (db == null) return null;
  const by = Math.abs(db) < 0.05 ? "plays it as it is" : `turns it ${db < 0 ? "down" : "up"} ${Math.abs(db).toFixed(1)} dB as it plays`;
  const stream = playback.lossless ? "; the stream is the file's own audio, bit for bit" : "";
  return `Volume matching ${by}${stream}`;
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
