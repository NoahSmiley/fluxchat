import { DEFAULT_SETTINGS, type AudioSettings } from "./types.js";

const STORAGE_KEY = "flux-audio-settings";

/**
 * Settings saved when the desktop app offered a choice of noise models: Off picked by hand stays
 * off, and any model, one that is gone included, is noise suppression on (the default).
 */
function fromModelChoice(saved: Record<string, unknown>): Record<string, unknown> {
  if (!("noiseModel" in saved || "noiseModelManual" in saved)) return saved;
  const { noiseModel, noiseModelManual, ...rest } = saved;
  return { noiseSuppression: !(noiseModelManual === true && noiseModel === "off"), ...rest };
}

export function loadAudioSettings(): AudioSettings {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...fromModelChoice(JSON.parse(saved)) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveAudioSettings(settings: AudioSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch { /* storage full or unavailable: the setting still applies for this run */ }
}
