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

/**
 * Older apps saved noise suppression as a mode ("krisp", "standard", "off"): off stays off, any
 * other mode is on. A saved value of any other wrong type falls back to the default, so the engine
 * is never handed something it refuses.
 */
function withSavedTypes(saved: Record<string, unknown>): Partial<AudioSettings> {
  const settings: Record<string, unknown> = {};
  for (const [key, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    const value = saved[key];
    if (typeof value === typeof fallback) settings[key] = value;
    else if (key === "noiseSuppression" && typeof value === "string") settings[key] = value !== "off";
  }
  return settings as Partial<AudioSettings>;
}

/** Where the keybinds store keeps its keys (src/stores/keybinds.ts, zustand's persist format). */
const KEYBINDS_KEY = "flux-keybinds";

/**
 * Before push to talk had its own switch, binding its key turned it on. Someone with a key bound
 * starts with the switch on; everyone else with it off.
 */
function pushToTalkKeyWasBound(): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(KEYBINDS_KEY) ?? "null") as
      { state?: { keybinds?: { action?: unknown; key?: unknown }[] } } | null;
    const keybinds = saved?.state?.keybinds;
    return Array.isArray(keybinds)
      && keybinds.some((kb) => kb?.action === "push-to-talk" && typeof kb.key === "string" && kb.key !== "");
  } catch {
    return false;
  }
}

export function loadAudioSettings(): AudioSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const saved = raw ? withSavedTypes(fromModelChoice(JSON.parse(raw))) : {};
    if (saved.pushToTalk !== undefined) return { ...DEFAULT_SETTINGS, ...saved };
    // Settings from before the switch: decided once from the key, and kept from then on.
    const settings = { ...DEFAULT_SETTINGS, ...saved, pushToTalk: pushToTalkKeyWasBound() };
    saveAudioSettings(settings);
    return settings;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveAudioSettings(settings: AudioSettings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch { /* storage full or unavailable: the setting still applies for this run */ }
}
