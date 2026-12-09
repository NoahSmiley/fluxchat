import { playsOnOutput } from "@/lib/audioOutput.js";
import { API_BASE } from "@/lib/serverUrl.js";
import type { SoundboardSound } from "@/types/shared.js";

const MASTER_VOLUME_KEY = "soundboard-master-volume";

export function soundboardAudioUrl(sound: Pick<SoundboardSound, "audioAttachmentId" | "audioFilename">): string {
  return `${API_BASE}/files/${sound.audioAttachmentId}/${sound.audioFilename}`;
}

/** The listener-side soundboard volume (0–1), applied on top of each sound's own volume. */
export function getSoundboardVolume(): number {
  const stored = parseFloat(localStorage.getItem(MASTER_VOLUME_KEY) ?? "");
  return Number.isFinite(stored) ? stored : 1;
}

export function setSoundboardVolume(volume: number) {
  localStorage.setItem(MASTER_VOLUME_KEY, String(volume));
}

/** Fire-and-forget playback. */
export function playSoundboardClip(url: string, volume: number) {
  const audio = playsOnOutput(new Audio(url));
  audio.volume = Math.min(1, Math.max(0, volume));
  audio.play().catch(() => {});
}
