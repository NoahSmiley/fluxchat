import { DEFAULT_SETTINGS, type AudioSettings } from "./types.js";

const STORAGE_KEY = "flux-audio-settings";

export function loadAudioSettings(): AudioSettings {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(saved);
    // noiseSuppression used to be a model name ("off" | "rnnoise" | ...).
    if (typeof parsed.noiseSuppression === "string") parsed.noiseSuppression = parsed.noiseSuppression !== "off";
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveAudioSettings(settings: AudioSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch { /* storage full or unavailable: the setting still applies for this run */ }
}
